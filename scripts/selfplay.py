#!/usr/bin/env python3
"""One merge step of self-play learning: average the machines' networks, measure the result, update the state folder.

Usage: selfplay.py <state dir> <parts dir> [--games 24]
state/latest.bin     network every machine starts from
state/published.bin  best network so far (what players use)
state/pool/          earlier versions, as opponents (so the player doesn't forget how to beat them)
state/history.json   one entry per generation (state/now.json: the same without the bulky parts, for the site)
state/publish.bin    written when the new network is better than the published one
state/belief.bin     guesser of the opponent's hidden cards (role "belief")
state/exploiter-K.bin  weakness hunters in progress (role "exploit"); one that clearly beats the best network joins the pool
state/reader.bin     the card reader as the practice machines left it; it is put into every new network (state/reader-best.bin: its best score)
state/ways.json      the settings of the self-play machines that compete, with their results (scripts/ways.py)
state/unknown.json   unknown-cards score of the best network; state/fixed.bin: the network it is measured against (scripts/unknown.py)
state/seen-decks.json  decks that were in training before (a new one is tried once first)
state/yard.json, yard/  newer versions that joined the yardstick for the rating (scripts/yardstick.py)
"""
import glob, json, math, os, re, shutil, subprocess, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ways as W
import unknown as U
import yardstick as Y
state, parts = sys.argv[1], sys.argv[2]
games = sys.argv[sys.argv.index("--games") + 1] if "--games" in sys.argv else "24"
# Games per deck of the comparisons with the best network. A generation gains about one point at most, so short series picked by luck
# (until 27 Dec 2026: 336 games per candidate, +/- 5.5 points; the final 1,344 games, +/- 2.7).
short_games, final_games = (sys.argv[sys.argv.index("--compare") + 1].split(",") if "--compare" in sys.argv else ("24", "80"))
P = lambda n: os.path.join(state, n)
os.makedirs(P("pool"), exist_ok=True)
files = sorted(glob.glob(parts + "/net-*.bin"))
if not files: sys.exit("no networks to merge")
def learn(*a): return subprocess.run(["./learn", *a], capture_output=True, text=True, check=True).stdout
hist = json.load(open(P("history.json"))) if os.path.exists(P("history.json")) else []
gen = len(hist) + 1
def cards_of(f):   # the card numbers a network knows, in its order
    b = open(f, "rb").read(); n = int.from_bytes(b[8:12], "little"); return b[12:12 + 4 * n]
known = [cards_of(f) for f in files]; usual = max(set(known), key=known.count)
odd = [f for f, k in zip(files, known) if k != usual]     # a machine that went wrong must not stop the others
if odd: print("left out, not made from the same network:", ", ".join(map(os.path.basename, odd))); files = [f for f in files if f not in odd]
roles = {}     # networks of each role
for f in files:
    m = re.search(r"net-([a-z]+)-\d+\.bin$", f)
    roles.setdefault(m.group(1) if m else "league", []).append(f)
best_net = P("published.bin") if os.path.exists(P("published.bin")) else None

fresh_decks = U.new_decks(state) if best_net else []   # before anything of this generation is used: the best network has never seen these decks
for x in fresh_decks: print("new deck %s, never trained on: %.1f%% of %d games against the rule-based player" % (x["deck"], 100 * x["vs_rules"], x["games"]))

# The approaches compete: every generation builds one candidate per way of learning and keeps the strongest.
#   self-play : average of the machines that played against themselves and the league
#   way NAME  : only the self-play machines that learned with these settings (scripts/ways.py)
#   together  : average of every machine (self-play and lesson machines)
#   lines     : "self-play" (or "together"), then trained on the choices of whole turns that held up (role "lines", this generation and the 3 before)
#   surprises : the same with the lessons from bad surprises (role "surprises")
#   lessons   : "together", then trained on the lessons the thinking machines wrote (this generation and the 3 before)
# Each is tried against the best network; the winner is then measured properly on other games.
cands = {}
if roles.get("league"): learn("average", "--out", "/tmp/c-self-play.bin", *roles["league"]); cands["self-play"] = "/tmp/c-self-play.bin"
if len(roles) > 1 or not cands: learn("average", "--out", "/tmp/c-together.bin", *files); cands["together"] = "/tmp/c-together.bin"
n_lessons = None
lessons = sorted(glob.glob(parts + "/lessons-*.les")); older = sorted(glob.glob("old/*/lessons-*.les"))
if lessons:
    print("lessons: %d files of this generation, %d of the 3 before" % (len(lessons), len(older)))
    try:
        out = learn("fit", "--in", "/tmp/c-together.bin", "--out", "/tmp/c-lessons.bin", "--lessons", ",".join(lessons + older), "--epochs", "2"); print(out)
        m = re.search(r"learned from (\d+) lessons", out); n_lessons = int(m.group(1)) if m else None
        cands["lessons"] = "/tmp/c-lessons.bin"
    except Exception as e: print("lessons not used:", e)
