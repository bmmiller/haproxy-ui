"use strict";
// HAProxyUI front end: plain JS, no build step, no external requests.

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const view = $("#view");
let refreshTimer = null;
let routeToken = 0;

// ------------------------------------------------------------------ api ----
async function api(path, opts = {}) {
  const init = { method: opts.method || "GET", headers: {} };
  if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers["Content-Type"] = "application/json"; }
  const r = await fetch(path, init);
  if (r.status === 401 && path !== "/api/login") { showLogin(); throw new Error("Not logged in"); }
  const data = r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(data?.detail || `HTTP ${r.status}`);
  return data;
}

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`; el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "err" ? 8000 : 4000);
}

async function busy(btn, fn) {
  btn.disabled = true;
  try { return await fn(); } catch (e) { toast(e.message, "err"); } finally { btn.disabled = false; }
}

// --------------------------------------------------------------- format ----
const fmtNum = (n) => n == null ? "–" : n >= 1e9 ? (n / 1e9).toFixed(1) + "G" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e4 ? (n / 1e3).toFixed(1) + "k" : String(Math.round(n * 100) / 100);
const fmtBytes = (n) => { if (n == null) return "–"; const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(i ? 1 : 0) + " " + u[i]; };
const fmtBits = (n) => { const u = ["b/s", "kb/s", "Mb/s", "Gb/s"]; let i = 0; while (n >= 1000 && i < 3) { n /= 1000; i++; } return n.toFixed(i ? 1 : 0) + " " + u[i]; };
const fmtTime = (ts) => ts ? new Date(ts * 1000).toLocaleString() : "–";
const ago = (ts) => { if (!ts) return "–"; const s = Math.max(0, Date.now() / 1000 - ts); return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; };
const statusWord = (s) => { s = (s || "").toUpperCase(); if (s.includes("MAINT")) return "MAINT"; return (s.split(" ")[0] || "?"); };

// ---------------------------------------------------------------- auth ----
function showLogin() {
  clearInterval(refreshTimer);
  $("#app").classList.add("hidden"); $("#login").classList.remove("hidden");
  $("#login-form [name=password]").focus();
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api("/api/login", { method: "POST", body: { username: f.get("username"), password: f.get("password") } });
    $("#login-error").textContent = ""; e.target.reset(); boot();
  } catch (err) { $("#login-error").textContent = err.message; }
});

$("#logout").addEventListener("click", async () => { await api("/api/logout", { method: "POST" }); showLogin(); });

// ---- Theme: Light / Dark / Auto (index.html applies it before first paint; this keeps it in step).
const themeMQ = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const pick = localStorage.getItem("theme") || "dark";
  const dark = pick === "auto" ? themeMQ.matches : pick !== "light";
  const was = document.documentElement.dataset.theme;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $$("[data-theme-pick]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themePick === pick)));
  // Charts are SVG drawn with the theme's colors: redraw the page if the theme actually changed.
  if (was && was !== document.documentElement.dataset.theme && $("#view svg.chart")) route();
}
$$("[data-theme-pick]").forEach((b) => b.addEventListener("click", () => { localStorage.setItem("theme", b.dataset.themePick); applyTheme(); }));
themeMQ.addEventListener("change", applyTheme);
applyTheme();

// ---- Icons (stroke icons, 24px grid, drawn in currentColor). ic("name") gives the <svg>.
const ICON_PATHS = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  layers: '<path d="M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>',
  chart: '<path d="M3 3v18h18"/><path d="m7 14 4-4 4 4 5-6"/>',
  network: '<rect x="9" y="2" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="16" y="16" width="6" height="6" rx="1"/><path d="M12 8v4M5 16v-2h14v2"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  reload: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  restart: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>',
  play: '<path d="M6 4l14 8-14 8z"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  external: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/>',
  tag: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  palette: '<circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/><path d="M12 2a10 10 0 0 0 0 20c1 0 1.7-.8 1.7-1.7 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.8-1.7 1.7-1.7H17a5 5 0 0 0 5-5C22 6 17.5 2 12 2z"/>',
};
function ic(name) {
  return `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;
}
$$("[data-icon]").forEach((el) => el.insertAdjacentHTML("afterbegin", ic(el.dataset.icon)));

// ---- Tags: colored labels for grouping frontends, shared frontends and backends (stored in HAProxyUI, not haproxy.cfg).
const TAG_COLORS = [["Red", "#ef4444"], ["Orange", "#f97316"], ["Amber", "#f59e0b"], ["Green", "#22c55e"], ["Teal", "#14b8a6"],
  ["Cyan", "#06b6d4"], ["Blue", "#3b82f6"], ["Indigo", "#6366f1"], ["Violet", "#8b5cf6"], ["Pink", "#ec4899"], ["Gray", "#64748b"]];
const tagView = Object.assign({ filter: [], group: false }, JSON.parse(localStorage.getItem("tagView") || "{}"));
const saveTagView = () => localStorage.setItem("tagView", JSON.stringify(tagView));
const NO_TAGS = { tags: [], assigned: {}, byId: {} };
async function loadTags(sid) {
  const [tags, assigned] = await Promise.all([api("/api/tags"), api(`/api/servers/${sid}/tags`)]);
  tagView.filter = tagView.filter.filter((id) => tags.some((t) => t.id === id));   // a deleted tag can't stay selected
  return { tags, assigned, byId: Object.fromEntries(tags.map((t) => [t.id, t])) };
}
const tagChip = (t) => `<span class="tag-chip" style="--tag:${esc(t.color)}">${esc(t.name)}</span>`;
const tagChips = (T, key) => (T.assigned[key] || []).map((id) => T.byId[id]).filter(Boolean).map(tagChip).join("");
const tagIds = (T, keys) => keys.flatMap((k) => T.assigned[k] || []);
const tagMatch = (T, keys) => !tagView.filter.length || tagIds(T, keys).some((id) => tagView.filter.includes(id));
// Rows for a list, as {keys: ["backend/app", ...], html: "<tbody>…"}: in config order, or under one heading per tag
// (an item with two tags shows under both; untagged items last).
function groupedRows(T, items, cols) {
  if (!items.length) return `<tbody><tr><td colspan="${cols}" class="muted">Nothing has the selected tag${tagView.filter.length > 1 ? "s" : ""}.</td></tr></tbody>`;
  if (!tagView.group) return items.map((i) => i.html).join("");
  const groups = T.tags.filter((t) => !tagView.filter.length || tagView.filter.includes(t.id))
    .map((t) => ({ tag: t, items: items.filter((i) => tagIds(T, i.keys).includes(t.id)) })).filter((g) => g.items.length);
  const untagged = items.filter((i) => !tagIds(T, i.keys).length);
  if (untagged.length) groups.push({ tag: null, items: untagged });
  return groups.map((g) => `<tbody class="tag-group"><tr><td colspan="${cols}">${g.tag ? tagChip(g.tag) : `<span class="muted">Untagged</span>`}
      <span class="muted">${g.items.length}</span></td></tr></tbody>` + g.items.map((i) => i.html).join("")).join("");
}
// The bar above a list: click tags to show only those, group by tag, manage tags.
function tagBar(el, T, changed) {
  if (!el) return;
  el.innerHTML = `<div class="tag-bar"><span class="muted tag-bar-label">${ic("tag")}Tags</span>
    ${T.tags.map((t) => `<button type="button" class="tag-chip tag-filter ${tagView.filter.includes(t.id) ? "on" : ""}" style="--tag:${esc(t.color)}" data-tf="${t.id}"
        title="Show only items tagged ${esc(t.name)} (click more tags to add them)">${esc(t.name)}</button>`).join("") || `<span class="muted">none yet</span>`}
    ${tagView.filter.length ? `<button type="button" class="btn small ghost" data-tf-clear>Show all</button>` : ""}
    <span class="tag-bar-tools">${T.tags.length ? `<label class="check"><input type="checkbox" data-tgroup ${tagView.group ? "checked" : ""}>Group by tag</label>` : ""}
      <button type="button" class="btn small" data-tmanage>${ic("edit")}${T.tags.length ? "Manage tags" : "Create tags"}</button></span></div>`;
  $$("[data-tf]", el).forEach((b) => b.onclick = () => {
    const id = +b.dataset.tf;
    tagView.filter = tagView.filter.includes(id) ? tagView.filter.filter((x) => x !== id) : [...tagView.filter, id];
    saveTagView(); changed();
  });
  $("[data-tf-clear]", el)?.addEventListener("click", () => { tagView.filter = []; saveTagView(); changed(); });
  $("[data-tgroup]", el)?.addEventListener("change", (e) => { tagView.group = e.target.checked; saveTagView(); changed(); });
  $("[data-tmanage]", el).onclick = () => tagManager(changed);
}
const swatches = (sel) => `<div class="swatches">${TAG_COLORS.map(([n, c]) =>
  `<button type="button" class="swatch ${c === sel ? "on" : ""}" style="--tag:${c}" data-c="${c}" title="${n}" aria-label="${n}"></button>`).join("")}</div>`;
const pickSwatch = (box) => $$(".swatch", box).forEach((b) => b.onclick = () => { $$(".swatch", box).forEach((x) => x.classList.toggle("on", x === b)); });
const swatchValue = (box) => $(".swatch.on", box)?.dataset.c;

// Which tags one frontend / shared frontend / backend has.
function tagPicker(s, kind, name, T, done, checked) {
  const key = `${kind}/${name}`;
  checked = checked || new Set(T.assigned[key] || []);
  const label = { frontend: "frontend", shared: "shared frontend", backend: "backend" }[kind];
  const used = TAG_COLORS.map((x) => x[1]).find((c) => !T.tags.some((t) => t.color === c)) || TAG_COLORS[6][1];
  openModal(`<h2>${ic("tag")} Tags for ${label} <span class="mono">${esc(name)}</span></h2>
    <div class="tag-pick">${T.tags.map((t) => `<label class="check"><input type="checkbox" value="${t.id}" ${checked.has(t.id) ? "checked" : ""}>${tagChip(t)}</label>`).join("")
      || `<p class="muted" style="margin:0">No tags yet: make the first one below.</p>`}</div>
    <div class="tag-new"><input id="nt-name" placeholder="New tag, e.g. Media" maxlength="40">${swatches(used)}<button type="button" class="btn small" id="nt-add">Add</button></div>
    <div class="modal-actions"><button class="btn" id="tp-manage" style="margin-right:auto">${ic("edit")}Manage tags…</button>
      <button class="btn" id="tp-cancel">Cancel</button><button class="btn primary" id="tp-save">Save</button></div>`);
  const sync = () => $$(".tag-pick input").forEach((i) => i.checked ? checked.add(+i.value) : checked.delete(+i.value));
  pickSwatch($(".tag-new"));
  $("#nt-add").onclick = (e) => busy(e.target, async () => {
    sync();
    const t = await api("/api/tags", { method: "POST", body: { name: $("#nt-name").value, color: swatchValue($(".tag-new")) } });
    T.tags = [...T.tags, t].sort((a, b) => a.name.localeCompare(b.name)); T.byId[t.id] = t;
    checked.add(t.id);
    tagPicker(s, kind, name, T, done, checked);
  });
  $("#nt-name").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("#nt-add").click(); } };
  $("#tp-cancel").onclick = closeModal;
  $("#tp-manage").onclick = () => tagManager(done);
  $("#tp-save").onclick = (e) => busy(e.target, async () => {
    sync();
    await api(`/api/servers/${s.id}/tags`, { method: "PUT", body: { kind, name, tags: [...checked] } });
    closeModal(); done();
  });
}

// Create, rename, recolor and delete tags (for every server).
async function tagManager(done) {
  const tags = await api("/api/tags");
  const row = (t) => `<div class="tag-row" data-id="${t.id || ""}"><input value="${esc(t.name || "")}" placeholder="Tag name" maxlength="40">
      ${swatches(t.color)}<button type="button" class="btn small danger icon-only" data-del title="Delete this tag (removes it everywhere)">✕</button></div>`;
  openModal(`<h2>${ic("tag")} Tags</h2>
    <p class="muted" style="margin-top:0">Tags group frontends and backends on the Frontends &amp; backends and Live stats tabs.
      They are kept in HAProxyUI, not in haproxy.cfg, and are shared by all servers.</p>
    <div id="tm-rows">${tags.map(row).join("")}</div>
    <button type="button" class="btn small" id="tm-add" style="margin-top:8px">+ New tag</button>
    <div class="modal-actions"><button class="btn" id="tm-cancel">Cancel</button><button class="btn primary" id="tm-save">Save</button></div>`);
  const wire = (el) => { pickSwatch(el); $("[data-del]", el).onclick = () => { el.classList.toggle("deleted"); }; };
  $$("#tm-rows .tag-row").forEach(wire);
  $("#tm-add").onclick = () => {
    const c = TAG_COLORS.map((x) => x[1]).find((c) => !$$("#tm-rows .swatch.on").some((s) => s.dataset.c === c)) || TAG_COLORS[6][1];
    $("#tm-rows").insertAdjacentHTML("beforeend", row({ color: c }));
    const el = $("#tm-rows").lastElementChild; wire(el); $("input", el).focus();
  };
  $("#tm-cancel").onclick = closeModal;
  $("#tm-save").onclick = (e) => busy(e.target, async () => {
    const rows = $$("#tm-rows .tag-row");
    const doomed = rows.filter((r) => r.classList.contains("deleted") && r.dataset.id);
    if (doomed.length && !confirm(`Delete ${doomed.map((r) => $("input", r).value).join(", ")}? It is removed from every frontend and backend.`)) return;
    for (const r of rows) {
      const id = r.dataset.id, body = { name: $("input", r).value.trim(), color: swatchValue(r) };
      if (r.classList.contains("deleted")) { if (id) await api(`/api/tags/${id}`, { method: "DELETE" }); continue; }
      if (!id) { if (body.name) await api("/api/tags", { method: "POST", body }); continue; }
      const old = tags.find((t) => t.id == id);
      if (old.name !== body.name || old.color !== body.color) await api(`/api/tags/${id}`, { method: "PUT", body });
    }
    closeModal(); toast("Tags saved", "ok"); done();
  });
}

