#!/usr/bin/env python3
"""Build a deck's combo book and weakness report: decks/<deck>.book.json.

Inputs (made by ./run):
  --lines FILE...   turn records (YGOSIM_LINES): each own turn's main-phase actions, how the position changed
                    ("gain", from the look-ahead player's position score) and whether the game was won
  --audit FILE      judged decisions (YGOSIM_AUDIT, agent "audit"): the fast player's choice, the look-ahead
                    player's best choice, and how much worse the fast choice scored ("gap")

The book holds
  lines     the look-ahead player's turns that gained clearly more than the fast player's usual turn,
            as action sequences the fast player follows when the first action is available
  order     "play A before B": card pairs used in both orders in many turns, where one order gained clearly more
  mistakes  the fast player's most common / costly wrong choices (for reading, and for focused training)
With --test, the book is tried in mirror matches (deck with the book vs the same deck without) and only the parts
that win are kept.
"""
import argparse
import collections
import json
import math
import os
import random
import sqlite3
import subprocess
import tempfile

ACTIONS = {0: "Normal Summon", 1: "Special Summon", 2: "Change position", 3: "Set", 4: "Set", 5: "Activate",
           6: "Battle Phase", 7: "End turn", 8: "Shuffle hand"}

ap = argparse.ArgumentParser()
ap.add_argument("--deck", required=True)
ap.add_argument("--decks-dir", default="decks")
ap.add_argument("--lines", nargs="*", default=[])
ap.add_argument("--audit", nargs="*", default=[])
ap.add_argument("--cdb", default="vendor/cdb")
ap.add_argument("--scripts", default="vendor/scripts")
ap.add_argument("--run", default="./run")
ap.add_argument("--rules", default="mr3-draw")
ap.add_argument("--test", type=int, default=0, help="mirror games to test the book (0 = keep untested)")
ap.add_argument("--max-lines", type=int, default=40)
ap.add_argument("--out", default=None)
args = ap.parse_args()

out_path = args.out or os.path.join(args.decks_dir, args.deck + ".book.json")
old = json.load(open(out_path)) if os.path.exists(out_path) else {}

names = {}
try:
    con = sqlite3.connect(os.path.join(args.cdb, "cards.cdb"))
    names = dict(con.execute("select id, name from texts"))
except Exception:
    pass
name = lambda c: names.get(c, str(c))


def read_jsonl(paths):
    for p in paths:
        if not os.path.exists(p):
            continue
        for line in open(p):
            line = line.strip()
            if line:
                try:
                    yield json.loads(line)
                except ValueError:
                    pass


turns = [t for t in read_jsonl(args.lines) if t.get("deck") == args.deck]
fast = [t for t in turns if t["agent"] != "search"]
deep = [t for t in turns if t["agent"] == "search"]
print("%s: %d turns of the look-ahead player, %d of the fast player" % (args.deck, len(deep), len(fast)))

# ---------------------------------------------------------------- lines
base = sum(t["gain"] for t in fast) / len(fast) if fast else 0.0
groups = collections.defaultdict(list)
for t in deep:
    steps = [tuple(s[:4]) for s in t["steps"] if s[0] in (0, 1, 2, 3, 5)]  # [action, card, effect, location]; no Spell/Trap sets
    if len(steps) >= 2:
        groups[tuple(steps)].append(t)
lines = {}
for steps, ts in groups.items():
    gain = sum(t["gain"] for t in ts) / len(ts)
    won = sum(t["won"] for t in ts) / len(ts)
    score = gain - base + 0.05 * (won - 0.5)
    if gain > base + 0.03:
        lines[steps] = {"score": round(score, 4), "gain": round(gain, 4), "seen": len(ts), "won": round(won, 3)}
# keep lines from earlier sessions (more evidence over time)
for l in old.get("lines", []):
    key = tuple(tuple(s) for s in l["steps"])
    if key in lines:
        n0, n1 = l.get("seen", 1), lines[key]["seen"]
        lines[key]["gain"] = round((l.get("gain", 0) * n0 + lines[key]["gain"] * n1) / (n0 + n1), 4)
        lines[key]["seen"] = n0 + n1
    else:
        lines[key] = {k: l[k] for k in ("score", "gain", "seen", "won") if k in l}
ranked = sorted(lines.items(), key=lambda kv: -kv[1].get("score", 0))[:args.max_lines]
book_lines = [dict(v, steps=[list(s) for s in k],
                   text=" → ".join("%s %s" % (ACTIONS.get(s[0], "?"), name(s[1])) for s in k)) for k, v in ranked]
print("lines: %d (fast player's average turn gain %.3f)" % (len(book_lines), base))

# ---------------------------------------------------------------- order
pairs = collections.defaultdict(lambda: ([], []))  # (a, b) with a < b -> (gains a-first, gains b-first)
for t in turns:
    seq = []
    for s in t["steps"]:
        if s[0] in (0, 1, 5) and s[1] not in seq:
            seq.append(s[1])
    for i in range(len(seq)):
        for j in range(i + 1, len(seq)):
            a, b = seq[i], seq[j]
            if a < b:
                pairs[(a, b)][0].append(t["gain"])
            else:
                pairs[(b, a)][1].append(t["gain"])


def mean_var(x):
    m = sum(x) / len(x)
    return m, sum((v - m) ** 2 for v in x) / max(1, len(x) - 1)