lines = sorted(glob.glob(parts + "/lines-*.les")); older_lines = sorted(glob.glob("old/*/lines-*.les")); line_stats = None
if lines:
    base = cands.get("self-play") or cands["together"]
    try:
        t = {}
        for f in glob.glob(parts + "/lines-*.json"):
            for k, v in json.load(open(f)).items(): t[k] = t.get(k, 0) + v
        # policy only: the found win rates are too optimistic (they were chosen for being high), so the judgement of positions learns nothing here
        out = learn("fit", "--in", base, "--out", "/tmp/c-lines.bin", "--lessons", ",".join(older_lines + lines), "--epochs", "2", "--lr", "0.0001", "--value-weight", "0", "--seed", str(gen)); print(out)
        m = re.search(r"learned from (\d+) lessons", out)
        if m:
            learn("eval", "--in", "/tmp/c-lines.bin", "--against", base, "--games", "40", "--mirror", "1", "--seed", str(gen + 900), "--json", "/tmp/l.json"); j = json.load(open("/tmp/l.json"))
            line_stats = {"turns": t.get("turns", 0), "lines": t.get("lines", 0), "lessons": int(m.group(1)), "gain": round(t.get("gain", 0) / max(1, t.get("controlled", 0)), 4), "controlled": t.get("controlled", 0), "vs_base": round(j["wins"] / j["games"], 4), "vs_games": j["games"]}
            cands["lines"] = "/tmp/c-lines.bin"
            print("whole turns: %d good lines of %d turns; measured again %d of them: %+.1f points; the network after learning from them against the one before: %.1f%% of %d games" % (line_stats["lines"], line_stats["turns"], line_stats["controlled"], 100 * line_stats["gain"], 100 * line_stats["vs_base"], line_stats["vs_games"]))
    except Exception as e: print("lines not used:", e)
# the same for the lessons from bad surprises (role "surprises", runner/surprise.h)
surprises = sorted(glob.glob(parts + "/surprises-*.les")); older_s = sorted(glob.glob("old/*/surprises-*.les")); surprise_stats = None
if surprises:
    base = cands.get("self-play") or cands["together"]
    try:
        t = {}
        for f in glob.glob(parts + "/surprises-*.json"):
            for k, v in json.load(open(f)).items(): t[k] = t.get(k, 0) + v
        out = learn("fit", "--in", base, "--out", "/tmp/c-surprises.bin", "--lessons", ",".join(older_s + surprises), "--epochs", "2", "--lr", "0.0001", "--value-weight", "0", "--seed", str(gen)); print(out)
        m = re.search(r"learned from (\d+) lessons", out)
        if m:
            learn("eval", "--in", "/tmp/c-surprises.bin", "--against", base, "--games", "40", "--mirror", "1", "--seed", str(gen + 950), "--json", "/tmp/s.json"); j = json.load(open("/tmp/s.json"))
            surprise_stats = {"looked": t.get("looked", 0), "kept": t.get("kept", 0), "lessons": int(m.group(1)), "gain": round(t.get("gain", 0) / max(1, t.get("controlled", 0)), 4), "controlled": t.get("controlled", 0), "vs_base": round(j["wins"] / j["games"], 4), "vs_games": j["games"]}
            # the example Paul gave: White Oak brings two monsters when it is targeted. How often is it still targeted, with another monster to choose?
            for k, f in (("oak", "/tmp/c-surprises.bin"), ("oak_base", base)):
                learn("eval", "--in", best_net or base, "--against", f, "--only", "naturia,naturia-plants", "--mirror", "0", "--games", "1200", "--watch-target", "24644634", "--seed", str(gen + 960), "--json", "/tmp/s.json")
                q = json.load(open("/tmp/s.json"))["watched"]; surprise_stats[k] = [q["aimed"], q["of"]]
            cands["surprises"] = "/tmp/c-surprises.bin"
            print("surprises: %d corrections of %d decisions; measured again %d of them: %+.1f points; the network after learning from them against the one before: %.1f%% of %d games; White Oak targeted %s, before %s" % (surprise_stats["kept"], surprise_stats["looked"], surprise_stats["controlled"], 100 * surprise_stats["gain"], 100 * surprise_stats["vs_base"], surprise_stats["vs_games"], surprise_stats["oak"], surprise_stats["oak_base"]))
    except Exception as e: print("surprises not used:", e)
