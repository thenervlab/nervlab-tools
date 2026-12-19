// POST /api/eln/build - assembles the selected modules into a new VLN page.
//
// Not implemented yet. The assembler is still reference/assemble.py; this
// endpoint exists so the front end has its real shape to talk to, and so the
// port lands in one place rather than being threaded through the UI.
//
// Returning 501 rather than a plausible stub is deliberate: a fake success
// here would look like a build that quietly wrote nothing.
import { checkAuth, json } from "../lib/auth.mjs";

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;
  return json({
    error: "Assembly is not ported yet - build from the command line for now.",
  }, 501);
};

export const config = { path: "/api/eln/build" };
