// Runs the duel engine (ygosim.wasm) off the page's main thread.
// Messages in:  {type:"start", cfg, scriptBase}  {type:"respond", bytes}  {type:"auto"}
// Messages out: {type:"progress", text}  {type:"state", state}  {type:"error", text}
//   A state with `partial` holds the opponent's moves so far; it is still thinking about the next one.
// Think-ahead opponent: every option of a decision is played out several times on copies of the duel (a copy = the
// engine's memory). Helper workers (this same file) do play-outs at the same time: {type:"helper"} {type:"load"} {type:"try"}.
"use strict";
const VERSION = self.location.search; // ?v=..., so the engine's files always belong together

const ROOT_SCRIPTS = ["constant.lua", "utility.lua", "archetype_setcode_constants.lua", "card_counter_constants.lua",
  "cards_specific_functions.lua", "chain.lua", "debug_utility.lua", "deprecated_functions.lua", "proc_equip.lua",
  "proc_fusion.lua", "proc_fusion_spell.lua", "proc_gemini.lua", "proc_link.lua", "proc_maximum.lua", "proc_normal.lua",
  "proc_pendulum.lua", "proc_persistent.lua", "proc_ritual.lua", "proc_rush.lua", "proc_skill.lua", "proc_spirit.lua",
  "proc_synchro.lua", "proc_union.lua", "proc_workaround.lua", "proc_xyz.lua"];

let M = null;           // the engine module
let cards = null;       // code -> [alias, setcode, type, atk, def, level, race, attribute, flags]
let effectStrings = {}; // code -> effect names (str1..str16)
let scriptBase = "";
let net = null;         // the learned player's network (net.bin), null until loaded, false if there is none
const scripts = new Map();

const post = (type, extra) => self.postMessage(Object.assign({ type }, extra));

function scriptPaths(name) {
  return /^c\d+\.lua$/.test(name) ? ["official/" + name, "unofficial/" + name, name] : [name];
}
async function fetchScript(name) {
  if (scripts.has(name)) return;
  for (const p of scriptPaths(name)) {
    try {
      const r = await fetch(scriptBase + p);
      if (r.ok) { scripts.set(name, await r.text()); return; }
    } catch (e) { /* try the next place */ }
  }
  scripts.set(name, null);
}
function scriptSync(name) { // a script nobody fetched in advance (rare: a card loading another card's script)
  if (scripts.has(name)) return scripts.get(name);
  for (const p of scriptPaths(name)) {
    try {
      const x = new XMLHttpRequest();
      x.open("GET", scriptBase + p, false);
      x.send();
      if (x.status === 200) { scripts.set(name, x.responseText); return x.responseText; }
    } catch (e) { /* next */ }
  }
  scripts.set(name, null);
  return null;
}

async function loadEngine() {
  if (M) return;
  if (!self.isHelper) post("progress", { text: "Loading the engine…" });
  importScripts("ygosim.js" + VERSION);
  M = await YGOsimEngine({
    locateFile: (f) => f + VERSION,
    ygsCard(code, out) {
      const c = cards[code];
      if (!c) return false;
      const H = M.HEAP32, i = out >> 2;
      H[i] = c[0];
      for (let k = 0; k < 4; k++) H[i + 1 + k] = c[1][k] || 0;
      H[i + 5] = c[2]; H[i + 6] = c[3]; H[i + 7] = c[4]; H[i + 8] = c[5];
      H[i + 9] = c[6]; H[i + 10] = c[7]; H[i + 11] = c[8];
      return true;
    },
    ygsScript: scriptSync,
    ygsEffectString(code, idx) { const s = effectStrings[code]; return (s && s[idx]) || ""; },
    ygsLog(s) { if (!/ShuffleDeck|yield/.test(s)) console.log(s); },
  });
  if (!M.HEAP32) M.HEAP32 = new Int32Array(M.HEAPU8.buffer);
}

function heap32() { // memory can grow: refresh the view
  if (!M.HEAP32 || M.HEAP32.buffer !== M.HEAPU8.buffer) M.HEAP32 = new Int32Array(M.HEAPU8.buffer);
}

async function step() {
  for (;;) {
    heap32();
    const st = JSON.parse(M.UTF8ToString(M._ygs_step()));
    if (!st.think) return post("state", { state: st });
    post("state", { state: Object.assign(st, { partial: true }) });
    const best = await think(st.think);
    M._ygs_choose(best);
  }
}

