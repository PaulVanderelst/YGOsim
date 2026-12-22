#!/usr/bin/env python3
"""Start a training for every deck that needs one: no trained player yet, or its list or the
computer's rules (PLAYER in decksig.py) changed since.

Usage: auto_train.py [--dry-run] [--minutes 165] [--games 20]
Needs the GitHub CLI with permission to start workflows (used by .github/workflows/auto-train.yml).
"""
import argparse
import json
import os
import re
import subprocess

from decksig import PLAYER, signature

ap = argparse.ArgumentParser()
ap.add_argument("--dry-run", action="store_true")
ap.add_argument("--minutes", default="165")
ap.add_argument("--games", default="20")
args = ap.parse_args()

rules = {f["id"]: f["rules"] for f in json.load(open("formats/formats.json"))["formats"]}
busy = set()
for status in ("queued", "in_progress"):
    out = subprocess.run(["gh", "run", "list", "-w", "train.yml", "-s", status, "-L", "100", "--json", "displayTitle"],
                         capture_output=True, text=True, check=True).stdout
    busy |= {re.sub(r"^Train: | · \d+ min$", "", r["displayTitle"]) for r in json.loads(out)}

for f in sorted(os.listdir("decks")):
    if not f.endswith(".ydk"):
        continue
    deck, path = f[:-4], os.path.join("decks", f)
    brain = path[:-4] + ".brain.json"
    why = "not trained yet"
    if os.path.exists(brain):
        training = json.load(open(brain)).get("training", {})
        if training.get("list") not in (None, signature(path)):
            why = "list changed since its training"
        elif training.get("player", 2) != PLAYER:
            why = "the computer's rules improved since its training"
        else:
            continue
    if deck in busy:
        print("%s: %s, but already training" % (deck, why))
        continue
    fmt = re.search(r"^#format\s+(\S+)", open(path, encoding="utf-8").read(), re.M)
    print("%s: %s%s" % (deck, why, " (dry run)" if args.dry_run else ", starting"), flush=True)
    if not args.dry_run:
        subprocess.run(["gh", "workflow", "run", "train.yml", "-f", "deck=" + deck, "-f", "opponents=all", "-f", "minutes=" + args.minutes,
                        "-f", "games=" + args.games, "-f", "rules=" + rules.get(fmt.group(1) if fmt else "", "mr3"), "-f", "fresh=false"], check=True)
