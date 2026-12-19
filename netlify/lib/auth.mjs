// One passcode for every tool on this site. Checked server-side in each
// function: the front end holds no secret, it only forwards what was typed.
import { timingSafeEqual } from "node:crypto";

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const fail = e => json({ error: e.message || String(e) }, e.status || 500);

export function checkAuth(req) {
  const want = process.env.APP_PASSCODE || "";
  const got = req.headers.get("x-passcode") || "";
  if (!want) return json({ error: "APP_PASSCODE is not set on the server." }, 500);
  const a = Buffer.from(want), b = Buffer.from(got);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return json({ error: "Wrong passcode." }, 401);
  return null;
}
