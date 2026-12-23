#!/usr/bin/env python3
"""Night plan of the learned player (workflow "Night training"): start self-play if it isn't running, or the morning exam."""
import datetime, json, subprocess, sys
MINUTES, WORKERS, OVERHEAD, END_HOUR = 20, 16, 8, 5     # END_HOUR: UTC, last generation should be over by then
def gh(*a): return subprocess.run(["gh", *a], capture_output=True, text=True, check=True).stdout
if len(sys.argv) > 1 and sys.argv[1].startswith("13 5"):
    gh("workflow", "run", "exam.yml", "--ref", "main"); print("Morning exam started."); sys.exit()
for status in ("queued", "in_progress", "waiting", "pending"):
    if json.loads(gh("run", "list", "-w", "self-play.yml", "-s", status, "-L", "5", "--json", "databaseId")):
        print("Self-play is already running."); sys.exit()
now = datetime.datetime.now(datetime.timezone.utc)
end = now.replace(hour=END_HOUR, minute=0, second=0)
if end <= now: end += datetime.timedelta(days=1)
n = int((end - now).total_seconds() / 60 // (MINUTES + OVERHEAD))
if n < 1: print("Too late for another generation."); sys.exit()
gh("workflow", "run", "self-play.yml", "--ref", "main", "-f", "generations=%d" % min(n, 24), "-f", "minutes=%d" % MINUTES, "-f", "workers=%d" % WORKERS)
print("Started %d generations of %d minutes on %d machines." % (min(n, 24), MINUTES, WORKERS))
