// GET /api/inventory/config — dropdown options from the database schema, plus the list of locations.
import { checkAuth, json, fail, getSchema, notion, titleOf, FIELDS, DEFAULTS } from "../lib/inventory.mjs";

const optionsOf = p => (p?.select?.options || p?.status?.options || p?.multi_select?.options || []).map(o => o.name);

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;
  try {
    const { props } = await getSchema();
    const missing = Object.values(FIELDS).filter(n => !props[n]);

    // Locations: the pages of whatever database the Location relation points at.
    let locations = [], locError = "";
    const rel = props[FIELDS.location]?.relation;
    let locDs = rel?.data_source_id || process.env.INV_LOCATIONS_DATA_SOURCE_ID;
    if (!locDs && rel?.database_id) {
      try { locDs = (await notion(`/databases/${rel.database_id}`)).data_sources?.[0]?.id; } catch {}
    }
    if (locDs) {
      try {
        let cursor;
        do {
          const r = await notion(`/data_sources/${locDs}/query`, { method: "POST", body: { page_size: 100, start_cursor: cursor } });
          locations.push(...r.results.map(p => ({ id: p.id, title: titleOf(p) || "(untitled)" })));
          cursor = r.has_more ? r.next_cursor : undefined;
        } while (cursor && locations.length < 500);
        locations.sort((a, b) => a.title.localeCompare(b.title));
      } catch (e) { locError = "Couldn't read the locations database — connect the integration to it too."; }
    } else locError = `"${FIELDS.location}" isn't a relation property.`;

    return json({
      defaults: DEFAULTS,
      categories: optionsOf(props[FIELDS.category]),
      chem: optionsOf(props[FIELDS.chem]),
      vendors: optionsOf(props[FIELDS.vendor]),
      locations, locError, missing,
    });
  } catch (e) { return fail(e); }
};

export const config = { path: "/api/inventory/config" };