// ---- Your account (the gear by your name): appearance + password. App-wide settings stay on Settings.
function accountModal() {
  const name = $("#whoami").textContent, av = avatarFor(name);
  openModal(`<div class="account-head"><span class="avatar" style="background:${av.color}">${esc(av.initials)}</span>
      <div><h2 style="margin:0">${esc(name)}</h2><div class="muted">Administrator</div></div></div>
    <div class="account-sec"><h3>${ic("palette")}Appearance</h3>
      <div class="theme-switch" id="acc-theme" role="group" aria-label="Theme">${$(".sidebar-foot .theme-switch").innerHTML}</div>
      <div class="hint" style="margin-top:6px">Kept in this browser. Auto follows your system's light or dark setting.</div></div>
    <div class="account-sec"><h3>${ic("key")}Change password</h3><div class="form-grid">
      <label>Current password<input type="password" id="pw-cur" autocomplete="current-password"></label>
      <label>New password (8+ characters)<input type="password" id="pw-new" autocomplete="new-password"></label>
      <label>Confirm new password<input type="password" id="pw-new2" autocomplete="new-password"></label>
      <div class="full"><button type="button" class="btn primary" id="pw-save">${ic("key")}Change password</button></div></div></div>
    <div class="modal-actions"><button class="btn" id="acc-close">Close</button></div>`);
  const sync = () => $$("#acc-theme [data-theme-pick]").forEach((b) =>
    b.setAttribute("aria-pressed", String(b.dataset.themePick === (localStorage.getItem("theme") || "dark"))));
  $$("#acc-theme [data-theme-pick]").forEach((b) => b.onclick = () => { localStorage.setItem("theme", b.dataset.themePick); applyTheme(); sync(); });
  sync();
  $("#acc-close").onclick = closeModal;
  $("#pw-save").onclick = (e) => {
    if ($("#pw-new").value !== $("#pw-new2").value) return toast("The new passwords don't match", "err");
    busy(e.target, async () => {
      await api("/api/password", { method: "POST", body: { current: $("#pw-cur").value, new: $("#pw-new").value } });
      toast("Password changed", "ok"); closeModal();
    });
  };
}
$("#account-btn").addEventListener("click", (e) => { e.preventDefault(); accountModal(); });

function avatarFor(name) {
  const parts = String(name || "?").split(/[\s._@-]+/).filter(Boolean);
  const initials = (parts.length > 1 ? parts[0][0] + parts[1][0] : String(name || "?").slice(0, 2)).toUpperCase();
  let h = 0; for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return { initials, color: `hsl(${h} 62% 52%)` };
}

async function boot() {
  try {
    const me = await api("/api/me"); $("#whoami").textContent = me.username; $("#whoami").title = me.username;
    const av = avatarFor(me.username); $("#avatar").textContent = av.initials; $("#avatar").style.background = av.color;
    $("#version").textContent = me.version;
    $("#version").title = me.version === "dev" ? "Built from source" : "GitHub release " + me.version;
  } catch { return; }
  $("#login").classList.add("hidden"); $("#app").classList.remove("hidden");
  route();
  refreshServices();
  if (!boot.started) { boot.started = true; setInterval(refreshServices, 10000); }
}

async function refreshServices() {
  try {
    const st = await api("/api/services");
    const names = { metrics: "Metrics collector", checker: "Backend checker", autostart: "Auto start", acme: "Cert renewal" };
    $("#svc-list").innerHTML = Object.entries(names).map(([k, label]) => {
      const s = st[k]; const cls = !s.enabled ? "red" : s.last_error ? "red" : s.last_run ? "green" : "amber";
      const title = !s.enabled ? "Turned off in Settings" : s.last_error ? s.last_error : s.last_run ? `last run ${ago(s.last_run)} (${s.last_duration}s)` : "starting";
      return `<div title="${esc(title)}"${s.enabled ? "" : ` class="svc-off"`}><span class="dot ${cls}"></span>${label}${s.enabled ? "" : `<span class="muted">off</span>`}</div>`;
    }).join("");
  } catch { /* ignore */ }
}

// --------------------------------------------------------------- router ----
window.addEventListener("hashchange", route);

function route() {
  clearInterval(refreshTimer);
  const token = ++routeToken;
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const page = parts[0] || "dashboard";
  $$("nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === (page === "server" ? "servers" : page)));
  const pages = { dashboard: pageDashboard, servers: pageServers, server: pageServer, certificates: pageCerts, backups: pageBackups, events: pageEvents, settings: pageSettings };
  (pages[page] || pageDashboard)(parts.slice(1), token);
}

function every(ms, fn, token) {
  const id = setInterval(() => { if (token === routeToken) fn(); else clearInterval(id); }, ms);
  refreshTimer = id;
}

// Pages that show haproxy.cfg poll its fingerprint, so a change saved anywhere else (the Config tab, the
// form editor, another browser or user) shows up without refreshing the page. onChange runs once per change.
function watchConfig(s, token, sha, onChange) {
  const w = { sha, busy: false };
  w.check = async () => {
    if (document.hidden || w.busy || token !== routeToken) return;
    w.busy = true;
    try {
      const r = await api(`/api/servers/${s.id}/config/sha`);
      if (token === routeToken && w.sha && r.sha !== w.sha) { w.sha = r.sha; await onChange(r.sha); }
    } catch { /* unreachable for a moment: try again next time */ } finally { w.busy = false; }
  };
  every(5000, w.check, token);
  watchConfig.current = w;
  return w;
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && watchConfig.current) watchConfig.current.check(); });

// Clipboard: the async API needs HTTPS (or localhost) and can be blocked by the browser; then try the
// older hidden-textarea copy. Resolves true if copied, false if both were refused.
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch { /* try the old way */ }
  const ta = Object.assign(document.createElement("textarea"), { value: text, readOnly: true });
  ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { /* refused */ }
  ta.remove();
  return ok;
}

// Copy, or if the browser refuses, show the text selected so Ctrl+C / Cmd+C copies it.
async function copyOrShow(text, what) {
  if (await copyText(text)) return toast(`Copied ${what}`, "ok");
  openModal(`<h2>Copy ${esc(what)}</h2><p class="muted" style="margin-top:0">Your browser blocked automatic copying. The text is selected: press Ctrl+C (Cmd+C on a Mac).</p>
    <textarea id="copy-ta" class="code" readonly style="min-height:50vh">${esc(text)}</textarea>
    <div class="modal-actions"><button class="btn primary" id="copy-close">Close</button></div>`);
  $("#copy-ta").select();
  $("#copy-close").onclick = closeModal;
}

const staleBanner = (msg, buttons) => `<div class="card stale-banner"><span class="dot amber"></span><span>${msg}</span>
  <span class="row" style="margin-left:auto">${buttons}</span></div>`;

// ------------------------------------------------------------ dashboard ----
async function pageDashboard(_, token) {
  view.innerHTML = `
    <div class="page-head"><div><h1>Dashboard</h1><div class="muted">All HAProxy instances at a glance</div></div>
      <button class="btn primary" id="add">+ Add server</button></div>
    <div id="cards" class="grid cards"></div>
    <div class="card" style="margin-top:20px"><h2>Recent events</h2><div id="recent"></div></div>`;
  $("#add").onclick = () => serverForm();
  const load = async () => {
    const [ov, ev] = await Promise.all([api("/api/overview"), api("/api/events?limit=12")]);
    if (token !== routeToken) return;
    $("#cards").innerHTML = ov.servers.length ? ov.servers.map(serverCard).join("") :
      `<div class="card empty">No servers yet. Add your first HAProxy instance to start collecting metrics.</div>`;
    $$(".server-card").forEach((c) => c.onclick = () => location.hash = `#/server/${c.dataset.id}`);
    $("#recent").innerHTML = eventsTable(ev, true);
  };
  await load().catch((e) => toast(e.message, "err"));
  every(10000, load, token);
}

function serverCard(o) {
  const s = o.server, m = o.summary;
  let state = ["green", "Healthy"];
  if (o.service_down_since) state = ["red", "Service down"];
  else if (o.error) state = ["red", "Stats unreachable"];
  else if (m && m.servers_down) state = ["amber", `${m.servers_down} server(s) down`];
  else if (!m) state = ["", "No data"];
  const flag = (on, label) => `<span class="pill ${on ? "on" : ""}"><span class="dot ${on ? "green" : ""}"></span>${label}</span>`;
  return `<div class="card server-card" data-id="${s.id}">
    <div class="top"><div><div class="name">${esc(s.name)}</div>
      <div class="muted mono">${esc(s.docker_container ? "docker: " + s.docker_container : s.host)}</div></div>
      <span class="pill on"><span class="dot ${state[0]}"></span>${esc(state[1])}</span></div>
    <div class="kpis">
      <div class="kpi"><div class="v">${m ? fmtNum(m.sessions) : "–"}</div><div class="l">Sessions</div></div>
      <div class="kpi"><div class="v">${m ? fmtNum(m.req_rate) : "–"}</div><div class="l">Req/s</div></div>
      <div class="kpi"><div class="v">${m ? `${m.servers_up}/${m.servers_total}` : "–"}</div><div class="l">Servers up</div></div>
      <div class="kpi"><div class="v">${m ? m.backends : "–"}</div><div class="l">Backends</div></div>
    </div>
    ${o.error ? `<div class="error mono" style="margin-top:10px">${esc(o.error)}</div>` : ""}
    <div class="flags">${flag(s.metrics_enabled, "Metrics")}${flag(s.checker_enabled, "Checker")}${flag(s.autostart_enabled, "Auto start")}</div>
  </div>`;
}

// -------------------------------------------------------------- servers ----
async function pageServers(_, token) {
  view.innerHTML = `<div class="page-head"><div><h1>Servers</h1><div class="muted">HAProxy instances managed by HAProxyUI</div></div>
    <button class="btn primary" id="add">+ Add server</button></div><div class="card table-wrap" id="list"></div>`;
  $("#add").onclick = () => serverForm();
  const servers = await api("/api/servers");
  if (token !== routeToken) return;
  $("#list").innerHTML = servers.length ? `<table><thead><tr><th>Name</th><th>Managed as</th><th>Stats source</th><th>HAProxy version</th><th>Metrics</th><th>Checker</th><th>Auto start</th><th></th></tr></thead><tbody>
    ${servers.map((s) => `<tr><td><a href="#/server/${s.id}">${esc(s.name)}</a></td>
      <td class="mono">${esc(s.docker_container ? "docker: " + s.docker_container : (s.host === "local" ? "local: " : "ssh: ") + (s.host === "local" ? s.service_name : `${s.ssh_user}@${s.host}`))}</td>
      <td class="mono">${esc(s.stats_url || "–")}</td>
      <td class="mono" data-ver="${s.id}"><span class="muted">…</span></td>
      <td>${s.metrics_enabled ? "✓" : "–"}</td><td>${s.checker_enabled ? "✓" : "–"}</td><td>${s.autostart_enabled ? "✓" : "–"}</td>
      <td class="num"><button class="btn small" data-test="${s.id}">Test</button> <button class="btn small" data-edit="${s.id}">Edit</button></td></tr>`).join("")}
    </tbody></table>` : `<div class="empty">No servers yet.</div>`;
  $$("[data-edit]").forEach((b) => b.onclick = () => serverForm(servers.find((s) => s.id == b.dataset.edit)));
  $$("[data-test]").forEach((b) => b.onclick = () => busy(b, () => testServer(b.dataset.test)));
  // HAProxy's own version, per server (read through the runtime API, stats page or `haproxy -v`)
  servers.forEach((s) => api(`/api/servers/${s.id}/version`).then((v) => {
    const td = $(`[data-ver="${s.id}"]`);
    if (!td) return;
    td.innerHTML = v.version
      ? `<span title="HAProxy ${esc(v.version)}${v.released ? ", released " + esc(v.released) : ""} (read via ${esc(v.source)})">${esc(v.version.replace(/-.*$/, ""))}</span>`
      : `<span class="muted" title="${esc(v.error || "")}">unknown</span>`;
  }, () => {}));
}

async function testServer(id) {
  const r = await api(`/api/servers/${id}/test`, { method: "POST" });
  const svc = r.service, st = r.stats;
  toast(`Service check: ${svc.ok ? "OK" : "failed"} — ${(svc.stdout || svc.stderr || "").trim().slice(0, 160)}\n` +
        `Stats: ${st.ok ? `OK (${st.rows} rows)` : st.error}`, svc.ok && st.ok ? "ok" : "err");
}

