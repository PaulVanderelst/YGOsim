# Players (agents): how they work and how to make them stronger

## The players today

| Player | How it decides | Speed | Use it for |
|---|---|---|---|
| `random` | any legal move | very fast | baseline only |
| `heuristic-v1` | first rule set | very fast | comparison |
| `heuristic` (v2) | rules that read the engine's hint for every selection (cost / search / removal / material), answer summons, don't stack on their own chains, name cards from the opponent's list, pick strong Xyz/Synchro | ~10 games/s per core | fights, training, play-outs |
| `heuristic` + brain | the same rules with per-deck learned values (`decks/<deck>.brain.json`) | same | fights with "use trained players" |
| `search` (fair) | at every main-phase action, battle action, chain response and yes/no effect it copies the game (`fork`), plays each option forward a few turns several times with `heuristic` + brains on both sides, and keeps the option with the best average result | ~0.1 games/s on 2 cores | the strongest play; challenges; checking what the rules get wrong. Mirror matches vs `heuristic`, fair mode: **112 of 128 games (87.5%) over 14 decks** - see the table below |

Search vs heuristic, same deck on both sides, fair mode (21 Dec 2026):

| Deck | Search wins | Deck | Search wins |
|---|---|---|---|
| Hand-Worm | 12-0 | HAT | 8-0 |
| Shaddoll | 12-0 / 8-0 | Satellarknight | 8-0 |
| Zombie-Gogogo | 9-3 | Burning Abyss | 8-0 |
| Nekroz | 9-3 / 5-3 | Dragon Rulers | 7-1 |
| Mermail | 8-0 | Bujin | 7-1 |
| Fire Fist | 6-2 | Qliphort | 5-3 |

Against the *trained* fast players (both sides with the deck's brain, GitHub, 10 games per deck): search wins
137 of 160 (85.6%, 95% range 80-91%) and every deck is above 50%: Burning Abyss, Hero-Volcanic, Satellarknight, Scrap,
Shaddoll 10-0; Hand-Worm, HAT, Mermail, Zombie-Gogogo 9-1; Bujin, Dragon Rulers, Geargia 8-2; Fire Fist, Hyperion,
Qliphort 7-3; Nekroz 6-4.

Rule improvements found by reading where search disagrees with the rules (each kept only if the mirror benchmark
against v1 improved): play "cannot Special Summon this turn" cards last, use board wipes only when the opponent loses
more, attack before setting Spells/Traps (v2 vs v1: 65.1% -> 67.6%). Tried and dropped: springing Traps less in our own
Main Phase (no gain).

Mirror-match results (same deck on both sides, only the player differs) are the only fair way to compare players:
`python3 scripts/bench.py --new heuristic --old heuristic-v1 --games 300` locally, or the **Benchmark players**
workflow on GitHub (one machine per deck).

## How a brain is learned

`scripts/train.py` changes 1-3 values (per card: play eagerness, chain eagerness, search preference, protection; global:
attack margin, response rates, set threshold), replays **the same games** with the old and new brain against all
opponents, keeps the change only if it wins more on two different sets of games, and at the end checks on fresh games
that the new brain is not worse. Every deck has its own brain; opponents use theirs.

### Training session of 21 Dec 2026

16 decks trained in parallel on GitHub (2.5-3 h each, against all other decks). Validation on fresh games, brain vs
default player:

| Deck | Before | After | Deck | Before | After |
|---|---|---|---|---|---|
| Geargia | 40.1% | 51.2% | Satellarknight | 56.0% | 60.9% |
| Nekroz | 16.4% | 25.9% | Qliphort | 62.0% | 65.4% |
| Scrap | 26.6% | 34.3% | Bujin | 65.5% | 68.1% |
| Hand-Worm | 65.5% | 72.5% | Mermail | 61.4% | 63.9% |
| Zombie-Gogogo | 61.9% | 68.0% | HAT | 62.0% | 64.3% |
| Fire Fist | 52.0% | 54.2% | Burning Abyss | 30.0% | 31.9% |
| Hero-Volcanic | 48.0% | 49.9% | Dragon Rulers | 54.1% | 55.4% |
| Shaddoll | 55.6% | 56.8% | Hyperion-Agents | 58.4% | 56.1% (not saved) |

Brains rediscovered several of search's lessons on their own (Geargia: Pot of Duality much later; HAT and Burning
Abyss: no traps on their own turn, no stacking on their own chain) and most became more aggressive (battle eagerness
x2-4). Round robin of all 16 decks before vs after (results/runs): Geargia +8.8, Nekroz +6.3, Scrap +6.1 points; the
average is 50% by construction, so decks that learned less than their opponents went down.

