#!/usr/bin/env python3
"""Teach one deck's player by playing games: writes decks/<deck>.brain.json.

The brain holds per-card values (how eagerly to play, chain, search and protect each card)
and a few global settings (attack margin, how often to respond, ...). Training is a simple
evolutionary search: change a few values, play the same games (same seeds) with the old and
the new brain against the opponent decks, keep the change only if it wins more, twice in a row.

Usage:
  train.py --run ./run --cdb vendor/cdb --scripts vendor/scripts --deck scrap \
           --opponents hero-volcanic,other-deck [--games 60] [--minutes 30] [--rules mr3]
"""
import argparse
import copy
import datetime
import json
import math
import os
import random
import sys
import shutil
import subprocess
import tempfile
import time

from decksig import PLAYER, signature

ap = argparse.ArgumentParser()
ap.add_argument("--run", default="./run")
ap.add_argument("--cdb", default="vendor/cdb")
ap.add_argument("--scripts", default="vendor/scripts")
ap.add_argument("--decks-dir", default="decks")
ap.add_argument("--deck", required=True)
ap.add_argument("--opponents", required=True, help="comma separated deck names, or 'all'")
ap.add_argument("--games", type=int, default=60, help="games per opponent per evaluation")
ap.add_argument("--minutes", type=float, default=30)
ap.add_argument("--max-iterations", type=int, default=100000)
ap.add_argument("--validate-games", type=int, default=400, help="games per opponent for the final check")
ap.add_argument("--check-minutes", type=float, default=80, help="longest final check; decks with long games then play fewer (0 = no limit)")
ap.add_argument("--rules", default="mr3")
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--fresh", action="store_true", help="start from an empty brain")
args = ap.parse_args()

rnd = random.Random(args.seed)
deck_path = os.path.join(args.decks_dir, args.deck + ".ydk")
brain_path = os.path.join(args.decks_dir, args.deck + ".brain.json")
if args.opponents == "all":
    opponents = sorted(f[:-4] for f in os.listdir(args.decks_dir) if f.endswith(".ydk") and f[:-4] != args.deck)
else:
    opponents = [o.strip() for o in args.opponents.split(",") if o.strip()]
if not opponents:
    raise SystemExit("no opponents")

codes = []
for line in open(deck_path):
    line = line.strip()
    if line.isdigit() and int(line) not in codes:
        codes.append(int(line))

names = {}
aim_default = {}  # targeting cards: which side the card text says to hit (+1 opponent, -1 own)
try:
    import sqlite3
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from cardtext import target_info
    con = sqlite3.connect(os.path.join(args.cdb, "cards.cdb"))
    for cid, name, desc in con.execute("select id, name, desc from texts where id in (%s)" % ",".join(map(str, codes))):
        names[cid] = name
        t = target_info(desc)
        if t:
            aim_default[cid] = t[0]
except Exception as e:
    print("card names/texts unavailable:", e)

GLOBAL_DEFAULTS = {
    "attack_margin": 0.0, "battle_eagerness": 1.0, "chain_vs_opponent": 0.65, "chain_on_own": 0.15,
    "chain_vs_attack": 0.6, "chain_opp_turn": 0.15, "chain_own_turn": 0.25, "chain_vs_summon": 0.75, "set_below_atk": 1500.0,
}
CARD_DEFAULTS = {"play": 1.0, "chain": 1.0, "pick": 0.0, "keep": 0.0}


def empty_brain():
    return {"deck": args.deck, "global": dict(GLOBAL_DEFAULTS), "cards": {}}


def load_brain():
    if args.fresh or not os.path.exists(brain_path):
        return empty_brain()
    b = json.load(open(brain_path))
    b.setdefault("global", {})
    for k, v in GLOBAL_DEFAULTS.items():
        b["global"].setdefault(k, v)
    b.setdefault("cards", {})
    return b


def clip(x, lo, hi):
    return max(lo, min(hi, x))


