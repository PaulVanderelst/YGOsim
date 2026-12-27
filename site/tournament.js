// Tournaments (#/play/tournament): direct elimination, best of three with side decks. You play your matches on the usual duel
// screen (play.js); the other players are computers and their duels are really played, on this device, in Web Workers that run the
// duel engine with the computer on both sides (engine/worker.js, cfg.auto). Every finished game is saved on the device, so a
// tournament can be left between two games and goes on later; a game that was interrupted is played again from the start.
// Nobody's deck is shown before the tournament is over. Your duels are held back until then and saved with your results at the end.
"use strict";
(() => {
const NAMES = ["Amara", "Bruno", "Chloé", "Dario", "Elif", "Felix", "Greta", "Hugo", "Ines", "Jonas", "Kaya", "Lucas", "Mila", "Noah", "Oona", "Pablo", "Quinn", "Rosa", "Sami", "Tess", "Umar", "Vera", "Wout", "Xenia", "Yara", "Zeno", "Alba", "Boris", "Celia", "Dries", "Esra", "Finn", "Gita", "Hannes", "Iris", "Jules"];
const ROUNDS = [[2, "4 players"], [3, "8 players"], [4, "16 players"], [5, "32 players"]];
const roundName = (left, short) => left === 1 ? "Final" : left === 2 ? (short ? "Semis" : "Semi-finals") : left === 4 ? (short ? "Quarters" : "Quarter-finals") : short ? "Last " + 2 * left : "Round of " + 2 * left;
const LOGS = "ygosim-tournament"; // your duel logs, held back until the end
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ------------------------------------------------------------------ the tournament
// T: { id, at, who, rules, rounds, paused, players: [{ n: name, you, deck: {name, main, extra, side} }],
//      m: [round][match] = { a, b: player numbers (null: not known yet), g: [{ w: "a"|"b"|"d", t: turns, lp }], win: "a"|"b"|null, lot },
//      my: { games, first, cur, seen } your match, held: [your duels], done, champion }
let T = null;
const key = who => "tournament." + who, histKey = who => "tournaments." + who;
const LS_PREFIX = "ygosim."; // as LS in app.js, but a full storage must be told
const save = () => { if (T) { try { localStorage.setItem(LS_PREFIX + key(T.who), JSON.stringify(T)); } catch (e) { toast("The tournament could not be saved on this device: " + e.message, true); } } };
function load() {
  const who = player() || OWNER;
  if (T && T.who === who) return T;
  haltAll(); T = lsJSON(key(who), null);
  return T;
}
const forget = () => { haltAll(); if (T) localStorage.removeItem(LS_PREFIX + key(T.who)); T = null; };
const wins = (m, s) => m.g.filter(g => g.w === s).length;
const mine = m => m.a !== null && m.b !== null && (T.players[m.a].you || T.players[m.b].you);
const all = () => T.m.flatMap((r, ri) => r.map((m, mi) => ({ m, ri, mi, k: ri + "." + mi })));
const myMatch = () => all().find(x => !x.m.win && mine(x.m));
const youIn = () => { const i = T.players.findIndex(p => p.you); return !all().some(({ m }) => m.win && m[m.win] !== i && (m.a === i || m.b === i)); };

function create(deck, rounds) {
  const size = 2 ** rounds, snap = d => ({ name: d.name, main: [...d.main], extra: [...d.extra], side: [...d.side] });
  const fit = Store.decks.filter(d => d.name !== deck.name && d.main.length >= 40 && d.format === deck.format), pool = shuffle([...fit]);
  if (!fit.length) throw new Error("There is no other deck in this format to play against.");
  while (pool.length < size - 1) pool.push(...shuffle([...fit])); // fewer decks than players: some are brought twice
  const names = shuffle([...NAMES]), players = shuffle([{ n: player() || OWNER, you: true, deck: snap(deck) }, ...pool.slice(0, size - 1).map((d, i) => ({ n: names[i], deck: snap(d) }))]);
  const f = formatOf(deck), m = Array.from({ length: rounds }, (_, r) => Array.from({ length: 2 ** (rounds - 1 - r) }, (_, i) => ({ a: r ? null : 2 * i, b: r ? null : 2 * i + 1, g: [], win: null })));
  T = { id: uid(), at: new Date().toISOString(), who: player() || OWNER, rules: (f && f.rules) || "mr3", rounds, paused: false, players, m, my: null, held: [] };
  save();
}
function advance(ri, mi, side) {
  const m = T.m[ri][mi]; m.win = side;
  if (ri + 1 < T.rounds) T.m[ri + 1][mi >> 1][mi % 2 ? "b" : "a"] = m[side];
  else { T.done = new Date().toISOString(); T.champion = m[side]; }
  save();
  if (T.done) finishUp();
}

// ------------------------------------------------------------------ the computers' matches, in the background
const crew = new Map(); // match key -> { w: worker, turn, lp, side0: "a"|"b", held, fails }
const cores = navigator.hardwareConcurrency || 2;
let ticking = null;
function haltAll() { for (const c of crew.values()) c.w.terminate(); crew.clear(); clearInterval(ticking); ticking = null; }
function startTicking() { if (!ticking && T && !T.done && !T.paused) ticking = setInterval(tick, 400); tick(); }
function tick() {
  if (!T || T.done || T.paused || T.who !== (player() || OWNER)) return haltAll();
  const d = YGSPlay.state(), most = d.on ? 1 : Math.max(1, Math.min(3, cores - 1));
  if (crew.size > most) for (const [k, c] of [...crew].sort((x, y) => x[1].turn - y[1].turn).slice(0, crew.size - most)) { c.w.terminate(); crew.delete(k); } // your duel needs the memory: that game starts again later
  const wait = d.on && d.busy && cores < 6; // your opponent is thinking: it gets the whole device
  for (const c of crew.values()) if (c.held !== wait) { c.held = wait; c.w.postMessage({ type: "hold", on: wait }); }
  if (wait) return;
  for (const x of all()) {
    if (crew.size >= most) break;
    if (x.m.win || x.m.a === null || x.m.b === null || mine(x.m) || crew.has(x.k)) continue;
    const c = { w: null, turn: 0, lp: null, held: false, fails: 0 }; crew.set(x.k, c);
    playGame(x, c);
  }
}
// The next game of a match between two computers. The loser of a game begins the next one; from game 2 on both use their side decks.
async function playGame(x, c) {
  const { m, ri, mi } = x, t = T, alive = () => T === t && crew.get(x.k) === c;
  const lost = why => { // the engine failed: try again with other shuffles, at last the match is decided by lot
    if (!alive()) return;
    console.warn("tournament game", x.k, why);
    if (c.w) c.w.terminate(); c.w = null;
    if (++c.fails < 4) return void setTimeout(() => alive() && playGame(x, c), 1500);
    crew.delete(x.k); m.lot = true; advance(ri, mi, Math.random() < 0.5 ? "a" : "b"); changed();
  };
  try {
    const A = T.players[m.a].deck, B = T.players[m.b].deck, last = m.g[m.g.length - 1];
    await loadCards(); if (last) await loadTexts();
    const a = last ? YGSPlay.autoSide(A, B).deck : A, b = last ? YGSPlay.autoSide(B, A).deck : B;
    const first = !last || last.w === "d" ? (Math.random() < 0.5 ? "a" : "b") : last.w === "a" ? "b" : "a", [p0, p1] = first === "a" ? [a, b] : [b, a];
    const [b0, b1] = await Promise.all([loadBrain(p0.name).catch(() => null), loadBrain(p1.name).catch(() => null)]);
    if (!alive()) return;
    if (!c.w) c.w = new Worker("engine/worker.js" + (BUILD === "dev" ? "" : "?v=" + BUILD));
    c.first = first; c.turn = 0; c.lp = null;
    c.w.onerror = e => lost(e.message || "worker error");
    c.w.onmessage = ev => {
      const r = ev.data;
      if (!alive()) return;
      if (r.type === "error") return lost(r.text);
      const lp = r.lp && (first === "a" ? r.lp : [r.lp[1], r.lp[0]]);
      if (r.type === "auto") { c.turn = r.turn; c.lp = lp; liveDraw(x.k); }
      if (r.type !== "done") return;
      c.fails = 0;
      m.g.push({ w: r.winner > 1 ? "d" : (r.winner === 0) === (first === "a") ? "a" : "b", t: r.turn, lp });
      const over = wins(m, "a") > 1 ? "a" : wins(m, "b") > 1 ? "b" : m.g.length >= 7 ? (wins(m, "a") > wins(m, "b") ? "a" : wins(m, "b") > wins(m, "a") ? "b" : (m.lot = true, Math.random() < 0.5 ? "a" : "b")) : null;
      if (over) { c.w.terminate(); crew.delete(x.k); advance(ri, mi, over); }
      else { save(); playGame(x, c); }
      changed();
    };
    c.w.postMessage({ type: "start", scriptBase: YGSPlay.SCRIPT_BASE, cardsUrl: new URL("data/engine-cards.json", location.href).href,
      cfg: { seed: Math.floor(Math.random() * 1e9), flags: YGSPlay.RULES[T.rules] || YGSPlay.RULES.mr3, human: 0, main0: p0.main, extra0: p0.extra, main1: p1.main, extra1: p1.extra,
        think: true, auto: true, brain: YGSPlay.brainKV(b1), yourBrain: YGSPlay.brainKV(b0) } });
    if (c.held) c.w.postMessage({ type: "hold", on: true });
  } catch (e) { lost(e.message); }
}

// ------------------------------------------------------------------ your matches
async function playMine(app) {
  const x = myMatch(), t = T, { m } = x, me = T.players[m.a].you ? "a" : "b", op = me === "a" ? "b" : "a";
  if (!T.my || T.my.k !== x.k) { T.my = { k: x.k, games: [], first: Math.random() < 0.5, cur: null, seen: [] }; save(); }
  const my = T.my, mt = YGSPlay.newMatch(T.players[m[me]].deck, T.players[m[op]].deck);
  mt.games = my.games;
  mt.t = { id: T.id, opp: T.players[m[op]].n, seen: () => my.seen, back: () => tournamentPage(app),
    played(rec, log, { won, draw, over, cur, seen }) {
      if (T !== t) return;
      m.g.push({ w: draw ? "d" : won ? me : op, t: rec.turns });
      my.cur = { name: cur.name, main: cur.main, extra: cur.extra, side: cur.side || [] }; my.seen = [...new Set([...my.seen, ...seen])];
      T.held.push(rec); save(); // the caches below may fail (private window): the result is safe already
      if (log) holdLog(log).then(() => { if (over) { T.my = null; advance(x.ri, x.mi, over === "w" ? me : op); } });
      else if (over) { T.my = null; advance(x.ri, x.mi, over === "w" ? me : op); }
    } };
  startTicking();
  const rules = T.rules, askAll = LS.get("play.askAll", "0") === "1";
  if (my.games.length) await YGSPlay.sideScreen(app, mt, { ...mt.me, ...my.cur }, rules, askAll);
  else await YGSPlay.startDuel(app, mt.me, mt.ai, my.first, rules, askAll, mt);
}
const logUrl = path => location.origin + "/__ygosim_tournament/" + encodeURIComponent(path);
async function holdLog(log) { try { await (await caches.open(LOGS)).put(logUrl(log.path), new Response(JSON.stringify(log))); } catch {} }
// The tournament is over (or given up): your duels go to your results, as after any other duel.
async function release(held) {
  for (const d of held) changeDuels(d);
  try {
    const c = await caches.open(LOGS);
    for (const k of await c.keys()) { const l = await (await c.match(k)).json(); await outboxAdd(l.path, l.text, l.message); await c.delete(k); }
  } catch {}
}

// ------------------------------------------------------------------ the end, and the tournaments before
// What is kept of a tournament: { id, at, done, who, rounds, players: [[name, deck, you]], m: [[a, b, "a", winsA, winsB]...] by round, champion, reached }
// reached: rounds you won. Saved on the device and in results/tournaments/<id>.json.
const reached = () => { const i = T.players.findIndex(p => p.you); return all().filter(({ m }) => m.win && m[m.win] === i).length; };
function finishUp() {
  haltAll();
  const s = { id: T.id, at: T.at, done: T.done, who: T.who, rounds: T.rounds, players: T.players.map(p => [p.n, p.deck.name, ...(p.you ? [1] : [])]), m: T.m.map(r => r.map(m => [m.a, m.b, m.win, wins(m, "a"), wins(m, "b")])), champion: T.champion, reached: reached() };
  LS.set(histKey(T.who), JSON.stringify([s, ...lsJSON(histKey(T.who), []).filter(x => x.id !== s.id)].slice(0, 60)));
  release(T.held); T.held = []; save(); // changeDuels notes them on this device at once
  outboxAdd(`results/tournaments/${s.id}.json`, JSON.stringify(s) + "\n", `Tournament: ${s.who} ${placeText(s).toLowerCase()} (${s.players.length} players)`);
  toast(`The tournament is over: ${T.players[T.champion].you ? "you won it" : T.players[T.champion].n + " won it"}`);
  changed();
}
const placeText = s => s.reached >= s.rounds ? "Winner" : s.reached === s.rounds - 1 ? "Finalist" : "Out in the " + roundName(2 ** (s.rounds - 1 - s.reached)).toLowerCase().replace(/s$/, "");
async function history(who) {
  const here = lsJSON(histKey(who), []), have = new Map(here.map(x => [x.id, x]));
  try {
    const files = (await listDir("results/tournaments")).filter(f => f.name.endsWith(".json") && !have.has(f.name.slice(0, -5))).slice(-60);
    for (const s of await Promise.all(files.map(f => getJSON(f.path).catch(() => null)))) if (s && s.who === who) have.set(s.id, s);
  } catch {}
  return [...have.values()].sort((a, b) => b.at.localeCompare(a.at));
}

// ------------------------------------------------------------------ the page
let view = null, wake = null; // how far the bracket is scrolled (kept while it redraws); screen kept on while you wait
const onPage = () => /^#\/play\/tournament/.test(location.hash) && !!$(".tour");
function changed() { if (onPage()) draw(); }
async function keepAwake(on) {
  try {
    if (on && !wake && navigator.wakeLock && document.visibilityState === "visible") { wake = await navigator.wakeLock.request("screen"); wake.addEventListener("release", () => { wake = null; }); }
    else if (!on && wake) { await wake.release(); wake = null; }
  } catch { wake = null; }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && onPage() && T && !T.done && !T.paused) keepAwake(true); });
