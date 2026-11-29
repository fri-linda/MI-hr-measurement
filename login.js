/* The same login on Camera Pulse and the hospital system.
 * Username and password (or an access code from a slip, or the teacher key where allowed) give a
 * token, which is kept in this browser and sent as "Authorization: Bearer <token>". Logging in on one
 * page logs in on the other too.
 *
 * The page has: #loginCard (#loginUser, #loginPass, #accessKey, #loginBtn, #loginErr),
 * #account (#accountName, #logoutBtn) in the top bar, and #app with the content for logged-in users.
 *
 *   Login.init({ allowTeacher, onChange(me, token) })     me = answer of GET /me, or null
 */
"use strict";

const Login = (() => {
  const STORE = "nis-token";
  const $ = id => document.getElementById(id);
  let token = localStorage.getItem(STORE) || "", me = null, opts = {};

  function show() {
    $("loginCard").hidden = !!me; $("account").hidden = !me; $("app").hidden = !me;
    if (me) $("accountName").innerHTML = me.teacher ? (me.username ? `<b>${esc(me.username)}</b> · teacher` : "<b>Teacher</b>")
      : `<b>${esc(me.username || "Guest")}</b> · patient ID ${esc(me.patient)}`;
    if (opts.onChange) opts.onChange(me, token);
  }
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  function error(msg) { $("loginErr").textContent = msg || ""; $("loginErr").hidden = !msg; }

  async function useToken(k) {
    try {
      const r = await MI.api("/me", { key: k });
      if (r.ok && (r.data.patient || (r.data.teacher && opts.allowTeacher))) {
        token = k; me = r.data; localStorage.setItem(STORE, k); error("");
      } else {
        me = null;
        if (r.status === 401) { localStorage.removeItem(STORE); token = ""; }
        error(r.ok ? "The teacher key is valid only in the hospital information system. Please sign in with a student account." : r.error);
      }
    } catch (e) { error("The server is not available: " + e.message); }
    show();
  }

  async function submit() {
    const code = $("accessKey").value.trim();
    if (code) return useToken(code);
    $("loginBtn").disabled = true;
    try {
      const r = await MI.api("/login", { method: "POST", body: { username: $("loginUser").value.trim(), password: $("loginPass").value } });
      $("loginPass").value = "";
      if (r.ok) await useToken(r.data.token); else error(r.error);
    } catch (e) { error("The server is not available: " + e.message); }
    finally { $("loginBtn").disabled = false; }
  }

  function logout() {
    if (token) MI.api("/logout", { method: "POST", key: token }).catch(() => {});
    token = ""; me = null; localStorage.removeItem(STORE); show();
  }

  function init(o) {
    opts = o || {};
    $("loginBtn").onclick = submit;
    $("logoutBtn").onclick = logout;
    // an access code from the QR code of a slip: the part after "#" never reaches the web server
    if (location.hash.startsWith("#key=")) {
      token = decodeURIComponent(location.hash.slice(5));
      history.replaceState(null, "", location.pathname + location.search);
    }
    if (!token) { show(); return Promise.resolve(); }
    $("loginCard").hidden = true;                 // a saved login is being checked: show nothing yet
    return useToken(token);
  }

  return { init, logout, get token() { return token; }, get me() { return me; } };
})();
