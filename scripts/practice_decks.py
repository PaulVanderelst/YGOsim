#!/usr/bin/env python3
"""Practice decks for learning to read cards: many decks of cards the player has no knowledge of, put together by the computer.

practice_decks.py OUT_DIR [--n 240] [--seed 1]

They are only used by the "practice" machines of the learning loop (`learn train --practice`), never shown or tested as decks. Each is
built around a theme found in the card database: an archetype (with a second one now and then), or a monster type with an attribute. The
other cards are the ones many of our own decks play. Only cards playable in the Personal format. Since 30 Dec 2026 the cards of the reserved
decks (tests/unknown-decks/reserved.txt) take part too, played as unknown cards (their list: OUT_DIR/reserved-cards.txt); the real lists of
those decks never do. --leave-out: without those cards, as in the first trial.
"""
import argparse, collections, glob, json, os, random, re, sqlite3
ap = argparse.ArgumentParser(); ap.add_argument("out"); ap.add_argument("--leave-out", action="store_true"); ap.add_argument("--n", type=int, default=240); ap.add_argument("--seed", type=int, default=1); ap.add_argument("--cutoff", default="2016-01-01")
a = ap.parse_args(); rng = random.Random(a.seed)
MONSTER, SPELL, TRAP, NORMAL, EFFECT, FUSION, RITUAL, TUNER, SYNCHRO, TOKEN, XYZ, PENDULUM, LINK = 1, 2, 4, 0x10, 0x20, 0x40, 0x80, 0x1000, 0x2000, 0x4000, 0x800000, 0x1000000, 0x4000000
EXTRA = FUSION | SYNCHRO | XYZ | LINK
con = sqlite3.connect("vendor/cdb/cards.cdb")
alias, info = {}, {}
for cid, al, sc, typ, atk, df, lv, race, attr in con.execute("select id,alias,setcode,type,atk,def,level,race,attribute from datas"):
    alias[cid] = al if al and abs(al - cid) < 20 else cid
    if al or typ & (TOKEN | LINK): continue
    info[cid] = dict(type=typ, atk=atk, level=lv & 0xff, race=race, attr=attr, sets={(sc >> (16 * k)) & 0xfff for k in range(4)} - {0})
dates = json.load(open("formats/card-dates.json"))["tcg"]
limits = {int(m[1]): int(m[2]) for m in re.finditer(r"^(\d+)\s+(\d)", open("formats/personal.lflist.conf").read(), re.M)}
scripts = {os.path.basename(p) for p in glob.glob("vendor/scripts/**/c*.lua", recursive=True)}
limit = lambda c: limits.get(c, 3)

def read(path):
    fam, main, extra, z = os.path.basename(path)[:-4], [], [], None
    for l in open(path):
        l = l.strip()
        if l.startswith("#family"): fam = l[7:].strip()
        elif l == "#main": z = main
        elif l == "#extra": z = extra
        elif l == "!side": z = None
        elif l.isdigit() and z is not None: z.append(alias.get(int(l), int(l)))
    return fam.lower(), main, extra
families = collections.defaultdict(set); copies = collections.defaultdict(list)
folders = glob.glob("decks/*.ydk") + glob.glob("tests/unknown-decks/*.ydk")
for p in folders:
    fam, main, extra = read(p)
    for c, n in collections.Counter(main + extra).items(): families[c].add(fam); copies[c].append(n)
reserved = {l.strip() for l in open("tests/unknown-decks/reserved.txt") if l.strip() and l[0] != "#"}
keep_out = set()
for p in folders:
    if os.path.basename(p)[:-4] in reserved: _, m, e = read(p); keep_out |= {c for c in m + e if len(families[c]) <= 2}
ok = [c for c, i in info.items() if (dates.get(str(c)) or "9999") < a.cutoff and limit(c) > 0 and not (a.leave_out and c in keep_out) and (i["type"] & NORMAL or "c%d.lua" % c in scripts)]
staples = [c for c in ok if len(families[c]) >= 5]
rare = [c for c in ok if 0 < len(families.get(c, ())) < 5 and not info[c]["type"] & EXTRA]   # played by a few of our own decks
main_st = [c for c in staples if not info[c]["type"] & EXTRA]; extra_st = [c for c in staples if info[c]["type"] & EXTRA]
themes = []
by_set = collections.defaultdict(list)
for c in ok:
    for s in info[c]["sets"]: by_set[s].append(c)
