#!/usr/bin/env python3
"""Keeps the learning loop going by itself (GitHub's timer is unreliable: it may skip scheduled runs for hours).

loop_next.py next N   called after a generation: start the next one (N generations left), or a new run when N <= 1 and learning.json
                      says "always"; when the loop must wait (heavy job started by hand, weekly window), start the waiting job instead.
loop_next.py wait     the waiting job (workflow loop-wait.yml): checks every 5 minutes; as soon as the loop may run it starts it. Before its time limit it hands over to a new waiting job.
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
def start_loop(n, shared=0):
    c = cfg()
    workers, roles = (shared, "league:%d" % shared) if shared else (int(c.get("workers", 12)), c.get("roles", ""))
    gh("workflow", "run", "self-play.yml", "--ref", "main", "-f", "generations=%d" % n, "-f", "minutes=%d" % int(c.get("minutes", 30)),
       "-f", "workers=%d" % workers, "-f", "roles=" + roles)
    print("Learning loop: started %d generation(s)%s." % (n, " on %d machines next to a heavy job (shared mode)" % shared if shared else ""))
def start_wait():
    if busy("loop-wait.yml"): print("A waiting job is already there."); return
    gh("workflow", "run", "loop-wait.yml", "--ref", "main"); print("The loop waits (waiting job started).")
def may_run():
    """0: wait; -1: all machines; N > 0: shared mode with N machines next to a heavy job (scripts/window.py)."""
    r = subprocess.run([sys.executable, "scripts/window.py", "loop-workers"], capture_output=True, text=True)
    out = (r.stdout or "").strip()
    if out == "full": return -1
    if out.startswith("shared"): print("A heavy job runs; the loop goes on beside it."); return int(out.split()[1])
    print("A heavy job needs every machine: the loop waits."); return 0
def go(n):
    """Start the loop if it may run: n generations with all machines, or one shared generation (so that it is back to full
    strength as soon as the heavy job ends). True if started."""
    if window.in_window(cfg()) and not window.heavy_running():   # weekly window: start the meta update if one is due, then go on beside it
        subprocess.run([sys.executable, "scripts/night_meta.py"]); time.sleep(20)
    m = may_run()
    if m < 0: start_loop(n)
    elif m > 0: start_loop(1, m)
    return m != 0

def newest():
    """learning.json as it is on main now: the job runs on the files from when it started."""
    try:
        text = gh("api", "repos/{owner}/{repo}/contents/learning.json?ref=main", "-H", "Accept: application/vnd.github.raw+json")
        json.loads(text); open("learning.json", "w").write(text)
    except Exception as e: print("learning.json not refreshed:", e)

def nightly_tiers():
    """Once a night (0:00-5:00 UTC) the light tier list, when the network or a deck changed: GitHub skipped its own timer on the first night (31 Dec 2026)."""
    if time.gmtime().tm_hour >= 5: return
    try:
        day = time.strftime("%Y-%m-%dT00:00:00Z", time.gmtime())
        if any(r["createdAt"] >= day for r in json.loads(gh("run", "list", "-w", "tiers.yml", "-L", "5", "--json", "createdAt") or "[]")): return
        if not subprocess.run([sys.executable, "scripts/tiers.py", "plan"], capture_output=True, text=True, check=True).stdout.strip(): return
        gh("workflow", "run", "tiers.yml", "--ref", "main"); print("Tier list started, beside the learning.")
    except Exception as e: print("tier list not started:", e)   # never in the way of the learning

what = sys.argv[1] if len(sys.argv) > 1 else "start"
newest()
c = cfg(); per_run = int(c.get("generations_per_run", 12))
if what == "next":
    nightly_tiers()
    left = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 1
    n = left - 1 if left > 1 else (per_run if c.get("always") else 0)
    if n <= 0: print("End of this run (learning.json: not always)."); sys.exit()
    if not go(n): start_wait()
elif what == "start":
    if busy("self-play.yml") or busy("loop-wait.yml"): print("The loop is running or waiting."); sys.exit()
    if not c.get("always"): sys.exit(1)   # night mode: night.py decides
    if not go(per_run): start_wait()
elif what == "wait":
    t0 = time.time()
    while time.time() - t0 < 330 * 60:
        if busy("self-play.yml"): print("The loop runs again."); sys.exit()
        if go(per_run): sys.exit()
        time.sleep(300); newest()
    gh("workflow", "run", "loop-wait.yml", "--ref", "main"); print("Still waiting: handed over to a new waiting job.")