def against_best(f, n, seed):
    learn("eval", "--in", f, "--against", best_net, "--games", str(n), "--mirror", "1", "--seed", str(seed), "--json", "/tmp/c.json")
    j = json.load(open("/tmp/c.json")); return j["wins"] / j["games"], j["games"]

# The ways of learning, compared with the same number of machines each (an average of more machines is stronger by itself).
wstate = W.load(state); by_way = {}; way_scores = {}; way_note = None
for f in roles.get("league", []):
    t = os.path.join(parts, "way-%s.txt" % re.search(r"-(\d+)\.bin$", f).group(1))
    if os.path.exists(t): by_way.setdefault(open(t).read().strip(), []).append(f)
screen = {}
if best_net and len(by_way) > 1 and min(map(len, by_way.values())) >= 2:
    same = min(map(len, by_way.values())); played = 0
    for k, fs in by_way.items():
        out = "/tmp/w-%s.bin" % k; learn("average", "--out", out, *fs[:same])
        r, played = against_best(out, short_games, gen + 500)
        way_scores[k] = round(r, 4); print("way %-12s against the best network: %.1f%% of %d games (%d machines each)" % (k, 100 * r, played, same))
        if len(fs) == same: cands["way " + k], screen["way " + k] = out, round(r, 4)
        else: learn("average", "--out", "/tmp/c-%s.bin" % k, *fs); cands["way " + k] = "/tmp/c-%s.bin" % k
    way_note = W.record(wstate, {k.replace("-", " "): v for k, v in way_scores.items()}, played)
    if way_note: print(way_note)
W.save(state, wstate)
if best_net and len(cands) > 1:
    for k, f in cands.items():
        if k in screen: continue
        r, n = against_best(f, short_games, gen + 500); screen[k] = round(r, 4)
        print("candidate %-9s against the best network: %.1f%% of %d games" % (k, 100 * r, n))
chosen = max(screen, key=screen.get) if screen else next(iter(cands))
shutil.copy(cands[chosen], P("new.bin"))
print("chosen: %s" % chosen)

# The practice machines (role "practice") only train the card reader, the part of the network that plays cards it doesn't know. It has its own
# weights: put into the chosen network it changes nothing for known cards. If it got clearly worse, the best reader so far comes back.
practice = None; readers = sorted(glob.glob(parts + "/reader-*.bin")); rstate = json.load(open(P("reader.json"))) if os.path.exists(P("reader.json")) else {}
def graft(reader): learn("graft", "--in", P("new.bin"), "--reader", reader, "--out", "/tmp/grafted.bin"); shutil.copy("/tmp/grafted.bin", P("new.bin"))
if best_net and not os.path.exists(P("fixed.bin")): shutil.copy(best_net, P("fixed.bin"))
try:
    if readers:
        if "before" not in rstate: learn("graft", "--in", best_net, "--reader", P("fixed.bin"), "--out", "/tmp/unpractised.bin"); rstate["before"] = U.reserved("/tmp/unpractised.bin", state)[0]
        same_cards = [cards_of(f) for f in readers]; usual = max(set(same_cards), key=same_cards.count); readers = [f for f, k in zip(readers, same_cards) if k == usual]
        learn("average", "--out", P("reader.bin"), *readers); graft(P("reader.bin"))
        s, n = U.reserved(P("new.bin"), state); practice = {"machines": len(readers), "reserved": s, "games": n, "before": rstate["before"], "all_cards": True}   # all_cards: second trial (30 Dec), also the cards of the reserved decks
        print("practice: %.1f%% of %d games on the reserved decks (%.1f%% before the practice started)" % (100 * s, n, 100 * rstate["before"]))
        if s >= rstate.get("best", 0): rstate["best"] = s; shutil.copy(P("reader.bin"), P("reader-best.bin"))
        elif s < rstate["best"] - U.noise(n): practice["back"] = True; shutil.copy(P("reader-best.bin"), P("reader.bin")); graft(P("reader.bin")); print("clearly worse: back to the best card reader")
        json.dump(rstate, open(P("reader.json"), "w"))
    elif os.path.exists(P("reader.bin")) and "practice" in json.load(open("learning.json")).get("roles", ""): graft(P("reader.bin"))   # only this round had no practice machines (shared with a heavy job)
    elif best_net:   # no practice: the card reader stays as it was before (30 Dec: the practised one was no better on the reserved decks)
        graft(P("fixed.bin"))
        if os.path.exists(P("reader.bin")):   # first generation after the practice: the publishing rule compares with the best network with that same reader
            learn("graft", "--in", best_net, "--reader", P("fixed.bin"), "--out", "/tmp/best-old-reader.bin")
            d = U.load(state); d["best"] = U.measure("/tmp/best-old-reader.bin", state); d["top"] = d["best"]["fixed"]; d["best"].pop("decks"); U.save(state, d)
            for f in ("reader.bin", "reader-best.bin", "reader.json"):
                if os.path.exists(P(f)): os.remove(P(f))
            print("practice stopped: card reader back to the one before; unknown cards of the best network with it: %.1f%%" % (100 * d["top"]))
