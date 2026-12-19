"use strict";
{
  const $ = s => document.querySelector(s);
  const K = "nervlab-eln-v1";
  const store = (() => { try { return JSON.parse(localStorage.getItem(K)) || {}; } catch { return {}; } })();
  const persist = () => { try { localStorage.setItem(K, JSON.stringify(store)); } catch { } };

  let cfg = null;
  const chosen = [];   // module names, in the order they will be assembled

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
  const byName = n => cfg.modules.find(m => m.name === n);

  /* ---------- sign in ---------- */
  async function boot() {
    if (!store.pass) { show("#login", true); return; }
    try { cfg = await api("/api/eln/config"); }
    catch (e) {
      if (e.status === 401) { store.pass = ""; persist(); show("#login", true); msg("#loginMsg", "Passcode changed - sign in again.", true); return; }
      show("#login", true); msg("#loginMsg", e.message, true); return;
    }
    show("#login", false); show("#pick", true);
    $("#who").hidden = false; $("#who").textContent = "Sign out";
    $("#lName").replaceChildren(...cfg.owners.map(o => new Option(o, o)));
    if (store.owner && cfg.owners.includes(store.owner)) $("#lName").value = store.owner;
    renderCatalogue();
    render();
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

  /* ---------- catalogue ---------- */
  function renderCatalogue() {
    const groups = new Map();
    for (const m of cfg.modules) {
      const key = m.category || "Uncategorised";
      (groups.get(key) || groups.set(key, []).get(key)).push(m);
    }
    const frag = document.createDocumentFragment();
    for (const [cat, mods] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
      const h = document.createElement("p"); h.className = "cat"; h.textContent = cat;
      const box = document.createElement("div"); box.className = "mods";
      for (const m of mods) {
        const b = document.createElement("button");
        b.type = "button"; b.textContent = m.name; b.dataset.name = m.name;
        b.setAttribute("aria-pressed", "false");
        b.onclick = () => toggle(m.name);
        box.append(b);
      }
      frag.append(h, box);
    }
    $("#catalogue").replaceChildren(frag);
  }

  function toggle(name) {
    const at = chosen.indexOf(name);
    if (at === -1) chosen.push(name); else chosen.splice(at, 1);
    render();
  }
  const move = (i, by) => {
    const j = i + by;
    if (j < 0 || j >= chosen.length) return;
    [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
    render();
  };

  /* ---------- plate layouts ----------
     One default covers every {{plate_layout}} on the page, including modules
     whose "Uses plate layouts?" box isn't ticked but which contain one anyway.
     An override replaces the default for that module, and can list several
     formats when a module wants more than one table.                        */
  const overrides = new Map();   // module name -> [format, ...]

  function renderPlates() {
    const wanting = chosen.filter(n => byName(n)?.plates);
    show("#plates", chosen.length > 0);

    const sel = $("#pDefault");
    if (!sel.options.length) {
      sel.replaceChildren(...cfg.plateFormats.map(f => new Option(f, f)));
      sel.value = store.plate && cfg.plateFormats.includes(store.plate) ? store.plate : "12 well";
    }

    for (const name of [...overrides.keys()]) if (!chosen.includes(name)) overrides.delete(name);

    $("#pOverrides").replaceChildren(...wanting.map(name => {
      const row = document.createElement("div");
      row.className = "override";

      const label = document.createElement("span");
      label.className = "nm"; label.textContent = name;

      const list = document.createElement("span");
      list.className = "fmts";
      const current = overrides.get(name);
      if (current) {
        for (const [i, fmt] of current.entries()) {
          const chip = document.createElement("button");
          chip.type = "button"; chip.className = "ghost small";
          chip.textContent = `${fmt} \u00d7`;
          chip.title = "Remove this table";
          chip.onclick = () => {
            const left = current.filter((_, j) => j !== i);
            if (left.length) overrides.set(name, left); else overrides.delete(name);
            renderPlates();
          };
          list.append(chip);
        }
      } else {
        const d = document.createElement("span");
        d.className = "mute"; d.textContent = sel.value + " (default)";
        list.append(d);
      }

      const add = document.createElement("select");
      add.className = "addfmt";
      add.replaceChildren(new Option("add a table\u2026", ""), ...cfg.plateFormats.map(f => new Option(f, f)));
      add.onchange = () => {
        if (!add.value) return;
        overrides.set(name, (overrides.get(name) || []).concat(add.value));
        renderPlates();
      };

      row.append(label, list, add);
      return row;
    }));
  }

  $("#pDefault").addEventListener("change", () => {
    store.plate = $("#pDefault").value; persist(); renderPlates();
  });

  // The wire format assemble.py defines: a bare format for everything, and
  // "Module=fmt+fmt" to override one module.
  function plateSpecs() {
    const specs = [$("#pDefault").value];
    for (const [name, fmts] of overrides) specs.push(`${name}=${fmts.join("+")}`);
    return specs;
  }

  /* ---------- ordering feedback ----------
     Three levels, because they mean different things. An error is a real
     contradiction - a module placed before something it comes after - and
     blocks the build, as resolve_order() does. A suggestion is just the usual
     path: a missing prerequisite is normal, since a pellet or a miniprep may
     have come from the freezer. Suggestions are grouped by the module that
     is missing, so a selection is never buried under a column of boxes.
     The server re-checks either way; this is only so a slip is visible early. */
  function checks() {
    const errors = [], missing = new Map(), next = [];
    const pos = Object.fromEntries(chosen.map((n, i) => [n, i]));

    for (const [i, name] of chosen.entries()) {
      const m = byName(name); if (!m) continue;
      for (const needs of m.follows) {
        if (!(needs in pos)) (missing.get(needs) || missing.set(needs, []).get(needs)).push(name);
        else if (pos[needs] > i) errors.push(`${name} comes after ${needs}, but is listed before it.`);
      }
    }

    const last = chosen.at(-1);
    if (last) {
      for (const n of (byName(last)?.comesBefore || [])) if (!(n in pos)) next.push(n);
    }

    const notes = errors.map(text => ({ level: "err", text }));
    for (const [absent, dependents] of missing) {
      notes.push({ level: "tip", text: `${list(dependents)} usually come${dependents.length > 1 ? "" : "s"} after ${absent}, which isn't selected.` });
    }
    if (next.length) notes.push({ level: "tip", text: `After ${last}, the usual next step is ${list(next)}.` });
    return notes;
  }
  const list = xs => xs.length < 2 ? (xs[0] || "") : xs.slice(0, -1).join(", ") + " and " + xs.at(-1);

  function render() {
    for (const b of document.querySelectorAll(".mods button")) {
      b.setAttribute("aria-pressed", String(chosen.includes(b.dataset.name)));
    }
    show("#plan", chosen.length > 0);
    $("#count").textContent = chosen.length ? `(${chosen.length})` : "";

    $("#chosen").replaceChildren(...chosen.map((name, i) => {
      const li = document.createElement("li");
      const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = name;
      const up = document.createElement("button");
      up.type = "button"; up.className = "ghost small"; up.textContent = "\u2191";
      up.title = "Move up"; up.disabled = i === 0; up.onclick = () => move(i, -1);
      const dn = document.createElement("button");
      dn.type = "button"; dn.className = "ghost small"; dn.textContent = "\u2193";
      dn.title = "Move down"; dn.disabled = i === chosen.length - 1; dn.onclick = () => move(i, 1);
      const rm = document.createElement("button");
      rm.type = "button"; rm.className = "ghost small"; rm.textContent = "\u00d7";
      rm.title = "Remove"; rm.onclick = () => toggle(name);
      li.append(nm, up, dn, rm);
      return li;
    }));

    renderPlates();
    const notes = checks();
    $("#notes").replaceChildren(...notes.map(n => {
      const d = document.createElement("p");
      d.className = `note ${n.level}`; d.textContent = n.text;
      return d;
    }));
    const blocked = notes.some(n => n.level === "err");
    $("#go").disabled = blocked;
    $("#go").title = blocked ? "Fix the ordering above first" : "";
  }

  /* ---------- build ---------- */
  $("#go").onclick = async () => {
    const title = $("#fTitle").value.trim();
    if (!title) { msg("#buildMsg", "Give the experiment a title.", true); return; }
    if (!$("#lName").value) { msg("#buildMsg", "Pick who this belongs to - the number depends on it.", true); return; }
    msg("#buildMsg", "Building\u2026");
    $("#go").disabled = true;
    try {
      const r = await api("/api/eln/build", {
        title, owner: $("#lName").value, modules: chosen, plates: plateSpecs(),
      });
      msg("#buildMsg", "");
      if (r.url) location.href = r.url;
    } catch (e) {
      msg("#buildMsg", e.message, true);
      // A failure after the page was created leaves something half-written;
      // the URL is the only way to find it, since nothing here can read it back.
      if (e.url) {
        const a = document.createElement("a");
        a.href = e.url; a.textContent = "Open the partial page";
        $("#buildMsg").append(" ", a);
      }
    }
    finally { $("#go").disabled = false; }
  };

  boot();
}