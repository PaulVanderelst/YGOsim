#!/usr/bin/env python3
"""Strength exam of the learned player (workflow "Strength exam").
exam.py play PART PARTS [--games N] [--net FILE]   -> exam-PART.json      exam.py report DIR -> results/exam.json + a table"""
import glob, json, os, subprocess, sys, tempfile, time
def opt(n, d): return sys.argv[sys.argv.index(n) + 1] if n in sys.argv else d
if sys.argv[1] == "play":
    part, parts, games = int(sys.argv[2]), int(sys.argv[3]), int(opt("--games", "8"))
    net = opt("--net", "state/published.bin")
    if not os.path.exists(net): net = "site/engine/net.bin"
    decks = sorted(f[:-4] for f in os.listdir("decks") if f.endswith(".ydk"))[part::parts]
    end = time.time() + 80 * 60
    tests = {"net vs rules": ("net", "heuristic", 200, []), "ahead 1 vs net": ("search", "net", games, ["--search-horizon", "1"]),
             "ahead 2 vs net": ("search", "net", games, ["--search-horizon", "2"]), "ahead 2 vs rules": ("search", "heuristic", games, ["--search-horizon", "2"])}
    out = {}
    for name, (a, b, n, extra) in tests.items():
        for d in decks:
            if time.time() > end: break
            brain = "decks/%s.brain.json" % d
            with tempfile.TemporaryDirectory() as t:
                cmd = ["./run", "--cdb", "vendor/cdb", "--scripts", "vendor/scripts", "--deck-a", "decks/%s.ydk" % d, "--deck-b", "decks/%s.ydk" % d, "--agent-a", a,
                       "--agent-b", b, "--games", str(n), "--seed", "2026", "--rules", "mr3-draw", "--net", net, "--out", t] + extra
                if os.path.exists(brain): cmd += ["--brain-a", brain, "--brain-b", brain]
                try: subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1200)
                except Exception as e: print("skipped", name, d, type(e).__name__); continue
                s = json.load(open(t + "/summary.json"))
                out.setdefault(name, {})[d] = [s["wins_a"] + 0.5 * s["draws"], s["games_played"]]
                print(name, d, out[name][d], flush=True)
    json.dump(out, open("exam-%d.json" % part, "w"))
else:
    tot = {}
    for f in glob.glob(sys.argv[2] + "/*.json"):
        for name, ds in json.load(open(f)).items(): tot.setdefault(name, {}).update(ds)
    print("## Strength exam\n\nSame deck on both sides.\n\n| Test | Win rate | Games | +/- |\n|---|---|---|---|")
    res = {"time": time.strftime("%Y-%m-%d %H:%M"), "tests": {}}
    for name, ds in sorted(tot.items()):
        w, n = sum(x[0] for x in ds.values()), sum(x[1] for x in ds.values())
        if not n: continue
        res["tests"][name] = {"win_rate": round(w / n, 4), "games": n, "decks": {d: round(a / b, 3) for d, (a, b) in ds.items() if b}}
        print("| %s | **%.1f%%** | %d | %.1f |" % (name, 100 * w / n, n, 98 / n ** 0.5))
    weak = sorted((v, k) for k, v in res["tests"].get("net vs rules", {}).get("decks", {}).items())
    if weak: print("\nLearned least so far: " + ", ".join("%s %.0f%%" % (k, 100 * v) for v, k in weak[:6]))
    os.makedirs("results", exist_ok=True); json.dump(res, open("results/exam.json", "w"), indent=1)