window.addEventListener("hashchange", () => { if (!/^#\/play\/tournament/.test(location.hash)) keepAwake(false); });

window.tournamentPage = async (app, params) => {
  YGSPlay.stop();
  await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  load(); view = null;
  if (params && params.get("t")) return showPast(app, params.get("t"));
  if (!T) return setup(app);
  app.innerHTML = `${playTabs("tournament")}<div class="tour"></div>`;
  draw(); startTicking();
};

const cup = (place, rounds) => `<span class="tcup ${place >= rounds ? "gold" : place === rounds - 1 ? "silver" : place === rounds - 2 && rounds > 2 ? "bronze" : "none"}">${ico("meta")}</span>`;
async function setup(app) {
  keepAwake(false);
  const mineFirst = deckByName(LS.get("play.me", "")) || Store.decks[0]; let deck = activeVersion(mineFirst), rounds = +LS.get("tournament.rounds", "3") || 3;
  app.innerHTML = `${playTabs("tournament")}<div class="tour"><div class="duelset"><div id="tpick"></div>
    <div class="popts"><div class="popt tsize"><span>Rounds</span><div class="seg" id="trounds" role="group">${ROUNDS.map(([r]) => `<button type="button" data-v="${r}" aria-pressed="${r === rounds}">${r}</button>`).join("")}</div></div></div>
    <p class="tinfo muted small" id="tinfo"></p>
    <button class="btn primary pgo" id="tgo">${ico("meta")} Start the tournament</button></div><div id="thist"></div></div>`;
  const info = () => { const n = 2 ** rounds, g = Store.decks.filter(d => d.format === deck.format && d.name !== deck.name).length;
    $("#tinfo").innerHTML = `${n} players, direct elimination, best of 3 with side decks. The others bring random decks${g < n - 1 ? ` (only ${g} fit, so some come twice)` : ""}, and you see them when it's over. Their ${n - 1 - rounds} to ${n - 2} matches are really played on this device while the app is open.${deck.side.length ? "" : ` <b>This deck has no side deck.</b>`}`; };
  const pick = () => { $("#tpick").innerHTML = deckButton("tdeck", deck, "Your deck"); $("#tdeck").onclick = () => pickDecks({ title: "Your deck", selected: [deck.name], onPick: n => { deck = deckByName(n); pick(); info(); } }); };
  pick(); info();
  $("#trounds").onclick = e => { const b = e.target.closest("button"); if (!b) return; rounds = +b.dataset.v; $$("#trounds button").forEach(x => x.setAttribute("aria-pressed", x === b)); info(); };
  $("#tgo").onclick = () => { try { LS.set("tournament.rounds", String(rounds)); LS.set("play.me", deck.name); create(deck, rounds); window.tournamentPage(app); } catch (e) { toast(e.message, true); } };
  const who = player() || OWNER, H = await history(who), el = $("#thist");
  if (!el || !H.length) return;
  const won = H.filter(s => s.reached >= s.rounds).length, fin = H.filter(s => s.reached === s.rounds - 1).length;
  el.innerHTML = `<div class="panel section"><div class="row spread"><h2>Your tournaments</h2><span class="small muted">${H.length} played</span></div>
    <div class="jstats tstats"><div class="jstat"><b class="tg">${won}</b><span>won</span></div><div class="jstat"><b>${fin}</b><span>lost in the final</span></div><div class="jstat"><b>${H.reduce((s, x) => s + x.reached, 0)}</b><span>matches won</span></div></div>
    <div class="tlist">${H.map(s => { const y = s.players.find(p => p[2]), d = new Date(s.at); return `<a class="jrow" href="#/play/tournament?t=${encodeURIComponent(s.id)}">${cup(s.reached, s.rounds)}<div class="grow"><b>${placeText(s)}</b><div class="small muted">${esc(y ? y[1] : "")} · ${s.players.length} players · ${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</div></div></a>`; }).join("")}</div></div>`;
}

// The whole bracket as a tree: one column per round, lines from each match to the next. P: [{ n, deck: name, you }],
// ms: [{ a, b, win, wa, wb, k, lot }]; decks only when `open`; r: the round to scroll to.
function bracket(P, rounds, ms, r, open) {
  // a player's picture: their deck once it is known (yours always, everyone's when the tournament is over), else their emblem
  // knocked-out players can't be met any more, so their deck is shown (the ones you beat included)
  const out = new Set(); for (const rd of ms) for (const m of rd) if (m.win && m.a !== null && m.b !== null) out.add(m.win === "a" ? m.b : m.a);
  const side = (m, s) => { const i = m[s], p = i === null ? null : P[i], shown = p && (open || p.you || out.has(i)), d = shown && deckByName(p.deck);
    return `<div class="tp ${p && p.you ? "you" : ""} ${m.win ? (m.win === s ? "won" : "lost") : ""}">${!p ? '<span class="emb none"></span>' : d ? `<span class="tdk ${p.you ? "you" : ""}" title="${esc(p.deck)}">${deckArt(d)}</span>` : emblem(p.n, i)}<span class="tn"><b>${p ? (p.you ? "You" : esc(p.n)) : "?"}</b>${shown && !p.you ? `<small>${esc(p.deck)}</small>` : ""}</span><b class="ts">${p && m.b !== null && m.a !== null && (m.wa || m.wb) ? m[s === "a" ? "wa" : "wb"] : ""}</b></div>`; };
  const match = m => `<div class="tslot"><div class="tm ${m.you ? "mine" : ""} ${m.win ? "over" : ""}" data-k="${m.k}">${side(m, "a")}${side(m, "b")}<div class="tstate small muted">${m.state || ""}</div></div></div>`;
  const cols = ms.map((rd, ri) => `<div class="tcol ${ri === r ? "now" : ""}" data-r="${ri}"><div class="tcolh">${roundName(2 ** (rounds - 1 - ri), true)}</div><div class="tcolb">${
    ri === rounds - 1 ? match(rd[0]) : Array.from({ length: rd.length / 2 }, (_, j) => `<div class="tpair">${match(rd[2 * j])}${match(rd[2 * j + 1])}</div>`).join("")}</div></div>`).join("");
  return `<div class="ttree" style="--rounds:${rounds}">${cols}</div>`;
}
// scroll the tree so that round r is in view (phones show about two rounds)
function scrollTree(root, r) { const t = $(".ttree", root), c = t && $(`.tcol[data-r="${r}"]`, t); if (t && c && t.scrollWidth > t.clientWidth) t.scrollLeft = Math.max(0, c.offsetLeft - t.offsetLeft - 12); }
function stateText(m, k) {
  if (m.win) return m.lot ? "decided by lot" : "";
  if (m.a === null || m.b === null) return "waiting for the round before";
  if (mine(m)) return "your match";
  const c = crew.get(k);
  return c ? `<span class="spin"></span> game ${m.g.length + 1}${c.turn ? `, turn ${c.turn} · ${c.lp.map(v => Math.max(0, v)).join(" – ")}` : " is starting"}${c.held ? " · waits for your duel" : ""}` : T.paused ? "paused" : "next in line";
}
function liveDraw(k) { const el = onPage() && $(`.tm[data-k="${k}"] .tstate`); if (el) { const [r, i] = k.split(".").map(Number); el.innerHTML = stateText(T.m[r][i], k); } }
function draw() {
  const el = $(".tour"); if (!el || !T) return;
  const app = $("#app"), you = T.players.find(p => p.you), next = T.done ? null : myMatch(), still = youIn(), left = all().filter(({ m }) => !m.win && !mine(m)).length, doneN = all().filter(({ m }) => m.win).length;
  const now = next ? next.ri : T.done ? T.rounds - 1 : T.m.findIndex(r => r.some(m => !m.win)), r = now;
  let head;
  if (T.done) { const c = T.players[T.champion]; head = `<div class="jhero ${c.you ? "on" : ""} thero">${cup(reached(), T.rounds)}<div class="grow"><h2>${c.you ? "You won the tournament!" : `${esc(c.n)} wins the tournament`}</h2><p>${c.you ? `${T.rounds} matches won in a row with ${esc(you.deck.name)}.` : `With ${esc(c.deck.name)}. You: ${placeText({ reached: reached(), rounds: T.rounds }).toLowerCase()}.`}</p><button class="btn primary" id="tnew">New tournament</button></div></div>`; }
  else if (next) { const o = T.players[T.players[next.m.a].you ? next.m.b : next.m.a], s = next.m.g.length, me = T.players[next.m.a].you ? "a" : "b", op = me === "a" ? "b" : "a";
    head = `<div class="jhero on thero"><div class="grow"><h2>${roundName(2 ** (T.rounds - 1 - next.ri))} against ${esc(o.n)}</h2><p>${s ? `The match stands at ${wins(next.m, me)}–${wins(next.m, op)}.` : "Best of 3. You don't know this deck yet."}</p><button class="btn primary" id="tplay">${ico("run")} ${s ? `Continue with game ${s + 1}` : "Play your match"}</button></div></div>`; }
  else head = `<div class="jhero ${T.paused ? "pause" : ""} thero"><div class="grow"><h2>${T.paused ? "Paused" : still ? "Waiting for your next opponent" : "You're out"}</h2><p>${still ? "It's the winner of a match that isn't over yet." : "The others play on until there is a winner, then you see every deck."} ${T.paused ? "" : "Keep the app open."}</p></div></div>`;
  const P = T.players.map(p => ({ n: p.n, deck: p.deck.name, you: p.you }));
  const ms = T.m.map((rd, ri) => rd.map((m, mi) => ({ ...m, wa: wins(m, "a"), wb: wins(m, "b"), k: ri + "." + mi, you: mine(m), state: stateText(m, ri + "." + mi) })));
  el.innerHTML = `${head}<div class="panel section"><div class="row spread"><h2>Bracket</h2><span class="small muted">${doneN} of ${2 ** T.rounds - 1} matches played</span></div>${bracket(P, T.rounds, ms, r, !!T.done)}</div>
    ${T.done ? "" : `<div class="row section tctl">${left || T.paused ? `<button class="btn" id="tpause">${T.paused ? ico("run") + " Continue" : ico("pause") + " Pause"}</button>` : ""}<button class="btn" id="tquit">${ico("flag")} Give up the tournament</button></div>
      <p class="small muted">Saved after every game. You can close the app and go on another day, on this device.</p>`}`;
  const tt = $(".ttree", el); if (tt) { if (view !== null) tt.scrollLeft = view; else scrollTree(el, r); tt.onscroll = () => { view = tt.scrollLeft; }; }
  const on = (id, f) => { const b = $("#" + id); if (b) b.onclick = f; };
  on("tplay", async e => { e.target.disabled = true; if (T.paused) { T.paused = false; save(); } keepAwake(false); try { await playMine(app); } catch (x) { toast(x.message, true); draw(); } });
  on("tpause", () => { T.paused = !T.paused; save(); if (T.paused) haltAll(); else startTicking(); draw(); });
  on("tquit", async () => { if (!confirm("Give up this tournament? The duels you finished are saved with your results.")) return; const held = T.held; forget(); await setup(app); release(held); });
  on("tnew", () => { forget(); setup(app); });
  keepAwake(!T.done && !T.paused && left > 0);
}
async function showPast(app, id) {
  const s = (await history(player() || OWNER)).find(x => x.id === id);
  if (!s) { location.replace("#/play/tournament"); return; }
  const P = s.players.map(([n, deck, you]) => ({ n, deck, you: !!you })), ms = s.m.map((rd, ri) => rd.map(([a, b, win, wa, wb], mi) => ({ a, b, win, wa, wb, k: ri + "." + mi, you: P[a].you || P[b].you })));
  let r = s.rounds - 1; const c = P[s.champion];
  const show = () => {
    app.innerHTML = `${playTabs("tournament")}<p class="small"><a href="#/play/tournament">‹ Tournaments</a></p><div class="jhero ${c.you ? "on" : ""} thero">${cup(s.reached, s.rounds)}<div class="grow"><h2>${c.you ? "You won" : esc(c.n) + " won"}</h2><p>With ${esc(c.deck)}, ${new Date(s.at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}.${c.you ? "" : ` You: ${placeText(s).toLowerCase()}.`}</p></div></div>
      <div class="panel section">${bracket(P, s.rounds, ms, r, true)}</div>`;
    scrollTree(app, r);
  };
  show();
}
})();
