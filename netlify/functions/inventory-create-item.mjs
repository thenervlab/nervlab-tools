// POST /api/inventory/create-item — creates ONE inventory row (the app calls this once per unit).
// Body: {fields:{name,cat,vendor,category,chem,url,notes}, locationId, photos:[base64 jpeg], enteredBy}
import { checkAuth, json, fail, getSchema, notion, propValue, FIELDS, DEFAULTS } from "../lib/inventory.mjs";

async function uploadPhoto(b64, filename) {
  const up = await notion("/file_uploads", { method: "POST", body: { filename, content_type: "image/jpeg" } });
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(b64, "base64")], { type: "image/jpeg" }), filename);
  await notion(`/file_uploads/${up.id}/send`, { method: "POST", body: form, raw: true });
  return up.id;
}

const localDate = () => new Intl.DateTimeFormat("en-CA", { timeZone: process.env.TZ_NAME || "Australia/Sydney" }).format(new Date());

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;
  let b;
  try { b = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  const f = b.fields || {};
  if (!f.name) return json({ error: "Item name is required." }, 400);

  try {
    const { dsId, props } = await getSchema();
    const values = {
      name: f.name, cat: f.cat, vendor: f.vendor, category: f.category || DEFAULTS.category,
      chem: f.chem, url: /^https:\/\//.test(f.url || "") ? f.url : "", notes: f.notes,
      location: b.locationId, status: DEFAULTS.status, date: localDate(),
    };
    const properties = {}, skipped = [];
    for (const [key, val] of Object.entries(values)) {
      if (val === undefined || val === null || val === "") continue;
      const name = FIELDS[key], p = props[name];
      const v = p && propValue(p.type, val);
      if (v) properties[name] = v; else skipped.push(name);
    }

    // Photos go in the page body. Failures here never block the row itself.
    const children = [], photoErrors = [];
    const stamp = Date.now().toString(36);
    for (const [i, ph] of (b.photos || []).slice(0, 5).entries()) {
      try {
        const id = await uploadPhoto(ph, `intake-${stamp}-${i + 1}.jpg`);
        children.push({ type: "image", image: { type: "file_upload", file_upload: { id } } });
      } catch (e) { photoErrors.push(e.message); }
    }
    const by = String(b.enteredBy || "").slice(0, 80);
    children.push({ type: "paragraph", paragraph: { rich_text: [{ text: { content: `Added with the intake app${by ? ` by ${by}` : ""} on ${values.date}.` } }] } });

    const page = await notion("/pages", {
      method: "POST",
      body: { parent: { type: "data_source_id", data_source_id: dsId }, properties, children },
    });
    return json({ url: page.url, id: page.id, skipped, photoErrors });
  } catch (e) { return fail(e); }
};

export const config = { path: "/api/inventory/create-item" };