function serverForm(s) {
  const isNew = !s;
  s = s || { host: "local", ssh_port: 22, ssh_user: "root", service_name: "haproxy", docker_container: "",
    config_path: "/usr/local/etc/haproxy/haproxy.cfg", metrics_enabled: 1, checker_enabled: 1, autostart_enabled: 0 };
  const inp = (name, label, opts = {}) => `<label class="${opts.full ? "full" : ""}">${label}
    <input name="${name}" type="${opts.type || "text"}" value="${opts.secret ? "" : esc(s[name] ?? "")}" placeholder="${esc(opts.ph || "")}">
    ${opts.hint ? `<span class="hint">${opts.hint}</span>` : ""}</label>`;
  const chk = (name, label) => `<label class="check"><input type="checkbox" name="${name}" ${s[name] ? "checked" : ""}>${label}</label>`;
  openModal(`<h2>${isNew ? "Add server" : "Edit " + esc(s.name)}</h2>
  <form id="srv-form" class="grid" style="gap:14px">
    <div class="form-grid">
      ${inp("name", "Name", { ph: "edge-lb-1" })}
      ${inp("host", "Host", { ph: "local or 10.0.0.5", hint: "<b>local</b> = commands run inside the HAProxyUI container/machine; anything else = SSH" })}
    </div>
    <fieldset><legend>How HAProxy runs</legend><div class="form-grid">
      ${inp("docker_container", "Docker container", { ph: "haproxy", hint: "Set this for the official haproxy image. Leave blank for systemd." })}
      ${inp("service_name", "systemd service", { ph: "haproxy" })}
      ${inp("config_path", "Config path", { full: true, hint: "Docker: the path inside both containers (shared volume)" })}
    </div></fieldset>
    <fieldset><legend>Stats source (metrics + checker)</legend><div class="form-grid">
      ${inp("stats_url", "Stats URL or runtime socket", { full: true, ph: "http://haproxy:8404/stats   or   socket:haproxy:9999   or   socket:/run/haproxy/admin.sock", hint: "A <b>socket:</b> source also enables drain / maintenance buttons." })}
      ${inp("stats_user", "Stats user")}
      ${inp("stats_password", "Stats password", { type: "password", secret: true, ph: s.has_stats_password ? "•••••• (unchanged)" : "" })}
    </div></fieldset>
    <fieldset><legend>SSH (remote hosts only)</legend><div class="form-grid">
      ${inp("ssh_user", "User")}${inp("ssh_port", "Port", { type: "number" })}
      ${inp("ssh_key_path", "Private key path", { ph: "/keys/id_ed25519" })}
      ${inp("ssh_password", "Password", { type: "password", secret: true, ph: s.has_ssh_password ? "•••••• (unchanged)" : "" })}
      <div class="full">${chk("use_sudo", "Run commands with sudo -n")}</div>
    </div></fieldset>
    <fieldset><legend>Network</legend><div class="form-grid">
      ${inp("wan_addresses", "WAN addresses", { full: true, ph: "blank = public IPv4 addresses", hint: "The host's internet-facing IPs, space-separated, or <b>none</b>. Frontends listening on them are highlighted. Easier to set with the WAN checkboxes on the Network tab." })}
    </div></fieldset>
    <fieldset><legend>Services</legend><div class="row" style="gap:22px">
      ${chk("metrics_enabled", "Collect metrics")}${chk("checker_enabled", "Backend checker + alerts")}${chk("autostart_enabled", "Auto start if down")}
    </div></fieldset>
    <details><summary class="muted" style="cursor:pointer">Custom commands (optional overrides)</summary>
      <div class="form-grid" style="margin-top:12px">
        ${["status", "start", "stop", "restart", "reload", "validate"].map((a) => inp(`${a}_cmd`, a, { ph: "default" })).join("")}
        <div class="hint full">Use <span class="mono">{config}</span> for the config path. A status command must exit 0 when HAProxy is running.</div>
      </div></details>
  </form>
  <div class="modal-actions">${isNew ? "" : `<button class="btn danger" id="del" style="margin-right:auto">Delete</button>`}
    <button class="btn" id="cancel">Cancel</button><button class="btn primary" id="save">${isNew ? "Add server" : "Save"}</button></div>`);
  $("#cancel").onclick = closeModal;
  if (!isNew) $("#del").onclick = async () => {
    if (!confirm(`Delete ${s.name}? Its metrics history is removed too.`)) return;
    await api(`/api/servers/${s.id}`, { method: "DELETE" }); closeModal(); toast("Server deleted"); location.hash = "#/servers"; route();
  };
  $("#save").onclick = (e) => busy(e.target, async () => {
    const body = {};
    $$("#srv-form input").forEach((i) => body[i.name] = i.type === "checkbox" ? i.checked : i.value);
    const saved = await api(isNew ? "/api/servers" : `/api/servers/${s.id}`, { method: isNew ? "POST" : "PUT", body });
    closeModal(); toast(isNew ? "Server added" : "Saved", "ok");
    if (isNew) location.hash = `#/server/${saved.id}`; else route();
  });
}

