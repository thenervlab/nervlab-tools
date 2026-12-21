"use strict";
{
const $ = s => document.querySelector(s);
const K = "nervlab-eln-v1";
const store = (() => { try { return JSON.parse(localStorage.getItem(K)) || {}; } catch { return {}; } })();
const persist = () => { try { localStorage.setItem(K, JSON.stringify(store)); } catch {} };

let cfg = null;
const byName = n => cfg.modules.find(m => m.name === n);

// Modules that nearly always run on the same layout carry it in the library,
// so it arrives filled in rather than being asked for. It is an ordinary chip
// either way - remove it and pick another if this experiment differs.
const startingPlates = name => [...(byName(name)?.defaultPlates || [])];

/* ---------- api ---------- */
async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: { "x-passcode": store.pass || "", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data.error || `Error ${res.status}`);
    e.status = res.status; e.url = data.url;
    throw e;
  }
  return data;
}
const show = (id, on) => { $(id).hidden = !on; };
const msg = (id, text, err) => { const m = $(id); m.textContent = text || ""; m.classList.toggle("err", !!err); };

/* ---------- sign in ---------- */
async function boot() {
  if (!store.pass) { show("#login", true); return; }
  try { cfg = await api("/api/eln/config"); }
  catch (e) {
    if (e.status === 401) { store.pass = ""; persist(); show("#login", true); msg("#loginMsg", "Passcode changed - sign in again.", true); return; }
    show("#login", true); msg("#loginMsg", e.message, true); return;
  }
  show("#login", false); show("#setup", true);
  $("#who").hidden = false; $("#who").textContent = "Sign out";
  $("#lName").replaceChildren(...cfg.owners.map(o => new Option(o, o)));
  if (store.owner && cfg.owners.includes(store.owner)) $("#lName").value = store.owner;
  setMode(store.mode === "canvas" ? "canvas" : "steps", true);
}
$("#loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  store.pass = $("#lPass").value;
  msg("#loginMsg", "Checking\u2026");
  try { cfg = await api("/api/eln/config"); persist(); msg("#loginMsg", ""); boot(); }
  catch (er) { store.pass = ""; msg("#loginMsg", er.status === 401 ? "That passcode isn't right." : er.message, true); }
});
$("#who").onclick = () => { store.pass = ""; persist(); location.reload(); };
$("#lName").addEventListener("change", () => { store.owner = $("#lName").value; persist(); });

/* ---------- mode ---------- */
let mode = "steps";
function setMode(next, quiet) {
  // A chain is a graph with one parent each, so Steps to Canvas carries over.
  // The other way cannot represent a branch, so it refuses rather than
  // quietly throwing one away.
  if (!quiet && next === "steps" && mode === "canvas" && isBranched()) {
    msg("#buildMsg", "This plan branches, which Simple Steps can't show. Remove the branches first, or stay on the canvas.", true);
    return;
  }
  if (!quiet && next === "canvas" && mode === "steps") {
    nodes = stack.map((item, i) => ({
      id: ++seq, name: item.name, plates: [...item.plates],
      parents: i ? [seq - 1] : [], x: 60, y: 30, moved: false,
    }));
    selection = nodes.length ? [nodes.at(-1).id] : [];
  }
  mode = next;
  store.mode = next; persist();
  $("#tSteps").setAttribute("aria-selected", String(next === "steps"));
  $("#tCanvas").setAttribute("aria-selected", String(next === "canvas"));
  show("#pSteps", next === "steps");
  show("#pCanvas", next === "canvas");
  msg("#buildMsg", "");
  render();
}
$("#tSteps").onclick = () => setMode("steps");
$("#tCanvas").onclick = () => setMode("canvas");

/* ---------- pieces shared by both pickers ---------- */
function fillPicker(sel, label) {
  const cats = [...new Set(cfg.modules.map(m => m.category || "Uncategorised"))].sort();
  const groups = cats.map(c => {
    const g = document.createElement("optgroup"); g.label = c;
    for (const m of cfg.modules.filter(x => (x.category || "Uncategorised") === c)) {
      g.append(new Option(m.empty ? `${m.name} (empty)` : m.name, m.name));
    }
    return g;
  });
  sel.replaceChildren(new Option(label, ""), ...groups);
  sel.value = "";
}

