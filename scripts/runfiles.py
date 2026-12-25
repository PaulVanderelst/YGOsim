"""Writes the files of one test in results/runs/<id>/ (see fight_collect.py)."""
import json
import os

KEEP = ("a", "b", "games", "wins_a", "wins_b", "draws", "win_rate_a")


def write_run(run_dir, run, matchups):
    def dump(name, data):
        with open(os.path.join(run_dir, name), "w") as f:
            json.dump(data, f, separators=(",", ":"))
    small = {k: v for k, v in run.items() if k != "deck_stats"}
    small["matchups"] = [{k: m[k] for k in KEEP} for m in run["matchups"]]
    dump("run.json", run)
    dump("summary.json", small)
    dump("matchups.json", matchups)
    write_deck_cards(run_dir, matchups)


# Per deck, its cards against each opponent (small files for the deck page: matchups.json is ~10 MB for a full meta test).
# cards/<deck>.json = {"deck": name, "vs": {opponent: [[code, games_used, impact, win_rate_used, win_rate_not_used], ...]}}
def write_deck_cards(run_dir, matchups):
    per = {}
    for m in matchups:
        for me, opp, cards in ((m.get("deck_a"), m.get("deck_b"), m.get("cards_a")), (m.get("deck_b"), m.get("deck_a"), m.get("cards_b"))):
            if not me or not opp or not cards or me == opp:
                continue
            rows = [[c["code"], c.get("games_used", 0), round(c.get("impact") or 0, 4), round(c.get("win_rate_used", -1), 4), round(c.get("win_rate_not_used", -1), 4)]
                    for c in cards if c.get("games_used", 0) > 0]
            per.setdefault(me, {})[opp] = rows
    if not per:
        return
    os.makedirs(os.path.join(run_dir, "cards"), exist_ok=True)
    for me, vs in per.items():
        with open(os.path.join(run_dir, "cards", me + ".json"), "w") as f:
            json.dump({"deck": me, "vs": vs}, f, separators=(",", ":"))
