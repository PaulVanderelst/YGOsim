#!/usr/bin/env python3
"""Night plan of the learned player (workflow "Night training"): start self-play in the evening if it isn't running."""
import datetime, json, subprocess, sys
MINUTES, WORKERS, OVERHEAD = 20, 16, 8
START_HOUR, END_HOUR = 18, 5     # UTC. GitHub's timer can be many hours late: outside this window nothing is started
ROLES = ""
def gh(*a): return subprocess.run(["gh", *a], capture_output=True, text=True, check=True).stdout
# learning.json: run all day ("always") or only at night, and with which machines
try: cfg = json.load(open("learning.json"))
except Exception: cfg = {}
MINUTES, WORKERS, ROLES = int(cfg.get("minutes", MINUTES)), int(cfg.get("workers", WORKERS)), cfg.get("roles", ROLES)
for status in ("queued", "in_progress", "waiting", "pending"):
    for wf in ("self-play.yml", "loop-wait.yml"):
        if json.loads(gh("run", "list", "-w", wf, "-s", status, "-L", "5", "--json", "databaseId")):
            print("The learning loop is running or waiting."); sys.exit()
now = datetime.datetime.now(datetime.timezone.utc)
# machines: heavy jobs started by hand go first; in the weekly window the meta is brought up to date instead (scripts/window.py)
import window
if window.in_window(cfg, now):
    if window.heavy_running(): print("Weekly window: heavy work is running."); sys.exit()
    print("Weekly window: the learning loop pauses; the meta is brought up to date with the best network.")
    subprocess.run([sys.executable, "scripts/night_meta.py"]); sys.exit()
if cfg.get("always"):   # backup only: the loop keeps itself going (scripts/loop_next.py)
    subprocess.run([sys.executable, "scripts/loop_next.py", "start"]); sys.exit()
busy = window.heavy_running()
if busy: print("A heavy job goes first, the learning loop waits: " + "; ".join(busy[:4])); sys.exit()
if cfg.get("always"):   # the loop runs day and night, chaining runs of a few generations
    n = int(cfg.get("generations_per_run", 12))
    gh("workflow", "run", "self-play.yml", "--ref", "main", "-f", "generations=%d" % n, "-f", "minutes=%d" % MINUTES, "-f", "workers=%d" % WORKERS, "-f", "roles=" + ROLES)
    print("Learning runs all day (learning.json): started %d generations of %d minutes (%s)." % (n, MINUTES, ROLES or "%d machines" % WORKERS)); sys.exit()
if END_HOUR <= now.hour < START_HOUR: print("Not in the night (%02d:%02d UTC): nothing started." % (now.hour, now.minute)); sys.exit()
end = now.replace(hour=END_HOUR, minute=0, second=0)
if end <= now: end += datetime.timedelta(days=1)
n = int((end - now).total_seconds() / 60 // (MINUTES + OVERHEAD))
if n < 1: print("Too late for another generation."); sys.exit()
gh("workflow", "run", "self-play.yml", "--ref", "main", "-f", "generations=%d" % min(n, 24), "-f", "minutes=%d" % MINUTES, "-f", "workers=%d" % WORKERS, "-f", "roles=" + ROLES)
print("Started %d generations of %d minutes on %d machines." % (min(n, 24), MINUTES, WORKERS))
