// easy-eln specifics: which environment variables, which module properties.
import { notion, pMap, queryAll, titleOf } from "./notion.mjs";
import { NO_RECURSE } from "./eln/blocks.mjs";

export const VERSION = "2026-03-11";

export const env = {
  reader: () => process.env.ELN_READER_TOKEN,
  writer: () => process.env.ELN_WRITER_TOKEN,
  modules: () => process.env.ELN_MODULES_DATA_SOURCE_ID,
  vln: () => process.env.ELN_VLN_DATA_SOURCE_ID,
  reagents: () => process.env.ELN_REAGENTS_DATA_SOURCE_ID,
  // Title property on a new VLN page. Only set it if the lab notebook's
  // title column is called something other than "Name".
  titleProp: () => process.env.ELN_VLN_TITLE_PROP || "Name",
};

// Property names in the Modules database. Renaming one in Notion means
// changing it here; nothing else reads them.
export const MOD = {
  follows: "Comes after",
  comesBefore: "Comes before",
  archived: "Archive?",
  plates: "Uses plate layouts?",
  defaultPlates: "Default plate layout",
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
// The default layout reads the same whether the property is a select or a
// multi-select, so either will do in Notion.
const choices = p => (p?.multi_select || []).map(o => o.name).concat(sel(p) || []);

export async function listModules() {
  const rows = await queryAll(env.modules(), { token: env.reader(), version: VERSION });
  const byId = {};
  for (const page of rows) {
    const p = page.properties || {};
    const defaults = choices(p[MOD.defaultPlates]);
    byId[page.id] = {
      id: page.id,
      name: titleOf(page),
      role: sel(p[MOD.role]) || "Module",
      category: sel(p[MOD.category]),
      // A default layout implies the module uses one, so setting the default
      // without also ticking the box still behaves.
      plates: p[MOD.plates]?.checkbox === true || defaults.length > 0,
      defaultPlates: defaults,
      archived: p[MOD.archived]?.checkbox === true,
      active: p[MOD.archived]?.checkbox !== true,
      follows: rel(p[MOD.follows]),
      comesBefore: rel(p[MOD.comesBefore]),
    };
  }
  return byId;
}

// Raw blocks with children attached under _children, ids intact.
export async function readTree(blockId, token = env.reader()) {
  const out = [];
  let cursor;
  do {
    const q = cursor ? `?start_cursor=${cursor}&page_size=100` : "?page_size=100";
    const page = await notion(`/blocks/${blockId}/children${q}`, { token, version: VERSION });
    out.push(...page.results);
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);

  // Siblings are independent, so their children are fetched together rather
  // than one after another. A deep module read sequentially is most of a
  // build's time budget.
  const deeper = out.filter(b => b.has_children && !NO_RECURSE.has(b.type));
  await pMap(deeper, async blk => { blk._children = await readTree(blk.id, token); });
  return out;
}

/* Whether a module page has any content at all. One shallow request rather
   than readTree's full recursion: the picker only needs to know that a module
   is blank, not what is in it. */
export async function hasContent(pageId, token = env.reader()) {
  const page = await notion(`/blocks/${pageId}/children?page_size=1`, { token, version: VERSION });
  return page.results.length > 0;
}

export { notion, pMap, queryAll, titleOf };
