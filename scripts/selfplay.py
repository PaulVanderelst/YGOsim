#!/usr/bin/env python3
"""One merge step of self-play learning: average the machines' networks, measure the result, update the state folder.

Usage: selfplay.py <state dir> <parts dir> [--games 24]
state/latest.bin     network every machine starts from
state/published.bin  best network so far (what players use)
state/pool/          earlier versions, as opponents (so the player doesn't forget how to beat them)
state/history.json   one entry per generation
state/publish.bin    written when the new network is better than the published one
"""
import glob, json, os, re, shutil, subprocess, sys, time
state, parts = sys.argv[1], sys.argv[2]
games = sys.argv[sys.argv.index("--games") + 1] if "--games" in sys.argv else "24"
P = lambda n: os.path.join(state, n)
os.makedirs(P("pool"), exist_ok=True)
files = sorted(glob.glob(parts + "/*.bin"))
if not files: sys.exit("no networks to merge")
def learn(*a): return subprocess.run(["./learn", *a], capture_output=True, text=True, check=True).stdout
print(learn("average", "--out", P("new.bin"), *files))
hist = json.load(open(P("history.json"))) if os.path.exists(P("history.json")) else []
gen = len(hist) + 1
def measure(against, mirror="1"):
    learn("eval", "--in", P("new.bin"), "--against", against, "--games", games, "--mirror", mirror, "--seed", str(gen), "--json", "/tmp/e.json")
    j = json.load(open("/tmp/e.json"))
    return j["wins"], j["games"], {k: round(w / n, 3) for k, (w, n) in j["decks"].items() if n}
w, n, decks = measure("heuristic")
steps = None   # do small learning steps (even machines) work better than big ones (odd machines)?
try:
    num = lambda f: int(re.search(r"net-(\d+)\.bin$", f).group(1))
    small, big = [f for f in files if num(f) % 2 == 0], [f for f in files if num(f) % 2]
    learn("average", "--out", "/tmp/small.bin", *small); learn("average", "--out", "/tmp/big.bin", *big)
    learn("eval", "--in", "/tmp/small.bin", "--against", "/tmp/big.bin", "--games", "40", "--seed", str(gen), "--json", "/tmp/s.json")
    j = json.load(open("/tmp/s.json")); steps = round(j["wins"] / j["games"], 4)
except Exception as e: print("no step comparison:", e)
entry = {"generation": gen, "time": time.strftime("%Y-%m-%d %H:%M"), "machines": len(files), "vs_rules": round(w / n, 4), "games": n, "small_vs_big_steps": steps, "decks": decks}
better = not os.path.exists(P("published.bin")) and w / n > 0.53
if os.path.exists(P("published.bin")):
    w2, n2, _ = measure(P("published.bin"))
    entry["vs_published"] = round(w2 / n2, 4)
    better = w2 / n2 > 0.5 + 0.8 / n2 ** 0.5   # clearly more than half
# A generation that is clearly worse than the best network is thrown away: the next one starts again from the best.
entry["discarded"] = "vs_published" in entry and entry["vs_published"] < 0.45
if entry["discarded"]: shutil.copy(P("published.bin"), P("latest.bin")); os.remove(P("new.bin"))
else: os.replace(P("new.bin"), P("latest.bin"))
if os.path.exists(P("publish.bin")): os.remove(P("publish.bin"))
if better:
    shutil.copy(P("latest.bin"), P("published.bin"))
    learn("average", "--half", "1", "--out", P("publish.bin"), P("latest.bin"))   # half precision: a small download
entry["published"] = better
if not entry["discarded"] and (gen % 3 == 0 or gen == 1):
    shutil.copy(P("latest.bin"), P("pool/g%04d.bin" % gen))
    old = sorted(glob.glob(P("pool/*.bin")))
    while len(old) > 8: os.remove(old.pop(1 + (gen // 3) % (len(old) - 2)))   # keep the first, the newest and a spread in between
hist.append(entry)
json.dump(hist, open(P("history.json"), "w"), indent=0)
print("## Generation %d\n\nAgainst the rule-based player (same deck, %d games): **%.1f%%**" % (gen, n, 100 * w / n))
if "vs_published" in entry: print("\nAgainst the best network so far: %.1f%%" % (100 * entry["vs_published"]))
print("\n" + ("Published: players use it now." if better else "Discarded: clearly worse than the best network. The next generation starts from the best one." if entry["discarded"] else "Not published (not clearly better), but learning goes on from here."))
print("\n| Deck | Win rate |\n|---|---|\n" + "\n".join("| %s | %.0f%% |" % (k, 100 * v) for k, v in sorted(decks.items(), key=lambda x: -x[1])))
