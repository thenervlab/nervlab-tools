"use strict";
{
const $ = s => document.querySelector(s);
const K = "nervlab-inventory-v1";
const store = (() => { try { return JSON.parse(localStorage.getItem(K)) || {}; } catch { return {}; } })();
store.log ||= []; store.seen ||= {};
const persist = () => { try { localStorage.setItem(K, JSON.stringify(store)); } catch {} };

let cfg = null;
const item = { photos: [], barcodes: [], dirty: new Set(), readSeq: 0, lookupSeq: 0, confirmNoCat: false };

/* ---------- api ---------- */
async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: { "x-passcode": S.pass(), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Error ${res.status}`); e.status = res.status; throw e; }
  return data;
}
const show = (id, on) => { $(id).hidden = !on; };
const msg = (id, text, err) => { const m = $(id); m.textContent = text || ""; m.classList.toggle("err", !!err); };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const fillSelect = (sel, opts, val) => { sel.replaceChildren(...opts.map(o => new Option(o, o))); if (val && opts.includes(val)) sel.value = val; };

/* ---------- sign in ---------- */
// Signing in happens on the hub; this page only checks it is still good.
const S = window.NervSession;
async function boot() {
  if (!S.pass()) { S.toHub(); return; }
  msg("#bootMsg", "Loading\u2026");
  try { cfg = await api("/api/inventory/config"); }
  catch (e) {
    if (e.status === 401) { S.clear(); S.toHub("changed"); return; }
    msg("#bootMsg", e.message, true); return;
  }
  msg("#bootMsg", "");
  $("#who").hidden = false; $("#who").textContent = "Sign out";
  setupOptions();
  if (store.name && store.loc && cfg.locations.some(l => l.id === store.loc.id)) startItem(); else openStart();
  renderLog();
}
$("#who").onclick = () => { S.clear(); location.href = "/"; };

function setupOptions() {
  fillSelect($("#fCatg"), cfg.categories.length ? cfg.categories : [cfg.defaults.category], cfg.defaults.category);
  fillSelect($("#fChem"), cfg.chem.length ? cfg.chem : ["Required", "Not needed"], "Required");
  $("#vendors").replaceChildren(...cfg.vendors.map(v => new Option(v)));
  if (cfg.missing.length) msg("#startMsg", `Database is missing: ${cfg.missing.join(", ")}`, true);
}

/* ---------- batch ---------- */
let pickedLoc = null;
function openStart() {
  show("#start", true); show("#item", false); show("#batch", false);
  pickedLoc = store.loc || null;
  $("#tag").value = store.tag ?? cfg.defaults.tag;
  $("#fWho").value = store.name || "";
  $("#locSearch").value = "";
  renderLocs();
  if (cfg.locError) msg("#startMsg", cfg.locError, true);
}
function renderLocs() {
  const q = $("#locSearch").value.trim().toLowerCase();
  const list = cfg.locations.filter(l => l.title.toLowerCase().includes(q)).slice(0, 60);
  $("#locList").replaceChildren(...list.map(l => {
    const b = document.createElement("button"); b.type = "button"; b.role = "option";
    b.textContent = l.title; b.setAttribute("aria-selected", pickedLoc && pickedLoc.id === l.id);
    b.onclick = () => { pickedLoc = l; renderLocs(); };
    return b;
  }));
  if (!list.length) $("#locList").textContent = "No matching locations.";
  canStart();
}
const canStart = () => { $("#startBtn").disabled = !pickedLoc || !$("#fWho").value.trim(); };
$("#fWho").addEventListener("input", canStart);
$("#locSearch").addEventListener("input", renderLocs);
$("#startBtn").onclick = () => { store.loc = pickedLoc; store.tag = $("#tag").value.trim(); store.name = $("#fWho").value.trim(); persist(); startItem(); };
$("#changeBatch").onclick = openStart;

function startItem() {
  show("#start", false); show("#batch", true); show("#item", true); show("#session", true);
  $("#bLoc").textContent = store.loc.title; $("#bTag").textContent = store.tag || "(none)"; $("#bWho").textContent = store.name;
  resetItem();
}

/* ---------- photos ---------- */
async function toCanvas(file, max) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas"); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height); bmp.close && bmp.close();
  return c;
}
let zxReady = null;
function zx() {
  if (!zxReady) zxReady = (async () => {
    const Z = window.ZXingWASM; if (!Z) return null;
    Z.prepareZXingModule({ overrides: { locateFile: (p, pre) => p.endsWith(".wasm") ? "/inventory/vendor/zxing_reader.wasm" : pre + p }, fireImmediately: true });
    return Z;
  })().catch(() => null);
  return zxReady;
}
zx();

function parseGS1(t) { const o = {}; for (const m of t.matchAll(/\((\d{2,4})\)([^()]*)/g)) o[m[1]] = m[2].trim(); return o; }
function gs1Date(s) { if (!/^\d{6}$/.test(s)) return ""; const y = "20" + s.slice(0, 2), mo = s.slice(2, 4), d = s.slice(4); return d === "00" ? `${y}-${mo}` : `${y}-${mo}-${d}`; }

async function decode(canvas) {
  const Z = await zx(); if (!Z) return [];
  try {
    const img = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const r = await Z.readBarcodes(img, { tryHarder: true, textMode: "HRI", maxNumberOfSymbols: 6 });
    return r.filter(x => x.isValid !== false && x.text).map(x => ({ format: x.format, text: x.text.trim() }));
  } catch { return []; }
}

$("#file").addEventListener("change", async e => {
  const file = e.target.files && e.target.files[0]; e.target.value = "";
  if (!file) return;
  if (item.photos.length >= 5) { readMsg("Five photos is the limit for one item."); return; }
  readMsg("Processing photo…", true);
  try {
    const big = await toCanvas(file, 2400);
    const send = await toCanvas(file, 1600);
    const b64 = send.toDataURL("image/jpeg", 0.82).split(",")[1];
    const thumb = (await toCanvas(file, 200)).toDataURL("image/jpeg", 0.7);
    const codes = await decode(big);
    item.photos.push({ b64, thumb, codes });
    applyBarcodes(codes);
    renderPhotos();
    readLabel();
  } catch (er) { readMsg("Couldn't open that photo. Try again."); }
});

function renderPhotos() {
  const box = $("#photos"), add = box.querySelector(".add");
  box.querySelectorAll(".ph").forEach(n => n.remove());
  item.photos.forEach((p, i) => {
    const d = document.createElement("div"); d.className = "ph";
    const im = new Image(); im.src = p.thumb; im.alt = `Photo ${i + 1}`;
    const x = document.createElement("button"); x.type = "button"; x.textContent = "×"; x.setAttribute("aria-label", `Remove photo ${i + 1}`);
    x.onclick = () => { item.photos.splice(i, 1); renderPhotos(); if (item.photos.length) readLabel(); else readMsg(""); };
    d.append(im, x);
    if (p.codes.length) { const t = document.createElement("span"); t.className = "bc"; t.textContent = "barcode"; d.append(t); }
    box.insertBefore(d, add);
  });
  box.classList.toggle("has", item.photos.length > 0);
  $("#addTxt").textContent = item.photos.length ? "Add photo" : "Photograph label";
}
function readMsg(t, busy) { const m = $("#readMsg"); m.textContent = t; m.classList.toggle("busy", !!busy); }

/* ---------- fields ---------- */
const F = { name: "#fName", cat: "#fCat", vendor: "#fVen", category: "#fCatg", chem: "#fChem", url: "#fUrl", lot: "#fLot", expiry: "#fExp", gtin: "#fGtin" };
const val = k => $(F[k]).value.trim();
function setField(k, v, from) {
  if (v === undefined || v === null || v === "") return false;
  if (item.dirty.has(k)) return false;
  const el = $(F[k]);
  if (el.tagName === "SELECT" && ![...el.options].some(o => o.value === v)) return false;
  el.value = v; el.classList.toggle("input-ai", from === "ai");
  return true;
}
for (const [k, sel] of Object.entries(F)) {
  $(sel).addEventListener("input", () => { item.dirty.add(k); $(sel).classList.remove("input-ai"); if (k === "cat" || k === "vendor") autoUrl(); if (k === "cat") scheduleLookup(); refresh(); });
}

function applyBarcodes(codes) {
  for (const c of codes) {
    item.barcodes.push(`${c.format}: ${c.text}`);
    if (c.text.startsWith("(")) {
      const g = parseGS1(c.text);
      setField("gtin", g["01"]); setField("lot", g["10"]); setField("expiry", gs1Date(g["17"] || ""));
      if (g["240"] && setField("cat", g["240"])) scheduleLookup();
    } else if (/^\d{12,14}$/.test(c.text)) setField("gtin", c.text.padStart(14, "0"));
  }
  refresh();
}

async function readLabel() {
  const seq = ++item.readSeq;
  const n = item.photos.length;
  readMsg(`Reading ${n === 1 ? "photo" : n + " photos"}…`, true);
  try {
    const r = await api("/api/inventory/read-label", { images: item.photos.map(p => p.b64), barcodes: item.barcodes, vendors: cfg.vendors });
    if (seq !== item.readSeq) return;
    setField("name", r.item_name, "ai");
    if (setField("cat", r.catalogue_number, "ai")) scheduleLookup(0);
    setField("vendor", r.vendor, "ai");
    setField("lot", r.lot, "ai"); setField("expiry", r.expiry, "ai");
    if (/^\d{8,14}$/.test(r.gtin || "")) setField("gtin", r.gtin.padStart(14, "0"), "ai");
    if (typeof r.is_chemical === "boolean") setField("chem", r.is_chemical ? "Required" : "Not needed", "ai");
    autoUrl();
    const missing = [!val("name") && "name", !val("cat") && "catalogue #"].filter(Boolean);
    readMsg([missing.length ? `Couldn't read the ${missing.join(" or ")} — add a photo showing it, or type it.` : `Read ${n === 1 ? "1 photo" : n + " photos"} (${r.confidence || "?"} confidence). Check the highlighted fields.`, r.note].filter(Boolean).join(" "));
  } catch (e) {
    if (seq === item.readSeq) readMsg(e.message || "Label reading failed — type the details.");
  }
  refresh();
}

