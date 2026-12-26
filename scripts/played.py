#!/usr/bin/env python3
"""How much the machines of a generation played, read from what runner/learn.cpp prints (site: Computer > Training statistics).

tally(text) -> {"games", "decisions", "lessons", "playouts", "minutes"} of one machine; it may have started the learner more than once.
of_parts(folder) -> {role: totals + "machines"} from the files log-<role>-<number>.txt
"""
import glob, os, re
KEYS = ("games", "decisions", "lessons", "playouts", "minutes")

def tally(text):
    total, cur = dict.fromkeys(KEYS, 0), None
    def close():
        for k in KEYS: total[k] += (cur or {}).get(k, 0)
    for l in text.split("\n"):
        m = re.match(r"\s*([\d.]+) min\s+(?:round \d+\s+)?games (\d+)", l)
        if m:
            g = int(m[2])
            if cur and g < cur["games"]: close(); cur = None      # the learner was started again
            cur = {**(cur or {}), "games": g, "minutes": float(m[1])}
            for k, rx in (("lessons", r"lessons (\d+)"), ("playouts", r"play-outs (\d+)"), ("decisions", r"decisions (\d+)"), ("decisions", r"of (\d+) decisions")):
                q = re.search(rx, l)
                if q: cur[k] = int(q[1])
        m = re.match(r"done: (\d+) games(?:, (\d+) (decisions|lessons))?", l)
        if m:
            cur = {**(cur or {}), "games": int(m[1])}
            if m[2]: cur[m[3]] = int(m[2])
            close(); cur = None
    if cur: close()
    total["minutes"] = round(total["minutes"])
    return total

def of_parts(folder):
    out = {}
    for f in sorted(glob.glob(os.path.join(folder, "log-*.txt"))):
        role = os.path.basename(f).split("-")[1]
        d = out.setdefault(role, {**dict.fromkeys(KEYS, 0), "machines": 0})
        for k, v in tally(open(f, errors="replace").read()).items(): d[k] += v
        d["machines"] += 1
    return out
