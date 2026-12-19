// easy-eln specifics: which environment variables, which module properties.
import { notion, queryAll, titleOf } from "./notion.mjs";

export const VERSION = "2026-03-11";

export const env = {
  reader: () => process.env.ELN_READER_TOKEN,
  writer: () => process.env.ELN_WRITER_TOKEN,
  modules: () => process.env.ELN_MODULES_DATA_SOURCE_ID,
  vln: () => process.env.ELN_VLN_DATA_SOURCE_ID,
  reagents: () => process.env.ELN_REAGENTS_DATA_SOURCE_ID,
};

// Property names in the Modules database. Renaming one in Notion means
// changing it here; nothing else reads them.
export const MOD = {
  follows: "Comes after",
  comesBefore: "Comes before",
  archived: "Archive?",
  plates: "Uses plate layouts?",
  category: "Category",
  role: "Role",
};

// Owner cannot be offered from Notion: the Reader has no access to the Team
// database by design, so there is nothing to list. This maps the name someone
// signs in with to their Team page, and is resolved server-side so the page
// ids never reach the browser.
//   ELN_OWNERS = {"Dezerae Cox":"<team page id>","Nikkita":"<team page id>"}
export function owners() {
  try {
    const raw = JSON.parse(process.env.ELN_OWNERS || "{}");
    return typeof raw === "object" && raw ? raw : {};
  } catch {
    return {};
  }
}

export const ownerId = name => owners()[name] || null;

const rel = p => (p?.relation || []).map(r => r.id);
const sel = p => p?.select?.name || "";

export async function listModules() {
  const rows = await queryAll(env.modules(), { token: env.reader(), version: VERSION });
  const byId = {};
  for (const page of rows) {
    const p = page.properties || {};
    byId[page.id] = {
      id: page.id,
      name: titleOf(page),
      role: sel(p[MOD.role]) || "Module",
      category: sel(p[MOD.category]),
      plates: p[MOD.plates]?.checkbox === true,
      archived: p[MOD.archived]?.checkbox === true,
      follows: rel(p[MOD.follows]),
      comesBefore: rel(p[MOD.comesBefore]),
    };
  }
  return byId;
}

export { notion, queryAll, titleOf };