function plateControl(item, onChange) {
  const wrap = document.createElement("span");
  wrap.className = "chips";
  item.plates.forEach((fmt, j) => {
    const c = document.createElement("button");
    c.className = "chip"; c.textContent = `${fmt} \u00d7`; c.title = "Remove this table";
    c.onclick = e => { e.stopPropagation(); item.plates.splice(j, 1); onChange(); };
    wrap.append(c);
  });
  const sel = document.createElement("select");
  sel.className = "pickfmt";
  sel.replaceChildren(new Option("+ plate", ""), ...cfg.plateFormats.map(f => new Option(f, f)));
  sel.onclick = e => e.stopPropagation();
  sel.onpointerdown = e => e.stopPropagation();
  sel.onchange = e => { if (e.target.value) { item.plates.push(e.target.value); onChange(); } };
  wrap.append(sel);
  return wrap;
}

// Only repeats are lettered, so an ordinary plan reads as it always did.
function labeller(names) {
  const total = {};
  for (const n of names) total[n] = (total[n] || 0) + 1;
  const seen = {};
  return name => {
    if (total[name] < 2) return name;
    seen[name] = (seen[name] || 0) + 1;
    return `${name} (${String.fromCharCode(64 + seen[name])})`;
  };
}

// Advisory only - the server re-checks, and a missing prerequisite is normal
// because the material may have come from the freezer.
function advise(order) {
  const errors = [], missing = new Map(), next = [];
  const pos = {};
  order.forEach((n, i) => { if (!(n in pos)) pos[n] = i; });
  order.forEach((name, i) => {
    for (const needs of (byName(name)?.follows || [])) {
      if (!(needs in pos)) {
        if (!missing.has(needs)) missing.set(needs, []);
        missing.get(needs).push(name);
      } else if (pos[needs] > i) errors.push(`${name} comes after ${needs}, but is listed before it.`);
    }
  });
  const last = order.at(-1);
  if (last) for (const n of (byName(last)?.comesBefore || [])) if (!(n in pos)) next.push(n);

  const out = errors.map(text => ({ level: "err", text }));
  for (const [absent, dependents] of missing) {
    out.push({ level: "tip", text: `${list(dependents)} usually come${dependents.length > 1 ? "" : "s"} after ${absent}, which isn't in the plan.` });
  }
  if (next.length) out.push({ level: "tip", text: `After ${last}, the usual next step is ${list(next)}.` });

  // Not an error: including a module we have not written up yet is a
  // deliberate thing to do. The built page carries a placeholder stage for it.
  const blank = [...new Set(order.filter(n => byName(n)?.empty))];
  if (blank.length) {
    out.push({ level: "warn", text: `${list(blank)} ${blank.length > 1 ? "have" : "has"} no content in the library yet. `
      + `The plan will hold a numbered placeholder stage to fill in by hand.` });
  }
  return out;
}
const list = xs => xs.length < 2 ? (xs[0] || "") : xs.slice(0, -1).join(", ") + " and " + xs.at(-1);

/* ---------- Simple Steps ---------- */
const stack = [];

