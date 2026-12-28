#!/usr/bin/env python3
"""The learning settings compete too, so that the loop finds out by itself how to learn (state/ways.json).

A "way" is a set of settings of `learn train` (step size, how it shrinks, curiosity, ...). Every generation the self-play machines
are divided over the ways; each way's network is measured against the best network, with the same number of machines per way.
The results add up over the generations (older ones count less). The best way gets the spare machines. A way that is clearly
worse after enough generations is replaced by a variation of the best one, so the search for better settings never ends.

ways.py args STATE WORKER     settings for this self-play machine (WORKER counts from 1), as options of `learn train`
ways.py name STATE WORKER     the name of its way
"""
import json, math, os, random, sys
KEEP = 0.93          # weight of a result, one generation later
MIN_GENERATIONS = 6  # results before a way can be replaced
EACH = 3             # machines every way gets; the rest goes to the best way
START = [
    {"name": "plain",   "set": {"lr": 0.0005, "lr-end": 0.0005, "average-from": 1.0, "entropy": 0.0, "games": 512, "lambda": 0.8}},
    {"name": "steady",  "set": {"lr": 0.0005, "lr-end": 0.00005, "average-from": 0.5, "entropy": 0.0, "games": 512, "lambda": 0.8}},
    {"name": "curious", "set": {"lr": 0.0005, "lr-end": 0.00005, "average-from": 0.5, "entropy": 0.01, "games": 512, "lambda": 0.8}},
    {"name": "patient", "set": {"lr": 0.0002, "lr-end": 0.00003, "average-from": 0.5, "entropy": 0.0, "games": 2048, "lambda": 0.95}},
]
LIMITS = {"lr": (0.00003, 0.002), "lr-end": (0.00001, 0.002), "average-from": (0.2, 1.0), "entropy": (0.0, 0.03), "games": (256, 4096), "lambda": (0.6, 0.98), "forget": (0.0, 0.6)}
UNKNOWN = 0.5        # a way's result = win rate against the best + this x its lead on the unknown-cards score (scripts/unknown.py)

def load(state):
    try: d = json.load(open(os.path.join(state, "ways.json")))
    except Exception: d = {"ways": json.loads(json.dumps(START)), "made": 0}
    for w in d["ways"]:
        for k in ("weight", "sum", "generations"): w.setdefault(k, 0)
        w["set"].setdefault("forget", 0.0)
    # 29 Dec 2026: reading cards. Two ways that forget cards during training (runner/learn.cpp, --forget) join; the two weakest leave.
    if not d.get("forgetting"):
        d["forgetting"] = True
        if len(d["ways"]) >= 4:
            top = best(d["ways"])
            for f in (0.25, 0.5):
                low = min((w for w in d["ways"] if w is not top and w["set"]["forget"] == 0), key=score)
                d["ways"][d["ways"].index(low)] = {"name": "forget %d" % round(100 * f), "from": top["name"], "set": dict(top["set"], forget=f), "weight": 0, "sum": 0, "generations": 0}
            # the others start again too: results now also count unknown cards
            for w in d["ways"]: w["weight"] = w["sum"] = w["generations"] = 0
    return d
def save(state, d): json.dump(d, open(os.path.join(state, "ways.json"), "w"), indent=1)
def score(w): return w["sum"] / w["weight"] if w["weight"] else 0.5
def best(ways): return max(ways, key=lambda w: (score(w) if w["generations"] >= 3 else 0.0))
def way_of(d, worker):
    ways, i = d["ways"], max(0, worker - 1)
    return ways[i % len(ways)] if i < EACH * len(ways) else best(ways)

def variation(way, rng, number):
    """The best way with one or two settings changed."""
    s = dict(way["set"])
    for k in rng.sample(sorted(LIMITS), rng.choice([1, 2])):
        lo, hi = LIMITS[k]
        if k == "entropy": v = rng.choice([0.0, 0.002, 0.005, 0.01, 0.02]) if s[k] == 0 else s[k] * rng.choice([0, 0.5, 2])
        elif k == "forget": v = rng.choice([x for x in (0.0, 0.15, 0.25, 0.35, 0.5) if x != s[k]])
        elif k == "average-from": v = rng.choice([0.3, 0.5, 0.7, 1.0])
        elif k == "lambda": v = s[k] + rng.choice([-0.1, -0.05, 0.05, 0.1])
        else: v = s[k] * rng.choice([0.4, 0.6, 1.7, 2.5])
        s[k] = int(min(hi, max(lo, v))) if k == "games" else round(min(hi, max(lo, v)), 6)
    s["lr-end"] = min(s["lr-end"], s["lr"])
    return {"name": "variation %d" % number, "from": way["name"], "set": s, "weight": 0, "sum": 0, "generations": 0}

def record(d, results, games, rng=random):
    """results: {name: win rate against the best network + UNKNOWN x lead on unknown cards}, all measured with the same number of machines and games.
    Returns what changed, in words (or None)."""
    ways = d["ways"]
    for w in ways:
        if w["name"] not in results: continue
        w["weight"] = w["weight"] * KEEP + 1; w["sum"] = w["sum"] * KEEP + results[w["name"]]; w["generations"] += 1
    old = [w for w in ways if w["generations"] >= MIN_GENERATIONS]
    if len(old) < 2: return None
    top, low = max(old, key=score), min(old, key=score)
    error = math.sqrt(0.25 / games * (1 / top["weight"] + 1 / low["weight"]))   # of the difference between the two
    if score(top) - score(low) < 1.5 * error: 
        # no clear difference for long: the settings that differ don't matter, so try something else
        if low["generations"] < 4 * MIN_GENERATIONS: return None
    d["made"] += 1
    new = variation(top, rng, d["made"])
    while any(new["set"] == w["set"] for w in ways): new = variation(top, rng, d["made"])
    d.setdefault("past", []).append({"name": low["name"], "set": low["set"], "score": round(score(low), 4), "generations": low["generations"], "best": top["name"], "best_score": round(score(top), 4)})
    ways[ways.index(low)] = new
    return "way \"%s\" (%.1f%%) replaced by \"%s\", made from \"%s\" (%.1f%%)" % (low["name"], 100 * score(low), new["name"], top["name"], 100 * score(top))

if __name__ == "__main__":
    what, state, worker = sys.argv[1], sys.argv[2], int(sys.argv[3])
    w = way_of(load(state), worker)
    print(w["name"].replace(" ", "-") if what == "name" else " ".join("--%s %s" % (k, format(v, "f").rstrip("0").rstrip(".") if isinstance(v, float) else v) for k, v in w["set"].items()))
