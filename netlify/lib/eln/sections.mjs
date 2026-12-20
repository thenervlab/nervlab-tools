// Splitting a module into the five sections, and the tidying that only makes
// sense once several modules have been merged into one page.
import { mk, plain } from "./blocks.mjs";

export const SECTIONS = ["Pre-checks", "Protocol", "Post-checks", "Data", "More information"];
export const DEDUPED_SECTIONS = new Set(["Pre-checks", "Post-checks"]);
export const TOGGLED_SECTIONS = new Set(["Data", "More information"]);

const STAGE_RE = /Stage\s*#\s*:/;

export function sectionOf(block) {
  if (!block.type?.startsWith("heading_")) return null;
  const text = plain(block).replace(/:+$/, "").trim().toLowerCase();
  return SECTIONS.find(name => text === name.toLowerCase()) || null;
}

export function splitSections(tree, report, moduleName) {
  const out = Object.fromEntries(SECTIONS.map(n => [n, []]));
  let current = null;
  for (const blk of tree) {
    const name = sectionOf(blk);
    if (name) { current = name; continue; }
    if (current === null) {
      if (blk.type?.startsWith("heading_") && plain(blk)) {
        report.push(`${moduleName}: heading '${plain(blk)}' is not a known section and its content would be lost`);
      }
      current = "Protocol";
      report.push(`${moduleName}: content before the first section heading was treated as Protocol`);
    }
    out[current].push(blk);
  }
  return out;
}

// Eight modules' worth of pre-checks runs to a page of its own otherwise.
// Short lists are left alone, since columns only help once scrolling does.
export function columnise(blocks, columns = 3) {
  if (blocks.length < columns * 3) return blocks;
  const size = Math.ceil(blocks.length / columns);
  const groups = [];
  for (let i = 0; i < blocks.length; i += size) groups.push(blocks.slice(i, i + size));
  const full = groups.filter(g => g.length);
  if (full.length < 2) return blocks;
  return [mk("column_list", { children: full.map(g => mk("column", { children: g })) })];
}

// Several modules legitimately ask for the same reagent or piece of kit, and
// repeating it on the assembled page makes the list harder to work through.
// Only childless blocks with identical type and text collapse; the first
// occurrence keeps its position.
export function dedupe(blocks, report, label) {
  const seen = new Set();
  const out = [];
  let dropped = 0;
  for (const blk of blocks) {
    const kind = blk.type || "";
    const hasKids = Boolean(blk[kind]?.children?.length);
    const text = plain(blk);
    const key = `${kind}\u0000${text.toLowerCase()}`;
    if (text && !hasKids && seen.has(key)) { dropped += 1; continue; }
    if (text && !hasKids) seen.add(key);
    out.push(blk);
  }
  if (dropped) {
    report.push(`${label}: collapsed ${dropped} duplicate ${dropped === 1 ? "entry" : "entries"}`);
  }
  return out;
}

// "Stage #:" becomes a running number across the whole assembled page, so the
// bench steps read 1..n rather than restarting inside every module. The
// counter is a box so it carries through the recursion.
export function renumberStages(blocks, counter) {
  for (const blk of blocks) {
    const kind = blk.type || "";
    const runs = blk[kind]?.rich_text || [];
    for (const run of runs) {
      const content = run.text?.content || "";
      if (STAGE_RE.test(content)) {
        run.text.content = content.replace(STAGE_RE, `Stage ${counter.n}:`);
        counter.n += 1;
        break;
      }
    }
    for (const child of blk[kind]?.children || []) renumberStages([child], counter);
  }
  return blocks;
}

/* Notion numbers a list by counting consecutive sibling items, so every
   toggle starts again at 1. list_start_index, set on the first item of a
   run, overrides that - which keeps them real list blocks that still
   renumber themselves when someone inserts a step.

   The count carries into a toggle's children, because that is the whole
   point; a sub-list hanging off one item gets its own count, since it is a
   list in its own right. */
export function numberRuns(blocks, state = { n: 1 }) {
  let inRun = false;
  for (const blk of blocks) {
    const kind = blk.type;
    if (kind === "numbered_list_item") {
      if (!inRun) {
        if (state.n > 1) blk.numbered_list_item.list_start_index = state.n;
        inRun = true;
      }
      state.n += 1;
      const kids = blk.numbered_list_item.children;
      if (kids?.length) numberRuns(kids, { n: 1 });
    } else {
      inRun = false;
      const kids = blk[kind]?.children;
      if (kids?.length) numberRuns(kids, state);
    }
  }
  return state.n - 1;
}