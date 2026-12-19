// Notion client. The version is per-call, not global: easy-eln needs
// 2026-03-11 for data-source parents, while inventory-intake is pinned to
// 2025-09-03. One shared constant here would silently break one of them.
const NOTION = "https://api.notion.com/v1";

export async function notion(path, { token, version, method = "GET", body } = {}) {
  if (!token) throw Object.assign(new Error("No Notion token for this call."), { status: 500 });
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": version };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(NOTION + path, { method, headers, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.message || `Notion ${res.status}`),
                        { status: res.status, code: data.code });
  }
  return data;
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
