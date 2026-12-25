#!/usr/bin/env python3
"""Deck search: find the strongest list around an archetype by playing games.

Starts from a starting list (seed), then repeatedly changes a few cards (main or Extra Deck) and keeps the
change when the new list wins more often against the opponents, on the same games (same seeds) as the
current list. Every card tried is legal in the format: TCG release before the format's cut-off date
(formats/card-dates.json; a few cards can be allowed by name) and within the banlist limits.

Card pool: every card whose name holds the archetype, every card already used in a deck of the repo,
and the cards listed in --pool. Mixing with other archetypes is allowed; --min-arch keeps the archetype
the heart of the deck.

Usage: deckopt.py --seed-deck search/naturia/seed-plants.txt --archetype Naturia --minutes 180 --out out/
Writes out/best.ydk, out/best.txt and out/search.json (history and the best lists with their scores).
"""
import argparse, json, math, os, random, re, sqlite3, subprocess, sys, tempfile, time
from collections import Counter
from decksig import deck_names

ap = argparse.ArgumentParser()
ap.add_argument("--run", default="./run"); ap.add_argument("--cdb", default="vendor/cdb"); ap.add_argument("--scripts", default="vendor/scripts")
ap.add_argument("--decks-dir", default="decks")
ap.add_argument("--seed-deck", help="starting list (.txt: '3 Card Name' lines, '# main' / '# extra')")
ap.add_argument("--final", help="folder holding several searches' search.json: play their best lists longer, keep the winner")
ap.add_argument("--archetype", required=True, help="word in the card names of the archetype, e.g. Naturia")
ap.add_argument("--min-arch", type=int, default=12, help="least archetype cards in the main deck")
ap.add_argument("--pool", default="", help="file with more card names the search may try")
ap.add_argument("--format", default="personal")
ap.add_argument("--cutoff", default="2016-01-01", help="cards first released in the TCG on or after this date are not legal")
ap.add_argument("--allow", default="", help="newer cards allowed anyway (default: the format's specially allowed cards in formats/formats.json)")
ap.add_argument("--opponents", default="top12", help="comma separated deck names, 'all', or topN (best N of the last all-decks round robin)")
ap.add_argument("--games", type=int, default=24, help="games per opponent per evaluation")
ap.add_argument("--rules", default="mr3-draw")
ap.add_argument("--threads", type=int, default=os.cpu_count() or 2)
ap.add_argument("--minutes", type=float, default=60)
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--start-shake", type=int, default=0, help="random changes made to the starting list first (diversity between parallel searches)")
ap.add_argument("--out", required=True)
a = ap.parse_args()
os.makedirs(a.out, exist_ok=True)
rnd = random.Random(a.seed)
tmp = tempfile.mkdtemp()

# ---------- cards ----------
con = sqlite3.connect(os.path.join(a.cdb, "cards.cdb"))
INFO, BYNAME = {}, {}
def norm(s): return re.sub(r"\s+", " ", s.replace("\u2019", "'").replace("\u201c", '"').replace("\u201d", '"')).strip().lower()
for cid, name, alias, typ, level, attr, race in con.execute(
        "select d.id, t.name, d.alias, d.type, d.level, d.attribute, d.race from datas d join texts t on t.id = d.id"):
    if alias or typ & 0x4000:  # alternate artworks, tokens
        continue
    INFO[cid] = dict(name=name, type=typ, level=level & 0xff, attr=attr, race=race,
                     extra=bool(typ & (0x40 | 0x2000 | 0x800000 | 0x4000000)))
    BYNAME.setdefault(norm(name), cid)
dates = json.load(open("formats/card-dates.json"))["tcg"]
if not a.allow:  # the format's own list (Settings > Formats > Specially allowed)
    a.allow = ",".join(next((f.get("allow", []) for f in json.load(open("formats/formats.json"))["formats"] if f["id"] == a.format), []))
allow = {BYNAME.get(norm(n)) for n in a.allow.split(",") if n.strip()}
limits = {}
for fmt in json.load(open("formats/formats.json"))["formats"]:
    if fmt["id"] == a.format:
        for line in open(fmt["banlist"]):
            line = line.split("--")[0].strip()
            if line and line[0].isdigit():
                k, v = line.split()[:2]; limits[int(k)] = int(v)

def limit(c): return limits.get(c, 3)
def legal(c):
    return c in INFO and limit(c) > 0 and (c in allow or (dates.get(str(c)) or "9999") < a.cutoff)
def is_arch(c): return a.archetype.lower() in INFO[c]["name"].lower()
def nm(c): return INFO[c]["name"]

