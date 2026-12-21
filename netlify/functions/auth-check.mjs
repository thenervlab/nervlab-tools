// GET /api/auth - checks the passcode and nothing else, so the hub can sign
// someone in without touching Notion.
import { checkAuth, json } from "../lib/auth.mjs";

export default async (req) => checkAuth(req) || json({ ok: true });

export const config = { path: "/api/auth" };