for s, l in sorted(by_set.items()):
    if len([c for c in l if info[c]["type"] & MONSTER and not info[c]["type"] & EXTRA]) >= 5: themes.append(("set", s))
kinds = collections.Counter((info[c]["race"], info[c]["attr"]) for c in ok if info[c]["type"] & EFFECT and not info[c]["type"] & EXTRA)
types = [("type", k) for k, n in sorted(kinds.items()) if n >= 14]
def cards(theme):
    return by_set[theme[1]] if theme[0] == "set" else [c for c in ok if (info[c]["race"], info[c]["attr"]) == theme[1] and info[c]["type"] & MONSTER]

def fill(deck, pool, want, most=3):
    pool = [c for c in pool if c not in deck]; rng.shuffle(pool)
    while pool and sum(deck.values()) < want: c = pool.pop(); deck[c] = min(limit(c), rng.choice([most, most, 2, 1]), want - sum(deck.values()))

def build():
    parts = [rng.choice(themes) if rng.random() < 0.7 else rng.choice(types)]
    if rng.random() < 0.35: parts.append(rng.choice(themes))
    mine = list({c for t in parts for c in cards(t)}); T = lambda c: info[c]["type"]
    low = [c for c in mine if T(c) & MONSTER and not T(c) & (EXTRA | RITUAL) and info[c]["level"] <= 4]; high = [c for c in mine if T(c) & MONSTER and not T(c) & (EXTRA | RITUAL) and info[c]["level"] > 4]
    deck = collections.Counter(); m = rng.randint(17, 22)
    fill(deck, low, m - rng.randint(2, 5)); fill(deck, high, m, 2)
    if sum(deck.values()) < 12: return None
    if any(T(c) & RITUAL for c in mine): fill(deck, [c for c in mine if T(c) & RITUAL], sum(deck.values()) + 5)
    own = [c for c in mine if T(c) & (SPELL | TRAP) and not T(c) & RITUAL]; fill(deck, own, sum(deck.values()) + rng.randint(7, 13))
    fill(deck, rare, min(38, sum(deck.values()) + 4), 2)
    st = [c for c in main_st if c not in deck]; rng.shuffle(st); st.sort(key=lambda c: -len(families[c]) * rng.random())   # what many decks play, more likely
    for c in st:
        if sum(deck.values()) >= 40: break
        deck[c] = min(limit(c), rng.choice(copies[c]), 40 - sum(deck.values()))
    if sum(deck.values()) != 40: return None
    levels = collections.Counter(info[c]["level"] for c in deck.elements() if T(c) & MONSTER); tuner = any(T(c) & TUNER for c in deck)
    def fits(c): return (levels[info[c]["level"]] >= 5) if T(c) & XYZ else tuner if T(c) & SYNCHRO else T(c) & FUSION and info[c]["sets"] & {t[1] for t in parts if t[0] == "set"}
    ex = collections.Counter(); fill(ex, [c for c in mine if T(c) & EXTRA and fits(c)], 9, 2); fill(ex, [c for c in extra_st if fits(c)], 12, 1); fill(ex, [c for c in ok if T(c) & EXTRA and fits(c)], 15, 1)
    return list(deck.elements()), list(ex.elements())

os.makedirs(a.out, exist_ok=True); used = set(); n = tries = 0
while n < a.n and tries < a.n * 20:
    tries += 1; d = build()
    if not d: continue
    n += 1; used |= set(d[0]) | set(d[1])
    open(os.path.join(a.out, "practice-%03d.ydk" % n), "w").write("#family practice-%03d\n#main\n%s\n#extra\n%s\n!side\n" % (n, "\n".join(map(str, d[0])), "\n".join(map(str, d[1]))))
if not a.leave_out: open(os.path.join(a.out, "reserved-cards.txt"), "w").write("\n".join(map(str, sorted(keep_out))) + "\n")
print("%d practice decks, %d different cards of %d legal ones (%d never in our own decks), %d archetypes and %d types to choose from" % (n, len(used), len(ok), len([c for c in used if not families.get(c)]), len(themes), len(types)))
