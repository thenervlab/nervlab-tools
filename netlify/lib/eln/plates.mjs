// Placeholders, plate layouts, and the transfection calculator.
import { mk, rt, plain } from "./blocks.mjs";

const PLACEHOLDER_RE = /^\{\{\s*([a-z_]+)\s*\}\}$/i;

export const PLATES = {
  "6 well": [2, 3], "12 well": [3, 4], "18 well": [3, 6],
  "24 well": [4, 6], "48 well": [6, 8],
  // SiMPull gaskets: 5 rows of 10, so rows run A-E and columns 1-10.
  "50 well": [5, 10],
  "96 well": [8, 12],
};

/* A default layout is typed into Notion by hand, so "96-well" and "96 Well"
   have to mean "96 well". Anything that still does not match is dropped
   rather than carried as a format the assembler would refuse. */
const PLATE_KEYS = new Map(Object.keys(PLATES).map(k => [k.replace(/\W/g, "").toLowerCase(), k]));
export const canonPlate = s => PLATE_KEYS.get(String(s || "").replace(/\W/g, "").toLowerCase()) || null;

const nameOf = blk => {
  const m = PLACEHOLDER_RE.exec(plain(blk));
  return m ? m[1].toLowerCase() : null;
};
const childrenOf = blk => blk[blk.type || ""]?.children;

// Replace EVERY {{placeholder}} of this name. More than one module can ask
// for the same thing, and a placeholder left unfilled prints as literal
// {{...}} on the page. makeContent is called per placement so no two
// placements share block objects.
export function substituteAll(blocks, name, makeContent) {
  let count = 0, i = 0;
  while (i < blocks.length) {
    if (nameOf(blocks[i]) === name) {
      const content = makeContent();
      blocks.splice(i, 1, ...content);
      i += content.length;
      count += 1;
      continue;
    }
    const kids = childrenOf(blocks[i]);
    if (kids) count += substituteAll(kids, name, makeContent);
    i += 1;
  }
  return count;
}

export function leftoverPlaceholders(blocks, found = []) {
  for (const blk of blocks) {
    const n = nameOf(blk);
    if (n) found.push(n);
    const kids = childrenOf(blk);
    if (kids) leftoverPlaceholders(kids, found);
  }
  return found;
}

// Unlike a plate layout this marks a spot rather than filling it: a database
// cannot be a child of a toggle, so the calculator is created at page level
// just after the block that asked for it.
export function takePlaceholder(blocks, name) {
  for (let i = 0; i < blocks.length; i++) {
    if (nameOf(blocks[i]) === name) { blocks.splice(i, 1); return true; }
    const kids = childrenOf(blocks[i]);
    if (kids && takePlaceholder(kids, name)) return true;
  }
  return false;
}

export function plateTable(fmt) {
  const [rows, cols] = PLATES[fmt];
  const cells = [[rt("")].concat(Array.from({ length: cols }, (_, c) => rt(String(c + 1))))];
  for (let r = 0; r < rows; r++) {
    cells.push([rt(String.fromCharCode(65 + r))].concat(Array.from({ length: cols }, () => rt(""))));
  }
  return mk("table", {
    table_width: cols + 1, has_column_header: true, has_row_header: true,
    children: cells.map(row => mk("table_row", { cells: row })),
  });
}

// Just the table: the module's own text already says what the layout is for,
// so a line naming the format only repeats it.
export const plateBlocks = specs => specs.map(fmt => {
  if (!(fmt in PLATES)) throw new Error(`unknown plate format: ${fmt}`);
  return plateTable(fmt);
});

// Plate specs: "12 well" for every placeholder on the page, or
// "Cell lysis=96 well+6 well" for one module's placeholders only. A
// per-module spec overrides the general one for that module.
export function parsePlateSpecs(values, report) {
  const def = [], perModule = {};
  for (const value of values) {
    const at = value.indexOf("=");
    if (at !== -1) {
      perModule[value.slice(0, at).trim().toLowerCase()] =
        value.slice(at + 1).split("+").map(f => f.trim());
    } else {
      def.push(value.trim());
    }
  }
  for (const fmt of def.concat(Object.values(perModule).flat())) {
    if (!(fmt in PLATES)) {
      throw new Error(`unknown plate format: ${fmt}\nknown: ${Object.keys(PLATES).join(", ")}`);
    }
  }
  return { def, perModule };
}

/* ---------- transfection calculator ---------- */

export const NAME = {
  title: "DNA stock details", construct: "1. Construct",
  dna_conc: "2. [DNA] ng/ul", well_size: "3. Well size",
  num_wells: "4. Num. wells", complex_sfm: "5. COMPLEX-SFM",
  complex_dna: "6. COMPLEX-DNA", complex_plus: "7. COMPLEX-PLUS",
  lipo_sfm: "8. LIPO-SFM", lipo_lipo: "9. LIPO-LIPO",
};

// Numeric prefixes on the names above fix the column order, which Notion
// sorts alphabetically. That frees definition order to satisfy the other
// constraint: a formula can only reference a property defined before it.
export const BASE = {
  SFM: { "6 well": 100, "12 well": 50, "18 well": 5, "24 well": 25, "48 well": 12.5, "96 well": 5, T25: 250, T75: 750 },
  DNA: { "6 well": 2.5, "12 well": 1, "18 well": 0.1, "24 well": 0.5, "48 well": 0.25, "96 well": 0.1, T25: 14, T75: 40 },
  PLUS: { "6 well": 5, "12 well": 2, "18 well": 0.2, "24 well": 1, "48 well": 0.5, "96 well": 0.2, T25: 26, T75: 80 },
  LIPO: { "6 well": 7.5, "12 well": 3, "18 well": 0.3, "24 well": 1.5, "48 well": 0.75, "96 well": 0.3, T25: 20, T75: 60 },
};

function switchExpr(mapping, fallback = 0) {
  let expr = String(fallback);
  for (const [size, value] of Object.entries(mapping).reverse()) {
    expr = `if(prop("${NAME.well_size}") == "${size}", ${value}, ${expr})`;
  }
  return expr;
}

export function derivedFormulas() {
  const b = Object.fromEntries(Object.entries(BASE).map(([k, m]) => [k, `(${switchExpr(m)})`]));
  const nw = `prop("${NAME.num_wells}")`;
  return [
    [NAME.complex_dna, `round(((${nw} * ${b.DNA} * 1000) / prop("${NAME.dna_conc}")) * 10) / 10`],
    [NAME.complex_plus, `${nw} * ${b.PLUS}`],
    [NAME.complex_sfm, `round((${nw} * ${b.SFM} - (prop("${NAME.complex_dna}") + prop("${NAME.complex_plus}"))) * 10) / 10`],
    [NAME.lipo_sfm, `${nw} * ${b.SFM}`],
    [NAME.lipo_lipo, `${nw} * ${b.LIPO}`],
  ];
}

export function calculatorSchema(reagentsDataSource) {
  const props = {
    [NAME.title]: { title: {} },
    [NAME.construct]: { relation: { data_source_id: reagentsDataSource, type: "single_property", single_property: {} } },
    [NAME.dna_conc]: { number: { format: "number" } },
    [NAME.well_size]: { select: { options: Object.keys(BASE.SFM).map(name => ({ name })) } },
    [NAME.num_wells]: { number: { format: "number" } },
  };
  for (const [name, expression] of derivedFormulas()) props[name] = { formula: { expression } };
  return props;
}
