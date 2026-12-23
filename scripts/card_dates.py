#!/usr/bin/env python3
"""First TCG release date of every card, from the YGOJSON data (github.com/iconmaster5326/YGOJSON, branch v1/aggregate).

Usage: card_dates.py <ygojson dir> [out = formats/card-dates.json]
Writes {"source": ..., "tcg": {password: "YYYY-MM-DD"}}: the earliest date of any TCG set (any TCG language) holding the card.
Used to keep cards newer than a format out of it (personal format: nothing from 2016 or later).
"""
import json, os, re, sys
src = sys.argv[1]
out = sys.argv[2] if len(sys.argv) > 2 else "formats/card-dates.json"
cards = json.load(open(os.path.join(src, "cards.json")))
sets = json.load(open(os.path.join(src, "sets.json")))
pw = {c["id"]: c.get("passwords") or [] for c in cards}
first = {}
for s in sets:
    loc = s.get("locales") or {}
    for part in s.get("contents", []):
        if "tcg" not in (part.get("formats") or []):
            continue
        dates = [loc[l]["date"] for l in part.get("locales", []) if l in loc and loc[l].get("date") and "tcg" in (loc[l].get("formats") or ["tcg"])]
        if not dates:
            continue
        d = min(dates)
        for e in part.get("cards", []):
            for p in pw.get(e.get("card"), []):
                m = re.match(r"\d+", str(p))
                if not m:
                    continue
                p = str(int(m.group()))
                if p not in first or d < first[p]:
                    first[p] = d
json.dump({"source": "YGOJSON (first TCG set release)", "tcg": dict(sorted(first.items(), key=lambda x: int(x[0])))},
          open(out, "w"), separators=(",", ":"))
print(f"{len(first)} cards with a TCG date -> {out}")
