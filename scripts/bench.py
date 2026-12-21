#!/usr/bin/env python3
"""Compare two player versions: every deck plays itself (mirror), new player vs old player.

Usage: bench.py [--run ./run] [--new heuristic] [--old heuristic-v1] [--games 200] [--seed 1] [decks...]
Prints the new player's win rate per deck and overall, with a 95% range.
"""
import argparse, json, math, os, subprocess, tempfile
ap = argparse.ArgumentParser()
ap.add_argument("--run", default="./run"); ap.add_argument("--cdb", default="vendor/cdb"); ap.add_argument("--scripts", default="vendor/scripts")
ap.add_argument("--new", default="heuristic"); ap.add_argument("--old", default="heuristic-v1")
ap.add_argument("--games", type=int, default=200); ap.add_argument("--seed", type=int, default=1)
ap.add_argument("decks", nargs="*")
a = ap.parse_args()
decks = a.decks or sorted(f[:-4] for f in os.listdir("decks") if f.endswith(".ydk"))
tmp = tempfile.mkdtemp()
W = N = 0
env = dict(os.environ, YGOSIM_DIAG="1")
for i, d in enumerate(decks):
    p = os.path.join("decks", d + ".ydk")
    r = subprocess.run([a.run, "--cdb", a.cdb, "--scripts", a.scripts, "--deck-a", p, "--deck-b", p, "--games", str(a.games),
                        "--seed", str(a.seed * 100 + i), "--agent-a", a.new, "--agent-b", a.old, "--out", tmp],
                       capture_output=True, text=True, env=env, check=True)
    s = json.load(open(os.path.join(tmp, "summary.json")))
    w, n = s["wins_a"] + 0.5 * s["draws"], s["games_played"]
    W += w; N += n
    diag = [l for l in r.stderr.splitlines() if l.startswith("DIAG") and "attacks" in l]
    rej = " ".join(l.split("rejected ")[1].split()[0] for l in diag) if diag else ""
    print("%-16s new %5.1f%%  (errors %d, turns %.1f, rejected answers new/old: %s)" % (d, 100 * w / n, s["errors"], s["turns"]["mean"], rej), flush=True)
p = W / N; se = math.sqrt(p * (1 - p) / N)
print("OVERALL new player wins %.1f%% of %d games (95%%: %.1f-%.1f%%)" % (100 * p, N, 100 * (p - 1.96 * se), 100 * (p + 1.96 * se)))