function renderSteps() {
  const names = stack.map(s => s.name);
  const label = labeller(names);
  const labels = stack.map(s => label(s.name));
  const host = $("#stack");
  host.replaceChildren();

  stack.forEach((item, i) => {
    const row = document.createElement("div");
    row.className = "step"; row.draggable = true;

    const grip = document.createElement("span"); grip.className = "grip"; grip.textContent = "\u2630";
    const num = document.createElement("span"); num.className = "num"; num.textContent = i + 1;
    const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = labels[i];
    const chips = byName(item.name)?.plates ? plateControl(item, render) : document.createElement("span");

    const up = document.createElement("button");
    up.className = "ghost small"; up.textContent = "\u2191"; up.disabled = i === 0;
    up.onclick = () => { [stack[i - 1], stack[i]] = [stack[i], stack[i - 1]]; render(); };
    const dn = document.createElement("button");
    dn.className = "ghost small"; dn.textContent = "\u2193"; dn.disabled = i === stack.length - 1;
    dn.onclick = () => { [stack[i + 1], stack[i]] = [stack[i], stack[i + 1]]; render(); };
    const rm = document.createElement("button");
    rm.className = "ghost small"; rm.textContent = "\u00d7";
    rm.onclick = () => { stack.splice(i, 1); render(); };

    row.append(grip, num, nm, chips, up, dn, rm);
    row.addEventListener("dragstart", e => { e.dataTransfer.setData("text/plain", i); row.classList.add("drag"); });
    row.addEventListener("dragend", () => row.classList.remove("drag"));
    row.addEventListener("dragover", e => e.preventDefault());
    row.addEventListener("drop", e => {
      e.preventDefault();
      const from = Number(e.dataTransfer.getData("text/plain"));
      if (from !== i) { stack.splice(i, 0, stack.splice(from, 1)[0]); render(); }
    });
    host.append(row);
  });
  fillPicker($("#addA"), stack.length ? "Add another module\u2026" : "Add the first module\u2026");
}
$("#addA").onchange = e => {
  if (!e.target.value) return;
  stack.push({ name: e.target.value, plates: startingPlates(e.target.value) });
  render();
};

/* ---------- Complex Canvas ---------- */
let nodes = [], seq = 0, selection = [];
const GAP_X = 24, GAP_Y = 86, EST_W = 180;
const node = id => nodes.find(n => n.id === id);
const kidsOf = id => nodes.filter(n => n.parents.includes(id));
const isBranched = () =>
  nodes.some(n => n.parents.length > 1) || nodes.some(n => kidsOf(n.id).length > 1);

function addNode(name) {
  nodes.push({ id: ++seq, name, parents: [...selection], plates: startingPlates(name), x: 60, y: 30, moved: false });
  selection = [seq];
  render();
}
$("#addB").onchange = e => { if (e.target.value) addNode(e.target.value); };

function layout() {
  if (!nodes.length) return;
  const depth = new Map(), busy = new Set();
  const d = n => {
    if (depth.has(n.id)) return depth.get(n.id);
    if (busy.has(n.id)) return 0;
    busy.add(n.id);
    const v = n.parents.length ? Math.max(...n.parents.map(p => d(node(p)))) + 1 : 0;
    depth.set(n.id, v);
    return v;
  };
  nodes.forEach(d);

  // Children with more than one parent are left out here: counting a shared
  // child would make both arms centre on it and land in the same place.
  const ownKids = id => nodes.filter(n => n.parents.length === 1 && n.parents[0] === id);
  const cx = new Map();
  let cursor = 0;
  const place = n => {
    if (cx.has(n.id)) return cx.get(n.id);
    const kids = ownKids(n.id);
    let v;
    if (!kids.length) { v = cursor; cursor += EST_W + GAP_X; }
    else { const xs = kids.map(place); v = (Math.min(...xs) + Math.max(...xs)) / 2; }
    cx.set(n.id, v);
    return v;
  };
  nodes.filter(n => !n.parents.length).forEach(place);
  for (let pass = 0; pass < 6; pass++) {
    for (const n of nodes) {
      if (cx.has(n.id)) continue;
      const xs = n.parents.map(p => cx.get(p)).filter(v => v !== undefined);
      if (xs.length && xs.length === n.parents.length) cx.set(n.id, xs.reduce((a, b) => a + b, 0) / xs.length);
    }
  }
  for (const n of nodes) if (!cx.has(n.id)) { cx.set(n.id, cursor); cursor += EST_W + GAP_X; }

  const rows = new Map();
  for (const n of nodes) {
    const k = depth.get(n.id);
    if (!rows.has(k)) rows.set(k, []);
    rows.get(k).push(n);
  }
  for (const row of rows.values()) {
    row.sort((a, b) => cx.get(a.id) - cx.get(b.id));
    for (let i = 1; i < row.length; i++) {
      const least = cx.get(row[i - 1].id) + EST_W + GAP_X;
      if (cx.get(row[i].id) < least) cx.set(row[i].id, least);
    }
  }

  const width = $("#nodes").clientWidth || 700;
  const lo = Math.min(...nodes.map(n => cx.get(n.id))), hi = Math.max(...nodes.map(n => cx.get(n.id)));
  const shift = Math.max(0, width / 2 - (lo + hi) / 2);
  for (const n of nodes) { n.cx = cx.get(n.id) + shift; n.cy = 16 + depth.get(n.id) * GAP_Y; }
  $("#nodes").style.height = ((Math.max(...depth.values()) + 1) * GAP_Y + 40) + "px";
  $("#nodes").style.width = Math.max(width, hi + shift + EST_W) + "px";
}

