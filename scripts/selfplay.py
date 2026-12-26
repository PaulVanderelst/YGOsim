#!/usr/bin/env python3
"""One merge step of self-play learning: average the machines' networks, measure the result, update the state folder.

Usage: selfplay.py <state dir> <parts dir> [--games 24]
state/latest.bin     network every machine starts from
state/published.bin  best network so far (what players use)
state/pool/          earlier versions, as opponents (so the player doesn't forget how to beat them)
state/history.json   one entry per generation
state/publish.bin    written when the new network is better than the published one
state/belief.bin     guesser of the opponent's hidden cards (role "belief")
state/exploiter-K.bin  weakness hunters in progress (role "exploit"); one that clearly beats the best network joins the pool
state/rating.json    rating of the best network (each better network: + its measured edge, in Elo points)
"""
import glob, json, math, os, re, shutil, subprocess, sys, time
state, parts = sys.argv[1], sys.argv[2]
games = sys.argv[sys.argv.index("--games") + 1] if "--games" in sys.argv else "24"
P = lambda n: os.path.join(state, n)
os.makedirs(P("pool"), exist_ok=True)
files = sorted(glob.glob(parts + "/net-*.bin"))
if not files: sys.exit("no networks to merge")
def learn(*a): return subprocess.run(["./learn", *a], capture_output=True, text=True, check=True).stdout
print(learn("average", "--out", P("new.bin"), *files))
# the lessons of all thinking machines together (expert iteration's learner): the averaged network learns from all of them
# plus those of the last generations (folder "old", restored by the workflow): a replay buffer, as AlphaZero and KataGo keep,
# so that one generation's games don't pull the network away from what it learned just before
n_lessons = None
lessons = sorted(glob.glob(parts + "/lessons-*.les"))
older = sorted(glob.glob("old/*/lessons-*.les"))
if lessons or older:
    print("lessons: %d files of this generation, %d of the 3 before" % (len(lessons), len(older)))
    try:
        out = learn("fit", "--in", P("new.bin"), "--out", P("new.bin"), "--lessons", ",".join(lessons + older), "--epochs", "2"); print(out)
        m = re.search(r"learned from (\d+) lessons", out); n_lessons = int(m.group(1)) if m else None
    except Exception as e: print("lessons not used:", e)
hist = json.load(open(P("history.json"))) if os.path.exists(P("history.json")) else []
gen = len(hist) + 1
def measure(against, mirror="1"):
    learn("eval", "--in", P("new.bin"), "--against", against, "--games", games, "--mirror", mirror, "--seed", str(gen), "--json", "/tmp/e.json")
    j = json.load(open("/tmp/e.json"))
    return j["wins"], j["games"], {k: round(w / n, 3) for k, (w, n) in j["decks"].items() if n}
w, n, decks = measure("heuristic")
roles = {}     # which way of learning works better: networks of each role, averaged, against each other
for f in files:
    m = re.search(r"net-([a-z]+)-\d+\.bin$", f)
    roles.setdefault(m.group(1) if m else "league", []).append(f)
compare = None
if len(roles) >= 2 and "expert" in roles and "league" in roles:
    try:
        learn("average", "--out", "/tmp/expert.bin", *roles["expert"]); learn("average", "--out", "/tmp/league.bin", *roles["league"])
        learn("eval", "--in", "/tmp/expert.bin", "--against", "/tmp/league.bin", "--games", "40", "--seed", str(gen), "--json", "/tmp/s.json")
        j = json.load(open("/tmp/s.json")); compare = round(j["wins"] / j["games"], 4)
    except Exception as e: print("no comparison:", e)
entry = {"generation": gen, "time": time.strftime("%Y-%m-%d %H:%M"), "machines": len(files), "roles": {k: len(v) for k, v in roles.items()},
         "vs_rules": round(w / n, 4), "games": n, "expert_vs_league": compare, "decks": decks}
if n_lessons: entry["lessons"] = n_lessons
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
# rating (Elo): the best network's rating goes up by its measured edge each time a better one is published
rating = json.load(open(P("rating.json"))) if os.path.exists(P("rating.json")) else {"published": 1000.0}
def elo(p): p = min(0.99, max(0.01, p)); return 400 * math.log10(p / (1 - p))
if "vs_published" in entry:
    entry["rating"] = round(rating["published"] + elo(entry["vs_published"]), 1)
    if better: rating["published"] = entry["rating"]
