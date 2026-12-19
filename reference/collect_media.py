"""Download every image and file out of the module library, named for hosting.

Read-only: uses the Reader token and never writes to Notion. For each module
it walks the block tree, finds the media, downloads anything Notion is hosting
and records the lot in a CSV.

That CSV is the contract for the swap that follows. Edit the 'hosted filename'
column for anything you want named differently - kit PDFs want a revision in
the name, since an experiment page is supposed to pin the version it used -
and rename the file on disk to match.

    python collect_media.py --out assets --csv media.csv
    python collect_media.py --out assets --csv media.csv --module Transfection
    python collect_media.py --out assets --csv media.csv \
        --base-url https://nervlab-tools.netlify.app/assets

Re-running skips files already on disk unless --refresh is given, so an
interrupted run can simply be repeated.
"""

import argparse
import csv
import io
import os
import sys

import requests

import assemble as asm

# Notion signs file URLs and they expire in about an hour, so these are
# fetched as we go rather than collected first. The signature IS the
# authorisation: sending the Notion token to S3 as well would leak it to a
# third party for no gain, so the download goes out with no auth header.
TIMEOUT = 120
CHUNK = 1 << 16


def unique(name, taken):
    """Two modules can hold files with the same name; the files cannot."""
    if name not in taken:
        taken.add(name)
        return name
    stem, ext = os.path.splitext(name)
    n = 2
    while f"{stem}-{n}{ext}" in taken:
        n += 1
    out = f"{stem}-{n}{ext}"
    taken.add(out)
    return out


def download(url, path, refresh):
    if os.path.exists(path) and not refresh:
        return "already on disk", os.path.getsize(path)
    r = requests.get(url, timeout=TIMEOUT, stream=True)
    r.raise_for_status()
    kind = (r.headers.get("content-type") or "").split(";")[0]
    if kind in ("text/html", "application/xml"):
        # An expired or rejected signature comes back as a readable error
        # page, which would otherwise be saved as a perfectly valid file.
        raise RuntimeError(f"got {kind}, not a file - signature likely expired")
    tmp = path + ".part"
    size = 0
    with io.open(tmp, "wb") as fh:
        for chunk in r.iter_content(CHUNK):
            fh.write(chunk)
            size += len(chunk)
    os.replace(tmp, path)
    return "downloaded", size


# Keys this script needs out of assemble.find_media. Checked up front against
# a synthetic block, because the alternative is a KeyError partway through a
# long run once the two files have drifted apart.
NEEDS = ("block_id", "kind", "hosting", "name", "url", "caption", "path")


def check_assemble():
    probe = [{"id": "probe", "type": "image",
              "image": {"type": "file", "caption": [],
                        "file": {"url": "https://example.test/a%20b.png"}}}]
    try:
        got = asm.find_media(probe)[0]
    except Exception as exc:
        raise SystemExit(f"assemble.py is not usable here: {exc}")
    missing = [k for k in NEEDS if k not in got]
    if missing or not hasattr(asm, "media_slug"):
        if not hasattr(asm, "media_slug"):
            missing.append("media_slug()")
        raise SystemExit(
            "The assemble.py next to this script is an older version: it is "
            "missing " + ", ".join(missing) + ".\n"
            "Both files changed together - copy the matching assemble.py in "
            "alongside collect_media.py and run again.")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", default="assets", help="folder for the files")
    p.add_argument("--csv", default="media.csv", help="worksheet to write")
    p.add_argument("--module", action="append",
                   help="substring match; repeat for several")
    p.add_argument("--base-url",
                   help="public prefix, to fill in the hosted url column")
    p.add_argument("--refresh", action="store_true",
                   help="download again even if the file is already there")
    args = p.parse_args()

    check_assemble()

    if not asm.READER or not asm.MODULES_DS:
        raise SystemExit("Not set in this shell:\n  NOTION_READER_TOKEN"
                         "\n  MODULES_DATA_SOURCE_ID")

    os.makedirs(args.out, exist_ok=True)
    modules = asm.list_modules(asm.READER)
    wanted = [m.lower() for m in (args.module or [])]
    chosen = [m for m in modules.values()
              if not wanted or any(w in m["name"].lower() for w in wanted)]
    if wanted and not chosen:
        raise SystemExit("no module matched " + ", ".join(wanted))

    rows, taken, failed, got, bytes_in = [], set(), 0, 0, 0

    for mod in sorted(chosen, key=lambda m: m["name"]):
        tree = asm.read_tree(mod["id"], asm.READER)
        media = asm.find_media(tree)
        if not media:
            continue
        print(f"\n{mod['name']}")

        for i, m in enumerate(media, 1):
            slug = unique(asm.media_slug(mod["name"], i, m["name"]), taken)
            where = " > ".join(m["path"]) or "top level"
            row = {
                "module": mod["name"],
                "module id": mod["id"],
                "block id": m["block_id"],
                "section": where,
                "kind": m["kind"],
                "hosting": m["hosting"],
                "notion filename": m["name"],
                "hosted filename": slug,
                "hosted url": (f"{args.base_url.rstrip('/')}/{slug}"
                               if args.base_url else ""),
                "caption": m["caption"],
                "status": "",
            }

            if m["hosting"] == "external":
                # Already a link, so there is nothing to collect and nothing
                # to swap later. Recorded so the worksheet is a full census.
                row["status"] = "external already"
                row["hosted filename"] = ""
                row["hosted url"] = m["url"]
                taken.discard(slug)
                print(f"  {m['kind']:<6} {m['name']}  (already external)")
            else:
                try:
                    status, size = download(m["url"], os.path.join(args.out, slug),
                                            args.refresh)
                    row["status"] = status
                    got += 1
                    bytes_in += size
                    print(f"  {m['kind']:<6} {slug:<40} {size/1024:8.0f} KB"
                          f"  {status}")
                except Exception as exc:
                    row["status"] = f"FAILED: {exc}"
                    failed += 1
                    print(f"  {m['kind']:<6} {slug:<40} {asm.WARN} {exc}")
            rows.append(row)

    if not rows:
        print("\nNo media found in the selected modules.")
        return

    with io.open(args.csv, "w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)

    hosted = [r for r in rows if r["hosting"] != "external"]
    print(f"\n{len(rows)} media blocks across {len({r['module'] for r in rows})}"
          f" modules.")
    print(f"{got} file{'s' if got != 1 else ''} collected"
          f" ({bytes_in/1048576:.1f} MB), {len(rows) - len(hosted)} already"
          f" external, {failed} failed.")
    print(f"Files in {args.out}/  worksheet in {args.csv}")
    if failed:
        print(f"\n{asm.WARN} Re-run to retry the failures - the signed URLs "
              f"are refetched each time.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
