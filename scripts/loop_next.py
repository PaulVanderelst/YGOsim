#!/usr/bin/env python3
"""Keeps the learning loop going by itself (GitHub's timer is unreliable: it may skip scheduled runs for hours).

loop_next.py next N   called after a generation: start the next one (N generations left), or a new run when N <= 1 and learning.json
                      says "always"; when the loop must wait (heavy job started by hand, weekly window), start the waiting job instead.
loop_next.py wait     the waiting job (workflow loop-wait.yml): checks every 5 minutes; in the weekly window it starts the meta update
                      once; as soon as the loop may run it starts it. Before its time limit it hands over to a new waiting job.
loop_next.py start    start the loop now if allowed (backup, called by Night training every half hour)
"""
import json, subprocess, sys, time
sys.path.insert(0, "scripts")
import window

def gh(*a): return subprocess.run(["gh", *a], capture_output=True, text=True, check=True).stdout
def cfg():
    try: return json.load(open("learning.json"))
    except Exception: return {}
def busy(wf):
    for st in ("queued", "in_progress", "waiting", "pending"):
        if json.loads(gh("run", "list", "-w", wf, "-s", st, "-L", "5", "--json", "databaseId") or "[]"): return True
    return False
def start_loop(n):
    c = cfg()
    gh("workflow", "run", "self-play.yml", "--ref", "main", "-f", "generations=%d" % n, "-f", "minutes=%d" % int(c.get("minutes", 30)),
       "-f", "workers=%d" % int(c.get("workers", 12)), "-f", "roles=" + c.get("roles", ""))
    print("Learning loop: started %d generation(s)." % n)
def start_wait():
    if busy("loop-wait.yml"): print("A waiting job is already there."); return
    gh("workflow", "run", "loop-wait.yml", "--ref", "main"); print("The loop waits (waiting job started).")
def may_run():
    r = subprocess.run([sys.executable, "scripts/window.py", "loop-may-run"], capture_output=True, text=True)
    if r.stdout.strip(): print(r.stdout.strip())
    return r.returncode == 0

what = sys.argv[1] if len(sys.argv) > 1 else "start"
c = cfg(); per_run = int(c.get("generations_per_run", 12))
if what == "next":
    left = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 1
    n = left - 1 if left > 1 else (per_run if c.get("always") else 0)
    if n <= 0: print("End of this run (learning.json: not always)."); sys.exit()
    if may_run(): start_loop(n)
    else: start_wait()
elif what == "start":
    if busy("self-play.yml") or busy("loop-wait.yml"): print("The loop is running or waiting."); sys.exit()
    if not c.get("always"): sys.exit(1)   # night mode: night.py decides
    if may_run(): start_loop(per_run)
    else: start_wait()
elif what == "wait":
    t0, meta_done = time.time(), False
    while time.time() - t0 < 330 * 60:
        if busy("self-play.yml"): print("The loop runs again."); sys.exit()
        if window.in_window(cfg()) and not meta_done:
            if not window.heavy_running():
                print("Weekly window: bringing the meta up to date."); subprocess.run([sys.executable, "scripts/night_meta.py"])
            meta_done = True
        if may_run(): start_loop(per_run); sys.exit()
        time.sleep(300)
    gh("workflow", "run", "loop-wait.yml", "--ref", "main"); print("Still waiting: handed over to a new waiting job.")