json.dump(rating, open(P("rating.json"), "w"))
# guesser of hidden cards
if os.path.exists(os.path.join(parts, "belief.bin")):
    shutil.copy(os.path.join(parts, "belief.bin"), P("belief.bin"))
    try: entry["belief"] = json.load(open(os.path.join(parts, "belief.json")))
    except Exception: pass
# weakness hunters: one that clearly beats the best network joins the league (pool); the others go on hunting
ex_state = json.load(open(P("exploiters.json"))) if os.path.exists(P("exploiters.json")) else {}
entry["exploiters"] = {}
best = P("published.bin") if os.path.exists(P("published.bin")) else P("latest.bin")
for f in sorted(glob.glob(parts + "/exploit-*.bin")):
    k = re.search(r"exploit-(\d+)\.bin$", f).group(1)
    try:
        learn("eval", "--in", f, "--against", best, "--games", games, "--mirror", "0", "--seed", str(gen + 77), "--json", "/tmp/x.json")
        j = json.load(open("/tmp/x.json")); r = round(j["wins"] / j["games"], 4)
    except Exception as e: print("exploiter", k, "not measured:", e); continue
    entry["exploiters"][k] = r
    age = ex_state.get(k, 0) + 1
    if r > 0.55:
        shutil.copy(f, P("pool/x%04d-%s.bin" % (gen, k))); age = 0
        if os.path.exists(P("exploiter-%s.bin" % k)): os.remove(P("exploiter-%s.bin" % k))   # next hunt starts from the newest network
        print("\nWeakness hunter %s beats the best network (%.0f%%): it joins the league." % (k, 100 * r))
    elif age >= 8:
        age = 0
        if os.path.exists(P("exploiter-%s.bin" % k)): os.remove(P("exploiter-%s.bin" % k))   # found nothing for long: start over
    else: shutil.copy(f, P("exploiter-%s.bin" % k))
    ex_state[k] = age
json.dump(ex_state, open(P("exploiters.json"), "w"))
if not entry["discarded"] and (gen % 3 == 0 or gen == 1):
    shutil.copy(P("latest.bin"), P("pool/g%04d.bin" % gen))
    old = sorted(glob.glob(P("pool/g*.bin")))
    while len(old) > 8: os.remove(old.pop(1 + (gen // 3) % (len(old) - 2)))   # keep the first, the newest and a spread in between
xs = sorted(glob.glob(P("pool/x*.bin")))
while len(xs) > 4: os.remove(xs.pop(0))   # the 4 newest weakness hunters stay in the league
try:     # what the machines played, for the statistics page
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import played
    entry["played"] = played.of_parts(parts)
except Exception as e: print("played games not counted:", e)
hist.append(entry)
json.dump(hist, open(P("history.json"), "w"), indent=0)
print("## Generation %d\n\nAgainst the rule-based player (same deck, %d games): **%.1f%%**" % (gen, n, 100 * w / n))
if "vs_published" in entry: print("\nAgainst the best network so far: %.1f%%" % (100 * entry["vs_published"]))
if compare is not None: print("\nLearning from the thinking player against self-play (averaged networks of each role): %.1f%%" % (100 * compare))
if entry.get("rating"): print("\nRating: %.0f (best so far %.0f)" % (entry["rating"], rating["published"]))
if entry.get("belief"): b = entry["belief"]; print("\nHidden-card guesser: error %.3f, equal chances %.3f" % (b.get("guess_error", 0), b.get("equal_chances_error", 0)))
if entry["exploiters"]: print("\nWeakness hunters against the best network: " + ", ".join("%.0f%%" % (100 * v) for v in entry["exploiters"].values()))
print("\n" + ("Published: players use it now." if better else "Discarded: clearly worse than the best network. The next generation starts from the best one." if entry["discarded"] else "Not published (not clearly better), but learning goes on from here."))
print("\n| Deck | Win rate |\n|---|---|\n" + "\n".join("| %s | %.0f%% |" % (k, 100 * v) for k, v in sorted(decks.items(), key=lambda x: -x[1])))
