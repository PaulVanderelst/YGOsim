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