def read_txt(path):
    main, extra, part = Counter(), Counter(), "main"
    for line in open(path):
        s = line.strip()
        if s.startswith("#"):
            w = s.lstrip("#").strip().lower()
            if w in ("main", "extra", "side"): part = w
            continue
        m = re.match(r"(\d+)\s*x?\s+(.+)", s)
        if not m or part == "side": continue
        c = BYNAME.get(norm(m.group(2)))
        if not c: sys.exit("unknown card: " + m.group(2))
        (extra if part == "extra" else main)[c] += int(m.group(1))
    return main, extra

def read_ydk(path):
    main, extra, part = Counter(), Counter(), "main"
    for line in open(path):
        s = line.strip()
        if s in ("#main", "#extra", "!side"): part = s.strip("#!")
        elif s.isdigit() and part != "side":
            c = int(s)
            if c in INFO: (extra if part == "extra" else main)[c] += 1
    return main, extra

# pool: archetype + every card of the repo's decks + the extra list
pool_main, pool_extra, weight = set(), set(), {}
for c in INFO:
    if is_arch(c): weight[c] = 3.0
used_in = Counter()
for f in os.listdir(a.decks_dir):
    if f.endswith(".ydk"):
        m, e = read_ydk(os.path.join(a.decks_dir, f))
        for c in set(m) | set(e): used_in[c] += 1
for c, k in used_in.items():
    weight.setdefault(c, 1.0 if k >= 3 else 0.4)  # staples (in 3+ decks) are tried more than other archetypes' cards
if a.pool:
    for line in open(a.pool):
        s = line.strip()
        if s and not s.startswith("#"):
            c = BYNAME.get(norm(s))
            if c: weight[c] = max(weight.get(c, 0), 2.0)
            else: print("pool: unknown card", s)
for c in list(weight):
    if not legal(c): weight.pop(c); continue
    (pool_extra if INFO[c]["extra"] else pool_main).add(c)
# every legal EARTH Synchro can be tried in the Extra Deck (archetype Synchros need EARTH material)
for c, i in INFO.items():
    if i["type"] & 0x2000 and i["attr"] == 1 and legal(c) and c not in weight:
        weight[c] = 0.5; pool_extra.add(c)
pool_main, pool_extra = sorted(pool_main), sorted(pool_extra)
print(f"pool: {len(pool_main)} main cards ({sum(is_arch(c) for c in pool_main)} {a.archetype}), {len(pool_extra)} Extra Deck cards", flush=True)

# ---------- lists ----------
def fix(main, extra):
    """Legal list: limits, 40 main, at most 15 extra, archetype minimum."""
    for d in (main, extra):
        for c in list(d):
            if not legal(c): del d[c]
            elif d[c] > limit(c): d[c] = limit(c)
    while sum(main.values()) > 40:
        c = rnd.choice([c for c in main if not is_arch(c)] or list(main)); main[c] -= 1; main += Counter()
    while sum(main.values()) < 40:
        c = pick_add(main)
        main[c] += 1
    while sum(extra.values()) > 15:
        c = rnd.choice(list(extra)); extra[c] -= 1; extra += Counter()
    return main, extra

def arch_count(main): return sum(n for c, n in main.items() if is_arch(c))

def pick_add(d, pool=None, exclude=()):
    pool = pool or pool_main
    cand = [c for c in pool if d[c] < limit(c) and c not in exclude]
    w = [weight.get(c, 0.3) * (2.5 if d[c] else 1.0) for c in cand]  # more copies of a card already in are tried often
    return rnd.choices(cand, w)[0]

card_score = Counter()  # how much each card seemed to help in recent games (impact from the runner's card stats)

def pick_remove(d):
    cs = list(d.elements())
    w = [math.exp(-8 * card_score.get(c, 0.0)) for c in cs]
    return rnd.choices(cs, w)[0]

def mutate(main, extra):
    main, extra = Counter(main), Counter(extra)
    what = []
    if rnd.random() < 0.18 and extra:
        out = rnd.choice(list(extra.elements())); extra[out] -= 1; extra += Counter()
        inn = pick_add(extra, pool_extra)
        extra[inn] += 1
        what.append(f"extra: -{nm(out)} +{nm(inn)}")
    else:
        k = 1 if rnd.random() < 0.6 else (2 if rnd.random() < 0.7 else 3)
        for _ in range(k):
            for _try in range(30):
                out = pick_remove(main)
                inn = pick_add(main, exclude=(out,))
                m2 = Counter(main); m2[out] -= 1; m2 += Counter(); m2[inn] += 1
                if arch_count(m2) >= a.min_arch:
                    main = m2; what.append(f"-{nm(out)} +{nm(inn)}"); break
    return main, extra, "; ".join(what)

