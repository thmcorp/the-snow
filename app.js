/* THM Snow – crew salt log and storm clearing checklist.
   Talks to Supabase through one database function, api(name, pin, action, data).
   Taps are saved to an outbox first, so nothing is lost when a truck has no signal. */
"use strict";

const CFG = window.THM_CONFIG || {};
const POLL_MS = 8000;
const GPS_RADIUS_M = 120;
const YARDS_BULK = ["Cranston", "Lincoln", "Providence"];
// Plow / salt trucks with a salter (Tyler, 12-26). Shovel trucks (#5, #15) have no sander.
const SHOVEL_TRUCKS = [["#5", "2017 Chevy 2500"], ["#15", "2017 Ford F150"]];
// "2020 F550 (SNG) 3.0yd Salter" -> ["2020 F550 (SNG)", "3.0yd Salter"]
const truckParts = d => { const m = /^(.*?)\s+(\d+(?:\.\d+)?yd.*)$/.exec(d || ""); return m ? [m[1], m[2]] : [d || "", ""]; };
const SALT_TRUCKS = [["#4", "2026 F550 (SNG) 3.0yd Salter"], ["#11", "2019 F550 (SNG) 3.0yd Salter"], ["#46", "2020 F550 (SNG) 3.0yd Salter"], ["#6", "2019 F250 (Extended Cab) 2.0yd Salter"], ["#2", "2019 F250 (Crew Cab) 1.5yd Salter"]];
const YARDS_BAGS = ["Cranston", "Lincoln", "Providence", "EG"];

