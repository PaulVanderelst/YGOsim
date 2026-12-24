#!/usr/bin/env python3
"""Night plan of the learned player (workflow "Night training"): start self-play in the evening if it isn't running."""
import datetime, json, subprocess, sys
MINUTES, WORKERS, OVERHEAD = 20, 16, 8
START_HOUR, END_HOUR = 18, 5     # UTC. GitHub's timer can be many hours late: outside this window nothing is started
def gh(*a): return subprocess.run(["gh", *a], capture_output=True, text=True, check=True).stdout
for status in ("queued", "in_progress", "waiting", "pending"):
    if json.loads(gh("run", "list", "-w", "self-play.yml", "-s", status, "-L", "5", "--json", "databaseId")):
        print("Self-play is already running."); sys.exit()
now = datetime.datetime.now(datetime.timezone.utc)
if END_HOUR <= now.hour < START_HOUR: print("Not in the night (%02d:%02d UTC): nothing started." % (now.hour, now.minute)); sys.exit()
end = now.replace(hour=END_HOUR, minute=0, second=0)
if end <= now: end += datetime.timedelta(days=1)
n = int((end - now).total_seconds() / 60 // (MINUTES + OVERHEAD))
if n < 1: print("Too late for another generation."); sys.exit()
gh("workflow", "run", "self-play.yml", "--ref", "main", "-f", "generations=%d" % min(n, 24), "-f", "minutes=%d" % MINUTES, "-f", "workers=%d" % WORKERS)
print("Started %d generations of %d minutes on %d machines." % (min(n, 24), MINUTES, WORKERS))
