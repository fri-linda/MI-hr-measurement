/* The page nis.html: the patient record (vital signs over a chosen time) and a simulated measuring
 * device. Login is in login.js. The vital signs come from GET /vitals (a simulated home monitor),
 * the patient's own heart rate measurements (Camera Pulse, the simulator) from GET /measurements. */
"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const pad = x => String(x).padStart(2, "0");
  const fmtTime = ms => { const d = new Date(ms); return `${d.getDate()}. ${d.getMonth() + 1}. ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  // own measurements can come seconds apart: today with seconds, older with the date
  const fmtOwn = ms => { const d = new Date(ms);
    return d.toDateString() === new Date().toDateString() ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : fmtTime(ms); };
  const HOUR = 3600 * 1000;

  let me = null;                  // the answer of GET /me
  let patient = "";               // whose record is shown
  let P = null, monitor = [];     // parameters and points of the home monitor (GET /vitals)
  let rows = [];                  // own heart rate measurements (GET /measurements)
  let hours = 168, sel = "own";    // the time shown and the chosen vital sign

  // ----- Loading -----

  async function loadVitals() {
    if (!me || !patient) return;
    const r = await MI.api("/vitals?days=7" + (me.teacher ? "&patient=" + encodeURIComponent(patient) : ""), { key: Login.token });
    if (r.ok) { P = r.data.params; monitor = r.data.points; }
  }
  let busy = false;
  async function refresh() {
    if (!me || busy) return;
    busy = true;
    try {
      const q = me.teacher ? "?group=" + encodeURIComponent($("groupSel").value || "") : "";
      const r = await MI.api("/measurements" + q, { key: Login.token });
      if (r.status === 401) { Login.logout(); return; }
      rows = r.ok ? r.data.measurements : [];
      render();
    } catch (e) { note("The server is not available: " + e.message); }
    finally { busy = false; }
  }
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  setInterval(() => { if (!document.hidden) loadVitals().then(render); }, 10 * 60 * 1000);

  // The teacher chooses a group and a patient
  async function loadPatients() {
    const r = await MI.api("/admin/accounts?group=" + encodeURIComponent($("groupSel").value), { key: Login.token });
    const list = r.ok ? r.data.accounts : [];
    $("patientSel").innerHTML = list.map(a => `<option value="${esc(a.patient)}">${esc(a.username || "slip")} · ${esc(a.patient)}</option>`).join("");
    await choosePatient($("patientSel").value);
  }
  async function choosePatient(p) {
    patient = p || ""; P = null; monitor = [];
    if (!patient) { note(me.teacher ? "There are no patients in this group." : ""); return; }
    await loadVitals(); await refresh();
  }
  function note(text) { $("recordNote").textContent = text; $("recordNote").hidden = !text; $("recordBody").hidden = !!text; }

  // ----- The data of the shown time -----

  function points() {
    const from = Date.now() - hours * HOUR;
    const own = rows.filter(x => x.patient === patient)
                    .map(x => ({ p: "own", t: x.timeMs, v: Math.round(x.bpm), own: true, n: x.n, via: x.via }));
    return monitor.concat(own).filter(x => x.t >= from).sort((a, b) => a.t - b.t);
  }
  const colorVar = p => `var(--c-${p === "own" ? "hr" : p})`;
  const Q = p => p === "own" ? P.hr : P[p];   // own = heart rate, only from Camera Pulse or the simulator
  const fmt = (x, q) => q.lo2 !== undefined ? `${x.v}/${x.v2}` : x.v.toFixed(q.dec);
  const out = x => { const q = Q(x.p); return q.lo !== undefined && (x.v < q.lo || x.v > q.hi || (x.v2 !== undefined && (x.v2 < q.lo2 || x.v2 > q.hi2))); };
  const rangeText = q => q.lo === undefined ? "" : q.lo2 !== undefined ? `reference range ${q.lo} to ${q.hi} / ${q.lo2} to ${q.hi2} ${q.unit}`
                                                : `reference range ${q.lo} to ${q.hi} ${q.unit}`;
  const mean = a => a.reduce((s, v) => s + v, 0) / a.length;

  // ----- Rendering -----

  function render() {
    if (!me || !P) return;
    note("");
    const all = points();
    $("recordTitle").textContent = me.teacher ? `Patient record: ${patient}` : "Patient record";

    // one tile for the own measurements, one per vital sign of the home monitor
    $("vitals").innerHTML = ["own", ...Object.keys(P).filter(k => k !== "hr")].map(k => {
      const q = Q(k);
      const a = all.filter(x => x.p === k), last = a[a.length - 1];
      let sub = "no values in this period";
      if (a.length && q.lo === undefined) {
        const d = last.v - a[0].v; sub = `change ${d >= 0 ? "+" : ""}${d.toFixed(q.dec)} ${q.unit}`;
      } else if (a.length) {
        const n = a.filter(out).length; sub = n ? `<span class="sub bad">${n} of ${a.length} outside</span>` : `all ${a.length} within range`;
      }
      if (k === "own" && !a.length) sub = "no measurements";
      return `<button class="vital${k === "own" ? " own" : ""}${k === sel ? " on" : ""}" data-p="${k}" style="--c: ${colorVar(k)}"><span class="name">${esc(q.name)}</span>` +
             `<span class="val">${last ? esc(fmt(last, q)) : "–"} <small>${esc(q.unit)}</small></span><span class="sub">${sub}</span></button>`;
    }).join("");
    renderDetail(all.filter(x => x.p === sel));
  }

  let shownKey = "";
  function renderDetail(a) {
    const q = Q(sel);
    $("detailTitle").textContent = `${q.name} (${q.unit})`;
    $("detailNote").textContent = [rangeText(q), sel === "own" ? "measured with Camera Pulse or the device simulator, in order of arrival (most recent on the right)" : "home monitoring device, every 4 hours"].filter(Boolean).join("; ");
    const tile = (v, l) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
    if (!a.length) { $("stats").innerHTML = ""; $("mtable").innerHTML = ""; drawChart([], q); return; }
    const last = a[a.length - 1], two = q.lo2 !== undefined;
    const m = two ? `${Math.round(mean(a.map(x => x.v)))}/${Math.round(mean(a.map(x => x.v2)))}` : mean(a.map(x => x.v)).toFixed(q.dec);
    const lo = Math.min(...a.map(x => x.v)), hi = Math.max(...a.map(x => x.v));
    $("stats").innerHTML = tile(esc(fmt(last, q)), "latest") + tile(m, "mean") +
      tile(two ? `${lo} to ${hi}` : `${lo.toFixed(q.dec)} to ${hi.toFixed(q.dec)}`, two ? "systolic lowest to highest" : "lowest to highest") +
      (q.lo === undefined ? tile(`${a.length}`, "values") : tile(`${a.filter(out).length} of ${a.length}`, "outside the reference range"));

    const k = sel + hours + JSON.stringify(a.map(x => [x.t, x.v, x.v2])) + innerWidth;
    if (k !== shownKey) { shownKey = k; drawChart(a, q); }
    $("tableTitle").textContent = `All ${a.length} values`;
    $("mtable").innerHTML = a.slice().reverse().map(x =>
      `<tr><td>${esc(x.own ? fmtOwn(x.t) : fmtTime(x.t))}</td><td class="${out(x) ? "bpm-out" : ""}">${esc(fmt(x, q))} ${esc(q.unit)}</td>` +
      `<td>${x.own ? `<span class="ownsrc">${esc(x.via)}</span>` : "home monitoring device"}</td>` +
      `<td>${x.own ? `<button class="x" title="Delete this measurement" data-del="${x.n}">✕</button>` : ""}</td></tr>`).join("");
  }

  // ----- The chart: values over time, the usual range shaded, values outside it as red triangles -----

  let chartPts = [];
  function drawChart(a, q) {
    const c = $("chart"), dpr = devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
    c.width = W * dpr; c.height = H * dpr;
    const ctx = c.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    chartPts = [];
    const css = getComputedStyle(document.documentElement), v = name => css.getPropertyValue(name).trim();
    const muted = v("--muted"), line = v("--line"), surface = v("--card"), bad = v("--bad");
    const byOrder = sel === "own", c1 = v(`--c-${byOrder ? "hr" : sel}`), c2 = c1;   // diastolic: the same colour, dashed
    if (byOrder) a = a.slice(-30);                // the last 30 measurements, evenly spaced
    const L = 44, R = 12, T = 10, B = 24;
    const now = Date.now(), t0 = now - hours * HOUR;
    const vals = a.flatMap(x => x.v2 !== undefined ? [x.v, x.v2] : [x.v]).concat(q.lo !== undefined ? [q.lo2 ?? q.lo, q.hi] : []);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (!vals.length) { lo = 0; hi = 1; }
    const padV = (hi - lo) * 0.12 || 1; lo -= padV; hi += padV;
    const idx = new Map(a.map((x, i) => [x, i])), n = a.length, padX = 16;
    const X = byOrder ? x => n === 1 ? (L + W - R) / 2 : L + padX + idx.get(x) / (n - 1) * (W - L - R - 2 * padX)
                      : x => L + (x.t - t0) / (now - t0) * (W - L - R);
    const Y = y => T + (hi - y) / (hi - lo) * (H - T - B);
    // usual range
    if (q.lo !== undefined && q.lo2 === undefined) {
      ctx.fillStyle = line; ctx.globalAlpha = .55; ctx.fillRect(L, Y(q.hi), W - L - R, Y(q.lo) - Y(q.hi)); ctx.globalAlpha = 1;
    }
    // value axis
    const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50].find(s => (hi - lo) / s <= 6) || 100;
    ctx.font = "11px system-ui, sans-serif"; ctx.fillStyle = muted; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    for (let y = Math.ceil(lo / step) * step; y <= hi; y += step) {
      ctx.fillText(+y.toFixed(1), L - 6, Y(y));
      ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(L, Y(y)); ctx.lineTo(W - R, Y(y)); ctx.stroke();
    }
    // blood pressure: the two limits as dashed lines
    if (q.lo2 !== undefined) {
      ctx.setLineDash([5, 4]); ctx.strokeStyle = muted;
      for (const y of [q.hi + 1, q.hi2 + 1]) { ctx.beginPath(); ctx.moveTo(L, Y(y)); ctx.lineTo(W - R, Y(y)); ctx.stroke(); }
      ctx.setLineDash([]);
    }
    // time axis: hours for 24 hours, days otherwise
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    const d0 = new Date(t0); d0.setMinutes(0, 0, 0);
    const tickStep = hours <= 24 ? 4 * HOUR : 24 * HOUR;
    let tk = hours <= 24 ? Math.ceil(t0 / (4 * HOUR)) * 4 * HOUR : new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + 1).getTime();
    if (byOrder) {
      const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - L - R) / 90))));
      a.forEach((x, i) => { if (i % every === 0 || i === n - 1) ctx.fillText(fmtOwn(x.t), Math.min(W - R - 34, Math.max(L + 34, X(x))), H - B + 6); });
    } else for (; tk <= now; tk += tickStep) {
      const d = new Date(tk), label = hours <= 24 ? `${pad(d.getHours())}:00` : `${d.getDate()}. ${d.getMonth() + 1}.`;
      const xt = L + (tk - t0) / (now - t0) * (W - L - R);
      if (xt > L + 16 && xt < W - R - 16) ctx.fillText(label, xt, H - B + 6);
    }
    if (!a.length) { ctx.textAlign = "center"; ctx.fillText(byOrder ? "No heart rate values. Measure with Camera Pulse or use the device simulator." : "No values in the selected period", (L + W - R) / 2, H / 2); $("legend").innerHTML = ""; return; }
    // lines
    const series = q.lo2 !== undefined ? [["v", c1], ["v2", c2]] : [["v", c1]];
    for (const [f, col] of series) {
      ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.setLineDash(f === "v2" ? [6, 4] : []); ctx.beginPath();
      a.forEach((x, i) => i ? ctx.lineTo(X(x), Y(x[f])) : ctx.moveTo(X(x), Y(x[f]))); ctx.stroke(); ctx.setLineDash([]);
    }
    // points: outside the range as red triangles
    for (const x of a) for (const [f, col] of series) {
      const px = X(x), py = Y(x[f]);
      const isOut = q.lo !== undefined && (f === "v" ? (x.v < q.lo || x.v > q.hi) : (x.v2 < q.lo2 || x.v2 > q.hi2));
      ctx.beginPath();
      if (isOut) { ctx.moveTo(px, py - 7); ctx.lineTo(px + 6.5, py + 5); ctx.lineTo(px - 6.5, py + 5); ctx.closePath(); }
      else ctx.arc(px, py, byOrder || hours <= 24 ? 4.5 : 3, 0, 2 * Math.PI);
      ctx.fillStyle = isOut ? bad : col; ctx.strokeStyle = surface; ctx.lineWidth = 1.5; ctx.fill(); ctx.stroke();
      chartPts.push({ x: px, y: py, m: x });
    }
    // legend
    const mark = (shape, color) => `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">` +
      ({ c: `<circle cx="6" cy="6" r="4.5" fill="${color}"/>`, s: `<rect x="1.5" y="1.5" width="9" height="9" fill="${color}"/>`,
         t: `<path d="M6 0.8 L11.5 10.8 L0.5 10.8 Z" fill="${color}"/>` })[shape] + `</svg>`;
    const dash = `<svg width="18" height="10" aria-hidden="true"><path d="M0 5 H6 M10 5 H18" stroke="${c1}" stroke-width="2"/></svg>`;
    const items = q.lo2 !== undefined ? [[mark("c", c1), "systolic"], [dash, "diastolic"], ["╌", "limits 140 and 90"]]
                                     : [[mark("c", c1), byOrder ? "measured values (the last 30 in the period)" : "home monitoring device"]];
    if (q.lo !== undefined && q.lo2 === undefined) items.push([`<i style="display:inline-block;width:14px;height:10px;background:var(--line)"></i>`, `reference range ${q.lo} to ${q.hi}`]);
    if (q.lo !== undefined) items.push([mark("t", bad), "outside the reference range"]);
    $("legend").innerHTML = items.map(([m, t]) => `<span>${m} ${esc(t)}</span>`).join("");
  }
  function tipAt(clientX, clientY) {
    const b = $("chart").getBoundingClientRect(), x = clientX - b.left, y = clientY - b.top, tip = $("tip");
    let best = null, d = 16;
    for (const p of chartPts) { const dd = Math.hypot(p.x - x, p.y - y); if (dd < d) { d = dd; best = p; } }
    if (!best) { tip.hidden = true; return; }
    const m = best.m, q = Q(m.p);
    tip.innerHTML = `<b>${esc(fmt(m, q))} ${esc(q.unit)}</b><br>${esc(m.own ? fmtOwn(m.t) : fmtTime(m.t))}<br>${m.own ? esc(m.via) : "home monitoring device"}`;
    tip.hidden = false;
    tip.style.left = Math.max(0, Math.min(best.x + 10, b.width - tip.offsetWidth - 4)) + "px";
    tip.style.top = Math.max(0, best.y - tip.offsetHeight - 8) + "px";
  }
  $("chart").onmousemove = e => tipAt(e.clientX, e.clientY);
  $("chart").onclick = e => tipAt(e.clientX, e.clientY);
  $("chart").onmouseleave = () => { $("tip").hidden = true; };
  addEventListener("resize", () => { shownKey = ""; render(); });

  // ----- Choices -----

  $("vitals").onclick = e => { const b = e.target.closest(".vital"); if (b) { sel = b.dataset.p; render(); } };
  document.querySelectorAll("#range button").forEach(b => b.onclick = () => {
    hours = +b.dataset.h;
    document.querySelectorAll("#range button").forEach(x => x.classList.toggle("on", x === b));
    render();
  });
  $("groupSel").onchange = loadPatients;
  $("patientSel").onchange = () => choosePatient($("patientSel").value);

  // ----- Export and deleting -----
  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  }
  $("csvBtn").onclick = () => {
    const csv = ["patient,time_utc,parameter,value,value2,unit,source"].concat(points().map(x => {
      const q = Q(x.p);
      return [patient, new Date(x.t).toISOString(), x.p, x.v, x.v2 ?? "", q.unit, x.own ? x.via : "home monitoring device"].join(",");
    }));
    download(`${patient}-${hours}h.csv`, csv.join("\n"), "text/csv");
  };
  $("fhirBtn").onclick = async () => {
    const q = "?patient=" + encodeURIComponent(patient) + (me.teacher ? "&group=" + encodeURIComponent($("groupSel").value) : "");
    const r = await MI.api("/fhir/Observation" + q, { key: Login.token });
    if (r.ok) download(`${patient}-fhir-bundle.json`, JSON.stringify(r.data, null, 2), "application/fhir+json"); else alert(r.error);
  };
  $("mtable").onclick = async e => {
    const n = e.target.dataset.del;
    if (!n || !confirm("Delete this measurement?")) return;
    const r = await MI.api("/measurements/" + n, { method: "DELETE", key: Login.token });
    if (!r.ok) alert(r.error);
    refresh();
  };

  // ----- Simulating a device -----

  const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  // A FHIR Observation with a heart rate in the chosen range, or with one mistake
  function simulated(kind) {
    const bpm = kind === "high" ? rnd(101, 150) : kind === "low" ? rnd(35, 49) : rnd(50, 100);
    const m = { patient: me.patient, bpm, sdnn: rnd(25, 80), start: Date.now() - 30000, dur: 30, tz: -new Date().getTimezoneOffset() };
    m.id = "SIM-" + Math.random().toString(36).slice(2, 10).toUpperCase();
    const o = JSON.parse(MI.buildFHIR(m));
    if (kind === "invalid") {
      const mistakes = [
        () => { o.valueQuantity.code = "bpm"; },                                    // not a UCUM unit
        () => { delete o.subject; },                                                // no patient
        () => { o.valueQuantity.value = String(bpm); },                             // a text, not a number
        () => { o.effectivePeriod.start = o.effectivePeriod.start.slice(0, 19); },  // no time zone
        () => { o.valueQuantity.value = bpm * 10; },                                // impossible value
        () => { o.code.coding[0].code = "8480-6"; },                                // LOINC of systolic pressure
        () => { o.resourceType = "Patient"; },                                      // not an Observation
      ];
      mistakes[rnd(0, mistakes.length - 1)]();
    }
    return JSON.stringify(o, null, 2);
  }
  async function simulate(kind) {
    const text = simulated(kind);
    let r;
    try { r = await MI.send(text, Login.token, "device simulator"); }
    catch (e) { showResult(text, false, false, [], "No answer: " + e.message, "The server is not available"); return; }
    const refused = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found" }[r.status];
    showResult(text, r.accepted, r.dup, r.checks, r.request + "\n\n" + r.answer, refused && `Refused by the server (${r.status} ${refused})`);
    if (r.accepted) { sel = "own"; refresh(); }
  }
  function showResult(text, accepted, dup, checks, answer, title) {
    $("result").hidden = false;
    const v = $("verdict");
    v.className = "verdict " + (!accepted ? "bad" : dup ? "dup" : "ok");
    v.textContent = title || (!accepted ? "Rejected: the message was not stored" : dup ? "Duplicate message: already stored" : "Accepted and stored in the patient record");
    $("sentMsg").innerHTML = MI.highlight(text);
    const sym = { ok: "✓", warn: "!", error: "✗", dup: "=" };
    $("checks").innerHTML = checks.map(c =>
      `<tr><td class="st s-${esc(c.status)}">${sym[c.status] || "?"}</td><td>${esc(c.label)}</td><td>${esc(c.detail)}</td></tr>`).join("") ||
      `<tr><td class="st s-error">✗</td><td>Not checked</td><td>The server refused the request before reading its content.</td></tr>`;
    $("answer").innerHTML = MI.highlight(answer);
  }
  document.querySelectorAll("#sim button").forEach(b => b.onclick = () => simulate(b.dataset.sim));

  // ----- Login -----
  Login.init({ allowTeacher: true, onChange: async m => {
    me = m; rows = []; P = null; monitor = []; patient = ""; $("result").hidden = true; shownKey = "";
    if (!me) return;
    $("teacherPick").hidden = !me.teacher;
    $("simCard").hidden = !!me.teacher;          // the teacher has no record of their own
    if (me.teacher) {
      $("groupSel").innerHTML = me.groups.map(g => `<option>${esc(g.group)}</option>`).join("");
      await loadPatients();
    } else await choosePatient(me.patient);
  } });
})();
