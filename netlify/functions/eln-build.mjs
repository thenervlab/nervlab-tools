// POST /api/eln/build - assemble the selected modules into a new VLN page.
//
// The Writer is insert-only: it creates the page and appends to it, and
// cannot read one back. Entry Key is left alone - a Notion automation sets
// it when Owner is filled in, and two writers on one field disagree silently.
import { checkAuth, json, fail } from "../lib/auth.mjs";
import { env, listModules, readTree, notion, ownerId, VERSION } from "../lib/eln.mjs";
import { assemble, appendTree } from "../lib/eln/assemble.mjs";
import { resolveOrder, suggestNext } from "../lib/eln/order.mjs";
import { calculatorSchema } from "../lib/eln/plates.mjs";
import { rt } from "../lib/eln/blocks.mjs";

const PAGE_SETUP = {
  icon: "\u{1f9ea}",
  properties: { Type: ["select", "Experiment"], Status: ["status", "Planning"] },
};

const write = (path, body) => notion(path, { token: env.writer(), version: VERSION, method: "POST", body });

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;

  let body;
  try { body = await req.json(); } catch { return json({ error: "Expected JSON." }, 400); }
  const { title, owner, modules: names = [], plates = [], force = false } = body;

  if (!title?.trim()) return json({ error: "Give the experiment a title." }, 400);
  if (!names.length) return json({ error: "Pick at least one module." }, 400);

  // Without Owner the Notion automation never fires and the experiment is
  // created without a number, which is worse than not creating it.
  const ownerPage = ownerId(owner);
  if (!ownerPage) return json({ error: `'${owner}' isn't in the owner list.` }, 400);

  for (const [name, value] of [["ELN_WRITER_TOKEN", env.writer()], ["ELN_VLN_DATA_SOURCE_ID", env.vln()]]) {
    if (!value) return json({ error: `${name} is not set on the server.` }, 500);
  }

  try {
    const modules = await listModules();
    const ordinary = Object.values(modules).filter(m => m.role === "Module");

    const byName = {};
    const clashes = new Set();
    for (const m of ordinary) {
      const key = m.name.toLowerCase();
      if (key in byName) clashes.add(m.name);
      byName[key] = m;
    }
    if (clashes.size) {
      return json({ error: `These module names appear more than once, so they cannot be selected unambiguously: ${[...clashes].join(", ")}. Rename them in Notion.` }, 409);
    }

    const selected = [];
    for (const n of names) {
      const m = byName[n.toLowerCase()];
      if (!m) return json({ error: `No module named '${n}'.` }, 400);
      selected.push(m);
    }

    const wantsPlates = selected.filter(m => m.plates).map(m => m.name);
    if (wantsPlates.length && !plates.length) {
      return json({ error: `${wantsPlates.join(", ")} uses plate layouts - choose a plate format.` }, 400);
    }

    const { errors, suggestions } = resolveOrder(selected, modules);
    const notes = suggestions.concat(suggestNext(selected, modules));
    if (errors.length && !force) return json({ error: errors.join(" "), errors, suggestions: notes }, 409);

    const report = [];
    const trees = {};
    for (const m of selected) {
      trees[m.id] = await readTree(m.id);
      if (!trees[m.id].length) report.push(`'${m.name}' is empty and contributes nothing`);
    }

    const roleBlocks = async role => {
      const rows = Object.values(modules).filter(m => m.role === role).sort((a, b) => a.name.localeCompare(b.name));
      if (rows.length > 1) report.push(`${rows.length} ${role} modules found; including all, in name order`);
      const blocks = [];
      for (const r of rows) blocks.push(...await readTree(r.id));
      return blocks;
    };

    const ops = assemble(selected, trees, plates, report,
                         await roleBlocks("Header"), await roleBlocks("Footer"));

    const props = { [env.titleProp()]: { title: rt(title.trim()) } };
    for (const [name, [kind, value]] of Object.entries(PAGE_SETUP.properties)) {
      props[name] = { [kind]: { name: value } };
    }
    props.Owner = { relation: [{ id: ownerPage }] };

    const page = await write("/pages", {
      parent: { type: "data_source_id", data_source_id: env.vln() },
      properties: props,
      icon: { type: "emoji", emoji: PAGE_SETUP.icon },
    });

    // Past this point the page exists, so a failure leaves a partial
    // experiment rather than nothing. Report where it is either way.
    const url = `https://www.notion.so/${page.id.replaceAll("-", "")}`;
    try {
      for (const op of ops) {
        if (op.op === "blocks") {
          await appendTree(page.id, op.blocks, (parent, children) =>
            notion(`/blocks/${parent}/children`, { token: env.writer(), version: VERSION, method: "PATCH", body: { children } }));
        } else {
          await write("/databases", {
            parent: { type: "page_id", page_id: page.id },
            title: rt("Transfection calculator"),
            is_inline: true,
            initial_data_source: { properties: calculatorSchema(env.reagents()) },
          });
        }
      }
    } catch (e) {
      return json({ error: `The page was created but is incomplete: ${e.message}`, url, partial: true, report }, 502);
    }

    return json({ url, report, suggestions: notes });
  } catch (e) { return fail(e); }
};

export const config = { path: "/api/eln/build" };
