#!/usr/bin/env python3
"""Merge the matchup results of one fight into results/runs/<run_id>/.

Usage: fight_collect.py <downloaded_dir> <run_dir> <meta.json>
  downloaded_dir  folder with one sub folder per matchup, each holding summary.json
  run_dir         where to write run.json and matchups/<a>__<b>.json
  meta.json       name, mode, settings, Actions run id/url (written by the workflow)
"""
import glob
import json
import math
import os
import sys

from decksig import signature

src, run_dir, meta_path = sys.argv[1], sys.argv[2], sys.argv[3]
meta = json.load(open(meta_path))
os.makedirs(os.path.join(run_dir, "matchups"), exist_ok=True)


def wilson(k, n):
    if n == 0:
        return [0, 0]
    z, p = 1.96, k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0, c - h), 4), round(min(1, c + h), 4)]


matchups = []
summaries = []
for path in sorted(glob.glob(os.path.join(src, "**", "summary.json"), recursive=True)):
    s = json.load(open(path))
    fname = "%s__%s.json" % (s["deck_a"], s["deck_b"])
    json.dump(s, open(os.path.join(run_dir, "matchups", fname), "w"), indent=1)
    summaries.append(s)
    matchups.append({
        "a": s["deck_a"], "b": s["deck_b"], "games": s["games_played"], "errors": s["errors"],
        "wins_a": s["wins_a"], "wins_b": s["wins_b"], "draws": s["draws"],
        "win_rate_a": s["win_rate_a"]["rate"], "ci95_a": s["win_rate_a"]["ci95"],
        "avg_turns": s["turns"]["mean"], "file": "matchups/" + fname,
    })

# Per deck: totals, ranking, merged card statistics and game shape.
decks = {}


def deck_entry(name):
    return decks.setdefault(name, {
        "deck": name, "games": 0, "wins": 0, "losses": 0, "draws": 0, "matchups": 0, "matchups_won": 0,
        "first_games": 0, "first_wins": 0, "second_games": 0, "second_wins": 0,
        "turn_sum": 0.0, "win_turn_sum": 0.0, "win_reasons": {}, "cards": {}, "turn_histogram": {},
    })


def add_cards(entry, cards, games):
    for c in cards:
        e = entry["cards"].setdefault(str(c["code"]), {
            "code": c["code"], "name": c["name"], "zone": c["zone"], "copies": c["copies"],
            "games": 0, "drawn": 0, "drawn_wins": 0.0, "not_drawn_wins": 0.0,
            "used": 0, "used_wins": 0.0, "not_used_wins": 0.0, "times_used": 0,
            "first_use_sum": 0.0, "final_blows": 0,
        })
        nd, nu = games - c["games_drawn"], games - c["games_used"]
        e["games"] += games
        e["drawn"] += c["games_drawn"]
        e["drawn_wins"] += max(c["win_rate_drawn"], 0) * c["games_drawn"]
        e["not_drawn_wins"] += max(c["win_rate_not_drawn"], 0) * nd
        e["used"] += c["games_used"]
        e["used_wins"] += max(c["win_rate_used"], 0) * c["games_used"]
        e["not_used_wins"] += max(c["win_rate_not_used"], 0) * nu
        e["times_used"] += c["times_used"]
        e["first_use_sum"] += c["avg_first_use_turn"] * c["games_used"]
        e["final_blows"] += c["final_blows"]


for s in summaries:
    n = s["games_played"]
    for side, other in (("a", "b"), ("b", "a")):
        e = deck_entry(s["deck_" + side])
        w, l = s["wins_" + side], s["wins_" + other]
        e["games"] += n
        e["wins"] += w
        e["losses"] += l
        e["draws"] += s["draws"]
        e["matchups"] += 1
        e["matchups_won"] += 1 if w > l else 0
        fa, sa = s["a_going_first"], s["a_going_second"]
        if side == "a":
            e["first_games"] += fa["games"]; e["first_wins"] += fa["wins"]
            e["second_games"] += sa["games"]; e["second_wins"] += sa["wins"]
        else:
            # B goes first exactly when A goes second
            e["first_games"] += sa["games"]; e["first_wins"] += sa["games"] - sa["wins"]
            e["second_games"] += fa["games"]; e["second_wins"] += fa["games"] - fa["wins"]
        e["turn_sum"] += s["turns"]["mean"] * n
        e["win_turn_sum"] += s["turns"]["mean_when_%s_wins" % side] * w
        for k, v in s["win_reasons"].items():
            e["win_reasons"][k] = e["win_reasons"].get(k, 0) + v
        for k, v in s["turns"]["histogram"].items():
            e["turn_histogram"][k] = e["turn_histogram"].get(k, 0) + v
        add_cards(e, s["cards_" + side], n)

