#!/usr/bin/env bash
# Helper of the "Self-play learning" workflow: build the learner, read / write the state branch, publish the network.
set -euo pipefail
BRANCH=learned-player
case "$1" in
build)
  g++ -std=c++17 -O3 -march=native -ffast-math -Ivendor/core runner/learn.cpp -o learn \
    -Lvendor/core/build -locgcore -lsqlite3 -lpthread -Wl,--no-as-needed -l:libjemalloc.so.2 -Wl,-z,now -Wl,-rpath,"$PWD/vendor/core/build" ;;
fetch) # into folder $2 (empty at the very first generation)
  mkdir -p "$2"
  # A machine that could not reach GitHub once went on with an empty network (28 Dec 2026, generation 161): try again, and rather stop
  for i in 1 2 3 4 5 6; do
    if git fetch -q --depth 1 origin "$BRANCH" 2>/tmp/fetch.err; then git archive FETCH_HEAD | tar x -C "$2"; [ -f "$2/latest.bin" ] && exit 0; fi
    grep -qi "couldn't find remote ref" /tmp/fetch.err && { echo "no state yet"; exit 0; }
    echo "state not fetched (try $i): $(tail -1 /tmp/fetch.err)"; sleep $((i * 10))
  done
  exit 1 ;;
save)  # one commit without history, so the repository doesn't grow
  git config user.name "ygosim-bot"; git config user.email "ygosim-bot@users.noreply.github.com"
  export GIT_INDEX_FILE="$PWD/.state-index"; rm -f "$GIT_INDEX_FILE"
  git --work-tree="$2" add -A -f .
  c=$(git commit-tree "$(git write-tree)" -m "Learned player: state")
  rm -f "$GIT_INDEX_FILE"; unset GIT_INDEX_FILE
  git push -q -f origin "$c:refs/heads/$BRANCH" ;;
