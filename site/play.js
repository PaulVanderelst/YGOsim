// Play page: you against the computer (the best network of the learning loop, thinking ahead with play-outs), in the browser.
// The duel engine runs in a Web Worker (engine/worker.js + ygosim.wasm). Each time the engine needs a
// decision from you it sends a question (engine message type + raw bytes); this file turns it into
// buttons / card choices and sends back the engine's response bytes.
"use strict";
(() => {
const RULES = { mr2: 853504, mr3: 858112, "mr3-draw": 858112 | 512, mr4: 862208, mr5: 190464, "mr5-draw": 190464 | 512 };
const SCRIPT_BASE = new URLSearchParams(location.search).get("scripts") || "https://raw.githubusercontent.com/ProjectIgnis/CardScripts/master/";
const L = { DECK: 1, HAND: 2, MZONE: 4, SZONE: 8, GRAVE: 0x10, REMOVED: 0x20, EXTRA: 0x40, OVERLAY: 0x80 };
const LOCNAME = { 1: "Deck", 2: "hand", 4: "Monster Zone", 8: "Spell/Trap Zone", 0x10: "GY", 0x20: "banished", 0x40: "Extra Deck", 0x80: "material" };
const PHASE = { 1: "Draw Phase", 2: "Standby Phase", 4: "Main Phase 1", 8: "Battle Phase", 0x10: "Battle Phase", 0x20: "Damage Step", 0x40: "Damage Step", 0x80: "Battle Phase", 0x100: "Main Phase 2", 0x200: "End Phase" };
// The turn as shown in the middle of the field: [short name, phases of the engine]
const STEPS = [["DP", 1], ["SP", 2], ["M1", 4], ["BP", 0xf8], ["M2", 0x100], ["EP", 0x200]];
const M = { RETRY: 1, BATTLECMD: 10, IDLECMD: 11, EFFECTYN: 12, YESNO: 13, OPTION: 14, CARD: 15, CHAIN: 16, PLACE: 18, POSITION: 19,
  TRIBUTE: 20, SORT_CHAIN: 21, COUNTER: 22, SUM: 23, DISFIELD: 24, SORT_CARD: 25, UNSELECT: 26, RPS: 132, RACE: 140, ATTRIB: 141, ANN_CARD: 142, NUMBER: 143 };
const POSNAME = { 1: "Face-up Attack", 2: "Face-down Attack", 4: "Face-up Defense", 8: "Face-down Defense" };

let ENG = null, STR = null;           // engine card data (aliases, card strings) and system strings
let worker = null, S = null;          // the worker and the duel state

// ------------------------------------------------------------------ data helpers
async function loadPlayData() {
  if (ENG) return;
  const [e, s] = await Promise.all([fetch("data/engine-cards.json"), fetch("engine/strings.json")]);
  if (!e.ok) throw new Error("data/engine-cards.json is missing: it is built when the site is deployed.");
  ENG = await e.json(); STR = await s.json(); ENG.neg = new Set(ENG.negates || []);
}
const shown = code => (!DB.byId.has(+code) && ENG && ENG.cards[code] && ENG.cards[code][0]) ? ENG.cards[code][0] : +code;
const cname = code => code ? card(shown(code)).name : "a face-down card";
function descText(d, about) {
  if (!d) return "";
  const code = Math.floor(d / 1048576), idx = d % 1048576;
  if (code > 0) {
    const s = ENG.strings[code] || ENG.strings[shown(code)];
    return (s && s[idx]) || "";
  }
  return (STR.system[d] || "").replace(/%ls/g, about ? cname(about) : "the card") || "Option " + d;
}
class Rd {
  constructor(hex) { this.b = Uint8Array.from((hex.match(/../g) || []).map(h => parseInt(h, 16))); this.v = new DataView(this.b.buffer); this.i = 0; }
  u8() { return this.b[this.i++]; }
  u16() { const x = this.v.getUint16(this.i, true); this.i += 2; return x; }
  u32() { const x = this.v.getUint32(this.i, true); this.i += 4; return x; }
  u64() { const lo = this.u32(), hi = this.u32(); return hi * 4294967296 + lo; }
  loc() { return { con: this.u8(), loc: this.u8(), seq: this.u32(), pos: this.u32() }; }
}
const i32 = (...xs) => { const b = new Uint8Array(4 * xs.length), v = new DataView(b.buffer); xs.forEach((x, k) => v.setInt32(4 * k, x, true)); return b; };
const SPSUMMON_HINT = 509;            // "Select the card(s) to Special Summon"
const cardsResp = idx => { const b = new Uint8Array(8 + 2 * idx.length), v = new DataView(b.buffer); v.setInt32(0, 1, true); v.setUint32(4, idx.length, true); idx.forEach((x, k) => v.setUint16(8 + 2 * k, x, true)); return b; };
const whose = con => con === S.human ? "your" : "opponent's";
const where = o => {
  if (o.loc & L.OVERLAY) { const x = S.board && S.board[o.con] && S.board[o.con].m[o.seq]; return `material of ${x && x.c ? cname(x.c) : whose(o.con) + " Xyz"}`; }
  return o.loc === L.MZONE || o.loc === L.SZONE ? `${whose(o.con)} field` : `${whose(o.con)} ${LOCNAME[o.loc] || "card"}`;
};
// Cards you must not see when choosing them: the opponent's hand/Deck and their face-down cards (Xyz materials are public)
function secret(c) {
  if (c.con === S.human || c.loc & L.OVERLAY) return false;
  if (c.loc & (L.HAND | L.DECK)) return true;
  if (!(c.loc & (L.MZONE | L.SZONE))) return false;
  if (c.pos !== undefined && c.pos & 0xA) return true;
  const z = S.board && S.board[c.con] && (c.loc & L.MZONE ? S.board[c.con].m : S.board[c.con].s), b = z && z[c.seq];
  return !!(b && !b.c);
}
// Key of a card on the field (to pick it by tapping the field); Xyz materials are listed instead
const fieldKey = c => !(c.loc & L.OVERLAY) && c.loc & (L.HAND | L.MZONE | L.SZONE) ? `${c.con}.${c.loc}.${c.seq}` : null;
// Combo book in the engine's text form: "L score t code desc ..." lines and "O first second margin" rules.
function bookKV(b) {
  if (!b) return "";
  const out = (b.lines || []).map(l => "L " + (l.score || 0) + " " + l.steps.map(s => [s[0], s[1], s[2], s[3] || 0].join(" ")).join(" "));
  for (const o of b.order || []) out.push(`O ${o[0]} ${o[1]} ${o[2]}`);
  return out.join("\n");
}
function brainKV(b) {
  if (!b) return "";
  const out = Object.entries(b.global || {}).map(([k, v]) => `g ${k} ${v}`);
  for (const [code, c] of Object.entries(b.cards || {})) out.push(`c ${code} ${c.play ?? 1} ${c.chain ?? 1} ${c.pick ?? 0} ${c.keep ?? 0} ${c.aim ?? 9}`);
  return out.join("\n");
}

// ------------------------------------------------------------------ setup screen
window.playPage = async (app, _arg, params) => {
  stop();
  await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const decks = Store.decks.filter(playable), foes = Store.decks.filter(d => !d.archived);   // you play your own or the app's decks; you can face anyone's
  const last = { me: LS.get("play.me", ""), ai: LS.get("play.ai", "") };
  const pickMe = (deckByName(params.get("deck")) || decks.find(d => d.name === last.me) || decks.find(d => d.mine) || decks[0]).name; // the deck you played last, else one from your crate
  const pickAi = (deckByName(params.get("vs")) || {}).name || (foes.some(d => d.name === last.ai) ? last.ai : (foes.find(d => d.name !== pickMe) || foes[0]).name);
  const sel = { me: pickMe, ai: pickAi, opp: LS.get("play.opp", "computer") === "claude" ? "claude" : "computer" };
  const claudeCfg = await fetch("claude.json" + (BUILD === "dev" ? "" : "?v=" + BUILD)).then(r => r.json()).catch(() => ({}));
  // Claude's crate: one of its decks at random, drawn when the duel starts (you don't know which before)
  const crate = (claudeCfg.crate || ["infernoid"]).map(deckByName).filter(Boolean);
  const claudeDeck = () => crate[Math.floor(Math.random() * crate.length)] || decks[0];
  const aiName = () => sel.opp === "claude" ? "" : sel.ai;
  // The computer's deck: by default one of the same tier as yours (a fair duel), changed with your deck until you pick one yourself
  let aiChosen = !!params.get("vs");
  const rateOf = n => { const m = Store.meta && Store.meta.byDeck && Store.meta.byDeck.get(n); return m && m.ranked ? m.rate : null; };
  const sameTier = () => {
    const r = rateOf(sel.me); if (r == null) return false;
    const me = deckByName(sel.me), t = tierOf(r), same = foes.filter(d => d.name !== sel.me && (d.format || "") === (me.format || "") && rateOf(d.name) != null && tierOf(rateOf(d.name)) === t);
    if (!same.length || (same.some(d => d.name === sel.ai))) return false;
    sel.ai = same[Math.floor(Math.random() * same.length)].name; return true;
  };
  // segmented choice: buttons with data-v; the chosen value is kept in the group's data-v
  const seg = (id, opts, v) => `<div class="seg" id="${id}" role="group" data-v="${v}">${opts.map(([k, t]) => `<button type="button" data-v="${k}" aria-pressed="${k === v}">${t}</button>`).join("")}</div>`;
  const segVal = id => $("#" + id).dataset.v;
  app.innerHTML = `${playTabs("play")}
    <div class="duelset">
      <div class="faceoff" id="pdecks"></div>
      <div class="precord" data-note="me"></div>
      <div class="popts">
        <div class="popt"><span>Opponent</span>${seg("popp", [["computer", "Computer"], ["claude", "Claude"]], sel.opp)}</div>
        <div class="popt"><span>Duel</span>${seg("pmatch", [["0", "Single game"], ["1", "Best of 3"]], LS.get("play.match", "0"))}</div>
        <div class="popt"><span>Goes first</span>${seg("pfirst", [["r", "Random"], ["me", "You"], ["ai", "Opponent"]], "r")}</div>
      </div>
      <details class="popts pmore"><summary>More options</summary>
        <div class="popt"><span>Rules</span><select id="prules" aria-label="Rules"></select></div>
        <label class="ptoggle"><span>Show the computer's moves one by one</span><input id="pack" type="checkbox" ${LS.get("play.ack", "1") === "1" ? "checked" : ""}><i></i></label>
        <label class="ptoggle"><span>Ask me at every chance to chain</span><input id="pask" type="checkbox" ${LS.get("play.askAll", "0") === "1" ? "checked" : ""}><i></i></label>
      </details>
      <button class="btn primary pgo" id="pgo">${ico("run")} Start duel</button>
    </div>`;
  $$(".seg", app).forEach(g => g.onclick = e => { const b = e.target.closest("button"); if (!b) return; g.dataset.v = b.dataset.v; $$("button", g).forEach(x => x.setAttribute("aria-pressed", x === b));
    if (g.id === "popp") { const v = segVal("popp"); sel.opp = v; drawDecks(); notes(); } });
  const rulesFor = () => { const d = deckByName(sel.me); const f = d && formatOf(d); return (f && f.rules) || "mr3"; };
  const drawRules = () => { const r = rulesFor(); $("#prules").innerHTML = Object.keys(RULES).map(k => `<option ${k === r ? "selected" : ""}>${k}</option>`).join(""); };
  const claudeSide = () => `<div class="fside ai"><button type="button" class="fpick" id="pai" aria-label="Claude's crate">
        <span class="fart ccrate">${crate.slice(0, 3).map(d => `<span>${deckArt(d)}</span>`).join("")}</span>
        <span class="fwho">Claude</span><b class="fname">Its crate</b><span class="vbadge"></span><small class="fmeta">${crate.length} decks, one at random</small></button></div>`;
  const side = (k, who) => { const x = deckByName(k === "ai" ? aiName() : sel[k]), locked = k === "ai" && sel.opp === "claude", meta = (metaLine(Store.meta, x.name) || "").replace(/<span class="tbadge[^>]*>[^<]*<\/span>\s*/, ""), mt = Store.meta && Store.meta.byDeck && Store.meta.byDeck.get(x.name), fmt = x.format && x.format !== usualFormat() ? esc(formatOf(x)?.name || x.format) : "";
    return `<div class="fside ${k}"><button type="button" class="fpick" id="p${k}" aria-label="Change ${who}">
        <span class="fart">${deckArt(x)}${locked ? "" : `<span class="fchg">${ico("edit")}</span>`}</span>
        <span class="fwho">${who}</span><span class="fnrow">${mt && mt.ranked ? tierBadge(mt) : NO_TIER}<b class="fname">${esc(deckTitle(x))}</b></span>${verBadge(x) || '<span class="vbadge"></span>'}<small class="fmeta">${[meta, fmt].filter(Boolean).join(" · ")}</small></button></div>`; };
  const drawDecks = () => {
    $("#pdecks").innerHTML = side("me", "Your deck") + `<div class="fvs"><span>VS</span>${matchHtml()}</div>` + (sel.opp === "claude" ? claudeSide() : side("ai", "Computer"));
    // the odds shown are against the deck you will face; "Claude picks" chooses after you, so no odds then
    $("#pme").onclick = () => pickDecks({ title: "Your deck", selected: [sel.me], vs: aiName(), play: true, onPick: n => { sel.me = n; if (!aiChosen) sameTier(); drawRules(); drawDecks(); notes(); } });
    $("#pai").onclick = () => sel.opp === "claude" ? toast(`Claude's crate: ${crate.map(deckTitle).join(", ")}. It plays one of them at random.`) : pickDecks({ title: "Play against", selected: [sel.ai], against: true, random: true, vs: sel.me, vsIsMine: true, onPick: n => { sel.ai = n; aiChosen = true; drawDecks(); notes(); } });
  };
  // matchup of the two chosen decks in the meta tests: your chance
  const matchHtml = () => { if (sel.opp === "claude") return ""; const mu = matchupOf(Store.meta, sel.me, aiName());
    return mu ? `<span class="fmu" title="Win rate of ${esc(deckFull(sel.me))} against ${esc(deckFull(aiName()))}: ${mu.games} computer-vs-computer games in the meta tests"><b style="${heat(mu.rate)}">${pct(mu.rate, 0)}</b><small>${mu.rate >= 0.5 ? "you're favoured" : "they're favoured"}</small></span>` : ""; };
  let duels = [];
  const notes = () => {
    const el = $("[data-note=me]", app); if (!el) return;
    const a = tally(duels.filter(x => x.me === sel.me)), b = tally(duels.filter(x => x.me === sel.me && (sel.opp === "claude" ? x.agent === "claude" : x.ai === aiName())));
    el.innerHTML = a.n ? `<span>With this deck <b>${score(a)}</b></span>${b.n ? `<span>${sel.opp === "claude" ? "Against Claude" : "In this matchup"} <b>${score(b)}</b></span>` : ""}` : "";
  };
  drawRules(); drawDecks(); notes();
  if (!Store.meta) getMeta().then(x => { if (x && $("#pdecks")) { if (!aiChosen) sameTier(); drawDecks(); } });
  else if (!aiChosen && sameTier()) drawDecks();
  loadDuels().then(x => { duels = x; notes(); }).catch(() => {});
  $("#pgo").onclick = async () => {
    const claude = sel.opp === "claude", me = deckByName(sel.me), ai = claude ? claudeDeck() : deckByName(aiName());
    LS.set("play.me", me.name); if (!claude) LS.set("play.ai", ai.name); LS.set("play.opp", sel.opp); LS.set("play.askAll", $("#pask").checked ? "1" : "0"); LS.set("play.ack", $("#pack").checked ? "1" : "0"); LS.set("play.match", segVal("pmatch"));
    const f = segVal("pfirst"), meFirst = f === "me" || (f === "r" && Math.random() < 0.5);
    $("#pgo").disabled = true;
    try { nextClaude = claude; await startDuel(app, me, ai, meFirst, $("#prules").value, $("#pask").checked, segVal("pmatch") === "1" ? newMatch(me, ai) : null); }
    catch (e) { toast(e.message, true); $("#pgo").disabled = false; }
  };
};

function stop() {
  if (worker) { worker.terminate(); worker = null; }
  window.onbeforeunload = null;
}
window.addEventListener("hashchange", () => { if (!location.hash.startsWith("#/play")) stop(); });

// ------------------------------------------------------------------ leaving a duel by mistake
// While a duel is on, an extra history entry catches the phone's back button: it asks before leaving.
// Taps on the menu (Decks, Meta…) ask the same.
const duelOn = () => S && !S.ended && !!$(".duel");
function guardBack() { if (!(history.state && history.state.duel)) history.pushState({ duel: true }, "", location.href); }
function askLeave(then) {
  if ($(".modal.leave")) return;
  const m = document.createElement("div");
  m.className = "modal leave";
  m.innerHTML = `<div class="box plain"><h2>Leave this duel?</h2><p class="muted">The duel isn't finished. Leaving counts as a loss (surrender).</p>
    <div class="row" style="margin-top:12px"><button class="btn primary" data-stay>Keep playing</button><button class="btn" data-go>Surrender and leave</button></div></div>`;
  m.onclick = e => {
    if (e.target === m || e.target.closest("[data-stay]")) return m.remove();
    if (e.target.closest("[data-go]")) { m.remove(); if (duelOn()) finish(1 - S.human, 0, true); then(); }
  };
  document.body.appendChild(m);
  $("[data-stay]", m).focus();
}
window.addEventListener("popstate", () => {
  if (!duelOn() || (history.state && history.state.duel)) return;
  guardBack(); // stay on the duel until the player says so
  askLeave(() => history.go(-2));
});
document.addEventListener("click", e => {
  const a = e.target.closest && e.target.closest('a[href^="#"]');
  if (!a || !duelOn() || a.closest(".duel") || a.getAttribute("href") === location.hash) return;
  e.preventDefault(); e.stopPropagation();
  askLeave(() => { location.hash = a.getAttribute("href"); });
}, true);

// ------------------------------------------------------------------ the duel
// Generation of the learned network the computer plays with (engine/net.json, the best one published by the learning loop)
let netGen = null;
const loadNetGen = async () => { if (netGen === null) try { const h = await (await fetch("engine/net.json" + (BUILD === "dev" ? "" : "?v=" + BUILD))).json(); netGen = h[h.length - 1].generation; } catch { netGen = 0; } return netGen; };
const computerName = () => S && S.claude ? "Claude" : netGen ? `Generation ${netGen}` : "The computer";
let nextClaude = false; // the next duel is against Claude's computer (set by the setup screen)
async function startDuel(app, me, ai, meFirst, rules, askAll, match = null) {
  stop();
  await Promise.all([loadPlayData(), loadNetGen()]);
  const human = meFirst ? 0 : 1;
  const decks = meFirst ? [me, ai] : [ai, me];
  const brain = brainKV(await loadBrain(ai.name)) + "\n" + bookKV(await loadBook(ai.name)), yourBrain = brainKV(await loadBrain(me.name));
  const duel = S = { claude: nextClaude, who: player() || OWNER, human, me, ai, rules, askAll, meFirst, match, queue: Promise.resolve(), sent: 0, board: null, log: [], q: null, sel: [], turn: 0, tp: 0, phase: 0, busy: true, lastEvents: [], ended: false, seen: new Set(),
    ack: LS.get("play.ack", "1") === "1", paneOpen: LS.get("play.pane", "closed") === "open", skip: false, helped: 0 };
  app.innerHTML = `<div class="duel">
    <div class="dfield"><div id="dopp" class="dside opp"></div><div id="dmid" class="dmid"></div><div id="dme" class="dside me"></div><div id="dhand" class="dhand"></div></div>
    <div class="dpanel"><div id="drev" class="drev" hidden aria-live="polite"></div><div id="dq" class="dq"><p class="muted">${match ? `Game ${match.games.length + 1} of the match · ${matchScore(match)}<br>` : ""}Starting… You face ${S.claude ? "Claude" : netGen ? `the computer's best player, generation ${netGen}` : "the computer"}.</p></div>
      <div class="dtools"><button class="btn small" id="dhold" aria-pressed="false" title="Ask me at every chance to respond until the end of this turn">${ico("hand")}<span class="lg"> Hold</span></button><button class="btn small" id="dauto" title="Let the computer answer this one for you" aria-label="Decide for me">${ico("bot")}<span class="lg"> Decide for me</span></button>
        <button class="btn small" id="dmore" aria-label="More" aria-expanded="false">⋯</button>
        <div class="dctl"><button class="btn small" id="dack" title="Show the opponent's moves one by one, or all at once"></button>
          <button class="btn small" id="dlist" title="Also list the choices you can tap on the field"></button>
          <button class="btn small" id="dlogbtn">${ico("scroll")} Log</button><button class="btn small" id="dquit">${ico("flag")} Surrender</button></div></div>
      <div id="dlog" class="dlog"></div></div></div>`;
  scrollTo(0, 0);
  $("#dauto").onclick = () => { if (S.q && !S.busy) { S.helped++; send("auto"); } };
  // Hold: every chance to respond is asked until the end of the turn (to flip a trap at a phase change, chain to your own card...)
  const holdBtn = $("#dhold"), showHold = () => { const on = S.hold === S.turn; holdBtn.setAttribute("aria-pressed", on); holdBtn.classList.toggle("primary", on); };
  holdBtn.onclick = () => { S.hold = S.hold === S.turn ? null : S.turn; showHold(); toast(S.hold === S.turn ? "Holding: you're asked at every chance this turn" : "Hold off"); };
  S.showHold = showHold;
  $("#dquit").onclick = () => { if (!S.ended && confirm("Surrender this duel? It counts as a loss.")) finish(1 - S.human, 0, true); };
  $("#dlogbtn").onclick = () => $(".duel").classList.toggle("showlog");
  $("#dlog").onclick = e => { if (!e.target.closest(".lc")) $(".duel").classList.remove("showlog"); };
  const drawAck = () => { $("#dack").innerHTML = S.ack ? ico("step") + " Opponent: step by step" : ico("fastforward") + " Opponent: all at once"; $("#dlist").innerHTML = ico("list") + (S.paneOpen ? " Listing every choice" : " List every choice"); };
  $("#dlist").onclick = () => { S.paneOpen = !S.paneOpen; LS.set("play.pane", S.paneOpen ? "open" : "closed"); drawAck(); fitPane(); };
  const more = on => { $(".dtools").classList.toggle("open", on); $("#dmore").setAttribute("aria-expanded", on); };
  $("#dmore").onclick = () => more(!$(".dtools").classList.contains("open"));
  $(".duel").addEventListener("click", e => { if (!e.target.closest("#dmore, #dack, #dlist")) more(false); }, true);
  $("#dack").onclick = () => { S.ack = !S.ack; LS.set("play.ack", S.ack ? "1" : "0"); drawAck(); };
  drawAck();
  window.onbeforeunload = () => S.ended ? undefined : "The duel will be lost.";
  guardBack();
  worker = new Worker("engine/worker.js" + (BUILD === "dev" ? "" : "?v=" + BUILD));
  worker.onmessage = ev => {
    const m = ev.data;
    if (m.type === "progress") $("#dq").innerHTML = `<p class="muted">${esc(m.text)}</p>`;
    else if (m.type === "error") { $("#dq").innerHTML = `<div class="notice err">${esc(m.text)}</div>`; S.busy = false; }
    else if (m.type === "state") // one after the other: a thinking opponent sends its moves while you are still looking at the last one
      duel.queue = duel.queue.then(() => { if (S === duel && !S.ended) return onState(m.state); });
  };
  worker.onerror = e => { $("#dq").innerHTML = `<div class="notice err">The engine failed to load: ${esc(e.message || "unknown error")}</div>`; };
  // everything needed to replay the duel exactly (with the answers in S.resps): see web/replay.cpp
  duel.cfg = { seed: Math.floor(Math.random() * 1e9), flags: RULES[rules] || RULES.mr3, human,
    main0: decks[0].main, extra0: decks[0].extra, main1: decks[1].main, extra1: decks[1].extra };
  duel.resps = [];
  worker.postMessage({ type: "start", scriptBase: SCRIPT_BASE, cardsUrl: new URL("data/engine-cards.json", location.href).href,
    cfg: Object.assign({}, duel.cfg, { brain, think: true, yourBrain, claude: !!duel.claude }) });
}

// keep: the pane stays as it is until the next question (choosing materials one by one), so nothing flickers
function send(kind, bytes, keep) {
  if (!worker) return;
  if (S.q && S.q.t === M.IDLECMD) S.special = bytes && S.spOpts && S.spOpts.get([...bytes].join()) || 0; // the monster you Special Summon: its materials are asked next
  S.busy = true; S.q = null;
  const sent = ++S.sent;
  if (keep) $("#dq").onclick = null; else $("#dq").innerHTML = '<p class="muted">…</p>';
  setTimeout(() => { if (S && S.busy && $("#dq") && !S.q && S.sent === sent) $("#dq").innerHTML = '<p class="muted"><span class="spin"></span> The opponent is playing…</p>'; }, 250);
  worker.postMessage(kind === "auto" ? { type: "auto" } : { type: "respond", bytes: [...bytes] });
}

const OPP_MOVES = ["chain", "summon", "spsummon", "flip", "set", "attack"];
async function onState(st) {
  if (st.resps && S.resps) S.resps.push(...st.resps);
  S.busy = !!st.partial; S.sent++;
  S.actKeys = S.pickKeys = S.picked = null; S.onCardClick = null;
  // replay the engine's steps: board after each one; stop on each opponent move until you tap
  for (const e of (st.frames || []).flatMap(f => f.e).concat(st.events || [])) { // whose card or Summon is the newest one
    if (["chain", "summon", "spsummon", "flip"].includes(e.t)) S.newest = e.p; else if (e.t === "phase" || e.t === "turn") S.newest = null;
    if (e.t === "chain") S.newestText = descText(e.d); else if (e.t === "phase" || e.t === "summon") S.newestText = "";
  }
  for (const f of st.frames || []) {
    S.nextBoard = f.b;
    noteRecent(f.e);
    for (const e of f.e) {
      logEvent(e);
      if (e.t === "turn") { S.turn = e.n; S.tp = e.p; if (S.showHold) S.showHold(); }
      if (e.t === "phase") S.phase = e.ph;
    }
    S.board = f.b;
    drawBoard();
    if (S.ack && !S.skip && !S.ended && f.e.some(e => OPP_MOVES.includes(e.t) && e.p !== S.human)) await acknowledge(f.e);
  }
  if (S.ended) return; // surrendered meanwhile
  if (!st.partial) S.skip = false;
  S.nextBoard = null;
  S.board = st.board; S.turn = st.turn; S.tp = st.tp; S.phase = st.phase;
  S.lastEvents = st.events;
  drawBoard();
  if (st.partial) { $("#dq").innerHTML = `<p class="muted"><span class="spin"></span> ${computerName()} is thinking…</p>`; return; }
  if (st.winner >= 0) { finish(st.winner, st.reason); return; }
  if (!st.q) { $("#dq").innerHTML = '<div class="notice err">The engine stopped without a question.</div>'; return; }
  ask(st.q);
}

function finish(winner, reason, gaveUp = false) {
  if (S.ended) return;
  S.ended = true; if (S.closeStep) S.closeStep(); S.q = null; S.actKeys = S.pickKeys = S.picked = null; S.onCardClick = null;
  drawBoard();
  window.onbeforeunload = null;
  if (worker) { worker.terminate(); worker = null; }
  const won = winner === S.human, draw = winner === 2;
  const why = STR && STR.victory[reason] ? ` (${STR.victory[reason]})` : "";
  const m = S.match, res = draw ? "d" : won ? "w" : "l", id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  if (m) m.games.push({ id, r: res, first: S.meFirst });
  const over = m && matchWinner(m);
  const btn = (id, text, main) => `<button class="btn ${main ? "primary" : ""}" id="${id}">${text}</button>`;
  const buttons = !m ? btn("tomatch", "Make it a match", true) + btn("again", "Rematch") + btn("swap", "Other player first") + btn("change", "Change decks")
    : m.t ? (over ? btn("tback", "Back to the tournament", true) : btn("cont", `Continue to game ${m.games.length + 1}`, true) + btn("tback", "Pause: play on later"))
    : over ? btn("newmatch", "New match", true) + btn("change", "Change decks")
    : btn("cont", `Continue to game ${m.games.length + 1}`, true) + btn("change", "Stop here");
  $("#dq").innerHTML = `<div class="result ${won ? "won" : draw ? "" : "lost"}"><h2>${draw ? "Draw" : won ? "You win!" : "You lose"}</h2><div class="muted">Turn ${S.turn}${esc(why)}</div>
    ${m ? `<div class="mscore">${over ? `<b>${over === "w" ? "You win the match" : "The computer wins the match"}</b> · ` : "Match: "}${matchScore(m)}</div>` : ""}
    <div class="row" style="margin-top:10px">${buttons}</div><div id="drec" class="small section"></div></div>`;
  fitPane();
  if ($("#change")) $("#change").onclick = () => { if (location.hash === "#/play") route(); else location.hash = "#/play"; };
  const rec = { id, full: true, at: new Date().toISOString(), ...(S.who !== OWNER ? { p: S.who } : {}), me: S.me.name, ai: S.ai.name, r: draw ? "d" : won ? "w" : "l", first: S.meFirst, turns: S.turn,
    why: gaveUp ? "surrendered" : (STR && STR.victory[reason]) || "", rules: S.rules, list: deckSig(m ? m.me : S.me), agent: S.claude ? "claude" : "think", ...(m ? { match: m.games[0].id, game: m.games.length } : {}), ...(m && m.t ? { tournament: m.t.id } : {}), ...(S.helped ? { helped: S.helped } : {}) };
  if (m && m.t) m.t.played(rec, duelLog(id, won, draw), { won, draw, over, cur: S.me, seen: [...S.seen] }); // saved with your results when the tournament is over: until then the decks stay secret
  else { saveDuelLog(id, won, draw); saveDuel(rec); }
  const on = (id, f) => { const b = $("#" + id); if (b) b.onclick = f; }, { me, ai, meFirst, rules, askAll } = S;
  on("again", () => startDuel($("#app"), me, ai, meFirst, rules, askAll));
  on("swap", () => startDuel($("#app"), me, ai, !meFirst, rules, askAll));
  on("tomatch", () => { const x = newMatch(me, ai); x.games.push({ id, r: res, first: meFirst }); sideScreen($("#app"), x, me, rules, askAll); }); // the game just played is game 1
  on("tback", () => m.t.back());
  on("cont", () => sideScreen($("#app"), m, me, rules, askAll));
  on("newmatch", () => startDuel($("#app"), m.me, m.ai, Math.random() < 0.5, rules, askAll, newMatch(m.me, m.ai)));
}

// ------------------------------------------------------------------ matches: best of three, changing cards with the side deck in between
// me / ai: the decks as they started; every match begins again with those lists. games: { id, r: w|l|d, first } of each game.
const newMatch = (me, ai) => ({ me, ai, games: [] });
const matchWins = (m, r) => m.games.filter(g => g.r === r).length;
const matchWinner = m => matchWins(m, "w") >= 2 ? "w" : matchWins(m, "l") >= 2 ? "l" : null;
const matchScore = m => `you <b>${matchWins(m, "w")}–${matchWins(m, "l")}</b> computer${matchWins(m, "d") ? ` (${matchWins(m, "d")} drawn)` : ""}`;

// What a deck looks like from the other side of the table, counted from its cards: this decides which side cards are good against it.
function deckTraits(d) {
  const cs = d.main.map(card), n = f => cs.filter(f).length, mon = c => c.type & T.MONSTER, has = re => c => re.test(c.ltext || "");
  const gone = has(/(destroyed|sent (from the field )?to the (gy|graveyard)|sent to your (gy|graveyard))[^.]*:? ?[^.]*(special summon|add 1|draw)/);
  return { traps: n(c => c.type & T.TRAP), back: n(c => !mon(c) && (c.type & (T.TRAP | T.CONT | T.FIELD | T.EQUIP | T.QUICK))),
    light: n(c => mon(c) && c.attr & 16), dark: n(c => mon(c) && c.attr & 32), machines: n(c => mon(c) && raceName(c.race) === "Machine"),
    gy: n(c => has(/(from|in) (your|the|either) (gy|graveyard)|(your|either) player's graveyard/)(c)), floats: n(c => mon(c) && gone(c)), search: n(has(/add [^.]*from your deck to your hand/)) };
}
const live = (x, from, to) => 3 * Math.max(0, Math.min(1, (x - from) / (to - from)));
// How useful a card is against a deck: 0 (dead) to 3 (great). Only cards in this table are ever changed by the computer.
const TECH = {
  "Twin Twisters": t => live(t.back, 4, 14), "Mystical Space Typhoon": t => live(t.back, 4, 16), "Dust Tornado": t => live(t.back, 4, 16), "Night Beam": t => live(t.back, 4, 17),
  "Malevolent Catastrophe": t => live(t.back, 6, 18), "Trap Stun": t => live(t.traps, 6, 17), "Denko Sekka": t => live(t.traps, 5, 14), "Wiretap": t => live(t.traps, 3, 14),
  "D.D. Crow": t => live(t.gy, 6, 18), "The Transmigration Prophecy": t => live(t.gy, 6, 20), "Soul Drain": t => live(t.gy, 8, 22), "Light-Imprisoning Mirror": t => live(t.light, 6, 14), "Shadow-Imprisoning Mirror": t => live(t.dark, 7, 15),
  "Dimensional Fissure": t => live(Math.max(t.gy, 2 * t.floats), 8, 20), "Macro Cosmos": t => live(Math.max(t.gy, 2 * t.floats), 8, 20), "Banisher of the Radiance": t => live(Math.max(t.gy, 2 * t.floats), 8, 20),
  "System Down": t => live(t.machines, 8, 13), "Cyber Dragon": t => 1.3 + live(t.machines, 6, 14) / 2, "Thunder King Rai-Oh": t => 0.8 + live(t.search, 4, 12) / 2, "Mistake": t => live(t.search, 5, 14),
  "Ghost Ogre & Snow Rabbit": () => 1.5, "Solemn Strike": () => 1.9, "Super Polymerization": t => live(t.dark, 8, 18), "Compulsory Evacuation Device": () => 1.7,
  "Dimensional Prison": () => 2.2, "Mirror Force": () => 2.2, "Storming Mirror Force": () => 2.3, "Blazing Mirror Force": () => 1.8, "Bottomless Trap Hole": () => 1.5, "Fiendish Chain": () => 1.5, "Breakthrough Skill": () => 1.5,
  "Forbidden Lance": () => 1.2, "Mind Crush": () => 1.2, "Karma Cut": () => 1.3, "Phoenix Wing Wind Blast": () => 1.3, "Lose 1 Turn": () => 1.2, "Threatening Roar": () => 1.2, "Upstart Goblin": () => 1.3, "Starlight Road": () => 0.5,
  "Reckless Greed": () => 1.3, "Pot of Duality": () => 1.4, "One Day of Peace": () => 1.2, "Honest": () => 1.6, "Ryko, Lightsworn Hunter": () => 1.4, "Gorz the Emissary of Darkness": () => 1.3, "Tragoedia": () => 1.3,
};
// The deck changed for this opponent: the best side cards come in for the weakest all-round cards of the main deck. Cards the deck is built on stay.
function autoSide(d, opp) {
  const t = deckTraits(opp), val = id => { const f = TECH[card(id).name]; return f ? f(t) : null; };
  const out = { ...d, main: [...d.main], extra: [...d.extra], side: [...d.side] }, swaps = [];
  const inn = d.side.filter(id => !isExtra(card(id)) && val(id) !== null).sort((a, b) => val(b) - val(a)), cut = d.main.filter(id => val(id) !== null).sort((a, b) => val(a) - val(b));
  for (let i = 0; i < Math.min(inn.length, cut.length, 7) && val(inn[i]) >= val(cut[i]) + 0.4; i++) {
    out.main.splice(out.main.indexOf(cut[i]), 1, inn[i]); out.side.splice(out.side.indexOf(inn[i]), 1, cut[i]); swaps.push([cut[i], inn[i]]);
  }
  return { deck: out, swaps };
}
// Between two games. cur: your deck as it was in the last game.
async function sideScreen(app, match, cur, rules, askAll) {
  stop(); S = null;
  app.innerHTML = '<p class="muted"><span class="spin"></span> Opening your side deck…</p>';
  await loadTexts();
  const d = { ...cur, main: [...cur.main], extra: [...cur.extra], side: [...cur.side] }, last = match.games[match.games.length - 1], start = match.me;
  const hidden = match.t, known = hidden ? seenDeck(match.t.seen()) : match.ai; // in a tournament you only know the cards you saw
  const ai = autoSide(match.ai, match.me); // the computer changes its deck too, against the deck it saw
  const choose = last.r === "l"; // the loser chooses who begins
  let note = "", first = last.r === "l" ? true : last.r === "w" ? false : !last.first;
  const moved = () => { const left = [...d.main, ...d.extra]; for (const id of [...start.main, ...start.extra]) { const i = left.indexOf(id); if (i >= 0) left.splice(i, 1); } return left.length; };
  const draw = () => {
    const y = scrollY, dm = d.main.length - start.main.length, dx = d.extra.length - start.extra.length, n = moved();
    const need = (x, what) => x > 0 ? `Take ${x} card${x > 1 ? "s" : ""} out of the ${what} deck` : x < 0 ? `Put ${-x} card${x < -1 ? "s" : ""} into the ${what} deck` : "";
    const todo = [need(dm, "main"), need(dx, "extra")].filter(Boolean).join(" · ");
    const zone = (name, title, ids, goal) => `<div class="zone ${name}"><h4>${title} (${ids.length}${goal !== undefined && goal !== ids.length ? " of " + goal : ""})</h4>${ids.length ? `<div class="dgrid x15">${sortCards(ids).map(id => tile(id, { zone: name })).join("")}</div>` : '<div class="empty">Empty</div>'}</div>`;
    app.innerHTML = `<div class="sidescreen"><div class="head"><div><h1>Game ${match.games.length + 1}</h1><div class="muted">${matchScore(match)} · against ${esc(hidden ? hidden.opp : match.ai.name)}</div></div></div>
      <div class="panel"><p style="margin-top:0">${start.side.length ? "Tap a card to move it between your deck and your side deck. Hold it to read it." : `This deck has no side deck. Add one on its <a href="#/edit/${encodeURIComponent(start.name)}">edit page</a> for the next match.`}
        <span class="muted">${ai.swaps.length ? `The computer changed ${ai.swaps.length} card${ai.swaps.length > 1 ? "s" : ""}.` : "The computer keeps its deck."}</span></p>
        ${start.side.length ? `<div class="row"><button class="btn small" id="sauto">${ico("bulb")} Suggest changes</button><button class="btn small" id="sreset" ${n ? "" : "disabled"}>Original deck</button></div>${note ? `<p class="small" style="margin-bottom:0">${note}</p>` : ""}` : ""}</div>
      <div class="deckview flat section"><div>${zone("side", "Side", d.side)}${zone("main", "Main", d.main, start.main.length)}${zone("extra", "Extra", d.extra, start.extra.length)}</div></div>
      <div class="sidebar2"><div class="small">${todo ? `<b class="neg">${todo}</b>` : `<b>${n ? `${n} card${n > 1 ? "s" : ""} changed` : "No cards changed"}</b>`}
        ${choose ? `<label class="check">You lost, so you choose: <select id="sfirst"><option value="1">I go first</option><option value="0" ${first ? "" : "selected"}>computer first</option></select></label>` : `<div class="muted">${first ? "You go" : "The computer goes"} first${last.r === "w" ? ": it lost the last game" : ""}</div>`}</div>
        <div class="row"><button class="btn" id="sstop">${hidden ? "Pause" : "Stop here"}</button><button class="btn primary" id="sgo" ${todo ? "disabled" : ""}>${ico("run")} Start game ${match.games.length + 1}</button></div></div></div>`;
    scrollTo(0, y);
    $$(".sidescreen .tile").forEach(el => el.onclick = () => {
      const id = +el.dataset.id, z = el.dataset.z, to = z !== "side" ? "side" : isExtra(card(id)) ? "extra" : "main";
      d[z].splice(d[z].indexOf(id), 1); d[to].push(id); draw();
    });
    const set = (x, text = "") => { note = text; for (const z of ["main", "extra", "side"]) d[z] = [...x[z]]; draw(); };
    if ($("#sauto")) $("#sauto").onclick = () => { const x = autoSide(start, known);
      set(x.deck, x.swaps.length ? `<b>In:</b> ${esc(countNames(x.swaps.map(s => s[1])))}<br><b>Out:</b> ${esc(countNames(x.swaps.map(s => s[0])))}` : hidden ? "Nothing in your side deck is clearly better against the cards you saw." : "Nothing in your side deck is clearly better against this deck."); };
    if ($("#sreset")) $("#sreset").onclick = () => set(start);
    if ($("#sfirst")) $("#sfirst").onchange = e => { first = e.target.value === "1"; };
    $("#sstop").onclick = () => { if (hidden) return hidden.back(); if (location.hash === "#/play") route(); else location.hash = "#/play"; };
    $("#sgo").onclick = async e => { e.target.disabled = true; try { if (match && match.t) nextClaude = !!match.claude; await startDuel(app, d, ai.deck, first, rules, askAll, match); } catch (x) { toast(x.message, true); e.target.disabled = false; } };
  };
  scrollTo(0, 0); draw();
}
// A deck guessed from the cards seen so far, repeated up to 40 cards so that it can be judged like a real one
const seenDeck = ids => { const l = ids.filter(id => DB.byId.has(id) && !isExtra(card(id))); return { main: l.length ? Array.from({ length: 40 }, (_, i) => l[i % l.length]) : [], extra: [], side: [] }; };
const countNames = ids => [...groupBy(ids, id => card(id).name)].map(([n, l]) => `${l.length} ${n}`).join(", ");

// The whole duel (seed, every answer, the log you saw) in results/duels/<id>.json, to look into a game afterwards.
async function saveDuelLog(id, won, draw) {
  const x = duelLog(id, won, draw);
  // kept on the device until it's sent (offline, or if GitHub is unreachable): see outboxAdd in app.js
  if (x) await outboxAdd(x.path, x.text, x.message);
}
function duelLog(id, won, draw) {
  if (!S.cfg) return null;
  const text = h => h.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
  const rec = { id, at: new Date().toISOString(), player: S.who, ...(S.match ? { match: S.match.games[0].id, game: S.match.games.length } : {}), me: S.me.name, ai: S.ai.name, result: draw ? "draw" : won ? "won" : "lost", agent: S.claude ? "claude" : "think",
    rules: S.rules, turns: S.turn, cfg: S.cfg, resps: S.resps, log: S.log.map(text) };
  return { path: `results/duels/${id}.json`, text: JSON.stringify(rec) + "\n", message: `Duel log: ${S.me.name} vs ${S.ai.name}` };
}

// Adds the duel to your results and shows how you stand with this deck.
async function saveDuel(duel) {
  const saving = changeDuels(duel);
  const list = await loadDuels(S.who).catch(() => [duel]), box = $("#drec");
  if (!box) return;
  const a = tally(list.filter(x => x.me === duel.me)), b = tally(list.filter(x => x.me === duel.me && x.ai === duel.ai));
  box.innerHTML = `<div>${esc(deckFull(duel.me))}: <b>${score(a)}</b> · against ${esc(deckFull(duel.ai))}: <b>${score(b)}</b> · <a href="#/record">My results</a></div><div class="muted" id="dsaved">Saving…</div>`;
  fitPane();
  const ok = await saving, el = $("#dsaved");
  if (el) el.textContent = ok ? "✓ Saved to your results" : cfg.token ? "Saved in this browser; it will be sent to GitHub later" : S.who === OWNER ? "Saved on this device only. Connect it in Settings to save automatically" : `Saved on this device. Send your results to ${OWNER} from My results`;
}

// One opponent move, told in the pane; the cards it is about are marked on the field. Tap the field or "Next" to go on.
function acknowledge(events) {
  return new Promise(done => {
    const field = $(".dfield"), dq = $("#dq");
    if (!field) return done();
    const main = events.find(e => OPP_MOVES.includes(e.t) && e.p !== S.human && e.c) || events.find(e => e.c);
    dq.classList.remove("strip");
    dq.innerHTML = `<div class="step theirs">${main && main.c ? `<img src="${img(shown(main.c))}" alt="" data-id="${shown(main.c)}" onerror="this.style.display='none'">` : ""}
      <div>${describe(events).map(x => `<div>${x.t}</div>`).join("")}</div></div>
      <div class="row qbtns"><button class="btn primary" data-next>Next ▸</button><button class="btn" data-skip>Skip to my move</button></div>`;
    const close = skip => { if (skip) S.skip = true; S.closeStep = null; dq.onclick = null; field.removeEventListener("click", tap, true); document.removeEventListener("keydown", key); done(); };
    const key = e => { if ($(".modal")) return; if (e.key === "Enter" || e.key === " " || e.key === "Escape") { e.preventDefault(); close(e.key === "Escape"); } };
    const tap = e => { e.stopPropagation(); e.preventDefault(); close(false); };
    S.closeStep = close;
    field.addEventListener("click", tap, true);
    document.addEventListener("keydown", key);
    dq.onclick = e => {
      if (e.target.closest("[data-skip]")) return close(true);
      if (e.target.closest("[data-next]")) return close(false);
      if (e.target.matches("img[data-id]")) showCard(+e.target.dataset.id);
    };
  });
}

// ------------------------------------------------------------------ log
function logEvent(e) {
  if (e.t === "spsummon" || e.t === "chain") S.special = 0;
  if (e.c > 0 && e.p === 1 - S.human) S.seen.add(shown(e.c)); // the opponent's cards you have seen
  const t = eventText(e);
  if (!t) return;
  revealPop(e);
  S.log.push(t);
  const el = $("#dlog");
  if (el) {
    const d = document.createElement("div");
    d.className = "ll" + (e.t === "turn" ? " lt" : "");
    d.innerHTML = t;
    el.prepend(d);
    while (el.childElementCount > 300) el.lastElementChild.remove();
  }
}
// The opponent's cards that come out of a hidden place (searched, sent or banished from the deck or the Extra Deck, revealed):
// listed in a strip of the panel below the board, for the whole turn, so you don't have to read the log
function revealPop(e) {
  if (e.t === "turn" && e.p !== S.human) { S.revealed = []; drawRevealed(); return; } // a new turn of the opponent: a fresh strip
  if (e.p === S.human || !(e.c > 0)) return;
  let what = "";
  if (e.t === "reveal") what = e.loc === L.HAND ? "to hand" : "revealed";
  else if (e.t === "move" && (e.from === L.DECK || e.from === L.EXTRA) && (e.to === L.GRAVE || e.to === L.REMOVED))
    what = (e.to === L.GRAVE ? "to GY" : "banished") + (e.from === L.EXTRA ? " (Extra)" : "");
  if (!what) return;
  (S.revealed = S.revealed || []).push({ id: shown(e.c), name: cname(e.c), what });
  drawRevealed();
}
function drawRevealed() {
  const el = $("#drev"); if (!el) return;
  const list = S.revealed || [];
  el.hidden = !list.length;
  el.innerHTML = list.length ? `<span class="drt">Opponent's cards<br>out of the deck</span>${list.map(x => `<button type="button" class="drc" data-rid="${x.id}" title="${esc(x.name)}: ${esc(x.what)}"><span class="drimg"><i>${esc(x.name)}</i><img src="${img(x.id)}" alt="${esc(x.name)}" onerror="this.remove()"></span><small>${esc(x.what)}</small></button>`).join("")}` : "";
  el.scrollLeft = el.scrollWidth;
  $$("[data-rid]", el).forEach(b => b.onclick = () => showCard(+b.dataset.rid));
}
// Name of the card at a place, from the board (the one before or after the current step)
function cardAt(con, loc, seq, withOwner) {
  const look = b => { if (!b || !b[con]) return undefined; const z = loc === L.MZONE ? b[con].m : loc === L.SZONE ? b[con].s : loc === L.HAND ? b[con].hand : loc === L.GRAVE ? b[con].gy : loc === L.REMOVED ? b[con].ban : null; return z ? z[seq] : undefined; };
  const c = look(S.board) || look(S.nextBoard);
  if (!c) return "";
  const own = withOwner ? (con === S.human ? "your " : "opponent's ") : "";
  return c.c ? `${own}<a class="lc" data-id="${shown(c.c)}">${esc(cname(c.c))}</a>` : `${own}set card`;
}
const MEANINGFUL = ["chain", "summon", "spsummon", "flip", "set", "attack", "target", "damage", "recover", "move", "reveal"];
// Field markers and "Last:" line for a batch of events
function noteRecent(events) {
  const ev = events.filter(e => MEANINGFUL.includes(e.t));
  if (!ev.length) return;
  S.lastKeys = new Set(); S.tgtKeys = new Set();
  for (const e of ev) {
    if (e.p === S.human && e.t !== "target") continue; // mark the opponent's moves; targets of anyone
    if (e.t === "chain" && e.l) S.lastKeys.add(`${e.o}.${e.l}.${e.s}`);
    if (["summon", "spsummon", "flip", "set"].includes(e.t) && e.l) S.lastKeys.add(`${e.p}.${e.l}.${e.s}`);
    if (e.t === "attack") { S.lastKeys.add(`${e.p}.${L.MZONE}.${e.from}`); if (e.to >= 0) S.tgtKeys.add(`${e.tp ?? 1 - e.p}.${L.MZONE}.${e.to}`); }
    if (e.t === "target") for (const [con, loc, seq] of e.x || []) S.tgtKeys.add(`${con}.${loc}.${seq}`);
  }
  const main = [...ev].reverse().find(e => ["chain", "summon", "spsummon", "flip", "attack", "set"].includes(e.t)) || ev[ev.length - 1];
  S.lastLine = eventText(main);
}
// Lines for a batch of events: targets are joined to the activation they belong to
function describe(events) {
  const items = [];
  for (const e of events) {
    const t = eventText(e);
    if (!t) continue;
    if (e.t === "target") { const c = [...items].reverse().find(x => x.e.t === "chain"); if (c) { c.t += " → " + t; continue; } }
    items.push({ e, t });
  }
  return items;
}
// "Just happened" box at the top of the action pane: what happened since your last decision
function justHappened() {
  const ev = (S.lastEvents || []).filter(e => MEANINGFUL.includes(e.t));
  if (!ev.length) return "";
  const items = describe(ev);
  if (!items.length) return "";
  // the latest activation (or move) first and in bold, then the rest, newest first
  const key = [...items].reverse().find(x => x.e.t === "chain") || [...items].reverse().find(x => OPP_MOVES.includes(x.e.t)) || items[items.length - 1];
  const lines = [[key.e, key.t], ...items.filter(x => x !== key).reverse().slice(0, 3).map(x => [x.e, x.t])];
  const main = [...ev].reverse().find(e => e.t === "chain" && e.c) || [...ev].reverse().find(e => e.c);
  const when = `${S.tp === S.human ? "your" : "opponent's"} ${PHASE[S.phase] || "turn"}`;
  return `<div class="jh">${main ? `<img src="${img(shown(main.c))}" alt="" data-id="${shown(main.c)}" onerror="this.style.display='none'">` : ""}
    <div><div class="jht">Just happened · ${esc(when)}</div>${lines.map(([e, t], i) => `<div class="${i ? "older" : "newest"}">${t}</div>`).join("")}</div></div>`;
}

function eventText(e) {
  const V = (p, v, v3) => (p === S.human ? "You " + v : "Opponent " + (v3 || v + "s")), c = code => code ? `<a class="lc" data-id="${shown(code)}">${esc(cname(code))}</a>` : "a card";
  let t = "";
  switch (e.t) {
    case "turn": t = `<b>Turn ${e.n} · ${e.p === S.human ? "your turn" : "opponent's turn"}</b>`; break;
    case "draw": if (e.p === S.human) t = `You draw ${e.c.map(c).join(", ")}`; else t = `Opponent draws ${e.c.length} card${e.c.length > 1 ? "s" : ""}`; break;
    case "summon": t = `${V(e.p, "Normal Summon", "Normal Summons")} ${c(e.c)}`; break;
    case "spsummon": t = `${V(e.p, "Special Summon", "Special Summons")} ${c(e.c)}`; break;
    case "flip": t = `${V(e.p, "Flip Summon", "Flip Summons")} ${c(e.c)}`; break;
    case "set": t = `${V(e.p, "set", "sets")} ${e.p === S.human ? c(e.c) : "a card"}`; break;
    case "chain": t = `${V(e.p, "activate")} ${c(e.c)}${descText(e.d) ? ` <span class="muted">– ${esc(descText(e.d))}</span>` : ""}`; break;
    case "attack": {
      const a = cardAt(e.p, L.MZONE, e.from), d = e.to >= 0 ? cardAt(e.tp ?? 1 - e.p, L.MZONE, e.to) : null;
      t = `${V(e.p, "attack")}${a ? " with " + a : ""}${e.to < 0 ? " directly" : d ? " → " + d : ""}`; break;
    }
    case "target": { const xs = (e.x || []).map(([con, loc, seq]) => cardAt(con, loc, seq, true)).filter(Boolean); if (xs.length) t = `<span class="muted">targeting</span> ${xs.join(", ")}`; break; }
    case "damage": t = `${V(e.p, "take")} <b class="neg">${e.v}</b> damage`; break;
    case "cost": t = `${V(e.p, "pay")} ${e.v} LP`; break;
    case "recover": t = `${V(e.p, "gain")} ${e.v} LP`; break;
    case "reveal": t = `Opponent ${e.loc === L.HAND ? "adds" : "reveals"} ${c(e.c)}${e.loc === L.HAND ? " to their hand" : ""}`; break;
    case "move": if (e.to === L.GRAVE) t = `${c(e.c)} → ${e.p === S.human ? "your" : "opponent's"} GY`; else if (e.to === L.REMOVED) t = `${c(e.c)} is banished`; break;
    case "hint": if (e.h === 4 && e.p !== S.human) t = `Opponent chose: ${esc(descText(e.d))}`; else if (e.h === 8 && e.p !== S.human) t = `Opponent declared ${c(e.d)}`; else if (e.h === 9 && e.p !== S.human) t = `Opponent declared ${e.d}`; break;
    case "win": break;
  }
  return t;
}
document.addEventListener("click", e => { const a = e.target.closest(".lc"); if (a && $(".duel")) showCard(+a.dataset.id); });

// ------------------------------------------------------------------ board
function cardEl(c, o = {}) {
  if (!c) return `<div class="fz ${o.cls || ""}">${o.label ? `<span>${o.label}</span>` : ""}</div>`;
  const p = o.flat ? 0 : c.p, def = o.stats ? p & 0xc : 0, down = p & 0xa, id = c.c ? shown(c.c) : 0;
  const key = o.key ? `data-k="${o.key}"` : "";
  const inner = id ? `<img src="${img(id)}" alt="" onerror="this.remove()"><span class="tname">${esc(card(id).name)}</span>` : "";
  const stats = o.stats && !down && c.a !== undefined ? `<span class="fstat">${c.a}${def ? "/" + c.d : ""}</span>` : "";
  return `<div class="fc ${def ? "def" : ""} ${down ? "down" : ""} ${id ? "" : "back"} ${o.cls || ""}" ${key} ${id ? `data-id="${id}"` : ""}>${inner}${down && id ? '<i class="set">set</i>' : ""}${stats}${c.o ? `<b class="ov">${c.o}</b>` : ""}</div>`;
}
function pile(list, label, key, faceDownBack) {
  const top = list && list.length ? list[list.length - 1] : null;
  return `<div class="pile" data-pile="${key}">${top && !faceDownBack ? cardEl(top, { flat: true }) : top || faceDownBack ? '<div class="fc back"></div>' : '<div class="fz"></div>'}<span class="pl">${label}${list ? " " + list.length : ""}</span></div>`;
}
const recentCls = key => (S.lastKeys && S.lastKeys.has(key) ? "last " : "") + (S.tgtKeys && S.tgtKeys.has(key) ? "tgt " : "");
function drawBoard() {
  if (!S.board || !$("#dme")) return;
  const me = S.board[S.human], op = S.board[1 - S.human];
  const act = S.actKeys || new Set();
  const k = (con, loc, seq) => `${con}.${loc}.${seq}`;
  const row = (p, b, loc, idxs, isMon) => idxs.map(i => {
    const key = k(p, loc, i);
    return cardEl(b[isMon ? "m" : "s"][i], { stats: isMon, key, cls: recentCls(key) + (act.has(key) ? "act " : "") + (S.pickKeys && S.pickKeys.has(key) ? "pick " : "") + (S.picked && S.picked.has(key) ? "picked" : "") });
  }).join("");
  const opP = 1 - S.human, meP = S.human;
  const fieldZone = (p, b) => { const key = k(p, L.SZONE, 5); return cardEl(b.s[5], { key, cls: "fieldz " + (act.has(key) ? "act" : ""), label: "Field" }); };
  const info = (b, who) => `<div class="dinfo"><b class="lp ${b.lp <= 2000 ? "neg" : ""}">${Math.max(0, b.lp)}</b><span>${who}</span><span class="muted small">hand ${b.hand.length} · deck ${b.deck} · extra ${b.extra.length}${b.ban.length ? ` · <a href="#" data-view="ban${who === "You" ? "me" : "op"}">banished ${b.ban.length}</a>` : ""}</span></div>`;
  $("#dopp").innerHTML = `${info(op, "Opponent")}<div class="ohand">${op.hand.map(() => '<div class="fc back sm"></div>').join("")}</div>
    <div class="frow">${pile(op.extra, "Extra", "opextra", op.extra.length > 0)}${row(opP, op, L.SZONE, [4, 3, 2, 1, 0], false)}${pile(null, "Deck " + op.deck, "opdeck", op.deck > 0)}</div>
    <div class="frow">${pile(op.gy, "GY", "opgy")}${row(opP, op, L.MZONE, [4, 3, 2, 1, 0], true)}${fieldZone(opP, op)}</div>`;
  const yours = S.tp === S.human, fresh = S.phase !== S.phaseDrawn; S.phaseDrawn = S.phase;
  $("#dmid").innerHTML = `<div class="phases ${yours ? "mine" : "theirs"}"><span class="turn">Turn ${S.turn} · <b>${yours ? "You" : "Opponent"}</b></span>${STEPS.map(([n, ph]) => ph & S.phase
    ? `<b class="ph on ${fresh ? "fresh" : ""}" aria-current="step">${PHASE[S.phase]}</b>` : `<span class="ph">${n}</span>`).join("")}</div>${S.lastLine ? `<div class="lastline" title="Open the log">Last: ${S.lastLine}</div>` : ""}`;
  $("#dme").innerHTML = `<div class="frow">${fieldZone(meP, me)}${row(meP, me, L.MZONE, [0, 1, 2, 3, 4], true)}${pile(me.gy, "GY", "megy")}</div>
    <div class="frow">${pile(me.extra, "Extra", "meextra", me.extra.length > 0)}${row(meP, me, L.SZONE, [0, 1, 2, 3, 4], false)}${pile(null, "Deck " + me.deck, "medeck", me.deck > 0)}</div>${info(me, "You")}`;
  $("#dhand").innerHTML = me.hand.map((c, i) => { const key = k(meP, L.HAND, i); return cardEl(c, { key, flat: true, cls: recentCls(key) + (act.has(key) ? "act " : "") + (S.pickKeys && S.pickKeys.has(key) ? "pick " : "") + (S.picked && S.picked.has(key) ? "picked" : "") }); }).join("");
  // piles with something to do glow too
  const pileAct = (p, loc, sel) => { if ([...act].some(x => x.startsWith(`${p}.${loc}.`))) { const el = $(sel); if (el) el.classList.add("act"); } };
  pileAct(meP, L.GRAVE, '[data-pile="megy"]'); pileAct(meP, L.REMOVED, '[data-view="banme"]'); pileAct(meP, L.EXTRA, '[data-pile="meextra"]'); pileAct(meP, L.DECK, '[data-pile="medeck"]');
  $(".dfield").onclick = e => {
    if (e.target.closest(".lastline") && !e.target.closest(".lc")) { $(".duel").classList.add("showlog"); $("#dlog").scrollIntoView({ behavior: "smooth", block: "nearest" }); return; }
    const lc = e.target.closest(".lc"); if (lc) return; // handled by the document listener
    const v = e.target.closest("[data-view]");
    if (v) { e.preventDefault(); const b = v.dataset.view.endsWith("me") ? me : op; viewList(v.dataset.view.endsWith("me") ? "Your banished cards" : "Opponent's banished cards", b.ban, v.dataset.view.endsWith("me") ? meP : opP, L.REMOVED); return; }
    const pl = e.target.closest("[data-pile]");
    if (pl) {
      const key = pl.dataset.pile, b = key.startsWith("me") ? me : op;
      const owner = key.startsWith("me") ? meP : opP;
      if (key.endsWith("gy")) return viewList((key.startsWith("me") ? "Your" : "Opponent's") + " GY", b.gy, owner, L.GRAVE);
      if (key === "meextra") return viewList("Your Extra Deck", b.extra, owner, L.EXTRA);
      if (key === "medeck" && [...act].some(x => x.startsWith(`${meP}.${L.DECK}.`))) return cardMenuFor(`${meP}.${L.DECK}`);
      return;
    }
    const c = e.target.closest(".fc[data-k], .fz[data-k]");
    if (c && S.onCardClick && S.onCardClick(c.dataset.k)) return;
    const f = e.target.closest(".fc[data-id]");
    if (f) showCard(+f.dataset.id);
  };
}
function viewList(title, list, owner, loc) {
  const m = document.createElement("div");
  m.className = "modal";
  const acts = S.actKeys || new Set();
  m.innerHTML = `<div class="box plain wide"><h3 style="margin:0 0 8px">${esc(title)} (${list.length})</h3><div class="dgrid x10">${list.map((c, i) => {
    const key = `${owner}.${loc}.${i}`;
    return `<div class="vi ${acts.has(key) ? "act" : ""}" data-k="${key}">${c.c ? tile(shown(c.c)) : '<div class="fc back"></div>'}</div>`;
  }).join("") || '<span class="muted">Empty</span>'}</div><div class="row" style="margin-top:10px"><button class="btn" data-close>Close</button></div></div>`;
  m.onclick = e => {
    if (e.target === m || e.target.closest("[data-close]")) return m.remove();
    const v = e.target.closest(".vi");
    if (!v) return;
    if (S.onCardClick && S.onCardClick(v.dataset.k)) { m.remove(); return; }
    const t = $("[data-id]", v); if (t) showCard(+t.dataset.id);
  };
  document.body.appendChild(m);
}

// ------------------------------------------------------------------ questions
// One pane, always under the hand (phone) or beside the field, never over the board: the question, the choices that
// can't be tapped on the field, and the buttons. Its buttons stay at the same place.
const PHONE = "(max-width: 860px) and (orientation: portrait), (max-height: 500px) and (orientation: landscape)";
function setQ(html, o = {}) {
  const dq = $("#dq"), before = S.drawnQ === S.q && $(".chips, .cpick", dq), at = before ? [before.scrollLeft, before.scrollTop] : null;
  S.drawnQ = S.q; S.menu = null;
  S.actKeys = o.actKeys || null; S.pickKeys = o.pickKeys || null; S.picked = o.picked || null; S.onCardClick = o.onCardClick || null;
  drawBoard();
  dq.innerHTML = (S.moment ? `<div class="moment ${S.tp === S.human ? "mine" : "theirs"}">${S.moment}</div>` : "") + justHappened() + html;
  $$(".jh img[data-id]", dq).forEach(i => i.onclick = e => { e.stopPropagation(); showCard(+i.dataset.id); });
  fitPane();
  const list = at && $(".chips, .cpick", dq);
  if (list) [list.scrollLeft, list.scrollTop] = at;
  $("#dauto").disabled = false;
}
// Choices that don't fit the pane become one row to swipe through.
function fitPane() {
  const dq = $("#dq"), list = $(".chips, .cpick", dq);
  dq.classList.toggle("collapsed", !S.paneOpen);
  dq.classList.remove("strip");
  if (list && matchMedia(PHONE).matches && list.scrollHeight > list.clientHeight + 2) dq.classList.add("strip");
}
window.addEventListener("resize", () => { if ($(".duel") && $("#dq")) fitPane(); });
// A choice label may start with a symbol (⚡ activate, ⚔ battle, ⏩ all at once, ✊✋✌ rock-paper-scissors): drawn as an icon
const LEAD_ICONS = { "⚡": "zap", "⚔": "swords", "⏩": "fastforward", "✊": "rock", "✋": "hand", "✌": "scissors" };
const labelHtml = s => { s = String(s ?? ""); const n = LEAD_ICONS[s[0]]; return n ? ico(n) + " " + esc(s.slice(1).trim()) : esc(s); };
const optChip = (o, i) => `<button class="chip ${o.dup ? "dup" : ""}" data-i="${i}" ${o.code ? `data-id="${shown(o.code)}"` : ""} ${o.key ? `data-k="${o.key}"` : ""}>${o.code ? `<img src="${img(shown(o.code))}" alt="" onerror="this.style.visibility='hidden'">` : ""}<span><b>${o.code ? esc(cname(o.code)) : labelHtml(o.label)}</b>${o.code ? `<small>${labelHtml(o.label)}${o.where ? " · " + esc(o.where) : ""}</small>` : ""}</span></button>`;
// You tapped a glowing card: what it can do, as buttons in the pane.
function cardMenuFor(prefix) {
  const opts = (S.opts || []).filter(o => o.key && (o.key === prefix || o.key.startsWith(prefix + ".")));
  if (!opts.length) return false;
  if (S.menu === prefix) { S.redraw(); return true; } // tapped again: back
  S.menu = prefix; S.picked = new Set([prefix]);
  drawBoard();
  const dq = $("#dq"), code = opts[0].code, same = opts.every(o => o.code === code);
  dq.innerHTML = `<div class="qt">${same ? esc(cname(code)) : "Choose a card"}</div>
    <div class="chips menu">${opts.map(o => same ? `<button class="chip do" data-i="${S.opts.indexOf(o)}"><span><b>${labelHtml(o.label)}</b></span></button>` : optChip({ ...o, key: null }, S.opts.indexOf(o))).join("")}</div>
    <div class="row qbtns"><button class="btn" data-back>Back</button>${same ? "<button class=\"btn\" data-info>Read the card</button>" : ""}</div>`;
  fitPane();
  dq.onclick = e => {
    if (e.target.closest("[data-back]")) return S.redraw();
    if (e.target.closest("[data-info]")) return showCard(shown(code));
    const b = e.target.closest("[data-i]");
    if (b) send("respond", S.opts[+b.dataset.i].resp);
  };
  return true;
}
// Hold a card to read it, anywhere in a duel.
{
  let timer = 0, from = null, held = 0;
  const stopHold = () => { clearTimeout(timer); from = null; };
  document.addEventListener("pointerdown", e => {
    stopHold(); held = 0;
    const c = e.target.closest && $(".duel, .sidescreen") && e.target.closest(".duel [data-id], .sidescreen [data-id], .modal .vi [data-id]");
    if (!c || !+c.dataset.id) return;
    from = [e.clientX, e.clientY];
    timer = setTimeout(() => { held = Date.now(); showCard(+c.dataset.id); }, 450);
  });
  document.addEventListener("pointermove", e => { if (from && Math.hypot(e.clientX - from[0], e.clientY - from[1]) > 10) stopHold(); });
  for (const t of ["pointerup", "pointercancel"]) document.addEventListener(t, () => { stopHold(); if (held) held = Date.now(); });
  document.addEventListener("click", e => { if (held && Date.now() - held < 400) { held = 0; e.preventDefault(); e.stopPropagation(); } }, true);
  document.addEventListener("contextmenu", e => { if (e.target.closest && e.target.closest(".duel [data-id], .sidescreen [data-id], .modal .vi [data-id]") && matchMedia("(pointer: coarse)").matches) e.preventDefault(); });
}
// A question made of a list of options (main phase, battle, chain, yes/no, effect choices...)
function askOptions(title, opts, extraButtons = [], sub = "", listAll = false) {
  S.opts = opts;
  const chip = listAll ? (o, i) => optChip({ ...o, key: null }, i) : optChip;
  S.redraw = () => askOptions(title, opts, extraButtons, sub, listAll);
  const keys = new Set(opts.filter(o => o.key).map(o => o.key));
  setQ(`<div class="qt">${title}</div>${sub ? `<div class="muted small qsub">${sub}</div>` : ""}<div class="chips">${opts.map(chip).join("")}</div>
    ${extraButtons.length ? `<div class="row qbtns">${extraButtons.map((b, i) => `<button class="btn ${b.primary ? "primary" : ""}" data-x="${i}">${labelHtml(b.label)}</button>`).join("")}</div>` : ""}`, {
    actKeys: keys,
    onCardClick: key => cardMenuFor(key),
  });
  $("#dq").onclick = e => {
    const b = e.target.closest("[data-i]");
    if (b) { const o = opts[+b.dataset.i]; if (o.pick) o.pick(); return send("respond", o.resp); }
    const x = e.target.closest("[data-x]");
    if (x) send("respond", extraButtons[+x.dataset.x].resp);
  };
}
// A question where you pick cards from a list
function askCards(title, cands, o) {
  const picked = new Set();
  let last = null; // the card picked last: its name is shown
  const keyOf = fieldKey;
  const valid = () => o.valid ? o.valid([...picked]) : picked.size >= o.min && picked.size <= o.max;
  const draw = () => {
    S.opts = null;
    setQ(`<div class="qt">${title}</div><div class="muted small qsub">${o.sub ? o.sub([...picked]) : `Choose ${o.min === o.max ? o.min : o.min + "–" + o.max}`}${last !== null && picked.has(last) && cands[last].code ? ` · <b>${esc(cname(cands[last].code))}</b>` : ""}</div>
      <div class="cpick ${new Set(cands.map(c => where(c) + (c.extra || ""))).size > 1 ? "mixed" : ""}">${cands.map((c, i) => `<div class="cp ${picked.has(i) ? "on" : ""}" data-c="${i}" ${keyOf(c) ? "data-onfield" : ""}>${c.code && !secret(c) ? tile(shown(c.code)) : '<div class="fc back"></div>'}<small>${esc(where(c))}${c.extra ? " · " + esc(c.extra) : ""}</small></div>`).join("")}</div>
      <div class="row qbtns"><button class="btn primary" id="qok" ${valid() ? "" : "disabled"}>Confirm${o.max > 1 ? ` (${picked.size})` : ""}</button>${readable() ? '<button class="btn" id="qread">Read the card</button>' : ""}${o.cancel ? '<button class="btn" id="qcancel">Cancel</button>' : ""}</div>`, {
      pickKeys: new Set(cands.map(keyOf).filter(Boolean)),
      picked: new Set([...picked].map(i => keyOf(cands[i])).filter(Boolean)),
      onCardClick: key => { const i = cands.findIndex(c => keyOf(c) === key); if (i < 0) return false; toggle(i); return true; },
    });
    $("#dq").onclick = e => {
      const c = e.target.closest("[data-c]");
      if (c) return toggle(+c.dataset.c, e.detail === 2);   // a double click takes it at once
      if (e.target.id === "qread") return showCard(shown(cands[last].code));
      if (e.target.id === "qok") send("respond", o.resp([...picked]));
      if (e.target.id === "qcancel") send("respond", i32(-1));
    };
  };
  const one = o.max === 1 && o.min === 1 && !o.noAutoConfirm;
  // the card picked last can be read before confirming
  const readable = () => last !== null && picked.has(last) && cands[last].code && !secret(cands[last]);
  // A tap picks a card (its name shows, and "Read the card"); Confirm takes it. Tapping it again un-picks it, so reading never
  // takes a card by mistake. A double click takes a single card at once.
  const toggle = (i, now) => {
    if (now && one) return send("respond", o.resp([i]));
    last = i;
    if (picked.has(i)) picked.delete(i);
    else { if (o.max === 1) picked.clear(); if (picked.size < o.max) picked.add(i); }
    draw();
  };
  draw();
}

// What an "activate" choice does, said plainly: "⚡ Activate effect – <what the effect does>"
function actLabel(d) {
  const t = descText(d);
  return t && !/^activate$/i.test(t) ? `⚡ Activate effect – ${t}` : "⚡ Activate effect";
}
function hintText(q, fallback) {
  const h = q.hint ? descText(q.hint) : "";
  return esc(h && !/^Option /.test(h) ? h : fallback);
}

// Why you are asked now, when it isn't because of a card: "Your opponent is leaving Main Phase 1".
// timing: the engine's TIMING_ flags of this moment (only sent with a chain question).
function phaseMoment(timing) {
  const seen = (S.lastEvents || []).filter(e => ["chain", "summon", "spsummon", "flip", "set", "attack", "phase"].includes(e.t) || (e.t === "hint" && e.h === 1));
  const last = seen[seen.length - 1];
  if (last && !["phase", "hint"].includes(last.t)) return ""; // a card or an attack: "Just happened" says it
  const mine = S.tp === S.human, who = mine ? "You are" : "Your opponent is", ph = PHASE[S.phase] || "";
  const say = (verb, name) => `${who} <b>${verb}</b> the <b>${name}</b>`;
  if (timing & 0x4) return say("leaving", ph).replace(" the <b>Main", " <b>Main");
  if (timing & 0x4000010) return say("leaving", "Battle Phase");
  if (timing & 0x8) return say("entering", "Battle Phase");
  if (timing & 0x6000) return "<b>Damage Step</b>" + (last && last.d >= 40 && last.d <= 44 ? `: ${esc(STR.system[last.d]).toLowerCase()}` : "");
  if (timing & 0x1) return say("leaving", "Draw Phase"); // the engine's window after the draw, just before the Standby Phase
  if (timing & 0x10000) return `<b>Draw Phase</b>: ${mine ? "you have" : "your opponent has"} drawn`;
  if ((timing & 0x22) || (last && last.t === "phase" && ph)) return say("entering", ph).replace(" the <b>Main", " <b>Main");
  if (timing & 0x1000000) return "<b>Attack</b>: last chance before the Damage Step";
  if (timing & 0x8000 && !last) return "The chain is resolved";
  return "";
}

function ask(q) {
  S.q = q;
  S.moment = q.t === M.IDLECMD || q.t === M.BATTLECMD ? "" : phaseMoment(0);
  const r = new Rd(q.p), t = q.t;
  // Several monsters summoned at once: their positions are asked one after the other (with nothing but their zones between)
  const run = S.posAsked && !(S.lastEvents || []).some(e => ["chain", "phase", "turn", "attack"].includes(e.t));
  if (t !== M.PLACE && t !== M.DISFIELD) {
    S.posAsked = t === M.POSITION;
    if (t !== M.POSITION || !run && !q.retry) S.posAll = 0;
    if (t !== M.POSITION) S.summoning = 0; // how many monsters you just chose to Special Summon
  }
  if (q.retry) S.posAll = 0;
  if (t !== M.UNSELECT) S.pickRun = null;
  const retry = q.retry ? '<div class="notice err small">That choice was not valid, try again.</div>' : "";
  const loc10 = () => r.loc();
  switch (t) {
    case M.IDLECMD: {
      r.u8();
      const opts = [];
      const list = (ty, label, small, act) => {
        const n = r.u32();
        for (let i = 0; i < n; i++) {
          const code = r.u32(), con = r.u8(), loc = r.u8(), seq = small ? r.u8() : r.u32();
          let lab = label;
          if (act) { const d = r.u64(); r.u8(); lab = actLabel(d); }
          const o = { code, con, loc, seq, label: lab, resp: i32((i << 16) | ty), where: loc === L.HAND ? "" : where({ con, loc }) };
          o.key = loc & (L.HAND | L.MZONE | L.SZONE) ? `${con}.${loc}.${seq}` : loc === L.GRAVE || loc === L.EXTRA || loc === L.DECK ? `${con}.${loc}.${seq}` : null;
          if (ty === 2) { const b = S.board[con].m[seq]; o.label = b && b.p & 0x1 ? "To Defense" : b && b.p & 0x8 ? "Flip to Attack" : "To Attack"; }
          if (ty === 1) S.spOpts.set([...o.resp].join(), code);
          opts.push(o);
        }
      };
      S.spOpts = new Map(); S.special = 0;
      list(0, "Normal Summon"); list(1, "Special Summon"); list(2, "Change position", true); list(3, "Set"); list(4, "Set"); list(5, "", false, true);
      const bp = r.u8(), ep = r.u8();
      const btn = [];
      if (bp) btn.push({ label: "⚔ Battle Phase", resp: i32(6), primary: true });
      if (ep) btn.push({ label: "End turn", resp: i32(7) });
      return askOptions(`${retry}${PHASE[S.phase] || "Main Phase"}: your move`, opts, btn, opts.length ? '<span class="tip">Tap a glowing card or a button below.</span>' : "");
    }
    case M.BATTLECMD: {
      r.u8();
      const opts = [];
      let n = r.u32();
      for (let i = 0; i < n; i++) { const code = r.u32(), con = r.u8(), loc = r.u8(), seq = r.u32(), d = r.u64(); r.u8(); opts.push({ code, con, loc, seq, key: `${con}.${loc}.${seq}`, label: actLabel(d), resp: i32(i << 16) }); }
      n = r.u32();
      const opMons = S.board[1 - S.human].m.filter(Boolean).length;
      for (let i = 0; i < n; i++) { const code = r.u32(), con = r.u8(), loc = r.u8(), seq = r.u8(), direct = r.u8(); opts.push({ code, con, loc, seq, key: `${con}.${loc}.${seq}`, label: opMons ? (direct ? "Attack (can attack directly)" : "Attack") : "Attack directly", resp: i32((i << 16) | 1) }); }
      const m2 = r.u8(), ep = r.u8(), btn = [];
      if (m2) btn.push({ label: "Main Phase 2", resp: i32(2) });
      if (ep) btn.push({ label: "End turn", resp: i32(3) });
      return askOptions(`${retry}Battle Phase`, opts, btn);
    }
    case M.CHAIN: {
      r.u8(); const timely = r.u8(), forced = r.u8(), timing = r.u32() | r.u32();
      S.moment = phaseMoment(timing);
      const n = r.u32(), opts = [];
      for (let i = 0; i < n; i++) { const code = r.u32(), l = loc10(), d = r.u64(); r.u8(); opts.push({ code, con: l.con, loc: l.loc, seq: l.seq, key: l.loc & (L.HAND | L.MZONE | L.SZONE | L.GRAVE | L.REMOVED | L.EXTRA) ? `${l.con}.${l.loc}.${l.seq}` : null, label: actLabel(d), where: where(l), resp: i32(i) }); }
      // your own card or Summon: a card that would only negate it (Solemn Warning) isn't offered
      if (S.newest === S.human && !forced && !q.retry) {
        const keep = opts.filter(o => !(ENG.neg.has(o.code) && (!(ENG.cards[o.code] && ENG.cards[o.code][2] & 1) || /negat/i.test(o.label))));
        if (!keep.length) return send("respond", i32(-1));
        opts.splice(0, opts.length, ...keep);
      }
      // timely (from the engine): how many of these fit this moment: anything while a chain is being built or an attack is
      // declared, effects that just triggered (Scrap Factory), cards meant for this phase. Those are always asked.
      // Asked: when the opponent does something (summons, activates, attacks), when an effect of yours triggers, and once at the
      // opponent's End Phase (the last chance of their turn). Not at every phase change, nor after your own activations:
      // the "Hold" button asks at every chance until the end of the turn.
      const oppActed = S.lastEvents.some(e => ["chain", "summon", "spsummon", "flip", "attack"].includes(e.t) && e.p !== S.human);
      const endPhase = S.tp !== S.human && S.phase === 0x200 && S.endAsked !== S.turn;
      const interesting = timely > 0 || oppActed || endPhase || S.hold === S.turn;
      if (!forced && !S.askAll && !interesting) return send("respond", i32(-1));
      if (endPhase && !oppActed) S.endAsked = S.turn;
      return askOptions(`${retry}${forced ? "Activate an effect" : "Chain an effect?"}`, opts, forced ? [] : [{ label: "No", resp: i32(-1), primary: true }],
        `<span class="tip">${opts.length} card${opts.length > 1 ? "s" : ""} can be activated now – all listed</span>`, true);
    }
    case M.EFFECTYN: {
      r.u8(); const code = r.u32(), l = loc10(), d = r.u64();
      const text = d ? descText(d, code) : `Activate the effect of ${cname(code)}?`;
      return askOptions(`${retry}${esc(text)}`, [{ code, dup: true, label: where(l), resp: i32(1) }], [{ label: "Yes", resp: i32(1), primary: true }, { label: "No", resp: i32(0) }]);
    }
    case M.YESNO: {
      r.u8(); const d = r.u64();
      return askOptions(`${retry}${esc(descText(d))}`, [], [{ label: "Yes", resp: i32(1), primary: true }, { label: "No", resp: i32(0) }]);
    }
    case M.OPTION: {
      r.u8(); const n = r.u8(), opts = [];
      for (let i = 0; i < n; i++) opts.push({ label: descText(r.u64()), resp: i32(i) });
      return askOptions(`${retry}${hintText(q, "Choose an option")}`, opts);
    }
    case M.CARD: {
      r.u8(); const cancel = r.u8(), min = r.u32(), max = r.u32(), n = r.u32(), cands = [];
      for (let i = 0; i < n; i++) { const code = r.u32(), l = loc10(); cands.push({ code, ...l }); }
      return askCards(retry + hintText(q, "Select card(s)"), cands, { min, max: Math.min(max, n), cancel: !!cancel, resp: p => { if (q.hint === SPSUMMON_HINT) S.summoning = p.length; return cardsResp(p); } });
    }
    case M.TRIBUTE: {
      r.u8(); const cancel = r.u8(), min = r.u32(), max = r.u32(), n = r.u32(), cands = [];
      for (let i = 0; i < n; i++) { const code = r.u32(), con = r.u8(), loc = r.u8(), seq = r.u32(), rp = r.u8(); cands.push({ code, con, loc, seq, rp }); }
      const sum = p => p.reduce((s, i) => s + cands[i].rp, 0);
      return askCards(retry + "Select the monster(s) to Tribute", cands, { min, max, cancel: !!cancel, resp: cardsResp, noAutoConfirm: true,
        valid: p => p.length >= 1 && p.length <= max && sum(p) >= min, sub: p => `Tributes needed: ${min}${p.length ? ` · chosen ${sum(p)}` : ""}` });
    }
    case M.UNSELECT: {
      r.u8(); const fin = r.u8(), cancel = r.u8(), min = r.u32(), max = r.u32();
      const n = r.u32(), a = [];
      for (let i = 0; i < n; i++) { const code = r.u32(), l = loc10(); a.push({ code, ...l, idx: i }); }
      const n2 = r.u32(), b = [];
      for (let i = 0; i < n2; i++) { const code = r.u32(), l = loc10(); b.push({ code, ...l, idx: n + i, sel: true }); }
      const summon = q.hint === SPSUMMON_HINT;
      // The engine asks again after every tap, with the chosen cards moved to the end and those that no longer fit left out.
      // Here every card keeps its place for the whole choice: chosen ones get a number, the ones that don't fit are dimmed.
      const id = c => `${c.con}.${c.loc}.${c.seq}.${c.loc & L.OVERLAY ? c.pos : ""}`, sig = l => l.map(id).sort().join(" ");
      const run = S.pickRun && (q.retry || S.pickRun.expect === sig(b)) ? S.pickRun : S.pickRun = { list: [], chosen: [] };
      const now = new Map([...a, ...b].map(c => [id(c), c]));
      if (!b.length) run.list = run.list.filter(c => now.has(id(c)));
      for (const c of [...b, ...a]) if (!run.list.some(x => id(x) === id(c))) run.list.push(c);
      run.chosen = [...run.chosen.filter(k => now.has(k) && now.get(k).sel), ...b.map(id).filter(k => !run.chosen.includes(k))];
      const all = run.list.map(c => now.get(id(c)) || { ...c, sel: false, off: true });
      const take = c => {
        if (c.off) return toast("This card doesn't fit with the ones you chose. Tap a chosen card to take it back.");
        if (summon) S.summoning = b.length + (c.sel ? -1 : 1);
        run.expect = sig(c.sel ? b.filter(x => x !== c) : [...b, c]);
        send("respond", i32(1, c.idx), true);
      };
      S.opts = null;
      const keyOf = fieldKey, more = max > 1 && max <= all.length ? ` of ${min === max ? min : `${min}–${max}`}` : "", names = run.chosen.map(k => now.get(k)).map(c => c.code && !secret(c) ? cname(c.code) : "a card");
      const was = $("#dq .cpick"), at = run.expect !== undefined && was ? [was.scrollLeft, was.scrollTop] : null;
      setQ(`${retry}<div class="qt">${S.special ? `Materials for ${esc(cname(S.special))}` : hintText(q, "Select card(s)")}</div><div class="muted small qsub">${b.length ? `<b>${b.length}${more} chosen</b>: ${esc(names.join(" + "))}${fin ? "" : " · choose another"}` : "Tap the first card"}</div>
        <div class="cpick fixed">${all.map((c, i) => `<div class="cp ${c.sel ? "on" : ""} ${c.off ? "off" : ""}" data-c="${i}" ${keyOf(c) ? "data-onfield" : ""}>${c.sel ? `<i class="cpn">${run.chosen.indexOf(id(c)) + 1}</i>` : ""}${c.code && !secret(c) ? tile(shown(c.code)) : '<div class="fc back"></div>'}<small>${esc(where(c))}</small></div>`).join("")}</div>
        <div class="row qbtns">${fin ? `<button class="btn primary" id="qfin">Done${b.length ? ` (${b.length})` : ""}</button>` : ""}${cancel && !fin ? '<button class="btn" id="qfin">Cancel</button>' : ""}</div>`, {
        pickKeys: new Set(a.map(keyOf).filter(Boolean)), picked: new Set(b.map(keyOf).filter(Boolean)),
        onCardClick: key => { const c = all.find(x => keyOf(x) === key); if (!c) return false; take(c); return true; },
      });
      for (const [i, k] of run.chosen.entries()) { const f = keyOf(now.get(k)), el = f && $(`.fc[data-k="${f}"]`); if (el) el.insertAdjacentHTML("beforeend", `<i class="cpn">${i + 1}</i>`); }
      const box = $("#dq .cpick"); if (box && at) [box.scrollLeft, box.scrollTop] = at;
      $("#dq").onclick = e => {
        const c = e.target.closest("[data-c]");
        if (c) return take(all[+c.dataset.c]);
        if (e.target.id === "qfin") { if (summon) S.summoning = b.length; send("respond", i32(-1)); }
      };
      return;
    }
    case M.SUM: {
      r.u8(); const mode = r.u8(), acc = r.u32() & 0xffff, min = r.u32(), max = r.u32();
      const must = [], cands = [];
      let n = r.u32();
      for (let i = 0; i < n; i++) { const code = r.u32(), l = loc10(), p = r.u32(); must.push({ code, ...l, p }); }
      n = r.u32();
      for (let i = 0; i < n; i++) { const code = r.u32(), l = loc10(), p = r.u32(); cands.push({ code, ...l, p, extra: `value ${p & 0xffff}${p >> 16 ? " or " + (p >> 16) : ""}` }); }
      const mustSum = must.reduce((s, c) => s + (c.p & 0xffff), 0);
      const sum = p => mustSum + p.reduce((s, i) => s + (cands[i].p & 0xffff), 0);
      return askCards(retry + hintText(q, "Select cards"), cands, { min: 1, max: Math.max(1, Math.min(cands.length, max || cands.length)), resp: cardsResp, noAutoConfirm: true,
        valid: p => p.length > 0, sub: p => `Total ${mode ? "at least" : "exactly"} ${acc}${must.length ? ` (includes ${must.map(c => cname(c.code)).join(", ")})` : ""} · chosen ${sum(p)}` });
    }
    case M.POSITION: {
      r.u8(); const code = r.u32(), pos = r.u8(), opts = [];
      if (S.posAll & pos) return send("respond", i32(S.posAll)); // "All in Attack" answered it
      const several = S.summoning > 1 || run || /special summon.*\bmonsters\b/i.test(S.newestText || ""); // e.g. Rescue Rabbit: "Special Summon 2 … Monsters"
      for (const b of [1, 2, 4, 8]) if (pos & b) opts.push({ label: POSNAME[b], resp: i32(b) });
      if (several) for (const [b, l] of [[1, "All in Attack"], [4, "All in Defense"]]) if (pos & b) opts.push({ label: `⏩ ${l}`, resp: i32(b), pick: () => { S.posAll = b; } });
      return askOptions(`${retry}Battle position of ${esc(cname(code))}`, opts);
    }
    case M.RACE: case M.ATTRIB: {
      r.u8(); const cnt = r.u8(), av = t === M.RACE ? r.u64() : r.u32();
      const names = t === M.RACE ? RACES.map((n, i) => [i, n]) : Object.entries(ATTR).map(([v, n]) => [Math.log2(+v), n]);
      const avail = names.filter(([b]) => Math.floor(av / 2 ** b) % 2 === 1);
      S.opts = null;
      setQ(`${retry}<div class="qt">Declare ${cnt > 1 ? cnt + " " : ""}${t === M.RACE ? "Type" : "Attribute"}${cnt > 1 ? "s" : ""}</div><div class="pick">${avail.map(([b, n]) => `<label><input type="checkbox" value="${b}">${esc(n)}</label>`).join("")}</div><div class="row qbtns"><button class="btn primary" id="qok">Confirm</button></div>`);
      $$("#dq .pick input").forEach(i => i.onchange = () => i.parentElement.classList.toggle("on", i.checked));
      $("#dq").onclick = e => {
        if (e.target.id !== "qok") return;
        const bits = $$("#dq input:checked").map(i => +i.value);
        if (bits.length !== cnt) return toast(`Choose ${cnt}`, true);
        let v = 0; for (const b of bits) v += 2 ** b;
        send("respond", t === M.RACE ? i32(v % 4294967296, Math.floor(v / 4294967296)) : i32(v | 0));
      };
      return;
    }
    case M.ANN_CARD: {
      S.opts = null;
      setQ(`${retry}<div class="qt">Declare a card name</div><input id="qname" type="search" placeholder="Type a card name" autocomplete="off"><div id="qres" class="chips"></div>`);
      const inp = $("#qname");
      inp.oninput = () => {
        const s = inp.value.trim().toLowerCase();
        const res = s.length < 2 ? [] : DB.list.filter(c => c.lname.includes(s)).slice(0, 12);
        $("#qres").innerHTML = res.map(c => `<button class="chip" data-code="${c.id}"><img src="${img(c.id)}" alt="" onerror="this.style.visibility='hidden'"><span><b>${esc(c.name)}</b></span></button>`).join("");
      };
      $("#dq").onclick = e => { const b = e.target.closest("[data-code]"); if (b) send("respond", i32(+b.dataset.code)); };
      inp.focus();
      return;
    }
    case M.NUMBER: {
      r.u8(); const n = r.u8(), opts = [];
      for (let i = 0; i < n; i++) opts.push({ label: String(r.u64()), resp: i32(i) });
      return askOptions(`${retry}${hintText(q, "Declare a number")}`, opts);
    }
    case M.RPS:
      return askOptions("Rock, paper, scissors", [{ label: "✊ Rock", resp: i32(2) }, { label: "✋ Paper", resp: i32(3) }, { label: "✌ Scissors", resp: i32(1) }]);
    default: // zone choices and anything rare: let the computer pick sensibly for you
      return send("auto");
  }
}
// for tournament.js
window.YGSPlay = { RULES, SCRIPT_BASE, brainKV, autoSide, newMatch, startDuel: (...a) => { nextClaude = !!(a[6] && a[6].claude); return startDuel(...a); } /* tournaments: Claude only when it is your opponent */, sideScreen, stop, state: () => S && !S.ended && $(".duel") ? { on: true, busy: S.busy } : { on: false } };
})();
