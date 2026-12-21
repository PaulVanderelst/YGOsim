#!/usr/bin/env python3
"""Teach a deck's fast player what the thinking player (search) does differently.

Plays games with the search player for DECK (against the other decks), records every main-phase or
chain decision where search disagreed with the rule-based player, and nudges the deck's brain:
cards search chose more often get a higher 'play'/'chain' value, cards it avoided a lower one.
Then checks on fresh games that the nudged brain is not worse, and saves it.

Usage: distill.py --deck nekroz [--games 40] [--opponents all] [--rules mr3-draw] [--strength 0.15]
"""
import argparse, collections, json, math, os, random, subprocess, tempfile

ap = argparse.ArgumentParser()
ap.add_argument("--run", default="./run"); ap.add_argument("--cdb", default="vendor/cdb"); ap.add_argument("--scripts", default="vendor/scripts")
ap.add_argument("--deck", required=True); ap.add_argument("--opponents", default="all")
ap.add_argument("--games", type=int, default=40, help="search games per opponent (slow)")
ap.add_argument("--rules", default="mr3-draw"); ap.add_argument("--strength", type=float, default=0.10)
ap.add_argument("--validate-games", type=int, default=300)
a = ap.parse_args()
decks = sorted(f[:-4] for f in os.listdir("decks") if f.endswith(".ydk"))
opps = [d for d in decks if d != a.deck] if a.opponents == "all" else a.opponents.split(",")
brain_path = "decks/%s.brain.json" % a.deck
brain = json.load(open(brain_path)) if os.path.exists(brain_path) else {"deck": a.deck, "global": {}, "cards": {}}
tmp = tempfile.mkdtemp()
log = os.path.join(tmp, "search.log")

def run(agent_a, brain_a, opp, games, seed, out, env=None):
    cmd = [a.run, "--cdb", a.cdb, "--scripts", a.scripts, "--deck-a", "decks/%s.ydk" % a.deck, "--deck-b", "decks/%s.ydk" % opp,
           "--agent-a", agent_a, "--agent-b", "heuristic", "--games", str(games), "--seed", str(seed), "--rules", a.rules, "--out", out]
    if brain_a: cmd += ["--brain-a", brain_a]
    ob = "decks/%s.brain.json" % opp
    if os.path.exists(ob): cmd += ["--brain-b", ob]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    return json.load(open(os.path.join(out, "summary.json")))

bp = os.path.join(tmp, "brain.json"); json.dump(brain, open(bp, "w"))
env = dict(os.environ, YGOSIM_SEARCH_LOG=log)
for i, o in enumerate(opps):
    run("search", bp, o, a.games, 500 + i, os.path.join(tmp, "s"), env)
    print("search games vs", o, "done", flush=True)

play, chain = collections.Counter(), collections.Counter()
for line in open(log) if os.path.exists(log) else []:
    t, chosen, dropped, gap = line.split(); chosen, dropped, t = int(chosen), int(dropped), int(t)
    # Only card-versus-card choices teach a per-card value. "Pass / next phase instead of card X" depends
    # on the moment, and turning it into "play X less" made the fast player too passive (tested).
    if not (chosen and dropped) or chosen == dropped:
        continue
    target = play if t == 11 else chain   # 11 = idle command, 16 = chain
    target[chosen] += 1
    target[dropped] -= 1
names = {}
try:
    import sqlite3
    names = dict(sqlite3.connect(os.path.join(a.cdb, "cards.cdb")).execute("select id, name from texts"))
except Exception:
    pass
new = json.loads(json.dumps(brain))
for counter, key in ((play, "play"), (chain, "chain")):
    for code, net in counter.items():
        c = new["cards"].setdefault(str(code), {"name": names.get(code, str(code))})
        old = c.get(key, 1.0)
        c[key] = round(max(0.02, min(20, old * math.exp(a.strength * math.copysign(math.log1p(abs(net)), net)))), 3)
        print("%-40s %s %.2f -> %.2f (net %+d)" % (names.get(code, code)[:40], key, old, c[key], net))
np_ = os.path.join(tmp, "new.json"); json.dump(new, open(np_, "w"))
W0 = W1 = N = 0
for i, o in enumerate(opps):
    n = max(20, a.validate_games // len(opps))
    s0 = run("heuristic", bp, o, n, 9000 + i, os.path.join(tmp, "v0"))
    s1 = run("heuristic", np_, o, n, 9000 + i, os.path.join(tmp, "v1"))
    W0 += s0["wins_a"]; W1 += s1["wins_a"]; N += s0["games_played"]
p0, p1 = W0 / N, W1 / N
print("validation (fast player, %d games): before %.1f%%, after %.1f%%" % (N, 100 * p0, 100 * p1))
if p1 >= p0:
    new.setdefault("training", {}).setdefault("distilled", []).append({"games": a.games * len(opps), "before": round(p0, 4), "after": round(p1, 4)})
    json.dump(new, open(brain_path, "w"), indent=1)
    print("saved", brain_path)
else:
    print("not better: brain unchanged")
