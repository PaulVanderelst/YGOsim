#!/usr/bin/env python3
"""Work out which matchups a test needs, shared out over machines. Prints JSON for the workflow matrix.

Usage: fight_plan.py <mode> <decks> <opponents> [decks_dir] [max_machines] [matchups_per_machine]
  mode       gauntlet (each deck vs each opponent) or round-robin (all decks vs each other)
  decks      comma separated deck names, or 'all' (every deck that isn't archived)
  opponents  comma separated deck names, or 'all' (ignored for round-robin)
"""
import itertools
import json
import os
import sys

from decksig import deck_names

mode, decks_arg = sys.argv[1], sys.argv[2]
opp_arg = sys.argv[3] if len(sys.argv) > 3 else ""
decks_dir = sys.argv[4] if len(sys.argv) > 4 else "decks"
available = sorted(f[:-4] for f in os.listdir(decks_dir) if f.endswith(".ydk"))


def names(arg):
    if arg.strip().lower() in ("all", "*"):
        return deck_names(decks_dir)
    out = []
    for n in arg.split(","):
        n = n.strip()
        if n.endswith(".ydk"):
            n = n[:-4]
        if not n:
            continue
        if n not in available:
            sys.exit("unknown deck: %s (have: %s)" % (n, ", ".join(available)))
        if n not in out:
            out.append(n)
    return out


decks = names(decks_arg)
pairs = []
if mode == "round-robin":
    pairs = [list(p) for p in itertools.combinations(decks, 2)]
elif mode == "gauntlet":
    opps = names(opp_arg)
    seen = set()
    for d in decks:
        for o in opps:
            key = tuple(sorted((d, o)))
            if d != o and key not in seen:
                seen.add(key)
                pairs.append([d, o])
else:
    sys.exit("mode must be gauntlet or round-robin")
if not pairs:
    sys.exit("no matchups: pick at least two different decks")
# GitHub allows 256 jobs per run and about 20 at once: a machine plays several matchups one after the other.
n = min(len(pairs), int(sys.argv[5]) if len(sys.argv) > 5 else 40)
if len(sys.argv) > 6:  # a machine plays this many matchups at the same time, one per core
    n = min(n, -(-len(pairs) // int(sys.argv[6])))
parts = [[] for _ in range(n)]
for i, (a, b) in enumerate(pairs):
    parts[i % n].append("%d %s %s" % (i, a, b))
print(json.dumps([{"part": k + 1, "of": n, "pairs": "\n".join(p)} for k, p in enumerate(parts)]))
