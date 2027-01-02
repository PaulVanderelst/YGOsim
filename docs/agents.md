# Players (agents): how they work and how to make them stronger

## The players today

| Player | How it decides | Speed | Use it for |
|---|---|---|---|
| `random` | any legal move | very fast | baseline only |
| `heuristic-v1` | first rule set | very fast | comparison |
| `heuristic` (v3) | rules that read the engine's hint for every selection (cost / search / removal / material), answer summons, don't stack on their own chains, name cards from the opponent's list, pick strong Xyz/Synchro | ~10 games/s per core | fights, training, play-outs |
| `heuristic` + brain | the same rules with per-deck learned values (`decks/<deck>.brain.json`) | same | fights with "use trained players" |
| `net` + brain | the learned player: a small neural network (`runner/net.h`) that sees the whole situation and scores every option; trained by self-play, see the last section | ~8 games/s per core | the default opponent on the Play page |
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

### Thinking ahead in the browser

The Play page offers the same look-ahead (`runner/search.h`) as the opponent. A browser cannot `fork()`, so a copy of the
duel is a copy of the engine's memory (`site/engine/worker.js`): save it, play an option out, put it back. Up to 3 helper
workers get the same memory and do play-outs at the same time. Budget: 6 play-outs per option, at most about 6 seconds per
decision. The play-outs let you play with your deck's brain and deal your hidden cards at random (fair mode).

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

## Version 3 (22 Dec 2026): why Burning Abyss was so weak

Burning Abyss won 24% against ten strong decks. Reading its games showed the player, not only the list, was the problem:
Xyz monsters were chosen by ATK, so it made Ghostrick Alucard (1800) and left Dante (1000 / 2500) in the Extra Deck; Dante was
summoned in defense and never attacked. New general rules:

- a monster is worth the higher of its ATK and DEF when choosing what to Special Summon;
- monster effects in the hand come before setting Spells/Traps (Burning Abyss can only leave the hand without them);
- monsters with an effect when Normal Summoned (Tour Guide) are summoned, not set;
- Dante mills as many cards as allowed while the Deck lasts and is summoned in attack position when it can attack;
- fewer random choices (8% instead of 25% of Main Phase decisions).

Together with an Extra Deck that only holds monsters the deck can make: 24% -> 42% against the same ten decks. Mirror matches of the
new against the previous rules, trained players, all 26 decks: 55% (1,850 games). Raise `PLAYER` in `scripts/decksig.py` and
`site/app.js` when the rules change this much: every deck then trains again.

### Scrap (22 Dec 2026, evening)

Both Scrap lists win about 22-23% against eight strong decks. Mistakes found by reading games, and what fixing them brought:

- Scrap Raptor's search was **always declined**: for optional triggers the engine doesn't name the effect it asks about, so the targeting
  rule took it for the card's other effect ("destroy a monster you control"). Cards that also search or draw are now accepted.
- Scraps were destroyed before Scrap Factory was on the field. Spells that pay when our monsters are destroyed (Scrap Factory, Supply
  Squad), and Terraforming, now come first: about +5 points for Scrap Raptor. The broad version (every Field/Continuous Spell and every
  search first) was *worse* for other decks (45.6% in mirrors, 700 games) and was dropped.
- No Tribute Summon when the tributed monster is about as good; good optional effects are no longer declined at random (10-30% before).
  Mirrors over 14 other decks: 54.0% against 51.1% for the same games without the change.
- Tried without gain, dropped: Synchro/Xyz before using up its materials, fetching the missing Tuner or non-Tuner, destroying "floaters" first.

### Free gains, and the Yang Zing + Scrap deck (22 Dec 2026, night)

Reading games of a new Yang Zing + Scrap deck showed four mistakes, now rules (`g_floats`, `g_trades_own` in `runner/common.h`):

- when several "when destroyed" effects trigger together, the engine asks for a chain, and they were accepted only 10-25% of the time.
  Cards that pay when destroyed / sent to the GY (Special Summon, add, draw) are now taken;
- Scrap Dragon no longer destroys itself as the price, and our cheapest price is a monster that replaces itself;
- Scrap Golem always summons to our own field (it was random).

Same deck and trained player on both sides, new against old rules, 28 decks, 5,600 games: 50.8% against 49.9% for the same games
without the rules; Shaddoll +8, Burning Abyss +5, no deck clearly worse. The new deck itself: 81% -> 90%.
`--agent-b heuristic-nofloat` plays without these rules, to measure them again.

How the list was found: ~1,950 random lists (156,000 games against 16 trained decks) in three rounds, a linear model of the win rate
per copy of each card, each round sampling around the best cards of the last (average 49% -> 69% -> 83%); then swaps with 1,100-1,700
games each. Fresh games, untrained player: 89.4% of 2,800 against all 28 trained decks (scrap 36.5%, scrap-raptor 38.3%, both
trained). Against `search` opponents: 52 of 72 with the fast player, 11 of 12 with `search` on both sides.

## Known limits

