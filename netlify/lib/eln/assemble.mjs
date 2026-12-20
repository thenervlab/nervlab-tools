// Merging the selected modules into one page, and writing it.
import { callout, clean, heading, mk, rt } from "./blocks.mjs";
import { SECTIONS, DEDUPED_SECTIONS, TOGGLED_SECTIONS, splitSections, columnise, dedupe, renumberStages } from "./sections.mjs";
import { plateBlocks, substituteAll, takePlaceholder, leftoverPlaceholders } from "./plates.mjs";

const CALCULATOR = { __op__: "calculator" };

const SPLIT_EMOJI = "\u{1f500}";   // the sample divides
const JOIN_EMOJI = "\u{1f517}";    // the arms come back together

const splitCallout = (item, labels) => callout(
  `After ${labels.get(item.from.id)} the sample splits ${item.into.length} ways: `
  + item.into.map((k, i) => `${String.fromCharCode(65 + i)} \u2014 ${labels.get(k.id)}`).join("; "),
  SPLIT_EMOJI, "blue_background");

const joinCallout = (item, labels) => callout(
  `${item.from.map(f => labels.get(f.id)).join(" and ")} recombine here.`,
  JOIN_EMOJI, "blue_background");

/* Assemble the page from an ordered plan.

   `page` comes from pageOrder(): modules interleaved with the splits, branch
   markers and joins that make the shape legible. Splits and joins only reach
   the Protocol section - Pre-checks and Post-checks merge across the whole
   experiment, and Data and More information keep one entry per module use,
   which is what the repeat letters are for.

   Returns ops: {op:"blocks", blocks:[...]} or {op:"calculator"}.          */
export function assemble(page, trees, labels, report, header = [], footer = [], opts = {}) {
  const buckets = Object.fromEntries(SECTIONS.map(n => [n, []]));
  const counter = { n: 1 };
  let pendingBranch = null;

  for (const item of page) {
    if (item.kind === "split") { buckets.Protocol.push(splitCallout(item, labels)); continue; }
    if (item.kind === "join") { buckets.Protocol.push(joinCallout(item, labels)); continue; }
    if (item.kind === "branch") {
      // The arm's first module carries the branch letter in its own heading,
      // rather than a heading of its own immediately above an identical one.
      pendingBranch = `Branch ${item.letter}`;
      continue;
    }

    const node = item.node;
    const label = labels.get(node.id) || node.module;
    const tree = trees[node.moduleId] || [];
    const parts = splitSections(tree, report, label);
    const formats = node.plates || [];
    let filled = 0;

    for (const name of SECTIONS) {
      let cleaned = parts[name].map(b => clean(b, report));
      if (name === "Protocol") renumberStages(cleaned, counter);
      if (formats.length) filled += substituteAll(cleaned, "plate_layout", () => plateBlocks(formats));
      if (!cleaned.length) continue;

      const wantsCalculator = takePlaceholder(cleaned, "transfection_calculator");

      if (name === "Protocol") {
        const heading = pendingBranch ? `${pendingBranch} \u2014 ${label}` : label;
        cleaned = [mk("heading_3", { rich_text: rt(heading), color: "blue" }), ...cleaned];
      } else if (TOGGLED_SECTIONS.has(name)) {
        cleaned = [mk("heading_3", { rich_text: rt(label), color: "blue", is_toggleable: true, children: cleaned })];
      }

      buckets[name].push(...cleaned);
      if (wantsCalculator) buckets[name].push(CALCULATOR);
    }

    // The letter belongs to the first module of the arm only.
    if (parts.Protocol.length) pendingBranch = null;

    const counts = SECTIONS.filter(n => parts[n].length).map(n => `${n} ${parts[n].length}`);
    report.push(`${label}: ${counts.join(", ") || "empty, contributes nothing"}`);
    if (filled) report.push(`${label}: ${filled} plate layout${filled > 1 ? "s" : ""} (${formats.join(", ")})`);
  }

  if (opts.diagram) {
    buckets["More information"].push(
      mk("heading_3", {
        rich_text: rt("Workflow"), color: "blue", is_toggleable: true, children: [
          mk("code", { rich_text: rt(opts.diagram), language: "mermaid" }),
        ]
      }));
  }

  for (const name of DEDUPED_SECTIONS) {
    buckets[name] = dedupe(buckets[name], report, name);
    const before = buckets[name].length;
    buckets[name] = columnise(buckets[name]);
    if (buckets[name].length !== before) report.push(`${name}: ${before} items laid out in columns`);
  }

  const ops = [];
  let run = header.map(b => clean(b, report));

  for (const name of SECTIONS) {
    run.push(heading(name));
    for (const blk of buckets[name]) {
      if (blk.__op__ === "calculator") {
        ops.push({ op: "blocks", blocks: run });
        ops.push({ op: "calculator", blocks: null });
        run = [];
      } else run.push(blk);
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