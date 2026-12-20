"""
NERVLAB experiment builder - module assembler.

Reads modules from the Modules database and writes an assembled experiment
page into the VLN. Supersedes test_builder.py.

Two modes:

    python assemble.py inspect
        Read-only. Lists modules and reports the structure of each: which
        sections were found, unrecognised headings, stage markers,
        placeholders and their nesting depth, and how images are hosted.
        Run this first - it validates every assumption the builder makes.

    python assemble.py build "Cell plating" "Plasmid transfection" \
        --title "EXP-DMC014: HERV-K Env transfection" \
        --entry-key EXP-DMC014 --plate "12 well" --dry-run
        Drop --dry-run to actually write.

Environment:
    NOTION_READER_TOKEN        Modules DB (+ Team, if Owner is a relation)
    NOTION_WRITER_TOKEN        VLN + Reagents, insert content only
    MODULES_DATA_SOURCE_ID
    VLN_DATA_SOURCE_ID
    REAGENTS_DATA_SOURCE_ID
    VLN_TITLE_PROP             default "Name"
    OWNER_PAGE_ID              your row in the Team database; required
                               for a real build, because the experiment
                               number is assigned by a Notion automation
                               that fires when Owner is set
"""

import argparse
import csv
import io
import json
import os
from urllib.parse import unquote
import re
import sys
import time

import requests

API = "https://api.notion.com/v1"
VERSION = "2026-03-11"

READER = os.environ.get("NOTION_READER_TOKEN", "")
WRITER = os.environ.get("NOTION_WRITER_TOKEN", "")
MODULES_DS = os.environ.get("MODULES_DATA_SOURCE_ID", "")
VLN_DS = os.environ.get("VLN_DATA_SOURCE_ID", "")
REAGENTS_DS = os.environ.get("REAGENTS_DATA_SOURCE_ID", "")
VLN_TITLE_PROP = os.environ.get("VLN_TITLE_PROP", "Name")
OWNER_PAGE_ID = os.environ.get("OWNER_PAGE_ID")

# Modules database property names.
# Relation to other modules: the usual chain, not a hard prerequisite.
# Several entries mean ANY of them satisfies it, not all. Material can
# always come from storage instead, so an absent one only suggests.
MOD_FOLLOWS = "Comes after"
MOD_ARCHIVE = "Archive?"
MOD_REQUIRED_BY = "Comes before"
MOD_PLATES = "Uses plate layouts?"
MOD_CATEGORY = "Category"
# Select property. "Header" and "Footer" modules are always included, at the
# top and bottom of the page, and are not split into sections. Anything else
# (or missing) is an ordinary module.
MOD_ROLE = "Role"

# Section headings, in the order they appear on the assembled page.
SECTIONS = ["Pre-checks", "Protocol", "Post-checks", "Data", "More information"]

PAGE_SETUP = {
    "icon": "\U0001f9ea",          # emoji, or an https URL to a hosted image
    # Entry Key is set by a Notion automation when Owner is filled in, so
    # nothing here writes it - two writers on one field disagree silently.
    "properties": {
        "Type": ("select", "Experiment"),
        "Status": ("status", "Planning"),
    },
}

WARN = "\u26a0\ufe0f"

# Set by --dry-run. Media re-hosting calls the API, so it is skipped.
DRY_RUN = False
# Set by --skip-uploads, for when the Writer lacks file-upload permission.
SKIP_UPLOADS = False

STAGE_RE = re.compile(r"Stage\s*#\s*:")
PLACEHOLDER_RE = re.compile(r"^\{\{\s*([a-z_]+)\s*\}\}$", re.I)


# --- transport ---------------------------------------------------------------

def call(method, path, token, **kw):
    r = requests.request(
        method, f"{API}{path}",
        headers={"Authorization": f"Bearer {token}",
                 "Notion-Version": VERSION,
                 "Content-Type": "application/json"},
        timeout=60, **kw)
    if not r.ok:
        raise RuntimeError(f"{method} {path} -> {r.status_code}: {r.text[:400]}")
    return r.json()


# --- rich text / blocks ------------------------------------------------------

def rt(s):
    return [{"type": "text", "text": {"content": s}}]


def plain(block):
    kind = block.get("type", "")
    runs = block.get(kind, {}).get("rich_text") or []
    return "".join(r.get("plain_text", r.get("text", {}).get("content", ""))
                   for r in runs).strip()


def mk(kind, **payload):
    return {"object": "block", "type": kind, kind: payload}


def callout(text, emoji, color="default"):
    return mk("callout", rich_text=rt(text),
              icon={"type": "emoji", "emoji": emoji}, color=color)


def heading(text, level=2):
    return mk(f"heading_{level}", rich_text=rt(text),
              color="blue_background")


NULL_OK = {"synced_from"}

# Fields the API returns on read but refuses on write ("should be not
# present"). Add any new one the append error names.
READ_ONLY = {"list_format", "merged_cells"}
NO_RECURSE = {"child_page", "child_database", "unsupported"}


def prune(obj):
    if isinstance(obj, dict):
        return {k: prune(v) for k, v in obj.items()
                if v is not None or k in NULL_OK}
    if isinstance(obj, list):
        return [prune(v) for v in obj]
    return obj