// Same walk the server does, so the preview and the page agree.
function pageOrder() {
  const out = [], done = new Set();
  const ready = n => n.parents.every(p => done.has(p));
  const go = n => {
    if (done.has(n.id) || !ready(n)) return;
    if (n.parents.length > 1) out.push({ kind: "join", node: n, from: n.parents.map(node) });
    out.push({ kind: "module", node: n });
    done.add(n.id);
    const kids = kidsOf(n.id);
    if (kids.length > 1) {
      out.push({ kind: "split", from: n, into: kids });
      kids.forEach((k, i) => { out.push({ kind: "branch", letter: String.fromCharCode(65 + i), head: k }); go(k); });
    } else kids.forEach(go);
  };
  let before = -1;
  while (done.size !== before && done.size < nodes.length) {
    before = done.size;
    nodes.filter(n => !n.parents.length).forEach(go);
    for (const n of nodes) if (!done.has(n.id) && ready(n)) go(n);
  }
  return { page: out, stuck: nodes.filter(n => !done.has(n.id)) };
}

function renderCanvas() {
  const host = $("#nodes"), svg = $("#edges");
  host.replaceChildren(); svg.replaceChildren();
  layout();

  const { page, stuck } = pageOrder();
  const walk = page.filter(p => p.kind === "module").map(p => p.node);
  const lab = labeller(walk.map(n => n.name));
  const labels = new Map(walk.map(n => [n.id, lab(n.name)]));
  for (const n of stuck) labels.set(n.id, n.name);

  for (const n of nodes) {
    const el = document.createElement("div");
    el.className = "node";
    if (n.parents.length > 1) el.classList.add("merged");
    el.dataset.sel = String(selection.includes(n.id));
    el.onclick = e => {
      if (e.target.classList.contains("x")) return;
      if (e.shiftKey) selection = selection.includes(n.id) ? selection.filter(i => i !== n.id) : [...selection, n.id];
      else selection = [n.id];
      render();
    };
    const nm = document.createElement("span"); nm.textContent = labels.get(n.id) || n.name;
    const x = document.createElement("span"); x.className = "x"; x.textContent = "\u00d7";
    x.onclick = () => {
      for (const c of nodes) if (c.parents.includes(n.id)) c.parents = [...new Set(c.parents.filter(p => p !== n.id).concat(n.parents))];
      nodes = nodes.filter(m => m.id !== n.id);
      selection = selection.filter(i => i !== n.id);
      render();
    };
    el.append(nm);
    if (byName(n.name)?.plates) el.append(plateControl(n, render));
    el.append(x);

    let drag = null;
    el.addEventListener("pointerdown", e => {
      if (e.shiftKey || e.target.classList.contains("x") || ["BUTTON", "SELECT", "OPTION"].includes(e.target.tagName)) return;
      drag = { dx: e.clientX - n.x, dy: e.clientY - n.y };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", e => {
      if (!drag) return;
      n.moved = true;
      n.x = Math.max(4, e.clientX - drag.dx); n.y = Math.max(4, e.clientY - drag.dy);
      el.style.left = n.x + "px"; el.style.top = n.y + "px"; drawEdges();
    });
    el.addEventListener("pointerup", () => { drag = null; });
    host.append(el);
    n._el = el;
  }
  for (const n of nodes) {
    if (!n.moved) { n.x = Math.max(4, (n.cx ?? 60) - n._el.offsetWidth / 2); n.y = n.cy ?? 16; }
    n._el.style.left = n.x + "px"; n._el.style.top = n.y + "px";
  }
  drawEdges();

  fillPicker($("#addB"), nodes.length ? "Add a module\u2026" : "Add the first module\u2026");
  const chosen = selection.map(node).filter(Boolean).map(n => labels.get(n.id) || n.name);
  $("#selHint").textContent =
    !chosen.length ? "Nothing selected \u2014 the next module starts on its own. Shift-click to select several."
    : chosen.length === 1 ? `Selected: ${chosen[0]} \u2014 the next module added follows it. Shift-click to add more.`
    : `Selected: ${chosen.join(" and ")} \u2014 the next module added takes all ${chosen.length} as inputs.`;
  return { stuck, walk };
}