ranking = []
deck_stats = {}
for name, e in decks.items():
    g = max(e["games"], 1)
    cards = []
    for c in e["cards"].values():
        nd, nu = c["games"] - c["drawn"], c["games"] - c["used"]
        wr_u = c["used_wins"] / c["used"] if c["used"] else None
        wr_nu = c["not_used_wins"] / nu if nu else None
        cards.append({
            "code": c["code"], "name": c["name"], "zone": c["zone"], "copies": c["copies"],
            "games_drawn": c["drawn"], "drawn_pct": round(c["drawn"] / max(c["games"], 1), 4),
            "win_rate_drawn": round(c["drawn_wins"] / c["drawn"], 4) if c["drawn"] else None,
            "win_rate_not_drawn": round(c["not_drawn_wins"] / nd, 4) if nd else None,
            "games_used": c["used"], "used_pct": round(c["used"] / max(c["games"], 1), 4),
            "times_used": c["times_used"],
            "avg_first_use_turn": round(c["first_use_sum"] / c["used"], 1) if c["used"] else None,
            "win_rate_used": round(wr_u, 4) if wr_u is not None else None,
            "win_rate_not_used": round(wr_nu, 4) if wr_nu is not None else None,
            "impact": round(wr_u - wr_nu, 4) if (wr_u is not None and wr_nu is not None) else None,
            "final_blows": c["final_blows"],
        })
    cards.sort(key=lambda c: -(c["impact"] if c["impact"] is not None else -9))
    entry = {
        "deck": name, "games": e["games"], "wins": e["wins"], "losses": e["losses"], "draws": e["draws"],
        "win_rate": round((e["wins"] + 0.5 * e["draws"]) / g, 4), "ci95": wilson(e["wins"] + 0.5 * e["draws"], g),
        "matchups": e["matchups"], "matchups_won": e["matchups_won"],
    }
    ranking.append(entry)
    deck_stats[name] = dict(entry, **{
        "going_first": {"games": e["first_games"], "wins": e["first_wins"],
                        "rate": round(e["first_wins"] / e["first_games"], 4) if e["first_games"] else None},
        "going_second": {"games": e["second_games"], "wins": e["second_wins"],
                         "rate": round(e["second_wins"] / e["second_games"], 4) if e["second_games"] else None},
        "avg_turns": round(e["turn_sum"] / g, 2),
        "avg_turns_when_winning": round(e["win_turn_sum"] / e["wins"], 2) if e["wins"] else None,
        "win_reasons": e["win_reasons"], "turn_histogram": e["turn_histogram"], "cards": cards,
    })
ranking.sort(key=lambda r: (-r["win_rate"], -r["matchups_won"]))
for i, r in enumerate(ranking):
    r["rank"] = i + 1

lists = {n: signature("decks/%s.ydk" % n) for n in decks if os.path.exists("decks/%s.ydk" % n)}
run = dict(meta)
run.update({
    "lists": lists,
    "matchups": matchups, "ranking": ranking, "deck_stats": deck_stats,
    "games_total": sum(m["games"] for m in matchups),
    "errors_total": sum(m["errors"] for m in matchups),
})
json.dump(run, open(os.path.join(run_dir, "run.json"), "w"), indent=1)

# Short markdown for the Actions run page
print("## %s\n" % meta.get("name", "Fight"))
print("| Rank | Deck | Win rate | 95% range | Games | Matchups won |")
print("|---|---|---|---|---|---|")
for r in ranking:
    print("| %d | %s | %.1f%% | %.1f%% - %.1f%% | %d | %d / %d |" % (
        r["rank"], r["deck"], 100 * r["win_rate"], 100 * r["ci95"][0], 100 * r["ci95"][1],
        r["games"], r["matchups_won"], r["matchups"]))
print("\n| Deck A | Deck B | A win rate | Games |\n|---|---|---|---|")
for m in matchups:
    print("| %s | %s | %.1f%% | %d |" % (m["a"], m["b"], 100 * m["win_rate_a"], m["games"]))