role)  # one machine of a generation: role ($2) worker number ($3) minutes ($4) state folder ($5); results go to out/
  ROLE=$2; W=$3; MIN=$4; ST=$5; mkdir -p out
  LOG="out/log-$ROLE-$W.txt"   # counts for the statistics page (scripts/played.py)
  end=$(( $(date +%s) + MIN * 60 )); k=0
  seed() { echo $(( (GITHUB_RUN_ID % 1000000 * 20 + W) * 10 + k )); }
  left() { echo $(( (end - $(date +%s)) / 60 )); }
  pool=$(find "$ST" -path "*/pool/*.bin" | sort | paste -sd, -)
  belief=(); [ -f "$ST/belief.bin" ] && belief=(--belief "$ST/belief.bin")
  case "$ROLE" in
  expert)   # learn from the thinking player: it searches as the Play page does (all plausible options, learning.json lesson_per_option play-outs each)
    from="$ST/latest.bin"
    while [ "$(left)" -gt 0 ] && [ "$k" -lt 9 ]; do
      ./learn expert --in "$from" --out "out/net-expert-$W.bin" --minutes "$(left)" "${belief[@]}" --per-option "$(python3 -c 'import json; print(json.load(open("learning.json")).get("lesson_per_option", 20))' 2>/dev/null || echo 20)" --seed "$(seed)" --save-lessons "out/lessons-$W-$k.les" | tee -a "$LOG" || true
      [ -f "out/net-expert-$W.bin" ] && from="out/net-expert-$W.bin"; k=$((k + 1))
    done ;;
  lines)    # lessons from whole turns that hold up when they are played again with other draws and hidden cards (runner/plans.h)
    while [ "$(left)" -gt 0 ] && [ "$k" -lt 9 ]; do
      ./learn lines --in "$ST/latest.bin" --out "out/lines-$W-$k.les" --minutes "$(left)" --json "out/lines-$W-$k.json" --seed "$(seed)" | tee -a "$LOG" || true; k=$((k + 1))
    done ;;
  surprises) # lessons from decisions after which the opponent's answer made things much worse (runner/surprise.h)
    while [ "$(left)" -gt 0 ] && [ "$k" -lt 9 ]; do
      ./learn surprises --in "$ST/latest.bin" --out "out/surprises-$W-$k.les" --minutes "$(left)" --json "out/surprises-$W-$k.json" --seed "$(seed)" | tee -a "$LOG" || true; k=$((k + 1))
    done ;;
  league)   # self-play against itself and the league; the rule-based player only now and then
    # the settings compete as well: every machine follows one "way" of learning (scripts/ways.py)
    from="$ST/latest.bin"; read -ra WAY <<< "$(python3 scripts/ways.py args "$ST" "$W")"; python3 scripts/ways.py name "$ST" "$W" > "out/way-$W.txt"
    read -ra FOCUS <<< "$(python3 scripts/focus.py)"   # decks added or changed in the last days get more practice
    [ ${#FOCUS[@]} -gt 0 ] && echo "focus: ${FOCUS[*]}"
    echo "way: $(cat "out/way-$W.txt") (${WAY[*]})"
    while [ "$(left)" -gt 0 ] && [ "$k" -lt 9 ]; do
      ./learn train --in "$from" --pool "$pool" --out "out/net-league-$W.bin" --minutes "$(left)" "${WAY[@]}" "${FOCUS[@]}" --rules-share 0.05 --pool-share 0.4 --seed "$(seed)" | tee -a "$LOG" || true
      [ -f "out/net-league-$W.bin" ] && from="out/net-league-$W.bin"; k=$((k + 1))
    done ;;
  exploit)  # weakness hunter: only against the best network
    from="$ST/exploiter-$((W % 2)).bin"; [ -f "$from" ] || from="$ST/latest.bin"
    best="$ST/published.bin"; [ -f "$best" ] || best="$ST/latest.bin"
    while [ "$(left)" -gt 0 ] && [ "$k" -lt 9 ]; do
      ./learn train --in "$from" --pool "$best" --pool-share 1 --rules-share 0 --out "out/exploit-$((W % 2)).bin" --minutes "$(left)" --lr 0.0008 --seed "$(seed)" | tee -a "$LOG" || true
      [ -f "out/exploit-$((W % 2)).bin" ] && from="out/exploit-$((W % 2)).bin"; k=$((k + 1))
    done ;;
  practice) # learn to read cards: generated decks full of cards the player doesn't know; only the card reader learns (scripts/practice_decks.py)
    from="$ST/latest.bin"; [ -f "$ST/reader.bin" ] && ./learn graft --in "$from" --reader "$ST/reader.bin" --out /tmp/reader-start.bin && from=/tmp/reader-start.bin
    while [ "$(left)" -gt 0 ] && [ "$k" -lt 9 ]; do
      rm -rf /tmp/practice; python3 scripts/practice_decks.py /tmp/practice --n 300 --seed "$(seed)"
      ./learn train --in "$from" --practice /tmp/practice --pool "$pool" --out "out/reader-$W.bin" --minutes "$(left)" --read-only 1 --read 1 --read-share 0.3 --read-drop 0 --read-part 63 --lr 0.0007 --lr-end 0.0002 --average-from 0.5 --games 1024 --rules-share 0.05 --pool-share 0.2 --seed "$(seed)" | tee -a "$LOG" || true
      [ -f "out/reader-$W.bin" ] && from="out/reader-$W.bin"; k=$((k + 1))
    done ;;
  belief)   # learn to guess the opponent's hidden cards
    ./learn belief --in "$ST/latest.bin" "${belief[@]}" --out-belief out/belief.bin --minutes "$MIN" --json out/belief.json --seed "$(seed)" | tee -a "$LOG" || true ;;
  *) echo "unknown role $ROLE"; exit 1 ;;
  esac
  ls -la out ;;
publish) # state/publish.bin exists only when the new network is better
  [ -f "$2/publish.bin" ] || { echo "not published"; exit 0; }
  cp "$2/publish.bin" /tmp/net.bin; cp "$2/history.json" /tmp/net.json; [ -f "$2/belief.bin" ] && cp "$2/belief.bin" /tmp/belief.bin
  git fetch -q --depth 1 origin main; git checkout -q -f -B publish FETCH_HEAD
  cp /tmp/net.bin site/engine/net.bin; cp /tmp/net.json site/engine/net.json
  [ -f /tmp/belief.bin ] && cp /tmp/belief.bin site/engine/belief.bin && git add site/engine/belief.bin
  git add site/engine/net.bin site/engine/net.json
  git diff --cached --quiet && exit 0
  git commit -q -m "Learned player: better network"
  for i in 1 2 3 4 5; do git push -q origin HEAD:main && exit 0; sleep $((i * 5)); git fetch -q --depth 20 origin main; git rebase -q FETCH_HEAD; done
  exit 1 ;;
esac
