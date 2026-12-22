// Runs the duel engine (ygosim.wasm) off the page's main thread.
// Messages in:  {type:"start", cfg, scriptBase}  {type:"respond", bytes}  {type:"auto"}
// Messages out: {type:"progress", text}  {type:"state", state}  {type:"error", text}
"use strict";

const ROOT_SCRIPTS = ["constant.lua", "utility.lua", "archetype_setcode_constants.lua", "card_counter_constants.lua",
  "cards_specific_functions.lua", "chain.lua", "debug_utility.lua", "deprecated_functions.lua", "proc_equip.lua",
  "proc_fusion.lua", "proc_fusion_spell.lua", "proc_gemini.lua", "proc_link.lua", "proc_maximum.lua", "proc_normal.lua",
  "proc_pendulum.lua", "proc_persistent.lua", "proc_ritual.lua", "proc_rush.lua", "proc_skill.lua", "proc_spirit.lua",
  "proc_synchro.lua", "proc_union.lua", "proc_workaround.lua", "proc_xyz.lua"];

let M = null;           // the engine module
let cards = null;       // code -> [alias, setcode, type, atk, def, level, race, attribute, flags]
let effectStrings = {}; // code -> effect names (str1..str16)
let scriptBase = "";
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
  post("progress", { text: "Loading the engine…" });
  importScripts("ygosim.js");
  M = await YGOsimEngine({
    locateFile: (f) => f,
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

function step() {
  heap32();
  const p = M._ygs_step();
  return JSON.parse(M.UTF8ToString(p));
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === "start") {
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
        "BRAIN", c.brain || ""].join("\n");
      heap32();
      const n = M.lengthBytesUTF8(text) + 1, ptr = M._malloc(n);
      M.stringToUTF8(text, ptr, n);
      heap32();
      const rc = M._ygs_start(ptr);
      M._free(ptr);
      if (rc) throw new Error("The duel could not start (code " + rc + ")");
      post("state", { state: step() });
    } else if (m.type === "respond") {
      heap32();
      const b = new Uint8Array(m.bytes), ptr = M._malloc(b.length || 1);
      M.HEAPU8.set(b, ptr);
      M._ygs_respond(ptr, b.length);
      M._free(ptr);
      post("state", { state: step() });
    } else if (m.type === "auto") {
      M._ygs_auto();
      post("state", { state: step() });
    }
  } catch (e) {
    post("error", { text: String(e && e.message || e) });
  }
};