def write_ydk(path, main, extra):
    with open(path, "w") as f:
        f.write("#created by YGOsim deck search\n#main\n")
        for c in sorted(main, key=lambda c: (INFO[c]["type"] & 7 != 1, nm(c))):
            f.write(f"{c}\n" * main[c])
        f.write("#extra\n")
        for c in sorted(extra, key=nm):
            f.write(f"{c}\n" * extra[c])
        f.write("!side\n")

def as_text(main, extra):
    kind = lambda c: 0 if INFO[c]["type"] & 1 else (1 if INFO[c]["type"] & 2 else 2)
    lines = ["# main"] + [f"{main[c]} {nm(c)}" for c in sorted(main, key=lambda c: (kind(c), -main[c], nm(c)))]
    lines += ["# extra"] + [f"{extra[c]} {nm(c)}" for c in sorted(extra, key=lambda c: (-extra[c], nm(c)))]
    return "\n".join(lines) + "\n"

def key(main, extra): return tuple(sorted(main.items())), tuple(sorted(extra.items()))

# ---------- opponents ----------
def top_decks(n):
    runs = sorted(d for d in os.listdir("results/runs") if os.path.exists(os.path.join("results/runs", d, "matchups.json")))
    best = None
    for d in reversed(runs):
        ms = json.load(open(os.path.join("results/runs", d, "matchups.json")))
        decks = {x["deck_a"] for x in ms} | {x["deck_b"] for x in ms}
        if len(decks) >= 20: best = ms; break
    if best is None: sys.exit("no round robin of all decks found for " + a.opponents)
    w, g = Counter(), Counter()
    for x in best:
        wa = x["wins_a"] + 0.5 * x["draws"]; k = x["games_played"]
        w[x["deck_a"]] += wa; g[x["deck_a"]] += k; w[x["deck_b"]] += k - wa; g[x["deck_b"]] += k
    ranked = sorted(g, key=lambda d: -w[d] / g[d])
    return [d for d in ranked if d in deck_names(a.decks_dir)][:n]

if a.opponents == "all":
    opponents = deck_names(a.decks_dir)
elif re.fullmatch(r"top\d+", a.opponents):
    opponents = top_decks(int(a.opponents[3:]))
else:
    opponents = [o.strip() for o in a.opponents.split(",") if o.strip()]
print("opponents:", ", ".join(opponents), flush=True)

# ---------- games ----------
games_played = [0]
def evaluate(main, extra, seed, games, stats=False):
    path = os.path.join(tmp, "cand.ydk"); write_ydk(path, main, extra)
    wins = n = 0; per = {}
    impact = Counter(); seen = Counter()
    for i, opp in enumerate(opponents):
        out = os.path.join(tmp, "out")
        cmd = [a.run, "--cdb", a.cdb, "--scripts", a.scripts, "--deck-a", path,
               "--deck-b", os.path.join(a.decks_dir, opp + ".ydk"), "--games", str(games),
               "--seed", str(seed * 101 + i), "--rules", a.rules, "--threads", str(a.threads), "--out", out]
        if os.path.exists("site/engine/net.bin"): cmd += ["--agent-a", "net", "--agent-b", "net", "--net", "site/engine/net.bin"]  # the strongest player
        for flag, f in (("--brain-b", opp + ".brain.json"), ("--book-b", opp + ".book.json")):
            if os.path.exists(os.path.join(a.decks_dir, f)): cmd += [flag, os.path.join(a.decks_dir, f)]
        try:
            subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=900)
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as e:
            print("  skipped", opp, type(e).__name__, flush=True); continue
        s = json.load(open(os.path.join(out, "summary.json")))
        w = s["wins_a"] + 0.5 * s["draws"]; g = s["games_played"]
        wins += w; n += g; per[opp] = w / max(g, 1)
        if stats:
            for c in s.get("cards_a", []):
                if c["zone"] == "main" and c["games_drawn"] >= 3:
                    used = c["games_used"] / max(c["games_drawn"], 1)
                    impact[c["code"]] += (c["win_rate_drawn"] - c["win_rate_not_drawn"]) * 0.5 + (used - 0.5) * 0.1
                    seen[c["code"]] += 1
    games_played[0] += n
    if stats:
        for c in impact:  # running average of how each card did
            card_score[c] = 0.7 * card_score.get(c, 0.0) + 0.3 * impact[c] / seen[c]
    return wins / max(n, 1), per

