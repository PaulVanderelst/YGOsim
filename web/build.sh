#!/usr/bin/env bash
# Builds the browser engine (site/engine/ygosim.js + ygosim.wasm) with Emscripten.
# Usage: web/build.sh <ygopro-core dir> <output dir>
set -euo pipefail
CORE="$1"; OUT="$2"
WORK="$(mktemp -d)"
mkdir -p "$OUT"
# Lua is built as C++ with the engine's configuration header in front (as in the engine's own build)
LUA_SRCS=""
for f in $(grep -o "'src/[a-z]*\.c'" "$CORE/lua/meson.build" | tr -d "'"); do
  b=$(basename "$f" .c)
  cat "$CORE/lua/luaconf-customize.h" "$CORE/lua/$f" > "$WORK/lua_$b.cpp"
  LUA_SRCS="$LUA_SRCS $WORK/lua_$b.cpp"
done
CORE_SRCS=""
for f in card duel effect field interpreter libcard libdebug libduel libeffect libgroup ocgapi operations playerop processor processor_visit scriptlib; do
  CORE_SRCS="$CORE_SRCS $CORE/$f.cpp"
done
# shellcheck disable=SC2086
em++ -O2 -std=c++17 -fexceptions -fno-rtti -I"$CORE" -I"$CORE/lua/src" -I"$CORE/lua" \
  $LUA_SRCS $CORE_SRCS web/web.cpp \
  -o "$OUT/ygosim.js" \
  -sMODULARIZE=1 -sEXPORT_NAME=YGOsimEngine -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=67108864 -sSTACK_SIZE=4194304 -fexceptions \
  -sEXPORTED_FUNCTIONS=_ygs_start,_ygs_step,_ygs_respond,_ygs_auto,_ygs_heap_end,_ygs_rollout,_ygs_choose,_ygs_net,_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=ccall,cwrap,UTF8ToString,stringToUTF8,lengthBytesUTF8,HEAPU8
ls -la "$OUT"
