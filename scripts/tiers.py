#!/usr/bin/env python3
"""The tier list, quickly: every deck against every other, the best published network alone on both sides (no thinking ahead).

tiers.py plan                     -> prints the decks (comma separated), or nothing when the last tier list is still up to date
tiers.py save FIELD.json [URL]    -> writes results/runs/<id>-tiers/ from what `learn field` measured, and removes old tier lists (7 are kept)

One GitHub machine plays all of it in about an hour, next to the learning loop (which leaves room for one), so nothing waits for it. The old
way (workflow "Meta test", player "search") thinks ahead: some 45 machine hours, during which the loop has 4 machines. On 30 Dec 2026 thinking won
50-54% against the network alone, so the network alone gives about the same picture. There are no card statistics in it ("nocards").
"""
import datetime, glob, json, math, os, shutil, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from decksig import deck_names, signature
from runfiles import write_run
RUNS = "results/runs"
gen = lambda: json.load(open("site/engine/net.json"))[-1]["generation"]
def net_gen():   # the generation of the published network: the last published one in its history
    return max((e["generation"] for e in json.load(open("site/engine/net.json")) if e.get("published")), default=gen())
lists = lambda: {n: signature("decks/%s.ydk" % n) for n in deck_names()}
def wilson(p, n):
    if not n: return [0, 0]
    z = 1.96; d = 1 + z * z / n; c = (p + z * z / (2 * n)) / d; h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0, c - h), 4), round(min(1, c + h), 4)]

if sys.argv[1] == "plan":
    old = sorted(glob.glob(RUNS + "/*-tiers/summary.json"))
    if old and "--force" not in sys.argv:
        s = json.load(open(old[-1]))
        if s.get("network") == net_gen() and s.get("lists") == lists(): sys.exit(0)
    print(",".join(lists())); sys.exit(0)

rows = [r for r in json.load(open(sys.argv[2])) if r["first"][1] + r["second"][1]]
now = datetime.datetime.now(datetime.timezone.utc); rid = now.strftime("%Y%m%d-%H%M%S") + "-tiers"
M, D = [], {}
for r in rows:
    (w1, n1), (w2, n2) = r["first"], r["second"]; n, w, dr = n1 + n2, w1 + w2, r["draws"]
    wa = round(w - dr / 2); M.append({"a": r["a"], "b": r["b"], "games": n, "errors": 0, "wins_a": wa, "wins_b": n - wa - dr, "draws": dr, "win_rate_a": round(w / n, 4), "ci95_a": wilson(w / n, n)})
    for me, first, second in ((r["a"], (w1, n1), (w2, n2)), (r["b"], (n2 - w2, n2), (n1 - w1, n1))):
        e = D.setdefault(me, {"f": [0, 0], "s": [0, 0], "d": 0, "m": 0, "mw": 0})
        for k, v in (("f", first), ("s", second)): e[k][0] += v[0]; e[k][1] += v[1]
        e["d"] += dr; e["m"] += 1; e["mw"] += (first[0] + second[0]) > n / 2
ranking, stats = [], {}
for name, e in D.items():
    n, w = e["f"][1] + e["s"][1], e["f"][0] + e["s"][0]; wins = round(w - e["d"] / 2); side = lambda x: {"games": x[1], "wins": x[0], "rate": round(x[0] / x[1], 4) if x[1] else None}
    row = {"deck": name, "games": n, "wins": wins, "losses": n - wins - e["d"], "draws": e["d"], "win_rate": round(w / n, 4), "ci95": wilson(w / n, n), "matchups": e["m"], "matchups_won": e["mw"]}
    ranking.append(row); stats[name] = dict(row, going_first=side(e["f"]), going_second=side(e["s"]), avg_turns="–", avg_turns_when_winning=None, win_reasons={}, turn_histogram={}, cards=[])
ranking.sort(key=lambda r: -r["win_rate"])
for i, r in enumerate(ranking): r["rank"] = i + 1
run = {"id": rid, "name": "Tier list", "mode": "round-robin", "decks": "all", "opponents": "", "games_per_matchup": round(sum(m["games"] for m in M) / max(1, len(M))), "agent": "net", "nocards": True, "brains": True, "network": net_gen(),
       "rules": "mr3-draw", "seed": "", "actions_url": sys.argv[3] if len(sys.argv) > 3 else "", "created": now.isoformat(timespec="seconds"), "lists": {n: s for n, s in lists().items() if n in D},
       "matchups": M, "ranking": ranking, "deck_stats": stats, "games_total": sum(m["games"] for m in M), "errors_total": 0}
os.makedirs(os.path.join(RUNS, rid)); write_run(os.path.join(RUNS, rid), run, []); os.remove(os.path.join(RUNS, rid, "matchups.json"))
for old in sorted(glob.glob(RUNS + "/*-tiers"))[:-7]: shutil.rmtree(old)
print("## Tier list (generation %s, %d games per matchup)\n\n| # | Deck | Wins |\n|---|---|---|" % (run["network"], run["games_per_matchup"]))
for r in ranking: print("| %d | %s | %.1f%% |" % (r["rank"], r["deck"], 100 * r["win_rate"]))
