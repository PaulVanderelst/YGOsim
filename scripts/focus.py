#!/usr/bin/env python3
"""Decks added or changed in the last days, for the learning loop to practise more (learn train --focus).

Prints "--focus a,b,c --focus-share S", or nothing. learning.json: focus_days (default 3, 0 = off) for changed decks, focus_new_days (default 5) for new decks, focus_share (default 0.25).
A deck counts when it is new or its cards changed (not its maker, cover or notes).
The checkout on GitHub has no history, so the last days are fetched first (quietly; without them, nothing is printed).
"""
import json, os, subprocess, sys

def main():
    try:
        cfg = json.load(open("learning.json"))
    except Exception:
        cfg = {}
    days, share = int(cfg.get("focus_days", 3)), float(cfg.get("focus_share", 0.25))
    new_days = int(cfg.get("focus_new_days", 5))   # a brand-new deck (often new cards) is practised longer
    if days <= 0 or share <= 0:
        return
    run = lambda *a: subprocess.run(a, capture_output=True, text=True)
    if run("git", "rev-parse", "--is-shallow-repository").stdout.strip() == "true":
        run("git", "fetch", "-q", f"--shallow-since={max(days, new_days) + 1} days ago", "origin", "HEAD")
    at = lambda n: run("git", "rev-list", "-1", f"--before={n} days ago", "HEAD").stdout.strip()
    base = at(days)
    added = run("git", "log", "--diff-filter=A", f"--since={new_days} days ago", "--name-only", "--format=", "--", "decks/*.ydk").stdout.split()
    added = {l[len("decks/"):] for l in added if l.startswith("decks/")}
    # changed: its cards (not its maker, cover or notes) differ from focus_days ago; new: it did not exist focus_new_days ago
    cards = lambda text: sorted(l.strip() for l in text.splitlines() if l.strip().isdigit() or l.strip() in ("#extra", "!side"))
    names = []
    for f in sorted(os.listdir("decks")):
        if not f.endswith(".ydk"):
            continue
        now, old = open(f"decks/{f}").read(), run("git", "show", f"{base}:decks/{f}")
        if f in added or (base and (old.returncode != 0 or cards(old.stdout) != cards(now))):
            names.append(f[:-4])
    if names:
        # at most about 3x the usual practice per deck (each deck normally gets 1 game in ~60): a single new deck does not take a
        # quarter of all games
        per = float(cfg.get("focus_per_deck", 0.035))
        share = round(min(share, per * len(names)), 3)
        print(f"--focus {','.join(names)} --focus-share {share}")

if __name__ == "__main__":
    main()
