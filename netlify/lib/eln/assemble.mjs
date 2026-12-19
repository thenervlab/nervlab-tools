// Merging the selected modules into one page, and writing it.
import { clean, heading, mk, rt } from "./blocks.mjs";
import { SECTIONS, DEDUPED_SECTIONS, TOGGLED_SECTIONS, splitSections, columnise, dedupe, renumberStages } from "./sections.mjs";
import { parsePlateSpecs, plateBlocks, substituteAll, takePlaceholder, leftoverPlaceholders } from "./plates.mjs";

const CALCULATOR = { __op__: "calculator" };

// Returns a list of ops: {op:"blocks", blocks:[...]} or {op:"calculator"}.
export function assemble(selected, trees, plates, report, header = [], footer = []) {
  const buckets = Object.fromEntries(SECTIONS.map(n => [n, []]));
  const counter = { n: 1 };
  const { def: defaultPlates, perModule } = parsePlateSpecs(plates, report);
  const unused = new Set(Object.keys(perModule));

  for (const mod of selected) {
    const parts = splitSections(trees[mod.id], report, mod.name);
    const formats = perModule[mod.name.toLowerCase()] || defaultPlates;
    unused.delete(mod.name.toLowerCase());
    let filled = 0;

    for (const name of SECTIONS) {
      let cleaned = parts[name].map(b => clean(b, report));
      if (name === "Protocol") renumberStages(cleaned, counter);
      // Filled per module, while it is still known which module the
      // placeholder came from - two modules can want different plates.
      if (formats.length) filled += substituteAll(cleaned, "plate_layout", () => plateBlocks(formats));
      if (!cleaned.length) continue;

      const wantsCalculator = takePlaceholder(cleaned, "transfection_calculator");

      if (name === "Protocol") {
        cleaned = [mk("heading_3", { rich_text: rt(mod.name), color: "blue" }), ...cleaned];
      } else if (TOGGLED_SECTIONS.has(name)) {
        // A toggleable heading is both the blue H3 label and the fold, so it
        // does the job of a heading and a toggle at once.
        cleaned = [mk("heading_3", { rich_text: rt(mod.name), color: "blue", is_toggleable: true, children: cleaned })];
      }

      buckets[name].push(...cleaned);
      if (wantsCalculator) buckets[name].push(CALCULATOR);
    }

    const counts = SECTIONS.filter(n => parts[n].length).map(n => `${n} ${parts[n].length}`);
    report.push(`${mod.name}: ${counts.join(", ")}`);

    if (filled) {
      report.push(`${mod.name}: ${filled} plate layout${filled > 1 ? "s" : ""} (${formats.join(", ")})`);
    } else if (mod.plates) {
      report.push(`${mod.name} is marked as using plate layouts but has no {{plate_layout}} placeholder`);
    }
  }

  for (const name of unused) report.push(`plate spec names '${name}', which is not a selected module`);

  for (const name of DEDUPED_SECTIONS) {
    buckets[name] = dedupe(buckets[name], report, name);
    const before = buckets[name].length;
    buckets[name] = columnise(buckets[name]);
    if (buckets[name].length !== before) report.push(`${name}: ${before} items laid out in columns`);
  }

  // Header and footer modules are emitted verbatim, not split by section.
  const ops = [];
  let run = header.map(b => clean(b, report));

  for (const name of SECTIONS) {
    run.push(heading(name));
    for (const blk of buckets[name]) {
      if (blk.__op__ === "calculator") {
        ops.push({ op: "blocks", blocks: run });
        ops.push({ op: "calculator", blocks: null });
        run = [];
      } else {
        run.push(blk);
      }
    }
  }

  run.push(...footer.map(b => clean(b, report)));

  const left = leftoverPlaceholders(run)
    .concat(ops.filter(o => o.op === "blocks").flatMap(o => leftoverPlaceholders(o.blocks)));
  for (const name of [...new Set(left)].sort()) {
    report.push(`{{${name}}} was not filled and will print as text`);
  }

  ops.push({ op: "blocks", blocks: run });
  return ops.filter(o => o.op !== "blocks" || o.blocks.length);
}

// Invalid without their children, so those stay in the same request.
const INLINE_CHILDREN = new Set(["table", "column_list", "column"]);

// Notion limits how deeply children may be nested within one append, and
// reading a page back to find nested ids needs read permission the Writer
// does not have. The append response returns the blocks it created, in
// order, with their ids - so each level is created from the one above it.
export async function appendTree(parentId, blocks, notionCall) {
  const payload = [], pending = [];
  for (const blk of blocks) {
    const kind = blk.type;
    let kids = null;
    if (!INLINE_CHILDREN.has(kind)) {
      kids = blk[kind].children || null;
      delete blk[kind].children;
    }
    payload.push(blk);
    pending.push(kids);
  }

  const created = [];
  for (let i = 0; i < payload.length; i += 100) {
    const res = await notionCall(parentId, payload.slice(i, i + 100));
    created.push(...(res.results || []));
  }

  for (let i = 0; i < created.length; i++) {
    if (pending[i]) await appendTree(created[i].id, pending[i], notionCall);
  }
}
