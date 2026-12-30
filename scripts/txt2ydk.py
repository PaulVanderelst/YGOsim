#!/usr/bin/env python3
"""Convert text decklists (decks/*.txt) into .ydk files using the card database.

Usage: txt2ydk.py <cdb_dir> <decks_dir>
Prints a markdown report. Exits with 1 if any card name is unknown.
"""
import glob
import os
import re
import sqlite3
import sys
from collections import Counter

cdb_dir = sys.argv[1] if len(sys.argv) > 1 else "vendor/cdb"
deck_dir = sys.argv[2] if len(sys.argv) > 2 else "decks"


def norm(s):
    s = s.replace("\u2019", "'").replace("\u201c", '"').replace("\u201d", '"')
    return re.sub(r"\s+", " ", s).strip().lower()


def load(path, names, only_missing):
    con = sqlite3.connect(path)
    rows = con.execute(
        "select t.id, t.name, d.alias from texts t join datas d on d.id = t.id"
    ).fetchall()
    con.close()
    for cid, name, alias in rows:
        key = norm(name)
        cand = (1 if alias else 0, cid)
        if only_missing:
            if key not in names:
                names[key] = cand
        elif key not in names or cand < names[key]:
            names[key] = cand


names = {}
main_db = os.path.join(cdb_dir, "cards.cdb")
load(main_db, names, only_missing=False)
for path in sorted(glob.glob(os.path.join(cdb_dir, "*.cdb"))):
    if path != main_db:
        load(path, names, only_missing=True)

line_re = re.compile(r"^(\d+)\s*x?\s+(.+)$", re.IGNORECASE)
failed = False
print("## Deck conversion report")

for txt in sorted(glob.glob(os.path.join(deck_dir, "*.txt"))):
    section = "main"
    zones = {"main": [], "extra": [], "side": []}
    problems = []
    fmt = None
    cover = None
    version = {}  # family / era / variant / tweak / parent: versions of one deck (see README)
    for raw in open(txt, encoding="utf-8"):
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            word = line.lstrip("#").strip().lower()
            if word.startswith("format"):
                fmt = line.lstrip("#").strip()[6:].strip(" :=")
            m = re.match(r"cover\s+(\d+)", word)  # card whose artwork represents the deck in the interface
            if m:
                cover = m.group(1)
            m = re.match(r"(family|era|variant|tweak|parent|creator)\s*[:=]?\s+(.+)", line.lstrip("#").strip(), re.I)
            if m:
                version[m.group(1).lower()] = m.group(2).strip()
            if word in zones:
                section = word
            continue
        m = line_re.match(line)
        if not m:
            problems.append("cannot read line: " + line)
            continue
        qty, name = int(m.group(1)), m.group(2).strip()
        if re.fullmatch(r"#\d+", name):  # a card written by its number (the app does that for a card it has no name for)
            cid = int(name[1:])
            hit = next(((k, v) for k, v in names.items() if v[1] == cid), None)
            if not hit:
                problems.append("unknown card: " + name)
                continue
            zones[section].extend([(cid, hit[0])] * qty)
            continue
        key = norm(name)
        if key not in names:
            problems.append("unknown card: " + name)
            continue
        zones[section].extend([(names[key][1], name)] * qty)

    counts = Counter(name for _, name in zones["main"] + zones["extra"] + zones["side"])
    for name, n in counts.items():
        if n > 3:
            problems.append("more than 3 copies: %s (%d)" % (name, n))
    if not 40 <= len(zones["main"]) <= 60:
        problems.append("main deck has %d cards (needs 40-60)" % len(zones["main"]))
    if len(zones["extra"]) > 15:
        problems.append("extra deck has %d cards (max 15)" % len(zones["extra"]))

    base = os.path.splitext(os.path.basename(txt))[0]
    # Keep the deck image and version labels already in the .ydk when the text list doesn't give them
    # (the interface may have saved them in the .ydk only).
    old_ydk = os.path.join(deck_dir, base + ".ydk")
    if os.path.exists(old_ydk):
        for raw in open(old_ydk, encoding="utf-8"):
            m = re.match(r"#(cover|family|era|variant|tweak|parent|creator)\s+(.+)", raw.strip())
            if not m:
                continue
            if m.group(1) == "cover":
                cover = cover or m.group(2).strip()
            else:
                version.setdefault(m.group(1), m.group(2).strip())
    print("### %s: main %d, extra %d, side %d" % (
        base, len(zones["main"]), len(zones["extra"]), len(zones["side"])))
    hard = [p for p in problems if p.startswith(("unknown", "cannot"))]
    for p in problems:
        print("- " + p)
    if hard:
        failed = True
        print("- NOT written (fix the errors above)")
        continue
    with open(os.path.join(deck_dir, base + ".ydk"), "w") as f:
        f.write("#created by YGOsim\n")
        if fmt:
            f.write("#format %s\n" % fmt)
        if cover:
            f.write("#cover %s\n" % cover)
        for k in ("family", "era", "variant", "tweak", "parent", "creator"):
            if k in version:
                f.write("#%s %s\n" % (k, version[k]))
        f.write("#main\n")
        f.writelines("%d\n" % cid for cid, _ in zones["main"])
        f.write("#extra\n")
        f.writelines("%d\n" % cid for cid, _ in zones["extra"])
        f.write("!side\n")
        f.writelines("%d\n" % cid for cid, _ in zones["side"])

sys.exit(1 if failed else 0)
