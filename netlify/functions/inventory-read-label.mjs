// POST /api/inventory/read-label — {images:[base64 jpeg], barcodes:[string], vendors:[string]}
// Sends the photos of ONE item to Claude and returns the fields it can read.
import { checkAuth, json } from "../lib/inventory.mjs";

const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";

const prompt = (barcodes, vendors) => `These photos all show ONE laboratory product (reagent, kit, antibody, consumable). Labels on small vials often wrap around, so different photos may show different parts of the same label. Combine what you can read across all photos.

Return ONLY a JSON object:
{"item_name": string, "catalogue_number": string, "vendor": string, "lot": string, "expiry": string, "gtin": string, "is_chemical": boolean, "confidence": "high"|"medium"|"low", "note": string}

Priorities: item_name and catalogue_number matter most.
- item_name: product name as printed, then pack size in the vendor's style, e.g. "1,4-Dithiothreitol (DTT) 10G", "Trypsin-EDTA (0.25%), phenol red 100ML", "Anti-TDP-43 antibody 100UG".
- catalogue_number: exactly as printed after Cat. No., Cat #, REF, Product No., Art. No. or Order No., including any size suffix (e.g. "D0632-5G"). Never the lot number.
- vendor: the brand/manufacturer. Use the exact spelling from this list when it matches: ${JSON.stringify(vendors.slice(0, 80))}. Otherwise a short brand name.
- expiry: YYYY-MM-DD, or YYYY-MM if no day is printed.
- gtin: 14 digits, only if printed next to (01) or GTIN.
- is_chemical: true for reagents, buffers, media, enzymes, antibodies, chemical kits; false for plasticware, glassware, equipment.
- Use "" for anything not clearly readable. Never guess a catalogue number or lot.
- note: one short sentence on anything uncertain or cut off, or "".
Barcode text decoded from these photos (trust it where it overlaps): ${barcodes.length ? barcodes.join(" | ") : "none"}.`;

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;
  if (!process.env.ANTHROPIC_API_KEY) return json({ error: "ANTHROPIC_API_KEY is not set." }, 500);
  let body;
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  const images = (body.images || []).slice(0, 5);
  if (!images.length) return json({ error: "No photos." }, 400);

  const content = [
    ...images.map(data => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } })),
    { type: "text", text: prompt(body.barcodes || [], body.vendors || []) },
  ];
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 600, messages: [{ role: "user", content }] }),
    });
    const data = await res.json();
    if (!res.ok) return json({ error: data.error?.message || `Label reader error ${res.status}` }, 502);
    const text = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return json({ error: "Label reader gave no result." }, 502);
    return json(JSON.parse(m[0]));
  } catch (e) {
    return json({ error: "Label reader failed: " + (e.message || e) }, 502);
  }
};

export const config = { path: "/api/inventory/read-label" };
