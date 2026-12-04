const express = require("express");
const axios = require("axios");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

const SCOPES = "offline_access patient/AllergyIntolerance.read patient/CareTeam.read patient/Device.read patient/Encounter.read patient/Immunization.read patient/Medication.read patient/MedicationRequest.read patient/Patient.read patient/Procedure.read patient/RelatedPerson.read patient/Binary.read patient/Condition.read patient/DiagnosticReport.read patient/FamilyMemberHistory.read patient/Location.read patient/MedicationAdministration.read patient/Observation.read patient/Practitioner.read patient/Provenance.read patient/ServiceRequest.read patient/CarePlan.read patient/Coverage.read patient/DocumentReference.read patient/Goal.read patient/Media.read patient/MedicationDispense.read patient/Organization.read patient/PractitionerRole.read patient/QuestionnaireResponse.read patient/Specimen.read user/AllergyIntolerance.read user/CarePlan.read user/Coverage.read user/DocumentReference.read user/Goal.read user/Media.read user/MedicationDispense.read user/Organization.read user/PractitionerRole.read user/Questionnaire.read user/ServiceRequest.read user/Basic.read user/CareTeam.read user/Device.read user/Encounter.read user/Immunization.read user/Medication.read user/MedicationRequest.read user/Patient.read user/Procedure.read user/QuestionnaireResponse.read user/Specimen.read user/Binary.read user/Condition.read user/DiagnosticReport.read user/FamilyMemberHistory.read user/Location.read user/MedicationAdministration.read user/Observation.read user/Practitioner.read user/Provenance.read user/RelatedPerson.read";

// 🔑 CONFIG – move these to environment variables (Render → Environment)
const CLIENT_ID = process.env.ECW_CLIENT_ID;
const CLIENT_SECRET = process.env.ECW_CLIENT_SECRET;
const REDIRECT_URI = process.env.REDIRECT_URI || "https://ehr-launch.onrender.com/callback";

const AUTH_URL = "https://oauthserver.eclinicalworks.com/oauth/oauth2/authorize";
const TOKEN_URL = "https://oauthserver.eclinicalworks.com/oauth/oauth2/token";

// Turn on later to also load encounters + practitioner/organization/location
const FETCH_ENCOUNTERS = false;

// 🧠 In-memory store (demo only – use Redis/DB in production)
const sessionStore = {};

function generatePKCE() {
  const code_verifier = crypto.randomBytes(32).toString("base64url");
  const code_challenge = crypto.createHash("sha256").update(code_verifier).digest("base64url");
  return { code_verifier, code_challenge };
}

function getSid(req) {
  return req.query.sid || req.headers["x-session-id"] || null;
}

// ---------- FHIR helpers ----------
const fmtName = (n) => {
  if (!n) return "";
  const h = Array.isArray(n) ? n[0] : n;
  if (!h) return "";
  return h.text || [...(h.prefix || []), ...(h.given || []), h.family].filter(Boolean).join(" ");
};
const fmtAddress = (a) => {
  if (!a) return "";
  const x = Array.isArray(a) ? a[0] : a;
  if (!x) return "";
  return x.text || [...(x.line || []), x.city, x.state, x.postalCode, x.country].filter(Boolean).join(", ");
};
const telecom = (t, system) => (t || []).filter((x) => x.system === system).map((x) => x.value);

async function fhirGet(session, urlOrPath) {
  const url = urlOrPath.startsWith("http") ? urlOrPath : `${session.iss}/${urlOrPath}`;
  const r = await axios.get(url, {
    headers: { Authorization: `Bearer ${session.access_token}`, Accept: "application/fhir+json" },
  });
  return r.data;
}

// Fetch every page of a searchset Bundle
async function fhirSearchAll(session, firstUrl) {
  const out = [];
  let url = firstUrl;
  let guard = 0;
  while (url && guard++ < 20) {
    const bundle = await fhirGet(session, url);
    (bundle.entry || []).forEach((e) => e.resource && out.push(e.resource));
    url = (bundle.link || []).find((l) => l.relation === "next")?.url;
  }
  return out;
}

