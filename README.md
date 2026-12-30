# YGOsim

Simulates thousands of Yu-Gi-Oh! duels between two decks to find out which deck list performs best.
Duels run on the real rules engine used by EDOPro ([edo9300/ygopro-core](https://github.com/edo9300/ygopro-core))
with the official card scripts ([ProjectIgnis/CardScripts](https://github.com/ProjectIgnis/CardScripts))
and card database ([ProjectIgnis/BabelCDB](https://github.com/ProjectIgnis/BabelCDB)).

## The interface

A web app on GitHub Pages (`site/`), at `https://paulvanderelst.github.io/ygosim/` once Pages is on.
Everything you do there is saved in this repository, and tests and training run as GitHub Actions.

- **Decks**: build decks with card search, import a text list, check against the format's banlist, duplicate, delete.
  Each deck is shown with the artwork of one of its cards; tap the image on the deck's page or in the editor to change it
  (stored as a `#cover <card id>` line in the deck file).
  Every player has their own *crate*: the decks they play with, filled by themselves with any deck, whoever made it (`decks/crate.json` for Paul,
  the relay for players with an account). It comes first on the Decks page and wherever a deck is chosen. A deck somebody else made stays in the crate as it
  was when added (`lists`), also when its maker changes or deletes it; its page then offers the new list.
  A deck can be *archived* on its page (`decks/archive.json`): it then disappears from the deck lists, the meta and the training, and can be restored at the bottom of the Decks page.
- **Card search in the deck editor**: filters for card type, attribute, monster type, Level, Rank, ATK/DEF, spell and trap type, copies allowed in the format and
  archetype, with sorting. "Only playable" (on by default) hides forbidden cards and cards released after the format.
- **Versions**: versions of one deck share a *family* (`#family` in the file: the deck's proper name, shown everywhere; the file name stays its key in results) and show together on the deck's page, whoever made them. A version has
  one name (`#variant`); the one without is the standard version. "Make my version" on any deck copies it under your name and opens the editor.
  The *Versions* tab lists them with their makers, the card differences, and their results side by side.
- **Choosing decks**: every page uses the same picture picker (`pickDecks` in `site/app.js`): search by deck, version or card
  name, filter by trained / legal, recently used decks first.
- **Play** (how am I doing?): duel the computer yourself. Pick your deck and its deck; it plays with that deck's trained player.
  The engine runs in your browser (WebAssembly, built from `web/` by the *Build browser engine* workflow);
  card scripts come from ProjectIgnis/CardScripts. "Decide for me" lets the rule-based player answer one question for you.
  Choose the computer player: **Basic** (rules + trained brain, answers at once) or **Thinks ahead** (the `search` player: tries its
  options a few turns ahead on copies of the duel, on several cores). *My results* can be shown per computer player.
  Every finished duel is saved in `results/duels.json` and shown under *My results* and on the deck's *My duels* tab.
  Several monsters Special Summoned at once: "All in Attack" / "All in Defense" answers the rest. Cards that negate a Summon or activation are not offered against your own cards (`negates` in `site/data/engine-cards.json`).
  **Players**: anybody picks a name, or registers a new one, before using the app; the same player, Paul too, can play on several devices. A device with the GitHub token starts as Paul. A duel carries its player (`p`, none = Paul) and *Play → Players* compares them. Without a token results stay on the device: *My results → Send* makes a link that adds them on a connected device.
  **Offline phone app**: install the site (iPhone: Safari → Share → Add to Home Screen; Android: Install app). It keeps
  decks, trained players, combo books, card scripts and pictures on the device (`site/sw.js`, Formats → Settings → Offline), so
  duels work without internet; duels played offline are sent to GitHub when the connection is back. Fights, training
  and saving decks need the internet and say so.
  A duel can be a single game or a match (best of 3); a single game can still become a match afterwards. Between games you
  change cards with the side deck (`sideScreen` in `site/play.js`); the computer does too, with simple rules (`TECH`, `autoSide`).
- **Tournaments** (Play > Tournament, `site/tournament.js`): direct elimination for 4 to 32 players, best of three with side decks. The other players are
  computers with random decks of the same format; their duels are played on the device (`cfg.auto` in `site/engine/worker.js`, `AUTO 1` in `web/web.cpp`)
  while you play yours. Saved after every game, so it can go on another day on the same device. Decks stay hidden and your duels are held back until the
  end; finished tournaments are kept in `results/tournaments/<id>.json`.
  The whole duel (seed, every answer, the log) also goes to `results/duels/<id>.json`; `web/replay.cpp` replays it
  natively move by move: `replay <cdb dir> <scripts dir> results/duels/<id>.json`.
  Surrendering counts as a loss; a duel you leave halfway is not counted.
- **Training** (are the computer players good?): which decks have an up-to-date trained player, which ones need training (new, or the
  list changed since), and what is training now. *Automatic training* does this every night for the decks that need it; the switch on
  the page turns that workflow on and off.
- **Meta** (how good is each deck?): tier list from computer-vs-computer tests; the tier also shows on the Decks page and on each deck. It uses the newest result of every matchup over all
  tests (rule-based player, trained); a deck's number is its average win rate over its opponents, and it is ranked once it has met half
  of the other decks. Tests run on GitHub, their progress and results show on the page; results land in `results/runs/<id>/`.
- **Speed**: the site keeps the last known decks, formats and results on the device, opens pages from them at once and refreshes in
  the background (`readSnapshot` / `refreshTree` in `site/app.js`); the deck editor always waits for the newest version.
- **Deck page**: the cards, your duels with it, its matchups and card statistics, its training, and its versions.
- **Formats**: official TCG lists 2013-10 to 2015-11 (from the YGOPro project history) and the personal list (2015-11 TCG plus the house changes from Banlist.xlsx, first player draws). Opens on the changes compared with another list, shown as card images; rules MR2 before April 2014, MR3 after, `mr3-draw` = MR3 with first player drawing. Add or edit lists: paste an EDOPro `.lflist.conf` or edit cards one by one.

### One-time setup

1. Install the workflows by pushing this repository (Actions must be enabled).
2. Settings → Pages → Build and deployment → Source: **GitHub Actions**. Then run the **Publish interface** workflow once
   (it also runs on every change to `site/`).
3. Create a fine-grained token (only this repository; *Contents* and *Actions*: read and write) and paste it in the
   interface's Settings (end of the Formats page). It is stored only in your browser.

## Workflows

| Workflow | What it does |
|---|---|
| Meta test (`fight.yml`) | Some decks against opponents, or all against all, shared out over up to 40 machines; commits `run.json`, `summary.json` (small, for lists) and `matchups.json` in `results/runs/<id>/` |
| Train deck | Teaches one deck's player against opponents; commits `decks/<deck>.brain.json` |
| Automatic training | Every night: starts a training for each deck that is new or whose list changed since its last one (`scripts/auto_train.py`) |
| Deck search (`deck-search.yml`) | Builds the strongest list around an archetype: several searches side by side swap cards (any legal card, other archetypes included) and keep what wins more against the best decks; the winner is compared on more games, trained and saved as `decks/<name>.*` (`scripts/deckopt.py`, starting lists in `search/<name>/`) |
| Self-play learning / Night training | The learning loop of the computer player, generation after generation on ~15 machines: it learns from its own thinking (`learn expert`, `runner/expert.h`), plays a league of its earlier best versions and of weakness hunters (`learn train`), and learns to guess hidden cards (`learn belief`, `runner/belief.h`). A new network replaces the published one (`site/engine/net.bin`) only when it clearly wins. State and history: branch `learned-player`; progress on the Training page. `learning.json`: all day or only at night, minutes, machines per role. Details: [docs/agents.md](docs/agents.md#the-learning-loop-24-dec-2026) |
| Learning loop waits (`loop-wait.yml`) | While a heavy job started by hand runs, or in the weekly window, the learning loop waits here (one machine, checks every 5 minutes) and restarts by itself (`scripts/loop_next.py`, `scripts/window.py`). All jobs: the site's Jobs page |
| Benchmark players | Mirror matches of two players on every deck, one machine per deck (to test a player change) |
| Convert decklists | `decks/*.txt` → `decks/*.ydk` on push |
| Publish interface | Builds the card data and deploys `site/` to GitHub Pages (on changes to `site/`, and weekly for new cards) |
| Build browser engine | Compiles the engine + player to WebAssembly for the Play page (`site/engine/`), on changes to `web/` or the player |

## Players

- **heuristic** (default, version 3): rules that read the engine's hint for every card selection (costs and materials
  spend the least valuable cards, searches and revives take the best, harmful effects aim at the opponent), answer
  summons, rarely stack on their own chain, name cards from the opponent's list, pick strong Xyz/Synchro. About
  10 games per second per core. Wins ~65% of mirror matches against version 1.
- **search**: thinks ahead. At every main-phase action, battle action, chain response and yes/no effect it copies the
  game (`fork`), plays each option forward 2 turns several times with the heuristic player (and the decks' brains), and
  keeps the best option (successive halving spends the budget on the promising options). Fair mode (default): in every
  copy the opponent's hidden hand and face-down cards are re-dealt at random and both decks are reshuffled, so it cannot
  see your hand, your set cards or the next draws (engine addition in `runner/engine.patch`). ~5-15 s per game. Mirror matches
  vs the trained fast player: 137 of 160 games won (85.6%), every deck above 50%.
- **heuristic-v1**, **random**: for comparison.

More in [docs/agents.md](docs/agents.md): how the players work, known limits, and the roadmap to stronger players.

| Tool | What it does |
|---|---|
| `python3 scripts/bench.py --new heuristic --old heuristic-v1` | mirror benchmark of two players, locally |
| **Benchmark players** workflow | the same on GitHub, one machine per deck (e.g. `search` vs `heuristic`) |
| **Train deck** workflow / `scripts/train.py` | learns a deck's brain by trial and error |
| `YGOSIM_DIAG=1 ./run ...` | play statistics (attack outcomes, responses, Extra Deck summons, rejected answers) |
| `YGOSIM_TRACE=game.txt YGOSIM_TRACE_GAME=3 ./run ...` | readable log of one game |

Search options: `--search-rollouts 6 --search-horizon 2 --search-options 12 --search-procs CORES --search-chains 1 --search-fair 1`.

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
git -C core apply ../../runner/engine.patch   # adds OCG_DuelResampleHidden, used by the search player
(cd core && meson setup build --buildtype=release -Db_ndebug=true && meson compile -C build)
cd ..
g++ -std=c++17 -O2 -Ivendor/core runner/run.cpp -o run -Lvendor/core/build -locgcore -lsqlite3 -lpthread \
  -Wl,-rpath,"$PWD/vendor/core/build"
./run --cdb vendor/cdb --scripts vendor/scripts --deck-a decks/scrap.ydk --deck-b decks/hero-volcanic.ydk \
  --games 1000 --out results
python3 scripts/report.py results > results/report.md
```

Options: `--games N`, `--seed S`, `--agent-a/--agent-b heuristic|search|heuristic-v1|random`, `--brain-a/--brain-b FILE`,
`--rules mr2|mr3|mr4|mr5|mr3-draw|mr5-draw`, `--threads T`, `--turn-limit N`, `--out DIR`. The runner also needs `nlohmann-json3-dev` (`apt install nlohmann-json3-dev`).
Deck A goes first in even-numbered games, so both decks go first equally often. The same seed always gives the same games.

Results measure how decks perform *with these players*, not with expert play. Decks that need long, exact combos
are underrated until the players get smarter.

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
- `runner/agent.h` – the rule-based players and brains; `runner/search.h` – the look-ahead player
- `runner/run.cpp` – plays many games in parallel and writes statistics
- `runner/engine.patch` – small engine addition (re-deal hidden cards) applied before building the engine
- `web/` – the browser build for the Play page (`web.cpp`, `build.sh`; `test_native.cpp` plays it natively for testing)
- `site/` – the web interface (plain HTML/JS, no build step); `site/play.js` + `site/engine/` – the Play page
- `decks/` – `<deck>.txt` (readable list), `<deck>.ydk` (built from it), `<deck>.brain.json` (trained player)
- `formats/` – formats and banlists; `results/runs/` – fights; `docs/agents.md` – how the players work and the roadmap
- `scripts/fight_plan.py`, `scripts/fight_collect.py` – matchups for a fight, and merging their results
- `scripts/train.py` – trains a deck's brain; `scripts/bench.py` – mirror benchmark of two players
- `scripts/build_site_data.py` – card data for the interface and the Play page
- `scripts/txt2ydk.py` – text decklist → `.ydk`
- `scripts/deckopt.py` – deck search; `search/<name>/` – its starting lists and extra cards; `results/deck-search/<name>/` – what it found
- `scripts/card_dates.py` – first TCG release date of every card (`formats/card-dates.json`, from the YGOJSON data) to keep newer cards out of a format
- `scripts/report.py` – `summary.json` → markdown report
