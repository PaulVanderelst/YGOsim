// YGOsim web interface. Everything is stored in the GitHub repository:
//   decks/<name>.ydk (+ .txt, .brain.json), formats/*, results/runs/<id>/run.json
// Fights and training run as GitHub Actions workflows started from here.
"use strict";

// ------------------------------------------------------------------ settings
const LS = {
  get(k, d) { try { const v = localStorage.getItem("ygosim." + k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("ygosim." + k, v); } catch {} },
};
function guessRepo() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  const seg = location.pathname.split("/").filter(Boolean)[0];
  return m ? { owner: m[1], repo: seg || "ygosim" } : { owner: "paulvanderelst", repo: "ygosim" };
}
const cfg = {
  owner: LS.get("owner", guessRepo().owner),
  repo: LS.get("repo", guessRepo().repo),
  token: LS.get("token", ""),
  api: new URLSearchParams(location.search).get("api") || LS.get("api", "https://api.github.com"),
  branch: null,
};

// ------------------------------------------------------------------ small helpers
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (x, d = 1) => x === null || x === undefined || x < 0 ? "–" : (100 * x).toFixed(d) + "%";
const sign = x => (x > 0 ? "+" : "") + (100 * x).toFixed(1);
const fmtDate = s => { try { return new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); } catch { return s; } };
const slug = s => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
const img = id => `https://images.ygoprodeck.com/images/cards_small/${id}.jpg`;
const imgTag = (id, cls = "") => `<img class="${cls}" loading="lazy" src="${img(id)}" alt="" onerror="this.style.visibility='hidden'">`;
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), err ? 15000 : 3000);
  t.onclick = () => (t.hidden = true);
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

