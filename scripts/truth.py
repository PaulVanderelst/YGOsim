#!/usr/bin/env python3
"""Sums up the truth test (runner/truth.h): truth.py FILES...
cost = how many points of win chance the network's choice gives away against the best option (picked on one half of the
play-outs, measured on the other, so it can come out negative by luck when there is nothing to gain)."""
import json, sys, math, collections
D = [json.loads(l) for f in sys.argv[1:] for l in open(f) if l.strip().endswith("}")]
def cost(o):
    t = 0
    for x, y in (("a", "b"), ("b", "a")):
        i = max(range(len(o)), key=lambda k: (o[k][x], -k)); t += o[i][y] - o[0][y]
    return t / 2
def line(name, v):
    n = len(v)
    if n < 5: return
    m = sum(v) / n; s = math.sqrt(sum((x - m) ** 2 for x in v) / max(1, n - 1) / n)
    print("| %s | %d | %+.2f | ±%.2f |" % (name, n, 100 * m, 196 * s))
print("%d decisions of %d duels\n\n| The network's choice | Decisions | Cost, points of win chance | |\n|---|---|---|---|" % (len(D), len({d["game"] for d in D})))
line("all", [cost(d["o"]) for d in D])
by = collections.defaultdict(list)
for d in D: by[d["o"][0]["k"] + ("" if d["mine"] else " (opponent's turn)")].append(cost(d["o"]))
for k, v in sorted(by.items(), key=lambda x: -sum(x[1])): line(k, v)
print("\n| Instead of | other option | Decisions | Other minus chosen | |\n|---|---|---|---|---|")
pair = collections.defaultdict(list)
for d in D:
    o = d["o"]; seen = set()
    for x in o[1:]:
        if x["k"] in seen: continue
        seen.add(x["k"]); same = [y for y in o[1:] if y["k"] == x["k"]]
        pair[(o[0]["k"], x["k"])].append(sum((y["a"] + y["b"]) / 2 for y in same) / len(same) - (o[0]["a"] + o[0]["b"]) / 2)
for (a, b), v in sorted(pair.items(), key=lambda x: -len(x[1]))[:22]:
    n = len(v); m = sum(v) / n; s = math.sqrt(sum((x - m) ** 2 for x in v) / max(1, n - 1) / n)
    if n >= 8: print("| %s | %s | %d | %+.1f | ±%.1f |" % (a, b, n, 100 * m, 196 * s))
print("\nBy how sure the network was of its choice:\n\n| Sure | Decisions | Cost | |\n|---|---|---|---|")
for lo, hi in ((0, .6), (.6, .9), (.9, .97), (.97, 1.01)): line("%d-%d%%" % (100 * lo, min(100, 100 * hi)), [cost(d["o"]) for d in D if lo <= d["o"][0]["p"] < hi])
