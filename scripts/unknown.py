#!/usr/bin/env python3
"""The unknown-cards score: how well does the player play a deck whose cards it has never seen?

For each deck of tests/unknown-decks (frozen) the network forgets the cards no other deck family plays: they get what a brand-new card
gets (runner/learn.cpp, forget()). Mirror matches, so deck strength cancels out; always the same games, so generations compare well.
  self   against the same network with full knowledge: 50% = unknown cards cost nothing
  fixed  against a network that never changes (state/fixed.bin, the best one of 28 Dec 2026), which knows all cards.
         self can also rise because the full network got worse; fixed cannot. The publishing rule uses fixed.

The decks in tests/unknown-decks/reserved.txt are the honest part ("reserved"): when training starts to practise with forgotten cards, their cards
are never forgotten. On the other decks the player can learn the descriptions by heart without being able to read a new card (seen on 28 Dec:
35% -> 48% on practised decks, 30% -> 28% on reserved ones).

state/unknown.json: {"best": the published network's scores, "top": highest fixed score of a published network}
state/seen-decks.json: decks that were in training before; a new one is tried once first (new_decks).
"""
import json, math, os, shutil, subprocess
DECKS, GAMES, SEED = "tests/unknown-decks", 40, 4242
def run(args, out="/tmp/unknown.json"):
    subprocess.run(["./learn", "eval", *args, "--json", out], capture_output=True, text=True, check=True)
    j = json.load(open(out)); return j["wins"] / j["games"], j["games"], {k: round(w / n, 2) for k, (w, n) in j["decks"].items() if n}

def measure(net, state, games=GAMES):
    """{"self", "fixed", "games", "decks"} of a network file"""
    fixed = os.path.join(state, "fixed.bin")
    if not os.path.exists(fixed): shutil.copy(os.path.join(state, "published.bin"), fixed)
    a = ["--in", net, "--decks", DECKS, "--forget", "1", "--games", str(games), "--mirror", "1", "--seed", str(SEED)]
    s, n, decks = run(a + ["--against", net]); f, m, fdecks = run(a + ["--against", fixed])
    keep = {l.strip() for l in open(os.path.join(DECKS, "reserved.txt")) if l.strip() and l[0] != "#"}
    part = lambda d: round(sum(v for k, v in d.items() if k in keep) / max(1, sum(k in keep for k in d)), 4)
    return {"self": round(s, 4), "fixed": round(f, 4), "games": m, "reserved": {"self": part(decks), "fixed": part(fdecks)}, "decks": decks}

def reserved(net, state, games=120):
    """(score, games) on the reserved decks only, against the fixed network, with more games: how well does it read cards it never practised?"""
    keep = ",".join(l.strip() for l in open(os.path.join(DECKS, "reserved.txt")) if l.strip() and l[0] != "#")
    s, n, _ = run(["--in", net, "--decks", DECKS, "--only", keep, "--forget", "1", "--games", str(games), "--mirror", "1", "--seed", str(SEED + 2), "--against", os.path.join(state, "fixed.bin")])
    return round(s, 4), n

def noise(games): return 1.96 * math.sqrt(2 * 0.25 / games)       # of the difference between two scores
def load(state):
    try: return json.load(open(os.path.join(state, "unknown.json")))
    except Exception: return {}
def save(state, d): json.dump(d, open(os.path.join(state, "unknown.json"), "w"), indent=1)
def allowed(score, d):
    """May a network with this score be published? Compared with the highest score so far, so it can't slide down in small steps."""
    return "top" not in d or score["fixed"] >= d["top"] - noise(score["games"])

def new_decks(state, folder="decks", games=400):
    """Decks that were not there before, each played once by the best network, which has never seen them, before they are learned on.
    -> [{"deck", "unknown": cards the network had never seen, "vs_rules", "vs_known": average of the known decks against the rules}]"""
    path = os.path.join(state, "seen-decks.json"); now = sorted(f[:-4] for f in os.listdir(folder) if f.endswith(".ydk"))
    try: seen = json.load(open(path))
    except Exception: seen = None
    out = []
    for n in [] if seen is None else [n for n in now if n not in seen][:6]:
        try: r, k, _ = run(["--in", os.path.join(state, "published.bin"), "--only", n, "--against", "heuristic", "--games", str(games), "--mirror", "1", "--seed", str(SEED)])
        except Exception as e: print("new deck not tried:", e); continue
        out.append({"deck": n, "vs_rules": round(r, 4), "games": k})
    json.dump(sorted(set(now) | set(seen or [])), open(path, "w"))
    return out
