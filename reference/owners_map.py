"""Emit the ELN_OWNERS map: lab member name -> Team page id.

Run this once with the Team database shared with the Reader, paste the output
into Netlify, then revoke that access again. 
 Re-run it when the lab roster changes.

    python owners_map.py
"""

import argparse
import json
import os
import sys

import assemble as asm

TEAM_DS = os.environ.get("TEAM_DATA_SOURCE_ID", "")


def team_names(token, data_source):
    """(name, page id) for each row. Deliberately discards every other field."""
    people, cursor = [], None
    while True:
        body = {"page_size": 100}
        if cursor:
            body["start_cursor"] = cursor
        page = asm.call("POST", f"/data_sources/{data_source}/query",
                        token, json=body)
        for row in page["results"]:
            title = next((p for p in row["properties"].values()
                          if p["type"] == "title"), None)
            name = "".join(r["plain_text"] for r in (title or {}).get("title", []))
            people.append((name.strip(), row["id"]))
        if not page.get("has_more"):
            break
        cursor = page["next_cursor"]
    return people


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--only", action="append",
                   help="substring match; repeat to keep just these people")
    args = p.parse_args()

    if not asm.READER or not TEAM_DS:
        raise SystemExit("Not set in this shell:\n  NOTION_READER_TOKEN"
                         "\n  TEAM_DATA_SOURCE_ID")

    people = team_names(asm.READER, TEAM_DS)
    if not people:
        raise SystemExit("No rows came back. Is Team shared with the Reader?")

    unnamed = [pid for name, pid in people if not name]
    people = [(n, i) for n, i in people if n]

    wanted = [w.lower() for w in (args.only or [])]
    if wanted:
        people = [(n, i) for n, i in people
                  if any(w in n.lower() for w in wanted)]
        if not people:
            raise SystemExit("no name matched " + ", ".join(args.only))

    clashes = {n for n, _ in people if [x for x, _ in people].count(n) > 1}
    mapping = {n: i for n, i in sorted(people)}

    print(f"{len(mapping)} name{'s' if len(mapping) != 1 else ''} found.\n")
    for name in mapping:
        print(f"  {name}")

    print(json.dumps(mapping, separators=(",", ":"), ensure_ascii=False))

    if unnamed:
        n = len(unnamed)
        print(f"\n  note: {n} row{'s' if n != 1 else ''} had an empty name "
              f"and {'were' if n != 1 else 'was'} skipped.")
    if clashes:
        print(f"\n{asm.WARN} Two rows share a name ({', '.join(sorted(clashes))}), "
              f"so only one of each survives as a key.\n"
              f"   Give them distinct names in Notion, or edit the JSON by hand.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
