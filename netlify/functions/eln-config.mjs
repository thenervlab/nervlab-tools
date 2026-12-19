// GET /api/eln/config - what the picker needs: modules, categories, owners.
import { checkAuth, json, fail } from "../lib/auth.mjs";
import { listModules, owners } from "../lib/eln.mjs";
import { PLATES } from "../lib/eln/plates.mjs";

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;
  try {
    const mods = await listModules();
    const usable = Object.values(mods)
      .filter(m => m.role === "Module" && !m.archived)
      .sort((a, b) => a.name.localeCompare(b.name));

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
        follows: m.follows.map(name).filter(Boolean),
        comesBefore: m.comesBefore.map(name).filter(Boolean),
      })),
    });
  } catch (e) { return fail(e); }
};

export const config = { path: "/api/eln/config" };