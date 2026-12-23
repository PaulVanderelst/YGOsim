#!/usr/bin/env bash
# Helper of the "Self-play learning" workflow: build the learner, read / write the state branch, publish the network.
set -euo pipefail
BRANCH=learned-player
case "$1" in
build)
  g++ -std=c++17 -O3 -march=native -ffast-math -Ivendor/core runner/learn.cpp -o learn \
    -Lvendor/core/build -locgcore -lsqlite3 -lpthread -Wl,-rpath,"$PWD/vendor/core/build" ;;
fetch) # into folder $2 (empty at the very first generation)
  mkdir -p "$2"
  if git fetch -q --depth 1 origin "$BRANCH" 2>/dev/null; then git archive FETCH_HEAD | tar x -C "$2"; else echo "no state yet"; fi ;;
save)  # one commit without history, so the repository doesn't grow
  git config user.name "ygosim-bot"; git config user.email "ygosim-bot@users.noreply.github.com"
  export GIT_INDEX_FILE="$PWD/.state-index"; rm -f "$GIT_INDEX_FILE"
  git --work-tree="$2" add -A -f .
  c=$(git commit-tree "$(git write-tree)" -m "Learned player: state")
  rm -f "$GIT_INDEX_FILE"; unset GIT_INDEX_FILE
  git push -q -f origin "$c:refs/heads/$BRANCH" ;;
publish) # state/publish.bin exists only when the new network is better
  [ -f "$2/publish.bin" ] || { echo "not published"; exit 0; }
  cp "$2/publish.bin" /tmp/net.bin; cp "$2/history.json" /tmp/net.json
  git fetch -q --depth 1 origin main; git checkout -q -f -B publish FETCH_HEAD
  cp /tmp/net.bin site/engine/net.bin; cp /tmp/net.json site/engine/net.json
  git add site/engine/net.bin site/engine/net.json
  git diff --cached --quiet && exit 0
  git commit -q -m "Learned player: better network"
  for i in 1 2 3 4 5; do git push -q origin HEAD:main && exit 0; sleep $((i * 5)); git fetch -q --depth 20 origin main; git rebase -q FETCH_HEAD; done
  exit 1 ;;
esac