// ------------------------------------------------------------------ thinking ahead
// ------------------------------------------------------------------ computer against computer (tournaments): cfg.auto
// Messages in:  {type:"hold", on}  waits after the current decision, or goes on
// Messages out: {type:"auto", turn, lp}  each turn   {type:"done", winner, turn, lp, reason}  winner: engine player 0/1, 2 = draw
// 10 play-outs per option are as strong as 20 (docs/agents.md, Speed) and take half the time.
const AUTO_PLAYOUTS = 10, AUTO_MS = 3000, AUTO_TURNS = 60, AUTO_DECISIONS = 1500;
let hold = false;
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function autoPlay() {
  for (let turn = -1, n = 0; ; n++) {
    heap32();
    const st = JSON.parse(M.UTF8ToString(M._ygs_step())), lp = st.board ? st.board.map((b) => b.lp) : [0, 0];
    if (st.turn !== turn) { turn = st.turn; post("auto", { turn, lp }); }
    // a duel that doesn't end is decided by life points
    if (!st.think || st.turn > AUTO_TURNS || n > AUTO_DECISIONS)
      return post("done", { winner: st.winner >= 0 ? st.winner : lp[0] > lp[1] ? 0 : lp[1] > lp[0] ? 1 : 2, turn: st.turn, lp, reason: st.winner >= 0 ? st.reason : -1 });
    do await pause(hold ? 200 : 0); while (hold);
    const best = await think(st.think, AUTO_PLAYOUTS, AUTO_MS);
    M._ygs_choose(best);
  }
}

const PLAYOUTS = 20;    // per option, on average
const MAX_MS = 6000;    // longest think about one decision; the best option so far is played
let helpers = [];
let memory = null;      // the duel at the decision being thought about

const saveMemory = () => M.HEAPU8.slice(0, M._ygs_heap_end());
function loadMemory(m) {
  if (M.HEAPU8.length < m.length) M._malloc(m.length); // makes the memory grow; what malloc noted is overwritten below
  M.HEAPU8.set(m);
  heap32();
}
function playOut(opt, k) { // always leaves the duel as it was
  try { const v = M._ygs_rollout(opt, k); return v >= 0 ? v : null; }
  catch (e) { return null; }
  finally { loadMemory(memory); }
}

function startHelpers(codes) {
  if (helpers.length || typeof Worker === "undefined") return;
  const n = Math.max(0, Math.min(3, (self.navigator.hardwareConcurrency || 2) - 1));
  const some = {}, names = {}; // the cards that can turn up in a play-out: both decks and tokens
  for (const c in cards) if (codes.has(+c) || cards[c][2] & 0x4000) { some[c] = cards[c]; if (effectStrings[c]) names[c] = effectStrings[c]; }
  for (let i = 0; i < n; i++) {
    try {
      const w = new Worker(self.location.href), h = { w, ready: false, wait: null };
      w.onmessage = (ev) => {
        if (ev.data.type === "ready") h.ready = true;
        else if (ev.data.type === "value" && h.wait) { const f = h.wait; h.wait = null; f(ev.data.value); }
      };
      w.onerror = () => { h.ready = false; helpers = helpers.filter((x) => x !== h); if (h.wait) { const f = h.wait; h.wait = null; f(null); } };
      w.postMessage({ type: "helper", cards: some, effectStrings: names, scripts, scriptBase });
      helpers.push(h);
    } catch (e) { return; } // no workers inside workers here: think alone
  }
}

