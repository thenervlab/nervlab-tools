// Block hygiene: turning blocks Notion handed us back into blocks Notion will
// accept. Most of this file is scar tissue - each constant below is a field
// the API returns on read and then refuses on write.

export const rt = s => [{ type: "text", text: { content: s } }];

export const plain = block => {
  const kind = block?.type || "";
  const runs = block?.[kind]?.rich_text || [];
  return runs.map(r => r.plain_text ?? r.text?.content ?? "").join("").trim();
};

export const mk = (kind, payload) => ({ object: "block", type: kind, [kind]: payload });

export const callout = (text, emoji, color = "default") =>
  mk("callout", { rich_text: rt(text), icon: { type: "emoji", emoji }, color });

export const heading = (text, level = 2) =>
  mk(`heading_${level}`, { rich_text: rt(text), color: "blue_background" });

// `icon: null` comes back on every block and is rejected on write, so nulls
// are stripped - except where null is the value Notion wants.
export const NULL_OK = new Set(["synced_from"]);

// "should be not present" fields. Add any new one an append error names.
export const READ_ONLY = ["list_format", "list_start_index", "merged_cells"];

export const NO_RECURSE = new Set(["child_page", "child_database", "unsupported"]);

export const MEDIA = new Set(["image", "file", "pdf", "video", "audio"]);

const WARN = "\u26a0\ufe0f";

export function prune(obj) {
  if (Array.isArray(obj)) return obj.map(prune);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== null || NULL_OK.has(k)) out[k] = prune(v);
    }
    return out;
  }
  return obj;
}

// Media. Notion-hosted files come back as signed URLs that expire within the
// hour, so they cannot simply be copied; re-hosting them needs the File Upload
// API, which an insert-only integration cannot call. The module library is all
// external links for that reason, and anything still hosted is reported rather
// than silently dropped. This is where the port deliberately differs from
// assemble.py, which can re-host because it runs with a human behind it.
function mediaBlock(blk, report) {
  const kind = blk.type;
  const body = blk[kind] || {};
  const caption = prune(body.caption || []);

  if (body.type === "external") {
    return mk(kind, { type: "external", external: { url: body.external.url }, caption });
  }
  const url = body.file?.url || "";
  const name = url.split("?")[0].split("/").pop() || kind;
  report.push(`${kind} '${name}' is hosted in Notion and cannot be copied - link it externally in the module`);
  return callout(`[${kind} not copied: ${name}]`, WARN, "yellow_background");
}

export function clean(blk, report) {
  const kind = blk.type;

  if (MEDIA.has(kind)) return mediaBlock(blk, report);

  if (kind === "unsupported") {
    const under = blk.unsupported?.block_type || "unknown";
    report.push(`unsupported block (${under}) replaced with a note`);
    return callout(`[${under} block - cannot be copied via the API]`, WARN, "red_background");
  }

  if (kind === "child_database") {
    const name = blk.child_database?.title || "";
    report.push(`inline database '${name}' cannot be copied`);
    return callout(`[inline database '${name}' - rebuilt separately]`, WARN, "yellow_background");
  }

  const payload = prune({ ...blk[kind] });
  delete payload.children;
  for (const key of READ_ONLY) delete payload[key];

  const kids = blk._children;
  if (kids && kids.length) payload.children = kids.map(c => clean(c, report));

  return { object: "block", type: kind, [kind]: payload };
}