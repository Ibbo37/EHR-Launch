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
const FETCH_ENCOUNTERS = true;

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

// Resolve each Practitioner/Organization/Location reference once per session (cached)
async function resolveRefs(session, refs) {
  const cache = (session.refCache = session.refCache || {});
  const todo = [...new Set(refs.filter(Boolean))].filter((r) => !(r in cache));
  await Promise.all(
    todo.map(async (ref) => {
      try {
        cache[ref] = await fhirGet(session, ref);
      } catch (e) {
        console.error("Ref fail:", ref, e.response?.status);
        cache[ref] = null;
      }
    })
  );
  return cache;
}

const provRef = (e) =>
  e.participant?.[0]?.individual?.reference ||
  e.extension?.find((x) => x.url.endsWith("/resource/provider"))?.valueReference?.reference;

function mapEncounter(e, cache) {
  const pRef = provRef(e);
  const oRef = e.serviceProvider?.reference;
  const lRef = e.location?.[0]?.location?.reference;
  const prac = cache[pRef];
  const org = cache[oRef];
  const loc = cache[lRef];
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
}

// The 'next' link can carry a different host than our iss. We keep only its query
// (the page token) and re-apply it to our own iss, so the token is never sent elsewhere.
function nextUrlOf(session, bundle) {
  const l = (bundle.link || []).find((x) => x.relation === "next");
  if (!l?.url) return null;
  try {
    return `${session.iss}/Encounter${new URL(l.url).search}`;
  } catch {
    return null;
  }
}

// Fetch ONE page of encounters, resolve its references, append to the session
async function processPage(session, url) {
  const st = session.enc;
  const bundle = await fhirGet(session, url);
  const encs = (bundle.entry || []).map((x) => x.resource).filter((r) => r && r.resourceType === "Encounter");
  await resolveRefs(session, encs.flatMap((e) => [provRef(e), e.serviceProvider?.reference, e.location?.[0]?.location?.reference]));
  encs.forEach((e) => {
    if (st.seen.has(e.id)) return;
    st.seen.add(e.id);
    st.items.push(mapEncounter(e, session.refCache));
  });
  st.pages++;
  st.nextUrl = nextUrlOf(session, bundle);
}