def mutate(brain):
    """Change 1-3 values. Returns the new brain and a readable description."""
    b = copy.deepcopy(brain)
    changes = []
    for _ in range(rnd.choice((1, 1, 2, 3))):
        if rnd.random() < 0.2:
            k = rnd.choice(list(GLOBAL_DEFAULTS))
            old = b["global"][k]
            if k in ("attack_margin",):
                new = clip(old + rnd.gauss(0, 300), -1000, 2000)
            elif k == "set_below_atk":
                new = clip(old + rnd.gauss(0, 300), 0, 3000)
            elif k == "battle_eagerness":
                new = clip(old * math.exp(rnd.gauss(0, 0.5)), 0.1, 10)
            else:
                new = clip(old + rnd.gauss(0, 0.15), 0, 1)
            b["global"][k] = round(new, 3)
            changes.append("%s %.2f -> %.2f" % (k, old, new))
        elif aim_default and rnd.random() < 0.15:
            # Aim of a targeting card: try another side (+1 opponent's cards, -1 own, 0 no rule).
            # A misplay like Fiendish Chain on our own monster costs games; with this value training can
            # also learn the exceptions the card text gets wrong (e.g. destroying our own card on purpose).
            code = rnd.choice(list(aim_default))
            c = b["cards"].setdefault(str(code), dict(CARD_DEFAULTS, name=names.get(code, str(code))))
            old = c.get("aim", aim_default[code])
            new = rnd.choice([a for a in (-1, 0, 1) if a != old])
            c["aim"] = new
            changes.append("%s.aim %+d -> %+d" % (names.get(code, code), old, new))
        else:
            # half of the time, a card from the weakness report (decks/<deck>.book.json): train where it errs
            code = rnd.choice(focus) if focus and rnd.random() < 0.5 else rnd.choice(codes)
            c = b["cards"].setdefault(str(code), dict(CARD_DEFAULTS, name=names.get(code, str(code))))
            k = rnd.choice(list(CARD_DEFAULTS))
            old = c.get(k, CARD_DEFAULTS[k])
            if k in ("play", "chain"):
                new = clip(old * math.exp(rnd.gauss(0, 0.7)), 0.02, 20)
            else:
                new = clip(old + rnd.gauss(0, 1000), -4000, 4000)
            c[k] = round(new, 3)
            changes.append("%s.%s %.2f -> %.2f" % (names.get(code, code), k, old, new))
    return b, "; ".join(changes)


# Cards the weakness check found the player misusing (see scripts/book.py): training changes them more often.
focus = []
_bk = os.path.join(args.decks_dir, args.deck + ".book.json")
if os.path.exists(_bk):
    for m in (json.load(open(_bk)).get("weakness") or {}).get("top", [])[:12]:
        focus += [c for c in m.get("cards", []) if c in codes and c not in focus]
    if focus:
        print("focus on cards from the weakness check:", ", ".join(names.get(c, str(c)) for c in focus))

tmp = tempfile.mkdtemp(prefix="train-")
speed = [0.0, 0]  # seconds and games so far, to plan the final check


def evaluate(brain, seed, games):
    """Win rate of the deck with this brain against all opponents, same seeds for every brain."""
    bp = os.path.join(tmp, "candidate.brain.json")
    json.dump(brain, open(bp, "w"))
    wins = played = 0
    began = time.time()
    for i, opp in enumerate(opponents):
        out = os.path.join(tmp, "eval")
        cmd = [args.run, "--cdb", args.cdb, "--scripts", args.scripts,
               "--deck-a", deck_path, "--deck-b", os.path.join(args.decks_dir, opp + ".ydk"),
               "--games", str(games), "--seed", str(seed * 101 + i), "--rules", args.rules,
               "--brain-a", bp, "--out", out]
        ob = os.path.join(args.decks_dir, opp + ".brain.json")
        if os.path.exists(ob) and opp != args.deck:
            cmd += ["--brain-b", ob]
        for side, d in (("a", args.deck), ("b", opp)):  # combo books play along
            bk = os.path.join(args.decks_dir, d + ".book.json")
            if os.path.exists(bk):
                cmd += ["--book-" + side, bk]
        try:
            subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, timeout=1800)
        except subprocess.TimeoutExpired:  # a game that does not end must not cost the whole training
            print("skipped a matchup that took over 30 minutes:", opp, "seed", seed * 101 + i, flush=True)
            continue
        s = json.load(open(os.path.join(out, "summary.json")))
        wins += s["wins_a"] + 0.5 * s["draws"]
        played += s["games_played"]
    speed[0] += time.time() - began
    speed[1] += played
    return wins / max(played, 1)


