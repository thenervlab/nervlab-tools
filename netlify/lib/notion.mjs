// Notion client. The version is per-call, not global: easy-eln needs
// 2026-03-11 for data-source parents, while inventory-intake is pinned to
// 2025-09-03. One shared constant here would silently break one of them.
const NOTION = "https://api.notion.com/v1";

// Notion allows about three requests a second, so a busy build sits close to
// the limit and a 429 is routine rather than exceptional. Retry while the
// wait is short; a long Retry-After means the window is spent and waiting
// would only burn the function's own time budget.
const MAX_WAIT = 3;

export async function notion(path, { token, version, method = "GET", body } = {}) {
  if (!token) throw Object.assign(new Error("No Notion token for this call."), { status: 500 });
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": version };
  if (body) headers["Content-Type"] = "application/json";
  const payload = body && JSON.stringify(body);

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(NOTION + path, { method, headers, body: payload });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;

    const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 529;
    const after = Number(res.headers.get("retry-after"));
    if (retryable && attempt < 2 && (!after || after <= MAX_WAIT)) {
      await new Promise(r => setTimeout(r, (after || 1) * 1000));
      continue;
    }
    throw Object.assign(new Error(data.message || `Notion ${res.status}`),
      { status: res.status, code: data.code });
  }
}

export async function queryAll(dataSource, opts) {
  const out = [];
  let cursor;
  do {
    const r = await notion(`/data_sources/${dataSource}/query`, {
      ...opts, method: "POST", body: { page_size: 100, start_cursor: cursor },
    });
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return out;
}

export const titleOf = page => {
  const p = Object.values(page.properties || {}).find(v => v.type === "title");
  return (p?.title || []).map(t => t.plain_text).join("").trim();
};

/* Run a job over items a few at a time. Notion's limit is an average of
   three requests a second with bursts allowed, so a handful in flight is
   much faster than one at a time without reliably tripping the limit - and
   a 429 is retried above in any case. */
export async function pMap(items, fn, limit = 5) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}