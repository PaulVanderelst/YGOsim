#!/usr/bin/env python3
"""After the night's last training round: keep the meta up to date by itself (called by the workflow "Self-play learning").

The tests are played by the strongest player (thinks ahead, both sides): about 5-8 hours for all decks, 100 games per matchup.
- never tested by it, or the last full test is a week old and a better network is out since: test all decks;
- decks that are new or whose list changed since their last test: test those against all others;
- else: nothing. (A full test adds ~11 MB to the repository, so not every night.)
Usage: night_meta.py [--dry-run]"""
import datetime, glob, json, os, random, subprocess, sys
sys.path.insert(0, os.path.dirname(__file__))
from decksig import deck_names, signature

def plan(runs, decks, network, now):
    """runs: summaries of tests; decks: {name: list fingerprint}. -> workflow inputs or None"""
    runs = sorted((r for r in runs if r.get("agent") == "search" and r.get("brains")), key=lambda r: r["created"], reverse=True)
    full = next((r for r in runs if r["mode"] == "round-robin" and len(r["ranking"]) >= 0.7 * len(decks)), None)
    week = full and now - datetime.datetime.fromisoformat(full["created"]) >= datetime.timedelta(days=7)
    if not full or (week and network and network > (full.get("network") or 0)):
        return {"name": "All %d decks" % len(decks), "mode": "round-robin", "decks": "all", "opponents": ""}
    tested = {}
    for r in runs:
        if r["created"] < full["created"]: break
        for d, s in (r.get("lists") or {}).items():
            if d in r["decks"].split(",") or r["decks"] == "all": tested.setdefault(d, s)
    stale = [d for d, s in decks.items() if tested.get(d) != s]
    if not stale: return None
    if len(stale) >= 0.7 * len(decks): return {"name": "All %d decks" % len(decks), "mode": "round-robin", "decks": "all", "opponents": ""}
    return {"name": "%d new or changed deck%s" % (len(stale), "s" if len(stale) > 1 else ""), "mode": "gauntlet", "decks": ",".join(stale), "opponents": "all"}

if __name__ == "__main__":
    runs = [json.load(open(f)) for f in glob.glob("results/runs/*/summary.json")]
    net = json.load(open("site/engine/net.json"))[-1]["generation"] if os.path.exists("site/engine/net.json") else 0
    p = plan(runs, {d: signature("decks/%s.ydk" % d) for d in deck_names()}, net, datetime.datetime.now(datetime.timezone.utc))
    print("Meta:", p["name"] + " will be tested." if p else "up to date, no test needed.")
    if p and "--dry-run" not in sys.argv:
        p.update(games="100", agent="search", brains="true", rules="mr3-draw", seed=str(random.randrange(100000)))
        subprocess.run(["gh", "workflow", "run", "fight.yml", "--ref", "main"] + [x for k, v in p.items() if v != "" for x in ("-f", "%s=%s" % (k, v))], check=True)