except Exception as e: print("card reader not updated:", e)

def measure(against, mirror="1"):
    learn("eval", "--in", P("new.bin"), "--against", against, "--games", games, "--mirror", mirror, "--seed", str(gen), "--json", "/tmp/e.json")
    j = json.load(open("/tmp/e.json"))
    return j["wins"], j["games"], {k: round(w / n, 3) for k, (w, n) in j["decks"].items() if n}
# How strong is it? Matches against a few fixed older versions (scripts/yardstick.py); only the very first generation is tried against the rules
Y.correct(hist); strength = None
if best_net:
    strength, decks = Y.measure(P("new.bin"), state, 24, gen + 3000); w, n = 0, strength["games"]
else: w, n, decks = measure("heuristic")
compare = None   # kept for the history: lesson machines against self-play machines (averaged networks of each role)
if "expert" in roles and "league" in roles:
    try:
        learn("average", "--out", "/tmp/expert.bin", *roles["expert"])
        learn("eval", "--in", "/tmp/expert.bin", "--against", "/tmp/c-self-play.bin", "--games", "40", "--seed", str(gen), "--json", "/tmp/s.json")
        j = json.load(open("/tmp/s.json")); compare = round(j["wins"] / j["games"], 4)
    except Exception as e: print("no comparison:", e)
entry = {"generation": gen, "time": time.strftime("%Y-%m-%d %H:%M"), "machines": len(files), "roles": {k: len(v) for k, v in roles.items()},
         **({"strength": strength, "rating": strength["rating"]} if strength else {"vs_rules": round(w / n, 4)}), "games": n, "expert_vs_league": compare, "decks": decks, "chosen": chosen}
if practice: entry["practice"] = practice
if line_stats: entry["lines"] = line_stats
if surprise_stats: entry["surprises"] = surprise_stats
if screen: entry["candidates"] = screen
if way_scores: entry["ways"] = way_scores
if way_note: entry["way_change"] = way_note
if n_lessons: entry["lessons"] = n_lessons
better = not best_net and w / n > 0.53
if best_net:
    r2, n2 = against_best(P("new.bin"), final_games, gen); w2 = r2 * n2
    entry["vs_published"] = round(w2 / n2, 4); entry["vs_published_games"] = n2
    better = w2 / n2 > 0.5 + 0.8 / n2 ** 0.5   # clearly more than half: only then does it replace the best
# The unknown-cards score may not drop by more than the noise, else the network is not published (it is still learned on)
unk = U.load(state)
if best_net:
    try:
        if "best" not in unk: unk["best"] = U.measure(best_net, state); unk["top"] = unk["best"]["fixed"]
        entry["unknown"] = U.measure(P("new.bin"), state)
        if better and not U.allowed(entry["unknown"], unk): better = False; entry["held_back"] = "unknown cards"
        if better: unk["best"] = {k: v for k, v in entry["unknown"].items() if k != "decks"}; unk["top"] = max(unk["top"], entry["unknown"]["fixed"])
        entry["unknown_best"] = {k: unk["best"][k] for k in ("self", "fixed")}
        U.save(state, unk)
    except Exception as e: print("unknown cards not measured:", e)