order = []
for (a, b), (ab, ba) in pairs.items():
    if len(ab) < 12 or len(ba) < 12:
        continue
    m1, v1 = mean_var(ab)
    m2, v2 = mean_var(ba)
    t = (m1 - m2) / math.sqrt(v1 / len(ab) + v2 / len(ba) + 1e-9)
    if abs(t) >= 2.5 and abs(m1 - m2) >= 0.03:
        first, second = (a, b) if m1 > m2 else (b, a)
        order.append([first, second, round(abs(m1 - m2), 4), len(ab) + len(ba)])
order.sort(key=lambda o: -o[2])
order = order[:60]
book_order = [o + ["%s before %s" % (name(o[0]), name(o[1]))] for o in order]
print("order rules: %d" % len(book_order))

# ---------------------------------------------------------------- mistakes (weakness report)
def describe(type_, d):
    card = d.get("card", 0)
    if type_ == 11:  # main phase
        return "%s %s" % (ACTIONS.get(d.get("t"), "?"), name(card)) if card else ACTIONS.get(d.get("t"), "?")
    if type_ == 10:  # battle
        t = d.get("t")
        return {0: "activate %s" % name(card), 1: "attack with %s" % name(card) if card else "attack", 2: "Main Phase 2", 3: "End turn"}.get(t, "?")
    if type_ == 16:  # chain
        return "chain %s" % name(card) if card else "don't chain"
    return "choice %d" % d.get("v", 0)


judged = [a for a in read_jsonl(args.audit) if a.get("deck") == args.deck]
bad = [a for a in judged if a["gap"] >= 0.05]
kinds = collections.defaultdict(list)
for a in bad:
    kinds[(a["type"], describe(a["type"], a["chosen"]), describe(a["type"], a["best"]))].append(a)
mistakes = []
for (ty, did, better), xs in kinds.items():
    gap = sum(x["gap"] for x in xs) / len(xs)
    cards = [c for c in (xs[0]["chosen"].get("card"), xs[0]["best"].get("card")) if c]
    mistakes.append({"did": did, "better": better, "times": len(xs), "gap": round(gap, 4), "cost": round(gap * len(xs), 4),
                     "cards": cards, "when": "own turn" if xs[0].get("own_turn") else "opponent's turn"})
mistakes.sort(key=lambda m: -m["cost"])
report = {"decisions": len(judged), "mistakes": len(bad), "rate": round(len(bad) / len(judged), 4) if judged else None,
          "avg_gap": round(sum(a["gap"] for a in judged) / len(judged), 4) if judged else None, "top": mistakes[:25]}
if judged:
    print("weakness check: %d decisions judged, %d clearly worse (%.1f%%)" % (len(judged), len(bad), 100 * report["rate"]))
for m in mistakes[:5]:
    print("  %dx %s, better: %s (score %.3f lower)" % (m["times"], m["did"], m["better"], m["gap"]))

# ---------------------------------------------------------------- test and save
book = {"deck": args.deck, "lines": book_lines, "order": book_order,
        "weakness": report if judged else old.get("weakness"),
        "sources": {"search_turns": len(deep) + old.get("sources", {}).get("search_turns", 0),
                    "fast_turns": len(fast), "judged": len(judged)}}


def mirror(variant, games, seed):
    """Wins of the deck with `variant` of the book against the same deck without it (same brain, same games)."""
    d = tempfile.mkdtemp(prefix="book-")
    bp = os.path.join(d, "book.json")
    json.dump(variant, open(bp, "w"))
    deck = os.path.join(args.decks_dir, args.deck + ".ydk")
    cmd = [args.run, "--cdb", args.cdb, "--scripts", args.scripts, "--deck-a", deck, "--deck-b", deck,
           "--games", str(games), "--seed", str(seed), "--rules", args.rules, "--book-a", bp, "--out", d]
    brain = os.path.join(args.decks_dir, args.deck + ".brain.json")
    if os.path.exists(brain):
        cmd += ["--brain-a", brain, "--brain-b", brain]
    subprocess.run(cmd, check=True, capture_output=True)
    s = json.load(open(os.path.join(d, "summary.json")))
    return s["wins_a"], s["wins_b"]


if args.test and (book_lines or book_order):
    seed = random.randint(1, 10 ** 6)
    variants = {"lines + order": {"lines": book_lines, "order": book_order},
                "lines": {"lines": book_lines, "order": []}, "order": {"lines": [], "order": book_order}}
    results = {}
    for k, v in variants.items():
        if not v["lines"] and not v["order"]:
            continue
        results[k] = mirror(v, args.test, seed)
        print("test %-14s with book %d - %d without" % (k, *results[k]))
    best = max(results, key=lambda k: results[k][0] - results[k][1])
    w, l = results[best]
    # confirm on other games before keeping it
    w2, l2 = mirror(variants[best], args.test, seed + 7)
    print("confirm %-11s with book %d - %d without" % (best, w2, l2))
    keep = w > l and w2 > l2
    book["test"] = {"variant": best, "games": 2 * args.test, "wins_with": w + w2, "wins_without": l + l2, "kept": keep}
    if keep:
        book["lines"], book["order"] = variants[best]["lines"], variants[best]["order"]
    else:
        book["lines"], book["order"] = old.get("lines", []), old.get("order", [])
        print("the book did not win more: keeping the previous one (%d lines, %d rules)" % (len(book["lines"]), len(book["order"])))

json.dump(book, open(out_path, "w"), indent=1, ensure_ascii=False)
open(out_path, "a").write("\n")
print("wrote", out_path)