// ------------------------------------------------------------------ GitHub API
async function gh(path, opts = {}) {
  const headers = { Accept: "application/vnd.github+json", ...(opts.headers || {}) };
  if (cfg.token) headers.Authorization = "Bearer " + cfg.token;
  const r = await fetch(cfg.api + path, { ...opts, headers, cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) {
    let msg = r.status + " " + r.statusText;
    try { msg = (await r.json()).message || msg; } catch {}
    if (r.status === 401) msg = "GitHub refused the token (401). Check it in Settings.";
    else if ((r.status === 403 || r.status === 404) && opts.method && opts.method !== "GET")
      msg = `GitHub did not allow this change (${r.status}: ${msg}). The token probably lacks "${path.includes("/actions/") ? "Actions" : "Contents"}: Read and write" for this repository. Edit the token on GitHub (Settings → Developer settings → Fine-grained tokens) and add it.`;
    if (r.status === 403 && /rate limit/i.test(msg)) msg = "GitHub rate limit reached. Add a token in Settings.";
    const e = new Error(msg); e.status = r.status; throw e;
  }
  if (r.status === 204) return true;
  const type = r.headers.get("content-type") || "";
  return type.includes("json") ? r.json() : r.text();
}
const repoPath = p => `/repos/${cfg.owner}/${cfg.repo}${p}`;
const enc = p => p.split("/").map(encodeURIComponent).join("/");
async function getBranch() {
  if (!cfg.branch) { const r = await gh(repoPath("")); if (!r) throw new Error(`Repository ${cfg.owner}/${cfg.repo} not found (or the token has no access).`); cfg.branch = r.default_branch; cfg.repoInfo = r; }
  return cfg.branch;
}
async function listDir(path) {
  const r = await gh(repoPath(`/contents/${enc(path)}?ref=${await getBranch()}`));
  return Array.isArray(r) ? r : [];
}
async function getFile(path) {
  const r = await gh(repoPath(`/contents/${enc(path)}?ref=${await getBranch()}`));
  if (!r || Array.isArray(r)) return null;
  if (r.content && r.encoding === "base64") return { text: b64decode(r.content), sha: r.sha };
  // large files: fetch raw
  const raw = await gh(repoPath(`/contents/${enc(path)}?ref=${cfg.branch}`), { headers: { Accept: "application/vnd.github.raw+json" } });
  return { text: typeof raw === "string" ? raw : JSON.stringify(raw), sha: r.sha };
}
async function getJSON(path) { const f = await getFile(path); return f ? JSON.parse(f.text) : null; }
function needToken() { if (!cfg.token) { toast("Add a GitHub token in Settings to save or start runs.", true); location.hash = "#/settings"; return true; } return false; }
async function putFile(path, text, message, sha) {
  const body = { message, content: b64encode(text), branch: await getBranch() };
  if (sha) body.sha = sha;
  else { const cur = await gh(repoPath(`/contents/${enc(path)}?ref=${cfg.branch}`)); if (cur && cur.sha) body.sha = cur.sha; }
  const r = await gh(repoPath(`/contents/${enc(path)}`), { method: "PUT", body: JSON.stringify(body) });
  return r.content.sha;
}
async function deleteFile(path, message) {
  const cur = await gh(repoPath(`/contents/${enc(path)}?ref=${await getBranch()}`));
  if (!cur || !cur.sha) return;
  await gh(repoPath(`/contents/${enc(path)}`), { method: "DELETE", body: JSON.stringify({ message, sha: cur.sha, branch: cfg.branch }) });
}
// Ask GitHub to update README.md with a wrong version id. A token that may write gets a conflict
// (409/422) because the version does not match; one that may not gets 403/404. Nothing is changed.
async function canWrite() {
  try {
    await gh(repoPath(`/contents/README.md`), { method: "PUT", body: JSON.stringify({ message: "write check", content: "", sha: "0000000000000000000000000000000000000000", branch: await getBranch() }) });
    return true;
  } catch (e) { return !(e.status === 403 || e.status === 404 || e.status === 401); }
}
async function dispatch(workflow, inputs) {
  await gh(repoPath(`/actions/workflows/${workflow}/dispatches`), { method: "POST", body: JSON.stringify({ ref: await getBranch(), inputs }) });
}

// ------------------------------------------------------------------ card database
const T = { MONSTER: 1, SPELL: 2, TRAP: 4, NORMAL: 0x10, EFFECT: 0x20, FUSION: 0x40, RITUAL: 0x80, SPIRIT: 0x200,
  TUNER: 0x1000, SYNCHRO: 0x2000, TOKEN: 0x4000, QUICK: 0x10000, CONT: 0x20000, EQUIP: 0x40000, FIELD: 0x80000,
  COUNTER: 0x100000, FLIP: 0x200000, XYZ: 0x800000, PENDULUM: 0x1000000, LINK: 0x4000000 };
const ATTR = { 1: "EARTH", 2: "WATER", 4: "FIRE", 8: "WIND", 16: "LIGHT", 32: "DARK", 64: "DIVINE" };
const RACES = ["Warrior", "Spellcaster", "Fairy", "Fiend", "Zombie", "Machine", "Aqua", "Pyro", "Rock", "Winged Beast", "Plant", "Insect",
  "Thunder", "Dragon", "Beast", "Beast-Warrior", "Dinosaur", "Fish", "Sea Serpent", "Reptile", "Psychic", "Divine-Beast", "Creator God", "Wyrm", "Cyberse", "Illusion"];
const DB = { byId: new Map(), list: [], loaded: false };
async function loadCards() {
  if (DB.loaded) return;
  const r = await fetch("data/cards.json");
  if (!r.ok) throw new Error("Card list (data/cards.json) is missing. It is built when the site is deployed.");
  const { cards } = await r.json();
  for (const [id, name, type, atk, def, level, race, attr, text] of cards) {
    const c = { id, name, type, atk, def, level, race, attr, text, lname: name.toLowerCase() };
    DB.byId.set(id, c); DB.list.push(c);
  }
  DB.loaded = true;
}
const card = id => DB.byId.get(+id) || { id: +id, name: "#" + id, type: 0, atk: 0, def: 0, level: 0, text: "", lname: "" };
const isExtra = c => (c.type & T.MONSTER) && (c.type & (T.FUSION | T.SYNCHRO | T.XYZ | T.LINK));
const kind = c => isExtra(c) ? "extra" : c.type & T.MONSTER ? "monster" : c.type & T.SPELL ? "spell" : c.type & T.TRAP ? "trap" : "monster";
function raceName(r) { for (let i = 0; i < RACES.length; i++) if (r & (1 << i)) return RACES[i]; return ""; }
function cardLine(c) {
  if (c.type & T.MONSTER) {
    const lv = c.type & T.XYZ ? "Rank " + c.level : c.type & T.LINK ? "Link " + c.level : "Lv " + c.level;
    const subs = [["Fusion", T.FUSION], ["Synchro", T.SYNCHRO], ["Xyz", T.XYZ], ["Link", T.LINK], ["Ritual", T.RITUAL], ["Pendulum", T.PENDULUM], ["Tuner", T.TUNER]].filter(([, b]) => c.type & b).map(([n]) => n);
    return `${lv} · ${ATTR[c.attr] || ""} ${raceName(c.race)}${subs.length ? " · " + subs.join("/") : ""} · ${c.atk < 0 ? "?" : c.atk}/${c.def === null ? "–" : c.def < 0 ? "?" : c.def}`;
  }
  const sub = c.type & T.QUICK ? "Quick-Play " : c.type & T.CONT ? "Continuous " : c.type & T.EQUIP ? "Equip " : c.type & T.FIELD ? "Field " : c.type & T.COUNTER ? "Counter " : c.type & T.RITUAL ? "Ritual " : "";
  return sub + (c.type & T.SPELL ? "Spell" : "Trap");
}
function sortCards(ids) {
  const order = { monster: 0, spell: 1, trap: 2, extra: 3 };
  return [...ids].sort((a, b) => { const A = card(a), B = card(b); return order[kind(A)] - order[kind(B)] || A.name.localeCompare(B.name); });
}

// ------------------------------------------------------------------ decks
function parseYdk(text, name) {
  const d = { name, format: "", main: [], extra: [], side: [] };
  let zone = "main";
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    if (line === "#main") { zone = "main"; continue; }
    if (line === "#extra") { zone = "extra"; continue; }
    if (line === "!side") { zone = "side"; continue; }
    if (line.startsWith("#format")) { d.format = line.slice(7).trim(); continue; }
    if (line[0] === "#" || line[0] === "!") continue;
    if (/^\d+$/.test(line)) d[zone].push(+line);
  }
  return d;
}
function toYdk(d) {
  return ["#created by YGOsim", ...(d.format ? ["#format " + d.format] : []), "#main", ...d.main, "#extra", ...d.extra, "!side", ...d.side].join("\n") + "\n";
}
function toTxt(d) {
  const out = [];
  if (d.format) out.push("# format " + d.format);
  for (const z of ["main", "extra", "side"]) {
    if (!d[z].length && z === "side") continue;
    out.push("# " + z);
    const counts = new Map();
    for (const id of sortCards(d[z])) counts.set(id, (counts.get(id) || 0) + 1);
    for (const [id, n] of counts) out.push(`${n} ${card(id).name}`);
  }
  return out.join("\n") + "\n";
}
// Text list "3 Card Name" / "3x Card Name" / ydk ids
function parseTextList(text) {
  const d = { main: [], extra: [], side: [] }, problems = [];
  const byName = new Map(DB.list.map(c => [c.lname.replace(/[’‘]/g, "'"), c]));
  let zone = "main";
  for (let line of text.split(/\r?\n/)) {
    line = line.trim(); if (!line) continue;
    const head = line.replace(/^[#!]+/, "").trim().toLowerCase();
    if (/^(main|extra|side)/.test(head) && /^[#!]/.test(line)) { zone = head.match(/^(main|extra|side)/)[1]; continue; }
    if (/^[#!]/.test(line)) continue;
    if (/^\d{4,}$/.test(line)) { d[zone].push(+line); continue; }
    const m = line.match(/^(\d+)\s*x?\s+(.+)$/i) || [null, "1", line];
    const c = byName.get(m[2].trim().toLowerCase().replace(/[’‘]/g, "'"));
    if (!c) { problems.push("Unknown card: " + m[2]); continue; }
    const z = zone === "side" ? "side" : isExtra(c) ? "extra" : "main";
    for (let i = 0; i < +m[1]; i++) d[z].push(c.id);
  }
  return { deck: d, problems };
}
const Store = { decks: null, formats: null, runs: null, runCache: new Map(), brains: new Map() };
async function loadDecks(force = false) {
  if (Store.decks && !force) return Store.decks;
  const files = await listDir("decks");
  const names = files.filter(f => f.name.endsWith(".ydk")).map(f => f.name.slice(0, -4));
  const brainSet = new Set(files.filter(f => f.name.endsWith(".brain.json")).map(f => f.name.slice(0, -11)));
  const txtSet = new Set(files.filter(f => f.name.endsWith(".txt")).map(f => f.name.slice(0, -4)));
  const decks = await Promise.all(names.map(async n => {
    const f = await getFile(`decks/${n}.ydk`);
    const d = parseYdk(f ? f.text : "", n);
    d.sha = f && f.sha; d.hasBrain = brainSet.has(n); d.hasTxt = txtSet.has(n);
    return d;
  }));
  Store.decks = decks.sort((a, b) => a.name.localeCompare(b.name));
  return Store.decks;
}
async function loadFormats(force = false) {
  if (Store.formats && !force) return Store.formats;
  const f = await getJSON("formats/formats.json").catch(() => null);
  const formats = (f && f.formats) || [];
  for (const fm of formats) {
    fm.limits = new Map();
    if (fm.banlist) {
      const b = await getFile(fm.banlist).catch(() => null);
      fm.banlistText = b ? b.text : "";
      for (const line of fm.banlistText.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d)/);
        if (m) fm.limits.set(+m[1], +m[2]);
      }
    }
  }
  Store.formats = formats;
  return formats;
}
const formatOf = d => (Store.formats || []).find(f => f.id === d.format);
function validate(d) {
  const issues = [];
  const fm = formatOf(d);
  if (d.main.length < 40) issues.push(`Main deck has ${d.main.length} cards (needs at least 40)`);
  if (d.main.length > 60) issues.push(`Main deck has ${d.main.length} cards (max 60)`);
  if (d.extra.length > 15) issues.push(`Extra deck has ${d.extra.length} cards (max 15)`);
  if (d.side.length > 15) issues.push(`Side deck has ${d.side.length} cards (max 15)`);
  const counts = new Map();
  for (const id of [...d.main, ...d.extra, ...d.side]) counts.set(id, (counts.get(id) || 0) + 1);
  for (const [id, n] of counts) {
    const lim = fm && fm.limits.has(id) ? fm.limits.get(id) : 3;
    if (n > lim) issues.push(`${card(id).name}: ${n} copies (${lim === 0 ? "forbidden" : "max " + lim}${fm && fm.limits.has(id) ? " in " + fm.name : ""})`);
  }
  for (const id of d.main) if (isExtra(card(id))) { issues.push(`${card(id).name} belongs in the extra deck`); break; }
  return issues;
}

// ------------------------------------------------------------------ results
async function loadRunList(force = false) {
  if (Store.runs && !force) return Store.runs;
  const dirs = (await listDir("results/runs")).filter(f => f.type === "dir").map(f => f.name).sort().reverse();
  Store.runs = dirs;
  return dirs;
}
async function loadRun(id) {
  if (!Store.runCache.has(id)) Store.runCache.set(id, getJSON(`results/runs/${id}/run.json`).catch(e => { Store.runCache.delete(id); throw e; }));
  return Store.runCache.get(id);
}
async function loadBrain(name) {
  if (!Store.brains.has(name)) Store.brains.set(name, getJSON(`decks/${name}.brain.json`).catch(() => null));
  return Store.brains.get(name);
}

// ------------------------------------------------------------------ shared UI pieces
function heat(rate) {
  if (rate === null || rate === undefined) return "background:#f3f2ee";
  const t = Math.max(-1, Math.min(1, (rate - 0.5) * 2.5));
  const [r, g, b] = t >= 0 ? [Math.round(236 - 120 * t), Math.round(246 - 40 * t), Math.round(238 - 110 * t)] : [Math.round(250), Math.round(236 + 90 * t), Math.round(232 + 100 * t)];
  return `background:rgb(${r},${g},${b})`;
}
function histogram(hist) {
  const buckets = new Map();
  for (const [k, v] of Object.entries(hist || {})) { const b = Math.floor((+k - 1) / 3) * 3 + 1; buckets.set(b, (buckets.get(b) || 0) + v); }
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  if (!keys.length) return '<p class="muted">No data</p>';
  const max = Math.max(...buckets.values()), w = 100 / keys.length;
  return `<svg class="chart" viewBox="0 0 100 60" preserveAspectRatio="none">${keys.map((k, i) => {
    const h = 48 * buckets.get(k) / max;
    return `<rect x="${i * w + w * 0.1}" y="${50 - h}" width="${w * 0.8}" height="${h}"><title>Turns ${k}-${k + 2}: ${buckets.get(k)} games</title></rect>`;
  }).join("")}</svg><div class="row spread small muted"><span>turn ${keys[0]}</span><span>game length (turns)</span><span>turn ${keys[keys.length - 1] + 2}</span></div>`;
}
const MIN_GAMES = 20;
function cardTable(cards, el) {
  const cols = [
    ["name", "Card"], ["copies", "Copies", 1], ["drawn_pct", "Drawn in", 1], ["win_rate_drawn", "Win% drawn", 1], ["win_rate_not_drawn", "Win% not drawn", 1],
    ["used_pct", "Played in", 1], ["times_used", "Times played", 1], ["avg_first_use_turn", "First played (turn)", 1],
    ["win_rate_used", "Win% played", 1], ["win_rate_not_used", "Win% not played", 1], ["impact", "Impact", 1], ["final_blows", "Final blows", 1],
  ];
  let key = "impact", dir = -1;
  const draw = () => {
    const rows = [...cards].sort((a, b) => {
      const lowA = a.games_used < MIN_GAMES, lowB = b.games_used < MIN_GAMES;
      if (key === "impact" && lowA !== lowB) return lowA - lowB;
      const x = a[key] ?? -1e9, y = b[key] ?? -1e9;
      return typeof x === "string" ? dir * x.localeCompare(y) : dir * (x - y);
    });
    el.innerHTML = `<table><thead><tr>${cols.map(([k, n, num]) => `<th class="sort ${num ? "num" : ""}" data-k="${k}">${n}${k === key ? (dir < 0 ? " ▾" : " ▴") : ""}</th>`).join("")}</tr></thead><tbody>${rows.map(c => {
      const low = c.games_used < MIN_GAMES;
      return `<tr class="${low ? "dim" : ""}" title="${low ? "Played in fewer than " + MIN_GAMES + " games: too few to judge" : ""}">
        <td><span class="dot ${c.zone === "extra" ? "extra" : kind(card(c.code))}"></span>${esc(c.name)}</td>
        <td class="num">${c.copies}</td><td class="num">${pct(c.drawn_pct, 0)}</td><td class="num">${pct(c.win_rate_drawn)}</td><td class="num">${pct(c.win_rate_not_drawn)}</td>
        <td class="num">${pct(c.used_pct, 0)}</td><td class="num">${c.times_used}</td><td class="num">${c.avg_first_use_turn ?? "–"}</td>
        <td class="num">${pct(c.win_rate_used)}</td><td class="num">${pct(c.win_rate_not_used)}</td>
        <td class="num ${c.impact > 0.02 ? "pos" : c.impact < -0.02 ? "neg" : ""}"><b>${c.impact === null || c.impact === undefined ? "–" : sign(c.impact)}</b></td>
        <td class="num">${c.final_blows}</td></tr>`;
    }).join("")}</tbody></table>
    <p class="small muted">Impact = win rate in games where the card was played minus games where it wasn't. It shows association, not proof: a card you only get to play when already winning also scores high. Faded rows: played in fewer than ${MIN_GAMES} games.</p>`;
    $$("th.sort", el).forEach(th => th.onclick = () => { const k = th.dataset.k; dir = k === key ? -dir : (k === "name" ? 1 : -1); key = k; draw(); });
  };
  draw();
}

// ------------------------------------------------------------------ pages
const pages = {};

pages.decks = async (app) => {
  const [decks] = await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const runs = await loadRunList().catch(() => []);
  // latest result per deck
  const latest = new Map();
  for (const id of runs.slice(0, 15)) {
    const r = await loadRun(id).catch(() => null);
    if (!r) continue;
    for (const rk of r.ranking || []) if (!latest.has(rk.deck)) latest.set(rk.deck, { ...rk, run: r });
  }
  app.innerHTML = `
    <div class="head"><div><h1>Decks</h1><div class="muted">${decks.length} decks in <code>${esc(cfg.owner)}/${esc(cfg.repo)}</code></div></div>
      <div class="row"><a class="btn" href="#/fight">⚔ Fight</a><a class="btn primary" href="#/edit/">+ New deck</a></div></div>
    ${decks.length ? `<div class="decks">${decks.map(d => {
      const issues = validate(d), l = latest.get(d.name);
      const faces = sortCards([...new Set(d.main)]).slice(0, 7);
      return `<div class="panel deckcard" data-deck="${esc(d.name)}">
        <div class="row spread"><span class="name">${esc(d.name)}</span>${d.hasBrain ? '<span class="tag" title="This deck has a trained player">🧠 trained</span>' : ""}</div>
        <div class="faces">${faces.map(id => imgTag(id)).join("")}</div>
        <div class="row small muted"><span>${d.main.length} main · ${d.extra.length} extra</span>${d.format ? `<span class="tag grey">${esc(formatOf(d)?.name || d.format)}</span>` : ""}
          ${issues.length ? `<span class="tag bad" title="${esc(issues.join("\n"))}">${issues.length} issue${issues.length > 1 ? "s" : ""}</span>` : ""}</div>
        <div class="small">${l ? `Latest: <b>${pct(l.win_rate)}</b> win rate in “${esc(l.run.name)}” (#${l.rank} of ${l.run.ranking.length})` : '<span class="muted">No results yet</span>'}</div>
      </div>`;
    }).join("")}</div>` : '<div class="panel empty">No decks yet. Create one with “New deck”.</div>'}`;
  $$(".deckcard", app).forEach(el => el.onclick = () => location.hash = "#/deck/" + encodeURIComponent(el.dataset.deck));
};

pages.edit = async (app, name) => {
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const existing = name ? Store.decks.find(d => d.name === name) : null;
  if (name && !existing) { app.innerHTML = `<div class="panel empty">Deck “${esc(name)}” not found.</div>`; return; }
  const d = existing ? JSON.parse(JSON.stringify(existing)) : { name: "", format: (Store.formats[0] || {}).id || "", main: [], extra: [], side: [] };
  let dirty = false, selected = null, query = "", filter = "all";
  window.onbeforeunload = () => dirty ? true : undefined;

  app.innerHTML = `
    <div class="head">
      <div class="row">
        <label class="field">Deck name<input id="dname" type="text" value="${esc(d.name)}" placeholder="my-deck" ${existing ? "disabled" : ""}></label>
        <label class="field">Format<select id="dformat"><option value="">(none)</option>${Store.formats.map(f => `<option value="${esc(f.id)}" ${f.id === d.format ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></label>
      </div>
      <div class="row">
        <button class="btn" id="import">Import list</button>
        ${existing ? `<a class="btn" href="#/deck/${encodeURIComponent(d.name)}">Stats</a><button class="btn" id="dup">Duplicate</button><button class="btn danger" id="del">Delete</button>` : ""}
        <button class="btn primary" id="save">Save deck</button>
      </div>
    </div>
    <div id="importbox" class="panel" hidden>
      <h2>Import a decklist</h2>
      <p class="small muted">Paste lines like <code>3 Scrap Golem</code> with optional <code># main</code> / <code># extra</code> / <code># side</code> headers, or the contents of a .ydk file. This replaces the current list.</p>
      <textarea id="importtext"></textarea>
      <div class="row" style="margin-top:8px"><button class="btn primary" id="doimport">Replace deck with this list</button><button class="btn" id="cancelimport">Cancel</button><span id="importmsg" class="small"></span></div>
    </div>
    <div class="builder section">
      <div class="panel search">
        <input id="q" type="text" placeholder="Search card name or text…" autocomplete="off">
        <div class="row small" style="margin-top:8px">${["all", "monster", "spell", "trap", "extra"].map(f => `<label class="check"><input type="radio" name="flt" value="${f}" ${f === "all" ? "checked" : ""}>${f}</label>`).join("")}</div>
        <div id="detail" class="small" style="margin-top:10px"></div>
        <div class="results" id="results"></div>
      </div>
      <div>
        <div class="panel"><ul class="issues small" id="issues"></ul></div>
        <div class="panel" id="decklist"></div>
      </div>
    </div>`;

  const fm = () => Store.formats.find(f => f.id === d.format);
  const limitTag = id => { const f = fm(); if (!f || !f.limits.has(id)) return ""; const l = f.limits.get(id); return `<span class="tag ${l === 0 ? "bad" : "warn"}">${l === 0 ? "forbidden" : l === 1 ? "limited" : "semi-limited"}</span>`; };
  const showDetail = id => {
    selected = id; const c = card(id);
    $("#detail").innerHTML = `<div class="detail">${imgTag(id)}<div><b>${esc(c.name)}</b> ${limitTag(id)}<div class="muted">${esc(cardLine(c))}</div>
      <div class="txt">${esc(c.text)}</div><div class="row" style="margin-top:6px">
      <button class="btn sm" data-add="${id}" data-z="${isExtra(c) ? "extra" : "main"}">+ ${isExtra(c) ? "Extra" : "Main"}</button><button class="btn sm" data-add="${id}" data-z="side">+ Side</button></div></div></div>`;
  };
  const add = (id, zone) => {
    const c = card(id);
    if (zone !== "side") zone = isExtra(c) ? "extra" : "main";
    const total = [...d.main, ...d.extra, ...d.side].filter(x => x === id).length;
    if (total >= 3) { toast(`Already 3 copies of ${c.name}`, true); return; }
    d[zone].push(id); dirty = true; drawDeck();
  };
  const remove = (id, zone) => { const i = d[zone].lastIndexOf(id); if (i >= 0) { d[zone].splice(i, 1); dirty = true; drawDeck(); } };
  const drawResults = () => {
    const q = query.toLowerCase().trim();
    let list = DB.list;
    if (filter !== "all") list = list.filter(c => kind(c) === filter);
    if (q) {
      const starts = [], name = [], text = [];
      for (const c of list) {
        if (c.lname.startsWith(q)) starts.push(c);
        else if (c.lname.includes(q)) name.push(c);
        else if (q.length > 3 && c.text.toLowerCase().includes(q)) text.push(c);
        if (starts.length + name.length > 80) break;
      }
      list = [...starts, ...name, ...text];
    }
    $("#results").innerHTML = (q || filter !== "all") ? list.slice(0, 80).map(c => `<div class="cardrow" data-id="${c.id}">${imgTag(c.id)}<div class="meta"><div><span class="dot ${kind(c)}"></span><b>${esc(c.name)}</b> ${limitTag(c.id)}</div><div class="small muted">${esc(cardLine(c))}</div></div><button class="btn sm" data-add="${c.id}" data-z="main" title="Add">+</button></div>`).join("") || '<div class="empty">No cards found</div>'
      : '<div class="empty small">Type a card name to search. Click a card to read it, + to add it.</div>';
  };
  const drawDeck = () => {
    const issues = validate(d);
    $("#issues").innerHTML = issues.length ? issues.map(i => `<li>${esc(i)}</li>`).join("") : '<li class="ok">✓ Deck is legal' + (fm() ? " for " + esc(fm().name) : "") + "</li>";
    const sec = (title, zone, ids) => {
      const counts = new Map(); for (const id of sortCards(ids)) counts.set(id, (counts.get(id) || 0) + 1);
      return `<div class="decksec"><h3><span>${title}</span><span>${ids.length}</span></h3>${[...counts].map(([id, n]) => `<div class="deckline">${imgTag(id)}<span class="n">${n}</span><span class="nm" data-id="${id}"><span class="dot ${kind(card(id))}"></span>${esc(card(id).name)} ${limitTag(id)}</span><button class="btn sm" data-rm="${id}" data-z="${zone}">−</button><button class="btn sm" data-add="${id}" data-z="${zone}">+</button></div>`).join("") || '<div class="muted small">empty</div>'}</div>`;
    };
    const main = d.main.map(card);
    $("#decklist").innerHTML = `<div class="cols2"><div>${sec("Monsters", "main", d.main.filter(id => card(id).type & T.MONSTER))}${sec("Spells", "main", d.main.filter(id => card(id).type & T.SPELL))}${sec("Traps", "main", d.main.filter(id => card(id).type & T.TRAP))}</div>
      <div>${sec("Extra deck", "extra", d.extra)}${sec("Side deck", "side", d.side)}
      <p class="small muted">Main: ${d.main.length} (${main.filter(c => c.type & T.MONSTER).length} monsters, ${main.filter(c => c.type & T.SPELL).length} spells, ${main.filter(c => c.type & T.TRAP).length} traps)</p></div></div>`;
  };
  app.onclick = async (e) => {
    const t = e.target.closest("[data-add],[data-rm],.cardrow,.nm");
    if (!t) return;
    if (t.dataset.add) { e.stopPropagation(); add(+t.dataset.add, t.dataset.z); }
    else if (t.dataset.rm) remove(+t.dataset.rm, t.dataset.z);
    else if (t.dataset.id) showDetail(+t.dataset.id);
  };
  $("#q").oninput = e => { query = e.target.value; drawResults(); };
  $$("input[name=flt]").forEach(r => r.onchange = () => { filter = r.value; drawResults(); });
  $("#dformat").onchange = e => { d.format = e.target.value; dirty = true; drawDeck(); drawResults(); };
  $("#import").onclick = () => { $("#importbox").hidden = false; $("#importtext").focus(); };
  $("#cancelimport").onclick = () => $("#importbox").hidden = true;
  $("#doimport").onclick = () => {
    const { deck, problems } = parseTextList($("#importtext").value);
    if (!deck.main.length && !deck.extra.length) { $("#importmsg").innerHTML = '<span class="neg">Nothing recognised.</span>'; return; }
    Object.assign(d, deck); dirty = true; drawDeck();
    $("#importmsg").innerHTML = problems.length ? `<span class="neg">${esc(problems.join("; "))}</span>` : '<span class="pos">Imported.</span>';
    if (!problems.length) $("#importbox").hidden = true;
  };
  $("#save").onclick = async () => {
    if (needToken()) return;
    const nm = existing ? d.name : slug($("#dname").value);
    if (!nm) { toast("Give the deck a name", true); return; }
    if (!existing && Store.decks.some(x => x.name === nm)) { toast(`A deck called “${nm}” already exists`, true); return; }
    const btn = $("#save"); btn.disabled = true; btn.textContent = "Saving…";
    try {
      d.name = nm;
      await putFile(`decks/${nm}.ydk`, toYdk(d), `${existing ? "Update" : "Add"} deck ${nm}`, existing && existing.sha);
      await putFile(`decks/${nm}.txt`, toTxt(d), `Update decklist ${nm}`);
      dirty = false; Store.decks = null;
      toast("Saved " + nm);
      location.hash = "#/deck/" + encodeURIComponent(nm);
    } catch (err) { toast("Save failed: " + err.message, true); btn.disabled = false; btn.textContent = "Save deck"; }
  };
  if (existing) {
    $("#del").onclick = async () => {
      if (needToken() || !confirm(`Delete deck “${d.name}” and its trained player? Results of past fights stay.`)) return;
      try {
        for (const ext of [".ydk", ".txt", ".brain.json"]) await deleteFile(`decks/${d.name}${ext}`, `Delete deck ${d.name}`);
        Store.decks = null; dirty = false; toast("Deleted " + d.name); location.hash = "#/decks";
      } catch (err) { toast("Delete failed: " + err.message, true); }
    };
    $("#dup").onclick = async () => {
      if (needToken()) return;
      const nm = slug(prompt("Name for the copy:", d.name + "-v2") || "");
      if (!nm) return;
      if (Store.decks.some(x => x.name === nm)) { toast("That name is taken", true); return; }
      try {
        const copy = { ...d, name: nm };
        await putFile(`decks/${nm}.ydk`, toYdk(copy), `Add deck ${nm} (copy of ${d.name})`);
        await putFile(`decks/${nm}.txt`, toTxt(copy), `Add decklist ${nm}`);
        Store.decks = null; toast("Created " + nm); location.hash = "#/edit/" + encodeURIComponent(nm);
      } catch (err) { toast("Copy failed: " + err.message, true); }
    };
  }
  drawResults(); drawDeck();
};

pages.deck = async (app, name) => {
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const d = Store.decks.find(x => x.name === name);
  if (!d) { app.innerHTML = `<div class="panel empty">Deck “${esc(name)}” not found.</div>`; return; }
  app.innerHTML = `<div class="head"><div><h1>${esc(d.name)}</h1><div class="muted">${d.main.length} main · ${d.extra.length} extra${d.format ? " · " + esc(formatOf(d)?.name || d.format) : ""}</div></div>
    <div class="row"><a class="btn" href="#/edit/${encodeURIComponent(d.name)}">Edit list</a><a class="btn" href="#/fight?deck=${encodeURIComponent(d.name)}">⚔ Fight with this deck</a></div></div>
    <div id="results"><p class="muted">Loading results…</p></div>
    <div class="panel section" id="brain"></div>`;

  // Results across all runs
  const runs = await loadRunList().catch(() => []);
  const rows = [];
  for (const id of runs) {
    const r = await loadRun(id).catch(() => null);
    if (r && r.deck_stats && r.deck_stats[name]) rows.push(r);
  }
  const resEl = $("#results");
  if (!rows.length) resEl.innerHTML = `<div class="panel empty">No fights with this deck yet. <a href="#/fight?deck=${encodeURIComponent(name)}">Start one</a>.</div>`;
  else {
    resEl.innerHTML = `<div class="panel"><h2>Fights</h2><table><thead><tr><th>Fight</th><th>Date</th><th>Opponents</th><th class="num">Games</th><th class="num">Win rate</th><th class="num">Rank</th></tr></thead><tbody>
      ${rows.map((r, i) => { const s = r.deck_stats[name]; const opps = r.matchups.filter(m => m.a === name || m.b === name).map(m => m.a === name ? m.b : m.a);
        return `<tr class="link" data-i="${i}"><td><b>${esc(r.name)}</b></td><td class="small">${fmtDate(r.created)}</td><td class="small">${esc(opps.join(", "))}</td><td class="num">${s.games}</td><td class="num"><b>${pct(s.win_rate)}</b> <span class="small muted">${pct(s.ci95[0], 0)}–${pct(s.ci95[1], 0)}</span></td><td class="num">${s.rank || r.ranking.find(x => x.deck === name)?.rank}/${r.ranking.length}</td></tr>`; }).join("")}
      </tbody></table><p class="small muted">Click a fight to see this deck's details from it.</p></div><div id="dstats"></div>`;
    const show = i => {
      $$("tr.link", resEl).forEach(tr => tr.style.background = +tr.dataset.i === i ? "var(--accent-soft)" : "");
      deckStats($("#dstats"), rows[i], name);
    };
    $$("tr.link", resEl).forEach(tr => tr.onclick = () => show(+tr.dataset.i));
    show(0);
  }
  brainPanel($("#brain"), d);
};

function deckStats(el, run, name) {
  const s = run.deck_stats[name];
  const ms = run.matchups.filter(m => m.a === name || m.b === name).map(m => m.a === name ? { opp: m.b, rate: m.win_rate_a, ci: m.ci95_a, games: m.games, turns: m.avg_turns } : { opp: m.a, rate: 1 - m.win_rate_a - m.draws / Math.max(m.games, 1), ci: [1 - m.ci95_a[1], 1 - m.ci95_a[0]], games: m.games, turns: m.avg_turns });
  const reasons = Object.entries(s.win_reasons || {}).sort((a, b) => b[1] - a[1]);
  el.innerHTML = `<div class="panel section"><div class="row spread"><h2>In “${esc(run.name)}”</h2><a class="small" href="#/run/${encodeURIComponent(run.id)}">Whole fight →</a></div>
    <div class="stats">
      <div class="stat"><b>${pct(s.win_rate)}</b><span>win rate (${pct(s.ci95[0], 0)}–${pct(s.ci95[1], 0)})</span></div>
      <div class="stat"><b>${s.wins}–${s.losses}${s.draws ? "–" + s.draws : ""}</b><span>wins–losses${s.draws ? "–draws" : ""}</span></div>
      <div class="stat"><b>${pct(s.going_first.rate)}</b><span>going first</span></div>
      <div class="stat"><b>${pct(s.going_second.rate)}</b><span>going second</span></div>
      <div class="stat"><b>${s.avg_turns}</b><span>avg game length (turns)</span></div>
      <div class="stat"><b>${s.avg_turns_when_winning ?? "–"}</b><span>avg turns when winning</span></div>
    </div></div>
    <div class="grid2 section">
      <div class="panel"><h3>Matchups</h3><table><thead><tr><th>Opponent</th><th class="num">Games</th><th class="num">Win rate</th><th></th></tr></thead><tbody>${ms.map(m => `<tr><td><a href="#/deck/${encodeURIComponent(m.opp)}">${esc(m.opp)}</a></td><td class="num">${m.games}</td><td class="num"><b>${pct(m.rate)}</b> <span class="small muted">${pct(m.ci[0], 0)}–${pct(m.ci[1], 0)}</span></td><td style="width:30%"><div class="bar"><i style="width:${100 * m.rate}%"></i></div></td></tr>`).join("")}</tbody></table>
      <h3 style="margin-top:16px">How games end</h3><div class="row small">${reasons.map(([k, v]) => `<span class="tag grey">${esc(k.replace(/_/g, " "))}: ${v}</span>`).join("")}</div></div>
      <div class="panel"><h3>Game length</h3>${histogram(s.turn_histogram)}</div>
    </div>
    <div class="panel section"><h3>Cards</h3><div id="ctable" style="overflow-x:auto"></div></div>`;
  cardTable(s.cards, $("#ctable", el));
}

async function brainPanel(el, d) {
  const brain = d.hasBrain ? await loadBrain(d.name) : null;
  const decks = Store.decks.filter(x => x.name !== d.name);
  const form = `<h3 style="margin-top:16px">Train</h3>
    <p class="small muted">The deck plays many games against the chosen opponents. Small changes to how it plays each card are kept only when they win more often. ${brain ? "Training continues from the current brain unless you start fresh." : ""}</p>
    <div class="form"><label class="field">Opponents<select id="topp"><option value="all">All other decks</option>${decks.map(x => `<option>${esc(x.name)}</option>`).join("")}</select></label>
      <label class="field">Minutes (max 300)<input id="tmin" type="number" value="60" min="5" max="300"></label>
      <label class="field">Games per test<input id="tgames" type="number" value="80" min="20" max="500"></label>
      <label class="field">Rules<select id="trules">${["mr2", "mr3", "mr4", "mr5"].map(r => `<option ${r === (formatOf(d)?.rules || "mr3") ? "selected" : ""}>${r}</option>`).join("")}</select></label>
      <label class="check" style="align-self:end">${brain ? '<input id="tfresh" type="checkbox"> start fresh' : ""}</label></div>
    <div class="row" style="margin-top:10px"><button class="btn primary" id="train">🧠 Start training</button></div>`;
  if (!brain) { el.innerHTML = `<h2>Learned player</h2><p class="muted">This deck has no trained player yet: it plays with the default rules.</p>${form}`; }
  else {
    const t = brain.training || {}, v = t.validation || {};
    const DEF = { play: 1, chain: 1, pick: 0, keep: 0 };
    const words = (k, x) => k === "play" ? `plays it ${x > 1 ? "more" : "less"} eagerly (×${x.toFixed(2)})` : k === "chain" ? `${x > 1 ? "more" : "less"} keen to chain it (×${x.toFixed(2)})` : k === "pick" ? `${x > 0 ? "prefers" : "avoids"} fetching it (${x > 0 ? "+" : ""}${Math.round(x)})` : `${x > 0 ? "protects it" : "happy to spend it"} as cost/tribute (${x > 0 ? "+" : ""}${Math.round(x)})`;
    const learned = [];
    for (const [code, c] of Object.entries(brain.cards || {})) for (const k of Object.keys(DEF)) if (c[k] !== undefined && Math.abs(c[k] - DEF[k]) > (k === "play" || k === "chain" ? 0.05 : 50)) learned.push({ name: c.name || card(code).name, k, x: c[k], size: k === "play" || k === "chain" ? Math.abs(Math.log(Math.max(c[k], 0.01))) : Math.abs(c[k]) / 1500 });
    learned.sort((a, b) => b.size - a.size);
    const G = { attack_margin: 0, battle_eagerness: 1, chain_vs_opponent: 0.65, chain_on_own: 0.15, chain_vs_attack: 0.6, chain_opp_turn: 0.15, chain_own_turn: 0.25, chain_vs_summon: 0.75, set_below_atk: 1500 };
    const gl = Object.entries(brain.global || {}).filter(([k, x]) => G[k] !== undefined && Math.abs(x - G[k]) > 1e-6);
    el.innerHTML = `<h2>Learned player 🧠</h2>
      <div class="stats"><div class="stat"><b>${pct(v.win_rate_before)} → ${pct(v.win_rate_after)}</b><span>last session, checked on ${v.games || "?"} new games (±${pct(v.margin95)})</span></div>
      <div class="stat"><b>${t.sessions || 1}</b><span>training sessions</span></div><div class="stat"><b>${t.kept_changes ?? "–"} / ${t.iterations ?? "–"}</b><span>changes kept / tried (last session)</span></div>
      <div class="stat"><b>${esc((t.opponents || []).join(", "))}</b><span>trained against</span></div></div>
      <div class="grid2 section"><div><h3>What it learned about cards</h3>${learned.length ? `<table><tbody>${learned.slice(0, 25).map(l => `<tr><td>${esc(l.name)}</td><td class="small">${esc(words(l.k, l.x))}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Nothing yet.</p>'}</div>
      <div><h3>Play style</h3>${gl.length ? `<dl class="kv">${gl.map(([k, x]) => `<dt>${esc(k.replace(/_/g, " "))}</dt><dd>${G[k]} → <b>${+x.toFixed(2)}</b></dd>`).join("")}</dl>` : '<p class="muted">Default.</p>'}</div></div>${form}`;
  }
  $("#train", el).onclick = async () => {
    if (needToken()) return;
    try {
      await dispatch("train.yml", { deck: d.name, opponents: $("#topp", el).value, minutes: $("#tmin", el).value, games: $("#tgames", el).value, rules: $("#trules", el).value, fresh: String(!!($("#tfresh", el) && $("#tfresh", el).checked)) });
      toast("Training started"); location.hash = "#/runs";
    } catch (e) { toast("Could not start: " + e.message, true); }
  };
}

pages.fight = async (app, _, params) => {
  await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const decks = Store.decks;
  const pre = params.get("deck");
  const state = { mode: "gauntlet", tested: new Set(pre ? [pre] : []), opps: new Set(decks.map(d => d.name).filter(n => n !== pre)) };
  const firstFmt = pre ? formatOf(decks.find(d => d.name === pre) || {}) : Store.formats[0];
  app.innerHTML = `<div class="head"><div><h1>Fight</h1><div class="muted">Pit decks against each other. Each matchup runs on its own GitHub machine, in parallel.</div></div></div>
    <div class="panel">
      <div class="row"><label class="check"><input type="radio" name="mode" value="gauntlet" checked> <b>Gauntlet</b>&nbsp;– test decks against a set of opponents</label>
      <label class="check"><input type="radio" name="mode" value="round-robin"> <b>Round robin</b>&nbsp;– every deck against every other</label></div>
      <div class="section"><h3 id="t1">Decks to test</h3><div class="pick" id="tested"></div></div>
      <div class="section" id="oppbox"><h3>Opponents <a class="small" href="#" id="allopp">all</a> · <a class="small" href="#" id="noopp">none</a></h3><div class="pick" id="opps"></div></div>
      <div class="form section">
        <label class="field">Name<input id="fname" type="text" placeholder="e.g. scrap vs field"></label>
        <label class="field">Games per matchup<input id="games" type="number" value="500" min="20" max="20000"></label>
        <label class="field">Player<select id="agent"><option value="heuristic">rule-based (heuristic)</option><option value="random">random</option></select></label>
        <label class="field">Rules<select id="rules">${["mr2", "mr3", "mr4", "mr5"].map(r => `<option ${r === ((firstFmt && firstFmt.rules) || "mr3") ? "selected" : ""}>${r}</option>`).join("")}</select></label>
        <label class="field">Seed<input id="seed" type="number" value="${Math.floor(Math.random() * 100000)}"></label>
        <label class="check" style="align-self:end"><input id="brains" type="checkbox" checked> use trained players</label>
      </div>
      <div id="warn" class="section"></div>
      <div class="row spread"><span id="summary" class="muted"></span><button class="btn primary" id="go">⚔ Start fight</button></div>
    </div>`;
  const draw = () => {
    const rr = state.mode === "round-robin";
    $("#t1").textContent = rr ? "Decks in the round robin" : "Decks to test";
    $("#oppbox").hidden = rr;
    const pick = (el, set) => { el.innerHTML = decks.map(d => `<label class="${set.has(d.name) ? "on" : ""}"><input type="checkbox" value="${esc(d.name)}" ${set.has(d.name) ? "checked" : ""}>${esc(d.name)}${d.hasBrain ? " 🧠" : ""}</label>`).join(""); $$("input", el).forEach(i => i.onchange = () => { i.checked ? set.add(i.value) : set.delete(i.value); draw(); }); };
    pick($("#tested"), state.tested); pick($("#opps"), state.opps);
    const illegal = decks.filter(d => (state.tested.has(d.name) || (!rr && state.opps.has(d.name))) && validate(d).length).map(d => d.name);
    $("#warn").innerHTML = illegal.length ? `<div class="notice">Not legal in their format: <b>${illegal.map(esc).join(", ")}</b>. The fight will still run; fix them in the deck editor if you want a fair test.</div>` : "";
    let pairs = 0;
    if (rr) pairs = state.tested.size * (state.tested.size - 1) / 2;
    else { const seen = new Set(); for (const a of state.tested) for (const b of state.opps) if (a !== b) seen.add([a, b].sort().join("|")); pairs = seen.size; }
    const g = +$("#games").value || 0;
    state.pairs = pairs;
    $("#summary").innerHTML = pairs ? `<b>${pairs}</b> matchup${pairs > 1 ? "s" : ""} × ${g} games = <b>${(pairs * g).toLocaleString()}</b> games · roughly ${Math.max(3, Math.round(4 + g / 400 * 1.5))} minutes` : "Pick at least two different decks.";
    $("#go").disabled = !pairs || pairs > 256;
  };
  $$("input[name=mode]").forEach(r => r.onchange = () => { state.mode = r.value; draw(); });
  $("#games").oninput = draw;
  $("#allopp").onclick = e => { e.preventDefault(); decks.forEach(d => state.opps.add(d.name)); draw(); };
  $("#noopp").onclick = e => { e.preventDefault(); state.opps.clear(); draw(); };
  $("#go").onclick = async () => {
    if (needToken()) return;
    const rr = state.mode === "round-robin";
    const allOpps = state.opps.size === decks.length;
    const name = $("#fname").value.trim() || (rr ? "round robin " + [...state.tested].join(", ") : [...state.tested].join(", ") + " vs " + (allOpps ? "all" : [...state.opps].join(", ")));
    try {
      $("#go").disabled = true;
      await dispatch("fight.yml", { name: name.slice(0, 80), mode: state.mode, decks: [...state.tested].join(","), opponents: rr ? "" : (allOpps ? "all" : [...state.opps].join(",")),
        games: String(+$("#games").value), agent: $("#agent").value, brains: String($("#brains").checked), rules: $("#rules").value, seed: String(+$("#seed").value) });
      toast("Fight started"); location.hash = "#/runs";
    } catch (e) { toast("Could not start: " + e.message, true); $("#go").disabled = false; }
  };
  draw();
};

pages.runs = async (app) => {
  app.innerHTML = `<div class="head"><div><h1>Results</h1></div><button class="btn" id="refresh">↻ Refresh</button></div>
    <div class="panel"><h2>Running and recent jobs</h2><div id="jobs"><p class="muted">Loading…</p></div></div>
    <div class="panel"><h2>Finished fights</h2><div id="list"><p class="muted">Loading…</p></div></div>`;
  const drawJobs = async () => {
    try {
      const r = await gh(repoPath(`/actions/runs?per_page=30`));
      const runs = ((r && r.workflow_runs) || []).filter(x => /^(Fight|Train)/.test(x.display_title || x.name || ""));
      const el = $("#jobs"); if (!el) return;
      el.innerHTML = runs.length ? `<table><thead><tr><th>Job</th><th>Started</th><th>Status</th><th></th></tr></thead><tbody>${runs.slice(0, 12).map(x => {
        const st = x.status === "completed" ? x.conclusion : x.status;
        return `<tr><td>${esc(x.display_title || x.name)}</td><td class="small">${fmtDate(x.created_at)}</td><td><span class="status ${esc(st)}">${esc(st.replace("_", " "))}</span></td><td><a href="${esc(x.html_url)}" target="_blank" rel="noopener">GitHub log ↗</a></td></tr>`;
      }).join("")}</tbody></table>` : '<p class="muted">No fights or training yet.</p>';
      if (runs.some(x => x.status !== "completed")) { clearTimeout(pages.runs.t); pages.runs.t = setTimeout(() => { if (location.hash.startsWith("#/runs")) { Store.runs = null; drawJobs(); drawList(); } }, 20000); }
    } catch (e) { const el = $("#jobs"); if (el) el.innerHTML = `<p class="neg">${esc(e.message)}</p>`; }
  };
  const drawList = async () => {
    const ids = await loadRunList();
    const runs = (await Promise.all(ids.map(id => loadRun(id).catch(() => null)))).filter(Boolean);
    const el = $("#list"); if (!el) return;
    el.innerHTML = runs.length ? `<table><thead><tr><th>Fight</th><th>Date</th><th>Mode</th><th class="num">Matchups</th><th class="num">Games</th><th>Winner</th></tr></thead><tbody>${runs.map(r => `<tr class="link" data-id="${esc(r.id)}"><td><b>${esc(r.name)}</b></td><td class="small">${fmtDate(r.created)}</td><td class="small">${esc(r.mode)} · ${esc(r.agent)}${r.brains ? " 🧠" : ""} · ${esc(r.rules)}</td><td class="num">${r.matchups.length}</td><td class="num">${r.games_total.toLocaleString()}</td><td>${r.ranking[0] ? `${esc(r.ranking[0].deck)} <span class="small muted">${pct(r.ranking[0].win_rate)}</span>` : ""}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">No finished fights yet.</p>';
    $$("tr.link", el).forEach(tr => tr.onclick = () => location.hash = "#/run/" + encodeURIComponent(tr.dataset.id));
  };
  $("#refresh").onclick = () => { Store.runs = null; drawJobs(); drawList(); };
  drawJobs(); drawList();
};

pages.run = async (app, id) => {
  await loadCards();
  const r = await loadRun(id);
  if (!r) { app.innerHTML = '<div class="panel empty">Fight not found.</div>'; return; }
  const names = r.ranking.map(x => x.deck);
  const cell = (a, b) => {
    const m = r.matchups.find(m => (m.a === a && m.b === b) || (m.a === b && m.b === a));
    if (!m) return null;
    return m.a === a ? { rate: m.win_rate_a, games: m.games } : { rate: (m.wins_b + 0.5 * m.draws) / Math.max(m.games, 1), games: m.games };
  };
  app.innerHTML = `<div class="head"><div><h1>${esc(r.name)}</h1><div class="muted">${fmtDate(r.created)} · ${esc(r.mode)} · ${r.games_per_matchup} games per matchup · player: ${esc(r.agent)}${r.brains ? " (trained where available)" : ""} · rules ${esc(r.rules)} · seed ${esc(r.seed)}</div></div>
    ${r.actions_url ? `<a class="btn" href="${esc(r.actions_url)}" target="_blank" rel="noopener">GitHub log ↗</a>` : ""}</div>
    ${r.errors_total ? `<div class="notice">${r.errors_total} games stopped with an engine error and are not counted.</div>` : ""}
    <div class="grid2">
      <div class="panel"><h2>Ranking</h2><table><thead><tr><th>#</th><th>Deck</th><th class="num">Win rate</th><th class="num">95% range</th><th class="num">Games</th><th class="num">Matchups won</th></tr></thead><tbody>
        ${r.ranking.map(x => `<tr class="link" data-deck="${esc(x.deck)}"><td>${x.rank === 1 ? '<b style="color:var(--gold)">1</b>' : x.rank}</td><td><b>${esc(x.deck)}</b></td><td class="num"><b>${pct(x.win_rate)}</b></td><td class="num small muted">${pct(x.ci95[0], 0)}–${pct(x.ci95[1], 0)}</td><td class="num">${x.games}</td><td class="num">${x.matchups_won}/${x.matchups}</td></tr>`).join("")}
      </tbody></table><p class="small muted">Click a deck for its card statistics in this fight.</p></div>
      <div class="panel" style="overflow-x:auto"><h2>Matchups</h2><p class="small muted">Win rate of the row deck against the column deck.</p>
        <table class="matrix"><thead><tr><th></th>${names.map(n => `<th class="small">${esc(n)}</th>`).join("")}</tr></thead><tbody>
        ${names.map(a => `<tr><th class="rowh small">${esc(a)}</th>${names.map(b => { if (a === b) return '<td class="cell" style="background:#f3f2ee"></td>'; const c = cell(a, b); return c ? `<td class="cell" style="${heat(c.rate)}" title="${c.games} games">${pct(c.rate, 0)}</td>` : '<td class="cell" style="background:#faf9f6"></td>'; }).join("")}</tr>`).join("")}
        </tbody></table></div>
    </div>
    <div id="dstats"></div>`;
  const pick = (tr, scroll) => { $$("tr.link", app).forEach(x => x.style.background = ""); tr.style.background = "var(--accent-soft)"; deckStats($("#dstats"), r, tr.dataset.deck); if (scroll) $("#dstats").scrollIntoView({ behavior: "smooth" }); };
  $$("tr.link", app).forEach(tr => tr.onclick = () => pick(tr, true));
  const first = $("tr.link", app); if (first) pick(first, false);
};

pages.formats = async (app) => {
  await Promise.all([loadCards(), loadFormats()]);
  const formats = Store.formats;
  let cur = formats[0];
  const draw = () => {
    app.innerHTML = `<div class="head"><div><h1>Formats</h1><div class="muted">Rules and forbidden/limited list used to check decks and run fights.</div></div>
      <div class="row"><select id="fsel">${formats.map(f => `<option value="${esc(f.id)}" ${cur && f.id === cur.id ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select><button class="btn" id="newf">+ New format</button></div></div>
      ${cur ? `<div class="panel">
        <div class="form"><label class="field">Name<input id="fn" type="text" value="${esc(cur.name)}"></label>
        <label class="field">Rules<select id="fr">${[["mr2", "MR2 (before 2014)"], ["mr3", "MR3 (2014–2017)"], ["mr4", "MR4 (2017–2020)"], ["mr5", "MR5 (2020+)"]].map(([v, n]) => `<option value="${v}" ${v === cur.rules ? "selected" : ""}>${n}</option>`).join("")}</select></label></div>
        ${cur.notes ? `<p class="small muted">${esc(cur.notes)}</p>` : ""}
      </div>
      <div class="grid2 section">
        <div class="panel"><h2>Forbidden &amp; limited (${cur.limits.size})</h2>
          <input id="bq" type="text" placeholder="Add a card…" style="width:100%"><div id="bres"></div>
          <table class="section"><tbody>${[...cur.limits].sort((a, b) => a[1] - b[1] || card(a[0]).name.localeCompare(card(b[0]).name)).map(([id, n]) => `<tr><td>${esc(card(id).name)}</td><td><select data-lim="${id}">${[[0, "forbidden"], [1, "limited"], [2, "semi-limited"], [3, "unlimited (remove)"]].map(([v, l]) => `<option value="${v}" ${v === n ? "selected" : ""}>${l}</option>`).join("")}</select></td></tr>`).join("") || '<tr><td class="muted">No restrictions yet: every card can be played at 3.</td></tr>'}</tbody></table></div>
        <div class="panel"><h2>Paste a list</h2><p class="small muted">Paste an EDOPro/YGOPro <code>.lflist.conf</code> (lines like <code>12345678 1 --Card name</code>) or lines like <code>Pot of Greed 0</code> / <code>Card name: limited</code>. This replaces the list.</p>
          <textarea id="paste"></textarea><div class="row" style="margin-top:8px"><button class="btn" id="dopaste">Replace list</button><span id="pmsg" class="small"></span></div></div>
      </div>
      <div class="row section"><button class="btn primary" id="fsave">Save format</button></div>` : '<div class="panel empty">No formats yet.</div>'}`;
    $("#fsel") && ($("#fsel").onchange = e => { cur = formats.find(f => f.id === e.target.value); draw(); });
    if (cur) { $("#fn").oninput = e => { cur.name = e.target.value; cur.dirty = true; }; $("#fr").onchange = e => { cur.rules = e.target.value; cur.dirty = true; }; }
    $("#newf").onclick = () => { const n = prompt("Format name (e.g. 2014-04 TCG):"); if (!n) return; const f = { id: slug(n), name: n, rules: "mr3", banlist: `formats/${slug(n)}.lflist.conf`, limits: new Map(), isNew: true }; formats.push(f); cur = f; draw(); };
    if (!cur) return;
    $$("select[data-lim]").forEach(s => s.onchange = () => { const id = +s.dataset.lim, v = +s.value; v === 3 ? cur.limits.delete(id) : cur.limits.set(id, v); cur.dirty = true; draw(); });
    $("#bq").oninput = e => {
      const q = e.target.value.toLowerCase().trim();
      $("#bres").innerHTML = q.length < 2 ? "" : DB.list.filter(c => c.lname.includes(q)).slice(0, 8).map(c => `<div class="cardrow" data-id="${c.id}"><span class="meta"><span class="dot ${kind(c)}"></span>${esc(c.name)}</span>${[0, 1, 2].map(v => `<button class="btn sm" data-set="${v}" data-id="${c.id}">${["forbid", "limit", "semi"][v]}</button>`).join("")}</div>`).join("");
      $$("[data-set]", $("#bres")).forEach(b => b.onclick = () => { cur.limits.set(+b.dataset.id, +b.dataset.set); cur.dirty = true; draw(); });
    };
    $("#dopaste").onclick = () => {
      const lim = new Map(), bad = [];
      const byName = new Map(DB.list.map(c => [c.lname, c]));
      for (let line of $("#paste").value.split(/\r?\n/)) {
        line = line.trim(); if (!line || /^[#!$]/.test(line)) continue;
        let m = line.match(/^(\d{4,})\s+(\d)/);
        if (m) { lim.set(+m[1], +m[2]); continue; }
        m = line.match(/^(.+?)\s*[:\t,-]?\s*(0|1|2|forbidden|banned|limited|semi-limited|semi)\s*$/i);
        if (!m) { bad.push(line); continue; }
        const c = byName.get(m[1].trim().toLowerCase()); if (!c) { bad.push(m[1]); continue; }
        const w = m[2].toLowerCase(); lim.set(c.id, /^\d$/.test(w) ? +w : w.startsWith("semi") ? 2 : w === "limited" ? 1 : 0);
      }
      if (!lim.size) { $("#pmsg").innerHTML = '<span class="neg">Nothing recognised.</span>'; return; }
      cur.limits = lim; cur.dirty = true; draw();
      toast(`${lim.size} cards read${bad.length ? `, ${bad.length} lines not understood: ${bad.slice(0, 3).join("; ")}` : ""}`, bad.length > 0);
    };
    $("#fsave").onclick = async () => {
      if (needToken()) return;
      cur.name = $("#fn").value.trim() || cur.name; cur.rules = $("#fr").value;
      const groups = [[0, "Forbidden"], [1, "Limited"], [2, "Semi-limited"]];
      const text = [`#[${cur.name}]`, `!${cur.name}`, ...groups.flatMap(([v, h]) => [`#${h}`, ...[...cur.limits].filter(([, n]) => n === v).map(([id]) => `${id} ${v} --${card(id).name}`)])].join("\n") + "\n";
      try {
        await putFile(cur.banlist, text, `Update banlist ${cur.name}`);
        const out = { formats: formats.map(({ id, name, rules, banlist, notes }) => ({ id, name, rules, banlist, ...(notes ? { notes } : {}) })) };
        await putFile("formats/formats.json", JSON.stringify(out, null, 1) + "\n", `Update format ${cur.name}`);
        cur.dirty = false; cur.isNew = false; toast("Format saved");
      } catch (e) { toast("Save failed: " + e.message, true); }
    };
  };
  draw();
};

pages.settings = async (app) => {
  app.innerHTML = `<div class="head"><div><h1>Settings</h1><div class="muted">Stored only in this browser.</div></div></div>
    <div class="panel"><div class="form">
      <label class="field">GitHub owner<input id="owner" type="text" value="${esc(cfg.owner)}"></label>
      <label class="field">Repository<input id="repo" type="text" value="${esc(cfg.repo)}"></label>
      <label class="field" style="grid-column:span 2">Access token<input id="token" type="password" value="${esc(cfg.token)}" placeholder="github_pat_…"></label>
    </div>
    <div class="row section"><button class="btn primary" id="ssave">Save and test</button><button class="btn" id="sclear">Remove token</button><span id="smsg"></span></div></div>
    <div class="panel"><h2>Getting a token (once)</h2><ol class="small">
      <li>Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub → Settings → Fine-grained tokens → Generate new token</a>.</li>
      <li>Repository access: <b>Only select repositories</b> → <code>${esc(cfg.repo)}</code>.</li>
      <li>Permissions → Repository: <b>Contents: Read and write</b>, <b>Actions: Read and write</b> (Metadata: read is added automatically).</li>
      <li>Generate, copy and paste it above. It stays in this browser only; anyone using this browser profile can use it.</li></ol>
      <p class="small muted">Without a token you can browse decks and results (GitHub allows about 60 page loads per hour), but not save or start fights.</p></div>`;
  $("#ssave").onclick = async () => {
    cfg.owner = $("#owner").value.trim(); cfg.repo = $("#repo").value.trim(); cfg.token = $("#token").value.trim(); cfg.branch = null;
    LS.set("owner", cfg.owner); LS.set("repo", cfg.repo); LS.set("token", cfg.token);
    Object.assign(Store, { decks: null, formats: null, runs: null }); Store.runCache.clear(); Store.brains.clear();
    try {
      await getBranch();
      if (!cfg.token) { $("#smsg").innerHTML = `<span class="pos">Connected to ${esc(cfg.repoInfo.full_name)} (read only, no token).</span>`; }
      else {
        $("#smsg").innerHTML = '<span class="muted">Connected, checking what the token may do…</span>';
        const write = await canWrite();
        let actions = true;
        try { await gh(repoPath("/actions/workflows?per_page=1")); } catch { actions = false; }
        $("#smsg").innerHTML = write
          ? `<span class="pos">Connected to ${esc(cfg.repoInfo.full_name)}: can save decks and formats${actions ? " and start fights" : ""}.</span>`
          : `<span class="neg">Connected, but this token cannot save files: give it <b>Contents: Read and write</b> for ${esc(cfg.repo)} on GitHub (Settings → Developer settings → Fine-grained tokens → edit), then test again.</span>`;
      }
      updateConn();
    } catch (e) { $("#smsg").innerHTML = `<span class="neg">${esc(e.message)}</span>`; }
  };
  $("#sclear").onclick = () => { cfg.token = ""; LS.set("token", ""); $("#token").value = ""; updateConn(); toast("Token removed"); };
};

// ------------------------------------------------------------------ router
function updateConn() {
  const el = $("#conn");
  el.className = "conn " + (cfg.token ? "ok" : "ro");
  el.textContent = `${cfg.owner}/${cfg.repo}${cfg.token ? "" : " · read only"}`;
}
async function route() {
  window.onbeforeunload = null;
  const app = $("#app"); app.onclick = null;
  const [path, query] = location.hash.slice(1).split("?");
  const parts = (path || "/decks").split("/").filter(Boolean);
  const page = parts[0] || "decks", arg = parts[1] ? decodeURIComponent(parts[1]) : "";
  const navKey = { deck: "decks", edit: "decks", run: "runs" }[page] || page;
  $$("[data-nav]").forEach(a => a.classList.toggle("on", a.dataset.nav === navKey));
  if (!pages[page]) { location.hash = "#/decks"; return; }
  app.innerHTML = '<p class="muted">Loading…</p>';
  try { await pages[page](app, arg, new URLSearchParams(query || "")); window.scrollTo(0, 0); }
  catch (e) {
    console.error(e);
    app.innerHTML = `<div class="notice err">${esc(e.message)}</div>${e.status === 404 || /not found/i.test(e.message) || e.status === 401 ? '<p><a class="btn" href="#/settings">Check settings</a></p>' : ""}`;
  }
}
window.addEventListener("hashchange", route);
updateConn();
route();