# ---------- final: compare the best lists of several searches ----------
def mean(v): return sum(v) / len(v)
if a.final:
    cands = {}
    for root, _, files in os.walk(a.final):
        if "search.json" in files:
            j = json.load(open(os.path.join(root, "search.json")))
            for b in j["best"][:2]:
                m = Counter({int(c): n for c, n in b["main"].items()}); e = Counter({int(c): n for c, n in b["extra"].items()})
                cands.setdefault(key(m, e), (m, e, root, b["rate"]))
    print(f"{len(cands)} lists to compare, {a.games} games per opponent each", flush=True)
    res = []
    for k, (m, e, root, r0) in cands.items():
        r, per = evaluate(m, e, a.seed * 7_000_000, a.games)  # same games for every list
        res.append((r, m, e, root, per)); print(f"  {100 * r:.1f}% (search said {100 * r0:.1f}%) from {os.path.basename(root)}", flush=True)
    res.sort(key=lambda x: -x[0])
    r, m, e, root, per = res[0]
    write_ydk(os.path.join(a.out, "best.ydk"), m, e)
    open(os.path.join(a.out, "best.txt"), "w").write(as_text(m, e))
    json.dump({"games": a.games, "opponents": opponents, "winner": {"rate": r, "per_opponent": per, "from": os.path.basename(root), "text": as_text(m, e)},
               "all": [{"rate": x[0], "from": os.path.basename(x[3]), "text": as_text(x[1], x[2])} for x in res]},
              open(os.path.join(a.out, "final.json"), "w"), indent=1)
    print(f"winner: {100 * r:.1f}% from {os.path.basename(root)}\n" + as_text(m, e))
    sys.exit(0)

# ---------- search ----------
if not a.seed_deck: sys.exit("--seed-deck is needed")
main, extra = read_txt(a.seed_deck)
main, extra = fix(main, extra)
for _ in range(a.start_shake):
    main, extra, _w = mutate(main, extra)
start = time.time()
seed = a.seed * 1_000_000
cur_rate, _ = evaluate(main, extra, seed, a.games, stats=True)
scores = {key(main, extra): [cur_rate]}
lists = {key(main, extra): (main, extra)}
history = [{"t": 0, "rate": cur_rate, "change": "start"}]
print(f"start: {100 * cur_rate:.1f}% ({arch_count(main)} {a.archetype} cards)", flush=True)
it = acc = 0
while time.time() - start < a.minutes * 60:
    it += 1; seed += 1
    m2, e2, what = mutate(main, extra)
    if not what or key(m2, e2) == key(main, extra): continue
    r_cur, _ = evaluate(main, extra, seed, a.games, stats=True)
    r_new, _ = evaluate(m2, e2, seed, a.games)
    scores.setdefault(key(main, extra), []).append(r_cur)
    took = r_new > r_cur
    if took:  # looks better: check again on other games before keeping it (a lucky run must not decide)
        c_cur, _ = evaluate(main, extra, seed + 500_000, a.games)
        c_new, _ = evaluate(m2, e2, seed + 500_000, a.games)
        scores[key(main, extra)].append(c_cur)
        took = r_new + c_new > r_cur + c_cur
        r_cur, r_new = (r_cur + c_cur) / 2, (r_new + c_new) / 2
    print(f"[{it} {(time.time() - start) / 60:.0f}m] {100 * r_cur:.1f}% -> {100 * r_new:.1f}% {'KEEP' if took else 'no  '} {what}", flush=True)
    if took:
        acc += 1; main, extra = m2, e2
        scores.setdefault(key(main, extra), []).extend([r_new]); lists[key(main, extra)] = (main, extra)
        history.append({"t": round(time.time() - start), "rate": r_new, "was": r_cur, "change": what})

# best lists: highest average over at least 2 evaluations (a single lucky evaluation does not count)
ranked = sorted((k for k in scores if len(scores[k]) >= 2), key=lambda k: -mean(scores[k])) or list(scores)
best = [{"rate": mean(scores[k]), "evals": len(scores[k]), "text": as_text(*lists[k]),
         "main": {str(c): n for c, n in lists[k][0].items()}, "extra": {str(c): n for c, n in lists[k][1].items()}} for k in ranked[:5]]
bm, be = lists[ranked[0]]
write_ydk(os.path.join(a.out, "best.ydk"), bm, be)
open(os.path.join(a.out, "best.txt"), "w").write(as_text(bm, be))
json.dump({"archetype": a.archetype, "seed_deck": a.seed_deck, "seed": a.seed, "opponents": opponents, "games": a.games,
           "iterations": it, "accepted": acc, "games_played": games_played[0], "minutes": a.minutes,
           "best": best, "history": history,
           "card_scores": {nm(c): round(v, 3) for c, v in sorted(card_score.items(), key=lambda x: -x[1]) if c in INFO}},
          open(os.path.join(a.out, "search.json"), "w"), indent=1)
print(f"done: {it} tries, {acc} kept, {games_played[0]} games; best {100 * best[0]['rate']:.1f}% over {best[0]['evals']} checks", flush=True)
print(best[0]["text"])
