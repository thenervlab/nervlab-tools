// POST /api/eln/build - assemble the selected modules into a new VLN page.
//
// The Writer is insert-only: it creates the page and appends to it, and
// cannot read one back. Entry Key is left alone - a Notion automation sets
// it when Owner is filled in, and two writers on one field disagree silently.
import { checkAuth, json, fail } from "../lib/auth.mjs";
import { env, listModules, readTree, notion, ownerId, pMap, VERSION } from "../lib/eln.mjs";
import { assemble, appendTree } from "../lib/eln/assemble.mjs";
import { resolveOrder, suggestNext, pageOrder, labelsFor, isBranched, mermaidSource } from "../lib/eln/order.mjs";
import { calculatorSchema } from "../lib/eln/plates.mjs";
import { rt } from "../lib/eln/blocks.mjs";

const PAGE_SETUP = {
  // One of Notion's built-in icons (the "Icons" tab in the picker), not an
  // emoji. The name is Notion's internal one, which is not always the name in
  // the picker's tooltip: the flask tooltipped "erlenmeyer flask" is
  // "chemistry" here. Colour "gray" is the adaptive default - it reads white
  // in dark mode and dark on a light background.
  icon: { type: "icon", icon: { name: "chemistry", color: "gray" } },
  properties: { Type: ["select", "Experiment"], Status: ["status", "Planning"] },
};

const write = (path, body) => notion(path, { token: env.writer(), version: VERSION, method: "POST", body });

export default async (req) => {
  const denied = checkAuth(req); if (denied) return denied;

  let body;
  try { body = await req.json(); } catch { return json({ error: "Expected JSON." }, 400); }
  const { title, owner, nodes, modules: names = [], plates = [], force = false } = body;

  if (!title?.trim()) return json({ error: "Give the experiment a title." }, 400);
  if (!nodes?.length && !names.length) return json({ error: "Pick at least one module." }, 400);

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

    // Simple Steps sends a chain, Complex Canvas sends a graph. A chain is a
    // graph with one parent each, so both arrive as the same thing here.
    const plan = nodes?.length
      ? nodes.map(n => ({
        id: String(n.id),
        module: n.module,
        parents: (n.parents || []).map(String),
        plates: n.plates || [],
      }))
      : names.map((name, i) => ({
        id: `s${i}`,
        module: name,
        parents: i ? [`s${i - 1}`] : [],
        plates: [],
      }));

    for (const n of plan) {
      const m = byName[n.module.toLowerCase()];
      if (!m) return json({ error: `No module named '${n.module}'.` }, 400);
      n.moduleId = m.id;
      n.flagged = m.plates;
    }
    const known = new Set(plan.map(n => n.id));
    for (const n of plan) {
      for (const p of n.parents) if (!known.has(p)) return json({ error: `'${n.module}' refers to a step that isn't in the plan.` }, 400);
    }

    const { page, stuck } = pageOrder(plan);
    if (stuck.length) {
      return json({ error: `These can't be put in any order - they feed each other in a loop: ${stuck.map(n => n.module).join(", ")}.` }, 409);
    }
    const labels = labelsFor(page);

    // A chain renders as a pointless vertical line, so the diagram is only
    // worth emitting when the plan actually splits or rejoins.
    const diagram = isBranched(plan) ? mermaidSource(plan, labels) : null;

    // Ordering advice still works off a flat reading of the plan.
    const selected = page.filter(p => p.kind === "module").map(p => ({ id: p.node.moduleId, name: p.node.module }));
    const wantsPlates = plan.filter(n => n.flagged && !n.plates.length).map(n => labels.get(n.id));
    if (wantsPlates.length) {
      return json({ error: `${wantsPlates.join(", ")} uses plate layouts - choose a plate format.` }, 400);
    }

    const { errors, suggestions } = resolveOrder(selected, modules);
    const notes = suggestions.concat(suggestNext(selected, modules));
    if (errors.length && !force) return json({ error: errors.join(" "), errors, suggestions: notes }, 409);

    const report = [];

    // Every module, plus the header and footer, read at once rather than in
    // turn. Sequentially this was the whole time budget.
    const wanted = [...new Set(plan.map(n => n.moduleId))];
    const roleRows = role => Object.values(modules)
      .filter(m => m.role === role).sort((a, b) => a.name.localeCompare(b.name));
    const header = roleRows("Header"), footer = roleRows("Footer");
    for (const [role, rows] of [["Header", header], ["Footer", footer]]) {
      if (rows.length > 1) report.push(`${rows.length} ${role} modules found; including all, in name order`);
    }

    const ids = [...wanted, ...header.map(r => r.id), ...footer.map(r => r.id)];
    const read = await pMap(ids, id => readTree(id), 6);
    const byId = Object.fromEntries(ids.map((id, i) => [id, read[i]]));

    const trees = {};
    for (const id of wanted) {
      trees[id] = byId[id];
      if (!trees[id].length) report.push(`'${Object.values(modules).find(m => m.id === id).name}' is empty and contributes nothing`);
    }

    const ops = assemble(page, trees, labels, report,
      header.flatMap(r => byId[r.id]), footer.flatMap(r => byId[r.id]), { diagram });

    const props = { [env.titleProp()]: { title: rt(title.trim()) } };
    for (const [name, [kind, value]] of Object.entries(PAGE_SETUP.properties)) {
      props[name] = { [kind]: { name: value } };
    }
    props.Owner = { relation: [{ id: ownerPage }] };

    const pageBody = {
      parent: { type: "data_source_id", data_source_id: env.vln() },
      properties: props,
    };
    // The Writer can only insert, so the icon has to ride along with the
    // create; there is no second call that could set it afterwards. If Notion
    // refuses the icon, the experiment still matters more than its icon.
    let created;
    try {
      created = await write("/pages", { ...pageBody, icon: PAGE_SETUP.icon });
    } catch (e) {
      if (e.status !== 400) throw e;
      report.push(`page icon not set (${e.message})`);
      created = await write("/pages", pageBody);
    }

    // Past this point the page exists, so a failure leaves a partial
    // experiment rather than nothing. Report where it is either way.
    const url = `https://www.notion.so/${created.id.replaceAll("-", "")}`;
    try {
      for (const op of ops) {
        if (op.op === "blocks") {
          await appendTree(created.id, op.blocks, (parent, children) =>
            notion(`/blocks/${parent}/children`, { token: env.writer(), version: VERSION, method: "PATCH", body: { children } }));
        } else {
          await write("/databases", {
            parent: { type: "page_id", page_id: created.id },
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