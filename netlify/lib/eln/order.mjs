// Ordering checks. Presence cannot be checked: a cell pellet or a miniprep
// may have come from storage rather than from an earlier module, so a
// prerequisite that is simply absent is a suggestion, never an error. Order
// can be checked: if both modules are in the experiment and the prerequisite
// comes second, that is wrong however the material was obtained. A cycle in
// the relation is a fault in the Modules database and blocks until fixed.

export function resolveOrder(selected, modules) {
  const errors = [], suggestions = [];
  const position = Object.fromEntries(selected.map((m, i) => [m.id, i]));

  const missing = (id, seen) => {
    if (seen.has(id)) {
      errors.push(`cycle in the module relations at '${modules[id].name}' - two modules each come after the other`);
      return [];
    }
    const next = new Set(seen); next.add(id);
    const needs = modules[id].follows;
    if (!needs.length || needs.some(n => n in position)) return [];
    const gaps = [];
    for (const n of needs) {
      if (n in modules) { gaps.push(modules[n].name); gaps.push(...missing(n, next)); }
    }
    return gaps;
  };

  for (const mod of selected) {
    const gaps = missing(mod.id, new Set());
    if (gaps.length) {
      const names = [...new Set(gaps)].sort();
      suggestions.push(`'${mod.name}' usually follows ${names.join(" or ")} - not selected, so the material presumably comes from storage`);
    }
    for (const n of modules[mod.id].follows) {
      if (n in position && position[n] > position[mod.id]) {
        errors.push(`'${modules[n].name}' comes after '${mod.name}' but is required before it`);
      }
    }
  }
  return { errors, suggestions };
}

// What usually follows the last module picked. Modules stop at their own
// boundary, so a chain that ends mid-way produces an experiment with no
// result. Only the last module is checked - warning on every one would fire
// constantly, since plating cells and stopping there is perfectly valid.
export function suggestNext(selected, modules) {
  if (!selected.length) return [];
  const last = modules[selected.at(-1).id];
  const chosen = new Set(selected.map(m => m.id));
  const nexts = last.comesBefore
    .filter(n => n in modules && !chosen.has(n) && modules[n].active && modules[n].role === "Module")
    .map(n => modules[n].name);
  if (!nexts.length) return [];
  return [`'${last.name}' is usually followed by ${nexts.sort().join(" or ")}`];
}

/* ---------- a plan as a graph ----------
   A plan is nodes with parents: a chain from Simple Steps, a tree or a
   restricted DAG from Complex Canvas. The page still reads in one order, so
   a join waits until every arm feeding it has been written. Each arm stays
   contiguous, and both the split and the join say so on the page rather than
   being flattened silently.                                                */

export function pageOrder(plan) {
  const byId = Object.fromEntries(plan.map(n => [n.id, n]));
  const kidsOf = id => plan.filter(n => n.parents.includes(id));
  const done = new Set();
  const out = [];
  const ready = n => n.parents.every(p => done.has(p));

  const go = n => {
    if (done.has(n.id) || !ready(n)) return;
    if (n.parents.length > 1) {
      out.push({ kind: "join", node: n, from: n.parents.map(p => byId[p]).filter(Boolean) });
    }
    out.push({ kind: "module", node: n });
    done.add(n.id);
    const kids = kidsOf(n.id);
    if (kids.length > 1) {
      out.push({ kind: "split", from: n, into: kids });
      kids.forEach((k, i) => {
        out.push({ kind: "branch", letter: String.fromCharCode(65 + i), head: k });
        go(k);
      });
    } else kids.forEach(go);
  };

  let before = -1;
  while (done.size !== before && done.size < plan.length) {
    before = done.size;
    plan.filter(n => !n.parents.length).forEach(go);
    for (const n of plan) if (!done.has(n.id) && ready(n)) go(n);
  }

  // Anything left is in a loop: it has no position, so say which rather than
  // inventing one.
  return { page: out, stuck: plan.filter(n => !done.has(n.id)) };
}

// A module used twice needs telling apart on the page. Only repeats are
// lettered, so an ordinary plan reads exactly as it did before.
export function labelsFor(page) {
  const modules = page.filter(p => p.kind === "module").map(p => p.node);
  const total = {};
  for (const n of modules) total[n.module] = (total[n.module] || 0) + 1;
  const seen = {}, labels = new Map();
  for (const n of modules) {
    if (total[n.module] < 2) { labels.set(n.id, n.module); continue; }
    seen[n.module] = (seen[n.module] || 0) + 1;
    labels.set(n.id, `${n.module} (${String.fromCharCode(64 + seen[n.module])})`);
  }
  return labels;
}

export const isBranched = plan =>
  plan.some(n => n.parents.length > 1) ||
  plan.some(n => plan.filter(m => m.parents.includes(n.id)).length > 1);

// Mermaid, not a picture: the Writer cannot upload files and there is nowhere
// to host one, but Notion renders a mermaid code block natively.
export function mermaidSource(plan, labels) {
  const esc = t => t.replace(/"/g, "#quot;");
  const lines = ["graph TD"];
  for (const n of plan) {
    const plates = n.plates?.length ? `<br/>${n.plates.join(", ")}` : "";
    lines.push(`  ${n.id}["${esc(labels.get(n.id) || n.module)}${plates}"]`);
  }
  for (const n of plan) for (const p of n.parents) lines.push(`  ${p} --> ${n.id}`);
  return lines.join("\n");
}