def children_of(block_id, token):
    out, cursor = [], None
    while True:
        q = f"?start_cursor={cursor}&page_size=100" if cursor else "?page_size=100"
        page = call("GET", f"/blocks/{block_id}/children{q}", token)
        out += page["results"]
        if not page.get("has_more"):
            return out
        cursor = page["next_cursor"]


def read_tree(block_id, token):
    """Raw blocks with children attached under _children, ids intact."""
    out = []
    for blk in children_of(block_id, token):
        if blk.get("has_children") and blk["type"] not in NO_RECURSE:
            blk["_children"] = read_tree(blk["id"], token)
        out.append(blk)
    return out


# --- images ------------------------------------------------------------------

def import_file(url, filename, token):
    """Re-host a file via Notion's indirect import. Returns a file_upload id."""
    up = call("POST", "/file_uploads", token, json={
        "mode": "external_url", "external_url": url, "filename": filename})
    for _ in range(20):
        if up.get("status") == "uploaded":
            return up["id"]
        if up.get("status") == "failed":
            raise RuntimeError(up.get("file_import_result", "import failed"))
        time.sleep(1.5)
        up = call("GET", f"/file_uploads/{up['id']}", token)
    raise RuntimeError("import timed out")


# Block types that carry a file or an external URL. All of them share the
# same problem: a Notion-hosted file comes back as a signed URL that expires.
MEDIA = {"image", "file", "pdf", "video", "audio"}


def rehost_media(blk, token, report):
    """Notion-hosted files expire, so re-import them; external ones copy."""
    kind = blk["type"]
    body = blk[kind]
    caption = prune(body.get("caption") or [])

    if body.get("type") == "external":
        return mk(kind, type="external",
                  external={"url": body["external"]["url"]}, caption=caption)

    url = body.get("file", {}).get("url") or ""
    name = url.split("?")[0].rsplit("/", 1)[-1] or kind

    if DRY_RUN:
        report.append(f"would re-host {kind} '{name}'")
        return callout(f"[dry run: {name}]", WARN, "yellow_background")

    if SKIP_UPLOADS:
        report.append(f"{kind} '{name}' left out (uploads disabled)")
        return callout(f"[{kind} not copied: {name}]", WARN, "yellow_background")

    try:
        upload_id = import_file(url, name, token)
        return mk(kind, type="file_upload",
                  file_upload={"id": upload_id}, caption=caption)
    except Exception as exc:
        report.append(f"{kind} '{name}' could not be re-hosted: {exc}")
        return callout(f"[{kind} could not be copied: {name}]",
                       WARN, "red_background")


# --- cleaning ----------------------------------------------------------------

def clean(blk, token, report):
    kind = blk["type"]

    if kind in MEDIA:
        return rehost_media(blk, token, report)

    if kind == "unsupported":
        under = blk.get("unsupported", {}).get("block_type", "unknown")
        report.append(f"unsupported block ({under}) replaced with a note")
        return callout(f"[{under} block - cannot be copied via the API]",
                       "⚠️", "red_background")

    if kind == "child_database":
        name = blk.get("child_database", {}).get("title", "")
        report.append(f"inline database '{name}' cannot be copied")
        return callout(f"[inline database '{name}' - rebuilt separately]",
                       "⚠️", "yellow_background")

    payload = prune(dict(blk[kind]))
    payload.pop("children", None)
    for key in READ_ONLY:
        payload.pop(key, None)
    kids = blk.get("_children")
    if kids:
        payload["children"] = [clean(c, token, report) for c in kids]
    return {"object": "block", "type": kind, kind: payload}


# --- section splitting -------------------------------------------------------

def section_of(block):
    if not block["type"].startswith("heading_"):
        return None
    text = plain(block).rstrip(":").strip()
    for name in SECTIONS:
        if text.lower() == name.lower():
            return name
    return None


def split_sections(tree, report, module_name):
    """Top-level headings matching SECTIONS delimit the module's content."""
    out = {name: [] for name in SECTIONS}
    current = None
    for blk in tree:
        name = section_of(blk)
        if name:
            current = name
            continue
        if current is None:
            if blk["type"].startswith("heading_") and plain(blk):
                report.append(
                    f"{module_name}: heading '{plain(blk)}' is not a known "
                    f"section and its content would be lost")
            current = "Protocol"
            report.append(f"{module_name}: content before the first section "
                          f"heading was treated as Protocol")
        out[current].append(blk)
    return out


