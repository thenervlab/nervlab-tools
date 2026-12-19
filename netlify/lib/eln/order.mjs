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
      suggestions.push(`'${mod.name}' usually follows ${names.join(" or ")} - not selected`);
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