function drawEdges() {
  const svg = $("#edges");
  svg.replaceChildren();
  for (const n of nodes) for (const pid of n.parents) {
    const p = node(pid);
    if (!p?._el || !n._el) continue;
    const a = { x: p.x + p._el.offsetWidth / 2, y: p.y + p._el.offsetHeight };
    const b = { x: n.x + n._el.offsetWidth / 2, y: n.y };
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", `M${a.x},${a.y} C${a.x},${(a.y + b.y) / 2} ${b.x},${(a.y + b.y) / 2} ${b.x},${b.y}`);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", n.parents.length > 1 ? "#FF950A" : "#0BBCA2");
    path.setAttribute("stroke-width", "2");
    svg.append(path);
  }
}

/* ---------- what gets sent ---------- */
function plan() {
  if (mode === "steps") {
    return stack.map((item, i) => ({ id: `s${i}`, module: item.name, parents: i ? [`s${i - 1}`] : [], plates: item.plates }));
  }
  return nodes.map(n => ({ id: String(n.id), module: n.name, parents: n.parents.map(String), plates: n.plates }));
}

function render() {
  let order = [], stuck = [];
  if (mode === "steps") { renderSteps(); order = stack.map(s => s.name); }
  else { const r = renderCanvas(); order = r.walk.map(n => n.name); stuck = r.stuck; }

  const any = mode === "steps" ? stack.length : nodes.length;
  show("#plan", any > 0);

  const notes = stuck.length
    ? [{ level: "err", text: `These feed each other in a loop and can't be ordered: ${stuck.map(n => n.name).join(", ")}.` }]
    : advise(order);
  $("#notes").replaceChildren(...notes.map(n => {
    const d = document.createElement("p");
    d.className = `note ${n.level}`; d.textContent = n.text;
    return d;
  }));
  const blocked = notes.some(n => n.level === "err");
  $("#go").disabled = blocked;
  $("#go").title = blocked ? "Fix the problems above first" : "";
}
addEventListener("resize", () => { if (mode === "canvas" && !$("#pCanvas").hidden) render(); });

/* ---------- build ---------- */
$("#go").onclick = async () => {
  const title = $("#fTitle").value.trim();
  if (!title) { msg("#buildMsg", "Give the experiment a title.", true); return; }
  if (!$("#lName").value) { msg("#buildMsg", "Pick who this belongs to - the number depends on it.", true); return; }
  msg("#buildMsg", "Building\u2026");
  $("#go").disabled = true;
  try {
    const r = await api("/api/eln/build", { title, owner: $("#lName").value, nodes: plan() });
    msg("#buildMsg", "");
    if (r.url) location.href = r.url;
  } catch (e) {
    msg("#buildMsg", e.message, true);
    // A failure after the page exists leaves something half-written, and
    // nothing here can read it back to find it.
    if (e.url) {
      const a = document.createElement("a");
      a.href = e.url; a.textContent = "Open the partial page";
      $("#buildMsg").append(" ", a);
    }
  } finally { $("#go").disabled = false; }
};

boot();
}
