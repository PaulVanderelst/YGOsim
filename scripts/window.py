#!/usr/bin/env python3
"""Who gets GitHub's machines (about 20 at a time): the learning loop, or heavy jobs.

Rules (learning.json):
  - The learning loop (workflow "Self-play learning") uses every free hour.
  - A heavy job started by hand (meta test, deck search, deck training, combos, benchmark, exam) goes first: the loop ends its
    current generation and waits; "Night training" restarts it within 30 minutes of the heavy job ending.
  - Automatic heavy work (bringing the meta up to date with the best network) runs only in the weekly window
    ("heavy_window", default Sunday 07:00-19:00 UTC = 08:00-20:00 in Belgium), when the loop pauses.

Usage: window.py loop-may-run   -> exit 0 if the loop may start / go on, else prints why and exits 1
       window.py in-window      -> exit 0 inside the weekly window
"""
import datetime, json, subprocess, sys

HEAVY = ["fight.yml", "deck-search.yml", "train.yml", "combos.yml", "bench.yml", "exam.yml"]

def cfg():
    try: return json.load(open("learning.json"))
    except Exception: return {}

def in_window(c=None, now=None):
    w = (c or cfg()).get("heavy_window") or {"weekday": 6, "start_utc": 7, "end_utc": 19}
    now = now or datetime.datetime.now(datetime.timezone.utc)
    return now.weekday() == int(w.get("weekday", 6)) and int(w.get("start_utc", 7)) <= now.hour < int(w.get("end_utc", 19))

def heavy_running():
    busy = []
    for wf in HEAVY:
        for status in ("queued", "in_progress", "waiting", "pending"):
            try: out = subprocess.run(["gh", "run", "list", "-w", wf, "-s", status, "-L", "3", "--json", "displayTitle"], capture_output=True, text=True, check=True).stdout
            except Exception: continue
            busy += [r["displayTitle"] for r in json.loads(out or "[]")]
    return busy

if __name__ == "__main__":
    what = sys.argv[1] if len(sys.argv) > 1 else "loop-may-run"
    if what == "in-window": sys.exit(0 if in_window() else 1)
    if in_window(): print("Weekly window for heavy work (learning.json heavy_window): the learning loop pauses."); sys.exit(1)
    busy = heavy_running()
    if busy: print("A heavy job goes first, the learning loop waits: " + "; ".join(busy[:4])); sys.exit(1)
    sys.exit(0)
