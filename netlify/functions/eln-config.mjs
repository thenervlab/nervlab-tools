// GET /api/eln/config - what the picker needs: modules, categories, owners.
import { checkAuth, json, fail } from "../lib/auth.mjs";
import { listModules, owners, hasContent, pMap } from "../lib/eln.mjs";
import { PLATES, canonPlate } from "../lib/eln/plates.mjs";

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;
  try {
    const mods = await listModules();

    // Order by how far a module sits from a starting point, following the
    // "Comes after" relations, so a category reads in the order you would
    // work through it rather than alphabetically. Dependencies that cross
    // categories still count, which is why this is worked out over the whole
    // library and not per category. Anything at the same depth falls back to
    // name order so the list is stable.
    const depth = new Map(), busy = new Set();
    const depthOf = m => {
      if (depth.has(m.id)) return depth.get(m.id);
      if (busy.has(m.id)) return 0;          // a loop in the relations
      busy.add(m.id);
      const back = m.follows.map(id => mods[id]).filter(Boolean);
      const v = back.length ? Math.max(...back.map(depthOf)) + 1 : 0;
      depth.set(m.id, v);
      return v;
    };
    Object.values(mods).forEach(depthOf);

    const usable = Object.values(mods)
      .filter(m => m.role === "Module" && !m.archived)
      .sort((a, b) => depth.get(a.id) - depth.get(b.id) || a.name.localeCompare(b.name));

    // Which modules are still blank, so the picker can say so while an
    // experiment is being laid out rather than only after it is built. One
    // shallow request each, run a few at a time; a probe that fails is read as
    // "has content" so a hiccup never produces a wrong warning.
    const filled = await pMap(usable, m => hasContent(m.id).then(Boolean, () => true), 6);
    const empty = new Set(usable.filter((_, i) => !filled[i]).map(m => m.id));

    // Names only: the picker shows module names, so ids stay server-side
    // except where it needs them to express ordering.
    const name = id => mods[id]?.name || null;
    return json({
      owners: Object.keys(owners()).sort(),
      plateFormats: Object.keys(PLATES),
      categories: [...new Set(usable.map(m => m.category).filter(Boolean))].sort(),
      modules: usable.map(m => ({
        id: m.id,
        name: m.name,
        category: m.category,
        plates: m.plates,
        defaultPlates: m.defaultPlates.map(canonPlate).filter(Boolean),
        empty: empty.has(m.id),
        follows: m.follows.map(name).filter(Boolean),
        comesBefore: m.comesBefore.map(name).filter(Boolean),
      })),
    });
  } catch (e) { return fail(e); }
};

export const config = { path: "/api/eln/config" };
