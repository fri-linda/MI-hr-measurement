/* The page nis.html: login, the patient record, sending messages to the server by hand. */
"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmtTime = ms => isFinite(ms) ? new Date(ms).toLocaleString([], { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }) : "?";
  const params = new URLSearchParams(location.search);
  $("pulseLink").href = "index.html" + (params.get("server") ? "?server=" + encodeURIComponent(params.get("server")) : "");

  let key = localStorage.getItem("nis-key") || "", me = null;      // me: the answer of GET /me
  let rows = [];                                                    // measurements from the server

  // ----- Login: username and password give a token, sent as "Authorization: Bearer <token>" -----

  function show() {
    $("loginForm").hidden = !!me; $("loggedIn").hidden = !me; $("app").hidden = !me;
    if (!me) return;
    $("whoAmI").textContent = me.teacher ? "the teacher" : `${me.username || "slip account"}, patient ID ${me.patient}`;
    $("groupPick").hidden = $("patientPick").hidden = !me.teacher;
    $("simCard").hidden = !!me.teacher;                 // the teacher has no record of their own
  }
  function loginError(msg) { $("loginErr").textContent = msg; $("loginErr").hidden = !msg; }
  async function useToken(k) {
    try {
      const r = await MI.api("/me", { key: k });
      if (!r.ok) { loginError(r.error); if (r.status === 401) localStorage.removeItem("nis-key"); return; }
      key = k; me = r.data; localStorage.setItem("nis-key", k); loginError("");
      if (me.teacher) $("groupSel").innerHTML = me.groups.map(g => `<option>${esc(g.group)}</option>`).join("");
      show(); refresh();
    } catch (e) { loginError("The hospital server cannot be reached: " + e.message); }
  }
  $("loginBtn").onclick = async () => {
    const code = $("keyIn").value.trim();
    if (code) return useToken(code);
    try {
      const r = await MI.api("/login", { method: "POST", body: { username: $("userIn").value.trim(), password: $("passIn").value } });
      $("passIn").value = "";
      if (r.ok) return useToken(r.data.token);
      loginError(r.error);
    } catch (e) { loginError("The hospital server cannot be reached: " + e.message); }
  };
  $("logoutBtn").onclick = () => {
    if (key) MI.api("/logout", { method: "POST", key }).catch(() => {});
    key = ""; me = null; rows = []; localStorage.removeItem("nis-key");
    $("patientSel").innerHTML = ""; $("result").hidden = true; show();
  };

  // ----- The patient record -----

  let busy = false;
  async function refresh() {
    if (!me || busy) return;
    busy = true;
    try {
      const q = me.teacher ? "?group=" + encodeURIComponent($("groupSel").value || "") : "";
      const r = await MI.api("/measurements" + q, { key });
      if (r.status === 401) { $("logoutBtn").click(); loginError("You were logged out. Log in again."); return; }
      rows = r.ok ? r.data.measurements : [];
      fillPatients();
      renderRecord();
    } catch (e) { $("recordNote").textContent = "The hospital server cannot be reached: " + e.message; }
    finally { busy = false; }
  }
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);

  // A student sees only their own record, the teacher chooses a patient of the group
  function fillPatients() {
    const list = me.teacher ? [...new Set(rows.map(x => x.patient))].sort() : [me.patient], cur = $("patientSel").value;
    const html = list.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
    if ($("patientSel").innerHTML !== html) $("patientSel").innerHTML = html;
    if (list.includes(cur)) $("patientSel").value = cur;
  }

  let shownKey = "";
  function renderRecord() {
    const patient = $("patientSel").value;
    const list = rows.filter(x => x.patient === patient).sort((a, b) => a.timeMs - b.timeMs);
    $("recordTitle").textContent = patient ? `Record of patient ${patient}` : "Patient record";
    $("recordNote").textContent = !patient ? (me.teacher ? "No patients with measurements in this group yet." : "")
      : list.length ? `${list.length} measurement(s) from the last ${me.keptDays || 7} days.`
      : "No measurements yet. Send one from Camera Pulse.";
    $("recordBody").hidden = !list.length;
    if (!list.length) { shownKey = ""; return; }
    // redraw only when something changed (the list is refreshed every 5 seconds)
    const k = patient + JSON.stringify(list.map(x => [x.n, x.bpm])) + innerWidth;
    if (k === shownKey) return;
    shownKey = k;

    const bpm = list.map(x => x.bpm), mean = bpm.reduce((a, b) => a + b, 0) / bpm.length;
    const out = list.filter(x => x.bpm < 60 || x.bpm > 100).length, last = list[list.length - 1];
    const tile = (v, l) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
    $("stats").innerHTML = tile(`${Math.round(last.bpm)} /min`, "latest") + tile(`${Math.round(mean)} /min`, "mean") +
      tile(`${Math.round(Math.min(...bpm))} to ${Math.round(Math.max(...bpm))}`, "lowest to highest") +
      tile(`${out} of ${list.length}`, "outside 60 to 100");
    const mark = (shape, color) => `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" style="vertical-align:-1px">` +
      (shape === "c" ? `<circle cx="6" cy="6" r="4.5" fill="${color}"/>` : `<path d="M6 0.8 L11.5 10.8 L0.5 10.8 Z" fill="${color}"/>`) + `</svg>`;
    $("legend").innerHTML = `Heart rate (/min): ${mark("c", "var(--series)")} within the usual resting range 60 to 100 (shaded), ` +
      `${mark("t", "var(--bad)")} outside it.`;
    drawChart(list);

    const own = !me.teacher;
    $("mtable").innerHTML = list.slice().reverse().map(x =>
      `<tr><td>${esc(fmtTime(x.timeMs))}</td>` +
      `<td class="${x.bpm < 60 || x.bpm > 100 ? "bpm-out" : ""}">${Math.round(x.bpm)} /min</td>` +
      `<td>${x.sdnn === null ? "–" : Math.round(x.sdnn) + " ms"}</td><td>${esc(x.format)}, ${esc(x.via)}</td>` +
      `<td>${own || me.teacher ? `<button class="x" title="Delete this measurement" data-del="${x.n}">✕</button>` : ""}</td></tr>`).join("");
  }

  // Heart rate of each measurement in order: one series, the usual range as a band
  let chartPts = [];
  function drawChart(list) {
    const c = $("chart"), dpr = devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
    c.width = W * dpr; c.height = H * dpr;
    const ctx = c.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    const css = getComputedStyle(document.documentElement), v = name => css.getPropertyValue(name).trim();
    const muted = v("--muted"), line = v("--line"), surface = v("--card"), series = v("--series"), bad = v("--bad");
    const L = 40, R = 12, T = 10, B = 26, n = list.length, pad = 18;
    const lo = Math.min(50, Math.floor(Math.min(...list.map(x => x.bpm)) / 10) * 10);
    const hi = Math.max(120, Math.ceil(Math.max(...list.map(x => x.bpm)) / 10) * 10);
    const X = i => n === 1 ? (L + W - R) / 2 : L + pad + i / (n - 1) * (W - L - R - 2 * pad);
    const Y = b => T + (hi - b) / (hi - lo) * (H - T - B);
    ctx.fillStyle = line; ctx.globalAlpha = .55; ctx.fillRect(L, Y(100), W - L - R, Y(60) - Y(100)); ctx.globalAlpha = 1;
    ctx.font = "11px system-ui, sans-serif"; ctx.fillStyle = muted; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    for (let b = Math.ceil(lo / 20) * 20; b <= hi; b += 20) {
      ctx.fillText(b, L - 6, Y(b));
      ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(L, Y(b)); ctx.lineTo(W - R, Y(b)); ctx.stroke();
    }
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 95))));
    list.forEach((x, i) => { if (i % every === 0) ctx.fillText(fmtTime(x.timeMs), Math.min(W - R - 36, Math.max(L + 36, X(i))), H - B + 6); });
    ctx.strokeStyle = series; ctx.lineWidth = 2; ctx.beginPath();
    list.forEach((x, i) => i ? ctx.lineTo(X(i), Y(x.bpm)) : ctx.moveTo(X(i), Y(x.bpm))); ctx.stroke();
    chartPts = list.map((x, i) => ({ x: X(i), y: Y(x.bpm), m: x }));
    // within 60 to 100: a circle; outside: a red triangle (not colour alone)
    for (const p of chartPts) {
      const out = p.m.bpm < 60 || p.m.bpm > 100;
      ctx.beginPath();
      if (out) { ctx.moveTo(p.x, p.y - 7); ctx.lineTo(p.x + 6.5, p.y + 5); ctx.lineTo(p.x - 6.5, p.y + 5); ctx.closePath(); }
      else ctx.arc(p.x, p.y, 5, 0, 2 * Math.PI);
      ctx.fillStyle = out ? bad : series; ctx.strokeStyle = surface; ctx.lineWidth = 2; ctx.fill(); ctx.stroke();
    }
  }
  function tipAt(clientX, clientY) {
    const b = $("chart").getBoundingClientRect(), x = clientX - b.left, y = clientY - b.top, tip = $("tip");
    let best = null, d = 18;
    for (const p of chartPts) { const dd = Math.hypot(p.x - x, p.y - y); if (dd < d) { d = dd; best = p; } }
    if (!best) { tip.hidden = true; return; }
    const m = best.m;
    tip.innerHTML = `<b>${Math.round(m.bpm)} /min</b><br>${esc(fmtTime(m.timeMs))}` + (m.sdnn !== null ? `<br>SDNN ${Math.round(m.sdnn)} ms` : "");
    tip.hidden = false;
    tip.style.left = Math.max(0, Math.min(best.x + 10, b.width - tip.offsetWidth - 4)) + "px";
    tip.style.top = Math.max(0, best.y - tip.offsetHeight - 8) + "px";
  }
  $("chart").onmousemove = e => tipAt(e.clientX, e.clientY);
  $("chart").onclick = e => tipAt(e.clientX, e.clientY);
  $("chart").onmouseleave = () => { $("tip").hidden = true; };
  addEventListener("resize", () => { if (me) renderRecord(); });

  // ----- Export -----
  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  }
  $("csvBtn").onclick = () => {
    const p = $("patientSel").value, list = rows.filter(x => x.patient === p).sort((a, b) => a.timeMs - b.timeMs);
    const csv = ["patient,measured_utc,heart_rate_per_min,sdnn_ms,duration_s,format"]
      .concat(list.map(x => [x.patient, new Date(x.timeMs).toISOString(), x.bpm, x.sdnn ?? "", x.dur, `"${x.format}"`].join(",")));
    download(`${p}.csv`, csv.join("\n"), "text/csv");
  };
  $("fhirBtn").onclick = async () => {
    const p = $("patientSel").value;
    const q = "?patient=" + encodeURIComponent(p) + (me.teacher ? "&group=" + encodeURIComponent($("groupSel").value) : "");
    const r = await MI.api("/fhir/Observation" + q, { key });
    if (r.ok) download(`${p}-fhir-bundle.json`, JSON.stringify(r.data, null, 2), "application/fhir+json"); else alert(r.error);
  };
  $("mtable").onclick = async e => {
    const n = e.target.dataset.del;
    if (!n || !confirm("Delete this measurement?")) return;
    const r = await MI.api("/measurements/" + n, { method: "DELETE", key });
    if (!r.ok) alert(r.error);
    refresh();
  };

  // ----- Simulating a device -----

  let simFmt = "fhir";
  const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  // A message with a value in the chosen range, or with one mistake
  function simulated(kind) {
    const bpm = kind === "high" ? rnd(101, 150) : kind === "low" ? rnd(40, 59) : rnd(60, 100);
    const m = { patient: me.patient, bpm, sdnn: rnd(25, 80), start: Date.now() - 30000, dur: 30, tz: -new Date().getTimezoneOffset() };
    m.id = "SIM-" + Math.random().toString(36).slice(2, 10).toUpperCase();
    if (simFmt === "fhir") {
      const o = JSON.parse(MI.buildFHIR(m));
      if (kind === "invalid") {
        const mistakes = [
          () => { o.valueQuantity.code = "bpm"; },                            // not a UCUM unit
          () => { delete o.subject; },                                        // no patient
          () => { o.valueQuantity.value = String(bpm); },                     // a text, not a number
          () => { o.effectivePeriod.start = o.effectivePeriod.start.slice(0, 19); },   // no time zone
          () => { o.valueQuantity.value = bpm * 10; },                        // impossible value
          () => { o.code.coding[0].code = "8480-6"; },                        // LOINC of systolic pressure
        ];
        mistakes[rnd(0, mistakes.length - 1)]();
      }
      return JSON.stringify(o, null, 2);
    }
    let h = MI.buildHL7(m).replace(/\r/g, "\n");
    if (kind === "invalid") {
      const mistakes = [
        () => h.replace("/min^beats per minute^UCUM", "bpm^^UCUM"),                // not a UCUM unit
        () => h.replace(/PID\|1\|\|[^\n]*/, "PID|1||^^^FRI^PI"),                    // no patient
        () => h.replace(`||${bpm}|/min`, `||${bpm} bpm|/min`),                      // a text, not a number
        () => h.replace(`||${bpm}|/min`, `||${bpm * 10}|/min`),                     // impossible value
        () => h.replace("OBX|1|NM|8867-4^Heart rate^LN", "OBX|1|NM|8480-6^Heart rate^LN"),   // wrong LOINC
        () => h.replace("ORU^R01^ORU_R01", "ADT^A01^ADT_A01"),                      // not an observation result
      ];
      h = mistakes[rnd(0, mistakes.length - 1)]();
    }
    return h;
  }
  async function simulate(kind) {
    const text = simulated(kind);
    let r;
    try { r = await MI.send(text, key, "from the device simulator"); }
    catch (e) { showResult(text, false, false, [], "No answer: " + e.message, "The hospital server cannot be reached"); return; }
    const refused = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found" }[r.status];
    showResult(text, r.accepted, r.dup, r.checks, r.request + "\n\n" + r.answer, refused && `Refused by the server (${r.status} ${refused})`);
    refresh();
  }
  function showResult(text, accepted, dup, checks, answer, title) {
    $("result").hidden = false;
    const v = $("verdict");
    v.className = "verdict " + (!accepted ? "bad" : dup ? "dup" : "ok");
    v.textContent = title || (!accepted ? "Rejected: the message was not stored" : dup ? "Received before: not stored again" : "Accepted and stored in your record");
    $("sentMsg").textContent = text;
    const sym = { ok: "✓", warn: "!", error: "✗", dup: "=" };
    $("checks").innerHTML = checks.map(c =>
      `<tr><td class="st s-${esc(c.status)}">${sym[c.status] || "?"}</td><td>${esc(c.label)}</td><td>${esc(c.detail)}</td></tr>`).join("") ||
      `<tr><td class="st s-error">✗</td><td>Not checked</td><td>The server refused the request before reading its content: see its answer below.</td></tr>`;
    $("answer").textContent = answer;
  }
  document.querySelectorAll("#simFmt button").forEach(b => b.onclick = () => {
    simFmt = b.dataset.f;
    document.querySelectorAll("#simFmt button").forEach(x => x.classList.toggle("on", x === b));
  });
  document.querySelectorAll("#sim button").forEach(b => b.onclick = () => simulate(b.dataset.sim));

  $("patientSel").onchange = renderRecord;
  $("groupSel").onchange = () => { $("patientSel").innerHTML = ""; refresh(); };

  show();
  if (key) useToken(key);
})();