async function think({ n, base }, playouts = PLAYOUTS, ms = MAX_MS) {
  const until = performance.now() + ms, late = () => performance.now() > until;
  memory = saveMemory();
  const team = helpers.filter((h) => h.ready);
  for (const h of team) h.w.postMessage({ type: "load", memory });
  const sum = new Array(n).fill(0), count = new Array(n).fill(0);
  // the rule-based choice gets a small bonus: it wins ties and close calls
  const mean = (o) => count[o] ? sum[o] / count[o] + (o === base ? 0.02 : 0) : -1;
  const run = async (jobs) => {
    const note = ([o], v) => { if (v !== null) { sum[o] += v; count[o]++; } };
    const others = team.map(async (h) => {
      while (jobs.length && !late() && helpers.includes(h)) {
        const j = jobs.shift();
        note(j, await new Promise((ok) => { h.wait = ok; h.w.postMessage({ type: "try", opt: j[0], k: j[1] }); }));
      }
    });
    while (jobs.length && !late()) {
      const j = jobs.shift();
      note(j, playOut(j[0], j[1]));
      if (team.length) await new Promise((ok) => setTimeout(ok, 0)); // let the helpers' answers in
    }
    await Promise.all(others);
  };
  // successive halving, as in runner/search.h: a few play-outs for all, more for the better half, and so on
  let budget = playouts * n, alive = Array.from({ length: n }, (_, i) => i), per = 2, k0 = 0;
  while (budget > 0 && !late()) {
    const jobs = [];
    for (let k = 0; k < per; k++) for (const o of alive) jobs.push([o, k0 + k]);
    k0 += per;
    jobs.length = Math.min(jobs.length, budget);
    budget -= jobs.length;
    await run(jobs);
    if (alive.length <= 2) { per = Math.max(1, Math.floor(budget / alive.length)); continue; }
    alive.sort((a, b) => mean(b) - mean(a));
    alive.length = Math.ceil(alive.length / 2);
    per *= 2;
  }
  memory = null;
  let best = -1;
  for (let o = 0; o < n; o++) if (count[o] && (best < 0 || mean(o) > mean(best))) best = o;
  return best;
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === "helper") {
      self.isHelper = true; cards = m.cards; effectStrings = m.effectStrings; scriptBase = m.scriptBase;
      for (const [k, v] of m.scripts) scripts.set(k, v);
      await loadEngine();
      self.postMessage({ type: "ready" });
    } else if (m.type === "load") { memory = m.memory; loadMemory(memory);
    } else if (m.type === "try") { self.postMessage({ type: "value", value: playOut(m.opt, m.k) });
    } else if (m.type === "start") {
      scriptBase = m.scriptBase;
      if (!cards) {
        post("progress", { text: "Loading card data…" });
        const r = await fetch(m.cardsUrl);
        const data = await r.json();
        cards = data.cards;
        effectStrings = data.strings || {};
      }
      await loadEngine();
      const codes = new Set();
      for (const l of [m.cfg.main0, m.cfg.extra0, m.cfg.main1, m.cfg.extra1]) for (const c of l) {
        codes.add(c);
        const a = cards[c] && cards[c][0];
        if (a) codes.add(a);
      }
      const names = ROOT_SCRIPTS.concat([...codes].map((c) => "c" + c + ".lua"));
      let done = 0;
      await Promise.all(names.map((n) => fetchScript(n).then(() => {
        done++;
        if (done % 10 === 0) post("progress", { text: `Loading card scripts… ${done}/${names.length}` });
      })));
      const c = m.cfg;
      const text = [c.seed, c.flags, c.human, c.main0.join(","), c.extra0.join(","), c.main1.join(","), c.extra1.join(","),
        c.think ? "THINK 1" : "THINK 0", c.auto ? "AUTO 1" : "AUTO 0", c.claude ? "CLAUDE 1" : "CLAUDE 0", "BRAIN", c.brain || "", "YOUR BRAIN", c.yourBrain || ""].join("\n");
      if (net === null && M._ygs_net) {
        try { const r = await fetch("net.bin" + VERSION); net = r.ok ? new Uint8Array(await r.arrayBuffer()) : false; } catch (e) { net = false; }
      }
      if (M._ygs_net) {
        const use = net && c.net !== false ? net : new Uint8Array(0), at = M._malloc(use.length || 1);
        heap32(); M.HEAPU8.set(use, at);
        M._ygs_net(at, use.length);
        M._free(at);
      }
      if (c.think && !c.auto) startHelpers(codes);
      heap32();
      const n = M.lengthBytesUTF8(text) + 1, ptr = M._malloc(n);
      M.stringToUTF8(text, ptr, n);
      heap32();
      const rc = M._ygs_start(ptr);
      M._free(ptr);
      if (rc) throw new Error("The duel could not start (code " + rc + ")");
      await (c.auto ? autoPlay() : step());
    } else if (m.type === "hold") { hold = m.on;
    } else if (m.type === "respond") {
      heap32();
      const b = new Uint8Array(m.bytes), ptr = M._malloc(b.length || 1);
      M.HEAPU8.set(b, ptr);
      M._ygs_respond(ptr, b.length);
      M._free(ptr);
      await step();
    } else if (m.type === "auto") {
      M._ygs_auto();
      await step();
    }
  } catch (e) {
    post("error", { text: String(e && e.message || e) });
  }
};
