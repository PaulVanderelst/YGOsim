#!/usr/bin/env python3
"""Find the cards that sit unused in hand: the quickest sign of a list problem or of a card the player can't use.

Usage: deadcards.py [--games 30] [--opponents a,b,c] [decks...]
For each deck: cards never used in many of the games where they were drawn, with the win rate when drawn vs not drawn.
(Nekroz, 23 Dec 2026: Ritual Spells stuck in hand on 9 turns of 10, because the list had almost nothing to tribute.)
"""
import argparse, json, os, subprocess, tempfile
from decksig import deck_names
ap = argparse.ArgumentParser()
ap.add_argument("--run", default="./run"); ap.add_argument("--cdb", default="vendor/cdb"); ap.add_argument("--scripts", default="vendor/scripts")
ap.add_argument("--games", type=int, default=30); ap.add_argument("--rules", default="mr3-draw"); ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--opponents", default="satellarknight,hat,bujin,six-samurai,zombie,gadget,mermail,qliphort")
ap.add_argument("--unused", type=float, default=0.3, help="report cards unused in at least this share of the games where drawn")
ap.add_argument("decks", nargs="*")
a = ap.parse_args()
decks = a.decks or deck_names()
brain = lambda d, k: [k, "decks/%s.brain.json" % d] if os.path.exists("decks/%s.brain.json" % d) else []
for d in decks:
    tot = {}; W = N = 0
    for i, o in enumerate(x for x in a.opponents.split(",") if x != d):
        with tempfile.TemporaryDirectory() as t:
            subprocess.run([a.run, "--cdb", a.cdb, "--scripts", a.scripts, "--deck-a", "decks/%s.ydk" % d, "--deck-b", "decks/%s.ydk" % o,
                            "--games", str(a.games), "--seed", str(a.seed * 100 + i), "--rules", a.rules, "--out", t]
                           + (["--agent-a", "net", "--agent-b", "net", "--net", "site/engine/net.bin"] if os.path.exists("site/engine/net.bin") else [])
                           + brain(d, "--brain-a") + brain(o, "--brain-b"), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            s = json.load(open(t + "/summary.json"))
        W += s["wins_a"] + 0.5 * s["draws"]; N += s["games_played"]
        for c in s.get("cards_a") or s["cards"]["a"]:
            x = tot.setdefault(c["name"], [0, 0, 0.0])
            x[0] += c["games_drawn"]; x[1] += c["games_used"]; x[2] += c["games_drawn"] * (c["win_rate_drawn"] or 0)
    out = []
    for n, (dr, us, w) in tot.items():
        if dr >= 0.1 * N and N - dr > 0:
            unused = 1 - min(1, us / dr)
            diff = w / dr - (W - w) / (N - dr)
            if unused >= a.unused: out.append((unused, "%s %d%% unused (win rate %+.0f)" % (n, 100 * unused, 100 * diff)))
    print("%-24s %4.1f%%  %s" % (d, 100 * W / N, "; ".join(x for _, x in sorted(out, reverse=True)[:5]) or "-"), flush=True)