def columnise(blocks, columns=3):
    """Lay a long check-list out side by side.

    Eight modules' worth of pre-checks runs to a page of its own otherwise.
    Short lists are left alone, since columns only help once scrolling does.
    """
    if len(blocks) < columns * 3:
        return blocks
    size = -(-len(blocks) // columns)
    groups = [blocks[i:i + size] for i in range(0, len(blocks), size)]
    groups = [g for g in groups if g]
    if len(groups) < 2:
        return blocks
    return [mk("column_list",
               children=[mk("column", children=g) for g in groups])]


def dedupe(blocks, report, label):
    """Collapse exact duplicate lines. Used for the check-lists only.

    Several modules legitimately ask for the same reagent or equipment, and
    repeating it on the assembled page makes the list harder to work through.
    Only childless blocks with identical type and text are collapsed; the
    first occurrence keeps its position.
    """
    seen, out, dropped = set(), [], 0
    for blk in blocks:
        kind = blk.get("type", "")
        has_kids = bool(blk.get(kind, {}).get("children"))
        text = plain(blk)
        key = (kind, text.lower())
        if text and not has_kids and key in seen:
            dropped += 1
            continue
        if text and not has_kids:
            seen.add(key)
        out.append(blk)
    if dropped:
        report.append(f"{label}: collapsed {dropped} duplicate "
                      f"{'entry' if dropped == 1 else 'entries'}")
    return out


# --- stage renumbering -------------------------------------------------------

def renumber_stages(blocks, counter):
    """Replace 'Stage #:' with a running number, preserving formatting."""
    for blk in blocks:
        kind = blk.get("type", "")
        runs = blk.get(kind, {}).get("rich_text") or []
        for run in runs:
            content = run.get("text", {}).get("content", "")
            if STAGE_RE.search(content):
                run["text"]["content"] = STAGE_RE.sub(
                    f"Stage {counter[0]}:", content, count=1)
                counter[0] += 1
                break
        for child in blk.get(kind, {}).get("children", []) or []:
            renumber_stages([child], counter)
    return blocks


# --- placeholders ------------------------------------------------------------

def find_placeholders(tree, depth=1, path=()):
    found = []
    for blk in tree:
        m = PLACEHOLDER_RE.match(plain(blk))
        if m:
            found.append({"name": m.group(1).lower(), "depth": depth,
                          "path": path})
        kids = blk.get("_children") or blk.get(blk["type"], {}).get("children")
        if kids:
            found += find_placeholders(kids, depth + 1,
                                       path + (plain(blk) or blk["type"],))
    return found


def media_url(blk):
    """Where the file actually is: a public URL, or a signed one that expires."""
    kind = blk["type"]
    body = blk.get(kind, {})
    if body.get("type") == "external":
        return body.get("external", {}).get("url", "")
    return body.get("file", {}).get("url", "")


def media_name(blk):
    """The original filename, as Notion stores it before signing the URL."""
    bare = media_url(blk).split("?")[0].rsplit("/", 1)[-1]
    return unquote(bare) or blk["type"]


def find_media(tree, path=()):
    """Every image/file/pdf/video/audio block, with the headings above it."""
    found = []
    for blk in tree:
        if blk["type"] in MEDIA:
            body = blk.get(blk["type"], {})
            found.append({
                "block_id": blk.get("id", ""),
                "kind": blk["type"],
                "hosting": body.get("type") or "unknown",
                "name": media_name(blk),
                "url": media_url(blk),
                "caption": plain({"type": "paragraph",
                                  "paragraph": {"rich_text":
                                                body.get("caption") or []}}),
                "path": path,
            })
        kids = blk.get("_children") or blk.get(blk["type"], {}).get("children")
        if kids:
            found += find_media(kids, path + (plain(blk) or blk["type"],))
    return found


def media_slug(module, index, filename):
    """A predictable hosted name, so URLs can be written before uploading."""
    ext = os.path.splitext(filename)[1].lower() or ".png"
    stem = re.sub(r"[^a-z0-9]+", "-", module.lower()).strip("-")
    return f"{stem}-{index:02d}{ext}"


def substitute_all(blocks, name, make_content):
    """Replace EVERY {{placeholder}} of this name in the tree.

    More than one module can ask for the same thing - a plate layout is
    wanted by both the transfection and the lysis module, say - and a
    placeholder left unfilled shows as literal {{...}} text on the page.
    make_content is called per placement so the blocks are never shared.
    """
    count, i = 0, 0
    while i < len(blocks):
        blk = blocks[i]
        m = PLACEHOLDER_RE.match(plain(blk))
        if m and m.group(1).lower() == name:
            content = make_content()
            blocks[i:i + 1] = content
            i += len(content)
            count += 1
            continue
        kind = blk.get("type", "")
        kids = blk.get(kind, {}).get("children")
        if kids:
            count += substitute_all(kids, name, make_content)
        i += 1
    return count


def leftover_placeholders(blocks, found=None):
    """Any {{placeholder}} still unfilled - it would print literally."""
    found = found if found is not None else []
    for blk in blocks:
        m = PLACEHOLDER_RE.match(plain(blk))
        if m:
            found.append(m.group(1).lower())
        kind = blk.get("type", "")
        kids = blk.get(kind, {}).get("children")
        if kids:
            leftover_placeholders(kids, found)
    return found


def take_placeholder(blocks, name):
    """Remove a {{placeholder}} anywhere in the tree. Returns True if found.

    Unlike the plate layouts, this one marks a spot rather than filling it:
    a database cannot be a child of a toggle, so the calculator is created
    at page level just after the block that asked for it.
    """
    for i, blk in enumerate(blocks):
        m = PLACEHOLDER_RE.match(plain(blk))
        if m and m.group(1).lower() == name:
            blocks.pop(i)
            return True
        kind = blk.get("type", "")
        kids = blk.get(kind, {}).get("children")
        if kids and take_placeholder(kids, name):
            return True
    return False


# --- plate layouts -----------------------------------------------------------

PLATES = {"6 well": (2, 3), "12 well": (3, 4), "18 well": (3, 6),
          "24 well": (4, 6), "48 well": (6, 8), "96 well": (8, 12)}


def plate_table(fmt):
    rows, cols = PLATES[fmt]
    cells = [[rt("")] + [rt(str(c + 1)) for c in range(cols)]]
    for r in range(rows):
        cells.append([rt(chr(65 + r))] + [rt("") for _ in range(cols)])
    return mk("table", table_width=cols + 1, has_column_header=True,
              has_row_header=True,
              children=[mk("table_row", cells=row) for row in cells])


def plate_blocks(specs):
    out = []
    for fmt in specs:
        if fmt not in PLATES:
            raise SystemExit(f"unknown plate format: {fmt}")
        # Just the table: the module's own text already says what the layout
        # is for, so a line naming the format only repeats it.
        out.append(plate_table(fmt))
    return out


# --- transfection calculator -------------------------------------------------

NAME = {
    "title": "DNA stock details", "construct": "1. Construct",
    "dna_conc": "2. [DNA] ng/ul", "well_size": "3. Well size",
    "num_wells": "4. Num. wells", "complex_sfm": "5. COMPLEX-SFM",
    "complex_dna": "6. COMPLEX-DNA", "complex_plus": "7. COMPLEX-PLUS",
    "lipo_sfm": "8. LIPO-SFM", "lipo_lipo": "9. LIPO-LIPO",
}

BASE = {
    "SFM": {"6 well": 100, "12 well": 50, "18 well": 5, "24 well": 25,
            "48 well": 12.5, "96 well": 5, "T25": 250, "T75": 750},
    "DNA": {"6 well": 2.5, "12 well": 1, "18 well": 0.1, "24 well": 0.5,
            "48 well": 0.25, "96 well": 0.1, "T25": 14, "T75": 40},
    "PLUS": {"6 well": 5, "12 well": 2, "18 well": 0.2, "24 well": 1,
             "48 well": 0.5, "96 well": 0.2, "T25": 26, "T75": 80},
    "LIPO": {"6 well": 7.5, "12 well": 3, "18 well": 0.3, "24 well": 1.5,
             "48 well": 0.75, "96 well": 0.3, "T25": 20, "T75": 60},
}


def switch(mapping, default=0):
    expr = str(default)
    for size, value in reversed(list(mapping.items())):
        expr = f'if(prop("{NAME["well_size"]}") == "{size}", {value}, {expr})'
    return expr


def derived_formulas():
    b = {k: f"({switch(m)})" for k, m in BASE.items()}
    nw = f'prop("{NAME["num_wells"]}")'
    return [
        (NAME["complex_dna"],
         f'round((({nw} * {b["DNA"]} * 1000) / prop("{NAME["dna_conc"]}")) * 10) / 10'),
        (NAME["complex_plus"], f'{nw} * {b["PLUS"]}'),
        (NAME["complex_sfm"],
         f'round(({nw} * {b["SFM"]} - (prop("{NAME["complex_dna"]}")'
         f' + prop("{NAME["complex_plus"]}"))) * 10) / 10'),
        (NAME["lipo_sfm"], f'{nw} * {b["SFM"]}'),
        (NAME["lipo_lipo"], f'{nw} * {b["LIPO"]}'),
    ]


def calculator_schema():
    props = {
        NAME["title"]: {"title": {}},
        NAME["construct"]: {"relation": {
            "data_source_id": REAGENTS_DS, "type": "single_property",
            "single_property": {}}},
        NAME["dna_conc"]: {"number": {"format": "number"}},
        NAME["well_size"]: {"select": {
            "options": [{"name": s} for s in BASE["SFM"]]}},
        NAME["num_wells"]: {"number": {"format": "number"}},
    }
    for name, expression in derived_formulas():
        props[name] = {"formula": {"expression": expression}}
    return props


def create_calculator(page_id, token):
    return call("POST", "/databases", token, json={
        "parent": {"type": "page_id", "page_id": page_id},
        "title": rt("Transfection calculator"), "is_inline": True,
        "initial_data_source": {"properties": calculator_schema()}})


# --- modules database --------------------------------------------------------

def list_modules(token):
    out, cursor = [], None
    while True:
        body = {"page_size": 100}
        if cursor:
            body["start_cursor"] = cursor
        page = call("POST", f"/data_sources/{MODULES_DS}/query", token, json=body)
        out += page["results"]
        if not page.get("has_more"):
            break
        cursor = page["next_cursor"]

    if out and not any(MOD_FOLLOWS in r["properties"] for r in out):
        present = sorted(out[0]["properties"])
        print(f"  warning: no '{MOD_FOLLOWS}' property on the Modules "
              f"database, so ordering checks are disabled.\n"
              f"           properties found: {present}\n"
              f"           set MOD_FOLLOWS at the top of this file to match.")

    modules = {}
    for row in out:
        props = row["properties"]
        title_prop = next(p for p in props.values() if p["type"] == "title")
        name = "".join(r["plain_text"] for r in title_prop["title"]).strip()
        follows = [r["id"] for r in
                   props.get(MOD_FOLLOWS, {}).get("relation", [])]
        active = not props.get(MOD_ARCHIVE, {}).get("checkbox", False)
        required_by = [r["id"] for r in
                       props.get(MOD_REQUIRED_BY, {}).get("relation", [])]
        role = ((props.get(MOD_ROLE, {}).get("select") or {}).get("name")
                or "Module")
        category = ((props.get(MOD_CATEGORY, {}).get("select") or {})
                    .get("name") or "")
        plates = props.get(MOD_PLATES, {}).get("checkbox", False)
        modules[row["id"]] = {"id": row["id"], "name": name,
                              "follows": follows, "active": active,
                              "role": role, "category": category,
                              "plates": plates, "required_by": required_by}
    return modules


def resolve_order(selected, modules):
    """Separate real errors from suggestions.

    Presence cannot be checked: a cell pellet or a miniprep may have come
    from storage rather than from an earlier module, so a prerequisite that
    is simply absent is a suggestion, never an error. Order can be checked:
    if both modules are in the experiment and the prerequisite comes second,
    that is wrong however the material was obtained. A cycle in Requires is
    a fault in the Modules database and blocks until it is fixed.
    """
    errors, suggestions = [], []
    chosen = [m["id"] for m in selected]
    position = {mid: i for i, mid in enumerate(chosen)}

    def missing(mid, seen):
        if mid in seen:
            errors.append(f"cycle in Requires at '{modules[mid]['name']}' - "
                          f"two modules each require the other")
            return []
        seen = seen | {mid}
        needs = modules[mid]["follows"]
        if not needs or any(n in position for n in needs):
            return []
        gaps = []
        for n in needs:
            if n in modules:
                gaps.append(modules[n]["name"])
                gaps += missing(n, seen)
        return gaps

    for mod in selected:
        gaps = missing(mod["id"], set())
        if gaps:
            suggestions.append(
                f"'{mod['name']}' usually follows "
                f"{' or '.join(sorted(set(gaps)))} - not selected, so the "
                f"material presumably comes from storage")
        for n in modules[mod["id"]]["follows"]:
            if n in position and position[n] > position[mod["id"]]:
                errors.append(f"'{modules[n]['name']}' comes after "
                              f"'{mod['name']}' but is required before it")

    return errors, suggestions


def suggest_next(selected, modules):
    """What usually follows the last module picked.

    Modules stop at their own boundary, so a chain that ends mid-way produces
    an experiment with no result. This reads the Required by back-link of the
    last module only - warning on every module would fire constantly, since
    plating cells and stopping there is perfectly valid.
    """
    if not selected:
        return []
    last = modules[selected[-1]["id"]]
    chosen = {m["id"] for m in selected}
    nexts = [modules[n]["name"] for n in last["required_by"]
             if n in modules and n not in chosen
             and modules[n]["active"] and modules[n]["role"] == "Module"]
    if not nexts:
        return []
    return [f"'{last['name']}' is usually followed by "
            f"{' or '.join(sorted(nexts))}"]


# --- page writing ------------------------------------------------------------

def experiment_properties(title):
    props = {VLN_TITLE_PROP: {"title": rt(title)}}
    for name, (kind, value) in PAGE_SETUP["properties"].items():
        if kind in ("select", "status"):
            props[name] = {kind: {"name": value}}
        elif kind == "rich_text":
            props[name] = {"rich_text": rt(value)}
    if OWNER_PAGE_ID:
        props["Owner"] = {"relation": [{"id": OWNER_PAGE_ID}]}
    return props


def icon_object(value):
    if not value:
        return None
    if value.startswith(("http://", "https://")):
        return {"type": "external", "external": {"url": value}}
    return {"type": "emoji", "emoji": value}


def dump_failure(chunk, exc):
    path = "failed_blocks.json"
    with io.open(path, "w", encoding="utf-8") as fh:
        json.dump(chunk, fh, indent=2, ensure_ascii=False)
    unwanted = re.search(r"\.(\w+) should be not present", str(exc))
    if unwanted:
        print(f"\nNotion refuses the field '{unwanted.group(1)}' on write. "
              f"Add it to READ_ONLY near the top of this file.", file=sys.stderr)

    m = re.search(r"children\[(\d+)\]", str(exc))
    if m and int(m.group(1)) < len(chunk):
        blk = chunk[int(m.group(1))]
        print(f"\nRejected block {m.group(1)} ({blk.get('type')}):",
              file=sys.stderr)
        print(json.dumps(blk, indent=2, ensure_ascii=False)[:1500],
              file=sys.stderr)
    print(f"Full chunk written to {path}", file=sys.stderr)


# These are invalid without their children, so those stay in the same request.
INLINE_CHILDREN = {"table", "column_list", "column"}


def append_tree(parent_id, blocks, token):
    """Create blocks a level at a time.

    Notion limits how deeply children may be nested within a single append,
    and reading a page back to find nested ids needs read permission the
    Writer does not have. The append response returns the blocks it created,
    in order, with their ids - so each level can be created from the ids of
    the one above it.
    """
    payload, pending = [], []
    for blk in blocks:
        kind = blk["type"]
        kids = (None if kind in INLINE_CHILDREN
                else blk[kind].pop("children", None))
        payload.append(blk)
        pending.append(kids)

    created = []
    for i in range(0, len(payload), 100):
        chunk = payload[i:i + 100]
        try:
            res = call("PATCH", f"/blocks/{parent_id}/children", token,
                       json={"children": chunk})
        except RuntimeError as exc:
            dump_failure(chunk, exc)
            raise
        created += res.get("results", [])

    for made, kids in zip(created, pending):
        if kids:
            append_tree(made["id"], kids, token)


# --- assembly ----------------------------------------------------------------

DEDUPED_SECTIONS = ("Pre-checks", "Post-checks")
# Each module's contribution folds under its own name here.
TOGGLED_SECTIONS = ("Data", "More information")


def parse_plate_specs(values, report):
    """--plate accepts either form, mixed.

        --plate "12 well"
            every {{plate_layout}} on the page gets a 12 well table.
        --plate "Plasmid transfection=12 well"
            only that module's placeholders; repeat for other modules.
        --plate "Cell lysis=96 well+6 well"
            that module gets both tables, in that order.

    A per-module spec overrides the general one for that module.
    """
    default, per_module = [], {}
    for value in values:
        if "=" in value:
            name, formats = value.split("=", 1)
            per_module[name.strip().lower()] = [f.strip()
                                                for f in formats.split("+")]
        else:
            default.append(value.strip())

    for fmt in default + [f for v in per_module.values() for f in v]:
        if fmt not in PLATES:
            raise SystemExit(f"unknown plate format: {fmt}\n"
                             f"known: {', '.join(PLATES)}")
    return default, per_module


def assemble(selected, trees, plates, report, header=None, footer=None):
    """Returns a list of ops: ("blocks", [...]) or ("calculator", None)."""
    buckets = {name: [] for name in SECTIONS}
    stage_counter = [1]
    default_plates, per_module = parse_plate_specs(plates, report)
    unused = set(per_module)

    for mod in selected:
        parts = split_sections(trees[mod["id"]], report, mod["name"])
        formats = per_module.get(mod["name"].lower(), default_plates)
        unused.discard(mod["name"].lower())
        filled = 0

        for name in SECTIONS:
            cleaned = [clean(b, READER, report) for b in parts[name]]
            if name == "Protocol":
                renumber_stages(cleaned, stage_counter)
            # Filled per module, while it is still known which module the
            # placeholder came from - different modules can want different
            # plates in the same experiment.
            if formats:
                filled += substitute_all(
                    cleaned, "plate_layout", lambda: plate_blocks(formats))

            if not cleaned:
                continue

            # The calculator cannot live inside a toggle, so note where it
            # was asked for and create it at page level just after.
            wants_calculator = take_placeholder(
                cleaned, "transfection_calculator")

            if name == "Protocol":
                cleaned = [mk("heading_3", rich_text=rt(mod["name"]),
                              color="blue")] + cleaned
            elif name in TOGGLED_SECTIONS and cleaned:
                # A toggleable heading is both the blue H3 label and the
                # fold, so it does the job of a heading and a toggle at once.
                cleaned = [mk("heading_3", rich_text=rt(mod["name"]),
                              color="blue", is_toggleable=True,
                              children=cleaned)]

            buckets[name] += cleaned
            if wants_calculator:
                buckets[name].append({"__op__": "calculator"})

        counts = {n: len(parts[n]) for n in SECTIONS if parts[n]}
        report.append(f"{mod['name']}: "
                      + ", ".join(f"{n} {c}" for n, c in counts.items()))

        if filled:
            report.append(f"{mod['name']}: {filled} plate layout"
                          f"{'s' if filled > 1 else ''} "
                          f"({', '.join(formats)})")
        elif mod["plates"]:
            report.append(f"{mod['name']} is marked as using plate layouts "
                          f"but has no {{{{plate_layout}}}} placeholder")

    for name in unused:
        report.append(f"--plate names '{name}', which is not a selected module")

    for name in DEDUPED_SECTIONS:
        buckets[name] = dedupe(buckets[name], report, name)
        before = len(buckets[name])
        buckets[name] = columnise(buckets[name])
        if len(buckets[name]) != before:
            report.append(f"{name}: {before} items laid out in columns")

    # Header and footer modules are emitted verbatim, not split by section.
    ops, run = [], []
    if header:
        run += [clean(b, READER, report) for b in header]

    for name in SECTIONS:
        run.append(heading(name))
        for blk in buckets[name]:
            if blk.get("__op__") == "calculator":
                ops.append(("blocks", run))
                ops.append(("calculator", None))
                run = []
            else:
                run.append(blk)

    if footer:
        run += [clean(b, READER, report) for b in footer]

    left = leftover_placeholders(run) + [p for _, b in ops if _ == "blocks"
                                         for p in leftover_placeholders(b)]
    for name in sorted(set(left)):
        report.append(f"{{{{{name}}}}} was not filled and will print as text")

    ops.append(("blocks", run))
    return [op for op in ops if op[0] != "blocks" or op[1]]


# --- commands ----------------------------------------------------------------

def cmd_inspect(args):
    modules = list_modules(READER)
    print(f"\nModules ({len(modules)}):")
    for mod in modules.values():
        follows = ", ".join(modules[f]["name"] for f in mod["follows"]
                            if f in modules) or "-"
        flag = "" if mod["active"] else "   [archived]"
        role = "" if mod["role"] == "Module" else f"   [{mod['role']}]"
        plates = "   [plate layouts]" if mod["plates"] else ""
        cat = f"({mod['category']}) " if mod["category"] else ""
        print(f"  {mod['name']:<28} {cat}requires: {follows}"
              f"{role}{plates}{flag}")

    names = {}
    for mod in modules.values():
        names.setdefault(mod["name"].lower(), []).append(mod)
    for name, rows in sorted(names.items()):
        if len(rows) > 1:
            print(f"\n  warning: {len(rows)} modules named "
                  f"'{rows[0]['name']}' - rename so each is unique")

    wanted = [m.lower() for m in (getattr(args, "module", None) or [])]
    chosen = [m for m in modules.values()
              if not wanted or any(w in m["name"].lower() for w in wanted)]
    if wanted and not chosen:
        raise SystemExit("no module matched " + ", ".join(wanted))

    manifest = []
    for mod in chosen:
        tree = read_tree(mod["id"], READER)
        report = []
        print(f"\n{mod['name']}")

        if mod["role"] != "Module":
            # Emitted verbatim at the top or bottom of the page, so its
            # headings are free-form and are not matched against SECTIONS.
            print(f"  role: {mod['role']} - {len(tree)} blocks, "
                  f"copied verbatim, not section-split")
        else:
            parts = split_sections(tree, report, mod["name"])
            print("  sections: " + "  ".join(
                f"{n}({len(parts[n])})" for n in SECTIONS))
            tops = [plain(b) for b in tree
                    if b["type"].startswith("heading_") and not section_of(b)]
            print(f"  unrecognised headings: {tops or 'none'}")

        stages = []
        def walk(bs):
            for b in bs:
                if STAGE_RE.search(plain(b)):
                    stages.append(plain(b))
                walk(b.get("_children") or [])
        walk(tree)
        print(f"  stage markers: {len(stages)}")
        for s in stages:
            print(f"      {s}")

        found = find_placeholders(tree)
        print(f"  placeholders: {len(found)}")
        for p in found:
            where = " > ".join(p["path"]) or "top level"
            print(f"      {{{{{p['name']}}}}}  depth {p['depth']}  in {where}")

        media = find_media(tree)
        kinds = {}
        for i, m in enumerate(media, 1):
            kinds[m["hosting"]] = kinds.get(m["hosting"], 0) + 1
            m["slug"] = media_slug(mod["name"], i, m["name"])
            m["module"] = mod["name"]
        manifest.extend(media)
        print(f"  media: {kinds or 'none'}")
        for m in media:
            where = " > ".join(m["path"]) or "top level"
            mark = "" if m["hosting"] == "external" else f"  {WARN} hosted in Notion"
            print(f"      {m['kind']:<6} {m['name']}  in {where}{mark}")
        for line in report:
            print(f"  ! {line}")

        if mod["role"] == "Module":
            todo = []
            if not any(parts[n] for n in SECTIONS):
                todo.append("empty")
            if tops:
                todo.append(f"headings not recognised: {', '.join(tops)}")
            if kinds.get("file"):
                todo.append(f"{kinds['file']} Notion-hosted "
                            f"file{'s' if kinds['file'] > 1 else ''} "
                            f"to re-host externally")
            plate_phs = [f for f in found if f["name"] == "plate_layout"]
            if mod["plates"] and not plate_phs:
                todo.append("marked as using plate layouts but has no "
                            "{{plate_layout}} placeholder")
            if plate_phs and not mod["plates"]:
                # The UI offers a plate picker from the checkbox, so an
                # unticked module with a placeholder gets no table and
                # prints {{plate_layout}} on the page.
                todo.append(f"has {len(plate_phs)} {{{{plate_layout}}}} "
                            f"placeholder{'s' if len(plate_phs) > 1 else ''} "
                            f"but is not ticked as using plate layouts")
            print("  -> " + ("ready" if not todo else "; ".join(todo)))

    hosted = [m for m in manifest if m["hosting"] != "external"]
    print(f"\nMedia: {len(manifest)} total, {len(hosted)} still hosted in "
          f"Notion and therefore uncopyable.")

    if getattr(args, "media", None):
        with io.open(args.media, "w", encoding="utf-8", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["module", "section", "kind", "hosting",
                        "notion filename", "hosted filename", "caption"])
            for m in manifest:
                w.writerow([m["module"], " > ".join(m["path"]), m["kind"],
                            m["hosting"], m["name"], m["slug"], m["caption"]])
        print(f"Worksheet written to {args.media}")


def cmd_build(args):
    global DRY_RUN, SKIP_UPLOADS
    DRY_RUN = args.dry_run
    SKIP_UPLOADS = args.skip_uploads
    modules = list_modules(READER)
    ordinary = [m for m in modules.values() if m["role"] == "Module"]

    seen = {}
    for mod in ordinary:
        seen.setdefault(mod["name"].lower(), []).append(mod)
    duplicates = sorted(n for n, rows in seen.items() if len(rows) > 1)
    if duplicates:
        raise SystemExit(
            "These module names appear more than once, so they cannot be "
            "selected unambiguously:\n  "
            + "\n  ".join(sorted({m["name"] for n in duplicates
                                   for m in seen[n]}))
            + "\nRename them in Notion so each is unique.")

    by_name = {m["name"].lower(): m for m in ordinary}
    selected = []
    for name in args.modules:
        mod = by_name.get(name.lower())
        if not mod:
            raise SystemExit(f"no module named '{name}'. "
                             f"Available: {sorted(m['name'] for m in modules.values())}")
        selected.append(mod)

    wants_plates = [m["name"] for m in selected if m["plates"]]
    if wants_plates and not args.plate:
        raise SystemExit(
            f"{', '.join(wants_plates)} uses plate layouts. "
            f"Add --plate \"12 well\" (repeat for more than one).")
    if args.plate and not wants_plates:
        print("  note: no selected module is marked 'Uses plate layouts?'; "
              "layouts will be appended rather than placed")

    errors, suggestions = resolve_order(selected, modules)
    for e in errors:
        print(f"  ERROR: {e}")
    for s in suggestions + suggest_next(selected, modules):
        print(f"  suggestion: {s}")
    if errors and not args.force and not args.dry_run:
        raise SystemExit("\nOrdering errors above. Re-run with --force to "
                         "build anyway.")

    report = []
    trees = {m["id"]: read_tree(m["id"], READER) for m in selected}
    for mod in selected:
        if not trees[mod["id"]]:
            report.append(f"'{mod['name']}' is empty and contributes nothing")

    def role_blocks(role, skip):
        if skip:
            return []
        rows = sorted((m for m in modules.values() if m["role"] == role),
                      key=lambda m: m["name"])
        if len(rows) > 1:
            report.append(f"{len(rows)} {role} modules found; "
                          f"including all, in name order")
        blocks = []
        for row in rows:
            blocks += read_tree(row["id"], READER)
        return blocks

    header = role_blocks("Header", args.no_header)
    footer = role_blocks("Footer", args.no_footer)
    ops = assemble(selected, trees, args.plate, report, header, footer)

    for line in report:
        print(f"  note: {line}")
    print(f"\n{sum(len(b) for k, b in ops if k == 'blocks')} blocks "
          f"in {len(ops)} operations")

    if args.dump:
        # The exact payload, before anything is sent. A reimplementation of
        # this assembler is correct when its dump for the same modules and
        # plates is byte-identical to this one, so the port is a diff rather
        # than a judgement call. Keys are sorted to keep diffs stable.
        shape = [{"op": kind,
                  "blocks": payload if kind == "blocks" else None}
                 for kind, payload in ops]
        # newline="\n" so the dump is byte-identical on every platform:
        # without it Windows writes CRLF and nothing can be diffed against a
        # port that writes LF.
        with io.open(args.dump, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(shape, fh, indent=2, sort_keys=True, ensure_ascii=False)
            fh.write("\n")
        print(f"payload written to {args.dump}")

    if args.dry_run:
        print("dry run - nothing written")
        return

    body = {"parent": {"type": "data_source_id", "data_source_id": VLN_DS},
            "properties": experiment_properties(args.title)}
    icon = icon_object(PAGE_SETUP.get("icon"))
    if icon:
        body["icon"] = icon
    page = call("POST", "/pages", WRITER, json=body)
    page_id = page["id"]

    for kind, payload in ops:
        if kind == "blocks":
            append_tree(page_id, payload, WRITER)
        else:
            create_calculator(page_id, WRITER)

    print(f"\nhttps://www.notion.so/{page_id.replace('-', '')}")


REQUIRED = {
    "inspect": [("NOTION_READER_TOKEN", READER),
                ("MODULES_DATA_SOURCE_ID", MODULES_DS)],
    "build": [("NOTION_READER_TOKEN", READER),
              ("NOTION_WRITER_TOKEN", WRITER),
              ("MODULES_DATA_SOURCE_ID", MODULES_DS),
              ("VLN_DATA_SOURCE_ID", VLN_DS),
              ("REAGENTS_DATA_SOURCE_ID", REAGENTS_DS)],
}


def preflight(cmd, dry_run=False):
    needed = REQUIRED["inspect"] if (cmd == "inspect" or dry_run) \
        else REQUIRED["build"]
    missing = [name for name, value in needed if not value]
    if missing:
        raise SystemExit("Not set in this shell:\n  "
                         + "\n  ".join(missing))
    if cmd == "build" and not dry_run and not OWNER_PAGE_ID:
        raise SystemExit(
            "OWNER_PAGE_ID is not set.\n"
            "The experiment number comes from a Notion automation that fires "
            "when Owner is filled in, so without it the page is created "
            "without a number.")


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    insp = sub.add_parser("inspect")
    insp.add_argument("--module", action="append",
                      help="substring match; repeat for several")
    insp.add_argument("--media", metavar="CSV",
                      help="write a worksheet of every image and file, so "
                           "Notion-hosted ones can be swapped for links")

    b = sub.add_parser("build")
    b.add_argument("modules", nargs="+")
    b.add_argument("--title", required=True)
    b.add_argument("--plate", action="append", default=[],
                   metavar="SPEC",
                   help="'12 well' for every placeholder, or "
                        "'Cell lysis=96 well+6 well' for one module only; "
                        "repeat as needed")
    b.add_argument("--dry-run", action="store_true")
    b.add_argument("--dump", metavar="JSON",
                   help="write the exact block payload to a file; a port of "
                        "this assembler is correct when its output matches")
    b.add_argument("--force", action="store_true")
    b.add_argument("--no-header", action="store_true")
    b.add_argument("--no-footer", action="store_true")
    b.add_argument("--skip-uploads", action="store_true",
                   help="replace Notion-hosted media with a note instead of "
                        "re-hosting it")

    args = p.parse_args()
    preflight(args.cmd, getattr(args, "dry_run", False))
    try:
        (cmd_inspect if args.cmd == "inspect" else cmd_build)(args)
    except RuntimeError as exc:
        print(f"\nFAILED\n{exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()