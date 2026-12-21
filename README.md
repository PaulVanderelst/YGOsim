# YGOsim

Simulates thousands of Yu-Gi-Oh! duels between two decks to find out which deck list performs best.
Duels run on the real rules engine used by EDOPro ([edo9300/ygopro-core](https://github.com/edo9300/ygopro-core))
with the official card scripts ([ProjectIgnis/CardScripts](https://github.com/ProjectIgnis/CardScripts))
and card database ([ProjectIgnis/BabelCDB](https://github.com/ProjectIgnis/BabelCDB)).

## The interface

A web app on GitHub Pages (`site/`), at `https://paulvanderelst.github.io/ygosim/` once Pages is on.
Everything you do there is saved in this repository, and fights and training run as GitHub Actions.

- **Decks**: build decks with card search, import a text list, check against the format's banlist, duplicate, delete.
- **Fight**: *gauntlet* (one or more decks against a chosen set of opponents) or *round robin* (everyone vs everyone).
  Each matchup runs on its own GitHub machine in parallel; results land in `results/runs/<id>/`.
- **Results**: running jobs, finished fights, ranking and matchup table, and per deck: win rate going first/second,
  game length, how games end, and per-card statistics.
- **Deck page**: all fights of a deck, its card statistics, what its trained player learned, and a button to train it.
- **Formats**: official TCG lists 2013-10 to 2015-11 (from the YGOPro project history) and the personal list (2015-11 TCG plus the house changes from Banlist.xlsx, first player draws). Opens on the changes compared with another list, shown as card images; rules MR2 before April 2014, MR3 after, `mr3-draw` = MR3 with first player drawing. Add or edit lists: paste an EDOPro `.lflist.conf` or edit cards one by one.

### One-time setup

1. Install the workflows by pushing this repository (Actions must be enabled).
2. Settings → Pages → Build and deployment → Source: **GitHub Actions**. Then run the **Publish interface** workflow once
   (it also runs on every change to `site/`).
3. Create a fine-grained token (only this repository; *Contents* and *Actions*: read and write) and paste it in the
   interface's Settings page. It is stored only in your browser.

## Workflows

| Workflow | What it does |
|---|---|
| Fight | Gauntlet or round robin; commits `results/runs/<id>/run.json` and one file per matchup |
| Train deck | Teaches one deck's player against opponents; commits `decks/<deck>.brain.json` |
| Play games | One matchup, report in the run summary (results as an artifact, not committed) |
| Convert decklists | `decks/*.txt` → `decks/*.ydk` on push |
| Publish interface | Builds the card list and deploys `site/` to GitHub Pages |

## Players

- **heuristic** (default, version 2): uses the engine's hint for every card selection (costs and materials spend the
  least valuable cards, searches and revives take the best, harmful effects aim at the opponent), answers summons with
  Bottomless/Warning/Torrential-type cards, rarely stacks on its own chain, names cards from the opponent's decklist,
  prefers stronger Xyz/Synchro summons, attacks only when the fight is won or the attack is direct.
  Wins about 65% of mirror matches against version 1.
- **heuristic-v1**: the first rule-based player, kept for comparison.
- **random**: any legal move.

`python3 scripts/bench.py --games 300` plays every deck against itself, new player vs old, to check that a change to
the player really helps. `YGOSIM_DIAG=1 ./run ...` prints play statistics (attack outcomes, responses used, Extra Deck
summons, rejected answers); `YGOSIM_TRACE=game.txt YGOSIM_TRACE_GAME=3 ./run ...` writes a readable log of one game.

## Trained players (brains)

`scripts/train.py` changes a few values at a time (how eagerly the deck plays, chains, searches and protects each card,
plus attack margin and how often it responds), replays the same games with the old and new values, and keeps a change
only when it wins more on two different sets of games. At the end it checks old vs new on fresh games and refuses to
save a brain that got worse. Opponents use their own brains when they have one. The result is
`decks/<deck>.brain.json`, which the Fight workflow uses when "use trained players" is on.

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

Options: `--games N`, `--seed S`, `--agent-a/--agent-b random|heuristic`, `--brain-a/--brain-b FILE`, `--rules mr2|mr3|mr4|mr5`,
`--threads T`, `--turn-limit N`, `--out DIR`. The runner also needs `nlohmann-json3-dev` (`apt install nlohmann-json3-dev`).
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
- `site/` – the web interface (plain HTML/JS, no build step)
- `formats/` – formats and banlists
- `scripts/fight_plan.py`, `scripts/fight_collect.py` – matchups for a fight, and merging their results
- `scripts/train.py` – trains a deck's brain
- `scripts/build_site_data.py` – card list for the interface
- `scripts/txt2ydk.py` – text decklist → `.ydk`
- `scripts/report.py` – `summary.json` → markdown report
