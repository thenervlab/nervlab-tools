// GET /api/inventory/lookup?cat=XXXX — find existing inventory rows with this catalogue number,
// so a product you've ordered before fills in its name, vendor and URL.
import { checkAuth, json, fail, getSchema, notion, readProp, FIELDS } from "../lib/inventory.mjs";

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;
  const cat = (new URL(req.url).searchParams.get("cat") || "").trim();
  if (cat.length < 3) return json({ matches: [] });
  try {
    const { dsId, props } = await getSchema();
    const type = props[FIELDS.cat]?.type;
    if (!["rich_text", "title"].includes(type)) return json({ matches: [] });
    // Also try the number without a size suffix, e.g. D0632-5G -> D0632.
    const base = cat.replace(/-[0-9.]+[A-Z]{1,3}$/i, "");
    const r = await notion(`/data_sources/${dsId}/query`, {
      method: "POST",
      body: { page_size: 10, filter: { property: FIELDS.cat, [type]: { contains: base } }, sorts: [{ timestamp: "created_time", direction: "descending" }] },
    });
    const matches = r.results.map(p => ({
      url: p.url,
      name: readProp(p.properties[FIELDS.name]),
      cat: readProp(p.properties[FIELDS.cat]),
      vendor: readProp(p.properties[FIELDS.vendor]),
      category: readProp(p.properties[FIELDS.category]),
      productUrl: readProp(p.properties[FIELDS.url]),
    })).filter(m => m.cat);
    const norm = s => s.toUpperCase().replace(/[\s.]/g, "");
    matches.sort((a, b) => (norm(b.cat) === norm(cat)) - (norm(a.cat) === norm(cat)));
    return json({ matches });
  } catch (e) { return fail(e); }
};

export const config = { path: "/api/inventory/lookup" };