## Known limits

1. **Look-ahead and hidden cards.** In each copied game both decks are reshuffled (future draws unknown) and, in fair
   mode (default), the opponent's hidden hand is re-dealt at random from their hand + deck by a small addition to the
   engine (`runner/engine.patch`, function `OCG_DuelResampleHidden`). The look-ahead therefore reasons about what the
   opponent *could* hold. Face-down cards on the opponent's field are swapped too (with a random card of the same kind
   from their deck, keeping the zone's "set this turn" status), so the look-ahead knows only what a human would know,
   apart from information a human would remember from earlier in the game (cards seen and returned to the deck).
   `--search-fair 0` turns re-dealing off (stronger but peeks; only for experiments).
2. Rules and brains don't plan combos; search plans only as far as its horizon (2 turns by default) and only as well as
   the play-out player plays.
3. The position score used when a play-out stops early is hand-written (life points, cards, ATK on the field).

## Roadmap: making players better, cheaply and reliably

In order of value for effort:

1. **Smarter guesses of hidden cards.** Hands and face-down cards are already re-dealt at random in every play-out
   (fair mode). Next: weight the guesses by what is likely (cards seen earlier in the game, what that deck usually sets),
   as a strong human does, instead of uniformly.
2. **Learned position score.** Every game already produces positions and a final result. Log a few million
   positions (life points, cards per zone, monster stats, turn) from fights on GitHub Actions, fit a small model
   (gradient boosting or a tiny neural network) that predicts the winner, and use it in place of the hand-written score.
   Shorter play-outs become accurate, so search gets both faster and stronger.
3. **Distil search into the fast player (expert iteration).** Run `search` games, record its choices, and train the
   fast player to imitate them. The fast player improves, which makes play-outs better, which makes search better: the
   AlphaZero loop, at a scale that fits free GitHub machines.
   *Tested 21 Dec 2026* (`scripts/distill.py`, since removed – see git history; Hand-Worm, 12 search games): turning search's choices into one value per
   card made the fast player **worse** (53.7% -> 37.7%; card-vs-card choices only: 53.7% -> 44.0%, 300 validation games),
   and the safety check refused to save it. Search's choices depend on the situation (board, hand, phase), so the
   imitation needs a situation-aware model: features of the position + the option, e.g. a small gradient-boosted model
   or linear policy trained on thousands of logged decisions (`YGOSIM_SEARCH_LOG` already records them).
4. **Training league.** Train each deck against a pool of opponents with *different* brains (older and newer), not just
   the current ones, so a brain cannot over-fit one opponent's habits.
5. **Neural policy (long term).** A network that reads the board and the engine's question and outputs an answer, trained
   by self-play with search as the teacher. Needs a GPU and days of training; the logged games from 2 and 3 are the
   starting data set.
6. **Always-on quality gate.** Run the Benchmark workflow on every change to `runner/`; accept a change only if the new
   player wins significantly more than 50 % of mirror matches across all decks.

## Challenging the agent

The **Play** page of the site runs the engine in your browser (WebAssembly, `web/`) and lets you duel the
`heuristic` player with the opponent deck's brain. The `search` player is not available there yet: it copies the game
with `fork()`, which browsers don't have. Ways to bring it to the Play page, cheapest first: a duel-copy function in
the engine (replay the game's answers into a fresh duel to make a copy), or a small server that runs the native
player and answers the page's questions.

The fair look-ahead already hides your hand and face-down cards from the agent.