function openModal(html) { $("#modal-box").innerHTML = html; $("#modal").classList.remove("hidden"); }
function closeModal() { $("#modal").classList.add("hidden"); $("#modal-box").innerHTML = ""; }
$("#modal").addEventListener("mousedown", (e) => { if (e.target.id === "modal") closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

// --------------------------------------------------------- server detail ----
async function pageServer(parts, token) {
  const id = parts[0], tab = parts[1] || "stats";
  let s;
  try { s = (await api("/api/servers")).find((x) => x.id == id); } catch (e) { return toast(e.message, "err"); }
  if (!s) { view.innerHTML = `<div class="empty">Server not found.</div>`; return; }
  const tabs = { stats: "Live stats", sections: "Frontends & backends", metrics: "Metrics", network: "Network", config: "Config", events: "Events" };
  const tabIcons = { stats: "activity", sections: "layers", metrics: "chart", network: "network", config: "file", events: "list" };
  view.innerHTML = `<div class="page-head"><div><h1>${esc(s.name)}</h1>
      <div class="muted mono">${esc(s.docker_container ? "docker container " + s.docker_container : s.host === "local" ? "local " + s.service_name : s.ssh_user + "@" + s.host)} · ${esc(s.config_path)}</div></div>
    <div class="row"><span id="stats-links" class="row" style="gap:6px"></span><span id="svc-state" class="pill"><span class="dot"></span>checking…</span>
      ${[["reload", "reload", "Re-read haproxy.cfg without dropping connections"], ["restart", "restart", "Stop and start HAProxy (drops connections)"],
         ["start", "play", "Start HAProxy"], ["stop", "stop", "Stop HAProxy"]].map(([a, i, t]) =>
        `<button class="btn small ${a === "stop" ? "danger" : ""}" data-act="${a}" title="${t}">${ic(i)}${a[0].toUpperCase() + a.slice(1)}</button>`).join("")}
      <button class="btn small" id="edit" title="Edit this server's connection settings">${ic("edit")}Edit</button></div></div>
    <div class="tabs">${Object.entries(tabs).map(([k, v]) => `<a href="#/server/${id}/${k}" class="${k === tab ? "active" : ""}">${ic(tabIcons[k])}${v}</a>`).join("")}</div>
    <div id="tab"></div>`;
  $("#edit").onclick = () => serverForm(s);
  // Links to HAProxy's own stats page(s), found in haproxy.cfg (a frontend with stats enable / stats uri).
  // A wildcard bind gets the host this UI was opened on: HAProxy and HAProxyUI usually share it.
  api(`/api/servers/${id}/stats-pages`).then((r) => {
    const links = r.pages.map((p) => {
      const b = p.binds.find((x) => x.host) || p.binds[0];
      const host = b.host || (s.host && s.host !== "local" ? s.host : location.hostname);
      const url = `${b.ssl ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}:${b.port}${p.uri}`;
      return `<a class="btn small" href="${esc(url)}" target="_blank" rel="noopener" title="HAProxy's built-in stats page (frontend ${esc(p.proxy)}): ${esc(url)}">${ic("external")}${r.pages.length > 1 ? esc(p.proxy) : "HAProxy stats"}</a>`;
    });
    if (links.length && $("#stats-links")) $("#stats-links").innerHTML = links.join("");
  }, () => {});
  const checkSvc = async () => {
    try {
      const r = await api(`/api/servers/${id}/action/status`, { method: "POST" });
      const out = (r.stdout || "").trim(); const up = r.ok && !["inactive", "failed", "exited", "dead", "created", "false"].includes(out);
      $("#svc-state").innerHTML = `<span class="dot ${up ? "green" : "red"}"></span>${esc(up ? "running" : (out || "not running"))}`;
      $("#svc-state").title = r.stderr || r.command;
    } catch { /* ignore */ }
  };
  checkSvc();
  $$("[data-act]").forEach((b) => b.onclick = () => {
    const a = b.dataset.act;
    if ((a === "stop" || a === "restart") && !confirm(`${a} HAProxy on ${s.name}?` + (a === "stop" && s.autostart_enabled ? "\n\nAuto start is on for this server and will start it again." : ""))) return;
    busy(b, async () => {
      const r = await api(`/api/servers/${id}/action/${a}`, { method: "POST" });
      toast((r.ok ? `${a}: OK` : `${a} failed: ${(r.stderr || r.stdout).trim()}`) + (r.state ? `
${r.state}` : ""), r.ok ? "ok" : "err");
      setTimeout(checkSvc, 1500);
    });
  });
  ({ stats: tabStats, sections: tabSections, metrics: tabMetrics, network: tabNetwork, config: tabConfig, events: tabEvents }[tab] || tabStats)(s, token, parts.slice(2));
}

// Live stats, laid out like pfSense's HAProxy widget: one block per backend with its servers under it
// (sessions and a status icon each) and, from the runtime API, the client connections on each server.
const statsPrefs = JSON.parse(localStorage.getItem("statsPrefs") || '{"clients":true,"details":false}');

// Frontends that listen on a WAN (internet-facing) address, from the Network tab's data. Cached for a minute
// per server; wanInfo.drop(id) forgets it after a change. Resolves {} when the addresses can't be read.
const WAN_GLOBE = `<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M1.8 8h12.4M8 1.7c-2.1 2.3-2.1 10.3 0 12.6M8 1.7c2.1 2.3 2.1 10.3 0 12.6" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>`;
function wanInfo(id) {
  const c = wanInfo.cache[id];
  if (c && Date.now() - c.ts < 60000) return c.p;
  const p = api(`/api/servers/${id}/network`).then((d) => d.wan_frontends || {}, () => ({}));
  wanInfo.cache[id] = { ts: Date.now(), p };
  return p;
}
wanInfo.cache = {};
wanInfo.drop = (id) => { delete wanInfo.cache[id]; };
function wanTag(list) {
  const tip = list ? `Listens on a WAN address, so it is reachable from the internet:&#10;${list.map(esc).join("&#10;")}` : "Internet-facing address";
  return `<span class="wan-tag" title="${tip}">${WAN_GLOBE}WAN</span>`;
}

function statusIcon(r) {
  const s = (r.status || "").toUpperCase();
  const [cls, glyph] = s === "NO CHECK" ? ["nocheck", "✓"] : s.startsWith("UP") && s.includes("/") ? ["warn", "✓"]
    : s.startsWith("UP") || s === "OPEN" ? ["up", "✓"] : s.startsWith("DOWN") || s === "STOP" ? ["down", "✕"]
    : s.includes("MAINT") ? ["maint", "⏸"] : s.startsWith("DRAIN") || s.startsWith("NOLB") ? ["warn", "↓"] : ["unk", "?"];
  const tip = [r.status, r.check_status && `check ${r.check_status}`].filter(Boolean).join(" · ");
  return `<span class="si ${cls}" title="${esc(tip)}">${glyph}</span>`;
}

async function tabStats(s, token) {
  $("#tab").innerHTML = `<div class="stats-head">
      <div id="sum" class="stat-strip"></div>
      <div class="row stats-tools">
        <input type="search" id="st-q" placeholder="Filter by name or address" value="${esc(statsPrefs.q || "")}">
        <label class="check"><input type="checkbox" id="st-problems" ${statsPrefs.problems ? "checked" : ""}>Problems only</label>
        <label class="check" title="Show each server's open client connections (runtime API)"><input type="checkbox" id="st-clients" ${statsPrefs.clients ? "checked" : ""}>Clients</label>
        <label class="check" title="Show weight, health check and error columns"><input type="checkbox" id="st-details" ${statsPrefs.details ? "checked" : ""}>Details</label>
        <span class="muted" id="upd"></span></div></div>
    <div id="st-tags"></div>
    <div id="tbl"></div>`;
  let d = null, wan = {}, T = NO_TAGS;
  const sessCell = (cur, lim) => `${fmtNum(cur ?? 0)}${lim ? ` <span class="muted">/ ${fmtNum(lim)}</span>` : ""}`;
  // Status as a pill, like the Frontends & backends tab: a colored dot and the state in words.
  const pill = (r) => {
    const st = (r.status || "").toUpperCase();
    const [dot, word] = st === "NO CHECK" ? ["green dim", "no check"] : st.startsWith("UP") && st.includes("/") ? ["amber", "failing checks"]
      : st.startsWith("UP") ? ["green", "up"] : st === "OPEN" ? ["green", "open"] : st.startsWith("DOWN") && st.includes("/") ? ["red", "recovering"] : st.startsWith("DOWN") || st === "STOP" ? ["red", st === "STOP" ? "stopped" : "down"]
      : st.includes("MAINT") ? ["amber", "maintenance"] : st.startsWith("DRAIN") ? ["amber", "draining"] : st.startsWith("NOLB") ? ["amber", "no new sessions"]
      : ["", (r.status || "unknown").toLowerCase()];
    return `<span class="pill on" title="${esc([r.status, r.check_status && `check ${r.check_status}`].filter(Boolean).join(" · "))}"><span class="dot ${dot}"></span>${esc(word)}</span>`;
  };

  const render = () => {
    if (!d) return;
    $("#upd").textContent = d.ts ? `updated ${ago(d.ts)}` : "";
    if (d.error) { $("#tbl").innerHTML = `<div class="card error mono">${esc(d.error)}</div>`; return; }
    const m = d.summary || {};
    const down = m.servers_down || 0, maint = m.servers_maint || 0;
    const tile = (v, label, cls = "") => `<div class="stat-tile ${cls}"><b>${v}</b><span>${label}</span></div>`;
    $("#sum").innerHTML = tile(`${m.servers_up ?? 0}<small>/${m.servers_total ?? 0}</small>`, "servers up", down ? "" : "good")
      + tile(down, "down", down ? "bad" : "dim") + tile(maint, "maintenance / drain", maint ? "warnt" : "dim")
      + tile(fmtNum(m.sessions ?? 0), "sessions") + tile(m.req_rate ?? 0, "req/s");

    const rt = d.runtime_enabled, details = statsPrefs.details;
    const q = (statsPrefs.q || "").trim().toLowerCase();
    const has = (...xs) => !q || xs.some((x) => (x || "").toLowerCase().includes(q));
    const isProblem = (r) => { const st = (r.status || "").toUpperCase(); return !(st.startsWith("UP") && !st.includes("/") || st === "OPEN" || st === "NO CHECK"); };
    const fronts = d.rows.filter((r) => r.svname === "FRONTEND");
    const backends = d.rows.filter((r) => r.svname === "BACKEND");
    const servers = (px) => d.rows.filter((r) => r.proxy === px && !["FRONTEND", "BACKEND"].includes(r.svname));
    const clients = {};
    if (statsPrefs.clients) (d.sessions || []).forEach((c) => (clients[`${c.be}/${c.srv}`] ||= []).push(c));
    const open = $$("#tbl details[open]").map((x) => x.dataset.key);   // keep an open action menu open across refreshes
    const errs = (r) => { const e = (r.econ || 0) + (r.eresp || 0) + (r.ereq || 0); return e || r.hrsp_5xx
      ? `<span class="lvl-warning">${e ? fmtNum(e) : ""}${e && r.hrsp_5xx ? " · " : ""}${r.hrsp_5xx ? `5xx ${fmtNum(r.hrsp_5xx)}` : ""}</span>` : `<span class="muted">–</span>`; };
    const traffic = (r) => `${fmtBytes(r.bin)} <span class="muted">/</span> ${fmtBytes(r.bout)}`;
    const changed = (r) => `<td class="num muted" title="${r.changed_at ? esc(fmtTime(r.changed_at)) : ""}">${r.changed_at ? ago(r.changed_at) : "–"}</td>`;
    const nums = (r, rate) => `<td class="num">${sessCell(r.scur, r.slim)}</td><td class="num">${rate ?? 0}</td><td class="num">${fmtNum(r.stot)}</td><td class="num">${traffic(r)}</td>`;
    let html = "";

    // ---- Frontends: one row each
    const fShown = fronts.filter((r) => has(r.proxy) && (!statsPrefs.problems || isProblem(r)));
    tagBar($("#st-tags"), T, () => { render(); loadT(); });
    const fItems = fShown.filter((r) => tagMatch(T, [`frontend/${r.proxy}`])).map((r) => ({ keys: [`frontend/${r.proxy}`],
      html: `<tbody class="${wan[r.proxy] ? "wan" : ""}"><tr><td><b>${esc(r.proxy)}</b>${wan[r.proxy] ? wanTag(wan[r.proxy]) : ""}${tagChips(T, `frontend/${r.proxy}`)}</td>
          <td>${pill(r)}</td>${nums(r, r.req_rate)}${details ? `<td class="num">${errs(r)}</td>` : ""}</tr></tbody>` }));
    if (fShown.length) {
      const rows = groupedRows(T, fItems, 7 + (details ? 1 : 0));
      html += `<div class="card table-wrap lstats-card"><h2>Frontends <span class="muted">${fItems.length}${fItems.length !== fronts.length ? ` of ${fronts.length}` : ""}</span></h2>
        <table class="lstats"><thead><tr><th>Name</th><th>Status</th><th class="num">Sessions</th><th class="num">req/s</th><th class="num">Total</th>
          <th class="num">In / out</th>${details ? `<th class="num">Errors</th>` : ""}</tr></thead>${rows}</table></div>`;
    }

    // ---- Backends: the backend's own row (its totals), then its servers as ↳ rows, then their clients
    const cols = 9 + (details ? 3 : 0);
    let shownB = 0, shownS = 0, body = "";
    const bItems = [];
    for (const b of backends) {
      if (!tagMatch(T, [`backend/${b.proxy}`])) continue;
      const start = body.length;
      const all = servers(b.proxy);
      let srvs = has(b.proxy) ? all : all.filter((r) => has(r.svname, r.addr));
      if (statsPrefs.problems) srvs = srvs.filter(isProblem);
      if (!srvs.length && !(has(b.proxy) && (!statsPrefs.problems || isProblem(b)))) continue;
      shownB++; shownS += srvs.length;
      const bad = all.filter(isProblem).length;
      const anyDown = [b, ...all].some((r) => /^DOWN|^STOP/i.test(r.status || ""));
      body += `<tbody class="${anyDown ? "has-down" : isProblem(b) || bad ? "has-warn" : ""}"><tr class="be-row">
        <td><b>${esc(b.proxy)}</b> <span class="muted">${all.length ? `${all.length - bad}/${all.length} up` : "no servers"}</span>${tagChips(T, `backend/${b.proxy}`)}</td><td></td>
        <td>${pill(b)}</td>${nums(b, b.req_rate)}${changed(b)}${details ? `<td></td><td></td><td class="num">${errs(b)}</td>` : ""}
        <td class="num st-act">${rt ? `<button class="btn small" data-addsrv="${esc(b.proxy)}" title="Add a server to ${esc(b.proxy)}">+ Server</button>` : ""}</td></tr>`;
      if (!srvs.length && all.length) body += `<tr class="sub"><td colspan="${cols}" class="muted srv">No matching servers</td></tr>`;
      for (const r of srvs) {
        const st = (r.status || "").toUpperCase(), inMaint = st.includes("MAINT"), key = `${r.proxy}/${r.svname}`;
        const cl = clients[key] || [];
        const rowCls = st.startsWith("DOWN") ? "row-down" : inMaint || st.startsWith("DRAIN") || st.startsWith("NOLB") ? "row-maint" : "";
        body += `<tr class="sub ${rowCls}"><td class="srv">↳ ${esc(r.svname)}</td><td class="mono addr">${esc(r.addr || "")}</td><td>${pill(r)}</td>
          ${nums(r, r.req_rate ?? r.rate)}${changed(r)}
          ${details ? `<td class="num">${esc(r.weight ?? "–")}</td><td class="mono muted">${esc(r.check_status || "–")}</td><td class="num">${errs(r)}</td>` : ""}
          <td class="num st-act">${rt ? `<button class="btn small" data-rt="${inMaint ? "ready" : "maint"}" data-px="${esc(r.proxy)}" data-sv="${esc(r.svname)}"
              title="${inMaint ? "Take out of maintenance (ready)" : "Put in maintenance: no traffic, health checks paused"}">${inMaint ? `${ic("play")}Ready` : `${ic("stop")}Maint`}</button><details class="act-menu" data-key="${esc(key)}" ${open.includes(key) ? "open" : ""}>
              <summary class="btn small" title="More actions">⋯</summary><div class="menu">
                ${["ready", "drain", "maint"].map((x) => `<button data-rt="${x}" data-px="${esc(r.proxy)}" data-sv="${esc(r.svname)}">${{ ready: "Ready", drain: "Drain (no new sessions)", maint: "Maintenance" }[x]}</button>`).join("")}
                <button data-editsrv="${esc(key)}">Edit weight / address…</button></div></details>` : ""}</td></tr>`;
        body += cl.slice(0, 10).map((c) => `<tr class="sub client"><td colspan="${cols}"><span class="mono">${esc(c.src)}</span> <span class="muted">· ${esc(c.age)} · ${esc(c.id)}</span></td></tr>`).join("");
        if (cl.length > 10) body += `<tr class="sub client"><td colspan="${cols}" class="muted">+ ${cl.length - 10} more connections</td></tr>`;
      }
      body += `</tbody>`;
      bItems.push({ keys: [`backend/${b.proxy}`], html: body.slice(start) });
    }
    body = groupedRows(T, bItems, cols);
    if (backends.length) {
      const count = `${shownB}${shownB !== backends.length ? ` of ${backends.length}` : ""} · ${shownS} servers`;
      html += `<div class="card table-wrap lstats-card"><h2>Backends <span class="muted">${count}</span></h2>` + (shownB
        ? `<table class="lstats btbl2"><thead><tr><th>Name</th><th>Address</th><th>Status</th><th class="num">Sessions</th><th class="num">req/s</th>
            <th class="num">Total</th><th class="num">In / out</th><th class="num">Changed</th>${details ? `<th class="num">Weight</th><th>Check</th><th class="num">Errors</th>` : ""}<th></th></tr></thead>${body}</table>`
        : `<div class="empty">${statsPrefs.problems ? "No problems: every server is up." : tagView.filter.length ? "Nothing has the selected tags." : "Nothing matches the filter."}</div>`) + `</div>`;
    }
    if (!fShown.length && !backends.length) html = `<div class="empty">No frontends or backends.</div>`;
    $("#tbl").innerHTML = html + (statsPrefs.clients && !rt ? `<p class="hint">Client connections need the runtime API (a <span class="mono">socket:</span> stats source).</p>` : "");

    $$("#tbl [data-rt]").forEach((btn) => btn.onclick = () => busy(btn, async () => {
      const r = await api(`/api/servers/${s.id}/runtime`, { method: "POST", body: { proxy: btn.dataset.px, svname: btn.dataset.sv, state: btn.dataset.rt } });
      toast(r.ok ? `Runtime API: set server ${btn.dataset.px}/${btn.dataset.sv} state ${btn.dataset.rt}
haproxy.cfg not changed` + (r.state ? `; ${r.state}` : "") : (r.stdout || r.stderr),
        !r.ok ? "err" : r.state && !r.state.startsWith("server state saved") ? "" : "ok");
      $$("#tbl details[open]").forEach((x) => x.open = false);
      load(true);
    }));
    // The card scrolls sideways on narrow screens, which would clip the menu: place an open menu against the viewport.
    $$("#tbl details.act-menu").forEach((dt) => dt.ontoggle = () => {
      if (!dt.open) return;
      const mn = dt.querySelector(".menu"), r = dt.getBoundingClientRect(), h = mn.offsetHeight || 150;
      const up = r.bottom + h + 8 > window.innerHeight;
      Object.assign(mn.style, { position: "fixed", right: "auto", left: `${Math.max(8, r.right - mn.offsetWidth)}px`,
        top: `${up ? r.top - h - 4 : r.bottom + 4}px` });
    });
    $$("#tbl [data-addsrv]").forEach((btn) => btn.onclick = () => backendServerForm(s, btn.dataset.addsrv, null, () => load(true)));
    $$("#tbl [data-editsrv]").forEach((btn) => btn.onclick = () => {
      const [px, sv] = [btn.dataset.editsrv.slice(0, btn.dataset.editsrv.indexOf("/")), btn.dataset.editsrv.slice(btn.dataset.editsrv.indexOf("/") + 1)];
      btn.closest("details").open = false;
      backendServerForm(s, px, d.rows.find((r) => r.proxy === px && r.svname === sv), () => load(true));
    });
  };

  const load = async (refresh) => {
    const q = new URLSearchParams();
    if (refresh) q.set("refresh", "1");
    if (statsPrefs.clients) q.set("clients", "1");
    const r = await api(`/api/servers/${s.id}/stats?${q}`);
    if (token !== routeToken) return;
    d = r;
    render();
  };
  const pref = (k) => (e) => { statsPrefs[k] = e.target.checked; localStorage.setItem("statsPrefs", JSON.stringify(statsPrefs)); k === "clients" ? load(false) : render(); };
  $("#st-clients").onchange = pref("clients");
  $("#st-details").onchange = pref("details");
  $("#st-problems").onchange = pref("problems");
  $("#st-q").oninput = (e) => { statsPrefs.q = e.target.value; localStorage.setItem("statsPrefs", JSON.stringify(statsPrefs)); render(); };
  const loadWan = () => wanInfo(s.id).then((w) => { if (token !== routeToken) return; wan = w; render(); });
  loadWan();
  const loadT = () => loadTags(s.id).then((x) => { if (token !== routeToken) return; T = x; render(); }, () => {});
  loadT();
  await load(false).catch((e) => toast(e.message, "err"));
  every(10000, () => load(false), token);
  every(60000, loadWan, token);
  every(60000, loadT, token);
}

function backendServerForm(s, backend, row, done) {
  const isNew = !row;
  const [host, port] = row && row.addr ? [row.addr.slice(0, row.addr.lastIndexOf(":")), row.addr.slice(row.addr.lastIndexOf(":") + 1)] : ["", ""];
  openModal(`<h2>${isNew ? `Add server to ${esc(backend)}` : `Edit ${esc(backend)}/${esc(row.svname)}`}</h2>
    <p class="muted" style="margin-top:0">Applied live through the HAProxy Runtime API (no reload) and written to haproxy.cfg,
      after checking it with <span class="mono">haproxy -c</span>, so it survives restarts.</p>
    <form id="bs-form" class="form-grid">
      <label>Name<input name="name" value="${esc(row ? row.svname : "")}" ${isNew ? "" : "disabled"} placeholder="web3"></label>
      <label>Weight (0–256)<input name="weight" type="number" min="0" max="256" value="${esc(row ? row.weight ?? "" : "1")}"></label>
      <label>Address<input name="host" value="${esc(host)}" placeholder="10.0.0.7 or web3"><span class="hint">Hostnames are resolved where HAProxy runs</span></label>
      <label>Port<input name="port" type="number" min="1" max="65535" value="${esc(port)}" placeholder="80"></label>
      ${isNew ? `<label class="check full"><input type="checkbox" name="check" checked>Health check (<span class="mono">check</span>)</label>` : ""}
    </form>
    <div id="bs-steps"></div>
    <div class="modal-actions">${isNew ? "" : `<button class="btn danger" id="bs-del" style="margin-right:auto">Remove server</button>`}
      <button class="btn" id="bs-cancel">Close</button><button class="btn primary" id="bs-save">${isNew ? "Add live" : "Apply live"}</button></div>`);
  const f = $("#bs-form");
  const send = async (body) => {
    const r = await api(`/api/servers/${s.id}/backend-server`, { method: "POST", body: { backend, ...body } });
    $("#bs-steps").innerHTML = (r.error ? `<div class="error" style="margin-top:8px">${esc(r.error)}</div>` : "")
      + `<div style="margin-top:12px">${changeHtml(r.change)}</div>`;
    if (r.ok) {
      toast("Applied live and saved to haproxy.cfg", "ok"); done();
      f.classList.add("hidden"); $("#bs-save").classList.add("hidden"); $("#bs-del")?.classList.add("hidden");
      $("#bs-cancel").textContent = "Done"; $("#bs-cancel").classList.add("primary");
    }
    return r.ok;
  };
  $("#bs-cancel").onclick = closeModal;
  $("#bs-save").onclick = (e) => busy(e.target, async () => {
    const body = { op: isNew ? "add" : "update", name: isNew ? f.name.value.trim() : row.svname, weight: f.weight.value };
    if (isNew || f.host.value !== host || f.port.value !== port) { body.host = f.host.value.trim(); body.port = f.port.value; }
    if (isNew) body.check = f.check.checked;
    await send(body);
  });
  if (!isNew) $("#bs-del").onclick = (e) => {
    if (!confirm(`Remove ${backend}/${row.svname}?

It is put in maintenance, its sessions are closed, then it is deleted live and removed from haproxy.cfg.`)) return;
    busy(e.target, async () => { await send({ op: "delete", name: row.svname }); });
  };
}

// --------------------------------------------------------------- charts ----
const COLORS = ["#3b82f6", "#22c55e", "#f59e0b", "#ef4444", "#a78bfa", "#22d3ee"];

function lineChart(t, series, fmt = fmtNum) {
  const W = 600, H = 170, L = 64, R = 8, T = 8, B = 22;
  if (!t.length) return `<svg class="chart" viewBox="0 0 ${W} ${H}"><text x="${W / 2}" y="${H / 2}" text-anchor="middle">No data yet</text></svg>`;
  const t0 = t[0], t1 = t[t.length - 1] || t0 + 1;
  const peak = Math.max(0, ...series.flatMap((s) => s.data));
  const max = (peak > 0 ? peak : 1) * 1.1;  // all-zero data: show a 0..1 axis, not "0, 0, 0"
  const x = (v) => L + ((v - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - v / max) * (H - T - B);
  let g = "";
  for (let i = 0; i <= 3; i++) {
    const v = (max / 3) * i, yy = y(v);
    g += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" style="stroke:var(--grid)"/><text x="${L - 6}" y="${yy + 3}" text-anchor="end">${esc(fmt(v))}</text>`;
  }
  const span = t1 - t0;
  for (let i = 0; i <= 4; i++) {
    const tv = t0 + (span * i) / 4, d = new Date(tv * 1000);
    const lbl = span > 86400 * 2 ? `${d.getMonth() + 1}/${d.getDate()}` : d.toTimeString().slice(0, 5);
    g += `<text x="${x(tv)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === 4 ? "end" : "middle"}">${lbl}</text>`;
  }
  const paths = series.map((s, i) => {
    const pts = s.data.map((v, j) => `${x(t[j]).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    const c = s.color || COLORS[i];
    return `<polyline points="${x(t0)},${y(0)} ${pts} ${x(t1)},${y(0)}" fill="${c}" fill-opacity=".08" stroke="none"/>` +
           `<polyline points="${pts}" fill="none" stroke="${c}" stroke-width="1.8" stroke-linejoin="round"/>`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${g}${paths}</svg>`;
}

async function tabMetrics(s, token) {
  const ranges = { 900: "15 min", 3600: "1 hour", 21600: "6 hours", 86400: "24 hours", 604800: "7 days" };
  const st = tabMetrics.state ||= { range: 3600, proxy: "" };
  $("#tab").innerHTML = `<div class="row" style="margin-bottom:14px">
      <select id="range">${Object.entries(ranges).map(([k, v]) => `<option value="${k}" ${k == st.range ? "selected" : ""}>${v}</option>`).join("")}</select>
      <select id="proxy"><option value="">All frontends</option></select>
      <span class="muted" id="bucket"></span></div><div class="grid charts" id="charts"></div>`;
  const load = async () => {
    const d = await api(`/api/servers/${s.id}/metrics?range=${st.range}&proxy=${encodeURIComponent(st.proxy)}`);
    if (token !== routeToken) return;
    const sel = $("#proxy");
    sel.innerHTML = `<option value="">All frontends</option>` + d.proxies.map((p) => `<option ${p === st.proxy ? "selected" : ""}>${esc(p)}</option>`).join("");
    $("#bucket").textContent = `${d.t.length} points · ${d.bucket}s resolution`;
    const last = (a) => a.length ? a[a.length - 1] : 0;
    const charts = [
      ["Current sessions", [{ name: "sessions", data: d.sessions }], fmtNum, fmtNum(last(d.sessions))],
      ["Requests / connections per second", [{ name: "req/s", data: d.req_rate }, { name: "conn/s", data: d.conn_rate }], fmtNum, `${fmtNum(last(d.req_rate))} req/s`],
      ["Traffic", [{ name: "in", data: d.in_bps }, { name: "out", data: d.out_bps }], fmtBits, `${fmtBits(last(d.in_bps))} in · ${fmtBits(last(d.out_bps))} out`],
      ["HTTP responses / s", [{ name: "2xx", data: d.rsp_2xx, color: COLORS[1] }, { name: "4xx", data: d.rsp_4xx, color: COLORS[2] }, { name: "5xx", data: d.rsp_5xx, color: COLORS[3] }], fmtNum, `${fmtNum(last(d.rsp_5xx))} 5xx/s`],
      ["Errors / s (connection + response)", [{ name: "errors", data: d.errors, color: COLORS[3] }], fmtNum, fmtNum(last(d.errors))],
      ["Avg response time (ms)", [{ name: "ms", data: d.rtime, color: COLORS[4] }], fmtNum, `${fmtNum(last(d.rtime))} ms`],
    ];
    $("#charts").innerHTML = charts.map(([title, series, fmt, cur]) => `<div class="card chart-card"><h2>${title}<span class="cur">${esc(cur)}</span></h2>
      ${lineChart(d.t, series, fmt)}${series.length > 1 ? `<div class="legend">${series.map((x, i) => `<span><i style="background:${x.color || COLORS[i]}"></i>${x.name}</span>`).join("")}</div>` : ""}</div>`).join("");
  };
  $("#range").onchange = (e) => { st.range = +e.target.value; load(); };
  $("#proxy").onchange = (e) => { st.proxy = e.target.value; load(); };
  await load().catch((e) => toast(e.message, "err"));
  every(15000, load, token);
}

async function tabNetwork(s) {
  const st = tabNetwork.state ||= { all: false };
  $("#tab").innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:12px">
      <label class="check"><input type="checkbox" id="all" ${st.all ? "checked" : ""}>Show Docker / internal interfaces</label>
      <button class="btn small" id="reload">Refresh</button></div><div id="net"><div class="empty">Reading addresses…</div></div>`;
  const draw = async () => {
    let d;
    try { d = await api(`/api/servers/${s.id}/network`); }
    catch (e) { $("#net").innerHTML = `<div class="card empty lvl-critical">${esc(e.message)}</div>`; return; }
    const rows = d.addresses.filter((a) => st.all || a.kind === "lan");
    const hidden = d.addresses.length - rows.length;
    const bindTxt = (a) => a.binds.length ? a.binds.map((b) =>
      `<span class="badge ${b.wildcard ? "" : "UP"}" title="${esc(b.section)}${b.wildcard ? " (bind on all addresses)" : ""}">${esc(b.section.split(" ")[1])} :${esc(b.port)}${b.wildcard ? " *" : ""}</span>`).join(" ")
      : `<span class="muted">not used</span>`;
    $("#net").innerHTML = (d.warning ? `<div class="card lvl-warning" style="margin-bottom:12px">${esc(d.warning)}</div>` : "")
      + (d.missing.length ? `<div class="card lvl-critical" style="margin-bottom:12px">These bind lines use an address this host doesn't have.
          HAProxy won't start with them until the IP is added to the host:<br>${d.missing.map((b) =>
            `<span class="mono">${esc(b.section)}: bind ${esc(b.addr)}:${esc(b.port)}</span>`).join("<br>")}</div>` : "")
      + `<div class="card table-wrap"><table id="net-tbl"><thead><tr><th>Address</th><th>Interface</th><th>Type</th><th title="Internet-facing. Frontends listening here are marked WAN.">WAN</th><th>HAProxy listening</th><th></th></tr></thead><tbody>
      ${rows.map((a) => `<tr class="${a.wan ? "wan" : ""}"><td class="mono">${esc(a.ip)}<span class="muted">/${a.prefix}</span>${a.wan ? wanTag() : ""}</td><td class="mono">${esc(a.iface || "–")}</td>
        <td>${a.kind === "lan" ? `IPv${a.family}` : `<span class="muted">Docker</span>`}</td>
        <td>${a.kind === "lan" ? `<input type="checkbox" data-wan="${esc(a.ip)}" ${a.wan ? "checked" : ""} title="Internet-facing">` : ""}</td><td>${bindTxt(a)}</td>
        <td><button class="btn small" data-bind="${esc(a.family === 6 ? `[${a.ip}]` : a.ip)}" title="Copy a bind line for this address">Copy bind</button></td></tr>`).join("")
        || `<tr><td colspan="6" class="empty">No LAN addresses found.</td></tr>`}</tbody></table></div>
      <p class="hint">${hidden ? `${hidden} Docker / internal address${hidden > 1 ? "es" : ""} hidden. ` : ""}Read from ${esc(s.docker_container ? `the ${s.docker_container} container (network: ${d.network_mode || "?"})` : s.host === "local" ? "this machine" : s.host)}.
        <b>*</b> = a bind on all addresses (<span class="mono">bind *:443</span>); green = a bind on this address only.
        To give a site its own IP, add the IP to the VM, then use <span class="mono">bind &lt;ip&gt;:443 …</span> in that site's frontend.<br>
        <b>WAN</b>: tick the addresses that face the internet (the ones your router forwards to). Frontends listening on them, directly or with
        <span class="mono">*</span>, are highlighted in Live stats and Frontends &amp; backends.${d.wan_mode === "auto" ? " Until you tick one, public IPv4 addresses count as WAN." : ""}</p>`;
    $$("[data-wan]").forEach((box) => box.onchange = async () => {
      const ips = $$("[data-wan]").filter((x) => x.checked).map((x) => x.dataset.wan);
      try {
        await api(`/api/servers/${s.id}`, { method: "PUT", body: { wan_addresses: ips.length ? ips.join(" ") : "none" } });
        s.wan_addresses = ips.length ? ips.join(" ") : "none";
        wanInfo.drop(s.id);
        toast(ips.length ? `WAN addresses: ${ips.join(", ")}` : "No WAN addresses", "ok");
      } catch (e) { toast(e.message, "err"); }
      draw();
    });
    $$("[data-bind]").forEach((b) => b.onclick = () => {
      const line = `bind ${b.dataset.bind}:443 ssl crt /usr/local/etc/haproxy/certs/ alpn h2,http/1.1`;
      (navigator.clipboard ? navigator.clipboard.writeText(line) : Promise.reject()).then(() => toast("Copied: " + line, "ok"), () => prompt("Copy this line:", line));
    });
  };
  $("#all").onchange = (e) => { st.all = e.target.checked; draw(); };
  $("#reload").onclick = draw;
  draw();
}

// ---------------------------------------------------------- change log ----
// What a change made from the UI did: the commands it sent and its diff of haproxy.cfg.
function diffHtml(diff) {
  if (!diff) return `<div class="muted">haproxy.cfg was not changed.</div>`;
  return `<pre class="diff">${diff.replace(/\n$/, "").split("\n").map((l) => {
    const c = l.startsWith("+++") || l.startsWith("---") ? "d-file" : l.startsWith("@@") ? "d-hunk" : l.startsWith("+") ? "d-add" : l.startsWith("-") ? "d-del" : "";
    return `<span class="${c}">${esc(l) || " "}</span>`;
  }).join("")}</pre>`;
}

function diffCounts(diff) {
  const lines = (diff || "").split("\n");
  return { add: lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length, del: lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length };
}

function commandsHtml(cmds) {
  const list = (cmds || []).filter((c) => !c.read_only);
  if (!list.length) return `<div class="muted">None</div>`;
  return `<div class="cmds">${list.map((c) => `<div class="cmd"><span class="${c.ok ? "ok-mark" : "lvl-critical"}">${c.ok ? "✓" : "✗"}</span>
    <span class="badge">${c.kind === "runtime" ? "Runtime API" : esc(c.step || "shell")}</span> <span class="mono">${esc(c.cmd)}</span>
    ${c.out ? `<div class="mono muted cmd-out">→ ${esc(c.out)}</div>` : ""}</div>`).join("")}</div>`;
}

function changeHtml(ch) {
  if (!ch) return "";
  return `<div class="change">
    <div class="row" style="gap:8px"><span class="badge ${ch.ok ? "UP" : "DOWN"}">${ch.ok ? "applied" : "failed"}</span><b>${esc(ch.summary)}</b>
      <span class="muted">${esc(ch.source)} · ${esc(ch.username || "system")} · ${fmtTime(ch.ts)}</span></div>
    ${ch.note ? `<div class="hint" style="margin-top:6px">${esc(ch.note)}</div>` : ""}
    <h3>Commands sent</h3>${commandsHtml(ch.commands)}
    <h3>Change to haproxy.cfg</h3>${diffHtml(ch.diff)}</div>`;
}

function showChange(ch) {
  openModal(`<h2>What this change did</h2>${changeHtml(ch)}<div class="modal-actions"><button class="btn primary" id="ch-close">Close</button></div>`);
  $("#ch-close").onclick = closeModal;
}

// --------------------------------------------------------------- config ----
function cfgHighlight(text) {
  const rest = (t) => { const i = t.search(/\s#/); return i < 0 ? esc(t) : esc(t.slice(0, i)) + `<span class="c-com">${esc(t.slice(i))}</span>`; };
  return text.replace(/\n$/, "").split("\n").map((line, i) => {
    let h;
    const com = line.match(/^(\s*)(#.*)$/), sec = line.match(/^(\S+)(.*)$/), kw = line.match(/^(\s+)(\S+)(.*)$/);
    if (com) h = `${com[1]}<span class="c-com">${esc(com[2])}</span>`;
    else if (sec) h = `<span class="c-sec">${esc(sec[1])}</span><span class="c-name">${rest(sec[2])}</span>`;
    else if (kw) h = `${kw[1]}<span class="c-kw">${esc(kw[2])}</span>${rest(kw[3])}`;
    else h = esc(line);
    return `<div class="ln"><span class="n">${i + 1}</span><span class="t">${h || " "}</span></div>`;
  }).join("");
}

async function tabConfig(s, token) {
  const st = tabConfig.state ||= {};
  if (st.server !== s.id) Object.assign(st, { server: s.id, mode: "view", draft: null, origin: null });
  $("#tab").innerHTML = `<div class="grid cfg-grid">
    <div>
      <div class="row" style="justify-content:space-between;margin-bottom:10px">
        <div class="seg"><button data-view="view">Current config</button><button data-view="edit">Edit</button></div>
        <div class="row"><span id="dirty" class="pill hidden"><span class="dot amber"></span>unsaved edits</span>
          <span class="muted mono" id="cfg-meta"></span><button class="btn small" id="cfg-copy" title="Copy the whole haproxy.cfg as it is on the server">Copy</button>
          <button class="btn small" id="cfg-refresh">Refresh</button></div></div>
      <div id="cfg-origin"></div>
      <div id="cfg-stale"></div>
      <div id="cfg-view" class="cfg-view">Loading…</div>
      <div id="cfg-edit" class="hidden"><textarea id="cfg" class="code" spellcheck="false"></textarea>
        <div class="row" style="margin-top:10px">
          <button class="btn" id="review">Review changes</button>
          <button class="btn" data-mode="validate">Validate</button>
          <button class="btn" data-mode="save">Save…</button>
          <button class="btn primary" data-mode="save_reload">Save &amp; reload…</button>
          <button class="btn" data-mode="save_restart">Save &amp; restart…</button>
          <button class="btn ghost" id="discard">Discard edits</button></div>
        <div class="hint" style="margin-top:6px">Every save shows the diff first. It is validated with <span class="mono">haproxy -c</span> before it replaces the file, and the old file is kept as a backup.</div></div>
      <div id="steps"></div>
    </div>
    <div>
      <div class="card"><h2>Recent changes</h2><div class="hint" style="margin-bottom:8px">Every change made from HAProxyUI: what it did to haproxy.cfg and the commands it sent. Click one for details.</div>
        <div id="changes" class="change-list"></div></div>
      <div class="card" style="margin-top:14px"><h2>Backups</h2><div class="hint" style="margin-bottom:8px">Made on each save. Click one to load it into the editor.</div><div id="backups" class="mono"></div></div>
    </div></div>`;
  // st.draft: editor text that differs from the file, or null. st.base: fingerprint of the file the draft
  // was started from. Saving sends it, so a draft made before someone else's change can't silently undo it.
  let current = "", sha = "", watcher = null;
  const setDirty = () => {
    const v = $("#cfg").value;
    if (v === current) { st.draft = null; st.base = sha; } else { if (st.draft == null) st.base = sha; st.draft = v; }
    $("#dirty").classList.toggle("hidden", st.draft == null && !st.origin);
    showStale();
    refreshOrigin();
  };
  const showStale = () => {
    const stale = st.draft != null && st.base && st.base !== sha;
    $("#cfg-stale").innerHTML = stale ? staleBanner(`haproxy.cfg was changed elsewhere (form editor, another tab or user) after you started editing.
      Saving your edits now would undo that change, so it is blocked.`,
      `<button class="btn small" id="st-review">Review</button><button class="btn small primary" id="st-latest">Load latest (drop my edits)</button>
       <button class="btn small ghost" id="st-keep" title="Save will replace the file with your text, undoing the other change">Keep my edits</button>`) : "";
    if (!stale) return;
    $("#st-latest").onclick = () => { st.draft = null; st.origin = null; $("#cfg").value = current; setDirty(); };
    $("#st-keep").onclick = () => { st.base = sha; showStale(); toast("Your edits are based on the latest file now. Review before saving: it will undo the other change."); };
    $("#st-review").onclick = () => $("#review").click();
  };
  // st.origin: set while the editor holds a backup copy instead of the live file. Shown as a warning banner
  // (in both views) until it is saved, discarded or replaced by the latest file.
  let originDiff = null, originTimer = null;
  const showOrigin = () => {
    const o = st.origin;
    $("#cfg").classList.toggle("from-backup", !!o);
    $("#dirty").innerHTML = o ? `<span class="dot amber"></span>backup copy, not live` : `<span class="dot amber"></span>unsaved edits`;
    if (!o) { $("#cfg-origin").innerHTML = ""; return; }
    const diffTxt = !originDiff ? "Comparing with the live file…"
      : originDiff.diff ? `It differs from the live config on ${esc(s.name)} by <span class="d-add-t">+${originDiff.added}</span> <span class="d-del-t">−${originDiff.removed}</span> lines.`
      : `It is identical to the live config on ${esc(s.name)}.`;
    $("#cfg-origin").innerHTML = `<div class="card backup-banner"><div class="bb-icon">⚠</div>
      <div class="bb-text"><b>You are looking at a backup, not the live config.</b>
        <div>The editor holds haproxy.cfg from <span class="mono">${esc(o.what)}</span>${o.ts ? ` (${esc(fmtTime(o.ts))}, ${ago(o.ts)})` : ""}.
          ${diffTxt} HAProxy keeps running the live config: nothing changes unless you save this.
          ${st.mode === "view" ? `<br><b>Current config</b> below shows the <b>live</b> file; switch to <b>Edit</b> to see the backup.` : ""}</div></div>
      <div class="row bb-actions"><button class="btn small" id="bb-compare">Compare with live</button>
        <button class="btn small primary" id="bb-live">Back to live config</button></div></div>`;
    $("#bb-compare").onclick = () => $("#review").click();
    $("#bb-live").onclick = () => { st.origin = null; st.draft = null; $("#cfg").value = current; setDirty(); setMode("view"); };
  };
  const refreshOrigin = () => {
    clearTimeout(originTimer);
    if (!st.origin) return showOrigin();
    originTimer = setTimeout(async () => {
      try { originDiff = await review(); } catch { originDiff = null; }
      if (token === routeToken) showOrigin();
    }, 400);
  };
  const setMode = (m) => {
    st.mode = m;
    $$("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === m));
    $("#cfg-view").classList.toggle("hidden", m !== "view"); $("#cfg-edit").classList.toggle("hidden", m !== "edit");
    if (m === "edit") $("#cfg").focus();
    showOrigin();
  };
  const loadCfg = async (keepDraft = true) => {
    try {
      const d = await api(`/api/servers/${s.id}/config`);
      current = d.content; sha = d.sha;
      if (watcher) watcher.sha = sha;
      $("#cfg-view").innerHTML = cfgHighlight(current);
      $("#cfg-meta").textContent = `${d.path} · ${current.replace(/\n$/, "").split("\n").length} lines`;
      if (!keepDraft) st.draft = null;
      $("#cfg").value = st.draft != null ? st.draft : current;
      setDirty();
    } catch (e) { $("#cfg-view").innerHTML = `<div class="empty lvl-critical">${esc(e.message)}</div>`; }
  };
  const loadChanges = async () => {
    const ch = (await api(`/api/servers/${s.id}/changes?limit=30`)).changes;
    $("#changes").innerHTML = ch.length ? ch.map((c) => {
      const n = diffCounts(c.diff);
      return `<a href="#" data-ch="${c.id}"><div class="row" style="justify-content:space-between;gap:6px"><span><span class="${c.ok ? "ok-mark" : "lvl-critical"}">${c.ok ? "✓" : "✗"}</span> ${esc(c.summary)}</span>
        <span class="mono">${c.diff ? `<span class="d-add-t">+${n.add}</span> <span class="d-del-t">−${n.del}</span>` : c.ok ? `<span class="muted">live only</span>` : `<span class="muted">not applied</span>`}</span></div>
        <div class="muted" style="font-size:12px">${esc(c.source)} · ${esc(c.username || "system")} · ${ago(c.ts)}</div></a>`;
    }).join("") : `<span class="muted">No changes yet.</span>`;
    $$("[data-ch]").forEach((a) => a.onclick = (e) => { e.preventDefault(); showChange(ch.find((c) => c.id == a.dataset.ch)); });
  };
  const loadBackups = async () => {
    const b = (await api(`/api/servers/${s.id}/config/backups`)).backups;
    $("#backups").innerHTML = b.length ? b.map((p) => `<div><a href="#" data-bak="${esc(p)}">${esc(p.split("/").pop())}</a></div>`).join("") : `<span class="muted">None yet</span>`;
    $$("[data-bak]").forEach((a) => a.onclick = async (e) => {
      e.preventDefault();
      $("#cfg").value = (await api(`/api/servers/${s.id}/config/backup?path=${encodeURIComponent(a.dataset.bak)}`)).content;
      st.origin = { what: a.dataset.bak.split("/").pop(), ts: null };
      setDirty(); setMode("edit");
    });
  };
  const review = async () => (await api(`/api/servers/${s.id}/config/diff`, { method: "POST", body: { content: $("#cfg").value } }));
  const apply = async (mode, btn) => busy(btn, async () => {
    const r = await api(`/api/servers/${s.id}/config`, { method: "POST", body: { content: $("#cfg").value, mode, base_sha: st.base || sha } });
    if (r.steps.some((x) => x.conflict)) await loadCfg();   // shows the "changed elsewhere" banner
    $("#steps").innerHTML = r.steps.map((x) => `<div style="margin-top:12px"><b>${esc(x.step)}</b> <span class="${x.ok ? "" : "lvl-critical"}">${x.ok ? "ok" : "failed"}</span>
      ${x.command ? `<span class="muted mono"> $ ${esc(x.command)}</span>` : ""}${x.backup ? `<span class="muted mono"> backup: ${esc(x.backup)}</span>` : ""}
      ${((x.stdout || "") + (x.stderr || "")).trim() ? `<pre class="out">${esc(((x.stdout || "") + "\n" + (x.stderr || "")).trim())}</pre>` : ""}</div>`).join("");
    toast(r.ok ? (mode === "validate" ? "Configuration is valid" : "Configuration applied") : "Failed: see the details below", r.ok ? "ok" : "err");
    if (mode !== "validate" && r.change) {
      if (r.ok) { st.draft = null; st.origin = null; await loadCfg(false); setMode("view"); }
      showChange(r.change);
      loadChanges(); loadBackups();
    }
  });
  $$("[data-view]").forEach((b) => b.onclick = () => setMode(b.dataset.view));
  $("#cfg").addEventListener("input", setDirty);
  $("#cfg").addEventListener("keydown", (e) => {
    if (e.key === "Tab") { e.preventDefault(); const t = e.target, p = t.selectionStart; t.setRangeText("    ", p, t.selectionEnd, "end"); setDirty(); }
  });
  $("#cfg-refresh").onclick = () => { loadCfg(); loadChanges(); };
  $("#cfg-copy").onclick = () => copyOrShow(current, `haproxy.cfg (${current.replace(/\n$/, "").split("\n").length} lines)`);
  $("#discard").onclick = () => { st.draft = null; st.origin = null; $("#cfg").value = current; setDirty(); };
  $("#review").onclick = (e) => busy(e.target, async () => {
    const d = await review();
    openModal(`<h2>Your edits</h2><p class="muted" style="margin-top:0">Compared with the file on the server: <span class="d-add-t">+${d.added}</span> <span class="d-del-t">−${d.removed}</span> lines.</p>
      ${diffHtml(d.diff)}<div class="modal-actions"><button class="btn primary" id="rv-close">Close</button></div>`);
    $("#rv-close").onclick = closeModal;
  });
  $$("[data-mode]").forEach((b) => b.onclick = async () => {
    const mode = b.dataset.mode;
    if (mode === "validate") return apply(mode, b);
    const d = await review();
    if (!d.diff) return toast("No changes to save. Use Reload or Restart at the top to apply the file as it is.");
    const label = { save: "Save", save_reload: "Save & reload", save_restart: "Save & restart" }[mode];
    openModal(`<h2>${label}: review the changes</h2>
      <p class="muted" style="margin-top:0"><span class="d-add-t">+${d.added}</span> <span class="d-del-t">−${d.removed}</span> lines.
      The new file is checked with <span class="mono">haproxy -c</span> first; if HAProxy rejects it, nothing changes.
      ${mode === "save" ? "HAProxy keeps running the old config until the next reload." : mode === "save_restart" ? "A restart drops open connections." : "A reload is graceful: open connections finish on the old config."}</p>
      ${diffHtml(d.diff)}
      <div class="modal-actions"><button class="btn" id="rv-cancel">Cancel</button><button class="btn primary" id="rv-apply">${label}</button></div>`);
    $("#rv-cancel").onclick = closeModal;
    $("#rv-apply").onclick = () => { closeModal(); apply(mode, b); };
  });
  setMode(st.mode);
  await Promise.all([loadCfg(), loadChanges().catch(() => {}), loadBackups().catch(() => {})]);
  if (token !== routeToken) return;
  watcher = watchConfig(s, token, sha, async () => {
    const had = st.draft != null;
    await loadCfg();
    loadChanges().catch(() => {}); loadBackups().catch(() => {});
    if (!had) toast("haproxy.cfg changed elsewhere: showing the latest version.");
  });
}

async function tabEvents(s, token) {
  $("#tab").innerHTML = `<div class="card" id="ev"></div>`;
  const load = async () => { const ev = await api(`/api/events?server_id=${s.id}&limit=300`); if (token === routeToken) $("#ev").innerHTML = eventsTable(ev, false); };
  await load(); every(15000, load, token);
}

// --------------------------------------------------------- certificates ----
// Follow certbot's output for one certificate in #out, polling until the run ends (or the page changes).
async function watchCertLog(c, token, onDone) {
  const st = watchCertLog.state ||= {};
  if (st.id === c.id && st.token === token && st.active) return;  // already following this run
  Object.assign(st, { id: c.id, token, active: true });
  $("#out").innerHTML = `<div class="card cert-log" style="margin-top:16px">
    <div class="row" style="justify-content:space-between"><h2 style="margin:0">certbot · ${esc(c.name)}</h2>
      <div class="row"><span id="log-state" class="pill on"><span class="dot amber"></span>starting…</span><span id="log-time" class="muted mono"></span>
      <label class="check" style="margin:0"><input type="checkbox" id="log-follow" checked>Follow</label>
      <button class="btn small ghost" id="log-close">Close</button></div></div>
    <pre class="out log-out" id="log-out"></pre></div>`;
  const out = $("#log-out");
  $("#log-close").onclick = () => { st.active = false; $("#out").innerHTML = ""; };
  let since = 0, run = null;
  const fmtDur = (s) => s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  while (st.active && st.id === c.id && token === routeToken) {
    let d;
    try { d = await api(`/api/certificates/${c.id}/log?since=${since}`); } catch (e) { toast(e.message, "err"); break; }
    if (!$("#log-out")) break;  // closed or re-rendered
    if (run !== null && d.run !== run) since = 0;  // a newer run started
    run = d.run;
    if (d.lines.length) {
      const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
      out.insertAdjacentHTML("beforeend", d.lines.map((l) => {
        const cls = /error|failed|problem|unauthorized|timed out/i.test(l) ? "log-bad"
          : /^(certbot finished|installed|successfully|congratulations)/i.test(l.trim()) ? "log-good"
          : l.startsWith("$ ") ? "log-cmd" : /^(waiting|performing|requesting|renewing|installing|cleaning)/i.test(l.trim()) ? "log-step" : "";
        return `<span class="${cls}">${esc(l) || " "}</span>`;
      }).join(""));
      if ($("#log-follow").checked && (atBottom || since === 0)) out.scrollTop = out.scrollHeight;
    }
    since = d.next;
    const state = d.running ? ["amber", "running"] : d.ok ? ["green", "succeeded"] : d.ok === false ? ["red", "failed"] : ["", "last run"];
    $("#log-state").innerHTML = `<span class="dot ${state[0]}"></span>${state[1]}${d.user ? ` · ${esc(d.user)}` : ""}`;
    if (d.started) $("#log-time").textContent = d.running ? fmtDur(Date.now() / 1000 - d.started) : d.ended ? `took ${fmtDur(d.ended - d.started)}` : fmtTime(d.started);
    if (!d.running) {
      if (!d.lines.length && since === 0) out.innerHTML = `<span class="muted">No log yet for this certificate.</span>`;
      if (!d.stored && st.active) onDone?.(d);
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  st.active = false;
}

async function pageCerts(_, token) {
  view.innerHTML = `<div class="page-head"><div><h1>Certificates</h1><div class="muted">Let's Encrypt and other ACME CAs · issued with certbot, deployed to HAProxy, renewed automatically</div></div>
    <button class="btn primary" id="add">+ New certificate</button></div><div class="card table-wrap" id="list"></div><div id="out"></div>`;
  const load = async () => {
    const d = await api("/api/certificates");
    if (token !== routeToken) return;
    $("#add").onclick = () => certForm(null, d);
    $("#list").innerHTML = d.certificates.length ? `<table><thead><tr><th>Name</th><th>Domains</th><th>Server</th><th>CA / challenge</th><th>Status</th><th>Expires</th><th>Auto renew</th><th></th></tr></thead><tbody>
      ${d.certificates.map((c) => {
        const cls = c.status === "valid" ? (c.days_left < 14 ? "amber" : "green") : c.status === "error" ? "red" : c.status === "running" ? "amber" : "";
        return `<tr><td><b>${esc(c.name)}</b></td><td class="mono">${c.domains.map(esc).join("<br>")}</td><td>${esc(c.server_name || "–")}</td>
          <td class="muted">${esc(c.acme_server.startsWith("https://") ? new URL(c.acme_server).host : c.acme_server)}<br>${c.challenge === "http" ? "HTTP-01" : "DNS-01 Cloudflare"}</td>
          <td><span class="pill on" title="${esc(c.last_error)}"><span class="dot ${cls}"></span>${esc(c.status)}</span></td>
          <td>${c.expires_at ? `${esc(new Date(c.expires_at * 1000).toLocaleDateString())}<div class="muted">${c.days_left} days</div>` : "–"}</td>
          <td>${c.auto_renew ? "✓" : "–"}</td>
          <td class="num" style="white-space:nowrap"><button class="btn small primary" data-issue="${c.id}">${c.expires_at ? "Renew now" : "Issue"}</button>
            <button class="btn small" data-deploy="${c.id}" ${c.expires_at ? "" : "disabled"}>Deploy</button>
            <button class="btn small" data-clog="${c.id}" ${c.has_log ? "" : "disabled"} title="certbot output of the ${c.running ? "current" : "last"} run">Log</button>
            <button class="btn small" data-cedit="${c.id}">Edit</button></td></tr>`;
      }).join("")}</tbody></table>` : `<div class="empty">No certificates yet.<br><br>HTTP-01 needs your domain's DNS pointing at this HAProxy on port 80, with
        <span class="mono">/.well-known/acme-challenge/</span> forwarded to HAProxyUI (the bundled haproxy.cfg does this).</div>`;
    $$("[data-cedit]").forEach((b) => b.onclick = () => certForm(d.certificates.find((c) => c.id == b.dataset.cedit), d));
    const follow = (c) => watchCertLog(c, token, (r) => {
      toast(r.ok ? `${c.name}: certificate issued and installed` : `${c.name}: certbot failed, see the log`, r.ok ? "ok" : "err");
      load();
    });
    $$("[data-issue]").forEach((b) => b.onclick = () => busy(b, async () => {
      const c = d.certificates.find((x) => x.id == b.dataset.issue);
      if (c.running) return follow(c);
      const other = d.certificates.find((x) => x.running);
      if (other) return toast(`certbot can only run for one certificate at a time, and it is running for '${other.name}' now. Wait for it to finish, then try again.`, "err");
      try { await api(`/api/certificates/${c.id}/issue${c.expires_at ? "?force=1" : ""}`, { method: "POST" }); }
      catch (e) { if (!/already running/.test(e.message)) return toast(e.message, "err"); }
      load(); follow(c);
    }));
    $$("[data-clog]").forEach((b) => b.onclick = () => follow(d.certificates.find((x) => x.id == b.dataset.clog)));
    // A run started elsewhere (auto renewal, another browser): follow it.
    const running = d.certificates.find((c) => c.running);
    if (running && !watchCertLog.state?.active) follow(running);
    $$("[data-deploy]").forEach((b) => b.onclick = () => busy(b, async () => {
      const r = await api(`/api/certificates/${b.dataset.deploy}/deploy`, { method: "POST" });
      toast(r.output, r.ok ? "ok" : "err"); load();
    }));
  };
  await load().catch((e) => toast(e.message, "err"));
  every(15000, load, token);
}

async function certForm(c, d) {
  const isNew = !c;
  const servers = await api("/api/servers");
  if (!servers.length) return toast("Add a server first", "err");
  c = c || { name: "", domains: [], email: d.default_email, server_id: servers[0].id, challenge: "http", acme_server: "letsencrypt", key_type: "ecdsa", auto_renew: 1, cert_dir: "", eab_kid: "" };
  const known = Object.keys(d.acme_servers), custom = !known.includes(c.acme_server);
  openModal(`<h2>${isNew ? "New certificate" : "Edit " + esc(c.name)}</h2>
  <form id="cert-form" class="grid" style="gap:14px"><div class="form-grid">
    <label>Name<input name="name" value="${esc(c.name)}" placeholder="example-com" ${isNew ? "" : "disabled"}><span class="hint">Becomes <span class="mono">&lt;name&gt;.pem</span> in HAProxy's cert folder</span></label>
    <label>Deploy to<select name="server_id">${servers.map((s) => `<option value="${s.id}" ${s.id == c.server_id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>
    <label class="full">Domains (one per line or comma separated)<textarea name="domains" rows="3" placeholder="example.com&#10;www.example.com">${esc(c.domains.join("\n"))}</textarea></label>
    <label>Account email<input name="email" type="email" value="${esc(c.email)}" placeholder="you@example.com"><span class="hint">Expiry notices from the CA</span></label>
    <label>Key type<select name="key_type"><option value="ecdsa" ${c.key_type === "ecdsa" ? "selected" : ""}>ECDSA P-256 (recommended)</option><option value="rsa" ${c.key_type === "rsa" ? "selected" : ""}>RSA 2048</option></select></label>
    <label>ACME server<select name="acme_pick">${known.map((k) => `<option value="${k}" ${k === c.acme_server ? "selected" : ""}>${k}</option>`).join("")}<option value="custom" ${custom ? "selected" : ""}>Custom directory URL…</option></select></label>
    <label id="acme-url-wrap" class="${custom ? "" : "hidden"}">Directory URL<input name="acme_url" value="${custom ? esc(c.acme_server) : ""}" placeholder="https://ca.internal/acme/directory"></label>
    <label>EAB key ID<input name="eab_kid" value="${esc(c.eab_kid)}" placeholder="ZeroSSL / Google / step-ca"><span class="hint">Only if your CA requires External Account Binding</span></label>
    <label>EAB HMAC key<input name="eab_hmac_key" type="password" placeholder="${c.has_eab_hmac_key ? "•••••• (unchanged)" : ""}"></label>
    <label>Challenge<select name="challenge"><option value="http" ${c.challenge === "http" ? "selected" : ""}>HTTP-01 (through HAProxy port 80)</option>
      <option value="dns-cloudflare" ${c.challenge === "dns-cloudflare" ? "selected" : ""}>DNS-01 via Cloudflare (allows wildcards)</option></select></label>
    <label id="dns-wrap" class="${c.challenge === "dns-cloudflare" ? "" : "hidden"}">Cloudflare API token<input name="dns_token" type="password" placeholder="${c.has_dns_token ? "•••••• (unchanged)" : "Zone:DNS:Edit token"}"></label>
    <label class="full">HAProxy cert folder<input name="cert_dir" value="${esc(c.cert_dir)}" placeholder="default: &lt;config folder&gt;/certs"></label>
    <label class="check full"><input type="checkbox" name="auto_renew" ${c.auto_renew ? "checked" : ""}>Renew automatically</label>
    ${isNew ? `<label class="check full"><input type="checkbox" name="agree_tos">I accept the selected CA's terms of service / subscriber agreement</label>` : ""}
  </div></form>
  <div class="modal-actions">${isNew ? "" : `<button class="btn danger" id="del" style="margin-right:auto">Delete</button>`}
    <button class="btn" id="cancel">Cancel</button><button class="btn primary" id="save">${isNew ? "Create" : "Save"}</button></div>`);
  const f = $("#cert-form");
  f.acme_pick.onchange = () => $("#acme-url-wrap").classList.toggle("hidden", f.acme_pick.value !== "custom");
  f.challenge.onchange = () => $("#dns-wrap").classList.toggle("hidden", f.challenge.value !== "dns-cloudflare");
  $("#cancel").onclick = closeModal;
  if (!isNew) $("#del").onclick = async () => {
    if (!confirm(`Delete certificate ${c.name} from HAProxyUI?`)) return;
    const rm = confirm(`Also delete ${c.name}.pem from HAProxy's cert folder?\n\nOnly do this if no HAProxy bind still needs it.`);
    await api(`/api/certificates/${c.id}?remove_file=${rm}`, { method: "DELETE" }); closeModal(); toast("Deleted"); route();
  };
  $("#save").onclick = (e) => busy(e.target, async () => {
    const body = {
      name: f.name.value, server_id: f.server_id.value, domains: f.domains.value, email: f.email.value, key_type: f.key_type.value,
      acme_server: f.acme_pick.value === "custom" ? f.acme_url.value : f.acme_pick.value, eab_kid: f.eab_kid.value, eab_hmac_key: f.eab_hmac_key.value,
      challenge: f.challenge.value, dns_token: f.dns_token.value, cert_dir: f.cert_dir.value, auto_renew: f.auto_renew.checked,
      agree_tos: isNew ? f.agree_tos.checked : true,
    };
    await api(isNew ? "/api/certificates" : `/api/certificates/${c.id}`, { method: isNew ? "POST" : "PUT", body });
    closeModal(); toast(isNew ? "Created — click Issue to request it" : "Saved", "ok"); route();
  });
}

// --------------------------------------------------------------- events ----
function eventsTable(ev, showServer) {
  if (!ev.length) return `<div class="empty">No events yet.</div>`;
  return `<div class="table-wrap"><table><thead><tr><th>Time</th>${showServer ? "<th>Server</th>" : ""}<th>Source</th><th>Message</th></tr></thead><tbody>
    ${ev.map((e) => `<tr><td class="muted" title="${esc(fmtTime(e.ts))}" style="white-space:nowrap">${esc(ago(e.ts))}</td>
      ${showServer ? `<td style="white-space:nowrap">${esc(e.server_name || "–")}</td>` : ""}<td><span class="pill">${esc(e.source)}</span></td>
      <td class="lvl-${esc(e.level)}">${esc(e.message)}</td></tr>`).join("")}</tbody></table></div>`;
}

// -------------------------------------------------------------- backups ----
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const ZONES = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return []; } })();

// Files that differ between two backups, or between a backup and the server now.
function fileChangesHtml(files) {
  if (!files.length) return `<div class="muted">No differences.</div>`;
  const badge = { added: "ok-mark", removed: "lvl-critical", changed: "lvl-warning" };
  return files.map((f) => `<div style="margin-top:12px"><span class="${badge[f.status] || ""}">${esc(f.status)}</span> <span class="mono">${esc(f.path)}</span>
    ${f.diff ? diffHtml(f.diff) : f.note ? `<span class="muted"> · ${esc(f.note)}</span>` : ""}</div>`).join("");
}

function stepsHtml(steps) {
  return steps.map((x) => `<div style="margin-top:12px"><b>${esc(x.step)}</b> <span class="${x.ok ? "" : "lvl-critical"}">${x.ok ? "ok" : "failed"}</span>
    ${x.command ? `<span class="muted mono"> $ ${esc(x.command)}</span>` : ""}${x.backup ? `<span class="muted mono"> backup: ${esc(x.backup)}</span>` : ""}
    ${((x.stdout || "") + (x.stderr || "")).trim() ? `<pre class="out">${esc(((x.stdout || "") + "\n" + (x.stderr || "")).trim())}</pre>` : ""}</div>`).join("");
}

async function pageBackups(_, token) {
  view.innerHTML = `<div class="page-head"><div><h1>Backups</h1><div class="muted">Scheduled and on-demand copies of each server's HAProxy config folder and HAProxyUI's own data</div></div>
    <button class="btn primary" id="bk-now">Back up now</button></div><div id="bk"></div>`;
  // Show a timestamp in the container's time zone, which is what the schedule uses.
  let off = 0;
  const clock = (ts, withDate) => {
    const iso = new Date((ts + off * 60) * 1000).toISOString();
    return (withDate ? iso.slice(0, 10) + " " : "") + iso.slice(11, 16);
  };
  const render = (d) => {
    const st = d.settings, on = st.backup_enabled === "1";
    const m = /^([+-])(\d\d)(\d\d)$/.exec(d.utc_offset || "+0000");
    off = m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]) : 0;
    const sched = { hours: `every ${st.backup_every_hours} hours`, daily: `daily at ${st.backup_time}`,
      weekly: `every ${WEEKDAYS[+st.backup_weekday]} at ${st.backup_time}` }[st.backup_frequency];
    const nextTxt = !on ? "off" : d.running ? "running now" : d.next <= d.now ? "due now" : `${clock(d.next, true)} ${esc(d.tz)} (in ${Math.round((d.next - d.now) / 3600 * 10) / 10} h)`;
    const last = d.last;
    $("#bk").innerHTML = `<div class="grid two">
      <div class="card"><h2>Schedule</h2>
        <form id="bk-form" class="form-grid">
          <label class="check full"><input type="checkbox" name="backup_enabled" ${on ? "checked" : ""}>Make backups automatically</label>
          <label>How often<select name="backup_frequency">
            <option value="hours" ${st.backup_frequency === "hours" ? "selected" : ""}>Every few hours</option>
            <option value="daily" ${st.backup_frequency === "daily" ? "selected" : ""}>Daily</option>
            <option value="weekly" ${st.backup_frequency === "weekly" ? "selected" : ""}>Weekly</option></select></label>
          <label data-f="hours">Hours between backups<input name="backup_every_hours" type="number" min="1" max="168" value="${esc(st.backup_every_hours)}"></label>
          <label data-f="weekly">Day<select name="backup_weekday">${WEEKDAYS.map((w, i) => `<option value="${i}" ${+st.backup_weekday === i ? "selected" : ""}>${w}</option>`).join("")}</select></label>
          <label data-f="daily weekly">Time<input name="backup_time" type="time" value="${esc(st.backup_time)}"></label>
          <label>Time zone<select name="timezone"><option value="">Container default (${esc(d.container_tz)})</option>
            ${[...new Set([...ZONES, st.timezone].filter(Boolean))].map((z) => `<option ${z === st.timezone ? "selected" : ""}>${esc(z)}</option>`).join("")}</select></label>
          <label>Keep the newest<input name="backup_keep" type="number" min="1" max="1000" value="${esc(st.backup_keep)}"><span class="hint">Older backups are deleted after each run, manual ones included.</span></label>
          <label class="full">Backup folder<input name="backup_dir" value="${esc(st.backup_dir)}" placeholder="${esc(d.default_dir)}">
            <span class="hint">A path inside the HAProxyUI container. Blank keeps them in the haproxyui-data volume; to keep copies off this host, mount a NAS share into the container and put its path here.</span></label>
          <label class="check full"><input type="checkbox" name="backup_include_app" ${st.backup_include_app === "1" ? "checked" : ""}>Include HAProxyUI's own data: servers, certificate settings, app settings and certbot's account</label>
          <div class="full row"><button class="btn primary" type="submit">Save schedule</button>
            <span class="hint">Now in ${esc(d.tz_name || d.tz)}: ${clock(d.now)} ${esc(d.tz)} (UTC${esc(d.utc_offset)}). Schedule times are in this time zone.</span></div>
        </form></div>
      <div class="card"><h2>Status</h2>
        <div class="kv"><div class="muted">Schedule</div><div>${on ? esc(sched) : `<span class="muted">off: only “Back up now”</span>`}</div>
          <div class="muted">Next backup</div><div>${nextTxt}</div>
          <div class="muted">Last backup</div><div>${last ? `<span class="${last.ok ? "ok-mark" : "lvl-warning"}">${last.ok ? "✓" : "⚠"}</span> ${fmtTime(last.ts)} (${ago(last.ts)})${last.ok ? "" : `<div class="lvl-warning" style="font-size:12.5px">${esc(last.message)}</div>`}` : `<span class="muted">none yet</span>`}</div>
          <div class="muted">Stored in</div><div class="mono">${esc(d.folder)}</div></div>
        <p class="hint" style="margin-bottom:0">Each backup is one <span class="mono">.tar.gz</span>: every server's config folder (haproxy.cfg, certs/, crt-lists/, server-state; not the <span class="mono">.bak</span> copies made on each save)
          ${st.backup_include_app === "1" ? "and HAProxyUI's data. Stored secrets such as the Cloudflare token stay encrypted inside it; the key is <span class=\"mono\">secret.key</span> in the data volume (or <span class=\"mono\">HAPROXYUI_SECRET_KEY</span>), so keep a copy of that somewhere safe too." : "."}
          The archives hold private keys: they are readable only by HAProxyUI (mode 600).</p></div></div>
      <div class="card table-wrap" style="margin-top:16px"><h2>Backups (${d.backups.length})</h2>
        ${d.backups.length ? `<table><thead><tr><th>Made</th><th>How</th><th>Servers</th><th>Changes</th><th class="num">Size</th><th></th></tr></thead><tbody>
          ${d.backups.map((b) => `<tr><td>${fmtTime(b.ts)}<div class="muted" style="font-size:12px">${ago(b.ts)}</div></td>
            <td>${b.trigger === "manual" ? `manual${b.user ? ` · ${esc(b.user)}` : ""}` : b.trigger === "pre-restore" ? `before a restore${b.user ? ` · ${esc(b.user)}` : ""}` : "scheduled"}</td>
            <td>${b.error ? `<span class="lvl-critical">${esc(b.error)}</span>` : (b.servers || []).map((x) => `<div><span class="${x.ok ? "ok-mark" : "lvl-critical"}">${x.ok ? "✓" : "✗"}</span> ${esc(x.name)}
              <span class="muted">${x.ok ? `${x.files} files` : esc(x.error || "")}</span>
              ${x.ok ? ` · <a href="#" data-open="${esc(b.name)}" data-srv="${esc(x.name)}" data-id="${x.id}" data-ts="${b.ts}" title="Load this haproxy.cfg into the Config editor; nothing is saved until you save it there">open haproxy.cfg</a>
                · <a href="#" data-restore="${esc(b.name)}" data-srv="${esc(x.name)}" title="Put this server's config folder back the way it was in this backup, then reload">restore…</a>` : ""}</div>`).join("")}</td>
            <td>${b.changes == null ? `<span class="muted">${b.previous ? "–" : "first backup"}</span>` : b.changes === 0 ? `<span class="muted">no changes</span>`
              : `<button class="btn small" data-changes="${esc(b.name)}" title="Compare with the backup before it">${b.changes} file${b.changes === 1 ? "" : "s"} changed</button>`}</td>
            <td class="num">${fmtBytes(b.size)}</td>
            <td class="num" style="white-space:nowrap"><a class="btn small" href="/api/backups/${encodeURIComponent(b.name)}/download" download>Download</a>
              <button class="btn small ghost" data-del="${esc(b.name)}">Delete</button></td></tr>`).join("")}</tbody></table>`
          : `<div class="empty">No backups yet. Use “Back up now”, or turn on the schedule.</div>`}</div>`;
    const f = $("#bk-form");
    const showFields = () => $$("[data-f]", f).forEach((l) => l.classList.toggle("hidden", !l.dataset.f.split(" ").includes(f.backup_frequency.value)));
    f.backup_frequency.onchange = showFields; showFields();
    f.onsubmit = (e) => { e.preventDefault(); busy(f.querySelector("[type=submit]"), async () => {
      render(await api("/api/backups/settings", { method: "PUT", body: {
        backup_enabled: f.backup_enabled.checked, backup_frequency: f.backup_frequency.value, backup_every_hours: f.backup_every_hours.value,
        backup_weekday: f.backup_weekday.value, backup_time: f.backup_time.value, backup_keep: f.backup_keep.value,
        backup_dir: f.backup_dir.value, backup_include_app: f.backup_include_app.checked, timezone: f.timezone.value } }));
      toast("Backup schedule saved", "ok");
    }); };
    $$("[data-del]").forEach((b) => b.onclick = () => busy(b, async () => {
      if (!confirm(`Delete ${b.dataset.del}? This can't be undone.`)) return;
      await api(`/api/backups/${encodeURIComponent(b.dataset.del)}`, { method: "DELETE" });
      toast("Backup deleted", "ok"); load();
    }));
    $$("[data-open]").forEach((a) => a.onclick = async (e) => {
      e.preventDefault();
      try {
        const r = await api(`/api/backups/${encodeURIComponent(a.dataset.open)}/config?server=${encodeURIComponent(a.dataset.srv)}`);
        tabConfig.state = { server: +a.dataset.id, mode: "edit", draft: r.content,
          origin: { what: `backup ${a.dataset.open}`, ts: +a.dataset.ts || null } };
        location.hash = `#/server/${a.dataset.id}/config`;
      } catch (err) { toast(err.message, "err"); }
    });
  };
  // Changes since the previous backup.
  view.addEventListener("click", async (e) => {
    const c = e.target.closest("[data-changes]");
    if (c) {
      e.preventDefault();
      try {
        const r = await api(`/api/backups/${encodeURIComponent(c.dataset.changes)}/changes`);
        openModal(`<h2>Changes in this backup</h2>
          <p class="muted" style="margin-top:0">${esc(r.name)}<br>compared with the backup before it, ${esc(r.previous)}.
          Certificates and keys are listed but not shown; <span class="mono">server-state</span> isn't compared (it changes on every reload).</p>
          ${fileChangesHtml(r.files)}<div class="modal-actions"><button class="btn primary" id="m-close">Close</button></div>`);
        $("#m-close").onclick = closeModal;
      } catch (err) { toast(err.message, "err"); }
      return;
    }
    const a = e.target.closest("[data-restore]");
    if (a) { e.preventDefault(); restoreDialog(a.dataset.restore, a.dataset.srv); }
  });

  const restoreDialog = async (name, srv) => {
    openModal(`<h2>Restore ${esc(srv)}</h2><div class="muted">Comparing ${esc(name)} with what's on ${esc(srv)} now…</div>`);
    let p;
    try { p = await api(`/api/backups/${encodeURIComponent(name)}/restore?server=${encodeURIComponent(srv)}`); }
    catch (err) { closeModal(); return toast(err.message, "err"); }
    const nothing = !p.config.length && !p.certs.length;
    openModal(`<h2>Restore ${esc(srv)} from this backup?</h2>
      <p class="muted" style="margin-top:0">${esc(name)}. What would change on ${esc(srv)}:</p>
      <h3 style="margin-bottom:0">Config files</h3>${fileChangesHtml(p.config)}
      <h3 style="margin-bottom:4px">Certificates</h3>
      ${p.certs.length ? `<label class="check"><input type="checkbox" id="rs-certs">Also restore certificate files (${p.certs.length})</label>
        <div class="hint">Off by default: certificates in an older backup may be older than ones renewed since. If the restored config needs a
        certificate that's missing now, the check fails and nothing changes; tick this then.</div>${fileChangesHtml(p.certs)}`
        : `<div class="muted">Same as now.</div>`}
      <p class="hint">First a backup of the current state of every server is made (shown as “before a restore”), so you can undo this.
        Then the files are written, haproxy.cfg is checked with <span class="mono">haproxy -c</span> and installed, and HAProxy reloads.
        If the check fails, nothing is changed.</p>
      <div id="rs-steps"></div>
      <div class="modal-actions"><button class="btn ghost" id="rs-cancel">Cancel</button>
        <button class="btn primary" id="rs-go" ${nothing ? "disabled title=\"The server already matches this backup\"" : ""}>${nothing ? "Already matches" : "Restore and reload"}</button></div>`);
    $("#rs-cancel").onclick = closeModal;
    $("#rs-go").onclick = (e) => busy(e.target, async () => {
      const r = await api(`/api/backups/${encodeURIComponent(name)}/restore`, { method: "POST",
        body: { server: srv, certs: !!($("#rs-certs") && $("#rs-certs").checked) } });
      $("#rs-steps").innerHTML = `<h3>Result</h3>${stepsHtml(r.steps)}`;
      $("#rs-go").classList.add("hidden");
      $("#rs-cancel").textContent = "Close";
      toast(r.ok ? `${srv} restored and reloaded` : "Restore failed: see the details", r.ok ? "ok" : "err");
      load();
    });
  };

  const load = async () => { const d = await api("/api/backups"); if (token === routeToken) render(d); };
  $("#bk-now").onclick = (e) => busy(e.target, async () => {
    const r = await api("/api/backups/run", { method: "POST" });
    toast(r.ok ? `Backup made: ${r.name}` : r.message, r.ok ? "ok" : "err");
    await load();
  });
  await load();
}

async function pageEvents(_, token) {
  view.innerHTML = `<div class="page-head"><div><h1>Events</h1><div class="muted">Backend state changes, auto start actions, config changes</div></div>
    <select id="src"><option value="">All sources</option>${["checker", "autostart", "acme", "backup", "action", "config", "system"].map((s) => `<option>${s}</option>`).join("")}</select></div>
    <div class="card" id="ev"></div>`;
  const load = async () => { const ev = await api(`/api/events?limit=500&source=${$("#src").value}`); if (token === routeToken) $("#ev").innerHTML = eventsTable(ev, true); };
  $("#src").onchange = load;
  await load(); every(15000, load, token);
}

// ------------------------------------------------------------- settings ----
async function pageSettings() {
  const s = await api("/api/settings");
  const inp = (k, label, opts = {}) => `<label class="${opts.full ? "full" : ""}">${label}<input name="${k}" type="${opts.type || "text"}"
    value="${opts.secret ? "" : esc(s[k])}" placeholder="${esc(opts.secret && s["has_" + k] ? "•••••• (unchanged)" : opts.ph || "")}">${opts.hint ? `<span class="hint">${opts.hint}</span>` : ""}</label>`;
  const svc = (k, label) => `<label class="check"><input type="checkbox" name="svc_${k}" ${s["svc_" + k] !== "0" ? "checked" : ""}>${label}</label>`;
  view.innerHTML = `<div class="page-head"><div><h1>Settings</h1></div><button class="btn primary" id="save">Save settings</button></div>
  <form id="set-form" class="grid two">
    <div class="card"><h2>Services</h2><div class="grid" style="gap:12px">
      <div class="row" style="gap:20px">${svc("metrics", "Metrics collector")}${svc("checker", "Backend checker")}${svc("autostart", "Auto start")}${svc("acme", "Certificate renewal")}</div>
      <div class="hint">Turn a service off for every server here. Each server also has its own switches.</div>
      <div class="form-grid">
        ${inp("metrics_interval", "Metrics interval (s)", { type: "number" })}${inp("metrics_retention_days", "Keep metrics (days)", { type: "number" })}
        ${inp("checker_interval", "Checker interval (s)", { type: "number" })}${inp("autostart_interval", "Auto start interval (s)", { type: "number" })}
        ${inp("autostart_max_attempts", "Auto start attempts before giving up", { type: "number" })}${inp("autostart_cooldown", "Wait after giving up (s)", { type: "number" })}
        ${inp("acme_renew_days", "Renew certificates when fewer days left than", { type: "number" })}${inp("acme_default_email", "Default ACME account email")}
      </div></div></div>
    <div class="card"><h2>Alerts</h2><div class="form-grid">
      ${inp("alert_slack_webhook", "Slack webhook URL", { full: true, ph: "https://hooks.slack.com/services/…" })}
      ${inp("alert_telegram_token", "Telegram bot token", { secret: true })}${inp("alert_telegram_chat_id", "Telegram chat ID")}
      ${inp("alert_webhook_url", "Generic webhook (JSON POST)", { full: true, ph: "https://ntfy.sh/your-topic, n8n, Discord-compatible relay…" })}
      ${inp("alert_smtp_host", "SMTP host")}${inp("alert_smtp_port", "SMTP port", { type: "number" })}
      ${inp("alert_smtp_user", "SMTP user")}${inp("alert_smtp_password", "SMTP password", { type: "password", secret: true })}
      ${inp("alert_smtp_from", "From")}${inp("alert_smtp_to", "To")}
      <div class="full"><button type="button" class="btn" id="test-alert">Send test alert</button></div></div></div>
    <div class="card"><h2>Prometheus / Grafana</h2>
      <p class="muted" style="margin-top:0">Scrape <span class="mono">${esc(location.origin)}/metrics</span> from Prometheus, then chart it in Grafana.</p>
      <div class="form-grid">${inp("prometheus_token", "Bearer token (optional)", { full: true, secret: true, hint: "If set, Prometheus must send <span class='mono'>Authorization: Bearer &lt;token&gt;</span>." })}</div></div>
  </form>`;
  $("#save").onclick = (e) => busy(e.target, async () => {
    const body = {};
    $$("#set-form input[name]").forEach((i) => body[i.name] = i.type === "checkbox" ? (i.checked ? "1" : "0") : i.value);
    await api("/api/settings", { method: "PUT", body }); toast("Settings saved", "ok"); pageSettings(); refreshServices();
  });
  $("#test-alert").onclick = (e) => busy(e.target, async () => {
    const r = await api("/api/alerts/test", { method: "POST" });
    toast(r.results.length ? r.results.map((x) => `${x.channel}: ${x.ok ? "sent" : "failed — " + x.detail}`).join("\n") : "No alert channels configured (save settings first)",
      r.results.length && r.results.every((x) => x.ok) ? "ok" : "err");
  });
}

boot().catch(() => showLogin());
