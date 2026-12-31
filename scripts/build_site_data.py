#!/usr/bin/env python3
"""Export the card database for the web interface: site/data/cards.json (+ cards-text.json).

Usage: build_site_data.py <cdb_dir> <out_file>
cards.json: each card [id, name, type, atk, def, level, race, attribute, archetypes, TCG release] (small, loaded at start)
  archetypes: list of setcodes; release: yyyymmdd or 0 (formats/card-dates.json). "sets": [[name, setcode], ...], the archetypes' names,
  from the engine's own list (vendor/scripts/archetype_setcode_constants.lua; without that file the site hides the archetype filter)
cards-text.json: {id: card text} (loaded only when a card is opened or text is searched)
  type/race/attribute are the engine's bit flags; level holds level/rank/link rating
"""
import json
import os
import re
import sqlite3
import sys

cdb_dir = sys.argv[1] if len(sys.argv) > 1 else "vendor/cdb"
out = sys.argv[2] if len(sys.argv) > 2 else "site/data/cards.json"
TYPE_TOKEN = 0x4000
con = sqlite3.connect(os.path.join(cdb_dir, "cards.cdb"))
rows = con.execute(
    "select d.id, t.name, d.type, d.atk, d.def, d.level, d.race, d.attribute, t.desc, d.alias, d.setcode "
    "from datas d join texts t on t.id = d.id order by t.name").fetchall()
cards = []
texts = {}
members = {}   # setcode -> names of its cards
try:
    dates = json.load(open("formats/card-dates.json"))["tcg"]
except OSError:
    dates = {}
name_of = {r[0]: r[1] for r in rows}
for cid, name, typ, atk, df, lv, race, attr, desc, alias, setcode in rows:
    # alternate artworks (same name as the card they copy) and tokens; a card whose name is only *treated as* another
    # (Fusion Substitute is always treated as "Polymerization") is a card of its own and stays
    if (alias and name_of.get(alias) == name) or typ & TYPE_TOKEN:
        continue
    if typ & 0x4000000:  # link monster: def column holds link arrows
        df = None
    codes = [c for c in ((setcode >> (16 * k)) & 0xffff for k in range(4)) if c]
    for c in codes:
        members.setdefault(c, []).append(name)
    cards.append([cid, name, typ, atk, df, lv & 0xff, race, attr, codes, int((dates.get(str(cid)) or "0").replace("-", ""))])
    texts[cid] = desc


def set_names(path="vendor/scripts/archetype_setcode_constants.lua"):
    """SET_BLUE_EYES = 0xdd -> ["Blue-Eyes", 0xdd]: spelled as in the names of its cards"""
    if not os.path.exists(path):
        return []
    res = []
    for const, val in re.findall(r"^SET_(\w+)\s*=\s*(0x[0-9a-fA-F]+)", open(path, encoding="utf8").read(), re.M):
        code, words = int(val, 16), const.split("_")
        mine = [n for c, l in members.items() if c & 0xfff == code & 0xfff and c & code & 0xf000 == code & 0xf000 for n in l]
        if not mine:
            continue
        rx = re.compile(r"(?<![a-z0-9])" + r"[^a-z0-9]{0,2}".join(re.sub("s$", "['’]?s", w.lower()) for w in words) + r"(?![a-z0-9])", re.I)
        found = [m.group(0) for n in mine for m in [rx.search(n)] if m]
        res.append([max(sorted(set(found)), key=found.count) if found else " ".join(w if w in ("HERO", "LV") else w.capitalize() for w in words), code])
    return sorted(res, key=lambda x: x[0].lower())


sets = set_names()
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "w") as f:
    json.dump({"cards": cards, "sets": sets}, f, separators=(",", ":"), ensure_ascii=False)
tout = os.path.join(os.path.dirname(out), "cards-text.json")
with open(tout, "w") as f:
    json.dump(texts, f, separators=(",", ":"), ensure_ascii=False)
print("%d cards -> %s (%.1f MB) + %s (%.1f MB)" % (len(cards), out, os.path.getsize(out) / 1e6, tout, os.path.getsize(tout) / 1e6))

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cardtext import discard_flags, float_flags, play_first_flag, ritual_flags, summon_flags, target_flags  # noqa: E402