// ---------- local storage helpers ----------
const LS = {
  get(k, d) { try { const v = localStorage.getItem("thm:" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("thm:" + k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem("thm:" + k); } catch (e) {} }
};
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() :
  "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); }));

// ---------- state ----------
let AUTH = LS.get("auth", null);            // {name, pin, role, session}
let DATA = LS.get("data", null);            // last server state
let OUTBOX = LS.get("outbox", []);          // pending writes [{action, data}]
const UI = { trucks: LS.get("trucks", []), tab: LS.get("tab", "home"), here: LS.get("here", null), from: "", to: "", allFeed: false,
  report: null, maps: null, online: true, ownerData: null, gps: { status: "off", pos: null }, lastAuto: null, flushing: false };

// ---------- formatting ----------
const pad = n => String(n).padStart(2, "0");
const md = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
const hm = t => { const d = new Date(t); return pad(d.getHours()) + pad(d.getMinutes()); };
const amtTxt = a => (+a >= 1 ? "" : " " + String(+a).replace(/^0/, ""));
const amtWord = a => (+a >= 1 ? "full" : +a === 0.5 ? "half" : String(+a).replace(/^0/, ""));
const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmtWhen = t => new Date(t).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const localDate = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const nowIso = () => new Date().toISOString();

// ---------- properties / routes ----------
let ROUTES = [], PROPS = {};
function buildRoutes() {
  ROUTES = []; PROPS = {};
  const byRoute = {};
  ((DATA && DATA.properties) || []).forEach(p => {
    const m = p.label.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    const o = { id: p.id, label: p.label, addr: m ? m[1] : p.label, client: m ? m[2] : "", walks: !!p.walks,
      route: p.route_id, lat: p.lat, lng: p.lng };
    PROPS[o.id] = o;
    if (!byRoute[p.route_id]) { byRoute[p.route_id] = { id: p.route_id, name: p.route_name, props: [] }; ROUTES.push(byRoute[p.route_id]); }
    byRoute[p.route_id].props.push(o);
  });
}
const allProps = () => ROUTES.flatMap(r => r.props);
const saltOnly = p => /salt only/i.test(p.label || "");
const clearable = () => allProps().filter(p => !saltOnly(p));

// ---------- server ----------
async function rpc(action, data, fn) {
  if (!CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY) throw { code: "config" };
  let res;
  try {
    res = await fetch(CFG.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/rpc/" + (fn || "api"), {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: CFG.SUPABASE_ANON_KEY, Authorization: "Bearer " + CFG.SUPABASE_ANON_KEY },
      body: JSON.stringify({ p_name: AUTH && AUTH.name, p_pin: AUTH && AUTH.pin, p_action: action, p_data: data || {} })
    });
  } catch (e) { throw { code: "network" }; }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw { code: (body && body.message) || ("http_" + res.status), status: res.status };
  return body;
}

// Apply a write to local data right away (also re-applied after each refresh until it is sent).
function applyLocal(item) {
  if (!DATA) return;
  const d = item.data;
  switch (item.action) {
    case "start_run": DATA.run = { id: d.id, crew: AUTH.name, started: d.ts, ended: null }; DATA.entries = []; break;
    case "finish_run": if (DATA.run && DATA.run.id === d.id) { DATA.run = null; DATA.entries = []; } break;
    case "salt": if (!DATA.entries.some(e => e.id === d.id)) DATA.entries.push({ ...d, crew: AUTH.name }); break;
    case "salt_edit": DATA.entries.forEach(e => { if (e.id === d.id) Object.assign(e, d); }); break;
    case "salt_delete": DATA.entries = DATA.entries.filter(e => e.id !== d.id); break;
    case "fill": case "empty": if (!DATA.fills.some(f => f.id === d.id)) DATA.fills.push({ ...d, crew: AUTH.name }); break;
    case "fill_edit": DATA.fills.forEach(f => { if (f.id === d.id) { if (d.yard) f.yard = d.yard; if (d.bags != null) f.bags = d.bags; } }); break;
    case "fill_delete": DATA.fills = DATA.fills.filter(f => f.id !== d.id); break;
    case "clear":
      { const old = (DATA.clears || []).find(c => c.prop_id === d.prop_id && c.part === d.part);
      DATA.clears = (DATA.clears || []).filter(c => !(c.prop_id === d.prop_id && c.part === d.part));
      if (d.checked) { const x = { storm_id: d.storm_id, prop_id: d.prop_id, part: d.part, crew: AUTH.name, ts: d.ts, note: d.note || "", pass: !!d.pass };
        if (!x.note && !x.pass && old && (old.note || old.was_note)) { x.was_note = old.note || old.was_note; x.was_ts = old.note ? old.ts : old.was_ts; x.was_crew = old.note ? old.crew : old.was_crew; }
        DATA.clears.push(x); } }
      break;
    case "storm_end": DATA.storm = null; DATA.clears = []; break;
    case "run_pause": if (DATA.run && DATA.run.id === d.id && !DATA.run.paused_at) DATA.run.paused_at = d.ts; break;
    case "run_resume": if (DATA.run && DATA.run.id === d.id && DATA.run.paused_at) { DATA.run.paused_sec = (DATA.run.paused_sec || 0) + Math.max(0, Math.round((new Date(d.ts) - new Date(DATA.run.paused_at)) / 1000)); DATA.run.paused_at = null; } break;
    case "run_truck": if (DATA.run && DATA.run.id === d.id) DATA.run.truck = d.truck || null; break;
    case "truck_add": UI.trucks = (UI.trucks || []).filter(t => t.id !== d.id).concat([{ ...d, crew: d.crew || AUTH.name }]); LS.set("trucks", UI.trucks); break;
    case "truck_clear": UI.trucks = (UI.trucks || []).filter(t => t.id !== d.id); LS.set("trucks", UI.trucks); break;
  }
}
function send(action, data) {
  if (DATA && DATA.run && DATA.run.paused_at && ["salt", "fill", "clear", "empty"].includes(action)) resumeShift(true);
  const item = { action, data: { ...data } };
  OUTBOX.push(item); LS.set("outbox", OUTBOX);
  applyLocal(item); LS.set("data", DATA);
  // Every fill-up / empty in a shift is tagged with the shift's truck.
  if ((action === "fill" || action === "empty") && DATA && DATA.run && !noTruck(DATA.run) && data.id) {
    const f = (DATA.fills || []).find(x => x.id === data.id); if (f) f.truck = DATA.run.truck;
    OUTBOX.push({ action: "run_fill_truck", data: { id: data.id, truck: DATA.run.truck } }); LS.set("outbox", OUTBOX);
  }
  if (action === "run_truck" && data.truck && data.truck !== "none") (DATA.fills || []).filter(f => f.run_id === data.id && !f.truck).forEach(f => { f.truck = data.truck; OUTBOX.push({ action: "run_fill_truck", data: { id: f.id, truck: data.truck } }); LS.set("outbox", OUTBOX); });
  render(); flush();
}
async function flush() {
  if (UI.flushing) return; UI.flushing = true;
  try {
    while (OUTBOX.length) {
      const item = OUTBOX[0];
      try { await rpc(item.action, item.data, item.action === "empty" ? "log_empty" : (item.action.startsWith("truck_") || item.action.startsWith("run_")) ? "truck_flag" : item.action === "shift_note" ? "shift_note" : item.action === "fill_edit" ? "fill_edit" : undefined); setOnline(true); }
      catch (e) {
        if (e.code === "network" || e.code === "config" || (e.status && e.status >= 500)) { setOnline(false); break; }
        if (e.code === "bad_pin") { signOutLocal("Your PIN changed. Sign in again."); break; }
        toast(e.code === "no_storm" ? "That storm was ended, so the check wasn't saved." : "One change couldn't be saved (" + e.code + ").");
      }
      OUTBOX.shift(); LS.set("outbox", OUTBOX);
    }
  } finally { UI.flushing = false; }
  if (!OUTBOX.length) refresh();
}
function loadPropSalt(pid) {
  if (!pid || !AUTH) return;
  rpc("recent", { prop_id: pid }, "prop_salt").then(l => { if (UI.here !== pid) return; const k = JSON.stringify(l || []);
    if (k !== JSON.stringify(UI.propSalt || [])) { UI.propSalt = l || []; UI.propSaltFor = pid; render(); } }).catch(() => {});
}
function loadTruckFull() { rpc("truck_full", {}, "truck_flag").then(m => { m = m && !Array.isArray(m) ? m : {}; UI.fullReady = true; const k = JSON.stringify(m); if (k !== JSON.stringify(UI.truckFull || {})) { UI.truckFull = m; render(); } }).catch(() => {}); }
function loadTrucks() { loadTruckFull(); if (AUTH && AUTH.role === "owner") rpc("run_info", {}, "truck_flag").then(m => { m = m && !Array.isArray(m) ? m : {}; const k = JSON.stringify(m); if (k !== JSON.stringify(UI.runInfo || {})) { UI.runInfo = m; UI.runTrucks = Object.fromEntries(Object.entries(m).filter(([, v]) => v.truck).map(([k2, v]) => [k2, v.truck])); render(); } }).catch(() => {});
  loadTrucks2(); }
function loadTrucks2() { rpc("truck_list", {}, "truck_flag").then(l => { l = l || []; OUTBOX.filter(i => i.action.startsWith("truck_")).forEach(i => { if (i.action === "truck_add") { if (!l.some(t => t.id === i.data.id)) l.push({ ...i.data, crew: i.data.crew || AUTH.name }); } else l = l.filter(t => t.id !== i.data.id); });
  const k = JSON.stringify(l); if (k !== JSON.stringify(UI.trucks || [])) { UI.trucks = l; LS.set("trucks", l); render(); } }).catch(() => {}); }
function loadMaps() { rpc("list", {}, "site_map").then(l => { const k = JSON.stringify(l || []); if (k !== JSON.stringify(UI.maps || [])) { UI.maps = l || []; LS.set("maps", UI.maps); render(); } }).catch(() => {}); }
async function refresh() {
  if (!AUTH) return;
  try {
    const st = await rpc("state", { session: AUTH.session, here: UI.here || null });
    DATA = st; OUTBOX.forEach(applyLocal); LS.set("data", DATA); sendPos();
    loadMaps(); loadTrucks(); loadPropSalt(UI.here);
    if (AUTH.role !== st.role) { AUTH.role = st.role; LS.set("auth", AUTH); }
    setOnline(true);
    if (AUTH.role === "owner" && UI.tab === "logs") await loadOwnerData();
    if (AUTH.role === "owner" && UI.tab === "trucks") loadTruckPage();
    if (AUTH.role === "owner" && UI.tab === "crew") loadLastShifts();
  } catch (e) {
    if (e.code === "bad_pin") { signOutLocal("Your PIN changed. Sign in again."); return; }
    if (e.code === "signed_out_by_owner") { signOutLocal("You were clocked out and signed out by the owner."); return; }
    setOnline(false);
  }
  buildRoutes();
  if (!document.getElementById("modal").innerHTML && !isTyping()) render();
}
async function loadOwnerData() {
  try { const od = await rpc("owner_data", { from: UI.from || null, to: UI.to || null });
    try { od.notes = await rpc("list", { from: UI.from || null, to: UI.to || null }, "shift_note"); } catch (e) { od.notes = (UI.ownerData && UI.ownerData.notes) || []; }
    UI.ownerData = od; }
  catch (e) { if (!UI.ownerData) UI.ownerData = { entries: [], fills: [], clear_log: [], notes: [] }; }
}
const isTyping = () => { const a = document.activeElement; return a && (a.tagName === "INPUT" || a.tagName === "SELECT") && a.closest("#app"); };
function setOnline(on) {
  UI.online = on;
  const b = document.getElementById("banner");
  const pending = OUTBOX.length;
  if (!on || pending) {
    b.hidden = false;
    b.textContent = !on ? `No signal. ${pending ? pending + " tap" + (pending > 1 ? "s" : "") + " saved on this phone and will send automatically." : "Showing the last saved data."}` : `Sending ${pending} saved tap${pending > 1 ? "s" : ""}…`;
  } else b.hidden = true;
}
setInterval(() => { if (AUTH) { if (OUTBOX.length) flush(); else refresh(); } }, POLL_MS);
window.addEventListener("online", () => flush());
document.addEventListener("visibilitychange", () => { if (!document.hidden && AUTH) flush(); });

// ---------- excel log (same layout as the hand log) ----------
function cellText(list) {
  const s = [...list].sort((a, b) => a.ts.localeCompare(b.ts)); let prev = "";
  return s.map(e => { const day = md(e.ts); const t = (day === prev ? "" : day + " ") + hm(e.ts) + amtTxt(e.amt) + (e.note ? " " + e.note : ""); prev = day; return t; }).join(", ");
}
function sheetRows(entries) {
  const rows = []; const cut = new Date(Date.now() - 15 * 60000).toISOString();
  ROUTES.forEach(r => {
    rows.push({ heading: r.name });
    r.props.forEach(p => {
      const mine = entries.filter(a => a.prop_id === p.id);
      const fr = area => mine.some(a => a.area === area && a.ts >= cut);
      rows.push({ prop: p.label, drives: cellText(mine.filter(a => a.area === "drives")), walks: cellText(mine.filter(a => a.area === "walks")),
        fd: fr("drives"), fw: fr("walks"), nowalk: !p.walks, ids: mine.map(a => "e:" + a.id) });
    });
  });
  return rows;
}
function tableHTML(entries) {
  return `<div class="tbl-wrap"><table class="log"><thead><tr><th>Property</th><th>Salt Parking Lot(s)</th><th>Salt Walks</th></tr></thead><tbody>${
    sheetRows(entries).map(r => r.heading ? `<tr class="rh"><td colspan="3">${esc(r.heading)}</td></tr>` :
      `<tr data-ed="${(r.ids || []).join(",")}"><td>${esc(r.prop)}</td><td class="t${r.fd ? " fresh" : ""}">${esc(r.drives)}</td>${r.nowalk ? `<td class="nowalk" title="No walkway salting"></td>` : `<td class="t${r.fw ? " fresh" : ""}">${esc(r.walks)}</td>`}</tr>`).join("")}</tbody></table></div>`;
}
function logDataTable(rows) {
  return `<div class="tbl-wrap"><table class="log" style="min-width:600px"><thead><tr><th>When</th><th>Driver</th><th>Type</th><th>Property</th><th>Area</th><th>Detail</th></tr></thead><tbody>${
      rows.map(r => `<tr data-ed="${r.ref || ""}"><td class="t">${md(r.ts)} ${hm(r.ts)}</td><td><b>${esc(r.crew)}</b></td><td>${r.type}</td><td>${esc(propName(r.prop))}</td><td>${areaWord(r)}</td><td class="t">${esc(r.detail)}</td></tr>`).join("")}</tbody></table></div>`;
}
// Full-screen sheet preview: whole sheet fits the screen (pinch to zoom), tap a row to mark your place.
function openSheetView(which) {
  const od = UI.ownerData; if (!od) return;
  const title = { main: "Salt log", fills: "Salt Fill-Up / Empty", notes: "Shift notes", data: "Log data" }[which];
  const empty = `<p class="muted" style="margin:8px">Nothing here yet.</p>`;
  const html = which === "main" ? tableHTML(od.entries)
    : which === "fills" ? (od.fills.length ? `${saltTotalsHTML(od.fills)}<div class="tbl-wrap"><table class="log" style="min-width:560px"><thead><tr><th>Date</th><th>Driver</th><th>Truck</th><th>Fill</th><th>Empty</th><th>Left on truck</th></tr></thead><tbody>${fillDays(od.fills).reverse().map(g => `<tr data-ed="${g.ids.join(",")}"><td class="t">${g.date}</td><td><b>${esc(g.crew)}</b></td><td>${esc(g.trucks.join(", "))}</td>${g.cols.map(c => `<td>${c.map(esc).join("<br>")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : empty)
    : which === "notes" ? ((od.notes || []).length ? `<div class="tbl-wrap"><table class="log" style="min-width:360px"><thead><tr><th>When</th><th>Driver</th><th>Note</th></tr></thead><tbody>${[...od.notes].reverse().map(n => `<tr data-ed="n:${n.id}"><td class="t">${md(n.ts)} ${hm(n.ts)}</td><td><b>${esc(n.crew)}</b></td><td style="white-space:pre-wrap">${esc(n.note)}</td></tr>`).join("")}</tbody></table></div>` : empty)
    : (dataRows(od).length ? logDataTable(dataRows(od).reverse()) : empty);
  const v = document.createElement("div"); v.className = "mapview sheetview fit";
  v.innerHTML = `<div class="mapbar"><div><b>${title}</b><div class="small">Tap a row to mark your place${AUTH && AUTH.role === "owner" ? " · double tap to edit" : ""}</div></div><div style="display:flex;gap:8px"><button class="btn ghost sm" id="sv-size">Actual size</button><button class="btn ghost sm" id="sv-close">Close</button></div></div><div class="mapscroll sv-scroll">${html}</div>`;
  document.body.appendChild(v);
  const sc = v.querySelector(".sv-scroll"), tbl = v.querySelector("table") || v.querySelector("p");
  const fit = () => { tbl.style.zoom = ""; if (!v.classList.contains("fit")) return; const w = tbl.scrollWidth + 2, avail = sc.clientWidth - 18; tbl.style.zoom = w > avail ? String(avail / w) : ""; };
  fit(); window.addEventListener("resize", fit);
  v.querySelector("#sv-close").onclick = () => { window.removeEventListener("resize", fit); v.remove(); };
  v.querySelector("#sv-size").onclick = ev => { v.classList.toggle("fit"); ev.target.textContent = v.classList.contains("fit") ? "Actual size" : "Fit to screen"; fit(); };
  let lastTap = { tr: null, t: 0 };
  const reopen = () => { const keep = sc.scrollTop, fitOn = v.classList.contains("fit"); window.removeEventListener("resize", fit); v.remove(); openSheetView(which);
    const nv = document.querySelector(".sheetview"); if (nv) { if (!fitOn) nv.querySelector("#sv-size").click(); nv.querySelector(".sv-scroll").scrollTop = keep; } };
  tbl.addEventListener("click", ev => { const tr = ev.target.closest("tbody tr"); if (!tr || tr.classList.contains("rh")) return;
    const now = Date.now(), dbl = lastTap.tr === tr && now - lastTap.t < 400; lastTap = { tr, t: dbl ? 0 : now };
    if (dbl && AUTH && AUTH.role === "owner") { tr.classList.add("marked"); openRowEdit(od, (tr.dataset.ed || "").split(",").filter(Boolean), reopen); return; }
    const on = !tr.classList.contains("marked"); tbl.querySelectorAll("tr.marked").forEach(x => x.classList.remove("marked")); if (on) tr.classList.add("marked"); });
}
// Owner: edit what's in a log row. One item opens straight away; a row with several lets Tyler pick one.
function openRowEdit(od, refs, reopen) {
  const items = refs.map(r => { const [k, id] = [r.slice(0, 1), r.slice(2)];
    if (k === "e") { const e = od.entries.find(x => x.id === id); return e && { k, x: e, label: `${propName(e.prop_id)} · ${e.area === "drives" ? "Parking Lot(s)" : "Walks"} · ${md(e.ts)} ${hm(e.ts)} · ${amtWord(e.amt)}${e.note ? " · " + e.note : ""}`, who: e.crew }; }
    if (k === "f") { const f = od.fills.find(x => x.id === id); return f && { k, x: f, label: `${fillWord(f)} · ${hm(f.ts)}`, who: f.crew }; }
    if (k === "n") { const n = (od.notes || []).find(x => x.id === id); return n && { k, x: n, label: `Shift note · ${md(n.ts)}`, who: n.crew }; } }).filter(Boolean);
  if (!items.length) { toast("Nothing to edit in this row"); return; }
  const done = k => (act, d) => {
    const list = k === "e" ? od.entries : od.fills;
    return (it) => { if (act === "delete") list.splice(list.indexOf(it), 1); else if (d) Object.assign(it, d); reopen(); }; };
  const go = it => {
    const close = () => { document.getElementById("modal").innerHTML = ""; };
    if (it.k === "e") openEdit(it.x, (act, d) => done("e")(act, d)(it.x), close);
    else if (it.k === "f") openFillEdit(it.x, (act, d) => done("f")(act, d)(it.x), close);
    else { const n = it.x, run = { id: n.id, crew: n.crew, started: n.started, ended: n.ended, note: n.note }; openShiftTimes({ run }, () => { Object.assign(n, { note: run.note, started: run.started, ended: run.ended }); close(); reopen(); }); } };
  if (items.length === 1) { go(items[0]); return; }
  modal(`<h2>What do you want to edit?</h2><div class="muted small" style="margin-top:-8px">${esc(items[0].who || "")}</div>
    <div class="pickedit">${items.map((it, i) => `<button class="btn ghost block" data-pick-ed="${i}">${esc(it.label)}</button>`).join("")}</div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, t => { const b = t.closest("[data-pick-ed]"); if (b) go(items[+b.dataset.pickEd]); });
}
function dataRows(od) {
  const salt = od.entries.map(a => ({ ref: "e:" + a.id, ts: a.ts, crew: a.crew, type: "Salt", prop: a.prop_id, area: a.area, detail: amtWord(a.amt) + (a.note ? " · " + a.note : "") }));
  const clr = od.clear_log.map(c => ({ ts: c.ts, crew: c.crew, type: "Clearing", prop: c.prop_id, area: c.part, detail: (c.checked ? (c.pass ? "Pass made (not fully cleared yet)" : c.note ? "Checked, not fully cleared: " + c.note : c.was_note ? `RETURN TRIP: fully cleared (not fully cleared at ${hm(c.was_ts)}${c.was_crew ? " by " + c.was_crew : ""}: ${c.was_note})` : "Checked cleared") : "Unchecked") + (c.storm_name ? " · " + c.storm_name : "") }));
  const nt = (od.notes || []).map(n => ({ ref: "n:" + n.id, ts: n.ts, crew: n.crew, type: "Shift note", prop: "", area: "", detail: n.note }));
  return [...salt, ...clr, ...nt].sort((a, b) => a.ts.localeCompare(b.ts));
}
const emptyCls = x => x.kind && /^(empty|left)/.test(x.kind) ? " emptychip" : " fillchip";
const fillLabel = w => w.replace(/^Sander/, "Fill sander").replace(/^Bags/, "Fill bags");
const fillWord = x => x.kind && x.kind.startsWith("left") ? `Left on truck · ${x.kind === "left_bulk" ? "sander" : "bags"}${x.note ? " · " + x.note : ""}` : x.kind && x.kind.startsWith("empty") ? `Emptied ${x.kind === "empty_bulk" ? "sander" : "bags"}${x.yard ? " · " + x.yard : ""}${x.note ? " · " + x.note : ""}` : x.kind === "bulk" ? `Sander${x.yard ? " · " + x.yard : ""}` : `Bags · ${x.bags || "?"}${x.yard ? " · " + x.yard : ""}`;
const areaWord = r => r.area === "walks" ? "Walkways" : r.area === "" ? "" : "Parking Lot(s)";
const clearWord = a => a === "drives" ? "Parking Lot(s)" : "Walkways";
const propName = id => (PROPS[id] ? PROPS[id].addr : id);
function rangeName(od) {
  const ts = [...od.entries, ...od.fills, ...od.clear_log].map(a => a.ts).sort();
  if (!ts.length) return "Salt log";
  const f = t => { const d = new Date(t); return `${d.getMonth() + 1}-${d.getDate()}-${String(d.getFullYear()).slice(2)}`; };
  const a = f(ts[0]), b = f(ts[ts.length - 1]); return a === b ? a : `${a} - ${b}`;
}
// Cubic-yard choices for sander fill-ups and empties.
const YD_OPTS = Array.from({ length: 16 }, (_, i) => (i + 1) / 4);
const ydWord = v => `${+v % 1 ? (+v).toString().replace(/^0/, "") : +v} yd`;
const ydSelect = (id, cur) => `<select id="${id}"><option value="">Select…</option>${YD_OPTS.map(v => `<option value="${v}" ${+cur === v ? "selected" : ""}>${ydWord(v)}</option>`).join("")}</select>`;
// 0 = fill-up, 1 = emptied, 2 = left on the truck
const fillCols = k => /^empty_/.test(k) ? 1 : /^left_/.test(k) ? 2 : 0;
// One row per driver per day; each column lists that day's fills / empties / salt left on the truck.
function fillDays(fills) {
  const rows = [], byKey = {};
  [...fills].sort((a, b) => a.ts.localeCompare(b.ts)).forEach(x => {
    const date = md(x.ts), key = date + "|" + x.crew.trim().toLowerCase();
    let g = byKey[key]; if (!g) { g = byKey[key] = { date, ts: x.ts, crew: x.crew, cols: [[], [], []], notes: [], trucks: [], ids: [] }; rows.push(g); }
    g.ids.push("f:" + x.id);
    if (x.truck && !g.trucks.includes(x.truck)) g.trucks.push(x.truck);
    const nb = x.bags || (/^(\d+) bags?$/.exec(x.note || "") || [])[1];
    const c = fillCols(x.kind), what = /bulk/.test(x.kind) ? "Sander" : `${nb ? nb + " bags" : "Bags"}`;
    const note = (x.note || "").replace(/^\d+ bags?$/, "");
    g.cols[c].push([what + (note ? ` ${note.toLowerCase()}` : ""), x.yard, hm(x.ts)].filter(Boolean).join(" · "));
  });
  return rows;
}
// Salt used = loaded - emptied at a yard - still on the truck (only the latest "left" per truck, since earlier leftovers were used on a later shift).
const truckYd = t => { const d = (SALT_TRUCKS.find(x => x[0] === t) || [])[1]; const m = /([\d.]+)\s*yd/.exec(d || ""); return m ? +m[1] : null; };
function saltTotals(fills) {
  let yd = 0, bags = 0, unknown = 0; const lastLeft = {};
  const ydOf = (f, fullOk) => { const n = f.note || "", m = /([\d.]+)\s*yd/i.exec(n), pc = /(\d+)\s*%/.exec(n), cap = truckYd(f.truck);
    if (m) return +m[1]; if (pc && cap) return cap * pc[1] / 100; if (fullOk && (!n || /^full$/i.test(n)) && cap) return cap; return null; };
  const bagsOf = f => +(f.bags || (/(\d+)\s*bags?/i.exec(f.note || "") || [])[1] || 0);
  [...fills].sort((a, b) => a.ts.localeCompare(b.ts)).forEach(f => {
    if (/^left_/.test(f.kind)) { lastLeft[(f.truck || f.crew) + "|" + f.kind] = f; return; }
    // Salt that was "left on the truck" and later emptied at a yard is only taken off once.
    if (/^empty_/.test(f.kind)) delete lastLeft[(f.truck || f.crew) + "|" + f.kind.replace("empty_", "left_")];
    if (f.kind === "bags") bags += bagsOf(f);
    else if (f.kind === "empty_bags") bags -= bagsOf(f);
    else { const v = ydOf(f, f.kind === "bulk"); if (v == null) unknown++; else yd += f.kind === "bulk" ? v : -v; } });
  Object.values(lastLeft).forEach(f => { if (f.kind === "left_bags") bags -= bagsOf(f); else { const v = ydOf(f, false); if (v == null) unknown++; else yd -= v; } });
  return { yd: Math.max(0, Math.round(yd * 100) / 100), bags: Math.max(0, bags), unknown };
}
const saltTotalsHTML = fills => { const t = saltTotals(fills);
  return `<div class="salt-total"><div><span class="lbl">Sander salt used</span><b>${ydWord(t.yd)}</b></div><div><span class="lbl">Bags used</span><b>${t.bags} bags</b></div></div>
  <div class="salt-total-note">Loaded minus emptied at a yard minus still on the truck. A "Full" fill counts as that truck's salter size.${t.unknown ? ` ${t.unknown} older entr${t.unknown === 1 ? "y has" : "ies have"} no amount and ${t.unknown === 1 ? "isn't" : "aren't"} counted.` : ""}</div>`; };
function exportXlsx(od) {
  if (typeof XLSX === "undefined") { toast("Excel export didn't load. Check your connection and try again."); return; }
  const aoa = [["Property", "", "Salt Parking Lot(s)", "Salt Walks"], []];
  sheetRows(od.entries).forEach(r => { if (r.heading) { if (aoa.length > 2) aoa.push([]); aoa.push([r.heading]); aoa.push([]); } else aoa.push([r.prop, "", r.drives, r.nowalk ? "" : r.walks]); });
  const ws = XLSX.utils.aoa_to_sheet(aoa); ws["!cols"] = [{ wch: 60 }, { wch: 2 }, { wch: 70 }, { wch: 55 }];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Main log");
  const fl = [["Date", "Driver", "Truck", "Fill", "Empty", "Left on truck"], ...fillDays(od.fills).map(g => [g.date, g.crew, g.trucks.join(", "), g.cols[0].join("; "), g.cols[1].join("; "), g.cols[2].join("; ")])];
  { const t = saltTotals(od.fills); fl.push([], ["Total used", "", "", `Sander ${ydWord(t.yd)}`, `${t.bags} bags`]); }
  const ws3 = XLSX.utils.aoa_to_sheet(fl); ws3["!cols"] = [{ wch: 7 }, { wch: 14 }, { wch: 8 }, { wch: 34 }, { wch: 34 }, { wch: 24 }, { wch: 30 }]; XLSX.utils.book_append_sheet(wb, ws3, "Salt Fill-Up - Empty");
  const det = [["Date", "Time", "Driver", "Type", "Property", "Area", "Detail"], ...dataRows(od).map(r => [md(r.ts), hm(r.ts), r.crew, r.type, PROPS[r.prop] ? PROPS[r.prop].label : r.prop, areaWord(r), r.detail])];
  const ws2 = XLSX.utils.aoa_to_sheet(det); ws2["!cols"] = [{ wch: 7 }, { wch: 6 }, { wch: 14 }, { wch: 10 }, { wch: 60 }, { wch: 12 }, { wch: 30 }]; XLSX.utils.book_append_sheet(wb, ws2, "Log data");
  XLSX.writeFile(wb, rangeName(od) + ".xlsx");
}

// ---------- GPS ----------
let gpsWatch = null;
function distM(a, b, c, d) { const R = 6371000, t = x => x * Math.PI / 180; const dl = t(c - a), dn = t(d - b);
  const h = Math.sin(dl / 2) ** 2 + Math.cos(t(a)) * Math.cos(t(c)) * Math.sin(dn / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); }
function startGps() {
  if (gpsWatch != null || !navigator.geolocation) { if (!navigator.geolocation) UI.gps.status = "none"; return; }
  UI.gps.status = "waiting";
  gpsWatch = navigator.geolocation.watchPosition(pos => {
    UI.gps.status = "on"; UI.gps.pos = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
    sendPos();
    let best = null, bd = Infinity;
    allProps().forEach(p => { if (p.lat == null) return; const dd = distM(pos.coords.latitude, pos.coords.longitude, p.lat, p.lng); if (dd < bd) { bd = dd; best = p; } });
    if (best && bd <= GPS_RADIUS_M) {
      if (best.id !== UI.here && best.id !== UI.lastAuto && AUTH && UI.tab === "run") { UI.lastAuto = best.id; arriveAt(best.id, true); }
    } else if (UI.lastAuto && bd > GPS_RADIUS_M * 2) UI.lastAuto = null;
  }, err => { UI.gps.status = err.code === 1 ? "denied" : "error"; if (UI.tab === "run") render(); },
  { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
}
function gpsIcon(state) {
  const arrow = '<path d="M21 3 3 10.5l7.5 2.9L13.4 21z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>';
  const x = state === "off" ? '<path d="M2 2 22 22M22 2 2 22" stroke="var(--surface)" stroke-width="3.4" stroke-linecap="round"/><path d="M2 2 22 22M22 2 2 22" stroke="#c62828" stroke-width="2" stroke-linecap="round"/>' : "";
  return `<svg class="gpsico ${state}" viewBox="0 0 24 24" aria-hidden="true">${arrow}${x}</svg>`;
}
function gpsLine(onSite) {
  const n = allProps().filter(p => p.lat != null).length;
  const viaGps = UI.gps.status === "on" && (UI.hereAuto ?? LS.get("hereAuto"));
  if (onSite) return `<div class="gps">${gpsIcon(viaGps ? "on" : "off")}${viaGps ? "You're on site" : "Site manually chosen · GPS override"}</div>`;
  const msg = UI.gps.status === "denied" ? "GPS is blocked. Allow location for this app in your phone settings, or pick a property below."
    : UI.gps.status === "none" ? "This phone has no GPS. Pick a property below."
    : !n ? "Property locations aren't set up yet. Pick a property below."
    : "The next stop opens by itself when the truck pulls onto a property.";
  return `<div class="gps">${gpsIcon(UI.gps.status === "on" ? "on" : UI.gps.status === "waiting" ? "wait" : "off")}GPS ${UI.gps.status === "on" ? "on · driving" : UI.gps.status === "waiting" ? "· finding you…" : "off"}</div><div class="muted">${msg}</div>`;
}

// ---------- views ----------
function propSelect() {
  return `<label class="f bigpick" for="pick-prop">Or choose a property<select id="pick-prop"><option value="">Select a property…</option>${ROUTES.map(r => `<optgroup label="${esc(r.name)}">${r.props.map(p => `<option value="${p.id}" ${p.id === UI.here ? "selected" : ""}>${esc(p.addr)}</option>`).join("")}</optgroup>`).join("")}</select></label>`;
}
// Logged chips in two columns lined up under the two buttons (left / right).
function twoCol(left, right, single) {
  if (single) return `<div class="logcols one"><div>${left.concat(right).join("")}</div></div>`;
  return `<div class="logcols"><div>${left.join("")}</div><div>${right.join("")}</div></div>`;
}
function fillCard() {
  const mine = DATA.run ? (DATA.fills || []).filter(x => new Date(x.ts) >= new Date(DATA.run.started) - 1000).sort((a, b) => a.ts.localeCompare(b.ts)) : [];
  return `<section class="arrive fillcard"><div class="gps fillhead">Salt fill-up</div>
    <div class="muted small" style="font-weight:600">Tap when you load the truck.</div>
    <div class="acts"><button class="btn salt huge" data-fill="bulk">Sander</button><button class="btn walk huge" data-fill="bags">Bags</button></div>
    ${mine.length ? `<div class="muted small" style="font-weight:600">Fill-ups / empties this shift (tap to fix)</div>${twoCol(...[x => /bulk/.test(x.kind), x => !/bulk/.test(x.kind)].map(f => mine.filter(f).map(x => `<button class="entry${emptyCls(x)}" data-fillfix="${x.id}">${esc(fillLabel(fillWord(x).replace(/^(Sander|Bags)/, m => m + " · " + hm(x.ts))))}</button>`)))}` : ""}
  </section>`;
}
// Directions always use the typed street address (never the saved GPS pin), per Tyler 12-26.
const mapsQ = p => p.addr.replace(/Smtihfield/i, "Smithfield").replace(/\bGW\b/, "George Washington Hwy");
const mapsBtns = p => { const q = encodeURIComponent(mapsQ(p)), a = encodeURIComponent(p.addr.replace(/Smtihfield/i, "Smithfield"));
  const ua = navigator.userAgent, ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1), android = /Android/.test(ua);
  const href = ios ? `https://maps.apple.com/?daddr=${q}&q=${a}` : android ? `geo:0,0?q=${q}` : `https://www.google.com/maps/dir/?api=1&destination=${q}`;
  return `<a class="btn yes huge"${android ? "" : ' target="_blank" rel="noopener"'} href="${href}">Go</a>`; };
const hasMap = id => (UI.maps || LS.get("maps") || []).includes(id);
const siteBtns = p => `<div class="sitebtns"><button class="btn yes sm" data-maps="${p.id}">Directions</button>${hasMap(p.id) ? `<button class="btn walk sm" data-sitemap="${p.id}">Site Map</button>` : ""}</div>`;
async function openSiteMap(pid) {
  const p = PROPS[pid]; if (!p) return;
  modal(`<h2>Site Map</h2><div style="font-weight:600;margin-top:-8px">${esc(p.addr)}</div><p class="muted" style="margin:0">Loading…</p><button class="btn ghost block" id="cancel">Close</button>`, () => {});
  let r; try { r = await rpc("get", { prop_id: pid }, "site_map"); } catch (e) { r = null; }
  if (!r || !r.img) { modal(`<h2>Site Map</h2><p class="err">Couldn't load the site map. Check your signal.</p><button class="btn ghost block" id="cancel">Close</button>`, () => {}); return; }
  const v = document.createElement("div"); v.className = "mapview";
  v.innerHTML = `<div class="mapbar"><div><b>${esc(p.addr)}</b><div class="small">Pinch to zoom</div></div><button class="btn ghost sm" id="mapclose">Close</button></div><div class="mapscroll"><img alt="Site map for ${esc(p.addr)}" src="${r.img}"></div>`;
  document.getElementById("modal").innerHTML = ""; document.body.appendChild(v);
  v.querySelector("#mapclose").onclick = () => v.remove();
}
function pickSiteMap(pid) {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*";
  inp.onchange = () => { const f = inp.files[0]; if (!f) return; const img = new Image(); const url = URL.createObjectURL(f);
    img.onload = async () => { const max = 2200, k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas"); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      const data = c.toDataURL("image/jpeg", 0.82); toast("Uploading site map…");
      try { await rpc("save", { prop_id: pid, img: data }, "site_map"); UI.maps = [...new Set([...(UI.maps || []), pid])]; LS.set("maps", UI.maps); toast("Site map saved"); render(); }
      catch (e) { toast("Couldn't upload. Check your signal and try again."); } };
    img.onerror = () => toast("That file isn't a picture. Send a photo or screenshot of the site map.");
    img.src = url; };
  inp.click();
}
function openMaps(pid) {
  const p = PROPS[pid]; if (!p) return;
  modal(`<h2>Directions</h2><div style="font-weight:600;margin-top:-8px">${esc(p.addr)}</div><div class="gogrid">${mapsBtns(p)}</div><button class="btn ghost block" id="cancel">Cancel</button>`, (t, close) => { if (t.closest("a")) setTimeout(close, 300); });
}
// Time actually worked on a shift: paused time is left out.
function pausedSec(r) { return r ? (r.paused_sec != null ? r.paused_sec : (UI.pausedSecs || {})[r.id] || 0) : 0; }
function workMs(r) { const end = r.ended ? new Date(r.ended) : r.paused_at ? new Date(r.paused_at) : Date.now(); return Math.max(0, end - new Date(r.started) - pausedSec(r) * 1000); }
function workSince(r) { return new Date(new Date(r.started).getTime() + pausedSec(r) * 1000).toISOString(); }
function loadPausedSecs(ids) { ids = (ids || []).filter(Boolean); if (!ids.length) return; rpc("paused_secs", { ids }, "truck_flag").then(m => { m = m && !Array.isArray(m) ? m : {}; const k = JSON.stringify(m); UI.pausedSecs = { ...(UI.pausedSecs || {}), ...m }; if (Object.keys(m).length) render(); }).catch(() => {}); }
function clockBar() {
  const run = DATA && DATA.run; if (!run) return "";
  return `<section class="panel clockbar"><div><h2 style="margin:0">${esc(run.crew)}</h2><div class="muted small">Clocked in ${fmtWhen(run.started)}</div></div><div class="clock-sm ${run.paused_at ? "" : "elapsed"}" data-since="${esc(workSince(run))}">${run.paused_at ? "Paused" : dur(workMs(run))}</div></section>`;
}
function myLogCard() {
  const mine = (DATA.run && DATA.entries) || []; if (!mine.length) return "";
  const g = []; mine.slice().sort((a, b) => a.ts.localeCompare(b.ts)).forEach(e => { let x = g.find(y => y.id === e.prop_id); if (!x) g.push(x = { id: e.prop_id, items: [] }); x.items.push(e); });
  return `<section class="panel"><h2>Shift Log</h2><div class="muted small">${g.length} propert${g.length === 1 ? "y" : "ies"} salted · tap a property to see its log, then tap an entry to fix it</div>
    <div class="proplist">${g.map(x => `<details class="propitem"${UI.openLog === x.id ? " open" : ""} data-log="${x.id}"><summary><span>${esc(propName(x.id))}</span><span class="muted small">${x.items.length} entr${x.items.length === 1 ? "y" : "ies"}</span></summary>
      <div class="logpad">${twoCol(...["drives", "walks"].map(a => x.items.filter(e => (e.area === "drives") === (a === "drives")).map(e => `<button class="entry" data-entry="${e.id}">${e.area === "drives" ? "Parking Lot(s)" : "Walks"} · ${hm(e.ts)} · ${amtWord(e.amt)}${e.note ? " · " + esc(e.note) : ""}</button>`)), PROPS[x.id] && !PROPS[x.id].walks)}</div>
      <button class="btn ghost block" data-lognote="${x.id}" style="margin-top:8px">${x.items.some(e => e.note) ? "Edit note" : "Add note"}</button></details>`).join("")}</div></section>`;
}
function viewRun() {
  const run = DATA.run;
  const here = UI.here ? PROPS[UI.here] : null;
  if (!run && !here) {
    return `<section class="arrive waiting saltcard"><div class="apphead">Salt Applications</div>${gpsLine(false)}<div class="pickdiv">${propSelect()}</div></section>${fillCard()}`;
  }
  const mine = DATA.entries || [];
  const stops = new Set(mine.map(a => a.prop_id)).size, total = allProps().length;
  const hereLogged = here ? mine.filter(a => a.prop_id === here.id).sort((a, b) => a.ts.localeCompare(b.ts)) : [];
  const owner = AUTH.role === "owner";
  const arrival = here ? `<section class="arrive saltcard"><div class="apphead">Salt Applications</div>
      ${gpsLine(true)}
      <div><div class="addr-big">${esc(here.addr)}</div>${here.client ? `<div class="client">${esc(here.client)}</div>` : ""}</div>
      ${(() => { const ownIds = new Set(hereLogged.map(e => e.id)), me = AUTH.name.trim().toLowerCase();
        const others = (UI.propSaltFor === here.id ? UI.propSalt || [] : []).filter(e => !ownIds.has(e.id));
        const all = hereLogged.map(e => ({ ...e, own: true })).concat(others.map(e => ({ ...e, own: (e.crew || "").trim().toLowerCase() === me }))).sort((a, b) => a.ts.localeCompare(b.ts));
        if (!all.length) return "";
        const chip = e => { const txt = `${e.area === "drives" ? "Parking Lot(s)" : "Walks"} · ${hm(e.ts)} · ${amtWord(e.amt)} · ${esc(e.own ? AUTH.name : e.crew)}`;
          return e.own ? `<button class="entry" data-entry="${e.id}">${txt}</button>` : `<span class="entry other" title="Logged by ${esc(e.crew)}">${txt}</span>`; };
        return `${others.length ? `<div class="muted small" style="font-weight:600">Salted in Last 24 Hours</div>` : ""}${twoCol(...["drives", "walks"].map(a => all.filter(e => (e.area === "drives") === (a === "drives")).map(chip)), !here.walks)}`; })()}
      <div class="acts" style="${here.walks ? "" : "grid-template-columns:1fr"}">
        <button class="btn salt huge" data-salted="drives">Salted Parking Lot(s)</button>
        ${here.walks ? `<button class="btn walk huge" data-salted="walks">Salted Walkways</button>` : ""}
      </div>
      <div class="pickdiv">${propSelect()}</div>
      ${owner ? `<button class="linkbtn" id="save-spot" style="align-self:flex-start">${here.lat != null ? "Update" : "Save"} GPS location for this property (stand on the lot)</button>` : ""}
    </section>` : `<section class="arrive waiting saltcard"><div class="apphead">Salt Applications</div>${gpsLine(false)}<div class="pickdiv">${propSelect()}</div></section>`;
  return `${clockBar()}
    ${arrival}
    ${fillCard()}${myLogCard()}`;
}
const dur = ms => { const m = Math.max(0, Math.floor(ms / 60000)), h = Math.floor(m / 60); return h ? `${h}h ${m % 60}m` : `${m}m`; };
// While on the clock, share an approximate GPS fix with the owner about once a minute.
function sendPos() {
  const g = UI.gps.pos; if (!g || !AUTH || !DATA || !DATA.run || DATA.run.paused_at || !UI.online) return;
  const last = UI.posSent, now = Date.now();
  if (last && now - last.t < 60e3 && distM(last.lat, last.lng, g.lat, g.lng) < 300) return;
  if (last && now - last.t < 15e3) return;
  UI.posSent = { t: now, lat: g.lat, lng: g.lng };
  rpc("set", { session: AUTH.session, lat: +g.lat.toFixed(5), lng: +g.lng.toFixed(5), acc: Math.round(g.acc || 0) }, "crew_pos").catch(() => { UI.posSent = null; });
}
// Owner: street + town for a GPS fix, looked up on the owner's phone and cached.
const GEO = {};
function placeName(lat, lng) {
  const k = lat.toFixed(3) + "," + lng.toFixed(3);
  if (GEO[k] !== undefined) return GEO[k];
  GEO[k] = null;
  fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=17&lat=${lat}&lon=${lng}`).then(r => r.json()).then(j => {
    const a = (j && j.address) || {}; const road = a.road || a.pedestrian || ""; const town = a.city || a.town || a.village || a.hamlet || a.suburb || "";
    GEO[k] = [road, town].filter(Boolean).join(", ") || ""; if (UI.tab === "home") render();
  }).catch(() => { GEO[k] = ""; });
  return null;
}
function nearestProp(lat, lng) { let best = null, bd = Infinity; allProps().forEach(p => { if (p.lat == null) return; const d = distM(lat, lng, p.lat, p.lng); if (d < bd) { bd = d; best = p; } }); return best ? { p: best, d: bd } : null; }
// Home base shop: shown as "Shop" when a driver is there. Geocoded once on the owner's phone and cached.
const SHOP_ADDR = "4 Murad St, Cranston, RI";
function shopPos() {
  const c = LS.get("shopPos", null); if (c) return c;
  if (!UI.shopLook) { UI.shopLook = 1; fetch("https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=" + encodeURIComponent(SHOP_ADDR))
    .then(r => r.json()).then(j => { if (j && j[0]) { LS.set("shopPos", { lat: +j[0].lat, lng: +j[0].lon }); if (UI.tab === "home") render(); } }).catch(() => {}); }
  return null;
}
// Where a driver actually is, from their phone's GPS only (never the property they picked or logged).
function gpsWhere(x) {
  if (!x || x.lat == null || !x.pos_at) return null;
  const pAgo = Date.now() - new Date(x.pos_at), shop = shopPos(), np = nearestProp(x.lat, x.lng);
  let at;
  if (shop && distM(x.lat, x.lng, shop.lat, shop.lng) < 150) at = "At the <b>Shop</b>";
  else if (np && np.d <= GPS_RADIUS_M * 1.5) at = `At <b>${esc(np.p.addr)}</b>`;
  else { const place = placeName(x.lat, x.lng); at = place ? `Near <b>${esc(place)}</b>` : np ? `${(np.d / 1609).toFixed(1)} mi from <b>${esc(np.p.addr)}</b>` : "Location shared"; }
  const fix = pAgo < 90e3 ? "just now" : pAgo < 3600e3 ? `${Math.round(pAgo / 60e3)} min ago` : `at ${hm(x.pos_at)}`;
  return { text: at, fix, map: `https://maps.apple.com/?ll=${x.lat},${x.lng}&q=${encodeURIComponent(x.name)}` };
}
function crewSession(crew) { return (DATA.sessions || []).filter(z => z.name && z.name.trim().toLowerCase() === crew.trim().toLowerCase() && !z.signed_out).sort((a, b) => (b.last_seen || "").localeCompare(a.last_seen || ""))[0]; }
// Owner: where an on-the-clock driver is now.
function whereNow(crew) {
  const x = crewSession(crew);
  if (!x) return `<div class="small muted">📍 App not open</div>`;
  const g = gpsWhere(x);
  if (!g) return `<div class="small muted">📍 No GPS from their phone yet${Date.now() - new Date(x.last_seen) > 10 * 60e3 ? ` · last seen ${hm(x.last_seen)}` : ""}</div>`;
  return `<div class="small">📍 ${g.text} <span class="muted">· ${g.fix}</span> · <span class="maplink" role="link" data-maplink="${g.map}">Map ›</span></div>`;
}
function viewStart() {
  if (UI.report) return viewReport(UI.report);
  const run = DATA.run, owner = AUTH.role === "owner";
  const mine = DATA.entries || [], stops = new Set(mine.map(a => a.prop_id)).size, paused = run && run.paused_at ? run : null;
  const pzFlag = paused && (UI.trucks || []).find(f => f.run_id === run.id);
  const shift = paused ? `<section class="arrive waiting shift compact paused"><div class="cc-text"><div class="hi">Hi, ${esc(AUTH.name)}</div><div class="gps"><span class="dot off"></span>Shift paused</div>
        <div class="clock">${dur(workMs(run))}</div>
        <div class="muted small">${run.truck && run.truck !== "none" ? `<b>Truck ${esc(run.truck)}</b> · ` : ""}paused ${hm(run.paused_at)}${pzFlag && pzFlag.note ? ` · salt: ${esc(pzFlag.note)}` : ""}</div>
        <button class="linkbtn mylog-link" id="my-today">View my log ›</button></div>
        <div class="cc-btns"><button class="btn yes cc-btn" id="resume-run">Resume</button><button class="btn bad cc-pause" id="finish">End</button></div></section>`
    : run
    ? `<section class="arrive shift compact"><div class="cc-text"><div class="hi">Hi, ${esc(AUTH.name)}</div><div class="gps"><span class="dot"></span>On the clock</div>
        <div class="clock elapsed" data-since="${esc(workSince(run))}">${dur(workMs(run))}</div>
        <div class="muted small">Clocked in ${fmtWhen(run.started)}</div><div class="muted small"><b>${noTruck(run) ? "No truck picked" : `Truck ${esc(run.truck)}`}</b> · <button class="linkbtn mylog-link" id="change-truck" style="display:inline">${noTruck(run) ? "pick" : "change"}</button></div><button class="linkbtn mylog-link" id="my-today">View my log ›</button></div>
        <div class="cc-btns"><button class="btn bad cc-btn" id="finish">End</button><button class="btn walk cc-pause" id="pause-run">Pause</button></div></section>`
    : `<section class="arrive waiting shift compact"><div class="cc-text"><div class="hi">Hi, ${esc(AUTH.name)}</div><div class="gps"><span class="dot off"></span>Off the clock</div>
        <div class="muted small">Tap Start when you get in the truck.</div></div>
        <button class="btn yes cc-btn" id="start-run">Start</button></section>`;
  let storm = `<div class="muted small">No storm right now</div>`;
  if (DATA.storm) {
    const cm = {}; (DATA.clears || []).forEach(c => { (cm[c.prop_id] = cm[c.prop_id] || {})[c.part] = c; });
    const all = clearable(); const done = all.filter(p => (p.walks ? ["drives", "walks"] : ["drives"]).every(a => { const c = (cm[p.id] || {})[a]; return c && !c.pass; })).length;
    storm = `<div class="small" style="font-weight:600">${esc(DATA.storm.name)}</div><div class="muted small">${done} of ${all.length} cleared</div>`;
  }
  const tiles = `<div class="tiles">
    <button class="tile salt-tile" data-go="run"><span class="tile-h">Salt</span><span class="muted small">${run ? `${stops} stop${stops === 1 ? "" : "s"} salted` : "Log Salt Applications"}</span></button>
    <button class="tile clear-tile" data-go="clear"><span class="tile-h">Clearing</span>${storm}</button></div>`;
  const out = owner && (DATA.active_runs || []).length ? `<section class="panel"><h2>On the clock now</h2><div class="muted small">Tap a name to see their stops and fix entries.</div><div class="shiftlist">${DATA.active_runs.map(r => `<button class="shiftrow onclock-row" data-onclock="${esc(r.id)}" data-oncrew="${esc(r.crew)}"><div><b>${esc(r.crew)}</b>${(UI.runTrucks || {})[r.id] && UI.runTrucks[r.id] !== "none" ? ` · Truck ${esc(UI.runTrucks[r.id])}` : ""} · ${(() => { const ri = (UI.runInfo || {})[r.id] || {}; const rr = { ...r, paused_at: ri.paused_at, paused_sec: ri.paused_sec || 0 }; return ri.paused_at ? `<b style="color:#ef6c00">Paused</b> since ${hm(ri.paused_at)} · ${dur(workMs(rr))} worked` : `${dur(workMs(rr))} since ${hm(r.started)}`; })()}</div>${(UI.runInfo || {})[r.id] && UI.runInfo[r.id].paused_at ? "" : whereNow(r.crew)}<div class="small">${r.stops} stop${r.stops === 1 ? "" : "s"} salted · <b style="color:var(--accent)">View log ›</b></div></button>`).join("")}</div></section>` : "";
  const shopP = { id: "shop", addr: SHOP_ADDR }, isShop = UI.dirProp === "shop";
  const dp = isShop ? shopP : UI.dirProp && PROPS[UI.dirProp];
  const dir = `<section class="panel"><h2>Directions</h2><label class="f bigpick" for="dir-prop">Pick a property<select id="dir-prop"><option value="">Select a property…</option><option value="shop" ${isShop ? "selected" : ""}>Shop (4 Murad St, Cranston)</option>${ROUTES.map(r => `<optgroup label="${esc(r.name)}">${r.props.map(p => `<option value="${p.id}" ${p.id === UI.dirProp ? "selected" : ""}>${esc(p.addr)}</option>`).join("")}</optgroup>`).join("")}</select></label>${dp ? (hasMap(dp.id) ? `<div class="gogrid stack">${mapsBtns(dp)}<button class="btn walk huge" data-sitemap="${dp.id}">Site Map</button></div>` : `<div class="gogrid">${mapsBtns(dp)}</div>`) + (owner && !isShop ? `<div class="row"><button class="btn ghost" data-mapup="${dp.id}">${hasMap(dp.id) ? "Replace site map" : "Upload site map"}</button>${hasMap(dp.id) ? `<button class="btn ghost" data-maprm="${dp.id}">Remove</button>` : ""}</div>` : "") : ""}</section>`;
  const tk = truckPanels(owner);
  return `${tk.myBox}${shift}${tiles}${dir}${tk.ownerBox}${out}`;
}
setInterval(() => document.querySelectorAll(".elapsed").forEach(e => { e.textContent = dur(Date.now() - new Date(e.dataset.since)); }), 20000);
function viewReport(r) {
  const byProp = []; (r.entries || []).forEach(e => { let g = byProp.find(x => x.id === e.prop_id); if (!g) byProp.push(g = { id: e.prop_id, items: [] }); g.items.push(e); });
  const rows = byProp.map(g => `<div class="sumrow"><div style="font-weight:700">${esc(propName(g.id))}</div><div class="logged">${g.items.map(e => `<button class="entry" data-rentry="${e.id}">${e.area === "drives" ? "Parking Lot(s)" : "Walks"} · ${amtWord(e.amt)}${e.note ? " (" + esc(e.note) + ")" : ""}</button>`).join("")}</div></div>`).join("");
  return `<section class="arrive shift"><div class="gps"><span class="dot off"></span>Clocked out</div>
    <div class="muted small" style="font-weight:600;text-transform:uppercase;letter-spacing:.06em">Time worked</div>
    <div class="clock">${esc(r.time || "")}</div>
    ${r.started ? `<div class="muted small">${hm(r.started)} to ${hm(r.ended)}</div>` : ""}
    <button class="btn salt block" id="new-run">Done</button></section>
    <section class="panel"><h2>Your log</h2>${(r.entries || []).length || (r.fills || []).length ? `<div class="muted small" style="margin-top:-6px">Tap an entry or fill-up to fix it.</div>` : ""}
      ${rows ? `<div class="muted small">${byProp.length} propert${byProp.length === 1 ? "y" : "ies"} salted</div><div class="sumlist">${rows}</div>` : `<p class="muted" style="margin:0">No salting logged this shift.</p>`}
      ${r.storm ? (() => { const g = []; (r.clears || []).forEach(c => { let x = g.find(y => y.id === c.prop_id); if (!x) g.push(x = { id: c.prop_id, items: [] }); x.items.push(c); });
        return `<h3 style="margin:14px 0 6px">Clearing · ${esc(r.storm)}</h3>` + (g.length ? `<div class="sumlist">${g.map(x => `<div class="sumrow"><div style="font-weight:700">${esc(propName(x.id))}</div><div class="logged">${x.items.map(c => `<span class="entry${c.pass ? " passchip" : c.note ? " badchip" : ""}">${clearWord(c.part)} · ${c.pass ? "pass made" : c.note ? "not fully cleared: " + esc(c.note) : "cleared"}</span>`).join("")}</div></div>`).join("")}</div>` : `<p class="muted" style="margin:0">Nothing checked off.</p>`); })() : ""}
      ${r.note ? `<h3 style="margin:14px 0 6px">Your notes</h3><p style="margin:0;white-space:pre-wrap">${esc(r.note)}</p>` : ""}
      ${(r.fills || []).length ? `<h3 style="margin:14px 0 6px">Salt Fill-Up / Empty</h3><div class="logged">${r.fills.map(f => `<button class="entry${emptyCls(f)}" data-rfill="${f.id}">${esc(fillLabel(fillWord(f)))}</button>`).join("")}</div>` : ""}
    </section>`;
}
function pastStorms() {
  if (AUTH.role !== "owner") return "";
  const list = DATA.past_storms || [];
  const all = clearable(); const parts = p => p.walks ? ["drives", "walks"] : ["drives"];
  return `<section class="panel"><h2>Past storms</h2>${list.length ? list.map(st => {
    const cm = {}; (st.clears || []).forEach(c => { (cm[c.prop_id] = cm[c.prop_id] || {})[c.part] = c; });
    const ok = p => parts(p).every(a => { const c = (cm[p.id] || {})[a]; return c && !c.pass; }); const n = all.filter(ok).length;
    const cell = (p, a) => { if (a === "walks" && !p.walks) return `<td class="nowalk"></td>`; const c = (cm[p.id] || {})[a]; return c && c.pass ? `<td class="t passcell">↻ Pass made ${md(c.ts)} ${hm(c.ts)} · ${esc(c.crew)} · never fully cleared</td>` : c ? `<td class="t${c.note ? " badcell" : ""}">${c.note ? "✗" : "✓"} ${md(c.ts)} ${hm(c.ts)} · ${esc(c.crew)}${c.note ? ` · ${esc(c.note)}` : ""}${c.was_note ? `<div class="rtrip">✗ Not fully cleared ${md(c.was_ts)} ${hm(c.was_ts)}${c.was_crew ? " · " + esc(c.was_crew) : ""} · ${esc(c.was_note)} · RETURN TRIP</div>` : ""}</td>` : `<td class="t muted" style="font-weight:600">Not checked</td>`; };
    return `<details class="storm"><summary><b>${esc(st.name)}</b><span class="muted small">${fmtWhen(st.started)} to ${fmtWhen(st.ended)} · ${n}/${all.length} fully cleared</span></summary>
      <div class="tbl-wrap"><table class="log"><thead><tr><th>Property</th><th>Parking Lot(s)</th><th>Walkways</th></tr></thead><tbody>${ROUTES.map(r => `<tr class="rh"><td colspan="3">${esc(r.name)}</td></tr>` + r.props.map(p => `<tr><td>${esc(p.addr)}</td>${saltOnly(p) ? `<td colspan="2" class="muted small">Salt only, no clearing</td>` : cell(p, "drives") + cell(p, "walks")}</tr>`).join("")).join("")}</tbody></table></div></details>`;
  }).join("") : `<p class="muted" style="margin:0">When you end a storm, its checklist is saved here.</p>`}</section>`;
}
function viewClear() {
  const owner = AUTH.role === "owner";
  if (!DATA.storm) return clockBar() + (owner ? `<section class="panel"><h2>Storm clearing checklist</h2>
    <p class="muted" style="margin:0">Start a storm and every crew's phone gets the checklist. Crews check off parking lot(s) and walkways at each property as they're cleared.</p>
    <label class="f" for="storm-name">Storm name<input type="text" id="storm-name" placeholder="e.g. Dec 12 storm"></label>
    <button class="btn block" id="storm-start">Start storm</button></section>` + pastStorms()
    : `<section class="arrive waiting"><h2>No storm in progress</h2><div class="muted">The clearing checklist shows up here when a storm is started.</div></section>`);
  const cm = {}; (DATA.clears || []).forEach(c => { (cm[c.prop_id] = cm[c.prop_id] || {})[c.part] = c; });
  const all = clearable(); const parts = p => p.walks ? ["drives", "walks"] : ["drives"];
  const isDone = p => parts(p).every(a => { const c = (cm[p.id] || {})[a]; return c && !c.pass; }); const done = all.filter(isDone).length;
  const box = (p, a) => { const c = (cm[p.id] || {})[a];
    if (c && c.pass) return `<button class="ck on pass" data-clearpass="${p.id}" data-part="${a}"><span class="xmark">↻</span><span><b>${clearWord(a)}</b><small>Pass made · ${hm(c.ts)} · ${esc(c.crew)}</small></span></button>`;
    if (c && c.note) return `<button class="ck on bad" data-clearfix="${p.id}" data-part="${a}"><span class="xmark">✗</span><span><b>${clearWord(a)}</b><small>Not fully cleared · ${hm(c.ts)} · ${esc(c.crew)} · ${esc(c.note)}</small></span></button>`;
    return `<label class="ck${c ? " on" : ""}" for="clr-${p.id}-${a}"><input type="checkbox" id="clr-${p.id}-${a}" data-clear="${p.id}" data-part="${a}" ${c ? "checked" : ""}><span><b>${clearWord(a)}</b>${c ? (c.was_note ? `<small class="rtrip">✗ Not fully cleared · ${hm(c.was_ts)}${c.was_crew ? " · " + esc(c.was_crew) : ""} · ${esc(c.was_note)}</small><small>✓ Fully cleared · ${hm(c.ts)} · ${esc(c.crew)}</small><small class="rtrip">Return trip</small>` : `<small>${hm(c.ts)} · ${esc(c.crew)}</small>`) : ""}</span></label>`; };
  return `${clockBar()}<section class="panel"><div class="runbar"><div><h2>${esc(DATA.storm.name)}</h2><div class="muted small">${done} of ${all.length} properties fully cleared · updates live</div></div>${owner ? `<button class="btn ghost" id="storm-end">End storm</button>` : ""}</div>
    <div class="progress"><i style="width:${all.length ? Math.round(done / all.length * 100) : 0}%"></i></div></section>
    ${ROUTES.map(r => `<h3 class="route-h">${esc(r.name)} · ${r.props.filter(p => !saltOnly(p) && isDone(p)).length}/${r.props.filter(p => !saltOnly(p)).length}</h3>` + r.props.map(p => saltOnly(p)
      ? `<div class="clear saltonly"><div style="flex:1;min-width:0"><div style="font-weight:700">${esc(p.addr)}</div>${p.client ? `<div class="muted small">${esc(p.client)}</div>` : ""}${siteBtns(p)}<div class="small" style="font-weight:600;margin-top:6px">Salt only · no clearing</div></div></div>`
      : `<div class="clear${isDone(p) ? " done" : ""}${parts(p).some(a => ((cm[p.id] || {})[a] || {}).note) ? " bad" : parts(p).some(a => ((cm[p.id] || {})[a] || {}).pass) ? " pass" : ""}"><div style="flex:1;min-width:0"><div style="font-weight:700">${esc(p.addr)}</div>${p.client ? `<div class="muted small">${esc(p.client)}</div>` : ""}${siteBtns(p)}
        <div class="cks">${parts(p).map(a => box(p, a)).join("")}</div></div></div>`).join("")).join("")}${pastStorms()}`;
}
function viewLogs() {
  const od = UI.ownerData;
  if (!od) { loadOwnerData().then(render); return `<section class="panel"><h2>Company Logs</h2><p class="muted">Loading…</p></section>`; }
  const last = [...od.entries].sort((a, b) => b.ts.localeCompare(a.ts))[0];
  const active = DATA.active_runs || [];
  const rows = dataRows(od).reverse();
  const any = od.entries.length || od.fills.length || od.clear_log.length;
  return `<section class="panel"><div class="runbar"><div><h2>Company Logs</h2><div class="gps" style="margin-top:4px"><span class="dot"></span>Live${last ? ` · last entry ${fmtWhen(last.ts)} by ${esc(last.crew)}` : ""}</div></div></div>
    ${active.length ? `<div class="small">${active.map(r => `<b>${esc(r.crew)}</b> is on the clock · since ${hm(r.started)} · ${r.stops} stop${r.stops === 1 ? "" : "s"} so far`).join("<br>")}</div>` : `<div class="muted small">Nobody is on the clock right now.</div>`}
    <div class="muted small">New entries show up here within a few seconds of a driver tapping Salted. Entries from the last 15 minutes are highlighted.</div>
    <div class="daterow"><label class="f" for="from">From<input type="date" id="from" value="${UI.from}"></label><label class="f" for="to">To<input type="date" id="to" value="${UI.to}"></label></div>
    <button class="btn salt" id="dl-range" ${any ? "" : "disabled"}>Download Excel log (${od.entries.length} entries)</button>
    </section>
    <div class="logtiles">
      ${logTile("main", "Salt log", `${od.entries.length} salt entr${od.entries.length === 1 ? "y" : "ies"}`, "")}
      ${logTile("fills", "Salt Fill-Up / Empty", `${od.fills.length} entr${od.fills.length === 1 ? "y" : "ies"}`, "")}
      ${logTile("notes", "Shift notes", `${(od.notes || []).length} note${(od.notes || []).length === 1 ? "" : "s"}`, "")}
      ${logTile("data", "Log data", `${rows.length} entr${rows.length === 1 ? "y" : "ies"} · salt, clearing, notes`, "")}
    </div>`;
}
const logTile = (k, h, sub, cls) => `<button class="tile logtile ${cls}" data-sheetview="${k}"><span class="tile-h">${h}</span><span class="muted" style="font-size:15px;font-weight:600">${sub}</span><span class="small" style="color:var(--accent);font-weight:700">View whole sheet ›</span></button>`;
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function weekRange() { const d = new Date(); d.setHours(0, 0, 0, 0); const mon = new Date(d); mon.setDate(d.getDate() - ((d.getDay() + 6) % 7)); const sun = new Date(mon); sun.setDate(mon.getDate() + 6); return [ymd(mon), ymd(sun)]; }
async function loadMine() {
  if (!UI.myFrom) [UI.myFrom, UI.myTo] = weekRange();
  try { UI.mine = await rpc("shifts", { from: UI.myFrom || null, to: UI.myTo || null }, "my_logs"); loadPausedSecs((UI.mine || []).map(r => r.id)); } catch (e) { if (!UI.mine) UI.mine = null; UI.mineErr = true; }
}
function viewMine() {
  if (!UI.myFrom) [UI.myFrom, UI.myTo] = weekRange();
  if (!UI.mine) { if (!UI.mineErr) loadMine().then(render); return `${clockBar()}<section class="panel"><h2>My Logs</h2>${UI.mineErr ? `<p class="err" style="margin:0">Couldn't load. Check your signal.</p><button class="btn ghost" id="my-week">Try again</button>` : `<p class="muted" style="margin:0">Loading…</p>`}</section>`; }
  const list = UI.mine, ms = r => workMs(r);
  const total = list.reduce((t, r) => t + ms(r), 0); const live = list.some(r => !r.ended);
  const [wf, wt] = weekRange(); const isWeek = UI.myFrom === wf && UI.myTo === wt;
  const nice = v => { const [y, m, d] = v.split("-"); return `${+m}/${+d}`; };
  return `${clockBar()}<section class="arrive shift"><div class="muted small" style="font-weight:600;text-transform:uppercase;letter-spacing:.06em">Total hours${isWeek ? " · this week" : ""}</div>
    <div class="clock">${dur(total)}</div>
    <div class="muted small">${UI.myFrom ? nice(UI.myFrom) : "…"} to ${UI.myTo ? nice(UI.myTo) : "…"} · ${list.length} shift${list.length === 1 ? "" : "s"}${live ? " · includes your shift in progress" : ""}</div>
    <div class="daterow"><label class="f" for="my-from">From<input type="date" id="my-from" value="${UI.myFrom || ""}"></label><label class="f" for="my-to">To<input type="date" id="my-to" value="${UI.myTo || ""}"></label></div>
    ${isWeek ? "" : `<button class="btn ghost" id="my-week">Back to this week</button>`}</section>
    <button class="tile myshifts-tile" id="my-shifts"><span class="tile-h">My Shifts &amp; Logs</span><span class="muted" style="font-size:17px;font-weight:600">${list.length ? `${list.length} shift${list.length === 1 ? "" : "s"} · tap to see logs and fix entries` : "No shifts in these dates"}</span></button>`;
}
function myShiftRow(r) { const ms = workMs(r);
  return `<div class="shiftrow" data-myshift="${r.id}" role="button" tabindex="0"><div><b>${md(r.started)}</b> · in ${hm(r.started)} · ${r.ended ? "out " + hm(r.ended) : '<b style="color:var(--ok)">on now</b>'}</div><div class="small">Time worked: <b>${dur(ms)}</b></div>${r.note ? `<div class="small" style="white-space:pre-wrap">Note: ${esc(r.note)}</div>` : ""}<div class="small" style="font-weight:700;color:var(--accent)">View log ›</div></div>`; }
function openMyShifts() {
  const list = UI.mine || [];
  modal(`<h2>My Shifts &amp; Logs</h2><div class="muted small" style="margin-top:-8px">Tap a shift to see its log and fix an entry.</div>
    ${list.length ? `<div class="shiftlist flat">${list.map(myShiftRow).join("")}</div>` : `<p class="muted" style="margin:0">No shifts in these dates.</p>`}
    <button class="btn ghost block" id="cancel">Close</button>`, t => { const r = t.closest("[data-myshift]"); if (r) openShiftLog(AUTH.name, r.dataset.myshift, true, openMyShifts); });
}
function loadLastShifts() { rpc("last_shifts", {}, "truck_flag").then(l => { l = Array.isArray(l) ? l : []; const k = JSON.stringify(l); if (k !== JSON.stringify(UI.lastShifts || [])) { UI.lastShifts = l; if (UI.tab === "crew") render(); } }).catch(() => {}); }
// Crew page: grouped by whether each person has an open shift (clocked in), not by whether the app is signed in.
function viewCrew() {
  if (!UI.lastShifts) loadLastShifts();
  const ss = DATA.sessions || [], key = n => n.trim().toLowerCase();
  const sess = n => ss.filter(x => key(x.name) === key(n) && !x.signed_out).sort((a, b) => b.last_seen.localeCompare(a.last_seen))[0];
  const runs = (DATA.active_runs || []).map(r => { const ri = (UI.runInfo || {})[r.id] || {}; return { ...r, truck: ri.truck, paused_at: ri.paused_at, paused_sec: ri.paused_sec || 0 }; });
  const onKeys = new Set(runs.map(r => key(r.crew)));
  const off = (UI.lastShifts || []).filter(r => r.ended && !onKeys.has(key(r.crew)));
  const truckTxt = t => t && t !== "none" ? ` · Truck ${esc(t)}` : "";
  const onRow = r => { const x = sess(r.crew), gw = x && !r.paused_at ? gpsWhere(x) : null;
    return `<div class="runitem" data-crew="${esc(r.crew)}" role="button" tabindex="0"><div style="min-width:0"><b>${esc(r.crew)}</b>
      <div class="muted small">Clocked in ${fmtWhen(r.started)}${truckTxt(r.truck)} · ${dur(workMs(r))} worked</div>
      ${r.paused_at ? `<div class="small" style="color:#ef6c00;font-weight:700">Paused since ${hm(r.paused_at)}</div>` : `<div class="small" style="color:var(--ok);font-weight:600">On the clock · ${r.stops} stop${r.stops === 1 ? "" : "s"}${gw ? ` · ${esc(gw.text.replace(/<[^>]+>/g, ""))}` : ""}</div>`}</div>
      <span class="chev"><span class="dot"></span>›</span></div>`; };
  const offRow = r => `<div class="runitem" data-crew="${esc(r.crew)}" role="button" tabindex="0"><div style="min-width:0"><b>${esc(r.crew)}</b>
      <div class="muted small">Clocked out ${fmtWhen(r.ended)}${truckTxt(r.truck)}</div>
      <div class="small">Last shift ${hm(r.started)}–${hm(r.ended)} · ${dur(workMs(r))} worked · ${r.stops} stop${r.stops === 1 ? "" : "s"}</div></div>
      <span class="chev">›</span></div>`;
  const located = allProps().filter(p => p.lat != null).length;
  return `<section class="panel"><h2>Clocked in</h2><div class="muted small">${runs.length} ${runs.length === 1 ? "person" : "people"} on the clock</div><div class="runs">${runs.map(onRow).join("") || '<p class="muted">Nobody is clocked in.</p>'}</div></section>
    <section class="panel"><h2>Clocked out</h2><div class="muted small">Last 30 days, most recent first.</div><div class="runs">${off.map(offRow).join("") || `<p class="muted" style="margin:0">${UI.lastShifts ? "Nobody yet." : "Loading…"}</p>`}</div></section>
    <section class="panel"><h2>Property GPS locations</h2><div class="muted small">${located} of ${allProps().length} properties have a GPS location. The app uses these to open a stop by itself when a truck pulls in.</div>
      <button class="btn ghost" id="geocode">Find missing locations from addresses</button>
      <div class="muted small">For a spot-on location, stand on the lot, pick the property on the Salt tab and tap "Save GPS location for this property".</div></section>`;
}
function viewHome() {
  const cfgMissing = !CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY;
  return `<section class="home">
    <div class="thm-logo" role="img" aria-label="THM Corp: Sitework, Excavation, Utilities"></div>
    <div class="tagline">Salt &amp; Clearing Log</div>
    <section class="panel" style="width:100%;text-align:left">
      <label class="f" for="login-name">Your name<input type="text" id="login-name" placeholder="Type your name" autocomplete="name" value="${esc(LS.get("lastName", ""))}"></label>
      <label class="f" for="login-pin">PIN<input type="password" id="login-pin" inputmode="numeric" autocomplete="current-password" placeholder="Crew PIN"></label>
      <button class="btn salt block huge" id="login">Sign in</button>
      ${cfgMissing ? `<div class="err small">This app isn't connected to its database yet.</div>` : ""}
    </section>
  </section>`;
}
function render() {
  const app = document.getElementById("app");
  const tabs = document.querySelector(".tabs"), who = document.getElementById("who-bar");
  document.body.classList.toggle("signin", !AUTH || !DATA); document.documentElement.classList.toggle("signin", !AUTH || !DATA);
  if (!AUTH || !DATA) { tabs.hidden = true; who.innerHTML = ""; app.innerHTML = viewHome(); return; }
  buildRoutes();
  tabs.hidden = false;
  who.innerHTML = `<span class="small"><b>${esc(AUTH.name)}</b></span><button class="menu-btn" id="menu-btn" aria-label="Menu" aria-haspopup="menu" aria-expanded="false"><span></span><span></span><span></span></button>`;
  const owner = AUTH.role === "owner"; if (!owner && (UI.tab === "logs" || UI.tab === "crew" || UI.tab === "trucks")) UI.tab = "home";
  // Logs and Crew (owner only) live in the top-right menu, so everyone's bottom bar is the same four tabs.
  document.getElementById("tab-logs").hidden = true; document.getElementById("tab-crew").hidden = true; document.getElementById("tab-mine").hidden = false;
  document.querySelector(".tabs .wrap").style.gridTemplateColumns = "repeat(4,1fr)"; tabs.classList.remove("six");
  maybeAskTruck();
  app.innerHTML = UI.tab === "home" ? viewStart() : UI.tab === "clear" ? viewClear() : UI.tab === "logs" ? viewLogs() : UI.tab === "crew" ? viewCrew() : UI.tab === "trucks" ? viewTrucks() : UI.tab === "mine" ? viewMine() : viewRun();
  document.querySelectorAll(".tabs button").forEach(b => b.setAttribute("aria-selected", b.dataset.tab === UI.tab));
  setOnline(UI.online);
}

// ---------- actions ----------
function toast(msg) { const t = document.getElementById("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => t.hidden = true, 2800); }
function arriveAt(pid, auto) {
  UI.here = pid; LS.set("here", pid); UI.propSalt = []; UI.propSaltFor = pid; loadPropSalt(pid); UI.hereAuto = !!auto; LS.set("hereAuto", !!auto);
  render(); toTop();
  if (auto && navigator.vibrate) navigator.vibrate(200);
  refresh();
}
function modal(html, onClick, lock) { const m = document.getElementById("modal"); if (lock) m.dataset.lock = "1"; else delete m.dataset.lock; m.innerHTML = `<div class="sheet-bg" id="sbg"><div class="sheet" role="dialog">${html}</div></div>`;
  m.onclick = ev => { const t = ev.target; if (t.id === "sbg") { if (!m.dataset.lock) m.innerHTML = ""; return; }
    if (t.id === "cancel") { if (m.dataset.busy) return; m.dataset.busy = "1"; t.classList.add("tapped"); setTimeout(() => { delete m.dataset.busy; m.innerHTML = ""; }, 160); return; }
    // Show which option was tapped (outline + check) for a moment before moving on.
    const b = t.closest && t.closest("button");
    if (b && !b.disabled && m.contains(b)) {
      if (m.dataset.busy) return; m.dataset.busy = "1";
      m.querySelectorAll(".tapped").forEach(x => x.classList.remove("tapped")); b.classList.add("tapped");
      setTimeout(() => { delete m.dataset.busy; onClick(t, () => { m.innerHTML = ""; }); b.classList.remove("tapped"); }, 220); return; }
    onClick(t, () => { m.innerHTML = ""; }); }; }
// Lock the page behind any open pop-up so only the pop-up scrolls (iPhone-safe).
let modalY = 0; const toTop = () => { modalY = 0; window.scrollTo(0, 0); };
(() => { const m = document.getElementById("modal"); if (!m) return; let locked = false;
  new MutationObserver(() => { const open = !!m.querySelector(".sheet");
    if (open && !locked) { modalY = window.scrollY; locked = true; document.body.style.top = -modalY + "px"; document.body.classList.add("locked"); }
    else if (!open && locked) { locked = false; document.body.classList.remove("locked"); document.body.style.top = ""; window.scrollTo(0, modalY); } }).observe(m, { childList: true }); })();
function sureRemove(what, onYes, onNo) {
  modal(`<h2>Are you sure?</h2><p class="muted" style="margin:0">This removes ${what} from the log. It can't be undone.</p>
    <button class="btn bad block" id="sure-yes">Yes, remove</button><button class="btn ghost block" id="sure-no">No, go back</button>`,
    (t, close) => { if (t.id === "sure-yes") { close(); onYes(); } else if (t.id === "sure-no") onNo(); });
}
function confirmBox(title, body, okLabel, onOk) {
  modal(`<h2>${esc(title)}</h2>${body ? `<p class="muted" style="margin:0">${esc(body)}</p>` : ""}<button class="btn salt block" id="ok">${esc(okLabel)}</button><button class="btn ghost block" id="cancel">Cancel</button>`,
    (t, close) => { if (t.id === "ok") { close(); onOk(); } });
}
async function openShiftLog(name, id, mine, backTo) {
  const back = mine && !backTo ? `<button class="btn ghost block" id="cancel">Close</button>` : `<div class="row"><button class="btn ghost" id="shift-back">‹ Back</button><button class="btn ghost" id="cancel">Close</button></div>`;
  let h;
  const show = () => {
    const r = h.run, g = []; (h.entries || []).forEach(e => { let x = g.find(y => y.id === e.prop_id); if (!x) g.push(x = { id: e.prop_id, items: [] }); x.items.push(e); });
    const cg = []; (h.clears || []).filter(c => c.checked).forEach(c => { let x = cg.find(y => y.id === c.prop_id); if (!x) cg.push(x = { id: c.prop_id, items: [] }); x.items.push(c); });
    const edit = mine || AUTH.role === "owner", tag = edit ? "button" : "span";
    const salt = g.length ? `<div class="sumlist">${g.map(x => `<div class="sumrow"><div style="font-weight:700">${esc(propName(x.id))}</div>${twoCol(...["drives", "walks"].map(a => x.items.filter(e => (e.area === "drives") === (a === "drives")).map(e => `<${tag} class="entry"${edit ? ` data-myentry="${e.id}"` : ""}>${e.area === "drives" ? "Parking Lot(s)" : "Walks"} · ${hm(e.ts)} · ${amtWord(e.amt)}${e.note ? " · " + esc(e.note) : ""}</${tag}>`)), PROPS[x.id] && !PROPS[x.id].walks)}</div>`).join("")}</div>` : `<p class="muted" style="margin:0">No salting logged.</p>`;
    const clr = cg.length ? `<h3 style="margin:6px 0 0">Clearing</h3><div class="sumlist">${cg.map(x => `<div class="sumrow"><div style="font-weight:700">${esc(propName(x.id))}</div><div class="logged">${x.items.map(c => `<span class="entry${c.pass ? " passchip" : c.note ? " badchip" : ""}">${clearWord(c.part)} · ${hm(c.ts)} · ${c.pass ? "pass made" : c.note ? "not fully cleared: " + esc(c.note) : "cleared"}</span>`).join("")}</div></div>`).join("")}</div>` : "";
    const fl = (h.fills || []).length ? `<h3 style="margin:6px 0 0">Salt Fill-Up / Empty</h3>${twoCol(...[f => /bulk/.test(f.kind), f => !/bulk/.test(f.kind)].map(k => h.fills.filter(k).map(f => `<${tag} class="entry${edit ? emptyCls(f) : ""}"${edit ? ` data-myfill="${f.id}"` : ""}>${esc((edit ? fillLabel : w => w)(fillWord(f).replace(/^(Sander|Bags)/, m => m + " · " + hm(f.ts))))}</${tag}>`)))}` : "";
    const nt = r.note ? `<h3 style="margin:6px 0 0">Shift notes</h3><p style="margin:0;white-space:pre-wrap">${esc(r.note)}</p>` : "";
    modal(`<h2>${mine ? "Shift log" : esc(name)}</h2><div class="muted small" style="margin-top:-8px"><b>${md(r.started)}</b> · in ${hm(r.started)} · ${r.ended ? "out " + hm(r.ended) : "on now"} · ${dur(workMs(r))} worked${pausedSec(r) > 59 ? ` · paused ${dur(pausedSec(r) * 1000)}` : ""}${r.truck && r.truck !== "none" ? ` · Truck ${esc(r.truck)}` : ""}</div>
      ${edit ? `<div class="muted small">Tap an entry or fill-up to fix it.</div>` : ""}${!mine && AUTH.role === "owner" ? `<button class="btn ghost" id="shift-edit">Edit clock in / out &amp; shift note</button>` : ""}
      <h3 style="margin:6px 0 0">Salt log</h3>${g.length ? `<div class="muted small">${g.length} propert${g.length === 1 ? "y" : "ies"} salted</div>` : ""}${salt}${clr}${fl}${nt}${!mine && AUTH.role === "owner" ? `<button class="btn bad block" id="shift-del">Remove this whole shift</button>` : ""}${back}`, onB);
  };
  const onB = t => {
    if (t.id === "shift-back") { if (backTo) backTo(); else openCrewHistory(name); return; }
    if (t.id === "shift-edit") { openShiftTimes(h, show); return; }
    if (t.id === "shift-del") {
      const n = (h.entries || []).length, f = (h.fills || []).filter(x => x.run_id === h.run.id).length;
      modal(`<h2>Remove this shift?</h2><p class="muted" style="margin:0">Removes ${esc(name)}'s shift on ${md(h.run.started)} (in ${hm(h.run.started)})${n || f ? `, plus ${[n ? `${n} salt entr${n === 1 ? "y" : "ies"}` : "", f ? `${f} fill-up${f === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")} logged on it` : ""}. It can't be undone.</p>
        <button class="btn bad block" id="sd-yes">Yes, remove shift</button><button class="btn ghost block" id="sd-no">No, go back</button>`, async (x, close) => {
          if (x.id === "sd-no") { show(); return; }
          if (x.id !== "sd-yes") return;
          x.disabled = true; x.textContent = "Removing…";
          try { const res = await rpc("delete_shift", { id: h.run.id }, "crew_history"); if (!res || !res.removed) { toast("Removing shifts isn't turned on yet. Nothing was removed."); return; } toast("Shift removed"); UI.ownerData = null; openCrewHistory(name); }
          catch (e) { x.disabled = false; x.textContent = "Yes, remove shift"; toast("Couldn't remove. Check your signal and try again."); } });
      return; }
    const en = t.closest("[data-myentry]");
    if (en) { const e = h.entries.find(x => x.id === en.dataset.myentry); if (e) openEdit(e, (act, d) => { if (act === "delete") h.entries = h.entries.filter(x => x.id !== e.id); else Object.assign(e, d); show(); }, show); return; }
    const fi = t.closest("[data-myfill]");
    if (fi) { const f = h.fills.find(x => x.id === fi.dataset.myfill); if (!f) return;
      openFillEdit(f, (act, d) => { if (act === "delete") h.fills = h.fills.filter(x => x.id !== f.id); else { if (d.yard) f.yard = d.yard; if (d.bags != null) f.bags = d.bags; if (d.note != null) f.note = d.note; } show(); }, show); }
  };
  modal(`<h2>${mine ? "Shift log" : esc(name)}</h2><p class="muted" style="margin:0">Loading…</p>${back}`, onB);
  try { h = await rpc("shift", { id }, mine ? "my_logs" : "crew_history"); } catch (e) { h = null; }
  if (!h || !h.run) { modal(`<h2>${mine ? "Shift log" : esc(name)}</h2><p class="err">Couldn't load this shift. Check your signal.</p>${back}`, onB); return; }
  show();
}
// Owner: fix a driver's clock-in / clock-out time or shift note.
function openShiftTimes(h, back) {
  const r = h.run, loc = t => { const d = new Date(t); return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  modal(`<h2>Edit shift</h2><div class="muted small" style="margin-top:-8px">${esc(r.crew)}</div>
    <label class="f" for="st-in">Clocked in<input type="datetime-local" id="st-in" value="${loc(r.started)}"></label>
    ${r.ended ? `<label class="f" for="st-out">Clocked out<input type="datetime-local" id="st-out" value="${loc(r.ended)}"></label>` : `<div class="muted small">Still on the clock. Use "Clock out &amp; sign out" on their Crew page to end it.</div>`}
    <label class="f" for="st-note">Shift note<textarea id="st-note" rows="3">${esc(r.note || "")}</textarea></label>
    <button class="btn yes block" id="st-save">Save changes</button><button class="btn ghost block" id="st-cancel">Cancel</button>`, async (t, close) => {
      if (t.id === "st-cancel") { back(); return; }
      if (t.id !== "st-save") return;
      const vin = document.getElementById("st-in").value, out = document.getElementById("st-out"), vout = out ? out.value : "";
      if (!vin || (out && !vout)) { toast("Pick a date and time"); return; }
      const started = new Date(vin).toISOString(), ended = out ? new Date(vout).toISOString() : null;
      if (ended && ended <= started) { toast("Clock out has to be after clock in"); return; }
      const d = { id: r.id, started, note: document.getElementById("st-note").value.trim() }; if (ended) d.ended = ended;
      t.disabled = true; t.textContent = "Saving…";
      try { await rpc("edit_shift", d, "crew_history"); Object.assign(r, { started, note: d.note }, ended ? { ended } : {}); toast("Shift updated"); back(); }
      catch (e) { t.disabled = false; t.textContent = "Save changes"; toast("Couldn't save. Check your signal and try again."); }
    });
}
function kickCrew(name) {
  confirmBox(`Clock out & sign out ${name}?`, `Ends their shift now and signs them out of the app on their phone. Use this if they forgot to clock out.`, "Clock out & sign out", async () => {
    try { const r = await rpc("sign_out", { crew: name }, "crew_admin"); toast(`${name} signed out${r && r.runs_ended ? " and clocked out" : ""}`); await refresh(); render(); }
    catch (e) { toast("Couldn't sign them out. Check your signal."); } });
}
async function openCrewHistory(name) {
  modal(`<h2>${esc(name)}</h2><p class="muted" style="margin:0">Loading…</p><button class="btn ghost block" id="cancel">Close</button>`, () => {});
  let h; try { h = await rpc("history", { crew: name }, "crew_history"); } catch (e) { modal(`<h2>${esc(name)}</h2><p class="err">Couldn't load. Check your signal.</p><button class="btn ghost block" id="cancel">Close</button>`, () => {}); return; }
  const shifts = h.shifts || [];
  try { const m = await rpc("paused_secs", { ids: shifts.map(r => r.id) }, "truck_flag"); UI.pausedSecs = { ...(UI.pausedSecs || {}), ...(m && !Array.isArray(m) ? m : {}) }; } catch (e) {}
  const total = shifts.filter(r => r.ended && Date.now() - new Date(r.started) < 7 * 864e5).reduce((t, r) => t + workMs(r), 0);
  const row = r => `<div class="shiftrow" data-shift="${r.id}" role="button" tabindex="0"><div><b>${md(r.started)}</b> · in ${hm(r.started)} · ${r.ended ? "out " + hm(r.ended) : '<b style="color:var(--ok)">on now</b>'}</div><div class="small">Time worked: <b>${dur(workMs(r))}</b>${pausedSec(r) > 59 ? ` · paused ${dur(pausedSec(r) * 1000)}` : ""}</div>${r.note ? `<div class="small" style="white-space:pre-wrap">Note: ${esc(r.note)}</div>` : ""}<div class="small" style="font-weight:700;color:var(--accent)">View log ›</div></div>`;
  modal(`<h2>${esc(name)}</h2><div class="muted small" style="margin-top:-8px">Time worked, last 7 days: <b>${dur(total)}</b></div>
    <h3 style="margin:4px 0 0">Clock in / out</h3>
    ${shifts.length ? `<div class="shiftlist">${shifts.map(row).join("")}</div>` : `<p class="muted" style="margin:0">No clock-ins yet.</p>`}
    <details><summary class="muted small">App sign-ins (${(h.sessions || []).length})</summary><div class="small" style="margin-top:6px">${(h.sessions || []).map(x => `${fmtWhen(x.signed_in)} to ${x.signed_out ? fmtWhen(x.signed_out) : "still signed in"}`).join("<br>")}</div></details>
    ${(DATA.sessions || []).some(x => x.name.trim().toLowerCase() === name.trim().toLowerCase() && !x.signed_out) || shifts.some(r => !r.ended) ? `<button class="btn bad block" id="kick">Clock out &amp; sign out ${esc(name)}</button>` : ""}
    <button class="btn ghost block" id="cancel">Close</button>`, t => { if (t.id === "kick") { kickCrew(name); return; } const r = t.closest("[data-shift]"); if (r) openShiftLog(name, r.dataset.shift); });
}
function endShift(note) {
  if (!DATA.run) return;
  const mine = DATA.entries || [];
  UI.report = { time: dur(workMs(DATA.run)), paused: pausedSec(DATA.run), started: DATA.run.started, ended: nowIso(), crew: DATA.run.crew, entries: mine.slice().sort((a, b) => a.ts.localeCompare(b.ts)),
    fills: (DATA.fills || []).filter(f => new Date(f.ts) >= new Date(DATA.run.started) - 1000).sort((a, b) => a.ts.localeCompare(b.ts)),
    storm: DATA.storm ? DATA.storm.name : null, note: note || "",
    clears: DATA.storm ? (DATA.clears || []).filter(c => c.crew.trim().toLowerCase() === AUTH.name.trim().toLowerCase()).sort((a, b) => a.ts.localeCompare(b.ts)) : [] };
  send("finish_run", { id: DATA.run.id, ts: nowIso() }); if (AUTH) rpc("clear", { session: AUTH.session }, "crew_pos").catch(() => {}); UI.posSent = null; UI.here = null; LS.del("here"); UI.tab = "home"; LS.set("tab", "home"); render(); toTop();
}
function openEndShift() {
  if (!DATA.run) return;
  if (DATA.run.paused_at) resumeShift(true);
  const E = {};
  // One clear question, so an empty at the yard can't be skipped by mistake.
  const shovel = SHOVEL_TRUCKS.some(t => t[0] === DATA.run.truck);
  const tk = DATA.run.truck && DATA.run.truck !== "none" ? `Truck ${esc(DATA.run.truck)}` : "the truck";
  const stepUsed = () => modal(`<h2>End your shift</h2><p style="margin:0;font-weight:700;font-size:18px">What happened to the salt in ${tk}?</p><p class="muted" style="margin:-6px 0 0;font-weight:600">Must answer before clock out</p>
    <div class="endopts"><button class="btn yes huge block" id="used-yes">All used up on the lots</button>
    <button class="btn salt huge block" id="em-yes">I emptied it at a yard</button>
</div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id === "used-yes") stepUsedSure();
      else if (x.id === "em-yes") (shovel ? stepEmBags() : step2());
      else if (x.id === "em-no") (shovel ? stepBags() : stepLeft()); });
  // Double-check "all used" so salt dumped at a yard can't be passed off as spread on the lots.
  const stepUsedSure = () => modal(`<h2>All salt used on the lots?</h2>
    <p style="margin:0;font-weight:600;font-size:17px">${tk} is empty because all of it was spread on properties. None was emptied at a yard.</p>
    <div class="endopts"><button class="btn yes huge block" id="sure-yes">Yes, all spread on the lots</button>
    <button class="btn salt huge block" id="sure-yard">No, I emptied some at a yard</button>
</div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id === "sure-yes") stepNotes();
      else if (x.id === "sure-yard") (shovel ? stepEmBags() : step2());
      else if (x.id === "sure-left") (shovel ? stepBags() : stepLeft()); });
  const stepLeft = () => modal(`<h2>Salt left on the truck</h2><p style="margin:0;font-weight:600">Is it in the sander or bags?</p>
    <div class="clgrid"><button class="btn salt huge" id="left-sander">Sander</button><button class="btn walk huge" id="left-bags">Bags</button></div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id === "left-sander") modal(`<div class="redbox">PLEASE EMPTY SANDER BEFORE CLOCK OUT</div>
        <button class="btn ghost block" id="cancel">OK, I'll empty it</button>
        <button class="btn walk block" id="pause-instead">Pause shift instead (salt stays in truck)</button>`, y => { if (y.id === "pause-instead") openPause(); });
      else if (x.id === "left-bags") stepBags(); });
  const stepBags = () => modal(`<h2>Bags left on ${tk}</h2>
    <label class="f" for="left-count">How many bags are still on the truck?<select id="left-count"><option value="">Select…</option>${Array.from({ length: 60 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("")}</select></label>
    <button class="btn bad block huge" id="left-done">Next</button>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id !== "left-done") return;
      const n = +document.getElementById("left-count").value; if (!n) { toast("Pick how many bags are on the truck"); return; }
      stepNotes(() => send("empty", { id: uuid(), kind: "left_bags", bags: n, yard: null, note: `${n} bags`, run_id: DATA.run.id, ts: nowIso() })); });
  const step2 = () => modal(`<h2>Salt emptied out</h2><div class="muted small" style="margin-top:-8px">Was it sander or bags?</div>
    <div class="clgrid"><button class="btn salt huge" id="em-sander">Sander</button><button class="btn walk huge" id="em-bags">Bags</button></div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id === "em-sander") stepEmSander();
      else if (x.id === "em-bags") stepEmBags(); });
  const stepEmSander = () => modal(`<h2>Sander</h2><div class="muted small" style="margin-top:-8px">At which Storage Facility was it emptied?</div>
    <div class="locs">${YARDS_BULK.map(l => `<button class="btn salt huge" data-emloc="${l}">${l}</button>`).join("")}</div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => { const l = x.closest("[data-emloc]"); if (l) { E.yard = l.dataset.emloc; stepEmSanderAmt(); } });
  const stepEmSanderAmt = () => { modal(`<h2>Sander emptied</h2><div class="muted small" style="margin-top:-8px">${esc(E.yard)}</div>
    <div class="notewrap"><label class="f" for="em-yd">How many yards were emptied?${ydSelect("em-yd")}</label>
    <button class="btn bad block huge" id="em-done">Next</button></div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id !== "em-done") return;
      const v = document.getElementById("em-yd").value; if (!v) { toast("Pick how many yards were emptied"); return; } const n = ydWord(v);
      const y = E.yard; stepNotes(() => send("empty", { id: uuid(), kind: "empty_bulk", bags: null, yard: y, note: n, run_id: DATA.run.id, ts: nowIso() })); });
  };
  const stepEmBags = also => { modal(`<h2>Bags emptied</h2>
    <label class="f" for="em-count">1. How many bags?<select id="em-count"><option value="">Select…</option>${Array.from({ length: 50 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("")}</select></label>
    <div class="muted small" style="font-weight:600">2. At which Storage Facility were they emptied? <span id="em-hint">(pick the number of bags first)</span></div>
    <div class="locs small-locs">${YARDS_BAGS.map(l => `<button class="btn walk" data-embagloc="${l}" disabled>${l}</button>`).join("")}</div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      const bl = x.closest("[data-embagloc]"); if (!bl) return;
      const n = +document.getElementById("em-count").value; if (!n) { toast("Pick how many bags first"); return; }
      const y = bl.dataset.embagloc; stepNotes(() => { if (also) also(); send("empty", { id: uuid(), kind: "empty_bags", bags: n, yard: y, note: `${n} bags`, run_id: DATA.run.id, ts: nowIso() }); }); });
    document.getElementById("em-count").onchange = ev => { const on = !!ev.target.value;
      document.querySelectorAll("[data-embagloc]").forEach(b => b.disabled = !on); document.getElementById("em-hint").hidden = on; }; };
  const stepNotes = pre => { modal(`<h2>Shift Notes</h2><p style="margin:-6px 0 0;font-size:18px;font-weight:600;line-height:1.35">Anything broken or damaged Tyler should know about. If nothing, leave blank</p>
    <div class="notewrap"><label class="f" for="shift-note">Notes<textarea id="shift-note" rows="4" placeholder="e.g. shovel handle broke, snowblower won't start"></textarea></label>
    <button class="btn bad block huge" id="shift-done">Clock out</button></div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id !== "shift-done") return;
      const n = document.getElementById("shift-note").value.trim();
      document.getElementById("modal").innerHTML = "";
      if (pre) pre();
      if (n) send("shift_note", { id: DATA.run.id, note: n });
      endShift(n); });
    document.getElementById("shift-note").focus(); };
  // Shovel trucks only carry bags: ask the bag count straight away, then whether any went back to a yard.
  const sendLeft = () => { if (E.left) send("empty", { id: uuid(), kind: "left_bags", bags: E.left, yard: null, note: `${E.left} bags`, run_id: DATA.run.id, ts: nowIso() }); };
  const stepShovel = () => modal(`<h2>End your shift</h2>
    <label class="f" for="left-count" style="font-size:18px">How many bags were left in ${tk}?<select id="left-count"><option value="">Select…</option><option value="0">None (0)</option>${Array.from({ length: 60 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("")}</select></label>
    <p class="muted" style="margin:-6px 0 0;font-weight:600">Must answer before clock out</p>
    <button class="btn bad block huge" id="sh-next">Next</button>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id !== "sh-next") return;
      const v = document.getElementById("left-count").value; if (v === "") { toast("Pick how many bags are left in the truck"); return; }
      E.left = +v; stepShovelYard(); });
  const stepShovelYard = () => modal(`<h2>Bags dropped at a yard?</h2><p style="margin:0;font-weight:700;font-size:18px">Did you empty any bags at a yard this shift?</p>
    <div class="endopts"><button class="btn yes huge block" id="sy-no">No</button>
    <button class="btn salt huge block" id="sy-yes">Yes, I emptied bags at a yard</button></div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id === "sy-no") stepNotes(sendLeft);
      else if (x.id === "sy-yes") stepEmBags(sendLeft); });
  shovel ? stepShovel() : stepUsed();
}
// Which truck the driver is using this shift (asked at clock-in; can be changed).
function askTruck(then, title, required) {
  const cur = DATA.run && DATA.run.truck;
  const btn = ([n, d], cls) => `<button class="btn ${cls} truckbtn${cur === n ? " sel" : ""}" data-pick-truck="${n}"><span class="tk-l1"><b>${n}</b> - ${esc(truckParts(d)[0])}</span>${truckParts(d)[1] ? `<span class="tk-l2">${esc(truckParts(d)[1])}</span>` : ""}${(UI.truckFull || {})[n] ? `<span class="tk-full">✓ Already filled${UI.truckFull[n].kind === "bags" && UI.truckFull[n].bags ? ` · ${UI.truckFull[n].bags} bags` : ""} · no need to log a fill-up</span>` : ""}</button>`;
  modal(`<h2>${title || "Which truck are you using?"}</h2>
    <div class="muted small" style="font-weight:700;margin-top:-4px">Plow / Salt Trucks</div><div class="trucklist">${SALT_TRUCKS.map(t => btn(t, "salt")).join("")}</div>
    <div class="muted small" style="font-weight:700">Shovel Trucks</div><div class="trucklist">${SHOVEL_TRUCKS.map(t => btn(t, "walk")).join("")}</div>
    ${required ? `<div class="muted small" style="text-align:center">Pick the truck you're in to keep going.</div>` : `<button class="btn ghost block" id="cancel">Cancel</button>`}`, x => {
      const b = x.closest("[data-pick-truck]"); if (!b) return;
      document.getElementById("modal").innerHTML = "";
      const tr = b.dataset.pickTruck;
      if (then) then(tr); else if (DATA.run) { send("run_truck", { id: DATA.run.id, truck: tr }); toast(`Truck ${tr}`); }
    }, required);
}
// Every shift needs a truck: if one got started without it (e.g. clocked in by logging a salting), ask until they pick.
const noTruck = r => !r.truck || r.truck === "none";
function maybeAskTruck() {
  if (!AUTH || !DATA || !DATA.run || !noTruck(DATA.run) || UI.truckWait) return;
  UI.truckWait = setTimeout(() => { UI.truckWait = null; if (!DATA || !DATA.run || !noTruck(DATA.run)) return; const m = document.getElementById("modal"); if (m && m.innerHTML.trim()) return; askTruck(null, "Which truck are you using?", true); }, 600);
}
// ---------- Owner: Trucks page ----------
function loadTruckPage() { rpc("trucks", {}, "truck_flag").then(r => { UI.truckData = r || { runs: [], flags: [] }; if (UI.tab === "trucks") render(); }).catch(() => { if (!UI.truckData) toast("Couldn't load trucks. Check your connection."); }); }
function runOutcome(r, flags) {
  if (!r.ended) return "On the clock now";
  const f = r.fills || [], fl = flags.find(x => x.run_id === r.id), e = f.filter(x => x.kind === "empty_bulk").pop(), lb = f.filter(x => x.kind === "left_bags").pop();
  const bags = lb ? ` · ${lb.note || "bags"} left on truck` : "";
  if (fl && !fl.cleared_at) return `Shift paused, salt kept in truck${fl.note ? ` (${esc(fl.note)})` : ""}`;
  if (fl) return `Shift paused, salt kept in truck · resumed ${md(fl.cleared_at)} ${hm(fl.cleared_at)}`;
  if (e) return `Sander emptied at ${esc(e.yard || "?")}${e.note ? " (" + esc(e.note) + ")" : ""}${bags}`;
  return `All salt used${bags}`;
}
function truckStatus(n, salter) {
  const td = UI.truckData || { runs: [], flags: [] };
  const runs = td.runs.filter(r => r.truck === n), last = runs[0], openFlag = td.flags.find(f => f.truck === n && !f.cleared_at);
  const live = last && !last.ended && Date.now() - new Date(last.started) < 24 * 3600e3;
  let cls = "idle", st = "No shifts yet";
  if (openFlag) { cls = "paused"; st = `Paused · ${esc(openFlag.crew)} has it${openFlag.note ? ` · salt: ${esc(openFlag.note)}` : ""}`; }
  else if (live) { cls = "use"; st = `In use · ${esc(last.crew)} since ${hm(last.started)}`; }
  else if ((UI.truckFull || {})[n]) { const fu = UI.truckFull[n]; cls = "empty"; st = `Full · filled ${md(fu.ts)} ${hm(fu.ts)}${fu.kind === "bags" && fu.bags ? ` · ${fu.bags} bags` : ""}`; }
  else if (openFlag) { cls = "paused"; st = `Paused · ${esc(openFlag.crew)} has it${openFlag.note ? ` · salt: ${esc(openFlag.note)}` : ""}`; }
  else if (last && salter) { cls = "idle"; st = "Empty"; }
  else if (last) { const lb = (last.fills || []).filter(x => x.kind === "left_bags").pop(); cls = lb ? "paused" : "idle"; st = lb ? `${esc(lb.note || (lb.bags + " bags"))} on truck` : "Empty"; }
  const who = last ? `Last used by <b>${esc(last.crew)}</b> · ${md(last.started)} ${hm(last.started)}` : "";
  return { cls, st, who, runs, openFlag };
}
function viewTrucks() {
  if (!UI.truckData) loadTruckPage();
  const card = ([n, d], salter) => { const s = truckStatus(n, salter);
    return `<button class="truckcard" data-truckpage="${n}"><div class="tc-top"><b>${n} - ${esc(truckParts(d)[0])}</b></div>${truckParts(d)[1] ? `<div class="small salter">${esc(truckParts(d)[1])}</div>` : ""}<div class="tc-stat"><span class="tstat ${s.cls}">${s.st}</span></div>${s.who ? `<div class="small">${s.who}</div>` : ""}</button>`; };
  return `<section class="panel"><h2>Trucks</h2><div class="muted small">Tap a truck to see who used it and what happened at clock-out.${UI.truckData ? "" : " Loading…"}</div></section>
    <section class="panel"><h2>Plow / Salt Trucks</h2><div class="truckcards">${SALT_TRUCKS.map(t => card(t, true)).join("")}</div></section>
    <section class="panel"><h2>Shovel Trucks</h2><div class="truckcards">${SHOVEL_TRUCKS.map(t => card(t, false)).join("")}</div></section>`;
}
// Owner fills a truck ahead of time: logs a Salt fill-up under the owner and marks the truck Full until a shift uses it.
function markFull(n, salter) {
  const save = (kind, bags, yard) => { const id = uuid(), ts = nowIso();
    rpc("truck_fill", { id, truck: n, kind, bags, yard, ts }, "truck_flag").then(() => { UI.truckFull = { ...(UI.truckFull || {}), [n]: { id, crew: AUTH.name, kind, bags, yard, ts } }; document.getElementById("modal").innerHTML = ""; toast(`Truck ${n} marked full`); render(); loadTruckFull(); })
      .catch(e => toast(e.code === "network" ? "No connection. Try again." : "Couldn't save (" + e.code + ")")); };
  if (salter) modal(`<h2>Truck ${esc(n)} · fill sander</h2><div class="muted small" style="margin-top:-8px">From which Storage Facility?</div>
    <div class="locs">${YARDS_BULK.map(l => `<button class="btn salt huge" data-mfloc="${l}">${l}</button>`).join("")}</div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => { const l = x.closest("[data-mfloc]"); if (l) save("bulk", null, l.dataset.mfloc); });
  else { modal(`<h2>Truck ${esc(n)} · fill bags</h2>
    <label class="f" for="mf-count">1. How many bags?<select id="mf-count"><option value="">Select…</option>${Array.from({ length: 50 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("")}</select></label>
    <div class="muted small" style="font-weight:600">2. From which Storage Facility?</div>
    <div class="locs small-locs">${YARDS_BAGS.map(l => `<button class="btn walk" data-mfbag="${l}">${l}</button>`).join("")}</div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => { const l = x.closest("[data-mfbag]"); if (!l) return; const c = +document.getElementById("mf-count").value; if (!c) { toast("Pick how many bags first"); return; } save("bags", c, l.dataset.mfbag); }); }
}
function openTruckPage(n) {
  const salter = SALT_TRUCKS.some(t => t[0] === n), info = (SALT_TRUCKS.concat(SHOVEL_TRUCKS).find(t => t[0] === n) || [n, ""])[1];
  const td = UI.truckData || { runs: [], flags: [] }, s = truckStatus(n, salter);
  const rows = s.runs.slice(0, 25).map(r => `<div class="shiftrow" style="text-align:left"><div><b>${esc(r.crew)}</b> · ${md(r.started)} · ${hm(r.started)}–${r.ended ? hm(r.ended) : "now"}</div><div class="small">${salter ? runOutcome(r, td.flags) : !r.ended ? "On the clock now" : (r.fills || []).some(x => x.kind === "left_bags") ? `${esc((r.fills || []).filter(x => x.kind === "left_bags").pop().note || "Bags")} on truck` : "No bags left on truck"}</div></div>`).join("");
  modal(`<h2>${esc(n)} - ${esc(truckParts(info)[0])}</h2>${truckParts(info)[1] ? `<div class="small" style="margin-top:-8px;font-weight:800">${esc(truckParts(info)[1])}</div>` : ""}
    <div><span class="tstat ${s.cls}">${s.st}</span></div>
    ${s.openFlag ? `<button class="btn ghost block" id="tp-empty">Paused shift details</button>` : ""}
    ${(UI.truckFull || {})[n] ? `<button class="btn ghost block" id="tp-unfill">Undo "full" (remove that fill-up)</button>` : UI.fullReady ? `<button class="btn ${salter ? "salt" : "walk"} block" id="tp-fill">Mark full (I filled it)</button>` : ""}
    <h3 style="margin:4px 0 0">Recent shifts</h3>
    ${rows ? `<div class="shiftlist">${rows}</div>` : `<p class="muted" style="margin:0">Nobody has picked this truck at clock-in yet.</p>`}
    <button class="btn ghost block" id="cancel">Close</button>`, x => {
      if (x.id === "tp-fill") { markFull(n, salter); return; }
      if (x.id === "tp-unfill") { const fu = UI.truckFull[n]; rpc("fill_delete", { id: fu.id }).then(() => { delete UI.truckFull[n]; toast(`Truck ${n} fill-up removed`); document.getElementById("modal").innerHTML = ""; render(); loadTruckFull(); }).catch(e => toast(e.code === "network" ? "No connection. Try again." : "Couldn't undo (" + e.code + ")")); return; }
      if (x.id === "tp-empty" && s.openFlag) { const f = (UI.trucks || []).find(t => t.id === s.openFlag.id) || s.openFlag; openPausedOwner(f); }
    });
}
// Paused shift: the clock stops (the shift is ended for hours), the truck and its salt stay with the driver,
// and Resume starts a new clock-in in the same truck. Salt questions only come at a real End.
function openPause() {
  if (!DATA.run || DATA.run.paused_at) return;
  const go = tr => { modal(`<h2>Pause your shift</h2>
    <p style="margin:0;font-weight:600">Your clock stops now. Truck ${esc(tr)} and the salt in it stay with you. Tap <b>Resume</b> on Home when you head back out. It stays one shift and one log.</p>
    <div class="notewrap"><label class="f" for="pz-note">About how much salt is in the truck? (optional)<textarea id="pz-note" rows="2" placeholder="e.g. full, 3/4"></textarea></label>
    <button class="btn walk block huge" id="pz-done">Pause shift</button></div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, x => {
      if (x.id !== "pz-done" || !DATA.run) return;
      const n = document.getElementById("pz-note").value.trim(), rid = DATA.run.id, ts = nowIso();
      document.getElementById("modal").innerHTML = "";
      send("run_pause", { id: rid, ts });
      send("truck_add", { id: uuid(), truck: tr, note: n, run_id: rid, ts });
      if (AUTH) rpc("clear", { session: AUTH.session }, "crew_pos").catch(() => {}); UI.posSent = null;
      UI.here = null; LS.del("here"); UI.tab = "home"; LS.set("tab", "home"); render(); toTop(); toast("Shift paused");
    }); };
  const rt = DATA.run.truck;
  if (rt && rt !== "none") go(rt);
  else askTruck(tr => { if (!tr || tr === "none") { toast("Pick the truck you're keeping"); return; } if (DATA.run) send("run_truck", { id: DATA.run.id, truck: tr }); go(tr); }, "Which truck are you keeping?");
}
function resumeShift(quiet) {
  const r = DATA && DATA.run; if (!r || !r.paused_at) return;
  const ts = nowIso();
  send("run_resume", { id: r.id, ts });
  (UI.trucks || []).filter(f => f.run_id === r.id).forEach(f => send("truck_clear", { id: f.id, ts }));
  startGps(); render(); if (quiet !== true) toast(`Back on the clock${r.truck && r.truck !== "none" ? ` · truck ${r.truck}` : ""}`);
}
// Owner: a driver's paused shift (truck kept with salt). Clearing is for cleanup, such as a truck that got emptied.
function openPausedOwner(f) {
  modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">Paused shift</div><h2 style="margin-top:-8px">Truck ${esc(f.truck)} · ${esc(f.crew)}</h2>
    <div class="muted small" style="margin-top:-8px">Paused ${md(f.ts)} ${hm(f.ts)}${f.note ? ` · salt in truck: ${esc(f.note)}` : ""}</div>
    <p style="margin:0">${esc(f.crew)} resumes this shift from their Home screen. Clear it only if the truck was emptied or the shift won't be resumed.</p>
    <button class="btn bad block" id="pz-clear">Clear paused shift</button>
    <button class="btn ghost block" id="cancel">Close</button>`, (x, close) => {
      if (x.id === "pz-clear") { document.getElementById("modal").innerHTML = ""; send("truck_clear", { id: f.id, ts: nowIso() }); toast("Cleared"); if (UI.tab === "trucks") loadTruckPage(); } });
}
function truckPanels(owner) {
  const all = UI.trucks || [], me = AUTH.name.trim().toLowerCase();
  const others = owner ? all.filter(t => t.crew.trim().toLowerCase() !== me) : [];
  const ownerBox = owner && others.length ? `<section class="panel"><h2>Paused shifts</h2><div class="muted small">Off the clock, truck kept with salt in it.</div><div class="shiftlist">${others.map(t => `<button class="shiftrow onclock-row" data-tkflag="${esc(t.id)}"><div><b>${esc(t.crew)}</b> · Truck ${esc(t.truck)}</div><div class="small">Paused ${md(t.ts)} ${hm(t.ts)} · ${dur(Date.now() - new Date(t.ts))} ago${t.note ? ` · salt: ${esc(t.note)}` : ""}</div></button>`).join("")}</div></section>` : "";
  return { myBox: "", ownerBox };
}
function confirmUncheck(pid, part) {
  const p = PROPS[pid]; if (!p || !DATA.storm) return; const sid = DATA.storm.id;
  modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">${clearWord(part)}</div><h2 style="margin-top:-8px">Uncheck this?</h2><div class="muted small" style="margin-top:-8px">${esc(p.addr)}</div>
    <p style="margin:0;font-weight:600">Only uncheck if it was checked off by mistake.</p>
    <div class="clgrid"><button class="btn bad huge" id="unc-yes">Yes, uncheck</button><button class="btn ghost huge" id="cancel">Keep checked</button></div>`, (t, close) => {
    if (t.id === "unc-yes") { close(); if (!DATA.storm || DATA.storm.id !== sid) return; send("clear", { storm_id: sid, prop_id: pid, part, checked: false, ts: nowIso() }); toast("Unchecked"); } });
}
function openClearFix(pid, part) {
  const p = PROPS[pid], c = ((DATA.clears || []).find(x => x.prop_id === pid && x.part === part)); if (!p || !c || !DATA.storm) return; const sid = DATA.storm.id;
  modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">${clearWord(part)} · return trip</div><h2 style="margin-top:-8px">Fully cleared now?</h2><div class="muted small" style="margin-top:-8px">${esc(p.addr)}</div>
    <div class="redsoft">✗ Not fully cleared at ${hm(c.ts)} by ${esc(c.crew)}: ${esc(c.note)}</div>
    <p style="margin:0;font-weight:600">${part === "drives" ? "Make sure the whole parking lot is clear." : "Make sure all doors, walks, and the dumpster area are fully cleared."}</p>
    <button class="btn yes block huge" id="fix-yes">Yes, fully cleared now</button>
    <div class="row"><button class="btn ghost" id="fix-uncheck">Uncheck</button><button class="btn ghost" id="cancel">Cancel</button></div>`, (t, close) => {
    if (t.id === "fix-yes") { close(); if (!DATA.storm || DATA.storm.id !== sid) return; if (!DATA.run) send("start_run", { id: uuid(), ts: nowIso() });
      send("clear", { storm_id: sid, prop_id: pid, part, checked: true, note: "", ts: nowIso() }); toast("Checked off · return trip logged"); }
    else if (t.id === "fix-uncheck") confirmUncheck(pid, part); });
}
function openClearCheck(pid, part) {
  const p = PROPS[pid], storm = DATA.storm; if (!p || !storm) return;
  const prev = (DATA.clears || []).find(c => c.prop_id === pid && c.part === part);
  const ask = part === "drives" ? "Make sure the whole parking lot is clear." : "Make sure all doors, walks, and the dumpster area are fully cleared.";
  modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">${clearWord(part)}</div><h2 style="margin-top:-8px">Fully cleared?</h2><div class="muted small" style="margin-top:-8px">${esc(p.addr)}</div>
    <p style="margin:0;font-weight:600">${ask}</p>
    <div class="clgrid"><button class="btn yes huge" id="cl-yes">Yes, fully cleared</button><button class="btn bad huge" id="cl-no">Couldn't fully clear</button></div>
    <button class="btn salt block huge" id="cl-pass">Pass Made</button>
    ${prev && prev.pass ? `<div class="muted small" style="margin-top:-4px">Last pass · ${hm(prev.ts)} · ${esc(prev.crew)}</div>` : ""}
    <div id="cl-note-wrap" class="notewrap" hidden><label class="f" for="cl-note">What couldn't be cleared?<textarea id="cl-note" rows="3" placeholder="e.g. cars parked in back row, dumpster blocked"></textarea></label>
      <button class="btn bad block" id="cl-save">Check Off with Note</button></div>
    ${prev && prev.pass ? `<div class="row"><button class="btn ghost" id="cl-uncheck">Uncheck</button><button class="btn ghost" id="cancel">Cancel</button></div>` : `<button class="btn ghost block" id="cancel">Cancel</button>`}`, (x, close) => {
    const go = (note, pass) => { close(); if (!DATA.storm || DATA.storm.id !== storm.id) return;
      if (!DATA.run) send("start_run", { id: uuid(), ts: nowIso() });
      send("clear", { storm_id: storm.id, prop_id: pid, part, checked: true, note, pass: !!pass, ts: nowIso() }); toast(pass ? "Pass made" : note ? "Checked off with note" : "Checked off"); };
    if (x.id === "cl-yes") go("");
    else if (x.id === "cl-pass") go("", true);
    else if (x.id === "cl-uncheck") { close(); confirmUncheck(pid, part); }
    else if (x.id === "cl-no") { const y = document.getElementById("cl-yes"); y.disabled = true; y.classList.add("dimmed"); x.classList.add("picked"); x.textContent = "✗ Couldn't fully clear";
      document.getElementById("cl-note-wrap").hidden = false; document.getElementById("cl-note").focus(); }
    else if (x.id === "cl-save") { const n = document.getElementById("cl-note").value.trim(); if (!n) { toast("Add a note about what couldn't be cleared"); return; } go(n); }
  });
}
function openQuick(pid, area) {
  const p = PROPS[pid];
  modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">${area === "drives" ? "Parking Lot(s)" : "Walkways"}</div><h2 style="margin-top:-8px">How much?</h2><div class="muted small" style="margin-top:-8px">${esc(p.addr)}</div>
    <div class="qgrid"><button class="btn salt huge" data-q="1">Full</button><button class="btn salt huge" data-q="0.5">Half</button><button class="btn salt huge" data-q="custom">Custom</button></div>
    <div id="custom-wrap" hidden><div class="row"><label class="f" for="q-other">Fraction<input type="number" id="q-other" step="0.05" min="0.05" max="1" placeholder=".3" inputmode="decimal"></label><button class="btn salt" id="q-log" style="align-self:end">Log it</button></div></div>
    <details><summary class="muted small">Add a note</summary><input type="text" id="q-note" placeholder="e.g. back, extra removal time" style="margin-top:8px"></details>
    <button class="btn ghost block" id="cancel">Cancel</button>`, (t, close) => {
    const log = amt => { const note = (document.getElementById("q-note").value || "").trim(); close();
      if (!DATA.run) send("start_run", { id: uuid(), ts: nowIso() });
      send("salt", { id: uuid(), run_id: DATA.run ? DATA.run.id : null, prop_id: p.id, area, amt, note, ts: nowIso() });
      toast(`Logged ${area === "drives" ? "parking lot(s)" : "walkways"} · ${amtWord(amt)}`); };
    const q = t.closest("[data-q]");
    if (q) { if (q.dataset.q === "custom") { document.getElementById("custom-wrap").hidden = false; document.getElementById("q-other").focus(); } else log(+q.dataset.q); return; }
    if (t.id === "q-log") { const v = parseFloat(document.getElementById("q-other").value); if (!(v > 0 && v <= 1)) { toast("Enter a fraction between .05 and 1"); return; } log(v); }
  });
}
function openLogNote(pid) {
  const items = (DATA.entries || []).filter(e => e.prop_id === pid).sort((a, b) => a.ts.localeCompare(b.ts)); if (!items.length) return;
  const last = items[items.length - 1]; const cur = items.map(e => e.note).filter(Boolean).pop() || "";
  modal(`<h2>Note</h2><div class="muted small" style="margin-top:-8px">${esc(propName(pid))}</div>
    <div class="notewrap"><label class="f" for="log-note">Anything to note at this property?<textarea id="log-note" rows="3" placeholder="e.g. extra removal time, came back at 1115">${esc(cur)}</textarea></label>
    <button class="btn salt block" id="log-note-save">Save note</button></div>
    <button class="btn ghost block" id="cancel">Cancel</button>`, (t, close) => {
    if (t.id !== "log-note-save") return;
    const n = document.getElementById("log-note").value.trim(); const tgt = items.filter(e => e.note).pop() || last;
    close(); send("salt_edit", { id: tgt.id, amt: tgt.amt, note: n, ts: tgt.ts }); toast(n ? "Note saved" : "Note removed"); });
  document.getElementById("log-note").focus();
}
function openFillEdit(f, onDone, onCancel) {
  if (/^empty_|^left_bags$/.test(f.kind)) { openEmptyEdit(f, onDone, onCancel); return; }
  if (f.kind !== "bulk" && f.kind !== "bags") { confirmBox("Remove this entry?", `${fillWord(f)} at ${hm(f.ts)}.`, "Remove", () => { send("fill_delete", { id: f.id }); toast("Removed"); if (onDone) onDone("delete"); }); return; }
  const bags = f.kind === "bags"; let yard = f.yard, n = f.bags;
  const yards = bags ? YARDS_BAGS : YARDS_BULK;
  const draw = () => modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">${bags ? "Bags" : "Sander"} · ${md(f.ts)} ${hm(f.ts)}</div><h2>Edit this fill-up</h2>
    ${!bags ? `<label class="f" for="fe-amt">Full or top off?<select id="fe-amt"><option value="Full" ${/^full/i.test(f.note || "") ? "selected" : ""}>Full</option>${YD_OPTS.map(v => `<option value="Top off · ${ydWord(v)}" ${(f.note || "") === "Top off · " + ydWord(v) ? "selected" : ""}>Top off · ${ydWord(v)}</option>`).join("")}${f.note && !/^full$|^top off/i.test(f.note) ? `<option selected value="${esc(f.note)}">${esc(f.note)}</option>` : !f.note ? `<option selected value="">(not set)</option>` : ""}</select></label>` : ""}
    ${bags ? `<label class="f" for="fe-bags">How many bags?<select id="fe-bags">${Array.from({ length: 50 }, (_, i) => i + 1).map(i => `<option value="${i}" ${i === +n ? "selected" : ""}>${i}</option>`).join("")}</select></label>` : ""}
    <div class="muted small" style="font-weight:600">From which Storage Facility?</div>
    <div class="locs small-locs">${yards.map(l => `<button class="btn walk${l === yard ? " picked" : ""}" data-feyard="${l}">${l}</button>`).join("")}</div>
    <hr class="sheetline"><button class="btn yes block" id="fe-save">Save changes</button>
    <div class="row"><button class="btn bad" id="fe-del">Remove fill-up</button><button class="btn ghost" id="${onCancel ? "fe-cancel" : "cancel"}">Cancel</button></div>`, (t, close) => {
      const y = t.closest("[data-feyard]"); if (y) { if (bags) n = document.getElementById("fe-bags").value; else f._amt = document.getElementById("fe-amt").value; yard = y.dataset.feyard; draw(); if (f._amt != null && document.getElementById("fe-amt")) document.getElementById("fe-amt").value = f._amt; return; }
      if (t.id === "fe-cancel") { onCancel(); return; }
      if (t.id === "fe-del") { sureRemove("this fill-up", () => { send("fill_delete", { id: f.id }); toast("Fill-up removed"); if (onDone) onDone("delete"); }, () => openFillEdit(f, onDone, onCancel)); return; }
      if (t.id === "fe-save") { const d = { id: f.id, yard }; if (bags) d.bags = +document.getElementById("fe-bags").value;
        const am = document.getElementById("fe-amt"); delete f._amt;
        close(); send("fill_edit", d); if (am && am.value !== (f.note || "")) { f.note = am.value; d.note = am.value; const lf = (DATA.fills || []).find(x => x.id === f.id); if (lf) lf.note = am.value; OUTBOX.push({ action: "run_fill_note", data: { id: f.id, note: am.value } }); LS.set("outbox", OUTBOX); flush(); }
        toast("Fill-up updated"); if (onDone) onDone("edit", d); }
    });
  draw();
}
// Emptied / left-on-truck entries: saved again with the same id (remove + re-log, in order).
function openEmptyEdit(f, onDone, onCancel) {
  const sander = f.kind === "empty_bulk", left = f.kind === "left_bags"; let yard = f.yard;
  const draw = () => { modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">${left ? "Left on truck · bags" : sander ? "Emptied sander" : "Emptied bags"} · ${md(f.ts)} ${hm(f.ts)}</div><h2>Edit this entry</h2>
    ${!sander && !left ? `<label class="f" for="ee-bags">How many bags?<select id="ee-bags">${Array.from({ length: 50 }, (_, i) => i + 1).map(i => `<option value="${i}" ${i === +f.bags ? "selected" : ""}>${i}</option>`).join("")}</select></label>` : ""}
    ${left ? "" : `<div class="muted small" style="font-weight:600">At which Storage Facility?</div>
    <div class="locs small-locs">${(sander ? YARDS_BULK : YARDS_BAGS).map(l => `<button class="btn walk${l === yard ? " picked" : ""}" data-eeyard="${l}">${l}</button>`).join("")}</div>`}
    ${sander ? `<label class="f" for="ee-yd">How many yards were emptied?${ydSelect("ee-yd", parseFloat(f.note))}</label>` : ""}
    ${left ? `<label class="f" for="ee-note">How many bags are still on the truck?<input type="text" id="ee-note" value="${esc(f.note || "")}"></label>` : ""}
    <hr class="sheetline"><button class="btn yes block" id="ee-save">Save changes</button>
    <div class="row"><button class="btn bad" id="ee-del">Remove entry</button><button class="btn ghost" id="${onCancel ? "ee-cancel" : "cancel"}">Cancel</button></div>`, (t, close) => {
      const y = t.closest("[data-eeyard]"); if (y) { const b = document.getElementById("ee-bags"), n = document.getElementById("ee-note"); if (b) f._b = b.value; if (n) f._n = n.value; yard = y.dataset.eeyard; draw(); return; }
      if (t.id === "ee-cancel") { onCancel(); return; }
      if (t.id === "ee-del") { sureRemove("this entry", () => { send("fill_delete", { id: f.id }); toast("Entry removed"); if (onDone) onDone("delete"); }, () => openEmptyEdit(f, onDone, onCancel)); return; }
      if (t.id === "ee-save") {
        const b = document.getElementById("ee-bags"), n = document.getElementById("ee-note"), yd = document.getElementById("ee-yd");
        const d = { id: f.id, crew: f.crew, kind: f.kind, yard: left ? null : yard, bags: b ? +b.value : null, note: b ? `${b.value} bags` : yd ? (yd.value ? ydWord(yd.value) : "") : n.value.trim(), run_id: f.run_id || null, ts: f.ts };
        if ((sander || left) && !d.note) { toast(left ? "Write how many bags are on the truck" : "Pick how many yards were emptied"); return; }
        delete f._b; delete f._n; close(); send("fill_delete", { id: f.id }); send("empty", d); toast("Entry updated"); if (onDone) onDone("edit", d); }
    });
    const b = document.getElementById("ee-bags"), n = document.getElementById("ee-note"); if (b && f._b) b.value = f._b; if (n && f._n != null) n.value = f._n; };
  draw();
}
function openEdit(e, onDone, onCancel) {
  const p = PROPS[e.prop_id]; let amt = +e.amt; const presets = [[1, "Full"], [0.5, "Half"]];
  const isPreset = presets.some(x => x[0] === amt);
  modal(`<div class="muted small" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">Fix ${e.area === "drives" ? "parking lot(s)" : "walkways"}</div><h2>${esc(p ? p.addr : e.prop_id)}</h2>
    <div class="amts fixamts" style="grid-template-columns:repeat(3,1fr)">${presets.map(([v, l]) => `<button class="amt${amt === v ? " on" : ""}" data-amt="${v}">${l}</button>`).join("")}<button class="amt${isPreset ? "" : " on"}" data-amt="other">Custom</button></div>
    <label class="f" for="amt-other" id="other-wrap" ${isPreset ? "hidden" : ""}>Fraction<input type="number" id="amt-other" step="0.05" min="0.05" max="1" value="${isPreset ? "" : amt}" inputmode="decimal"></label>
    <label class="f" for="note">Note<input type="text" id="note" value="${esc(e.note || "")}"></label>
    <button class="btn yes block" id="save-entry">Save changes</button>
    <div class="row"><button class="btn bad" id="del-entry">Remove entry</button><button class="btn ghost" id="${onCancel ? "edit-cancel" : "cancel"}">Cancel</button></div>`, (t, close) => {
    if (t.id === "edit-cancel") { onCancel(); return; }
    const ab = t.closest("[data-amt]");
    if (ab) { document.querySelectorAll(".amt").forEach(x => x.classList.toggle("on", x === ab)); const o = ab.dataset.amt === "other"; document.getElementById("other-wrap").hidden = !o; if (!o) amt = +ab.dataset.amt; return; }
    if (t.id === "del-entry") { sureRemove("this entry", () => { send("salt_delete", { id: e.id }); toast("Entry removed"); if (onDone) onDone("delete"); }, () => openEdit(e, onDone, onCancel)); return; }
    if (t.id === "save-entry") {
      if (!document.getElementById("other-wrap").hidden) { const v = parseFloat(document.getElementById("amt-other").value); if (!(v > 0 && v <= 1)) { toast("Enter a fraction between .05 and 1"); return; } amt = v; }
      const nd = { id: e.id, amt, note: document.getElementById("note").value.trim(), ts: e.ts }; close(); send("salt_edit", nd); toast("Entry updated"); if (onDone) onDone("edit", nd);
    }
  });
}
function logFill(kind, bags, yard, note) {
  if (!DATA.run) send("start_run", { id: uuid(), ts: nowIso() });
  const id = uuid();
  send("fill", { id, kind, bags: bags || null, yard, run_id: DATA.run ? DATA.run.id : null, ts: nowIso() });
  if (note) { const f = (DATA.fills || []).find(x => x.id === id); if (f) f.note = note; OUTBOX.push({ action: "run_fill_note", data: { id, note } }); LS.set("outbox", OUTBOX); flush(); }
  toast(kind === "bulk" ? `Logged sander${note ? " · " + note.toLowerCase() : ""} · ${yard}` : `Logged ${bags} bags · ${yard}`);
}
async function signIn() {
  const name = document.getElementById("login-name").value.trim(), pin = document.getElementById("login-pin").value.trim();
  if (!name) { toast("Type your name first"); return; }
  if (!pin) { toast("Enter your PIN"); return; }
  const btn = document.getElementById("login"); btn.disabled = true; btn.textContent = "Signing in…";
  AUTH = { name, pin, session: uuid() };
  try {
    const r = await rpc("login", { session: AUTH.session }); AUTH.role = r.role;
    DATA = await rpc("state", { session: AUTH.session });
    LS.set("auth", AUTH); LS.set("data", DATA); LS.set("lastName", name);
    UI.tab = "home"; LS.set("tab", "home"); UI.here = null; UI.report = null; UI.mine = null; UI.ownerData = null; LS.del("here"); buildRoutes(); render(); startGps(); loadMaps();
  } catch (e) {
    AUTH = null; btn.disabled = false; btn.textContent = "Sign in";
    toast(e.code === "bad_pin" ? "That PIN isn't right." : e.code === "network" ? "No signal. Try again when you have service." : e.code === "config" ? "The app isn't connected to its database yet." : "Couldn't sign in (" + e.code + ").");
  }
}
function signOutLocal(msg) { AUTH = null; DATA = null; OUTBOX = []; LS.del("auth"); LS.del("data"); LS.set("outbox", []); LS.del("here"); UI.here = null; UI.report = null; UI.openLog = null; UI.dirProp = null; UI.ownerData = null; UI.mine = null; UI.myFrom = null; render(); setOnline(UI.online); if (msg) toast(msg); }
async function geocodeMissing(btn) {
  const missing = allProps().filter(p => p.lat == null); if (!missing.length) { toast("Every property already has a location."); return; }
  btn.disabled = true; let found = 0;
  for (let i = 0; i < missing.length; i++) {
    const p = missing[i]; btn.textContent = `Looking up ${i + 1} of ${missing.length}…`;
    const q = p.addr.replace(/Smtihfield/i, "Smithfield").replace(/\bGW\b/, "George Washington Hwy");
    try {
      const r = await fetch("https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=" + encodeURIComponent(q + (/RI\b|MA\b/.test(q) ? "" : ", RI")));
      const j = await r.json();
      if (j[0]) { await rpc("set_coords", { prop_id: p.id, lat: +j[0].lat, lng: +j[0].lon }); found++; }
    } catch (e) {}
    await new Promise(res => setTimeout(res, 1100)); // free lookup service allows 1 per second
  }
  toast(`Found ${found} of ${missing.length}. Save the rest on site.`); await refresh();
}

// ---------- events ----------
function signOutTap() {
  if (DATA && DATA.run) { UI.tab = "home"; LS.set("tab", "home"); UI.report = null; render(); toTop();
    modal(`<h2>Clock out first</h2><p class="muted" style="margin:0">You're still on the clock. Tap End before signing out.</p><button class="btn salt block" id="cancel">OK</button>`, () => {});
    const e = document.getElementById("finish"); if (e) { e.classList.add("pulse"); setTimeout(() => e.classList.remove("pulse"), 3200); } return; }
  confirmBox("Sign out?", "You'll need your name and PIN to sign back in.", "Sign out", async () => {
    try { await rpc("logout", { session: AUTH.session }); } catch (e) {}
    signOutLocal();
  });
}
// No accidental zoom: block pinch-zoom everywhere except an open site map (iOS ignores user-scalable=no).
const inSiteMap = t => !!(t && t.closest && t.closest(".mapview:not(.sheetview)"));
["gesturestart", "gesturechange"].forEach(n => document.addEventListener(n, ev => { if (!inSiteMap(ev.target)) ev.preventDefault(); }, { passive: false }));
document.addEventListener("touchmove", ev => { if (ev.touches.length > 1 && !inSiteMap(ev.target)) ev.preventDefault(); }, { passive: false });
// THM logo goes to Home. The menu button (top right) opens the same pages as the bottom bar, then Sign out.
function goTab(t) { const b = document.getElementById("tab-" + t); if (b && !document.querySelector(".tabs").hidden) b.click(); }
document.getElementById("logo-home").addEventListener("click", () => { closeMenu(); goTab("home"); });
function closeMenu() { const m = document.getElementById("page-menu"); m.hidden = true; const b = document.getElementById("menu-btn"); if (b) b.setAttribute("aria-expanded", "false"); }
document.getElementById("who-bar").addEventListener("click", ev => {
  const btn = ev.target.closest("#menu-btn"); if (!btn) return;
  ev.stopPropagation();
  const m = document.getElementById("page-menu"), tabs = document.querySelector(".tabs");
  if (!m.hidden) { closeMenu(); return; }
  m.innerHTML = [...tabs.querySelectorAll("button[data-tab]")].filter(b => !b.hidden || (AUTH && AUTH.role === "owner" && (b.dataset.tab === "logs" || b.dataset.tab === "crew" || b.dataset.tab === "trucks"))).map(b => `<button role="menuitem" data-go="${b.dataset.tab}"${b.dataset.tab === UI.tab ? ' aria-current="page"' : ""}>${esc(b.textContent)}</button>`).join("")
    + `<hr><button role="menuitem" class="signout" data-act="logout">Sign out</button>`;
  m.hidden = false; btn.setAttribute("aria-expanded", "true");
});
document.getElementById("page-menu").addEventListener("click", ev => {
  const b = ev.target.closest("[data-go],[data-act]"); if (!b) return;
  closeMenu();
  if (b.dataset.act === "logout") signOutTap(); else goTab(b.dataset.go);
});
document.addEventListener("click", ev => { if (!ev.target.closest("#page-menu")) closeMenu(); });
document.addEventListener("keydown", ev => { if (ev.key === "Escape") closeMenu(); });
document.querySelector(".tabs").addEventListener("click", ev => { const b = ev.target.closest("[data-tab]"); if (!b) return; UI.tab = b.dataset.tab; LS.set("tab", UI.tab); if (UI.tab === "logs") UI.ownerData = UI.ownerData; render(); toTop(); if (UI.tab === "logs") loadOwnerData().then(render); if (UI.tab === "mine") { UI.mineErr = false; loadMine().then(render); } });
const app = document.getElementById("app");
app.addEventListener("keydown", ev => { if (ev.key === "Enter" && (ev.target.id === "login-name" || ev.target.id === "login-pin")) signIn(); });
app.addEventListener("change", ev => {
  const t = ev.target;
  if (t.id === "pick-prop") { if (t.value) arriveAt(t.value); else { UI.here = null; UI.hereAuto = false; LS.del("here"); LS.set("hereAuto", false); render(); } return; }
  if (t.id === "dir-prop") { UI.dirProp = t.value || null; render(); return; }
  if (t.id === "my-from" || t.id === "my-to") { UI[t.id === "my-from" ? "myFrom" : "myTo"] = t.value; UI.mine = null; UI.mineErr = false; render(); return; }
  if (t.id === "from" || t.id === "to") { UI[t.id] = t.value; UI.ownerData = null; render(); return; }
  if (t.dataset.clear) {
    if (!DATA.storm) return;
    if (!t.checked) { t.checked = true; confirmUncheck(t.dataset.clear, t.dataset.part); return; }
    t.checked = false; openClearCheck(t.dataset.clear, t.dataset.part);
  }
});
app.addEventListener("toggle", ev => { const d = ev.target; if (d.dataset && d.dataset.log) { if (d.open) UI.openLog = d.dataset.log; else if (UI.openLog === d.dataset.log) UI.openLog = null; } }, true);
app.addEventListener("pointerdown", ev => { const b = ev.target.closest(".btn,.tile"); if (!b) return; b.classList.add("pressed"); if (navigator.vibrate && b.closest(".shift,.tiles")) navigator.vibrate(15); setTimeout(() => b.classList.remove("pressed"), 160); });
app.addEventListener("click", ev => {
  const cr = ev.target.closest("[data-crew]"); if (cr) { openCrewHistory(cr.dataset.crew); return; }
  if (ev.target.closest("#my-shifts")) { openMyShifts(); return; }
  if (ev.target.id === "my-week") { [UI.myFrom, UI.myTo] = weekRange(); UI.mine = null; UI.mineErr = false; render(); return; }
  const t = ev.target.closest("button"); if (!t) return;
  if (t.id === "login") { signIn(); return; }
  if (t.dataset.salted) { openQuick(UI.here, t.dataset.salted); return; }
  if (t.dataset.clearpass) { openClearCheck(t.dataset.clearpass, t.dataset.part); return; }
  if (t.dataset.clearfix) { openClearFix(t.dataset.clearfix, t.dataset.part); return; }
  if (t.dataset.sitemap) { openSiteMap(t.dataset.sitemap); return; }
  if (t.dataset.mapup) { pickSiteMap(t.dataset.mapup); return; }
  if (t.dataset.maprm) { const id = t.dataset.maprm; confirmBox("Remove this site map?", "Crews will no longer see it.", "Remove", () => rpc("remove", { prop_id: id }, "site_map").then(() => { UI.maps = (UI.maps || []).filter(x => x !== id); LS.set("maps", UI.maps); toast("Site map removed"); render(); }).catch(() => toast("Couldn't remove. Check your signal."))); return; }
  if (t.closest && t.closest("[data-maps]")) { openMaps(t.closest("[data-maps]").dataset.maps); return; }
  if (t.dataset.rentry && UI.report) { const R = UI.report, e = (R.entries || []).find(x => x.id === t.dataset.rentry); if (!e) return;
    openEdit(e, (act, d) => { if (act === "delete") R.entries = R.entries.filter(x => x.id !== e.id); else Object.assign(e, d); render(); }); return; }
  if (t.dataset.rfill && UI.report) { const R = UI.report, f = (R.fills || []).find(x => x.id === t.dataset.rfill); if (!f) return;
    openFillEdit(f, (act, d) => { if (act === "delete") R.fills = R.fills.filter(x => x.id !== f.id); else { if (d.yard) f.yard = d.yard; if (d.bags != null) f.bags = d.bags; if (d.note != null) f.note = d.note; } render(); }); return; }
  if (t.dataset.lognote) { openLogNote(t.dataset.lognote); return; }
  if (t.dataset.entry) { const e = DATA.entries.find(a => a.id === t.dataset.entry) || (UI.propSalt || []).find(a => a.id === t.dataset.entry && (a.crew || "").trim().toLowerCase() === AUTH.name.trim().toLowerCase()); if (e) openEdit(e, () => loadPropSalt(UI.here)); return; }
  if (t.id === "finish") { openEndShift(); return; }
  if (t.id === "my-today" && DATA.run) { openShiftLog(AUTH.name, DATA.run.id, true); return; }
  if (t.dataset && t.dataset.truckpage) { openTruckPage(t.dataset.truckpage); return; }
  if (t.dataset && t.dataset.tkflag) { const f = (UI.trucks || []).find(x => x.id === t.dataset.tkflag); if (f) openPausedOwner(f); return; }
  { const ml = ev.target.closest("[data-maplink]"); if (ml) { window.open(ml.dataset.maplink, "_blank"); return; } }
  if (t.dataset && t.dataset.onclock) { openShiftLog(t.dataset.oncrew, t.dataset.onclock, false, () => document.getElementById("modal").innerHTML = ""); return; }
  if (t.id === "new-run") { UI.report = null; render(); return; }
  if (t.id === "start-run") { if (DATA.run) return; askTruck(tr => { if (DATA.run) return; const id = uuid(); UI.truckAsked = id; send("start_run", { id, ts: nowIso() }); send("run_truck", { id, truck: tr }); startGps(); render(); toast(`You're on the clock · truck ${tr}`); }); return; }
  if (t.id === "pause-run") { openPause(); return; }
  if (t.id === "resume-run") { resumeShift(); return; }
  if (t.id === "change-truck") { askTruck(null, noTruck(DATA.run || {}) ? "Which truck are you using?" : "Switch truck", noTruck(DATA.run || {})); return; }
  if (t.dataset.go) { setTimeout(() => { UI.tab = t.dataset.go; LS.set("tab", UI.tab); render(); toTop(); }, 140); return; }
  if (t.id === "save-spot") {
    const pos = UI.gps.pos; if (!pos) { toast("Waiting for GPS. Make sure location is allowed."); startGps(); return; }
    rpc("set_coords", { prop_id: UI.here, lat: pos.lat, lng: pos.lng }).then(() => { toast("Location saved for this property"); refresh(); }).catch(() => toast("Couldn't save the location. Try again with signal."));
    return;
  }
  if (t.id === "dl-range") { exportXlsx(UI.ownerData); return; }
  if (t.id === "all-feed") { UI.allFeed = true; render(); return; }
  if (t.dataset && t.dataset.sheetview) { openSheetView(t.dataset.sheetview); return; }
  if (t.id === "geocode") { geocodeMissing(t); return; }
  if (t.id === "storm-start") { const n = document.getElementById("storm-name").value.trim();
    rpc("storm_start", { name: n }).then(() => { toast("Storm started. Crews can see the checklist now."); refresh(); }).catch(() => toast("Couldn't start the storm. Check your signal.")); return; }
  if (t.id === "storm-end") { confirmBox("End this storm?", "Its checklist is saved under Past storms, and a fresh one is ready for the next storm.", "End storm",
    () => rpc("storm_end", {}).then(() => { toast("Storm ended"); refresh(); }).catch(() => toast("Couldn't end the storm. Check your signal."))); return; }
  if (t.dataset.fill === "bulk") {
    const pickYard = note => modal(`<h2>Sander · ${esc(note)}</h2><div class="muted small" style="margin-top:-8px">From which Storage Facility?</div>
      <div class="locs">${YARDS_BULK.map(l => `<button class="btn salt huge" data-loc="${l}">${l}</button>`).join("")}</div>
      <button class="btn ghost block" id="cancel">Cancel</button>`, (x, close) => { const l = x.closest("[data-loc]"); if (l) { close(); logFill("bulk", null, l.dataset.loc, note); } });
    const topOff = () => modal(`<h2>Sander · Top off</h2>
      <label class="f" for="to-yd">About how many yards?${ydSelect("to-yd")}</label>
      <button class="btn salt block huge" id="to-next">Next</button>
      <button class="btn ghost block" id="cancel">Cancel</button>`, x => { if (x.id !== "to-next") return; const v = document.getElementById("to-yd").value; if (!v) { toast("Pick about how many yards"); return; } pickYard(`Top off · ${ydWord(v)}`); });
    modal(`<h2>Fill sander</h2><div class="muted small" style="margin-top:-8px">Did you fill it all the way or top it off?</div>
      <div class="clgrid"><button class="btn salt huge" id="fs-full">Full</button><button class="btn walk huge" id="fs-top">Top off</button></div>
      <button class="btn ghost block" id="cancel">Cancel</button>`, x => { if (x.id === "fs-full") pickYard("Full"); else if (x.id === "fs-top") topOff(); });
    return;
  }
  if (t.dataset.fill === "bags") {
    modal(`<h2>Bags</h2>
      <label class="f" for="bag-count">1. How many bags?<select id="bag-count"><option value="">Select…</option>${Array.from({ length: 50 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join("")}</select></label>
      <div class="muted small" style="font-weight:600" id="yard-h">2. From which Storage Facility? <span id="yard-hint">(pick the number of bags first)</span></div>
      <div class="locs small-locs">${YARDS_BAGS.map(l => `<button class="btn walk" data-bagloc="${l}" disabled>${l}</button>`).join("")}</div>
      <button class="btn ghost block" id="cancel">Cancel</button>`, (x, close) => {
      const bl = x.closest("[data-bagloc]"); if (!bl) return;
      const n = +document.getElementById("bag-count").value; if (!n) { toast("Pick how many bags first"); return; }
      close(); logFill("bags", n, bl.dataset.bagloc);
    });
    document.getElementById("bag-count").onchange = ev => { const on = !!ev.target.value;
      document.querySelectorAll("[data-bagloc]").forEach(b => b.disabled = !on); document.getElementById("yard-hint").hidden = on; };
    return;
  }
  if (t.dataset.fillfix) { const x = DATA.fills.find(f => f.id === t.dataset.fillfix); if (!x) return;
    openFillEdit(x); }
});

// ---------- start ----------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
render();
if (AUTH) { startGps(); flush(); }
