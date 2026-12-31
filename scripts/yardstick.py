#!/usr/bin/env python3
"""How strong is a network? Matches against a few fixed older versions, never against itself or the old rule-based player.

Why (31 Dec 2026, Paul): the rating used to add up the gain of every better version over the one before. Those were chosen for looking good, so luck
added up too: +297 points since generation 33, where direct matches gave +165. And against the rule-based player it wins 90%: there one percent is
worth 19 rating points and luck weighs heavily. Opponents it beats 50-75% of the time measure best.

The yardstick: tests/yardstick/gNNNN.bin with their ratings in ratings.json ("anchors"), plus versions added later (state/yard/, state/yard.json): when the
best network is 60 points above the newest one, it becomes the next. The three newest are played. The rating is the one that fits all results
together (Elo: 100 points = 64%). ratings.json also holds the corrected ratings of the versions from before ("published").
"""
import json, math, os, shutil, subprocess
HERE = "tests/yardstick"; USE, STEP = 3, 60
elo = lambda p: 400 * math.log10(min(0.999, max(0.001, p)) / (1 - min(0.999, max(0.001, p))))
expect = lambda d: 1 / (1 + 10 ** (-d / 400))
def table(): return json.load(open(HERE + "/ratings.json"))
def anchors(state):
    a = [(int(g), r, "%s/g%04d.bin" % (HERE, int(g))) for g, r in table()["anchors"].items()]
    path = os.path.join(state, "yard.json")
    if os.path.exists(path): a += [(int(g), r, os.path.join(state, "yard/g%04d.bin" % int(g))) for g, r in json.load(open(path)).items()]
    return sorted((x for x in a if os.path.exists(x[2])), key=lambda x: x[0])[-USE:]
def fit(results):   # [(rating of the opponent, wins, games)] -> the rating for which the expected wins are the real ones
    lo, hi = 0, 5000
    for _ in range(60):
        m = (lo + hi) / 2
        if sum(w - n * expect(m - r) for r, w, n in results) > 0: lo = m
        else: hi = m
    info = sum(n * expect(lo - r) * (1 - expect(lo - r)) for r, w, n in results)
    return lo, 1.96 * 400 / math.log(10) / math.sqrt(max(1, info))
def measure(net, state, games, seed):
    """({"rating", "pm": 95% margin, "games", "vs": {generation: share won}}, {deck: share won}); games per deck and opponent"""
    res, vs, decks = [], {}, {}
    for g, r, f in anchors(state):
        subprocess.run(["./learn", "eval", "--in", net, "--against", f, "--games", str(games), "--mirror", "1", "--seed", str(seed), "--json", "/tmp/yard.json"], capture_output=True, text=True, check=True)
        j = json.load(open("/tmp/yard.json")); res.append((r, j["wins"], j["games"])); vs[str(g)] = round(j["wins"] / j["games"], 4)
        for k, (w, n) in j["decks"].items(): d = decks.setdefault(k, [0, 0]); d[0] += w; d[1] += n
    r, pm = fit(res)
    return {"rating": round(r, 1), "pm": round(pm, 1), "games": sum(n for _, _, n in res), "vs": vs}, {k: round(w / n, 3) for k, (w, n) in decks.items() if n}
def extend(net, gen, rating, state):
    """The best network joins the yardstick when it is clearly above the newest one in it."""
    if rating < max(r for _, r, _ in anchors(state)) + STEP: return False
    path = os.path.join(state, "yard.json"); d = json.load(open(path)) if os.path.exists(path) else {}
    os.makedirs(os.path.join(state, "yard"), exist_ok=True); shutil.copy(net, os.path.join(state, "yard/g%04d.bin" % gen)); d[str(gen)] = rating
    json.dump(d, open(path, "w")); return True
def correct(hist):
    """Replaces the added-up ratings of the generations from before the yardstick (safe to repeat)."""
    known, best = table()["published"], None
    for e in hist:
        if e.get("strength"): best = e["rating"] if e.get("published") else best; continue
        if not e.get("published"): e.pop("rating", None); continue
        # published but never measured: of the added-up gains about 60% was real
        best = known.get(str(e["generation"])) or round((best or 914) + 0.6 * elo(e.get("vs_published") or 0.5), 1); e["rating"] = best
    return best
