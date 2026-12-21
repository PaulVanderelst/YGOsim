# YGOsim

Simulates thousands of Yu-Gi-Oh! duels between two decks to find out which deck list performs best.
Duels run on the real rules engine used by EDOPro ([edo9300/ygopro-core](https://github.com/edo9300/ygopro-core))
with the official card scripts ([ProjectIgnis/CardScripts](https://github.com/ProjectIgnis/CardScripts))
and card database ([ProjectIgnis/BabelCDB](https://github.com/ProjectIgnis/BabelCDB)).

## Running a match on GitHub

1. Add a decklist as text in `decks/`, e.g. `decks/my-deck.txt`:
   ```
   # main
   3 Scrap Golem
   2 Call of the Haunted
   # extra
   1 Scrap Dragon
   ```
   The **Convert decklists** workflow runs on push and writes `decks/my-deck.ydk` (it reports unknown card names).
2. Actions → **Play games** → Run workflow. Choose the two decks, number of games, players and seed.
3. The run summary shows the report. The full results (`summary.json`, `games.csv`, `games.jsonl`, `report.md`)
   are attached to the run as an artifact.

## Running locally

```bash
mkdir -p vendor && cd vendor
git clone --depth 1 --recurse-submodules https://github.com/edo9300/ygopro-core core
git clone --depth 1 https://github.com/ProjectIgnis/CardScripts scripts
git clone --depth 1 https://github.com/ProjectIgnis/BabelCDB cdb
(cd core && meson setup build && meson compile -C build)
cd ..
g++ -std=c++17 -O2 -Ivendor/core runner/run.cpp -o run -Lvendor/core/build -locgcore -lsqlite3 -lpthread \
  -Wl,-rpath,"$PWD/vendor/core/build"
./run --cdb vendor/cdb --scripts vendor/scripts --deck-a decks/scrap.ydk --deck-b decks/hero-volcanic.ydk \
  --games 1000 --out results
python3 scripts/report.py results > results/report.md
```

Options: `--games N`, `--seed S`, `--agent-a/--agent-b random|heuristic`, `--threads T`, `--turn-limit N`, `--out DIR`.
Deck A goes first in even-numbered games, so both decks go first equally often. The same seed always gives the same games.

## Players

- **heuristic** (default): summons and uses effects before moving on, sets weak monsters, attacks only when the attack
  wins the fight or goes direct, targets the opponent's strongest cards with removal, pays costs with its weakest cards,
  and keeps traps mostly for answering the opponent. Against the random player it wins about 90% of mirror matches.
- **random**: picks any legal move. Useful as a baseline.

Results measure how decks perform *with this player*, not with expert play. Decks that need long, exact combos
are underrated until the player gets smarter.

## What gets measured (`summary.json`)

- Wins, draws, win rate with a 95% confidence interval, win rate going first and second.
- Game length: mean, median, 10th/90th percentile, histogram; average length when each deck wins.
- How games end: life points, deck out, card effects (Exodia etc.), turn limit.
- Per card, for each deck:
  - **drawn in**: games where the card reached the hand (opening hand, draws, searches);
    win rate when drawn and when not drawn
  - **used in / times used**: summoned, set, or effect activated; average turn of first use
  - **win rate used / not used** and **impact** (the difference). Impact shows association, not cause:
    a card that is only played when already winning also scores high. Compare impact across many games and decks.
  - **final blows**: how often the card dealt the last damage in a win (approximate)

`games.csv` has one line per game; `games.jsonl` adds the cards each side drew and used, for building an interface.

## Layout

- `runner/common.h` – card database, scripts, decks, duel setup, board queries
- `runner/agent.h` – the players
- `runner/run.cpp` – plays many games in parallel and writes statistics
- `runner/smoke.cpp` – prints the first engine messages of one duel (debugging)
- `scripts/txt2ydk.py` – text decklist → `.ydk`
- `scripts/report.py` – `summary.json` → markdown report
