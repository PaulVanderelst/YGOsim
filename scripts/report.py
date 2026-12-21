#!/usr/bin/env python3
"""Turn a results folder (summary.json from runner/run.cpp) into a readable markdown report.

Usage: report.py <results_dir> [min_games]
  min_games: cards used in fewer games than this are listed but not ranked (default 20)
"""
import json
import os
import sys

res_dir = sys.argv[1] if len(sys.argv) > 1 else "results"
min_games = int(sys.argv[2]) if len(sys.argv) > 2 else 20
s = json.load(open(os.path.join(res_dir, "summary.json")))


def pct(x):
    return "-" if x is None or x < 0 else "%.1f%%" % (100 * x)


def ci(w):
    return "%s (95%%: %s - %s)" % (pct(w["rate"]), pct(w["ci95"][0]), pct(w["ci95"][1]))


A, B = s["deck_a"], s["deck_b"]
t = s["turns"]
out = []
out.append("## %s vs %s" % (A, B))
out.append("")
out.append("%d games, players: %s (%s) vs %s (%s), seed %s, %.0f s"
           % (s["games_played"], A, s["agent_a"], B, s["agent_b"], s["seed"], s["seconds"]))
out.append("")
out.append("| | %s | %s |" % (A, B))
out.append("|---|---|---|")
out.append("| Wins | %d | %d |" % (s["wins_a"], s["wins_b"]))
out.append("| Win rate | %s | %s |" % (ci(s["win_rate_a"]), ci(s["win_rate_b"])))
out.append("| Average game length when winning | %.1f turns | %.1f turns |"
           % (t["mean_when_a_wins"], t["mean_when_b_wins"]))
out.append("")
out.append("- %s going first: %s of %d games; going second: %s of %d games"
           % (A, ci(s["a_going_first"]), s["a_going_first"]["games"],
              ci(s["a_going_second"]), s["a_going_second"]["games"]))
out.append("- Draws: %d (turn limit %d: %d), errors: %d"
           % (s["draws"], s["turn_limit"], s["turn_limit_draws"], s["errors"]))
out.append("- Game length: mean %.1f turns, median %.0f, 10%% of games end by turn %.0f, 90%% by turn %.0f (min %d, max %d)"
           % (t["mean"], t["median"], t["p10"], t["p90"], t["min"], t["max"]))
out.append("- How games end: " + ", ".join("%s %d" % (k.replace("_", " "), v)
                                         for k, v in sorted(s["win_reasons"].items(), key=lambda kv: -kv[1])))
out.append("")

# Turn histogram, in buckets of 5 turns
buckets = {}
for k, v in t["histogram"].items():
    b = (int(k) - 1) // 5 * 5 + 1
    buckets[b] = buckets.get(b, 0) + v
if buckets:
    top = max(buckets.values())
    out.append("```")
    out.append("turns    games")
    for b in sorted(buckets):
        out.append("%3d-%-3d  %5d %s" % (b, b + 4, buckets[b], "#" * max(1, round(40 * buckets[b] / top))))
    out.append("```")
    out.append("")

for deck, key in ((A, "cards_a"), (B, "cards_b")):
    cards = s[key]
    out.append("### %s: cards" % deck)
    out.append("")
    out.append("**Impact** = win rate in games where the card was used, minus win rate where it wasn't. "
               "It shows association, not proof: a card that is only used when you are already winning also scores high.")
    out.append("")
    out.append("| Card | Copies | Drawn in | Win% drawn | Win% not drawn | Used in | Times used | First used (turn) | Win% used | Win% not used | Impact | Final blows |")
    out.append("|---|---|---|---|---|---|---|---|---|---|---|---|")
    ranked = sorted(cards, key=lambda c: (c["games_used"] < min_games, -c["impact"]))
    for c in ranked:
        low = c["games_used"] < min_games
        imp = "(few games)" if low else "%+.1f" % (100 * c["impact"])
        out.append("| %s%s | %d | %d | %s | %s | %d | %d | %.1f | %s | %s | %s | %d |" % (
            c["name"], " (extra)" if c["zone"] == "extra" else "", c["copies"], c["games_drawn"],
            pct(c["win_rate_drawn"]), pct(c["win_rate_not_drawn"]), c["games_used"], c["times_used"],
            c["avg_first_use_turn"], pct(c["win_rate_used"]), pct(c["win_rate_not_used"]), imp, c["final_blows"]))
    out.append("")

print("\n".join(out))