// Keep following 'next' links in the background; the UI polls /api/encounters
function runBackground(session) {
  const st = session.enc;
  if (st.running || st.done) return;
  st.running = true;
  st.error = null;
  (async () => {
    try {
      while (st.nextUrl && st.pages < 500) await processPage(session, st.nextUrl);
      st.done = true;
    } catch (err) {
      st.error = err.response?.status ? `FHIR error ${err.response.status}` : err.message;
      console.error("Background paging error:", err.response?.data || err.message);
    } finally {
      st.running = false;
    }
  })();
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
<style>
  :root { --bg:#f4f6fa; --card:#fff; --text:#1b2330; --muted:#6b7686; --line:#e3e8ef; --brand:#2563eb; --h:60px; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:"Open Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); }
  .wrap { max-width:1400px; margin:0 auto; padding:16px; display:grid; gap:16px; grid-template-columns:300px minmax(0,1fr); align-items:start; }
  @media (max-width:900px){ .wrap{ grid-template-columns:1fr; } }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px; }
  .avatar { width:56px; height:56px; border-radius:50%; background:var(--brand); color:#fff; display:flex; align-items:center; justify-content:center; font-size:22px; font-weight:600; }
  h1 { font-size:18px; margin:10px 0 2px; }
  .sub { color:var(--muted); font-size:13px; }
  dl { margin:14px 0 0; display:grid; gap:10px; }
  dt { font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  dd { margin:2px 0 0; font-size:14px; word-break:break-word; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; background:#e8efff; color:var(--brand); }
  #state { padding:40px; text-align:center; color:var(--muted); }

  /* ---------- Day view (scheduler style) ---------- */
  .dv { border:1px solid #cfd4da; background:#fff; }
  .dv-bar { background:#5b6368; color:#fff; display:flex; align-items:center; gap:10px; padding:6px 10px; flex-wrap:wrap; }
  .dv-bar .mid { flex:1; display:flex; justify-content:center; align-items:center; gap:10px; font-size:15px; min-width:200px; }
  .dv-bar .nav { background:none; border:0; color:#fff; font-size:20px; cursor:pointer; line-height:1; padding:0 6px; }
  .dv-bar .btn, .dv-bar select, .dv-bar input { font:inherit; font-size:12px; border:0; border-radius:4px; padding:4px 8px; background:#fff; color:#222; cursor:pointer; }
  .dv-scroll { max-height:640px; overflow:auto; position:relative; }
  .grid { display:grid; min-width:max-content; width:100%; }
  .hd { position:sticky; top:0; z-index:5; background:#fff; border-bottom:1px solid #cfd4da; text-align:center; padding:6px 4px 4px; min-height:56px; }
  .hd b { font-size:14px; }
  .info { display:inline-flex; align-items:center; justify-content:center; width:16px; height:16px; border-radius:50%; background:#111; color:#fff; font-size:11px; font-weight:700; cursor:pointer; margin-top:4px; font-style:normal; }
  .tl { position:relative; height:calc(var(--h) * 24); background:#fff; }
  .tl div { position:absolute; left:6px; right:6px; height:calc(var(--h) - 1px); border:1px solid #d9dde1; background:#fff; padding:3px 6px; font-size:14px; white-space:nowrap; }
  .tl small { font-size:11px; }
  .col { position:relative; height:calc(var(--h) * 24); background:#eaeaea; border-left:1px solid #fff; }
  .col .work { position:absolute; left:0; right:0; background:#808080; }
  .col::after { content:""; position:absolute; inset:0; pointer-events:none;
    background-image:repeating-linear-gradient(to bottom, transparent 0, transparent calc(var(--h) - 1px), rgba(255,255,255,.55) calc(var(--h) - 1px), rgba(255,255,255,.55) var(--h)); }
  .ev { position:absolute; z-index:2; background:var(--brand); color:#fff; border:1px solid #fff; border-radius:4px; padding:2px 6px; font-size:12px; line-height:1.25; overflow:hidden; cursor:pointer; text-align:left; }
  .ev:hover { filter:brightness(1.1); box-shadow:0 2px 8px rgba(0,0,0,.35); z-index:3; }
  .ev b { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .ev span { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; opacity:.92; }
  .dv-bar .ls { font-size:12px; opacity:.95; display:inline-flex; align-items:center; gap:6px; }
  .empty { position:sticky; top:70px; z-index:4; text-align:center; padding:12px; color:#fff; font-size:13px; }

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
  <main id="main"></main>
</div>
<div id="overlay"><div id="modal" role="dialog" aria-modal="true"></div></div>

<script>
const H = 60;                       // px per hour (keep in sync with --h)
const WORK_START = 8, WORK_END = 17; // darker band, like the scheduler
const DAY = 86400000, HOUR = 3600000;
const SID = new URLSearchParams(location.search).get("sid") || "";
const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
const pad = (n) => String(n).padStart(2, "0");

// FHIR times carry the clinic's UTC offset. We show the clinic's wall-clock time
// (what the EHR shows), so read the digits and ignore the browser timezone.
const wall = (iso) => {
  const m = /^(\\d{4})-(\\d{2})-(\\d{2})(?:T(\\d{2}):(\\d{2}))?/.exec(iso || "");
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) : null;
};
const parts12 = (ms) => { const d = new Date(ms); const h = d.getUTCHours(); return { t: \`\${pad(h % 12 || 12)}:\${pad(d.getUTCMinutes())}\`, ap: h >= 12 ? "PM" : "AM" }; };
const tStr = (ms) => { const p = parts12(ms); return \`\${p.t} \${p.ap}\`; };
const dStr = (ms) => { const d = new Date(ms); return \`\${MONTHS[d.getUTCMonth()]} \${pad(d.getUTCDate())}, \${d.getUTCFullYear()}\`; };
const dtStr = (ms) => \`\${dStr(ms)} \${tStr(ms)}\`;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const row = (label, val) => (val && (!Array.isArray(val) || val.length)) ? \`<p><strong>\${label}:</strong> \${esc(Array.isArray(val) ? val.join(", ") : val)}</p>\` : "";

function renderPatient(p) {
  const initials = (p.name || "?").split(/\\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const item = (k, v) => v ? \`<div><dt>\${k}</dt><dd>\${esc(Array.isArray(v) ? v.join(", ") : v)}</dd></div>\` : "";
  const dob = wall(p.birthDate);
  document.getElementById("patientCard").innerHTML = \`
    <div class="avatar">\${esc(initials)}</div>
    <h1>\${esc(p.name)}</h1>
    <div class="sub"><span class="badge">\${esc(p.gender || "")}</span> \${p.mrn ? "· MRN " + esc(p.mrn) : ""}</div>
    <dl>
      \${item("Date of birth", dob ? dStr(dob) : "")}
      \${item("Phone", p.phone)}
      \${item("Email", p.email)}
      \${item("Address", p.address)}
      \${item("Marital status", p.maritalStatus)}
      \${item("Language", p.language)}
    </dl>\`;
}

/* ---------- modal ---------- */
function showModal(html) {
  document.getElementById("modal").innerHTML = \`<button class="close" id="closeBtn">Close</button>\` + html;
  document.getElementById("overlay").classList.add("open");
  document.getElementById("closeBtn").onclick = closeModal;
}
function closeModal() { document.getElementById("overlay").classList.remove("open"); }
document.getElementById("overlay").addEventListener("click", (ev) => { if (ev.target.id === "overlay") closeModal(); });
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeModal(); });

function practitionerBlock(x) {
  return \`<div class="sec"><h3>Practitioner</h3>\${row("Name", x.practitioner.name)}\${row("Phone", x.practitioner.phone)}\${row("Email", x.practitioner.email)}</div>\`;
}
function orgBlock(x) {
  return \`<div class="sec"><h3>Organization</h3>\${row("Name", x.organization.name)}\${row("Address", x.organization.address)}\${row("Phone", x.organization.phone)}\${row("Email", x.organization.email)}\${x.location ? row("Location", x.location.name) : ""}</div>\`;
}
function openEncounter(x) {
  showModal(\`
    <h2>\${esc(x.visitType)}</h2>
    <div class="sub">\${esc(dtStr(x.sMs))} → \${esc(x.sMs - x.sMs % DAY === x.eMs - x.eMs % DAY ? tStr(x.eMs) : dtStr(x.eMs))}</div>
    <div class="sec"><h3>Visit</h3>
      \${row("Visit type", x.visitType)}\${row("Status", x.ecwStatus || x.status)}\${row("Class", x.encounterClass)}\${row("Disposition", x.disposition)}
      \${row("From", dtStr(x.sMs))}\${row("To", dtStr(x.eMs))}
    </div>
    \${practitionerBlock(x)}\${orgBlock(x)}\`);
}
function openProvider(x) { showModal(\`<h2>\${esc(x.practitioner.name)}</h2>\${practitionerBlock(x)}\${orgBlock(x)}\`); }

/* ---------- day view ---------- */
let EVENTS = [];
let currentDay = 0;

function layout(list, dayStart, dayEnd) {
  const minMs = (22 / H) * HOUR;
  const items = list.map((e) => {
    const s = Math.max(e.sMs, dayStart), en = Math.min(e.eMs, dayEnd);
    return { e, s, en, eff: Math.max(en, s + minMs) };
  }).sort((a, b) => a.s - b.s);
  const out = []; let cluster = [], clusterEnd = -1, lanesEnd = [];
  const flush = () => { cluster.forEach((i) => (i.lanes = lanesEnd.length)); out.push(...cluster); cluster = []; lanesEnd = []; clusterEnd = -1; };
  items.forEach((it) => {
    if (cluster.length && it.s >= clusterEnd) flush();
    let l = lanesEnd.findIndex((x) => x <= it.s);
    if (l < 0) l = lanesEnd.length;
    lanesEnd[l] = it.eff; it.lane = l; cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.eff);
  });
  flush();
  return out;
}

function renderDay(keepScroll) {
  const prevTop = document.getElementById("scroller")?.scrollTop || 0;
  const dayStart = currentDay, dayEnd = currentDay + DAY;
  const todays = EVENTS.filter((e) => e.sMs < dayEnd && e.eMs > dayStart);

  const groups = new Map();
  todays.forEach((e) => { const k = e.practitioner.name || "Unassigned"; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); });
  const cols = groups.size ? [...groups.entries()] : [["No encounters", []]];

  const timeCol = () => {
    let s = "";
    for (let h = 0; h < 24; h++) { const p = parts12(Date.UTC(2000, 0, 1, h, 0)); s += \`<div style="top:calc(var(--h) * \${h})">\${p.t} <small>\${p.ap}</small></div>\`; }
    return \`<div class="tl">\${s}</div>\`;
  };

  let head = \`<div class="hd"></div>\`, body = timeCol();
  cols.forEach(([name, list]) => {
    const first = list[0];
    head += \`<div class="hd"><b>\${esc(name)}</b><br>\${first ? \`<i class="info" data-ev="\${esc(first.id)}" title="Practitioner details">i</i>\` : ""}</div>\`;
    const evs = layout(list, dayStart, dayEnd).map((it) => {
      const top = ((it.s - dayStart) / HOUR) * H;
      const height = Math.max(((it.en - it.s) / HOUR) * H, 22);
      const small = height < 40;
      const range = \`\${tStr(it.s)} – \${tStr(it.en)}\`;
      return \`<div class="ev" data-ev="\${esc(it.e.id)}" title="\${esc(it.e.visitType + " • " + range)}"
        style="top:\${top}px;height:\${height}px;left:\${(it.lane / it.lanes) * 100}%;width:calc(\${100 / it.lanes}% - 2px)">
        \${small ? \`<b>\${esc(tStr(it.s))} · \${esc(it.e.visitType)}</b>\` : \`<b>\${esc(it.e.visitType)}</b><span>\${esc(range)}</span>\`}</div>\`;
    }).join("");
    body += \`<div class="col"><div class="work" style="top:calc(var(--h) * \${WORK_START});height:calc(var(--h) * \${WORK_END - WORK_START})"></div>\${evs}</div>\`;
  });
  head += \`<div class="hd"></div>\`; body += timeCol();

  const grid = document.getElementById("grid");
  grid.style.gridTemplateColumns = \`92px repeat(\${cols.length}, minmax(220px, 1fr)) 92px\`;
  grid.innerHTML = head + body;

  document.getElementById("dayLabel").textContent = dStr(currentDay);
  document.getElementById("dayCount").textContent = todays.length ? \`\${todays.length} encounter\${todays.length > 1 ? "s" : ""}\` : "No encounters";
  document.getElementById("datePick").value = isoDay(currentDay);
  document.getElementById("jump").value = "";

  const scroller = document.getElementById("scroller");
  if (keepScroll) { scroller.scrollTop = prevTop; return; }
  const firstTop = todays.length ? Math.min(...todays.map((e) => ((Math.max(e.sMs, dayStart) - dayStart) / HOUR) * H)) : WORK_START * H;
  scroller.scrollTop = Math.max(firstTop - 120, 0);
}

function setDay(ms) { currentDay = ms - (ms % DAY); renderDay(); }

const toEvent = (e) => {
  const sMs = wall(e.start);
  if (sMs === null) return null;
  let eMs = e.end ? wall(e.end) : null;
  if (eMs === null || eMs <= sMs) eMs = sMs + 15 * 60000;
  return { ...e, sMs, eMs };
};

let jumpSig = "";
function updateJump() {
  const counts = new Map();
  EVENTS.forEach((e) => { const d = e.sMs - (e.sMs % DAY); counts.set(d, (counts.get(d) || 0) + 1); });
  const days = [...counts.keys()].sort((a, b) => a - b);
  const sig = days.map((d) => d + ":" + counts.get(d)).join(",");
  if (sig !== jumpSig) {
    jumpSig = sig;
    document.getElementById("jump").innerHTML = \`<option value="">Jump to encounter day…</option>\` +
      days.map((d) => \`<option value="\${d}">\${esc(dStr(d))} (\${counts.get(d)})</option>\`).join("");
  }
  return days;
}

/* ---------- background loading of remaining pages ---------- */
let serverCount = 0, pollTimer = null;
function setStatus(kind, n) {
  const el = document.getElementById("loadStatus");
  if (!el) return;
  if (kind === "loading") el.textContent = \`⟳ Loading more… (\${n} loaded)\`;
  else if (kind === "done") {
    el.textContent = \`✓ All \${n} loaded\`;
    setTimeout(() => { if (el.textContent.startsWith("✓")) el.textContent = ""; }, 4000);
  } else {
    el.innerHTML = \`⚠ Couldn’t load all encounters (\${n} loaded) <button class="btn" id="retryBtn">Retry</button>\`;
    document.getElementById("retryBtn").onclick = () => { setStatus("loading", serverCount); poll(true); };
  }
}

async function poll(retry) {
  clearTimeout(pollTimer);
  let again = true;
  try {
    const r = await fetch(\`/api/encounters?sid=\${encodeURIComponent(SID)}&since=\${serverCount}\${retry ? "&retry=1" : ""}\`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || "Failed");
    serverCount += d.items.length;
    const fresh = d.items.map(toEvent).filter(Boolean);
    if (fresh.length) { EVENTS.push(...fresh); updateJump(); renderDay(true); }   // refresh in place, keep scroll
    if (d.error) { setStatus("error", serverCount); again = false; }
    else if (d.done) { setStatus("done", serverCount); again = false; }
    else setStatus("loading", serverCount);
  } catch (e) { setStatus("error", serverCount); again = false; }
  if (again) pollTimer = setTimeout(() => poll(false), 1500);
}

function buildCalendar(events, loading) {
  EVENTS = events;
  document.getElementById("main").innerHTML = \`
    <div class="dv">
      <div class="dv-bar">
        <button class="btn" id="todayBtn">Today</button>
        <div class="mid"><button class="nav" id="prev" aria-label="Previous day">&#8249;</button><span id="dayLabel"></span><button class="nav" id="next" aria-label="Next day">&#8250;</button><span id="dayCount" style="font-size:12px;opacity:.85"></span><span class="ls" id="loadStatus"></span></div>
        <input type="date" id="datePick">
        <select id="jump"><option value="">Jump to encounter day…</option></select>
      </div>
      <div class="dv-scroll" id="scroller"><div class="grid" id="grid"></div></div>
    </div>\`;

  document.getElementById("prev").onclick = () => setDay(currentDay - DAY);
  document.getElementById("next").onclick = () => setDay(currentDay + DAY);
  document.getElementById("todayBtn").onclick = () => { const n = new Date(); setDay(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())); };
  document.getElementById("datePick").onchange = (e) => { const t = wall(e.target.value); if (t !== null) setDay(t); };
  document.getElementById("jump").onchange = (e) => { if (e.target.value) setDay(+e.target.value); };
  document.getElementById("grid").addEventListener("click", (ev) => {
    const info = ev.target.closest(".info"), evEl = ev.target.closest(".ev");
    const id = (info || evEl)?.dataset.ev;
    const x = EVENTS.find((e) => e.id === id);
    if (!x) return;
    info ? openProvider(x) : openEncounter(x);
  });

  // Start on the encounter day closest to today (decided once, from the first page)
  const days = updateJump();
  const n = new Date(), today = Date.UTC(n.getFullYear(), n.getMonth(), n.getDate());
  const start = days.length ? days.reduce((a, b) => (Math.abs(b - today) < Math.abs(a - today) ? b : a)) : today;
  setDay(start);

  if (loading) { setStatus("loading", serverCount); pollTimer = setTimeout(() => poll(false), 1000); }
}

(async function init() {
  try {
    const r = await fetch("/api/data?sid=" + encodeURIComponent(SID));
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Failed");

    renderPatient(data.patient);

    if (!data.encounters) {
      document.getElementById("main").style.display = "none";
      document.querySelector(".wrap").style.gridTemplateColumns = "minmax(0, 480px)";
      return;
    }
    serverCount = data.encounters.length;
    buildCalendar(data.encounters.filter((e) => e.start).map(toEvent).filter(Boolean), data.loading);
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
    const out = {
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
    };

    if (FETCH_ENCOUNTERS) {
      // First page only is awaited. Remaining pages load in the background.
      if (!session.encInit) {
        session.encInit = (async () => {
          session.enc = { items: [], seen: new Set(), pages: 0, nextUrl: null, done: false, running: false, error: null };
          await processPage(session, `Encounter?patient=${session.patient}`);
          if (session.enc.nextUrl) runBackground(session);
          else session.enc.done = true;
        })().catch((e) => {
          session.encInit = null;
          session.enc = null;
          throw e;
        });
      }
      await session.encInit;
      const st = session.enc;
      out.encounters = st.items;
      out.loading = !st.done && !st.error;
    }

    res.json(out);
  } catch (err) {
    console.error("Data Error:", err.response?.data || err.message);
    res.status(err.response?.status || 500).json({ error: "FHIR fetch failed", details: err.response?.data || err.message });
  }
});

// UI polls this for encounters that arrived after the first page.
// ?since=N returns only items after the first N; ?retry=1 resumes after an error.
app.get("/api/encounters", (req, res) => {
  const session = sessionStore[getSid(req)];
  if (!session?.access_token) return res.status(401).json({ error: "Not logged in. Launch from the EHR again." });
  const st = session.enc;
  if (!st) return res.json({ items: [], total: 0, done: true, error: null });
  if (req.query.retry && st.error && !st.running) runBackground(session);
  const since = Math.max(parseInt(req.query.since, 10) || 0, 0);
  res.json({ items: st.items.slice(since), total: st.items.length, done: st.done, error: st.error, pages: st.pages });
});

app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