/* catalogue lookup: local memory first, then existing inventory rows */
const norm = s => (s || "").toUpperCase().replace(/[\s.]/g, "");
let lookupTimer;
function scheduleLookup(delay = 500) { clearTimeout(lookupTimer); lookupTimer = setTimeout(lookup, delay); }
async function lookup() {
  const cat = val("cat"); const seq = ++item.lookupSeq;
  const box = $("#match");
  if (cat.length < 3) { box.hidden = true; return; }
  const local = store.seen[norm(cat)];
  if (local) fillFrom(local);
  try {
    const { matches } = await api("/api/inventory/lookup?cat=" + encodeURIComponent(cat));
    if (seq !== item.lookupSeq) return;
    const m = matches[0];
    if (!m) { box.hidden = true; return; }
    const exact = norm(m.cat) === norm(cat);
    box.replaceChildren();
    const t = document.createElement("div");
    t.textContent = `${exact ? "Already in inventory" : "Similar in inventory"}: ${m.name} (${m.cat}${m.vendor ? " · " + m.vendor : ""})`;
    box.append(t);
    if (exact) fillFrom({ name: m.name, vendor: m.vendor, url: m.productUrl, category: m.category }, true);
    else {
      const b = document.createElement("button"); b.type = "button"; b.className = "ghost small"; b.textContent = "Use these details";
      b.onclick = () => { fillFrom({ name: m.name, cat: m.cat, vendor: m.vendor, url: m.productUrl, category: m.category }, true, true); box.hidden = true; };
      box.append(b);
    }
    if (/^https:\/\//.test(m.url || "")) { const a = document.createElement("a"); a.href = m.url; a.target = "_blank"; a.rel = "noopener"; a.textContent = " Open"; t.append(a); }
    box.hidden = false;
  } catch { /* lookup is a nicety */ }
}
function fillFrom(src, onlyBlanks, force) {
  if (src.url && !item.dirty.has("url") && (force || !val("url") || item.urlFrom === "auto")) { $("#fUrl").value = src.url; item.urlFrom = "inventory"; }
  for (const k of ["name", "cat", "vendor", "category"]) {
    if (!src[k]) continue;
    if (force) { item.dirty.delete(k); setField(k, src[k]); continue; }
    if (onlyBlanks ? !val(k) : true) setField(k, src[k]);
  }
  refresh();
}

function productUrl(vendor, cat) {
  const v = (vendor || "").toLowerCase(), c = (cat || "").trim();
  if (!c) return "";
  if (/thermo|invitrogen|gibco|life tech|applied bio|pierce|fisher|nunc|ambion|molecular probes/.test(v)) return `https://www.thermofisher.com/order/catalog/product/${encodeURIComponent(c)}`;
  if (/sigma|aldrich|merck|millipore|supelco|roche|calbiochem/.test(v)) { const b = encodeURIComponent(c.replace(/-[0-9.]+[A-Z]{1,3}$/i, "")); return `https://www.sigmaaldrich.com/AU/en/search/${b}?focus=products&page=1&perpage=30&sort=relevance&term=${b}&type=product`; }
  return "";
}
function autoUrl() {
  if (item.dirty.has("url") || item.urlFrom === "inventory") return;
  const u = productUrl(val("vendor"), val("cat"));
  if (u || item.urlFrom === "auto") { $("#fUrl").value = u; item.urlFrom = u ? "auto" : ""; }
}

function notes() {
  return [store.tag, val("lot") && `Lot: ${val("lot")}`, val("expiry") && `Exp: ${val("expiry")}`, val("gtin") && `GTIN: ${val("gtin")}`].filter(Boolean).join(" · ");
}
function refresh() {
  if (!item.dirty.has("notes")) $("#fNotes").value = notes();
  $("#notesReset").hidden = !item.dirty.has("notes");
  const a = $("#openUrl"), u = val("url");
  if (/^https:\/\//.test(u)) { a.href = u; a.removeAttribute("aria-disabled"); } else { a.removeAttribute("href"); a.setAttribute("aria-disabled", "true"); }
  const extra = [val("lot") && "lot", val("expiry") && "expiry", val("gtin") && "GTIN"].filter(Boolean);
  $("#moreHint").textContent = extra.length ? "· " + extra.join(", ") : "· optional";
  const fl = [];
  const exp = val("expiry");
  if (/^\d{4}-\d{2}/.test(exp) && exp.slice(0, 7) < today().slice(0, 7)) fl.push(["Expired", "bad"]);
  $("#flags").replaceChildren(...fl.map(([t, c]) => Object.assign(document.createElement("span"), { className: "flag " + c, textContent: t })));
  item.confirmNoCat = false; $("#saveBtn").textContent = saveLabel();
}
const units = () => Math.max(1, Math.min(50, parseInt($("#fUnits").value, 10) || 1));
const saveLabel = () => units() > 1 ? `Save ${units()} units` : "Save";
$("#fUnits").addEventListener("input", refresh);
$("#fNotes").addEventListener("input", () => { item.dirty.add("notes"); $("#notesReset").hidden = false; });
$("#notesReset").onclick = () => { item.dirty.delete("notes"); refresh(); };
$("#uMinus").onclick = () => { $("#fUnits").value = Math.max(1, units() - 1); refresh(); };
$("#uPlus").onclick = () => { $("#fUnits").value = Math.min(50, units() + 1); refresh(); };

function resetItem() {
  item.photos = []; item.barcodes = []; item.urlFrom = ""; item.dirty.clear(); item.readSeq++; item.lookupSeq++;
  for (const k of ["name", "cat", "vendor", "url", "lot", "expiry", "gtin"]) { $(F[k]).value = ""; $(F[k]).classList.remove("input-ai"); }
  $("#fCatg").value = cfg.defaults.category; $("#fChem").value = "Required"; $("#fChem").classList.remove("input-ai"); $("#fUnits").value = 1;
  $("#match").hidden = true; $("#more").open = false;
  renderPhotos(); readMsg("Take a photo of the product name and catalogue number. Add more photos for labels that wrap around.");
  msg("#saveMsg", ""); refresh();
}
$("#clearBtn").onclick = resetItem;

/* ---------- save ---------- */
$("#saveBtn").onclick = async () => {
  const fields = { name: val("name"), cat: val("cat"), vendor: val("vendor"), category: val("category"), chem: val("chem"), url: val("url"), notes: $("#fNotes").value.trim() };
  if (!fields.name) { msg("#saveMsg", "Add the item name first.", true); $("#fName").focus(); return; }
  if (!fields.cat && !item.confirmNoCat) { item.confirmNoCat = true; $("#saveBtn").textContent = "Save without Cat #?"; msg("#saveMsg", "No catalogue number. Tap again to save anyway."); return; }
  const n = units(), photos = item.photos.map(p => p.b64);
  const btn = $("#saveBtn"); btn.disabled = true; $("#clearBtn").disabled = true;
  const entry = { at: Date.now(), name: fields.name, cat: fields.cat, loc: store.loc.title, notes: fields.notes, units: n, links: [], errors: [] };
  for (let i = 0; i < n; i++) {
    msg("#saveMsg", n > 1 ? `Saving ${i + 1} of ${n}…` : "Saving…");
    try {
      const r = await api("/api/inventory/create-item", { fields, locationId: store.loc.id, photos, enteredBy: store.name });
      entry.links.push(r.url);
      if (r.photoErrors && r.photoErrors.length) entry.errors.push("Photos didn't attach: " + r.photoErrors[0]);
      if (r.skipped && r.skipped.length) entry.errors.push("Not set: " + r.skipped.join(", "));
    } catch (e) { entry.errors.push(e.message); break; }
  }
  btn.disabled = false; $("#clearBtn").disabled = false;
  store.log.unshift(entry); store.log = store.log.slice(0, 200);
  if (entry.links.length) {
    if (fields.cat) store.seen[norm(fields.cat)] = { name: fields.name, vendor: fields.vendor, url: fields.url, category: fields.category };
    persist(); renderLog();
    if (entry.links.length === n) { resetItem(); msg("#saveMsg", `Saved ${n > 1 ? n + " units of " : ""}${fields.name}.`); }
    else msg("#saveMsg", `Saved ${entry.links.length} of ${n}. ${entry.errors[0] || ""}`, true);
  } else { persist(); renderLog(); msg("#saveMsg", entry.errors[0] || "Couldn't save.", true); }
};

function renderLog() {
  const ul = $("#log");
  const saved = store.log.reduce((s, e) => s + e.links.length, 0);
  $("#count").textContent = store.log.length ? `${saved} unit${saved === 1 ? "" : "s"} saved` : "";
  $("#clearLog").hidden = !store.log.length;
  if (!store.log.length) { ul.replaceChildren(Object.assign(document.createElement("li"), { className: "sub", textContent: "Nothing saved yet." })); return; }
  ul.replaceChildren(...store.log.slice(0, 50).map(e => {
    const li = document.createElement("li");
    const b = document.createElement("b"); b.textContent = (e.units > 1 ? e.units + " × " : "") + e.name;
    const st = document.createElement("span"); const ok = e.links.length === e.units;
    st.className = "st" + (ok ? "" : " err"); st.textContent = ok ? "Saved" : `${e.links.length}/${e.units} saved`;
    const sub = document.createElement("div"); sub.className = "sub";
    sub.textContent = [e.cat, e.loc, e.notes].filter(Boolean).join(" · ") + (e.errors.length ? " — " + e.errors[0] : "");
    li.append(b, st, sub);
    if (e.links[0] && /^https:\/\//.test(e.links[0])) {
      const a = document.createElement("a"); a.href = e.links[0]; a.target = "_blank"; a.rel = "noopener"; a.className = "sub";
      a.textContent = e.links.length > 1 ? `Open first of ${e.links.length} in Notion` : "Open in Notion"; li.append(a);
    }
    return li;
  }));
}
$("#clearLog").onclick = () => { store.log = []; persist(); renderLog(); };

boot();
}
