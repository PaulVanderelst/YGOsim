#!/usr/bin/env python3
"""Export the card database for the web interface: site/data/cards.json.

Usage: build_site_data.py <cdb_dir> <out_file>
Each card: [id, name, type, atk, def, level, race, attribute, text]
  type/race/attribute are the engine's bit flags; level holds level/rank/link rating
"""
import json
import os
import sqlite3
import sys

cdb_dir = sys.argv[1] if len(sys.argv) > 1 else "vendor/cdb"
out = sys.argv[2] if len(sys.argv) > 2 else "site/data/cards.json"
TYPE_TOKEN = 0x4000
con = sqlite3.connect(os.path.join(cdb_dir, "cards.cdb"))
rows = con.execute(
    "select d.id, t.name, d.type, d.atk, d.def, d.level, d.race, d.attribute, t.desc, d.alias "
    "from datas d join texts t on t.id = d.id order by t.name").fetchall()
cards = []
for cid, name, typ, atk, df, lv, race, attr, desc, alias in rows:
    if alias or typ & TYPE_TOKEN:
        continue  # alternate artworks and tokens
    if typ & 0x4000000:  # link monster: def column holds link arrows
        df = None
    cards.append([cid, name, typ, atk, df, lv & 0xff, race, attr, desc])
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "w") as f:
    json.dump({"cards": cards}, f, separators=(",", ":"), ensure_ascii=False)
print("%d cards -> %s (%.1f MB)" % (len(cards), out, os.path.getsize(out) / 1e6))