start = time.time()
brain = load_brain()
history = []
seed = args.seed * 100000
base_rate = evaluate(brain, seed, args.games)
print("start: %s vs %s, win rate %.1f%%" % (args.deck, ",".join(opponents), 100 * base_rate), flush=True)
accepted = 0
it = 0
while time.time() - start < args.minutes * 60 and it < args.max_iterations:
    it += 1
    seed += 1
    cand, desc = mutate(brain)
    cur = evaluate(brain, seed, args.games)
    new = evaluate(cand, seed, args.games)
    ok = False
    if new > cur:
        # confirm on different games before keeping it
        seed += 1
        cur2 = evaluate(brain, seed, args.games)
        new2 = evaluate(cand, seed, args.games)
        ok = (new + new2) > (cur + cur2) and new2 >= cur2
    if ok:
        brain = cand
        accepted += 1
    history.append({"iteration": it, "change": desc, "old": round(cur, 4), "new": round(new, 4), "kept": ok})
    print("%4d %s %5.1f%% -> %5.1f%%  %s" % (it, "KEEP" if ok else "    ", 100 * cur, 100 * new, desc), flush=True)

# Final check on fresh games: learned brain vs the brain we started with.
# Decks with long games (Infernoid) play fewer of them, so that the training always ends within GitHub's job limit.
vseed = 9_000_000 + args.seed
if args.check_minutes > 0 and speed[1]:
    fits = int(args.check_minutes * 60 / (2 * len(opponents) * speed[0] / speed[1]))
    if fits < args.validate_games:
        args.validate_games = max(10, fits)
        print("long games: final check with %d instead of 400 games per opponent" % args.validate_games)
before = evaluate(load_brain(), vseed, args.validate_games)
after = evaluate(brain, vseed, args.validate_games)
n = args.validate_games * len(opponents)
se = math.sqrt(max(before * (1 - before), after * (1 - after), 0.01) / n)
print("validation over %d games: before %.1f%%, after %.1f%% (+/- %.1f%%)" % (n, 100 * before, 100 * after, 196 * se))

old = load_brain()
old_training = old.get("training", {})
worse = after + 1.96 * se < before
finished = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
training = {
    "list": signature(deck_path), "player": PLAYER, "finished": finished,
    "opponents": opponents, "rules": args.rules, "games_per_eval": args.games,
    "iterations": it, "kept_changes": accepted, "minutes": round((time.time() - start) / 60, 1),
    "validation": {"games": n, "win_rate_before": round(before, 4), "win_rate_after": round(after, 4),
                   "margin95": round(1.96 * se, 4)},
    "sessions": old_training.get("sessions", 0) + 1,
    "log": (old_training.get("log", []) + [{"at": finished, "before": round(before, 4), "after": round(before if worse else after, 4),
                                            "minutes": round((time.time() - start) / 60), "opponents": len(opponents)}])[-50:],
    "history": (old_training.get("history", []) + history)[-500:],
}
# Only keep a brain that is not worse than before.
if worse:
    print("learned brain is worse on fresh games; keeping the old one")
    brain = old
    training["validation"]["win_rate_after"] = round(before, 4)
brain["training"] = training
json.dump(brain, open(brain_path, "w"), indent=1)
print("wrote", brain_path)
shutil.rmtree(tmp, ignore_errors=True)