if fresh_decks: entry["new_decks"] = fresh_decks
# Only a network at least as good as the best one is learned on; otherwise the next generation starts again from the best,
# so that learning cannot drift downhill (generations 34-73 did: each started from a slightly worse one).
entry["discarded"] = "vs_published" in entry and entry["vs_published"] < 0.5
if entry["discarded"]: shutil.copy(best_net, P("latest.bin")); os.remove(P("new.bin"))
else: os.replace(P("new.bin"), P("latest.bin"))
if os.path.exists(P("publish.bin")): os.remove(P("publish.bin"))
if better:
    shutil.copy(P("latest.bin"), P("published.bin"))
    learn("average", "--half", "1", "--out", P("publish.bin"), P("latest.bin"))   # half precision: a small download
entry["published"] = better
if better and strength:   # a better version gets a longer measurement, on other games than the ones it was chosen on
    try:
        strength, decks = Y.measure(P("published.bin"), state, 80, gen + 7000); entry["strength"], entry["rating"], entry["decks"] = strength, strength["rating"], decks
        if Y.extend(P("published.bin"), gen, strength["rating"], state): print("the yardstick gets a newer version: generation %d (%.0f)" % (gen, strength["rating"]))
    except Exception as e: print("longer measurement failed:", e)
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
    import played
    entry["played"] = played.of_parts(parts)
except Exception as e: print("played games not counted:", e)
hist.append(entry)
json.dump(hist, open(P("history.json"), "w"), indent=0)
# the same without the bulky parts, for the site's Computer page (site/app.js, cpuNow): it must be there at once on a phone
slim = [{**{k: v for k, v in e.items() if k not in ("decks", "played", "ways", "unknown")}, **({"unknown": {k: e["unknown"].get(k) for k in ("self", "fixed", "reserved")}} if e.get("unknown") else {})} for e in hist]
json.dump({"games": sum(r.get("games", 0) for e in hist for r in (e.get("played") or {}).values()), "decks": hist[-1].get("decks", {}), "history": slim}, open(P("now.json"), "w"), separators=(",", ":"))
print("## Generation %d\n" % gen)
if not strength: print("Against the rule-based player (same deck, %d games): **%.1f%%**" % (n, 100 * w / n))
if "vs_published" in entry: print("\nAgainst the best network so far: %.1f%%" % (100 * entry["vs_published"]))
if strength: print("\nRating: %.0f +/- %.0f (%s)" % (strength["rating"], strength["pm"], ", ".join("%.1f%% against generation %s" % (100 * v, g) for g, v in strength["vs"].items())))
if entry.get("unknown"): u = entry["unknown"]; print("\nDecks with unknown cards: %.1f%% against itself with full knowledge (50%% = no loss), %.1f%% against the fixed network of 28 Dec (%d games each)%s" % (100 * u["self"], 100 * u["fixed"], u["games"], ". Not published: too low on unknown cards" if entry.get("held_back") else ""))
if practice: print("\nReserved decks (their cards are practised, their lists never): %.1f%% of %d games; %.1f%% before the practice" % (100 * practice["reserved"], practice["games"], 100 * practice["before"]))
if entry.get("belief"): b = entry["belief"]; print("\nHidden-card guesser: error %.3f, equal chances %.3f" % (b.get("guess_error", 0), b.get("equal_chances_error", 0)))
if entry["exploiters"]: print("\nWeakness hunters against the best network: " + ", ".join("%.0f%%" % (100 * v) for v in entry["exploiters"].values()))
if way_note: print("\nLearning settings: " + way_note)
if screen: print("\nCandidates against the best network (short series): " + ", ".join("%s %.0f%%" % (k, 100 * v) for k, v in screen.items()) + " · chosen: " + chosen)
print("\n" + ("Published: players use it now." if better else "Not kept: weaker than the best network. The next generation starts again from the best one." if entry["discarded"] else "Not published (not clearly better), but as good as the best: learning goes on from here."))
print("\n| Deck | Win rate |\n|---|---|\n" + "\n".join("| %s | %.0f%% |" % (k, 100 * v) for k, v in sorted(decks.items(), key=lambda x: -x[1])))