// Read each unique reference once, tolerate failures
async function resolveRefs(session, refs) {
  const unique = [...new Set(refs.filter(Boolean))];
  const map = {};
  await Promise.all(
    unique.map(async (ref) => {
      try {
        map[ref] = await fhirGet(session, ref);
      } catch (e) {
        console.error("Ref fail:", ref, e.response?.status);
        map[ref] = null;
      }
    })
  );
  return map;
}

// ---------- Step 1: EHR launch ----------
app.get("/", (req, res) => {
  const { iss, launch } = req.query;
  if (!iss || !launch) return res.send("❌ Missing iss or launch parameter");

  const state = crypto.randomBytes(16).toString("hex");
  const { code_verifier, code_challenge } = generatePKCE();
  sessionStore[state] = { code_verifier, iss };

  const authUrl =
    `${AUTH_URL}?response_type=code` +
    `&client_id=${CLIENT_ID}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&scope=${encodeURIComponent(SCOPES)}` +
    `&state=${state}` +
    `&aud=${encodeURIComponent(iss)}` +
    `&launch=${launch}` +
    `&code_challenge=${code_challenge}` +
    `&code_challenge_method=S256`;

  res.redirect(authUrl);
});

// ---------- Step 2: Callback → token → redirect to UI ----------
app.get("/callback", async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.send("❌ Error from ECW: " + error);
  if (!code || !state) return res.send("❌ Missing code or state");

  const session = sessionStore[state];
  if (!session) return res.send("❌ Invalid or expired state");

  try {
    const basicAuth = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
    const tokenResponse = await axios.post(
      TOKEN_URL,
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: session.code_verifier,
      }),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${basicAuth}`,
        },
      }
    );

    session.access_token = tokenResponse.data.access_token;
    session.patient = tokenResponse.data.patient;
    session.refresh_token = tokenResponse.data.refresh_token;

    // Token stays server-side. The page runs inside eCW's iframe, where
    // browsers block cookies, so we pass an opaque session id in the URL.
    res.redirect(`/app?sid=${state}`);
  } catch (err) {
    console.error("Token Error:", err.response?.data || err.message);
    res.status(500).json({ error: "Token exchange failed", details: err.response?.data || err.message });
  }
});

// ---------- UI (inlined so the whole app is one file) ----------
const INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Patient Encounters</title>
<script src="https://cdn.jsdelivr.net/npm/fullcalendar@6.1.15/index.global.min.js"></script>
<style>
  :root { --bg:#f4f6fa; --card:#fff; --text:#1b2330; --muted:#6b7686; --line:#e3e8ef; --brand:#2563eb; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); }
  .wrap { max-width:1200px; margin:0 auto; padding:20px; display:grid; gap:16px; grid-template-columns:320px 1fr; }
  @media (max-width:900px){ .wrap{ grid-template-columns:1fr; } }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:18px; }
  .avatar { width:56px; height:56px; border-radius:50%; background:var(--brand); color:#fff; display:flex; align-items:center; justify-content:center; font-size:22px; font-weight:600; }
  h1 { font-size:18px; margin:10px 0 2px; }
  .sub { color:var(--muted); font-size:13px; }
  dl { margin:14px 0 0; display:grid; gap:10px; }
  dt { font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  dd { margin:2px 0 0; font-size:14px; word-break:break-word; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; background:#e8efff; color:var(--brand); }
  #state { padding:40px; text-align:center; color:var(--muted); }
  .fc { font-size:14px; }
  .fc-event { cursor:pointer; }
  /* modal */
  #overlay { position:fixed; inset:0; background:rgba(15,23,42,.45); display:none; align-items:center; justify-content:center; padding:16px; z-index:50; }
  #overlay.open { display:flex; }
  #modal { background:#fff; border-radius:16px; width:100%; max-width:480px; max-height:90vh; overflow:auto; padding:22px; }
  #modal h2 { margin:0 0 4px; font-size:18px; }
  .sec { margin-top:16px; padding-top:14px; border-top:1px solid var(--line); }
  .sec h3 { margin:0 0 6px; font-size:12px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  .sec p { margin:2px 0; font-size:14px; }
  .close { float:right; border:0; background:#eef1f6; border-radius:8px; padding:6px 12px; cursor:pointer; }
</style>
</head>
<body>
<div class="wrap">
  <aside class="card" id="patientCard"><div id="state">Loading…</div></aside>
  <main class="card"><div id="calendar"></div></main>
</div>

<div id="overlay"><div id="modal" role="dialog" aria-modal="true"></div></div>

<script>
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const fmtDT = (iso) => iso ? new Date(iso).toLocaleString([], { dateStyle:"medium", timeStyle:"short" }) : "—";
const fmtD  = (iso) => iso ? new Date(iso).toLocaleDateString([], { dateStyle:"medium" }) : "—";
const row = (label, val) => val ? \`<p><strong>\${label}:</strong> \${esc(Array.isArray(val) ? val.join(", ") : val)}</p>\` : "";

function renderPatient(p) {
  const initials = (p.name || "?").split(/\\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const item = (k, v) => v ? \`<div><dt>\${k}</dt><dd>\${esc(Array.isArray(v) ? v.join(", ") : v)}</dd></div>\` : "";
  document.getElementById("patientCard").innerHTML = \`
    <div class="avatar">\${esc(initials)}</div>
    <h1>\${esc(p.name)}</h1>
    <div class="sub"><span class="badge">\${esc(p.gender || "")}</span> \${p.mrn ? "· MRN " + esc(p.mrn) : ""}</div>
    <dl>
      \${item("Date of birth", fmtD(p.birthDate))}
      \${item("Phone", p.phone)}
      \${item("Email", p.email)}
      \${item("Address", p.address)}
      \${item("Marital status", p.maritalStatus)}
      \${item("Language", p.language)}
    </dl>\`;
}

function openModal(e) {
  const x = e.extendedProps;
  const sameDay = e.start && e.end && e.start.toDateString() === e.end.toDateString();
  document.getElementById("modal").innerHTML = \`
    <button class="close" id="closeBtn">Close</button>
    <h2>\${esc(x.visitType)}</h2>
    <div class="sub">\${esc(fmtDT(e.start))} → \${esc(sameDay ? e.end.toLocaleTimeString([], {timeStyle:"short"}) : fmtDT(e.end))}</div>
    <div class="sec"><h3>Visit</h3>
      \${row("Visit type", x.visitType)}
      \${row("Status", x.ecwStatus || x.status)}
      \${row("Class", x.encounterClass)}
      \${row("Disposition", x.disposition)}
      \${row("From", fmtDT(e.start))}
      \${row("To", fmtDT(e.end))}
    </div>
    <div class="sec"><h3>Practitioner</h3>
      \${row("Name", x.practitioner.name)}
      \${row("Phone", x.practitioner.phone)}
      \${row("Email", x.practitioner.email)}
    </div>
    <div class="sec"><h3>Organization</h3>
      \${row("Name", x.organization.name)}
      \${row("Address", x.organization.address)}
      \${row("Phone", x.organization.phone)}
      \${row("Email", x.organization.email)}
      \${x.location ? row("Location", x.location.name) : ""}
    </div>\`;
  document.getElementById("overlay").classList.add("open");
  document.getElementById("closeBtn").onclick = closeModal;
}
function closeModal() { document.getElementById("overlay").classList.remove("open"); }
document.getElementById("overlay").addEventListener("click", (ev) => { if (ev.target.id === "overlay") closeModal(); });
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeModal(); });

(async function init() {
  try {
    const sid = new URLSearchParams(location.search).get("sid") || "";\n    const r = await fetch("/api/data?sid=" + encodeURIComponent(sid));
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Failed");

    renderPatient(data.patient);

    if (!data.encounters) {
      document.querySelector("main").style.display = "none";
      document.querySelector(".wrap").style.gridTemplateColumns = "minmax(0, 480px)";
      return;
    }

    const events = data.encounters.filter((e) => e.start).map((e) => ({
      id: e.id, title: e.visitType, start: e.start, end: e.end || undefined, extendedProps: e,
    }));
    events.sort((a, b) => new Date(a.start) - new Date(b.start));

    const cal = new FullCalendar.Calendar(document.getElementById("calendar"), {
      initialView: "dayGridMonth",
      initialDate: events.length ? events[0].start : undefined,
      height: "auto",
      headerToolbar: { left: "prev,next today", center: "title", right: "dayGridMonth,timeGridWeek,listMonth" },
      events,
      eventDisplay: "block",
      noEventsContent: "No encounters for this patient",
      eventClick: (info) => { info.jsEvent.preventDefault(); openModal(info.event); },
    });
    cal.render();
  } catch (err) {
    document.getElementById("patientCard").innerHTML = \`<div id="state">⚠️ \${esc(err.message)}</div>\`;
  }
})();
</script>
</body>
</html>
`;

// ---------- UI + data API ----------
app.get("/app", (req, res) => {
  res.type("html").send(INDEX_HTML);
});

app.get("/api/data", async (req, res) => {
  const session = sessionStore[getSid(req)];
  if (!session?.access_token) return res.status(401).json({ error: "Not logged in. Launch from the EHR again." });

  try {
    const patientRes = await fhirGet(session, `Patient/${session.patient}`);
    const encounters = FETCH_ENCOUNTERS
      ? await fhirSearchAll(session, `Encounter?patient=${session.patient}&_count=100`)
      : [];

    const provRef = (e) =>
      e.participant?.[0]?.individual?.reference ||
      e.extension?.find((x) => x.url.endsWith("/resource/provider"))?.valueReference?.reference;

    const refs = encounters.flatMap((e) => [provRef(e), e.serviceProvider?.reference, e.location?.[0]?.location?.reference]);
    const resolved = await resolveRefs(session, refs);

    const events = encounters.map((e) => {
      const pRef = provRef(e);
      const oRef = e.serviceProvider?.reference;
      const lRef = e.location?.[0]?.location?.reference;
      const prac = resolved[pRef];
      const org = resolved[oRef];
      const loc = resolved[lRef];
      return {
        id: e.id,
        start: e.period?.start,
        end: e.period?.end,
        status: e.status,
        ecwStatus: e.extension?.find((x) => x.url.endsWith("/encounter/status"))?.valueString,
        visitType: e.type?.[0]?.text || e.type?.[0]?.coding?.[0]?.display || "Visit",
        encounterClass: e.class?.display,
        disposition: e.hospitalization?.dischargeDisposition?.text,
        practitioner: prac
          ? { name: fmtName(prac.name), phone: telecom(prac.telecom, "phone"), email: telecom(prac.telecom, "email") }
          : { name: pRef ? "Unavailable" : "Not assigned" },
        organization: org
          ? { name: org.name, address: fmtAddress(org.address), phone: telecom(org.telecom, "phone"), email: telecom(org.telecom, "email") }
          : { name: oRef ? "Unavailable" : "Not provided" },
        location: loc ? { name: loc.name, address: fmtAddress(loc.address) } : null,
      };
    });

    res.json({
      patient: {
        name: fmtName(patientRes.name),
        birthDate: patientRes.birthDate,
        gender: patientRes.gender,
        phone: telecom(patientRes.telecom, "phone"),
        email: telecom(patientRes.telecom, "email"),
        address: fmtAddress(patientRes.address),
        maritalStatus: patientRes.maritalStatus?.text,
        language: patientRes.communication?.[0]?.language?.text,
        mrn: patientRes.identifier?.find((i) => i.use === "secondary")?.value,
      },
      encounters: FETCH_ENCOUNTERS ? events : undefined,
    });
  } catch (err) {
    console.error("Data Error:", err.response?.data || err.message);
    res.status(err.response?.status || 500).json({ error: "FHIR fetch failed", details: err.response?.data || err.message });
  }
});

app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