1. **Look-ahead and hidden cards.** In each copied game both decks are reshuffled (future draws unknown) and, in fair
   mode (default), the opponent's hidden hand is re-dealt at random from their hand + deck by a small addition to the
   engine (`runner/engine.patch`, function `OCG_DuelResampleHidden`). The look-ahead therefore reasons about what the
   opponent *could* hold. Face-down cards on the opponent's field are swapped too (with a random card of the same kind
   from their deck, keeping the zone's "set this turn" status), so the look-ahead knows only what a human would know,
   apart from information a human would remember from earlier in the game (cards seen and returned to the deck).
   `--search-fair 0` turns re-dealing off (stronger but peeks; only for experiments).
   **Bug fixed 30 Dec 2026: every look-ahead before that date was too pessimistic.** The re-deal moved cards between hand, deck and field without moving
   the registration of their effects. Same positions (107-117, 16 play-outs each, network on both sides, to the end of the duel): the player to move won
   34% with the re-deal, 49% without it; after the fix 48%. Worst in the first turns (21% instead of 50%). It touched everything that thinks with hidden
   cards: the search player on the Play page, the lessons (expert), Claude's computer, the truth test, duels with `search`. Measurements of those
   from before 30 Dec (search against network, lessons, Claude's computer, truth test) should be repeated before building on them.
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

## Targeting and Pendulum (22 Dec 2026)

**Targeting.** The player read selection hints ("destroy", "add to hand"...), but some effects only say "select a
face-up card" (Fiendish Chain), so it could activate such a card when the only legal target was its own monster.
Now each card's text is read once (`classify_target` in `runner/common.h`, same rules in `scripts/cardtext.py`):
which side its targeting effect should hit (+1 the opponent's cards for negate/destroy/banish..., -1 your own for
gains/revive/protect, "two-sided" for cards like Forbidden Lance), and where (monster, Spell/Trap, any card, GY).
The player then
- doesn't activate a targeting effect when the side it should hit has nothing to target,
- aims unclear selections at that side, and plays two-sided cards by the moment (protect our monster when
  answering the opponent's card, otherwise weaken theirs),
- checks the effect actually used (the engine names it: "Special Summon", "Destroy target"...), so a card whose
  *second* effect targets (Artifact Sanctum) isn't blocked.

Each fight's `summary.json` now counts `misplays.self_targets_a/b`: own cards hit by own harmful targeting effects
(approximate: decks like Scrap destroy their own cards on purpose).

Measured in mirror matches (each deck against itself with the rule off for all its targeting cards, 200 games):
**2731 / 5200 wins (52.5%)**, own-card hits down from about 100-300 to 0-15 per 200 games for most decks; clear gains for
Fire Fist (133-67), Shaddoll (115-85), Six Samurai (116-84), Volcanic Control (115-85), Satellarknight (115-85); no deck
clearly worse. Two lessons from the first, cruder version: some own-card plays are *good* (HAT: Artifact Sanctum,
Mystical Space Typhoon on its own Artifacts), and the engine's card count returns 0 for combined locations
("monster + spell/trap zone"), which `count_cards` now handles.

**Learning the exceptions.** Each card in a brain has an `aim` value (+1 / -1 / 0, missing = from the text).
Training tries other values like any other change and keeps one only if the deck wins more on the same games.
Why a value is needed: training only sees the win rate. A misplay that happens in some games and costs a few of
them moves the win rate by a few percent, which a 40-game comparison can't see, and lowering "play" for the whole
card would also remove its good uses. A dedicated value changes exactly that behaviour in every game at once, so the
paired comparison can detect it.

**Pendulum.** The player now places two Pendulum Scales when they leave room for monsters in hand (instead of
Normal Summoning its Pendulum monsters), always takes the Pendulum Summon, and summons as many monsters as allowed
(the one-at-a-time selection used to stop after one). Qliphort vs Bujin, Shaddoll, Fire Fist, Nekroz, HAT:
605 → 632 / 1000.

## Combo book and weakness check (22 Dec 2026)

A brain holds numbers per card, which can't express *order* ("search with Scout, set scales, then Pendulum
Summon"). Two dedicated trainings (workflow **Learn combos / find weaknesses**, buttons on a deck's Training tab)
add that:

**Combo learning** → `decks/<deck>.book.json`
- *Lines*: the look-ahead player plays the deck for ~45 minutes. Every own turn is recorded (`YGOSIM_LINES`):
  its main-phase actions (action, card, effect, where the card was) and how much the position improved (the
  look-ahead player's position score). Turns that improved the position clearly more than the fast player's
  average turn become lines. The fast player starts a line at the beginning of a turn when every card of it is
  where the line needs it (a card in hand may be missing only if an earlier step searches the deck), then follows
  it step by step, always taking the next step, and falls back to its rules when a step isn't possible.
- *Order* ("statistics of A before B"): from ~1000 fast games, card pairs used in both orders in at least 12
  turns each, where one order improved the position clearly more (t ≥ 2.5): the other order is avoided.
- *Test*: the book (lines + order, lines only, order only) plays mirror matches against the same deck without
  it; the best variant is confirmed on other games and kept only if it wins both times. Lines found in later
  sessions are added to the earlier ones.

**Weakness check** → `"weakness"` in the same file
- The fast player plays (`--agent-a audit`), and before each of its decisions the look-ahead player scores every
  option. A choice that scores ≥ 0.05 worse than the best one is a mistake (`YGOSIM_AUDIT`).
- The report groups them ("Activate X → better: Normal Summon Y, 7×, −0.12") by cost (count × gap).
- The next normal training changes the cards named in the report half of the time, so it works on what's wrong.

Bad play is detected in three ways now: the misplay counter in every fight (own cards hit by own harmful effects),
the weakness check (choices the look-ahead player judges clearly worse), and the tests that only keep a change
when it wins more on the same games.

## Why Nekroz was so bad (23 Dec 2026)

Nekroz won about 11% against ten strong decks. Reading its games showed two causes, about equally important:

**Play** (fixed for every deck, rules in `HeuristicAgent`, each with a number so it can be measured alone: agent `heuristic-r<sum>`,
`heuristic-r0` = the player before):

| Rule | What was wrong |
|---|---|
| 1 `R_RITUAL` | Ritual Spells were *set* 498 times in 722 turns and activated 147 times. Now never set, played as soon as a summon works; searches fetch the missing half; Ritual Monsters aren't discarded for their effect while they complete a summon; Nekroz of Trishula waits until its effect has something to banish; Gungnir's protection only as an answer |
| 2 `R_SUM` | tributes / materials whose Levels add up were picked at random: now the cheapest combination |
| 4 `R_RELEASE` | "Tribute" selections weren't seen as a cost (from hand it gave up the *strongest* monster) |
| 8 `R_DUPLICATE` | searches took a second copy of a card already in hand |
| 16 `R_NOBLUFF` | Normal Spells were set as if they were Traps |
| 32 `R_TRADE` | Valkyrus tributed itself to draw one card |
| 64 `R_STACK` | a second Spell/Trap was added to our own chain |

**List**: 7 Ritual Spells but nothing to tribute, and about 16 Traps and removal cards: about 90% of turns ended with a Ritual Spell stuck in
hand. The new list has 6 searchers, 6 "Nekroz" monsters that pay when tributed and 3 Herald of the Arc Light.

| Ten strong opponents, trained | old list | new list |
|---|---|---|
| player before | ~11-12% | 33.5% |
| player now | ~13-17% | 51% |

(300-400 games each, +/- 5 points.) All other decks, same opponents, 160 games each: average 47.2% -> 48.3%, no clear loser.

`python3 scripts/deadcards.py` runs the same check on every deck: cards that are drawn but not used.

## Naturia rebuilt, and is Naturia Bamboo Shoot worth playing? (23 Dec 2026)

New rules for the player:
- **Naturia Bamboo Shoot** is Tribute Summoned with a small "Naturia" monster (then the opponent can't activate Spells/Traps). Before, it was
  set face-down or tributed for with any monster, so no earlier deck search could judge the card.
- **"Negate the Summon" cards** (Solemn Warning, Solemn Judgment, ...) are no longer used on the player's own Summons, and Torrential Tribute
  only if the opponent loses more monsters. In 40 traced games the Zombie player negated its own monster 8 times; now never.
- Cards that say "sent **from the field** to the GY" (Naturia Cliff) count as monsters that replace themselves, and are tributed first.

How the list was found: 954 random lists (76,320 games, rule-based player), then swaps and a run-off with the learned player on both sides.

| Learned player on both sides, fresh seeds, 50+ games per deck | win rate |
|---|---|
| old list, 27 decks | about 42% |
| new list, same 27 decks | about 80% |
| new list, all 31 other decks | about 79% |

(+/- 2.5 points. For the old list, Infernoid, Lightsworn Rulers and both Quickdraw decks ran out of time and are left out.) Worst matchups
of the new list: Yang Zing Scrap about 45%, Infernoid 50%, Madolche Speedroid 57%, Lightsworn Rulers 60% (50 games each, 100 for the first).
Against the look-ahead player with the network: 33 of 48 (six strong decks).

**Bamboo Shoot: no.** Swapped into the nearly final list (2,160 games each, +/- 2): 0 copies 78.8%, 1 copy 79.3%, 2 copies 77.2%, 3 copies 74.7%.
In the run-off (3,840 games each, +/- 1.3) the list without it had 80.0%, the two versions with one copy 78.8% and 79.0%. Final check (33 pairings, 1,650 games each):
0 copies 77.8%, 1 copy 76.8%, 3 copies 71.8%. It is dead without a
"Naturia" monster to tribute. In a list with only Naturia and no Yang Zing, 3 copies gave about +3 points with the learned player
(864 games each, so not certain), but that list is about 6 points weaker overall.

## The learned player: self-play (23 Dec 2026)

**Why.** A brain holds a few numbers per card ("how eager to play Mystical Space Typhoon"). It can't say "good now, bad then", so
thousands of games couldn't teach it that, and mistakes had to be fixed one rule at a time. The learned player can.

**What it sees**: the cards in every zone it may know (own hand, field, GY, banished, Extra Deck, what is left in the Deck; the opponent's
visible cards, GY, and decklist, so it can learn matchup choices), the open chain, life points, card counts, ATK totals, phase, who
summoned or attacks. The opponent's hand and face-down cards are hidden. **What it decides**: main phase, battle, attack targets, chains,
optional effects, card selections (targets, searches, costs), positions. Level sums, tributes, zones and names stay with the rules.

**How it learns** (`runner/learn.cpp`, PPO): it starts as an exact copy of the rule-based player. In every game it sometimes tries
something else. A second output predicts the chance to win; a decision after which that chance went up more than expected becomes more
likely, one after which it dropped becomes less likely. Card advantage, tempo and life points are not hand-weighted: the prediction learns
what they are worth in each situation. Opponents: itself 60-75%, the rules 25%, earlier versions 15% (so it doesn't forget).

Settings that mattered: short credit (`--lambda 0.8`) and no entropy bonus: 54.0% after 6,656 games, against 47.9% with 0.95 and
50.2% with 0.95 plus an entropy bonus (14,300 games); 792 test games each.

**Results** (same deck on both sides, against the trained rule-based player):

| Self-play games | Win rate |
|---|---|
| 0 | 50.0% (identical by construction) |
| 6,656 | 54.0% (792 games) |
| about 20,000 | 64.8% (792 games) |

Browser engine: 176 of 240 with the network, 110 of 240 without (HAT, Madolche Ghostrick, Zombie).

**At scale**: workflow *Self-play learning*. One run = one generation: 14 machines start from the same network, play and learn 25 minutes,
their networks are averaged, measured (against the rules, and against the best network so far), and the next generation starts. State:
branch `learned-player` (`history.json` has the win rate of every generation and deck). `site/engine/net.bin` is replaced only when the
new network wins clearly more than half against it. To go on learning: Actions -> Self-play learning -> Run workflow.
New decks work at once (cards start from their printed properties) and get better with the next generations.

**With look-ahead**: with `--net FILE`, `search` plays its trial moves with the network and lets it judge the final position.

**Speed (23 Dec, evening).** Two changes in the engine (`runner/engine.patch`): Lua's memory cleanup ran for every card group and took 85% of
the time (408 games: 111 s -> 20 s, same results); and looking for Synchro/Xyz materials on a full board could take hours, which froze
3-10 games per machine and generation: a script now stops after a fixed number of steps (counted, not timed, so duels stay repeatable).

**Night plan.** See the last section.

Not measured yet: strength against people. Meta tests, deck search and brain training still use the rule-based player.

## Audit of the learned player (23 Dec 2026, night)

`./learn audit --in NET --games N` lets the network and the old rules play the same games against the rule-based player and counts questionable
plays from the questions and answers. Generation 6, 3,400 games each:

| | network | old rules |
|---|---|---|
| games won | 75.4% | 50.9% |
| winning attack possible, not made | 0 of 3,471 | 0 of 1,974 |
| winning battle not fought | 0 of 7,180 | 11 of 6,016 |
| Mystical Space Typhoon on our own card | 22 of 1,142 | 0 of 1,314 |
| Breakthrough Skill from the GY, no monster of ours on the field | 47 of 371 | 377 of 939 |
| Abyss Dweller summoned | 0 of 2,600 games | 38 of 2,600 |
| Crimson Blader summoned | 3 of 1,200 games | 79 of 1,200 |
| turn ended with a card in hand it could activate | 0.73 per game | 0.24 per game (not always a mistake) |

Two real problems, both general:

- **Endless loops.** Lyla's effect was used 1,050 times in one duel. The duel was stopped by the clock and counted as a draw, so stalling paid for the
  side that was losing. Now the network sees how often a card's effect was used this turn (inputs 78-79), more than 8 uses per turn are not
  offered, and running out the clock loses. Harmful targetings per game: 10.7 -> 2.3.
- **Options written off for good.** With nothing pushing it to try, the network stopped summoning Abyss Dweller at all, so it could never learn the
  matchups where it wins. In training it now picks a random Extra Deck monster in 8% of such choices, and any random option in 0.5%.
  Trained locally for 2,048 games this changed neither strength nor the counts; a GitHub generation has ~100x more games. To check: run the audit again.

## Generations 9-10 collapsed, and what changed (24 Dec 2026)

The random tries above ruined the network: 77.7% -> 69.8% -> 32.8% against the rules. When a try went badly, training pushed down an option that
was already almost never played; that push has no natural end, and the output weights grew by half. The Play page never got these
networks (publishing asks for a clear win against the best one). Now:

- back to generation 8; tries are off by default (`--explore-extra`), and a bad try of an option below 2% no longer pushes it down. With that,
  9,728 local games no longer collapse, but Abyss Dweller still wasn't summoned (0 of 1,080 games): **matchup choices are still unsolved**;
- a generation that wins less than 45% against the best network is discarded and the next one starts from the best (`discarded` in the history).

**Wider view** (file format YGN3; older networks load, new inputs start without effect: 77.5% against 77.8% on the same 408 games before any
training): Xyz materials on each monster and side, cards known to be in the opponent's hand (searched or returned), and the choice of
tributes. Still with the rules: Level sums, zones, names.

**Plateau.** Generations 5-8 and 11 are all at 78-79% against the rules. Single machines no longer improve at the current step size (47.9% against
their start after 9,728 games, +/- 3.4). From here on even machines use a smaller learning step (0.0003 instead of 0.0008) to compare.

## "Thinks ahead" with the learned player (24 Dec 2026)

With the stronger network the old look-ahead no longer helped: it spent about 6 noisy play-outs on every option, also on those the network knows
are bad, and then followed the noise. Now only options the network finds at least 3% plausible are tried (`--search-minprob`), which
makes a game about 5-7x faster at the same number of play-outs, and the time goes into more play-outs per real candidate.

Against the network alone (generation 16, same deck, six decks, 84 games each, +/- 11):

| | 6 play-outs | 20 play-outs |
|---|---|---|
| 1 turn ahead | 53.6% (2.2 s/game) | **59.5%** (8.2 s/game), new default |
| 2 turns ahead | 50.0% (3.1 s/game) | 57.1% (9.9 s/game) |

A bigger head start for the network's own choice (0.05) made no visible difference (56.0%). More play-outs: 57.5% of 252 games, fewer: 51.8% of 168.
The four settings can't be told apart one by one; the strength exam has more games.

## The cycle that runs by itself (24 Dec 2026)

1. **Night** (about 19:00-6:00 in Belgium): *Night training* starts self-play with every deck in `decks/`, so new decks are learned from the next night on.
2. **A better network** replaces the published one only when it clearly wins more (Play page, meta tests and deck search all use it).
3. **After the last round** `scripts/night_meta.py` updates the meta: new or changed decks play all others; a full test when there is none yet, or when
   the last one is a week old and a better network is out.

**Fast tier list** (since 30 Dec 2026, workflow "Tier list", `scripts/tiers.py`, `learn field`): every deck against every other, 100 games per
matchup, the best network alone on both sides, on one machine beside the learning loop (the loop doesn't wait for it). Every night when the
network or a deck changed, or with "Update tiers". It has no card statistics; the meta test below ("Custom…") still does.

Meta tests are played by **thinks ahead** on both sides (about 10 s per duel on 2 cores, 100 games per matchup, 5-8 hours for all decks): slow, but the
strongest player. The tier list uses only the games of the strongest player that has tested most decks. For quick tests: `net`, as fast as the old
player (42 against 36 games/s here). Against the old player's results, matchups differ: HAT against Sylvan 38.7% instead of 24.0% (300 games).
Not automatic: deck lists are not changed by themselves (workflow *Deck search*, played by `net`).
GitHub's timer runs hours late or not at all; outside the night window it starts nothing.

Strength exam of 24 Dec (published network, same deck on both sides): network against the old player 81.0% (6,600 games); thinks ahead against the
network 59.2% (1 turn, 696 games) and 60.2% (2 turns, 648 games). Small and big learning steps: no difference (small ones won 49.8% against big ones, one generation).

## What duels against a person showed: Naturia, 24 Dec 2026

Paul won 3 of 4 against Naturia, a deck that is second in the meta test with the learned player on both sides (71%). Replayed with
`web/replay.cpp`, which shows both hands:

- Against Geargia the computer ended its turn with **Mirror Force in hand and nothing set**, and lost to one big attack. The network does this
  on about 3% of its turns (443 of 13,141): against itself it costs nothing, because the other side doesn't attack more boldly into an open field.
  Now a Trap is always set before ending the turn when nothing is set. Mirrors over all 33 decks: 50.5% (+/- 2.7), so neutral
  between computers. Setting two or more Traps: 50.8%, no difference either.
- Naturia Beast / Barkion were never made in the four duels (4-7% of games between computers; it prefers Goyo Guardian). Forcing them whenever possible:
  55.9% against 56.3% without (8 opponents, 1,040 games each), so no rule was added.
- Lists tried by hand, same games: fewer Mirror Forces and more tempo 50.7%, Yang Zing Creation 54.7%, more Yang Zing Synchros 50.0%, against 56.3%.

## The learning loop (24 Dec 2026)

Goal: a player that finds good play by itself, as chess engines did, instead of rules written by hand. The loop has the four parts
that made AlphaZero, poker and StarCraft programs stronger than people, at the scale of free GitHub machines.

**1. Learning from its own thinking (expert iteration)** - `learn expert`, `runner/expert.h`. Self-play only learns from who won
in the end: one result for ~200 decisions. Here the thinking player plays both sides; at every decision it tries the options the
network finds most promising in copies of the game (Gumbel MuZero's root search: a little random noise picks which options are
tried, then sequential halving gives the better half more play-outs). Each decision leaves a lesson: the network's opinion of every
option, corrected by the win chances the play-outs found (`softmax(score + sigma(win chance))`). The network learns to give that
corrected opinion at once, and to predict the result (half the real result, half the thinking's estimate). A better network makes
better play-outs, which make better lessons. Settings: `--sims` play-outs per decision (24), `--consider` options tried (8),
`--cscale` how strongly found win chances correct the opinion (0.1). First test: 9 games, 1,295 lessons, the thinking overruled
the network in 9% of decisions. On GitHub a thinking machine plays ~20 games (~2,400 lessons) in 30 minutes, too
few for learning steps of its own to count once averaged with the self-play machines (millions of decisions each). So every
thinking machine also saves its lessons (`--save-lessons`), and the merge step trains the averaged network on all of them
together (`learn fit`, 3 passes, ~17,000 lessons per generation): many players, one learner, as in AlphaZero.

**2. Guessing hidden cards** - `learn belief`, `runner/belief.h`, engine: `OCG_DuelResampleHiddenWeighted`. In every play-out the
opponent's hand and face-down cards are dealt again. Dealt uniformly, the player can't learn "they set two cards and didn't answer
my big summon: probably no Solemn Warning". A small separate network guesses, from what a player may see, how likely each card of
the opponent's Main Deck is in their hand, face-down in the Spell/Trap Zone, or face-down in the Monster Zone; it learns from
finished games, where the truth is known. The thinking player deals from these guesses (a fifth stays uniform, so a wrong guess
never rules a card out). First test, 3 minutes: guess error 3.40 against 4.11 for "every card equally likely". File
`state/belief.bin`, published as `site/engine/belief.bin`.

**3. A league instead of the dummy** - `learn train --rules-share 0.05 --pool-share 0.4`. Training mostly against the rule-based
player teaches how to beat a dummy (the reason Naturia, which relies on misplays, topped the meta). Now: itself, its earlier best
versions, and **weakness hunters**: networks that train only against the best one (`--pool published --pool-share 1`). A hunter
that wins more than 55% joins the league, so the main network has to learn to beat what it found; a hunter that finds nothing in
8 generations starts over.

**4. Measuring** - every generation: against the best network (publish only when clearly better), against the old rule-based
player, the **rating** (Elo: the best network's rating goes up by the measured edge of each better one), learning from thinking
against plain self-play (averaged networks of each role play each other), the guesser's error, and the hunters' scores. All in
`history.json` on branch `learned-player` and on the Training page ("Learning loop").

**How it runs.** One generation = one run of *Self-play learning*: 15 machines for 30 minutes, each in a role (`roles`:
`expert:7,league:5,exploit:2,belief:1`), then a merge job averages the learners (expert + league), measures, keeps the guesser and
the hunters, saves the state and starts the next generation. *Night training* looks every 30 minutes and restarts the loop when
nothing runs; `learning.json` `"always": true` lets it run all day (12 generations per run, then the meta is updated), `false`
only at night. A machine that gets stuck is stopped by the job's time limit; a generation clearly worse than the best is thrown
away; a failed generation stops the chain and the next half-hour check restarts it.

**Compared with real tournaments.** The Meta page shows how closely the simulated ranking follows real 2013-2015 results
(`formats/real-tiers.json`, Spearman rank agreement, and the decks rated most differently). With the rule-based player on both sides
(test of 24 Dec morning) it was **0.04**: no relation at all; Naturia first, Nekroz and Burning Abyss in the bottom half. A player
that really plays well should raise it by itself, without anyone writing card rules.

**Machines and ground rules (24 Dec 2026, afternoon).** An audit found four things pulling against the loop: heavy jobs took
the machines (a generation waited 1.5 hours with 12 of 15 machines queued behind a 12-machine deck search and a 34-job meta test);
nightly retraining of the rule-based player's card weights and new hand-written rules kept changing what the network sees (it is
told, for every option, whether the rule-based player would pick it); deck searches tuned lists for a player still learning; the
meta still came from dummy games. Now: the rule-based player and its card weights are frozen (no nightly training, no new hand
rules - see CLAUDE.md); a heavy job started by hand goes first and the loop waits for it; automatic heavy work (meta update) runs
only on Sunday 08:00-20:00 in Belgium (learning.json `heavy_window`, scripts/window.py). **Off since 27 Dec 2026** (`heavy_window`: false): the window cut the loop to 4
machines while the update never started, because the loop never stood still. Now fewer machines only while a heavy job runs. GitHub's timer turned out to skip
scheduled runs for hours (the half-hourly starter ran twice in a day), so the loop keeps itself going: each generation starts the
next, a new run follows the last one, and when it has to wait, the job "Learning loop waits" (loop-wait.yml, one machine)
checks every 5 minutes, starts the weekly meta update in the window and restarts the loop (scripts/loop_next.py). The site's Jobs
page shows what runs, what waits and what is planned.

**Next steps towards a much stronger player.** (1) Machines for the loop - done above. (2) More machines to learning from
thinking once it beats plain self-play (learning.json `roles`). (3) Wean the network off the rule-based player: drop the
"the rules would pick this" input and its rule-based start, as AlphaZero started from zero. (4) Compute: one rented server (or a
GPU) running 24/7 as a self-hosted GitHub runner gives the same workflows ~10x the learning, and room for a bigger network.
(5) Measure against reality: a full thinking-player meta test now and then; "Compared with real tournaments" should climb from 0.04.

**What to watch.** "learning from thinking vs plain self-play" above 50% means expert iteration is the better way: give it more
machines (`roles`). A rating that climbs with each published version. Hunters often above 55%: the best network has holes, the
league is doing its job. The share of the old rule-based player in training can go to 0 once the league is large.

## Dark World (24 Dec 2026)

New deck `dark-world`. New rules for monsters that pay when an effect discards them (Dark World), used only in decks that have them:
- The Gates of Dark World / Dark World Dealings are used while such a monster is in hand, and discard it instead of a useful Spell or Trap
  (Grapha first, then those that summon themselves).
- Grapha is not banished to pay for The Gates while another Fiend can be, and is the first search of Snoww.
- With Grapha in the GY, a small Dark World monster is summoned to bring it back.
- The learned player has never trained with this deck and often overruled these choices; for them it now follows the rules (about +6 points).

Learned player on both sides, 31 decks: classic list 24% before the rules; final list about 64% (1,860 games, +/- 2.5). The list was found
with 1,125 random lists (90,000 games) and swaps. Rule-based player: 80% before training its brain, 81% after (3,300 games).
Mind Crush and the virus cards were the worst cards in this player's hands.
## Speed (24 December)

- GitHub built the duel engine without compiler optimisation (meson's default). With `--buildtype=release` the same duels, with the same results, take a quarter of the time; jemalloc saves another 15%. This applies to training, look-ahead and tests alike.
- A meta test plays as many matchups at once as the machine has cores, each thinking on one core. Before, one matchup used four cores for its play-outs and half of that time was spent waiting.
- More play-outs don't make the thinking player stronger: 8 per option against 20 won 52.9% (188 games, +/- 5.6), 60 against 20 was equal too. What limits it is how well the network judges positions, so the meta test uses 10.
- Profile-guided and link-time optimisation gain 5% or less: not used. The work limit's hook costs nothing measurable.

## Which thinking player is the strongest opponent? (24 Dec 2026, evening)

Measured with `learn versus` (workflow Versus), same network (generation 25), random decks, each side first half of the time:

| Player A against the Play page's search (runner/search.h, 20 play-outs per option) | A won |
|---|---|
| Thinking player of training (runner/expert.h, no noise, guesser on), 16 play-outs per decision | 44.1% of 1024 games (±3.1) |
| Same, 32 play-outs per decision | 42.4% of 554 games (±4.2) |
| The Play page's search with the hidden-card guesser (runner/belief.h) | 49.2% of 1465 games (±2.6) |

So the Play page already uses the strongest player we have, and it stays as it is. Two consequences:
- The expert role of the learning loop learns from a thinker that is weaker than plain search (it tries at most 8 options with
  few play-outs). Its lessons could be better with a stronger thinker, for example more play-outs or search-style budgets.
- The guesser does not yet make play-outs better: about 25% closer than random on hidden cards, but no measurable effect on wins.

## Review of the learning loop and what changed (25 Dec 2026)

Seen: generations 34-51 never beat generation 33 and slowly slipped (51: 45% against it, the network gap to the pool grew,
the guesser's error went from 3.2 to 3.5). Likely cause: the thinking player that wrote the lessons (the network's top 8
options, 24 play-outs per decision) is weaker than the plain search of the Play page (42-44% against it, see above). Once the
network had caught up with that teacher there was nothing left to learn, and the self-play networks averaged into it pulled it around.

Ideas weighed (no web search was available, so from the published work):

| Idea | Expected gain | Cost | Decision |
|---|---|---|---|
| Teacher = the strongest search we have (all plausible options, 20 play-outs each, successive halving) | high | ~5x fewer lessons per hour | done (`learn expert --per-option 20`) |
| Pure expert iteration (AlphaZero): almost every machine makes lessons | high: self-play (REINFORCE) never beat the thinking player | none | done: roles expert:10, league:1, exploit:1 |
| Replay buffer: learn from the lessons of the last 3 generations too (AlphaZero, KataGo) | medium-high: against drift | Actions cache | done (merge job) |
| Hidden-card guesser machine | none measured (49.2% of 1465 games) | 1 machine | paused; the last model stays |
| Weakness hunters | watchdog, all under 50% | 2 machines | 1 kept |
| Shorter play-outs ended by the network's win estimate (AlphaZero's value instead of full rollouts) | maybe high: many more play-outs per second | must be measured (learn versus) | next |
| Playout-cap randomization (KataGo: full search on a quarter of the moves, fast moves elsewhere) | medium: more games per hour | small | after the above |
| Bigger network | medium, once lessons are plentiful | new network format for the app | later |
| ReBeL / Student of Games / DeepNash (game-theoretic, hidden information) | high in theory | GPU, public-belief search the engine can't do | no |
| DouZero-style massive self-play without search | proven for card games | far more games than we can play | no |

The flywheel: the play-outs are played by the network itself, so a better network makes a better search, which writes
better lessons. The Play page uses the same search, so Paul's opponent gets stronger with every published generation.
Watch on the Training page: "vs best" should climb above 53% again and the rating should rise.

## Endless chain activations (25 December)

T.G. Wonder Magician's quick effect can be activated again and again when its Synchro Summon isn't possible; nothing changes and the duel never
ends (found with Wind-Up against Madolche T.G., 1 game of 60 with one list). `GameView::uses_this_turn` counts activations and the network
player no longer offers itself a card in a chain after 8 activations in a turn, the same limit as for effects in the Main and Battle Phase.

## Learning loop, 26 Dec 2026: the approaches compete

What went wrong: gens 34-73 never beat gen 33. The history shows why: from gen 37 on, the averaged network of the lesson machines
lost more and more to the self-play machine (50% -> 44%), and after 25 Dec (10 of 11 machines on lessons) the network also lost
strength against the rule-based player (82-85% -> 76-78%). The search that writes the lessons (one turn ahead, ~20 play-outs per
option, scored by the network's own value) changes the network's move in 69% of decisions: once the network had caught up, most of
those changes were noise, and learning them pulled the network down. Each generation also started from the previous one, so the
loss built up (drift).

Now (scripts/selfplay.py, learning.json):
- roles league:9, expert:2, exploit:1; shared mode runs self-play machines.
- Every generation builds one candidate per approach: self-play (average of the league machines), together (all machines averaged),
  lessons (together + fit on the lessons). Each plays a short series against the best network; the winner is measured on other games
  ("candidates", "chosen" in history.json).
- Gating: only a candidate at least as good as the best (>= 50%) is learned on; otherwise the next generation starts again from the
  best. It replaces the best only when clearly better (> 50% + 0.8/sqrt(games)).
- lesson_per_option in learning.json: play-outs per plausible option of the lesson machines (versus.yml with opponent=net measures
  whether the search beats the network alone at a given budget).

## Do combo books help the network player? (26 Dec 2026)

Measured with `learn eval --in NET --against NET --book-side a` (same network both sides, only A has the deck's book, mirror games),
gen 83, 300 games per deck. Only qliphort still has lines (the 6 other book files kept only their weakness report: their lines failed
the test of 22 Dec). Result: the 6 decks 50.0% exactly (the book never changes a move), qliphort 48.7%; with the network forced to
follow a fitting line (`YGOSIM_BOOK_FORCE=1`) 47.2%. So the books add nothing today. Meanwhile self-play keeps fixing the decks the
network played worst (net vs the rule-based player with the same deck, gens 59-73 -> 79-88): wind-up 62-66% -> 95%, karakuri 56% -> 75%,
yang-zing 55% -> 80%; weakest now: qliphort 67%, hyperion-agents 71%, alien 72%, dark-world 75%.

## Claude's decks reviewed (27 Dec 2026)

Old vs new lists, each against the 55 decks, 40 games per matchup, network player gen 105 (fight.yml on the deck-trials branch,
runs 20261227-131451 and 20261227-132437; the round-1 lists were measured twice). Kept only clear gains (more than the 95% margin, ~2.7):
dragon-rulers 37->52% (no Breakthrough Skill/Fiendish Chain/Mind Crush/Wiretap/Sylvan Hermitree; 3 Dragon Shrine, 2 Dragon Ravine,
2 Solemn Strike), hat 55->68%, qliphort 46->59% (more Qliphorts and Pot of Duality instead of Breakthrough Skill/Wiretap/Fiendish
Chain), mermail 28->39% (no Moulinglacia/Breakthrough Skill; Abyssteus, Abyssmegalo, Abysslinde, Abysspike), satellarknight 56->67%,
bujin 50->58%, shaddoll 49->56%, zombie-solitaire 50->55%, burning-abyss 56->61%, six-samurai 52->55%. Unchanged (no clear gain in
two tries): infernity, zombie, quickdraw, fire-fist, zombie-rank4. The cards the network plays worst are reactive traps
(Breakthrough Skill, Fiendish Chain, Wiretap, Mind Crush): cutting them for the deck's own engine helped every deck that had them.

## Claude's computer (27 Dec 2026)

A second computer, separate from the learning loop, taught by Claude instead of by self-play (Paul's request): look-ahead with the
rule-based player in the play-outs and no network, positions judged by runner/claude.h (life points on a square-root scale, card
advantage weighted by quality, field control, lethal for the player whose turn starts, deck-out, tempo). The learned players do not
use it: search.h only got an empty hook (g_judge_hook). Measured with `learn versus --a claude --b net` (versus.yml player=claude).
On the Play page: Opponent = Claude (engine config line "CLAUDE 1") plays a random deck of its crate (site/claude.json, since 28 Dec:
infernoid, naturia, gadget-hat), drawn when the duel starts.

**Gadget HAT (28 Dec)**, made by Claude from scratch for the crate (Gadgets + Hand + Artifacts + Traptrix, Personal format). Tried first, net player, 40 games against each of the 55 decks (branch deck-trials-rb): Ritual Beast 22.5% and 19.9% (two lists), Yosenju 32.3%, Superheavy Samurai 9.1%, Lightsworn Abyss 31.7%, Gadget HAT 61.4% / 60.7% (two seeds), with more Gadgets 57.0%, with Pot of Duality 56.4%; Madolche Ghostrick 66.8% / 67.1% on the same tests. New archetypes do badly: the network has never played their cards. It joins about one tournament in three with a
random deck of its own. Duels against it are saved with agent "claude" and counted for Claude on the Players page; Claude reads
them to improve its judge.

**28 Dec: hybrid.** Paul found it weak (it passed its first turns: a card in hand counted about as much as a monster on the field, and
the rule player plays the options out badly). Measured against the network alone (versus.yml, 3 machines x 35 min, 20 play-outs per option):
the pure judge retuned (board 0.8, cards 0.45) 15.5% of 223; hybrid `claude-net` (network play-outs and option choice, horizon 1, score
mixed with Claude's judge) 58.8% of 1,698 with 50% judge, 58.0% of 1,815 with 25%. The Play-page search is 59% on the same test, so
Claude's judge neither helps nor hurts measurably next to the network. The Play page now uses the hybrid with 50% (g_judge_mix, empty
for the learners).

## Why the learning stood still, and the settings that compete (27 Dec 2026)

Paul: the player goes to battle for nothing and uses cards as soon as it can. No rules against that; what in the learning lets it be?

**Truth test** (`learn truth`, runner/truth.h, scripts/truth.py): at contested decisions of the gen-105 network against itself every option,
also implausible ones, is played to the end 64 times with the same luck. 188 decisions of 41 duels: its choice costs +1.10 +/- 0.96
points of win chance per decision, about the same where it is 97-100% sure (+1.18 +/- 0.99). Going to battle and responding at once showed
no measurable cost against itself (few cases: 5 and 22), so self-play gives little reason to unlearn them. The search doesn't correct
sure mistakes either: it only tries options the network gives at least 3%. The input "the rules would do this" still weighs 3.42 (3.5 at the start).

**The learning step made the network weaker.** One 2-core machine, 22 minutes, from the published network, then 2,800 mirror games against it:

| Settings | Won against its own start |
|---|---|
| as the loop did (step 5e-4, no curiosity) | 47.3% +/- 1.9 |
| curiosity (entropy) 0.02 | 47.0% +/- 1.9 |
| step shrinking to 5e-5, average of the last half ("steady") | 47.8% +/- 1.9 |
| small steps (1e-4), average of the last 70% | 49.9% +/- 1.9 |
| small steps (2e-4 to 3e-5), 2,048 games per step, lambda 0.95 ("patient") | 50.0% +/- 1.9 |

Large steps (the first three, 47.4% together, +/- 1.1) make it weaker; small steps keep its level. None improved it in 22 minutes. Averaging 14 machines hid the loss (generations 106-122: 48-51%).
The candidates were also chosen on 336 games (+/- 5.5 points), while a generation gains a point at most: mostly luck.

**Changed:**
- The learning settings compete (scripts/ways.py, state/ways.json): the self-play machines are divided over four sets of settings
  (plain, steady, curious, patient), 3 machines each, the rest to the best. Each is measured with the same number of machines;
  results add up over generations. A clearly worse one is replaced by a variation of the best, so the search for better settings goes on
  by itself. history.json: "ways", "way_change". Needs at least 2 machines per way; with fewer the loop learns but doesn't compare.
- Every way is also a candidate. Candidates play 24 games per deck instead of 6, the final comparison 80 instead of 24
  (1,344 and 4,480 games: +/- 2.7 and +/- 1.5 points), so smaller real gains can be published. Costs a few minutes per generation.
- `learn train`: `--lr-end`, `--average-from`.

Not proven yet: that one of these settings really improves the network. If after some 20 generations none does, the limit is
elsewhere; next to try: lessons from play-outs to the end that include implausible options, removing the "rules would do this" input, a
bigger network that sees more (its own face-down cards, what was set this turn).

First results: gen 126 (chosen: curious) 49.5% against the best, not kept; gen 127 (chosen: patient) 51.8% +/- 1.5, published, the first
better version since gen 105 (rating 1204 -> 1216). Average of the two generations: patient 51.4%, curious 50.6%, steady 49.7%, plain (the old
settings) 47.8%. Merge step: 6 minutes.

## The bigger network (28 Dec 2026)

After 31 generations with competing settings: net of gen 152 against gen 105, 5,600 mirror games: 56.4% +/- 1.3 (about +45 rating; the
rating in the history says +71, because it adds up lucky selections). Against gen 133: 51.8%. The gain slows down and the four ways are equal, so
the settings are no longer the limit.

New format YGN4 (runner/net.h), 135,633 -> 343,441 parameters:
- **Card by card** (`Ent`): every card in play, in our hand and in the chain with its state now (query_now in common.h): face-down, set or
  summoned this turn, negated, ATK/DEF/level now and change of ATK, materials, counters, position changed, effect used this turn, copies, strongest,
  wins/loses battles. Hidden cards of the opponent stay hidden (only position, "set this turn"). f slots are full; add new ones at the end and raise F.
- An option sees the state of its own card (`Option::at`) and looks at the other cards in play (attention, R = 32).
- 16 more numbers about the situation (normal summon used, summons and effects this turn, own face-down cards, old and new set cards of the
  opponent, life points after a full attack); two are free.
- Twice as wide (H 256, H2 128).
- `grow()`: files YGN1-3 are read as before and grown into an exact copy (checked: identical results in 336 games, 88.4%), so the league,
  the pool and the best network simply go on. Gradients checked numerically. Lessons: YGL2 (older lesson files are skipped).

Measured before use: predicting the winner of 27,000 games (error on 9,000 other games): 0.5744 at the start, 0.5736 when only the new parts learn, worse for
old and new alike (0.577) when everything learns (too few games, it learns them by heart). So for judging a position the new information adds
little; the hope is in choosing moves, which only the loop can show. Playing is as fast as before, the learning step about 4x slower
(about 40% more time per round on 2 cores).

## Playing any deck: unknown cards (goal of 28 Dec 2026)

Paul's goal: the player must play ANY deck well, also decks it never trained on; one network, the same loop, no hand-written play rules, no
player per deck, no crash course per new deck. Plan: 1. measure, 2. teach it to read cards, 3. forget during training, 4. train on friends' decks too. (31 Dec: ready, .github/actions/player-decks in self-play.yml; the friends agree that it is public.)

**1. The unknown-cards score** (scripts/unknown.py, `learn eval --forget 1`, measured every generation by the merge step):
- The network forgets the "own" cards of the deck it plays (cards no other family plays): they get the vector add_cards() gives a new card.
  Mirror matches, 54 frozen decks (tests/unknown-decks; frozen because a new deck can take away another's own cards: Gadget HAT did), 40 games each.
- `unknown.self`: against itself with full knowledge (50% = no loss). `unknown.fixed`: against state/fixed.bin, which never changes; self can also rise
  because the full network got worse. In history.json; site: Jobs page (beside the rating) and Statistics ("Decks it has never seen").
- Publishing: stronger than the best AND `fixed` not below the highest published score by more than the noise (about 3 points): "held_back".
- Really new decks are played once by the best network before anything learned from them is used (400 games against the rule-based player; "new_decks").
- **Baseline, published network of gen 152 (28 Dec): 32.9% +/- 2.1** (2,160 games; self and fixed are the same network at the start).
  First really new deck, Gadget HAT: 93.2% of 400 games against the rule-based player before training on it; all its cards were known from other decks.
- `unknown.reserved`: the same score on 17 decks (whole families drawn at random, tests/unknown-decks/reserved.txt) whose cards must never be forgotten in
  training. They are trained on normally. Only there is the score honest once training practises with forgotten cards (see below).

**2 + 3. Reading cards and forgetting: first trials (28 Dec).** Built and checked: runner/cardfx.h reads every effect
from the card's own Lua script (what it does, kind, when, from where, once per turn, cost, which places, which cards it names), 1,273 effects of
the 668 cards in the decks, about 90% with something known; relations "same archetype" and "named by this effect" counted in deck, hand, field and GY; options
carry the effect they activate; format YGN5 starts as an exact copy (same 342 games). Trials on one 2-core machine, from the network of gen 160:

| Training | Practised decks | Reserved decks | Normal play |
|---|---|---|---|
| before | 34.9% +/- 2.9 | 29.9% +/- 2.7 | 50% |
| half of the self-play games with forgotten cards, 50 min | 30.9% +/- 2.1 (all decks) | | 48.6% +/- 2.1 |
| the knowing network teaches the forgetful one, shared weights, 25 min | 17.9% | 15.3% | 22.1% |
| same, the card reader has its own weights | **48.1%** | **27.9%** | 50.0% |
| same, with half of the description hidden at random (against learning by heart) | 36.1% | 26.1% | 50.0% |
| same, the reader sees the option's effect and the whole description instead of a card vector, 9 min | 33.4% | 32.5% | 50.0% |

So the reader learns the practised cards by heart; nothing carries over to unpractised ones yet. Without reserved decks the 48% would have looked like success.
Where unknown cards cost games (reserved decks, one kind of choice at a time): choosing cards (search, materials...) 41%, Normal Summon 44%, setting 45%,
Special Summon 48%, activating 48%, chains and battle 50%. Practising on more families helps the unpractised ones a little each time it doubles
(same choice as the knowing network: 82.0% before, 82.6 / 83.1 / 83.3% with a quarter / half / all of 28 families).


**Baseline with the bigger network, before reading cards joins (29 Dec, generations 161-179, 18 machines, no failed round):** no better version published. Against
the best network (still gen 152) the rounds average 50.1%, the last five 50.4%; gen 179 directly: 50.9% +/- 1.3 of 5,700 games. So the bigger network did not
bring a jump. Unknown cards: self 32.7%, fixed 32.2% (19 rounds; first and last five alike), reserved decks about 30% / 29%.

**In the loop since 29 Dec: practice decks (5 of 18 machines, role `practice`; Paul's decision).** Instead of forgetting cards of our own decks:
- scripts/practice_decks.py builds 300 new decks per machine and generation from the card database (148 archetypes, 56 type + attribute themes, staples of our
  own decks, Personal format), about 1,900 cards the network doesn't know. They are only for training: not in the app, meta, history or tests. Cards of the
  reserved decks are left out.
- `learn train --practice DIR --read-only 1`: these cards are always played from what is printed on them; wins and losses, and the knowing side on our own
  cards (`--read`), teach the card reader, which has its own weights. Nothing about the practice cards is saved.
- The merge step averages the practice machines' readers and puts the result into the chosen network (`learn graft`). Known cards are played exactly as before.
  state/reader.bin goes on every generation; clearly worse than state/reader-best.bin: back to that one.
- `practice` in history.json: score on the reserved decks (120 games each, 2,040 in all, +/- 2.2, against state/fixed.bin), and `before`, the same for the best
  network without practice. Rule agreed with Paul: if it is not clearly higher after about 20 generations, stop and look for the cause.
- Trial on 2 cores, 45 min, 66,560 games: wins with practice decks against the rule-based player 62% -> 71%, reserved decks 29.5% -> 30.2% (+/- 2.7: no
  change yet). Five machines play several times that every generation.
- **Result, 30 Dec: stopped after 26 generations (183-208), as agreed.** Reserved decks 28.2% on average, last five 28.6%, before 29.7%: no gain. The score of
  all 54 decks went from 32.3% to 40.9%, but only through the 38 decks whose cards the knowing side taught (33.5% -> 45.8%): learned by heart.
  Normal play: versions 190 and 194 published; no sign that 9 instead of 14 self-play machines slowed it (too few versions to tell).
- **Cause, measured with one network and three readers (2,340-2,400 games each, +/- 2, against state/fixed.bin; reader before -> practised):** new generated decks from the
  practised card pool 48.9% -> 58.1%; generated decks around reserved archetypes 43.9% -> 47.1%; real reserved decks 31.5% -> 28.6%. So practising works for the cards
  practised, carries over little to other cards, and not to real decks. (The three rows start at different levels because the opponent knows different
  shares of the cards; compare within a row.)
- **Second trial, from 30 Dec (Paul agreed): practise every card of the format, 5 machines, about 20 generations.** The generated decks now also contain the cards of the
  reserved decks (167; OUT_DIR/reserved-cards.txt), played as unknown cards and only when two generated decks meet; the real reserved lists are never
  practised, neither by playing nor by the knowing side. It starts again from the reader from before (generation 211 had no practice machines, because of other tests, and
  went back to it). `practice.all_cards` in history.json marks these generations;
  `before` is still the 29.7% without any practice. The question is no longer "can it read a card it never saw" but "does it play a real new deck better when
  it has practised the cards in generated decks". Same rule: not clearly higher after about 20 generations = stop. When it stops, the first generation without practice
  machines goes back to the reader from before and measures the publishing rule's reference again (scripts/selfplay.py).
- **Second trial, 31 Dec, after 28 rounds (generations 212-240): no gain.** Reserved decks 32.8% on average, last five 33.8%, against 32.3% before (one measurement,
  +/- 2.2). The rest of the network also improved, so a fairer check with `learn graft`: generation 240 with the unpractised reader (fixed.bin) 35.1%, with the practised
  one 33.3%, with reader-best 34.8% (4,800 games each, +/- 1.4, seed 99001); seed 4244, 1,920 games: 36.8% / 32.1%. Compare readers inside the same network from now on.
  Paul stopped it on 31 Dec: roles back to league:14,lines:3,exploit:1.
- Full-turn lessons, interim after 26 rounds: 49.7% (62,400 games, +/- 0.4) against the same network without them; verdict on 2 Jan.
- **Lessons from bad surprises (31 Dec, role `surprises`, runner/surprise.h, not in learning.json yet).** Paul: the computer targets White Oak too often. Measured with
  `learn eval --only naturia,naturia-plants --mirror 0 --watch-target 24644634`: 35% of the times that another monster could be chosen (43% by chance), 36% at generation 186. The
  duel is played twice with the same luck: pass 1 marks the own decisions before a fall of the win chance (12 points or more, same turn, after the opponent did something), pass 2 plays every
  plausible choice to the end in copies. Choices that held up are written down with the network's own opinion, so that only corrections move it. First try: 10% of the decisions looked at
  are corrected, +17.5 points when measured again. `search_options` (thinking player, expert lessons) leaves out MSG_SELECT_CARD: they never compare targets.
- **Is the rating honest? (31 Dec, direct matches of generation 243, 4,800 mirror games each, +/- 1.4)**: against 231 50.9%, 218 53.3%, 194 54.4%, 180 55.7%, 152 57.0%, 128 58.3%,
  105 61.3%, 91 62.6%, 77 68.2%, 33 72.1%, 19 74.7%, 1 85.2%; rule-based player 90.0% (generation 77: 82.0%). So it does get stronger, but the app's rating adds up the small gains
  that were chosen for looking good and promises too much: +297 since generation 33 in the app, +165 measured; +75 since 152, +49 measured. The unknown-cards chart rose from
  generation 161 on mostly by practice (own decks' cards learned by heart) and fell back when that stopped; the reserved decks (28%) are the honest number.
- **Rating from matches against fixed older versions (31 Dec, scripts/yardstick.py, tests/yardstick/).** Every generation plays generations 77, 152 and 218 (24 mirror games per deck
  each, +/- 12 points); a better version 80 (+/- 6). A version 60 points above the newest of them joins. Old ratings corrected in history.json (`correct`). The test against
  the rule-based player is gone from the loop: at 90% one percent is 19 points, and luck weighs 1.7 times as much as at 50%. An independent sign: the weakness hunters win ever less against the best
  network, 50% on average in generations 50-74, 38% since 225.
- **What to measure for the real goal** (Paul: better than people, on any deck, good enough to test variants of decks): (1) duels against people, corrected for the decks, (2) decks with unknown
  cards, the reserved ones, (3) does it rank variants of a deck as it does after practising them. The rating only says that it beats itself. See ideas.json, `goal-scores`.
- **Bad surprises, trial of 31 Dec** (branch surprise-trial, 2 machines x 2 h): 12,501 decisions, 1,183 corrections (+18.7 points measured again, 299), 9,700 kept as they were. `fit` on generation 244:
  2 epochs lr 1e-4 50.5%, 6 epochs 50.1%, 4 epochs lr 3e-4 50.6% (6,000 games each, +/- 1.3); White Oak 575 of 1,550 before, 562/1,554, 543/1,515, 562/1,555 after. Held-out gap 0.189 -> 0.175 /
  0.183 / 0.196: it overfits, the corrections are too few. Next: collect 10 times more before learning, short learning.
- **Learning from lessons: the verdict (2 Jan 2027).** `fit` started Adam cold with lr 1e-4 and minibatches of 256: every weight moves a full step whatever the gradient, which first damages a trained
  network (kept-apart gap 0.178 -> 0.217 after 375 steps). lr 1e-5 with minibatches of 1024 doesn't (0.165). But no gain either: bad surprises 49.9%, 49.6%, 49.8% (25,824 corrections,
  16,250 games each, +/- 0.8; old steps 49.0%, 49.7%, 48.9%, 48.9%), full turns 50.2% (39,000 games, +/- 0.5; old steps 49.7%; in the loop 49.8% +/- 0.2 over 85 rounds). Only 4-16% of the
  wrong choices on kept-apart positions get fixed. So corrections from looking ahead don't carry over to other positions; better use them in the duel itself (ideas.json `plan-in-play`).
  Bad surprises are also rare: 0.017 corrected decisions per player and duel x 17.8 points = 0.3 points at most.
- **Standstill**: the average rating of 12 generations stays at 1221-1227 from generation 249 to 305; the last better version is 271 (1 Jan 06:42).
- The browser engine plays the new file format exactly like the old one (web/test_native.cpp, same 6 duels); it reads scripts only of the cards in the duel.


**29 Dec: what improves it.** Measured against the network alone (versus.yml, about 1,300-3,000 games each): judge with a 75% share
58.1%, stronger danger terms 59.2%, sharper judge 57.8% (current 58.8%); per-deck game plans (site/claude-plans.json on branch
claude-plans: card values by location, plan cards always tried) crate decks 70.8% with / 71.6% without, Monarch 18.4% / 16.7%.
Decision with Paul: improve it through the learning network, not by hand-tuning. Monarch (made by Claude, no Extra Deck) is in
decks/ so the self-play loop practises it; it joins the crate at about 50%. Next check 5 Jan 2027.

## Remembering good lines of play: the plan test (30 Dec 2026)

Paul's idea: chess programs remember lines over several turns; can the player do that without depending on the deck? Test on branch `plans`
(`learn plans`, runner/plans.h, scripts/plans.py; not in the loop). At the start of a turn: 32 play-outs with more variety, each remembering its own choices of
this turn and the next own turn; the best 5 by the network's judgement are played 16 times with other draws and hidden cards next to normal play; the best
one is measured 64 times with fresh luck, to the end of the duel, against normal play with the same luck. 639 positions of 347 duels, 55 minutes, 2 cores,
fixed engine (normal play wins 50.9%, the network expected 51.1%). Points of win chance against normal play, +/- 95% (positions counted as independent):

| Plans | Share | Only its first turn | Second turn adds |
|---|---|---|---|
| all | 100% | +1.7 +/- 0.7 | -0.9 +/- 0.3 |
| 10+ points better in the 16 check games | 34% | +4.7 +/- 1.8 | -1.1 +/- 0.7 |
| 20+ points better in the check | 10% | +12.1 +/- 5.2 | -1.1 +/- 1.2 |
| not better in the check | 42% | +0.3 +/- 0.6 | -0.8 +/- 0.4 |

- Remembering the line of the **next** turn hurts: other draws and the opponent's answer make it outdated (only 20% of its steps could be followed).
- A whole **turn** as one line is worth remembering when it holds up in the check. The check itself promises +7.9 on average, of which +1.7 is real, so
  its number must never be used as the lesson's size, only to choose. The limits of 10 and 20 points were looked at afterwards, not fixed beforehand.
- After the engine fix: search (20 play-outs) against the network alone 50.0% of 148 duels, with the old engine 54.5% of 133 (+/- 8 each): no visible difference.

**Lessons from whole turns, in the loop since 30 Dec (Paul agreed): role `lines`, 3 machines instead of the 3 `expert` machines** (`learn lines`, runner/plans.h):
- At the start of a turn 32 play-outs look for a line of this turn only; the best 5 are played 16 times; a line that wins 10+ points more than normal play gets a second
  check of 32 games with fresh luck and is kept only if it wins 10+ points more there too. 8% of the turns give one (79 of 990). A quarter of them is measured
  a third time: +18.6 points (21 lines) in the first 40 minutes on 2 cores. The checks promised +25.1.
- The lesson: at every choice of the line, the network's own opinion moved 70% towards the line's choice. Only the choices are learned (`fit --value-weight 0`): the
  win rates found are too optimistic. The merge step trains the self-play average on the lines of this and the 3 generations before; "lines" is one of the candidates.
- history.json `lines`: turns, lines, gain (third measurement), and `vs_base`: the network after learning from the lines against the same network before (2,000+ games per
  generation). That number, added up over about 20 generations, decides: not clearly above 50% = back to `expert` or to self-play.
- First local try, far too few lessons (708): no harm (50.1% and 50.4% of 2,360 games), gap on lines kept apart 0.167 -> 0.163 at best.

**30 Dec: Naturia.** Net player, 40 games against each deck (branch deck-trials-rb): Naturia 63.7% / 62.0% (two seeds); with 3 Solemn
Strike and Fiendish Chain for 2 Storming Mirror Force 63.9% (same); Marron for Gigantes 61.6%; Lonefire Blossom for Myrmeleo with
Marron 56.4% / 57.9%; with Pumpkin and Rosewhip 49.6%. Naturia stays as it is. Naturia Plants (Lonefire, Marron, Pumpkin, Naturia
tuners; made by Claude) 25-26% in two versions: most of its cards are new to the network. It is in decks/ so the self-play loop
practises it; Claude re-tests and tunes it (and Monarch) once the network knows its cards, starting 5 Jan 2027.
**31 Dec: Naturia Plants rebuilt**, 28.7% -> 44.7% against all decks (generation 243 alone on both sides, 3,540 duels each). Measured with `learn field --tests x,y`
(only these lists, each against every other deck, with the same luck), then a card-by-card search on the two free machines. Versions with Cliff and 3 Myrmeleo
reached 54%, but shared the engine of the other Naturia deck; Paul wants the two decks to differ, so Cliff, Mantis, Gigantes, Myrmeleo and Yang Zing stay out. Worst: Madolche
Ghostrick, Scrap Raptor, Infernoid (10-17%). Weak going second (36%, first 54%). Lonefire's other targets, Miracle Fertilizer, Dandylion and Bulb gave nothing.