# ---- data for the play page (site/engine/worker.js): every card the engine may ask about, incl. tokens
# and alternate artworks, as code -> [alias, [4 setcodes], type, atk, def, level(raw), race, attribute, flags]
# flags: 1 = "cannot special summon the turn you activate" lock, 2 = board wipe (as the native runner),
# 4/8/256 + zone bits 16-64 + 128 = targeting (cardtext.py), 512/1024 = summon effect / pump, 2048 = searches its deck, 4096 = play first,
# 8192 = pays when destroyed, 16384 = also destroys one of our cards,
# bits 32768 and up = Ritual cards and "tribute up to N ... draw" (ritual_flags).
# negates: cards that negate a Summon or an activation (Solemn Warning): the play page doesn't offer them against your own cards.
NEGATES = re.compile(r"(?<!if you )negate (?:the|that) (?:(?:normal|special|flip) )?(?:summon|activation)", re.I)
eng = {}
strs = {}
negates = []
for cid, alias, setcode, typ, atk, df, lv, race, attr, desc, *s16 in con.execute(
        "select d.id, d.alias, d.setcode, d.type, d.atk, d.def, d.level, d.race, d.attribute, t.desc, "
        + ", ".join("t.str%d" % i for i in range(1, 17)) + " from datas d join texts t on t.id = d.id"):
    low = (desc or "").lower()
    flags = 0
    if "cannot special summon" in low and "the turn you activate this card" in low:
        flags |= 1
    if not typ & 1 and "destroy all monsters on the field" in low:
        flags |= 2
    flags |= summon_flags(desc, typ & 1) | play_first_flag(desc, typ) | float_flags(desc, typ & 1) | discard_flags(desc, typ & 1) | ritual_flags(desc, typ)
    flags |= target_flags(desc)  # targeting side/zone, read from the text like the native player
    if "add" in low and "from your deck" in low:
        flags |= 2048  # searches its deck (combo book lines may fetch a card)
    eng[cid] = [alias, [(setcode >> (16 * k)) & 0xffff for k in range(4)], typ, atk, df, lv, race, attr, flags]
    if NEGATES.search(desc or ""):
        negates.append(cid)
    s = [x or "" for x in s16]
    while s and not s[-1]:
        s.pop()
    if s:
        strs[cid] = s
eout = os.path.join(os.path.dirname(out), "engine-cards.json")
with open(eout, "w") as f:
    json.dump({"cards": eng, "strings": strs, "negates": negates}, f, separators=(",", ":"), ensure_ascii=False)
print("engine data -> %s (%.1f MB)" % (eout, os.path.getsize(eout) / 1e6))

# ---- everything the app needs from the repository at its first start on a device, in one file (site/app.js, readSnapshot): the file list of
# decks/, formats/ and results/ with the small texts. Without it a first visit reads some 70 files one by one. What changed since is read afterwards.
import subprocess  # noqa: E402
try:
    git = lambda *a: subprocess.run(["git", *a], capture_output=True, text=True, check=True).stdout
    files = []
    for line in git("ls-tree", "-r", "-t", "-z", "HEAD").split("\0"):
        if not line: continue
        head, path = line.split("\t", 1); _, kind, sha = head.split()
        if not re.match(r"(decks|formats|results)(/|$)|learning(-played)?\.json$", path): continue
        text = None
        if kind == "blob" and re.match(r"decks/[^/]+\.ydk$|decks/(archive|crate)\.json$|formats/|results/(duels|players)\.json$|results/(crates|tournaments)/|learning\.json$", path) and os.path.getsize(path) <= 20000:
            text = open(path, encoding="utf-8", errors="replace").read()
        files.append([path, "dir" if kind == "tree" else "file", sha, text])
    sout = os.path.join(os.path.dirname(out), "start.json")
    json.dump({"commit": git("rev-parse", "HEAD").strip(), "files": files}, open(sout, "w"), separators=(",", ":"), ensure_ascii=False)
    print("first start -> %s (%.2f MB, %d files, %d with text)" % (sout, os.path.getsize(sout) / 1e6, len(files), sum(f[3] is not None for f in files)))
except Exception as e: print("no start file:", e)   # the app then reads the files one by one
