/* The page nis.html: receiving messages, the local ward, and the patient record on the hospital server. */
"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const KEY = "nis-measurements";
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch (e) { return []; } };
  const save = list => localStorage.setItem(KEY, JSON.stringify(list));
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmtTime = ms => isFinite(ms) ? new Date(ms).toLocaleString([], { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }) : "?";
  const params = new URLSearchParams(location.search);
  const withServer = page => page + (params.get("server") ? "?server=" + encodeURIComponent(params.get("server")) : "");
  $("pulseLink").href = withServer("index.html");
  $("srvUrl").textContent = MI.server();
  let lastStoredRaw = null, lastRecord = null, convFmt = "fhir";

  // ----- Mode and login -----
  let mode = localStorage.getItem("nis-mode") || "local";
  let key = localStorage.getItem("nis-key") || "", me = null;      // me: the answer of GET /me
  let rows = [];                                                    // measurements from the server

  function setMode(m) {
    mode = m;
    localStorage.setItem("nis-mode", m);
    document.querySelectorAll("#modeTabs button").forEach(b => b.classList.toggle("on", b.dataset.m === m));
    $("localInfo").hidden = m !== "local";
    $("serverInfo").hidden = m !== "server";
    $("localWard").hidden = m !== "local";
    $("result").hidden = true;
    showLogin();
    if (m === "local") renderLocal(); else refresh();
  }
  function showLogin() {
    const on = mode === "server" && !!me;
    $("loginForm").hidden = !!me; $("loggedIn").hidden = !me;
    $("record").hidden = !on;
    $("sharing").hidden = !on || me.teacher;
    $("groupPick").hidden = !me || !me.teacher;
    if (me) $("whoAmI").textContent = me.teacher ? "the teacher"
      : `${me.username ? me.username + ", patient " : ""}${me.patient} (group ${me.group})`;
    if (me && !me.teacher) $("codePatient").value = me.patient;
  }
  async function login(k) {
    $("loginErr").hidden = true;
    try {
      const r = await MI.api("/me", { key: k });
      if (!r.ok) {
        $("loginErr").textContent = r.error; $("loginErr").hidden = false;
        if (r.status === 401) localStorage.removeItem("nis-key");
        return;
      }
      key = k; me = r.data; localStorage.setItem("nis-key", k);
      if (me.teacher) $("groupSel").innerHTML = me.groups.map(g => `<option>${esc(g.group)}</option>`).join("");
      showLogin(); refresh();
    } catch (e) { $("loginErr").textContent = "The hospital server cannot be reached: " + e.message; $("loginErr").hidden = false; }
  }
  $("loginBtn").onclick = async () => {
    const code = $("keyIn").value.trim();
    if (code) return login(code);
    // username and password -> a token, which is then the bearer token of all requests
    $("loginErr").hidden = true;
    try {
      const r = await MI.api("/login", { method: "POST", body: { username: $("userIn").value.trim(), password: $("passIn").value } });
      $("passIn").value = "";
      if (r.ok) return login(r.data.token);
      $("loginErr").textContent = r.error; $("loginErr").hidden = false;
    } catch (e) { $("loginErr").textContent = "The hospital server cannot be reached: " + e.message; $("loginErr").hidden = false; }
  };
  $("logoutBtn").onclick = () => {
    if (key) MI.api("/logout", { method: "POST", key }).catch(() => {});
    key = ""; me = null; rows = []; localStorage.removeItem("nis-key");
    $("patientSel").innerHTML = ""; showLogin(); $("result").hidden = true;
  };

  // ----- Receiving -----

  function record(p, n) {
    return { id: p.id || ("NIS-" + n), patient: p.patient, bpm: Number(p.value), situation: MI.situationOf(p.note),
             sdnn: p.sdnn === null ? 0 : Math.round(p.sdnn), start: p.timeMs, dur: p.dur || 0, tz: p.tz || 0 };
  }

  // Only in this browser: the checks run here and the measurement goes to local storage
  function receiveLocal(text, via) {
    const list = load(), p = NIS.parse(text);
    const checks = NIS.check(p, !!p.id && list.some(x => x.id === p.id));
    const accepted = !checks.some(c => c.status === "error"), dup = checks.some(c => c.status === "dup");
    let storedN = null;
    if (accepted && !dup) {
      storedN = list.length ? Math.max(...list.map(x => x.n)) + 1 : 1;
      list.push({ n: storedN, id: p.id || ("NIS-" + storedN), patient: p.patient, bpm: Number(p.value),
                  sdnn: p.sdnn, timeMs: p.timeMs, tz: p.tz, dur: p.dur, format: p.format, via, received: Date.now() });
      save(list);
      lastStoredRaw = text;
    }
    lastRecord = accepted ? record(p, storedN) : null;
    show(p.format, checks, accepted, dup, NIS.answerText(p, checks, accepted, dup, storedN), text, via);
    renderLocal();
  }

  // On the hospital server: the message goes over the network with the access code
  async function receiveServer(text, via) {
    const p = NIS.parse(text);
    if (!me) { $("keyIn").focus(); alert("Log in first: the server accepts messages only with an access code."); return; }
    try {
      const r = await MI.send(text, key, via);
      if (r.accepted && !r.dup) lastStoredRaw = text;
      lastRecord = r.accepted ? record(p, 0) : null;
      show(p.format, r.checks, r.accepted, r.dup, r.request + "\n\n" + r.answer, text, via + ", sent to the hospital server");
      if (r.status === 401 || r.status === 403 || r.status === 404)
        $("verdict").textContent = `Refused by the server (${r.status} ${{ 401: "Unauthorized", 403: "Forbidden", 404: "Not Found" }[r.status]})`;
      refresh();
    } catch (e) {
      lastRecord = null;
      show(p.format, [], false, false, "No answer: " + e.message, text, via);
      $("verdict").textContent = "The hospital server cannot be reached";
    }
  }

  function receive(text, via) {
    text = text.trim();
    if (!text) return;
    if (mode === "server") receiveServer(text, via); else receiveLocal(text, via);
  }

  function show(format, checks, accepted, dup, answer, text, via) {
    $("result").hidden = false;
    const v = $("verdict"), patient = (lastRecord && lastRecord.patient) || "";
    v.className = "verdict " + (!accepted ? "bad" : dup ? "dup" : "ok");
    v.textContent = !accepted ? "Rejected: the message was not stored"
                  : dup ? "Accepted, but received before: not stored again"
                  : `Accepted and stored for patient ${patient}`;
    $("via").textContent = `Received ${via} as ${format}.`;
    $("rawMsg").textContent = text.replace(/\r/g, "\n");
    const sym = { ok: "✓", warn: "!", error: "✗", dup: "=" };
    $("checks").innerHTML = checks.map(c =>
      `<tr><td class="st s-${esc(c.status)}">${sym[c.status] || "?"}</td><td>${esc(c.label)}</td><td>${esc(c.detail)}</td></tr>`).join("") ||
      `<tr><td class="st s-error">✗</td><td>Not checked</td><td>The server refused the request before reading its content: see its answer below.</td></tr>`;
    $("answer").textContent = answer;
    $("convBox").hidden = !lastRecord || !isFinite(lastRecord.start);
    if (!$("convBox").hidden) showConv(convFmt);
    $("result").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function showConv(fmt) {
    convFmt = fmt;
    document.querySelectorAll("#convTabs button").forEach(b => b.classList.toggle("on", b.dataset.c === fmt));
    $("convMsg").textContent = fmt === "fhir" ? MI.buildFHIR(lastRecord, true) : MI.buildHL7(lastRecord).replace(/\r/g, "\n");
  }

  // ----- The local ward -----

  function renderLocal() {
    const list = load().slice().sort((a, b) => b.received - a.received);
    $("wardEmpty").hidden = list.length > 0;
    $("ward").innerHTML = list.map(x => {
      const out = x.bpm < 60 || x.bpm > 100;
      return `<tr><td>${esc(x.patient)}</td><td class="${out ? "bpm-out" : ""}">${esc(x.bpm)} /min</td>` +
             `<td>${x.sdnn === null || x.sdnn === undefined ? "–" : Math.round(x.sdnn) + " ms"}</td><td>${esc(fmtTime(x.timeMs))}</td>` +
             `<td>${esc(x.format)}, ${esc(x.via)}</td></tr>`;
    }).join("");
  }

  // ----- The patient record on the server -----

  // Situation: categorical colour (fixed order, validated palette) and a shape, so colour is never alone
  const SIT = { rest: { label: "at rest", shape: "circle" }, exercise: { label: "after 20 squats", shape: "triangle" },
                recovery: { label: "2 min later", shape: "square" }, "": { label: "not stated", shape: "diamond" } };
  const dark = () => matchMedia("(prefers-color-scheme: dark)").matches;
  const sitColor = s => (dark() ? { rest: "#338ced", exercise: "#e76624", recovery: "#00a888", "": "#9c9c9c" }
                                : { rest: "#257de0", exercise: "#f47230", recovery: "#00b894", "": "#8a8a8a" })[s || ""];

  let busy = false;
  async function refresh() {
    if (mode !== "server" || !me || busy) return;
    busy = true;
    try {
      const q = me.teacher ? "?group=" + encodeURIComponent($("groupSel").value || "") : "";
      const [r, m] = await Promise.all([MI.api("/measurements" + q, { key }), me.teacher ? null : MI.api("/me", { key })]);
      if (r.status === 401) {
        $("logoutBtn").click();
        $("loginErr").textContent = "The access code is no longer valid."; $("loginErr").hidden = false;
        return;
      }
      rows = r.ok ? r.data.measurements : [];
      if (m && m.ok) me = m.data;
      fillPatients();
      renderRecord();
      if (!me.teacher) renderSharing();
    } catch (e) { $("recordNote").textContent = "The hospital server cannot be reached: " + e.message; }
    finally { busy = false; }
  }
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);

  function fillPatients() {
    const own = me.teacher ? [] : [me.patient];
    const others = [...new Set(rows.map(x => x.patient).concat(me.sharedWithMe || []))].filter(p => !own.includes(p)).sort();
    const list = own.concat(others), cur = $("patientSel").value;
    const label = p => me.teacher ? p : p === me.patient ? `${p} (me)` : `${p} (shared with me)`;
    const html = list.map(p => `<option value="${esc(p)}">${esc(label(p))}</option>`).join("");
    if ($("patientSel").innerHTML !== html) $("patientSel").innerHTML = html;
    if (list.includes(cur)) $("patientSel").value = cur;
  }

  let shownKey = "";
  function renderRecord() {
    const patient = $("patientSel").value;
    const list = rows.filter(x => x.patient === patient).sort((a, b) => a.timeMs - b.timeMs);
    $("recordTitle").textContent = patient ? `Record of ${patient}` : "Patient record";
    $("recordNote").textContent = !patient ? (me.teacher ? "No patients with measurements in this group yet." : "")
      : list.length ? `${list.length} measurement(s) from the last ${me.keptDays || 7} days.`
      : "No measurements yet. Send one from Camera Pulse or receive one above.";
    $("recordBody").hidden = !list.length;
    if (!list.length) { shownKey = ""; return; }
    // redraw only when something changed (the list is refreshed every 5 seconds)
    const k = patient + JSON.stringify(list.map(x => [x.n, x.bpm, x.situation])) + innerWidth + dark();
    if (k === shownKey) return;
    shownKey = k;

    const bpm = list.map(x => x.bpm), mean = bpm.reduce((a, b) => a + b, 0) / bpm.length;
    const out = list.filter(x => x.bpm < 60 || x.bpm > 100).length, last = list[list.length - 1];
    const tile = (v, l) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
    $("stats").innerHTML = tile(`${Math.round(last.bpm)} /min`, "latest") + tile(`${Math.round(mean)} /min`, "mean") +
      tile(`${Math.round(Math.min(...bpm))} to ${Math.round(Math.max(...bpm))}`, "lowest to highest") +
      tile(`${out} of ${list.length}`, "outside 60 to 100");

    const used = Object.keys(SIT).filter(s => list.some(x => (x.situation || "") === s));
    $("legend").innerHTML = used.map(s => `<span>${marker(s)} ${esc(SIT[s].label)}</span>`).join("") +
      `<span><i style="display:inline-block;width:14px;height:10px;background:var(--line)"></i> usual resting range 60 to 100 /min</span>`;
    drawChart(list);
    renderCompare(list);

    const own = !me.teacher && patient === me.patient;
    $("mtable").innerHTML = list.slice().reverse().map(x =>
      `<tr><td>${esc(fmtTime(x.timeMs))}</td><td>${marker(x.situation || "")} ${esc(SIT[x.situation || ""].label)}</td>` +
      `<td class="${x.bpm < 60 || x.bpm > 100 ? "bpm-out" : ""}">${Math.round(x.bpm)} /min</td>` +
      `<td>${x.sdnn === null ? "–" : Math.round(x.sdnn) + " ms"}</td><td>${esc(x.format)}, ${esc(x.via)}</td>` +
      `<td>${own || me.teacher ? `<button class="x" title="Delete this measurement" data-del="${x.n}">✕</button>` : ""}</td></tr>`).join("");
  }

  function marker(s) {
    const c = sitColor(s), shape = SIT[s || ""].shape;
    const path = { circle: `<circle cx="6" cy="6" r="4.5"/>`, square: `<rect x="1.8" y="1.8" width="8.4" height="8.4"/>`,
                   triangle: `<path d="M6 1 L11 10.5 L1 10.5 Z"/>`, diamond: `<path d="M6 0.8 L11.2 6 L6 11.2 L0.8 6 Z"/>` }[shape];
    return `<svg width="12" height="12" viewBox="0 0 12 12" fill="${c}" aria-hidden="true">${path}</svg>`;
  }

  // Heart rate over time: one axis, the usual range as a band, the situation as colour and shape
  let chartPts = [];
  function drawChart(list) {
    const c = $("chart"), dpr = devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
    c.width = W * dpr; c.height = H * dpr;
    const ctx = c.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue("--muted").trim(), line = css.getPropertyValue("--line").trim(), surface = css.getPropertyValue("--card").trim();
    const L = 40, R = 12, T = 10, B = 26;
    const lo = Math.min(50, Math.floor(Math.min(...list.map(x => x.bpm)) / 10) * 10);
    const hi = Math.max(130, Math.ceil(Math.max(...list.map(x => x.bpm)) / 10) * 10);
    // measurements in their order, evenly spaced: a session of rest, exercise and recovery takes minutes,
    // the whole record days, so a true time axis would squeeze each session into one line
    const n = list.length, pad = 18;
    const X = i => n === 1 ? (L + W - R) / 2 : L + pad + i / (n - 1) * (W - L - R - 2 * pad);
    const Y = b => T + (hi - b) / (hi - lo) * (H - T - B);
    // the usual resting range and a recessive grid
    ctx.fillStyle = line; ctx.globalAlpha = .55; ctx.fillRect(L, Y(100), W - L - R, Y(60) - Y(100)); ctx.globalAlpha = 1;
    ctx.font = "11px system-ui, sans-serif"; ctx.fillStyle = muted; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    for (let b = Math.ceil(lo / 20) * 20; b <= hi; b += 20) {
      ctx.fillText(b, L - 6, Y(b));
      ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(L, Y(b)); ctx.lineTo(W - R, Y(b)); ctx.stroke();
    }
    ctx.save(); ctx.translate(10, (T + H - B) / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = "center"; ctx.fillText("/min", 0, 0); ctx.restore();
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 95))));
    list.forEach((x, i) => { if (i % every === 0 || i === n - 1 && n <= 12) ctx.fillText(fmtTime(x.timeMs), Math.min(W - R - 36, Math.max(L + 36, X(i))), H - B + 6); });
    // trend line, then the points with a ring of the surface colour
    ctx.strokeStyle = muted; ctx.lineWidth = 2; ctx.beginPath();
    list.forEach((x, i) => i ? ctx.lineTo(X(i), Y(x.bpm)) : ctx.moveTo(X(i), Y(x.bpm))); ctx.stroke();
    chartPts = list.map((x, i) => ({ x: X(i), y: Y(x.bpm), m: x }));
    for (const p of chartPts) {
      const s = p.m.situation || "", r = 5.5;
      ctx.beginPath();
      if (SIT[s].shape === "circle") ctx.arc(p.x, p.y, r, 0, 2 * Math.PI);
      else if (SIT[s].shape === "square") ctx.rect(p.x - r * .85, p.y - r * .85, r * 1.7, r * 1.7);
      else if (SIT[s].shape === "triangle") { ctx.moveTo(p.x, p.y - r * 1.1); ctx.lineTo(p.x + r, p.y + r * .8); ctx.lineTo(p.x - r, p.y + r * .8); ctx.closePath(); }
      else { ctx.moveTo(p.x, p.y - r * 1.15); ctx.lineTo(p.x + r * 1.15, p.y); ctx.lineTo(p.x, p.y + r * 1.15); ctx.lineTo(p.x - r * 1.15, p.y); ctx.closePath(); }
      ctx.fillStyle = sitColor(s); ctx.strokeStyle = surface; ctx.lineWidth = 2; ctx.fill(); ctx.stroke();
    }
  }
  function tipAt(clientX, clientY) {
    const b = $("chart").getBoundingClientRect(), x = clientX - b.left, y = clientY - b.top, tip = $("tip");
    let best = null, d = 18;
    for (const p of chartPts) { const dd = Math.hypot(p.x - x, p.y - y); if (dd < d) { d = dd; best = p; } }
    if (!best) { tip.hidden = true; return; }
    const m = best.m;
    tip.innerHTML = `<b>${Math.round(m.bpm)} /min</b>, ${esc(SIT[m.situation || ""].label)}<br>${esc(fmtTime(m.timeMs))}` +
                    (m.sdnn !== null ? `<br>SDNN ${Math.round(m.sdnn)} ms` : "");
    tip.hidden = false;
    tip.style.left = Math.max(0, Math.min(best.x + 10, b.width - tip.offsetWidth - 4)) + "px";
    tip.style.top = Math.max(0, best.y - tip.offsetHeight - 8) + "px";
  }
  $("chart").onmousemove = e => tipAt(e.clientX, e.clientY);
  $("chart").onclick = e => tipAt(e.clientX, e.clientY);
  $("chart").onmouseleave = () => { $("tip").hidden = true; };
  addEventListener("resize", () => { if (!$("record").hidden) renderRecord(); });

  // Rest, exercise and recovery: the latest measurement of each situation
  function renderCompare(list) {
    const latest = s => list.filter(x => x.situation === s).slice(-1)[0];
    const r = latest("rest"), e = latest("exercise"), c = latest("recovery");
    const box = $("compare");
    if (!r || !e) {
      box.innerHTML = `<b>Rest and exercise</b><p>Measure at rest, then right after 20 squats, then again 2 minutes later,
        and choose the situation in Camera Pulse before sending. The comparison appears here.</p>`;
      return;
    }
    const inc = e.bpm - r.bpm;
    let html = `<b>Rest and exercise</b> (the latest measurement of each)` +
      `<p>At rest <b>${Math.round(r.bpm)}</b> /min, after 20 squats <b>${Math.round(e.bpm)}</b> /min: ` +
      `${inc >= 0 ? "up" : "down"} by <b>${Math.abs(Math.round(inc))}</b> /min (${Math.round(Math.abs(inc) / r.bpm * 100)} %).</p>`;
    if (c && inc > 0) {
      const back = (e.bpm - c.bpm) / inc * 100;
      html += `<p>2 minutes later <b>${Math.round(c.bpm)}</b> /min: <b>${Math.round(back)} %</b> of the increase is gone. ` +
              `A trained heart usually returns faster.</p>`;
    } else if (!c) html += `<p>Add a measurement 2 minutes after the exercise to see how fast the heart rate returns.</p>`;
    if (inc <= 0) html += `<p class="note">The heart rate did not rise: was the situation chosen correctly, or was the exercise measured too late?</p>`;
    box.innerHTML = html;
  }

  // ----- Export -----
  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  }
  $("csvBtn").onclick = () => {
    const p = $("patientSel").value, list = rows.filter(x => x.patient === p).sort((a, b) => a.timeMs - b.timeMs);
    const csv = ["patient,measured_utc,situation,heart_rate_per_min,sdnn_ms,duration_s,format"]
      .concat(list.map(x => [x.patient, new Date(x.timeMs).toISOString(), x.situation || "", x.bpm, x.sdnn ?? "", x.dur, `"${x.format}"`].join(",")));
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
    if (!n || !confirm("Delete this measurement from the hospital server?")) return;
    const r = await MI.api("/measurements/" + n, { method: "DELETE", key });
    if (!r.ok) alert(r.error);
    refresh();
  };

  // ----- Sharing (the patient's consent) -----
  function renderSharing() {
    const item = (p, revoke) => `<span style="margin-right:12px">${esc(p)}${revoke ? ` <button class="x" title="Take it back" data-revoke="${esc(p)}">✕</button>` : ""}</span>`;
    $("sharedWith").innerHTML = (me.sharedWith || []).map(p => item(p, true)).join("") || "nobody";
    $("sharedWithMe").innerHTML = (me.sharedWithMe || []).map(p => item(p, false)).join("") || "nobody yet";
  }
  $("shareBtn").onclick = async () => {
    $("shareErr").hidden = true;
    const r = await MI.api("/consent", { method: "POST", key, body: { patient: $("shareIn").value.trim() } });
    if (!r.ok) { $("shareErr").textContent = r.error; $("shareErr").hidden = false; return; }
    $("shareIn").value = ""; refresh();
  };
  $("sharedWith").onclick = async e => {
    const p = e.target.dataset.revoke;
    if (!p) return;
    await MI.api("/consent/" + encodeURIComponent(p), { method: "DELETE", key });
    refresh();
  };
  $("patientSel").onchange = renderRecord;
  $("groupSel").onchange = () => { $("patientSel").innerHTML = ""; refresh(); };

  // ----- Inputs -----

  $("codeBtn").onclick = () => {
    $("codeErr").hidden = true;
    try {
      const m = MI.decodeCode($("codeIn").value);
      m.patient = $("codePatient").value.trim();
      localStorage.setItem("nis-last-patient", m.patient);
      receive($("codeFmt").value === "fhir" ? MI.buildFHIR(m, true) : MI.buildHL7(m), "with a transfer code");
    } catch (e) { $("codeErr").textContent = e.message; $("codeErr").hidden = false; }
  };
  $("codePatient").value = localStorage.getItem("nis-last-patient") || "";
  $("pasteBtn").onclick = () => receive($("pasteIn").value, "as a pasted message");

  // Examples for the exercise "Find the mistake" (A to F). When logged in, they are about you.
  function example(kind) {
    const patient = me && !me.teacher && mode === "server" ? me.patient : "demo-patient";
    const m = { id: "EX-" + Math.random().toString(36).slice(2, 8).toUpperCase(), patient, bpm: 74, sdnn: 45,
                start: Date.now() - 3 * 60000, dur: 30, tz: -new Date().getTimezoneOffset() };
    const fhir = () => MI.buildFHIR(m, true), hl7 = () => MI.buildHL7(m).replace(/\r/g, "\n");
    switch (kind) {
      case "okF": return fhir();
      case "okH": return hl7();
      case "A": return hl7().replace("/min^beats per minute^UCUM", "bpm^^UCUM");
      case "B": return hl7().replace(/PID\|1\|\|[^|]*\|\|[^\n]*/, "PID|1||^^^FRI^PI||Student^Test");
      case "C": return fhir().replace('"value": 74', '"value": "74"');
      case "D": { const o = JSON.parse(fhir()); delete o.effectivePeriod;
                  o.effectiveDateTime = MI.isoTime(m.start, m.tz).slice(0, 19); return JSON.stringify(o, null, 2); }
      case "E": return hl7().replace("||74|/min", "||770|/min").replace("|60-100|N|", "|60-100|H|");
      case "F": return lastStoredRaw || hl7();           // the last stored message once more
    }
  }
  document.querySelectorAll("#examples button").forEach(b => b.onclick = () => { $("pasteIn").value = example(b.dataset.ex); });
  document.querySelectorAll("#convTabs button").forEach(b => b.onclick = () => showConv(b.dataset.c));
  document.querySelectorAll("#modeTabs button").forEach(b => b.onclick = () => setMode(b.dataset.m));
  $("clearBtn").onclick = () => {
    if (!confirm("Delete all measurements stored in this browser?")) return;
    localStorage.removeItem(KEY); renderLocal(); $("result").hidden = true;
  };

  setMode(mode);
  const ready = key ? login(key) : Promise.resolve();
  // A link from Camera Pulse or a QR code: the message is in the part after "#"
  if (location.hash.startsWith("#m=")) {
    ready.then(() => MI.decodeLink(location.hash))
      .then(text => receive(text, "in a link"))
      .catch(e => { $("result").hidden = false; $("verdict").className = "verdict bad";
                    $("verdict").textContent = "The link is damaged: " + e.message; })
      .finally(() => history.replaceState(null, "", location.pathname + location.search));   // a reload must not receive it again
  }
})();
