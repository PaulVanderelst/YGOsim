# YGOsim: notes for Claude sessions

Paul often has several Claude sessions working on this repo at the same time. Pull (`git pull --rebase`) before working and
before pushing; keep both sides when merging; never undo another session's work without asking Paul.

## Goal (decided 24 Dec 2026)

The computer player must become as strong as possible **by learning by itself**, like chess engines: not by imitating humans and
not through play rules written by hand. See docs/agents.md, "The learning loop".

- **Do not add hand-written play rules** to the players (runner/agent.h, runner/net.h, runner/search.h): no "never do X", no card
  knowledge such as "monsters that pay when discarded". The learned network sees, for every option, whether the rule-based
  player would pick it, so every change to the rule-based player shifts the network's input and undoes some of its learning.
  The rule-based player and its per-deck card weights ("brains") are frozen. Fixing a real engine or interface bug is fine.
- Improvements go into the learning loop: more or better lessons (runner/expert.h, learn expert/fit), the league, the hidden-card
  guesser (runner/belief.h), the network, compute.
- Measure, don't guess: the strength exam, the loop's history (branch `learned-player`, Training page) and the Meta page's
  "Compared with real tournaments".

## Machines (GitHub runs about 20 jobs at a time)

The learning loop (Self-play learning) uses every free hour and keeps itself going (scripts/loop_next.py: each generation starts the
next one; when it must wait, the job "Learning loop waits" checks every 5 minutes and restarts it; Night training every half hour
is only a backup, GitHub's timer skips hours). Follow everything on the site's Jobs page. A heavy job started by hand (meta test,
deck search, deck training, combos, benchmark, exam) goes first: the loop finishes its generation and waits, then restarts
within 30 minutes. There is no automatic heavy work: since 27 Dec 2026
Paul starts meta tests by hand (learning.json `heavy_window`: false), with the buttons on the Jobs page; there he also sets how many
machines learn (learning.json `workers` and `roles`). The light "Tier list" (tiers.yml: one machine, network alone) is the exception: it runs by itself at night and the loop doesn't wait for it. Two machines collect mistakes beside the loop (surprises.yml, Paul 31 Dec: these two may always be used, and the learning may be paused when machines are needed) until learning.json `surprises_until`; the loop uses 17, so that one stays free for updates of the site. Rules in scripts/window.py. Don't start long heavy jobs casually: each one pauses the learning.

Deck searches are worth it once the player is strong; a list tuned against a weak player may be wrong a month later.

Claude's computer (runner/claude.h, docs/agents.md "Claude's computer"), agreed with Paul on 29 Dec 2026: it gets stronger through the
learning network it uses for its play-outs, not by hand-tuning. Measured: judge weights, the judge's share and per-deck game plans
(branch claude-plans) change nothing beyond chance; decks of cards the network has never played stay weak (Monarch 17%) until the
self-play loop has practised them. A deck joins Claude's crate (site/claude.json) once it reaches about 50% against the network alone.
Re-measure with versus.yml (player claude-net, `--a-decks`) rather than guess.

Ideas and tests (site/ideas.json, page Computer → Ideas and tests): the shared memory of everything tried for the computers and decks,
with numbers and dates. Keep it up to date: add each new idea or test, add results with their date, set `next` and `decide`.
Paul's rule (30 Dec 2026): don't conclude too early that a way doesn't work; an idea is only dropped on its `decide` date.
