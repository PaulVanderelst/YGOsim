// YGOsim web interface. Everything is stored in the GitHub repository:
//   decks/<name>.ydk (+ .txt, .brain.json: frozen per-deck card data the network reads), formats/*, results/runs/<id>/run.json
//   (tests), results/duels.json (your duels). The computer player learns by itself in the learning loop (branch learned-player);
//   the Computer page follows it. Tests run as GitHub Actions workflows started from here.
"use strict";

// ------------------------------------------------------------------ settings
// Saved on this device. Things that belong to whoever is logged in (duels waiting to be sent, Play choices, last decks, tabs) are
// kept apart per account, so Paul and a player account used on the same device never share them. The owner keeps the plain keys.
const PER_ACCOUNT = /^(duelsPending|play\.|recentDecks|decks\.tab|tournament\.rounds|ideas\.area)/;
const acctKey = k => { if (!PER_ACCOUNT.test(k)) return k;
  try { const sess = localStorage.getItem("ygosim.session"), p = localStorage.getItem("ygosim.player"); return sess && p && !localStorage.getItem("ygosim.token") ? k + "@" + p.toLowerCase() : k; } catch { return k; } };
const LS = {
  get(k, d) { try { const v = localStorage.getItem("ygosim." + acctKey(k)); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("ygosim." + acctKey(k), v); } catch {} },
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
  raw: new URLSearchParams(location.search).get("raw") || LS.get("raw", "https://raw.githubusercontent.com"),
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
// Artwork only (square), cut out of the small card picture: much lighter than the separate artwork files, and the card
// lists use the same pictures.
// deck pictures: the artwork only (no card frame), cropped to fill any tile shape
const artImg = id => `https://images.ygoprodeck.com/images/cards_cropped/${id}.jpg`;
const artTag = id => `<span class="art k-${kind(card(id))}"><span class="tname">${esc(card(id).name)}</span><img loading="lazy" decoding="async" src="${artImg(+id)}" alt="" onerror="this.remove()"></span>`;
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

// ------------------------------------------------------------------ offline
// The app keeps working offline (playing, browsing what's on the device). What needs the internet says so plainly.
const isOffline = () => navigator.onLine === false;
function offlineError(what) {
  const e = new Error(`You're offline: ${what} needs the internet. Try again when you're back online – the rest of the app keeps working.`);
  e.offline = true;
  return e;
}
const NOT_SAVED_HERE = "This isn't saved on this device yet. Open it once while you're online, then it works offline too.";

// ------------------------------------------------------------------ GitHub API
async function gh(path, opts = {}) {
  const headers = { Accept: "application/vnd.github+json", ...(opts.headers || {}) };
  if (cfg.token) headers.Authorization = "Bearer " + cfg.token;
  const writing = opts.method && opts.method !== "GET";
  if (isOffline()) throw offlineError(writing ? "saving to GitHub" : "loading this from GitHub");
  let r;
  try { r = await fetch(cfg.api + path, { ...opts, headers, cache: "no-store" }); }
  catch { throw offlineError(writing ? "saving to GitHub" : "loading this from GitHub"); } // no connection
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
// All jobs of a workflow run: GitHub gives at most 100 per page, and a full meta test has about 143
async function runJobs(id) {
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const r = await gh(repoPath(`/actions/runs/${id}/jobs?per_page=100&page=${page}`));
    const jobs = (r && r.jobs) || []; all.push(...jobs);
    if (jobs.length < 100 || (r && r.total_count && all.length >= r.total_count)) break;
  }
  return all;
}
const enc = p => p.split("/").map(encodeURIComponent).join("/");
async function getBranch() {
  return cfg.branch ||= LS.get(`branch.${cfg.owner}/${cfg.repo}`, "") || "main"; // fetchTree corrects a wrong guess
}
async function checkRepo() {
  const r = await gh(repoPath("")); if (!r) throw new Error(`Repository ${cfg.owner}/${cfg.repo} not found (or the token has no access).`);
  cfg.branch = r.default_branch; cfg.repoInfo = r; LS.set(`branch.${cfg.owner}/${cfg.repo}`, cfg.branch);
}
// The whole file list, then files are read from GitHub's file server (fast, no rate limit) at the exact commit,
// so they are never stale. A list older than a minute is still used at once while a new one is fetched (refreshTree).
async function repoTree(force = false) {
  if (Store.tree && !force) {
    if (Date.now() - Store.treeAt > 60000 && !Store.refreshing) refreshTree();
    return Store.tree;
  }
  if (!Store.treePromise || force) {
    const mine = Store.treePromise = fetchTree().then(t => { if (Store.treePromise === mine) { Store.tree = t; Store.treeAt = Date.now(); saveSnapshot(); } return t; })
      .finally(() => { if (Store.treePromise === mine) Store.treePromise = null; });
  }
  return Store.treePromise;
}
async function fetchTree(again = false) {
  const br = await getBranch(), ref = encodeURIComponent(br);
  let [b, t] = await Promise.all([gh(repoPath(`/branches/${ref}`)), gh(repoPath(`/git/trees/${ref}?recursive=1`))]);
  if (!b) { await checkRepo(); if (again) throw new Error(`Branch ${cfg.branch} not found.`); return fetchTree(true); }
  // a commit landed between the two answers: read the list of exactly this commit
  if (!t || !b.commit.commit || t.sha !== b.commit.commit.tree.sha) t = await gh(repoPath(`/git/trees/${b.commit.sha}?recursive=1`));
  const map = new Map();
  for (const e of t.tree) map.set(e.path, { type: e.type === "tree" ? "dir" : "file", sha: e.sha });
  return { commit: b.commit.sha, map };
}
// ---- last known state, kept on this device: pages open from it at once, then refreshTree brings them up to date
const SNAP = () => `${location.origin}/__ygosim_snapshot/${cfg.owner}/${cfg.repo}`;
function saveSnapshot() {
  clearTimeout(saveSnapshot.t);
  saveSnapshot.t = setTimeout(async () => {
    const t = Store.tree; if (!t) return;
    try {
      const files = [], keep = new Set([blobKey("learned-player-history")]);   // the learning history (section Progress) stays
      for (const [p, e] of t.map) {
        if (!/^(decks|formats|results)(\/|$)|^learning(-played)?\.json$/.test(p)) continue;
        const text = e.type === "file" ? blobMem.get(e.sha) : undefined;
        files.push([p, e.type, e.sha, text !== undefined && text.length <= 20000 ? text : null]);
        keep.add(blobKey(e.sha));
      }
      await (await caches.open("ygosim-snapshot")).put(SNAP(), new Response(JSON.stringify({ commit: t.commit, files })));
      const c = await caches.open("ygosim-blobs"); // forget large files that no longer exist
      for (const q of await c.keys()) if (!keep.has(q.url)) c.delete(q);
    } catch {}
  }, 1500);
}
async function readSnapshot() {
  try {
    let x = await (await caches.open("ygosim-snapshot")).match(SNAP());
    // never opened on this device: one file with all decks, made when the site was published (scripts/build_site_data.py)
    if (!x && location.hostname.endsWith("github.io")) x = await fetch("data/start.json").then(r => r.ok ? r : null).catch(() => null);
    if (!x) return false;
    const { commit, files } = await x.json(), map = new Map();
    for (const [p, type, sha, text] of files) { map.set(p, { type, sha }); if (text !== null) blobMem.set(sha, text); }
    if (Store.tree) return false; // the network was faster
    Store.tree = { commit, map }; Store.treeAt = 0;
    return true;
  } catch { return false; }
}
// Fetches the newest file list; when something changed, reloads that data and redraws the page (unless you are busy on it).
function refreshTree() {
  const old = Store.tree;
  return Store.refreshing = (async () => {
    let t;
    try { t = await repoTree(true); } catch (e) { Store.treeAt = Date.now(); if (!e.offline) toast(`Showing the last saved data: ${e.message}`, true); return; }
    await applyTree(old, t);
  })().finally(() => { Store.refreshing = null; });
}
async function applyTree(old, t) {
  if (!old) return;
  const changed = [];
  for (const [p, e] of t.map) if ((old.map.get(p) || {}).sha !== e.sha) changed.push(p);
  for (const p of old.map.keys()) if (!t.map.has(p) && /^(decks|formats|results)\//.test(p)) changed.push(p);
  const any = re => changed.some(p => re.test(p)), data = any(/^(decks|formats|results)\//);
  if (!data) return;
  await routing.catch(() => {}); // a page that is still being drawn from the old data finishes first
  for (const p of changed) if (p.endsWith(".brain.json")) Store.brains.delete(p.slice(6, -11));
  if (any(/^decks\//)) await loadDecks(true);
  else if (any(/^results\/crates\//)) await applyCrate();
  if (any(/^formats\//)) await loadFormats(true);
  if (any(/^results\/runs/)) Store.runs = null;
  if (any(/^results\/duels/)) Store.duels = null;
  await redrawQuietly();
}
// newer data arrived: draw the page again, unless you are busy on it
async function redrawQuietly() {
  const page = location.hash.slice(2).split(/[/?]/)[0] || "decks";
  if (["decks", "deck", "meta", "training", "record", "run", "play"].includes(page) && !touched && !$(".modal") && !$(".duel, .sidescreen")) { const y = scrollY; await route(true); scrollTo(0, y); }
}
async function listDir(path) {
  const t = await repoTree(), pre = path.replace(/\/$/, "") + "/", out = [];
  for (const [p, e] of t.map) if (p.startsWith(pre) && !p.slice(pre.length).includes("/")) out.push({ name: p.slice(pre.length), path: p, type: e.type, sha: e.sha });
  return out;
}
const blobMem = new Map();
const blobKey = sha => location.origin + "/__ygosim_blob/" + sha;
async function blobCacheGet(sha) {
  try { const c = await caches.open("ygosim-blobs"); const r = await c.match(blobKey(sha)); return r ? await r.text() : null; } catch { return null; }
}
async function blobCachePut(sha, text) {
  try { const c = await caches.open("ygosim-blobs"); await c.put(blobKey(sha), new Response(text)); } catch {}
}
async function getFile(path) {
  const t = await repoTree(), e = t.map.get(path);
  if (!e || e.type !== "file") return null;
  if (blobMem.has(e.sha)) return { text: blobMem.get(e.sha), sha: e.sha };
  let text = e.sha ? await blobCacheGet(e.sha) : null;
  if (text === null) {
    try {
      const r = await fetch(`${cfg.raw}/${cfg.owner}/${cfg.repo}/${t.commit}/${enc(path)}`);
      if (!r.ok) throw new Error(r.status);
      text = await r.text();
    } catch {
      if (isOffline()) { const err = new Error(NOT_SAVED_HERE); err.offline = true; throw err; }
      const raw = await gh(repoPath(`/contents/${enc(path)}?ref=${t.commit}`), { headers: { Accept: "application/vnd.github.raw+json" } });
      if (raw === null) return null;
      text = typeof raw === "string" ? raw : JSON.stringify(raw);
    }
    if (text.length > 20000) blobCachePut(e.sha, text);
    else saveSnapshot();
  }
  blobMem.set(e.sha, text);
  return { text, sha: e.sha };
}
async function getJSON(path) { const f = await getFile(path); return f ? JSON.parse(f.text) : null; }
function needToken() { if (isMember()) { toast(`Only ${OWNER} can change this`, true); return true; } if (!cfg.token) { toast("Add a GitHub token here, in Settings, to save or start runs.", true); location.hash = "#/settings"; return true; } return false; }
async function putFile(path, text, message, sha) {
  if (isOffline()) throw offlineError("saving to GitHub");
  const attempt = async (fresh) => {
    const body = { message, content: b64encode(text), branch: await getBranch() };
    const e = (await repoTree(fresh)).map.get(path);
    if (e) body.sha = e.sha; else if (sha && !fresh) body.sha = sha;
    return gh(repoPath(`/contents/${enc(path)}`), { method: "PUT", body: JSON.stringify(body) });
  };
  let r;
  try { r = await attempt(false); } catch (err) { if (err.status === 409 || err.status === 422) r = await attempt(true); else throw err; }
  Store.tree = null;
  return r.content.sha;
}
async function deleteFile(path, message) {
  if (isOffline()) throw offlineError("deleting on GitHub");
  const e = (await repoTree(true)).map.get(path);
  if (!e) return;
  await gh(repoPath(`/contents/${enc(path)}`), { method: "DELETE", body: JSON.stringify({ message, sha: e.sha, branch: cfg.branch }) });
  Store.tree = null;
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
  if (isOffline()) throw offlineError("starting tests on GitHub");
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
  return DB.promise ||= readCards().catch(e => { DB.promise = null; throw e; });
}
// The list is kept on this device and used at once; a newer one is fetched afterwards for the next visit.
async function readCards() {
  const url = new URL("data/cards.json", location.href).href, c = await caches.open("ygosim-data").catch(() => null), have = c && await c.match(url);
  const get = async () => {
    const r = await fetch(url);
    if (!r.ok) throw new Error("Card list (data/cards.json) is missing. It is built when the site is deployed.");
    if (c) c.put(url, r.clone()).catch(() => {});
    return r;
  };
  let { cards, sets } = await (have || await get()).json(), old = have && !sets;
  if (old) { try { ({ cards, sets } = await (await get()).json()); } catch { /* offline: the kept list will do */ } } // kept before archetypes were in it (29 Dec 2026)
  DB.sets = sets || [];
  if (have && !old) setTimeout(() => get().catch(() => {}), 5000);
  for (const [id, name, type, atk, def, level, race, attr, sets, date] of cards) {
    const c = { id, name, type, atk, def, level, race, attr, sets: sets || [], date: date || 0, text: "", lname: name.toLowerCase() };
    DB.byId.set(id, c); DB.list.push(c);
  }
  DB.loaded = true;
}
// Card texts are a separate, larger file: loaded on first need.
function loadTexts() {
  if (!DB.textsPromise) DB.textsPromise = fetch("data/cards-text.json").then(r => r.json()).then(t => {
    for (const [id, text] of Object.entries(t)) { const c = DB.byId.get(+id); if (c) { c.text = text; c.ltext = text.toLowerCase(); } }
    DB.textsLoaded = true;
  }).catch(() => { DB.textsPromise = null; });
  return DB.textsPromise;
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
  const d = { name, format: "", cover: 0, family: "", variant: "", parent: "", creator: "", main: [], extra: [], side: [] };
  let zone = "main";
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    if (line === "#main") { zone = "main"; continue; }
    if (line === "#extra") { zone = "extra"; continue; }
    if (line === "!side") { zone = "side"; continue; }
    if (line.startsWith("#format")) { d.format = line.slice(7).trim(); continue; }
    if (line.startsWith("#cover")) { d.cover = parseInt(line.slice(6), 10) || 0; continue; }
    const vm = line.match(/^#(family|variant|parent|creator)\s+(.*)$/);
    if (vm) { d[vm[1]] = vm[2].trim(); continue; }
    if (line[0] === "#" || line[0] === "!") continue;
    if (/^\d+$/.test(line)) d[zone].push(+line);
  }
  return d;
}
// ------------------------------------------------------------------ deck versions
// Versions of one deck are separate deck files sharing a #family; whoever made them, they show together on the deck's page.
// A version has one name (#variant, e.g. "Hero" or "more traps"); the deck without one is the standard version.
// #parent names the deck a version was copied from (used for the card differences).
const HEADER_KEYS = ["family", "variant", "parent", "creator"];   // written in the deck file; creator: who made the deck
// The deck's proper name (#family); a file without one gets it from the file's name: dark-world -> Dark World
const famOf = d => d.family || d.name.split("-").map(w => w[0] ? w[0].toUpperCase() + w.slice(1) : w).join(" ");
const famKey = d => slug(famOf(d));
const variantOf = d => d.variant || "Standard";
const versionsOf = d => allDecks().filter(x => famKey(x) === famKey(d) && (!x.archived || x.mine || x.name === d.name)).sort(versionOrder);
function versionOrder(a, b) { return (a.variant || "").localeCompare(b.variant || "") || (a.creator || "").localeCompare(b.creator || "") || a.name.localeCompare(b.name); }
// Name of a version; with its maker, or else the deck's own name, when two versions are called the same
function versionLabel(d) {
  const same = versionsOf(d).filter(x => x.name !== d.name && variantOf(x).toLowerCase() === variantOf(d).toLowerCase());
  return !same.length ? variantOf(d) : same.some(x => sameName(x.creator || "", d.creator || "")) ? d.name : `${variantOf(d)}, ${d.creator || "?"}`;
}
// Versions are equal; the one you used last stands for the deck (remembered on this device), else one from your crate.
const activeVersion = (d, among = versionsOf(d)) => { const last = LS.get("version." + famKey(d), ""); return among.find(x => x.name === last) || among.find(x => x.mine) || among[0] || d; };
const useVersion = d => { if (d && versionsOf(d).length > 1) LS.set("version." + famKey(d), d.name); };
const deckTitle = famOf;
// Proper name with the version, for texts and tables: "Scrap · Raptor" (n: the deck's file name; a deck that is gone keeps that)
const deckFull = n => { const d = typeof n === "string" ? deckByName(n) : n; return !d ? n : d.variant || versionsOf(d).length > 1 && versionLabel(d) !== "Standard" ? `${famOf(d)} · ${versionLabel(d)}` : famOf(d); };
const shortLabel = versionLabel;
// Names of older tests hold file names ("scrap vs all"): show the decks' proper names
const testName = t => String(t || "").replace(/[a-z0-9]+(?:-[a-z0-9]+)*/g, (w, i, all) => /[A-Za-z0-9-]/.test(all[i - 1] || " ") || /[A-Za-z0-9-]/.test(all[i + w.length] || " ") || !deckByName(w) ? w : deckFull(w));
// Switch between the versions of a deck: buttons with data-ver, or links when `link` gives an address
function versionTabs(d, link) {
  const vs = versionsOf(d); if (vs.length < 2) return "";
  return `<div class="vtabs" role="group" aria-label="Versions of ${esc(famOf(d))}">${vs.map(x => { const on = x.name === d.name, at = `class="${on ? "on" : ""}" title="${esc(x.name)}${x.creator ? `, by ${esc(x.creator)}` : ""}"`;
    return link ? `<a ${at} href="${link(x)}" ${on ? 'aria-current="true"' : ""}>${esc(shortLabel(x))}</a>` : `<button type="button" ${at} data-ver="${esc(x.name)}" aria-pressed="${on}">${esc(shortLabel(x))}</button>`; }).join("")}</div>`;
}
// Card differences between two decks: [{id, n}] with n > 0 = more copies in a, n < 0 = fewer.
function deckDiff(a, b) {
  const cnt = d => { const m = new Map(); for (const id of [...d.main, ...d.extra]) m.set(id, (m.get(id) || 0) + 1); return m; };
  const A = cnt(a), B = cnt(b), out = [];
  for (const id of new Set([...A.keys(), ...B.keys()])) { const n = (A.get(id) || 0) - (B.get(id) || 0); if (n) out.push({ id, n }); }
  return sortCards(out.map(x => x.id)).map(id => out.find(x => x.id === id));
}
function toYdk(d) {
  return ["#created by YGOsim", ...(d.format ? ["#format " + d.format] : []), ...(d.cover ? ["#cover " + d.cover] : []), ...HEADER_KEYS.filter(k => d[k]).map(k => `#${k} ${d[k]}`), "#main", ...d.main, "#extra", ...d.extra, "!side", ...d.side].join("\n") + "\n";
}
function toTxt(d) {
  const out = [];
  if (d.format) out.push("# format " + d.format);
  if (d.cover) out.push(`# cover ${d.cover} ${card(d.cover).name}`);
  for (const k of HEADER_KEYS) if (d[k]) out.push(`# ${k} ${d[k]}`);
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
// The card whose artwork stands for the deck: the one the user chose, else a monster that shares its name
// with the deck, else the monster with the most copies (highest ATK first).
const hasCard = (d, id) => d.main.includes(id) || d.extra.includes(id) || d.side.includes(id);
function autoCover(d) {
  const words = d.name.toLowerCase().split(/[^a-z0-9]+/).map(w => w.length > 4 ? w.replace(/s$/, "") : w).filter(w => w.length > 2);
  const all = [...d.main, ...d.extra];
  let best = all[0] || 0, top = -1;
  for (const id of new Set(all)) {
    const c = card(id);
    if (!(c.type & T.MONSTER)) continue;
    const hits = words.filter(w => (" " + c.lname.replace(/[^a-z0-9]+/g, " ")).includes(" " + w)).length;
    const score = hits * 100000 + all.filter(x => x === id).length * 10000 + Math.max(0, c.atk);
    if (score > top) { top = score; best = id; }
  }
  return best;
}
const coverOf = d => d.cover && hasCard(d, d.cover) ? d.cover : autoCover(d);
// Who may change a deck: the owner his own decks and Claude's, a player with an account the decks they made. Everyone else copies it.
const canEdit = d => !d.kept && (isMember() ? sameName(d.creator || "", player()) : !d.shared);
const coverButton = d => d.name && !canEdit(d) ? `<span class="coverbtn">${coverOf(d) ? artTag(coverOf(d)) : '<span class="art"></span>'}</span>` : `<button class="coverbtn" id="cover" title="Change the deck image" aria-label="Change the deck image">${coverOf(d) ? artTag(coverOf(d)) : '<span class="art"></span>'}<i>${ico("edit")}</i></button>`;
// Popup to choose the deck image among the deck's own cards; onPick gets a card id, or 0 for automatic.
function pickCover(d, onPick) {
  const ids = [...new Set([...sortCards(d.extra), ...sortCards(d.main), ...sortCards(d.side)])];
  if (!ids.length) { toast("Add cards to the deck first", true); return; }
  const m = document.createElement("div"), now = coverOf(d);
  const close = () => { m.remove(); document.removeEventListener("keydown", key); };
  const key = e => { if (e.key === "Escape") close(); };
  m.className = "modal";
  m.innerHTML = `<div class="box one"><div><h2>Deck image</h2><p class="small muted" style="margin:0 0 10px">Pick the card whose artwork represents this deck.</p>
    <div class="artgrid">${ids.map(id => `<button data-cover="${id}" class="${id === now ? "on" : ""}" title="${esc(card(id).name)}" aria-label="${esc(card(id).name)}">${artTag(id)}</button>`).join("")}</div>
    <div class="row" style="margin-top:12px"><button class="btn" data-cover="0">Choose automatically</button><button class="btn" data-close>Cancel</button></div></div></div>`;
  m.onclick = e => {
    const b = e.target.closest("[data-cover]");
    if (b) { close(); onPick(+b.dataset.cover); } else if (e.target === m || e.target.closest("[data-close]")) close();
  };
  document.addEventListener("keydown", key);
  document.body.appendChild(m);
}
// Save only the image choice: one line in the .ydk, and in the .txt because the .ydk is rebuilt from it.
async function saveCover(d, id) {
  if (isMember()) { await relay("/deck", { method: "PUT", body: { name: d.name, text: toYdk({ ...d, cover: id }) } }); d.cover = id; RELAY.data = null; return; }
  await repoTree(true);
  // the text list first: the convert workflow rebuilds the .ydk from it
  for (const [ext, line] of [["txt", `# cover ${id} ${card(id).name}`], ["ydk", `#cover ${id}`]]) {
    const path = `decks/${d.name}.${ext}`, f = await getFile(path);
    if (!f) continue;
    const lines = f.text.split(/\r?\n/).filter(l => !/^#\s*cover\b/.test(l));
    if (id) lines.splice(Math.max(0, lines.findIndex(l => /^#\s*main\b/.test(l))), 0, line);
    const text = lines.join("\n");
    if (text !== f.text) await putFile(path, text, `Set image of deck ${d.name}`, f.sha);
  }
  d.cover = id;
}
const Store = { decks: null, formats: null, runs: null, runCache: new Map(), brains: new Map(), books: new Map() };
// The crate: the decks a player plays with. Every player has one, fills it himself with any deck, and sees only that one:
// decks/crate.json for the owner, results/crates/<name>.json for players without an account, the relay for those with one.
// A device without the GitHub token keeps its changes itself.
// A deck somebody else made is kept as it was when it was added (`lists`: deck name -> .ydk text): its maker can change, archive or
// delete it without changing your crate. Decks you can edit yourself have no such copy: they are always the deck itself.
const crateFile = who => sameName(who, OWNER) ? "decks/crate.json" : `results/crates/${encodeURIComponent(who.toLowerCase()).replace(/%/g, "_")}.json`;
const asCrate = (names, lists) => ({ set: new Set(names || []), lists: { ...(lists || {}) } });
async function loadCrate(who = player() || OWNER) {
  const here = lsJSON("crate." + who, null), hereLists = lsJSON("crateLists." + who, {});
  if (isMember()) { const R = await relayData(), r = R.crates[who]; return r ? asCrate(r, (R.crateLists || {})[who]) : asCrate(here, hereLists); }   // kept by the relay
  const c = await getJSON(crateFile(who)).catch(() => null);
  return here && (!cfg.token || !c) ? asCrate(here, hereLists) : asCrate(c && c.decks, c && c.lists);
}
async function applyCrate() { Store.crate = await loadCrate(); placeCrate(); } // also after another player took over
// The decks as this player sees them: Store.base (every deck as its maker has it now) with the lists of their crate
function placeCrate() {
  const { set, lists } = Store.crate, list = d => [d.main, d.extra, d.side].map(z => [...z].sort((a, b) => a - b).join()).join("|");
  const all = Store.base.map(b => {
    b.mine = set.has(b.name);
    if (!b.mine || !lists[b.name] || canEdit(b)) return b;
    const old = parseYdk(lists[b.name], b.name);
    return list(old) === list(b) ? b : { ...b, main: old.main, extra: old.extra, side: old.side, format: old.format, cover: old.cover, newer: b };
  });
  const have = new Set(all.map(d => d.name));
  for (const n of set) if (!have.has(n) && lists[n]) all.push(Object.assign(parseYdk(lists[n], n), { shared: true, kept: true, mine: true, archived: false })); // deleted by its maker
  Store.all = all.sort((a, b) => a.name.localeCompare(b.name));
  Store.decks = Store.all.filter(d => !d.archived || d.mine);
  famCovers.clear();
}
// change(set) edits the newest saved list of deck names; renew: a deck to take over again as its maker has it now
async function saveCrate(change, message, renew = "") {
  const who = player() || OWNER, live = n => (Store.base || []).find(d => d.name === n), names = c => [...c.set].sort();
  const edit = c => { change(c.set);
    for (const n of Object.keys(c.lists)) if (!c.set.has(n) || (live(n) && canEdit(live(n)))) delete c.lists[n];
    for (const n of c.set) { const d = live(n); if (d && !canEdit(d) && (n === renew || !c.lists[n])) c.lists[n] = toYdk(d); }
    return c; };
  let c;
  if (isMember()) {
    RELAY.data = null; c = edit(await loadCrate(who));
    await relay("/crate", { method: "PUT", body: { decks: names(c), lists: c.lists } });
    if (RELAY.data) { RELAY.data.crates[who] = names(c); (RELAY.data.crateLists = RELAY.data.crateLists || {})[who] = c.lists; LS.set("relayData", JSON.stringify(RELAY.data)); }
  } else if (cfg.token) {
    await repoTree(true);
    const path = crateFile(who), f = await getFile(path), j = f ? JSON.parse(f.text) : { decks: lsJSON("crate." + who, []), lists: lsJSON("crateLists." + who, {}) }; // no file: chosen before this device was connected
    c = edit(asCrate(j.decks, j.lists));
    const text = JSON.stringify({ decks: names(c), ...(Object.keys(c.lists).length ? { lists: c.lists } : {}) }, null, 1) + "\n";
    if (!f || f.text !== text) await putFile(path, text, sameName(who, OWNER) ? message : `${message} (${who})`);
  } else c = edit(await loadCrate(who));
  if (isMember() || !cfg.token) { LS.set("crate." + who, JSON.stringify(names(c))); LS.set("crateLists." + who, JSON.stringify(c.lists)); }
  if (who === (player() || OWNER)) { Store.crate = c; placeCrate(); }
}
// change(set) edits the newest saved list of deck names
async function saveDeckNames(path, change, message) {
  await repoTree(true);
  const f = await getFile(path), set = new Set(f ? JSON.parse(f.text).decks : []);
  change(set);
  const text = JSON.stringify({ decks: [...set].sort() }, null, 1) + "\n";
  if (!f || f.text !== text) await putFile(path, text, message);
  return set;
}
// decks/archive.json lists the decks put away: Store.decks (lists, pickers, meta) leaves them out,
// allDecks() and deckByName() still know them, for old duels and tests.
const allDecks = () => Store.all || Store.decks || [];
async function setArchived(d, on) {
  if (on && (Store.decks || []).length < 3) throw new Error("keep at least two decks");
  const set = await saveDeckNames("decks/archive.json", s => on ? s.add(d.name) : s.delete(d.name), `${on ? "Archive" : "Restore"} ${d.name}`);
  for (const x of Store.base) x.archived = set.has(x.name);
  if (on && Store.crate.set.has(d.name)) await saveCrate(s => s.delete(d.name), `Take ${d.name} out of my crate`); else placeCrate();
  Store.meta = Store.metaP = null;
}
async function loadDecks(force = false) {
  if (Store.decks && !force) return Store.decks;
  const files = await listDir("decks");
  const names = files.filter(f => f.name.endsWith(".ydk")).map(f => f.name.slice(0, -4));
  const brainSet = new Set(files.filter(f => f.name.endsWith(".brain.json")).map(f => f.name.slice(0, -11)));
  const txtSet = new Set(files.filter(f => f.name.endsWith(".txt")).map(f => f.name.slice(0, -4)));
  const bookSet = new Set(files.filter(f => f.name.endsWith(".book.json")).map(f => f.name.slice(0, -10)));
  const away = new Set(((await getJSON("decks/archive.json").catch(() => null)) || {}).decks || []);
  const decks = await Promise.all(names.map(async n => {
    const f = await getFile(`decks/${n}.ydk`);
    const d = parseYdk(f ? f.text : "", n);
    d.sha = f && f.sha; d.hasBrain = brainSet.has(n); d.hasTxt = txtSet.has(n); d.hasBook = bookSet.has(n); d.archived = away.has(n);
    return d;
  }));
  // decks the other players shared (through the relay): playable by everyone, edited only by their creator
  const have = new Set(decks.map(d => d.name));
  for (const x of (await relayData()).decks || []) {
    if (have.has(x.file)) continue;
    const d = parseYdk(x.text, x.file); d.creator = x.player; d.shared = true; d.archived = false;
    have.add(x.file); decks.push(d);
  }
  Store.base = decks;
  await applyCrate();
  // decks added before crates kept the lists (28 Dec 2026): keep them from now on
  if (isMember() && !loadDecks.kept && [...Store.crate.set].some(n => !Store.crate.lists[n] && decks.some(d => d.name === n && !canEdit(d)))) { loadDecks.kept = true; saveCrate(() => {}, "").catch(() => {}); }
  return Store.decks;
}
async function loadFormats(force = false) {
  if (Store.formats && !force) return Store.formats;
  const f = await getJSON("formats/formats.json").catch(() => null);
  const formats = (f && f.formats) || [];
  await Promise.all(formats.map(async fm => {
    fm.limits = new Map();
    if (fm.banlist) {
      const b = await getFile(fm.banlist).catch(() => null);
      fm.banlistText = b ? b.text : "";
      for (const line of fm.banlistText.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d)/);
        if (m) fm.limits.set(+m[1], +m[2]);
      }
    }
  }));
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
// Ranking and matchups of a test without the card statistics (a small file next to run.json).
async function loadSummary(id) {
  const path = `results/runs/${id}/summary.json`, k = "s:" + id;
  if (!(await repoTree()).map.has(path)) return loadRun(id);
  if (!Store.runCache.has(k)) Store.runCache.set(k, getJSON(path).catch(e => { Store.runCache.delete(k); throw e; }));
  return Store.runCache.get(k);
}
// Combo book and weakness report of a deck (decks/<deck>.book.json, made by the "Learn combos" workflow)
async function loadBook(name) {
  if (!Store.books.has(name)) Store.books.set(name, getJSON(`decks/${name}.book.json`).catch(() => null));
  return Store.books.get(name);
}
async function loadBrain(name) {
  if (!Store.brains.has(name)) Store.brains.set(name, getJSON(`decks/${name}.brain.json`).catch(() => null));
  return Store.brains.get(name);
}

// ------------------------------------------------------------------ shared UI pieces
function heat(rate) {
  if (rate === null || rate === undefined) return "background:var(--soft)";
  const t = Math.max(-1, Math.min(1, (rate - 0.5) * 2.5));
  const [r, g, b] = t >= 0 ? [Math.round(236 - 120 * t), Math.round(246 - 40 * t), Math.round(238 - 110 * t)] : [Math.round(250), Math.round(236 + 90 * t), Math.round(232 + 100 * t)];
  return `background:rgb(${r},${g},${b});color:#1d1b26`; // pastel cells keep dark text in both themes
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
const limitIn = (fm, id) => (fm && fm.limits && fm.limits.has(+id) ? fm.limits.get(+id) : 3);
// One card as an image tile; the name shows when the picture is missing and on hover.
function tile(id, o = {}) {
  const c = card(id), lim = o.limit ?? 3;
  return `<div class="tile k-${kind(c)} ${o.dim ? "dim" : ""}" data-id="${c.id}" ${o.zone ? `data-z="${o.zone}"` : ""} title="${esc(c.name)}">
    <span class="tname">${esc(c.name)}</span><img loading="lazy" src="${img(c.id)}" alt="" onerror="this.remove()">
    ${lim < 3 ? `<b class="lim l${lim}">${lim === 0 ? "⊘" : lim}</b>` : ""}
    ${o.badge !== undefined ? `<span class="badge ${o.badgeCls || ""}">${o.badge}${o.sub ? `<small>${o.sub}</small>` : ""}</span>` : ""}
    ${o.removable ? `<button class="rm" data-rm="${c.id}" data-z="${o.zone}" title="Remove one">×</button>` : ""}${o.extra || ""}</div>`;
}
// Deck laid out like a deck builder: counts on the left, main / side / extra zones of card images.
function deckGrid(d, o = {}) {
  const fm = formatOf(d), main = sortCards(d.main), cards = main.map(card);
  const n = f => cards.filter(f).length;
  const zone = (cls, title, ids, cols, zname) => `<div class="zone ${cls}">${title ? `<h4>${title} (${ids.length})</h4>` : ""}
    ${ids.length ? `<div class="dgrid ${cols}">${ids.map(id => tile(id, { limit: limitIn(fm, id), removable: o.editable, zone: zname })).join("")}</div>` : `<div class="empty">${o.editable ? "Empty: add cards from the search" : "Empty"}</div>`}</div>`;
  return `<div class="deckview"><div class="counts">
      <span title="Main deck">${d.main.length}<small>main</small></span>
      <span class="c-mon" title="Monsters">${n(c => c.type & T.MONSTER)}<small>mon</small></span>
      <span class="c-spell" title="Spells">${n(c => c.type & T.SPELL)}<small>spell</small></span>
      <span class="c-trap" title="Traps">${n(c => c.type & T.TRAP)}<small>trap</small></span>
      <span class="c-extra" title="Extra deck">${d.extra.length}<small>extra</small></span>
      <span class="c-side" title="Side deck">${d.side.length}<small>side</small></span></div>
    <div>${zone("main", "", main, "", "main")}${zone("extra", "Extra", sortCards(d.extra), "x15", "extra")}${d.side.length || o.editable ? zone("side", "Side", sortCards(d.side), "x15", "side") : ""}</div></div>`;
}
// Card details in a popup; `actions` adds buttons, `stats` adds numbers below the text.
function showCard(id, o = {}) {
  const c = card(id);
  const m = document.createElement("div");
  m.className = "modal";
  m.innerHTML = `<div class="box"><div>${tile(id, { limit: o.limit })}</div><div>
    <h2 style="margin:0 0 4px">${esc(c.name)}</h2><div class="muted small" style="margin-bottom:8px">${esc(cardLine(c))}</div>
    <div class="txt">${DB.textsLoaded ? esc(c.text) : '<span class="muted">Loading card text…</span>'}</div>${o.stats || ""}
    <div class="row" style="margin-top:12px">${o.actions || ""}<button class="btn" data-close>Close</button></div></div></div>`;
  m.onclick = e => { if (e.target === m || e.target.closest("[data-close]")) m.remove(); else if (o.onAction) { const b = e.target.closest("[data-act]"); if (b) { o.onAction(b.dataset.act); if (!b.dataset.keep) m.remove(); } } };
  document.addEventListener("keydown", function k(e) { if (e.key === "Escape") { m.remove(); document.removeEventListener("keydown", k); } });
  document.body.appendChild(m);
  if (!DB.textsLoaded) loadTexts().then(() => { const t = $(".txt", m); if (t) t.textContent = card(id).text; });
  return m;
}
function cardStatsHtml(c) {
  const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  return `<dl class="kv" style="margin-top:12px">${row("Copies", c.copies)}${row("Drawn in", pct(c.drawn_pct, 0) + " of games")}
    ${row("Win% drawn / not drawn", pct(c.win_rate_drawn) + " / " + pct(c.win_rate_not_drawn))}
    ${row("Played in", pct(c.used_pct, 0) + " of games, " + c.times_used + " times")}${row("First played", c.avg_first_use_turn ? "turn " + c.avg_first_use_turn : "–")}
    ${row("Win% played / not played", pct(c.win_rate_used) + " / " + pct(c.win_rate_not_used))}
    ${row("Impact", c.impact === null || c.impact === undefined ? "–" : `<b class="${c.impact > 0.02 ? "pos" : c.impact < -0.02 ? "neg" : ""}">${sign(c.impact)} points</b>`)}${row("Final blows", c.final_blows)}</dl>
    <p class="small muted">Impact = win rate when played minus when not played. It shows association, not proof.${c.games_used < MIN_GAMES ? " Played in too few games to judge." : ""}</p>`;
}
// Card statistics: image grid sorted by impact (default) or a compact table.
function cardStatsView(cards, el, fm) {
  let mode = LS.get("cardview", "images"), key = "impact", dir = -1;
  const sorted = () => [...cards].sort((a, b) => {
    const lowA = a.games_used < MIN_GAMES, lowB = b.games_used < MIN_GAMES;
    if (key === "impact" && lowA !== lowB) return lowA - lowB;
    const x = a[key] ?? -1e9, y = b[key] ?? -1e9;
    return typeof x === "string" ? dir * x.localeCompare(y) : dir * (x - y);
  });
  const draw = () => {
    const rows = sorted();
    const head = `<div class="toolbar"><span class="seg"><button data-m="images" class="${mode === "images" ? "on" : ""}">Images</button><button data-m="table" class="${mode === "table" ? "on" : ""}">Table</button></span>
      <span class="small muted">Sorted by impact: how much more often the deck wins when the card is played. Click a card for all its numbers.</span></div>`;
    if (mode === "images") {
      el.innerHTML = head + `<div class="dgrid x12">${rows.map(c => {
        const low = c.games_used < MIN_GAMES, imp = c.impact;
        return tile(c.code, { dim: low, limit: limitIn(fm, c.code), badge: imp === null || imp === undefined || low ? "–" : sign(imp), badgeCls: low ? "" : imp > 0.02 ? "pos" : imp < -0.02 ? "neg" : "", sub: "played " + pct(c.used_pct, 0) });
      }).join("")}</div>`;
    } else {
      const cols = [["copies", "#"], ["drawn_pct", "Drawn"], ["win_rate_drawn", "W% drawn"], ["win_rate_not_drawn", "W% not"], ["used_pct", "Played"], ["times_used", "Times"],
        ["avg_first_use_turn", "1st turn"], ["win_rate_used", "W% played"], ["win_rate_not_used", "W% not"], ["impact", "Impact"], ["final_blows", "Blows"]];
      const f = { drawn_pct: x => pct(x, 0), used_pct: x => pct(x, 0), win_rate_drawn: pct, win_rate_not_drawn: pct, win_rate_used: pct, win_rate_not_used: pct, impact: x => x === null || x === undefined ? "–" : sign(x) };
      el.innerHTML = head + `<div style="overflow-x:auto"><table class="compact"><thead><tr><th></th>${cols.map(([k, n]) => `<th class="sort num" data-k="${k}">${n}${k === key ? (dir < 0 ? " ▾" : " ▴") : ""}</th>`).join("")}</tr></thead><tbody>
        ${rows.map(c => `<tr class="${c.games_used < MIN_GAMES ? "dim" : ""}"><td class="thumb">${tile(c.code, { limit: limitIn(fm, c.code) })}</td>${cols.map(([k]) => `<td class="num ${k === "impact" ? (c.impact > 0.02 ? "pos" : c.impact < -0.02 ? "neg" : "") : ""}">${f[k] ? f[k](c[k]) : c[k] ?? "–"}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
      $$("th.sort", el).forEach(th => th.onclick = () => { const k = th.dataset.k; dir = k === key ? -dir : -1; key = k; draw(); });
    }
    $$("[data-m]", el).forEach(b => b.onclick = () => { mode = b.dataset.m; LS.set("cardview", mode); draw(); });
    $$(".tile", el).forEach(t => t.onclick = () => { const c = cards.find(x => x.code === +t.dataset.id); showCard(+t.dataset.id, { limit: limitIn(fm, t.dataset.id), stats: c ? cardStatsHtml(c) : "" }); });
  };
  draw();
}

// ------------------------------------------------------------------ your duels
// Every duel you finish on the Play page is kept in results/duels.json, so all your devices share it. A duel is
// first noted in this browser and then saved to GitHub; without a token (or offline) it waits here until it can.
const DUELS = "results/duels.json";
const lsJSON = (k, d) => { try { return JSON.parse(LS.get(k, "")) || d; } catch { return d; } };
const mergeDuels = (list, ops) => {
  const m = new Map(list.map(x => [x.id, x]));
  for (const o of ops) if (o.del) m.delete(o.del); else m.set(o.id, o);
  return [...m.values()].sort((a, b) => b.at.localeCompare(a.at));
};
async function loadAllDuels(force = false) {
  if (!Store.duels || force) Store.duels = (await getJSON(DUELS).catch(() => null)) || [];
  if (!cfg.token) { // a device that can't save: a duel that reached GitHub (sent to the owner by link) no longer waits here
    const have = new Set(Store.duels.map(x => x.id)), wait = lsJSON("duelsPending", []), left = wait.filter(x => !have.has(x.id));
    if (left.length < wait.length) LS.set("duelsPending", JSON.stringify(left));
  }
  const shared = (await relayData()).duels || [], have = new Set(Store.duels.map(x => x.id));
  return mergeDuels([...Store.duels, ...shared.filter(x => !have.has(x.id))], lsJSON("duelsPending", []));
}
// the duels of one player, by default whoever is playing on this device
async function loadDuels(who = player()) { return (await loadAllDuels()).filter(x => playerOf(x) === who); }

// ------------------------------------------------------------------ players
// A duel belongs to a player: x.p, or the owner when there is none. Any player, the
// owner too, can play on any device. Duels are saved by a device with the GitHub token; from other devices they are sent as a link.
const OWNER = "Paul", PLAYERS = "results/players.json";
const playerOf = x => x.p || OWNER;
const player = () => LS.get("player", "") || (cfg.token ? OWNER : "");
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const cleanName = s => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim();
const validName = s => /^[\p{L}\p{N}][\p{L}\p{N} .'_-]{1,19}$/u.test(s);
function setPlayer(name) { LS.set("player", name); updateConn(); }
async function loadPlayers() {
  const saved = ((await getJSON(PLAYERS).catch(() => null)) || {}).players || [], out = [OWNER];
  for (const n of [...saved, ...((await relayData()).players || []), ...(await loadAllDuels()).map(playerOf), ...lsJSON("playersHere", [])]) if (validName(n) && !out.some(x => sameName(x, n))) out.push(n);
  return out;
}
async function savePlayer(name) { // so every device knows the name, before the first duel
  if (!cfg.token || sameName(name, OWNER)) return;
  await repoTree(true);
  const f = await getFile(PLAYERS), list = f ? JSON.parse(f.text).players : [OWNER];
  if (!list.some(x => sameName(x, name))) await putFile(PLAYERS, JSON.stringify({ players: [...list, name] }, null, 1) + "\n", `New player: ${name}`);
}
// Saves the waiting changes. Reads the newest file first, so duels saved by another device are kept.
let duelSync = null;
function syncDuels() {
  if (duelSync) return duelSync.then(() => syncDuels());
  if (isMember() && lsJSON("duelsPending", []).length) { // players with an account: each duel goes to the relay
    duelSync = (async () => {
      for (const o of lsJSON("duelsPending", [])) {
        if (o.del) { LS.set("duelsPending", JSON.stringify(lsJSON("duelsPending", []).filter(x => x !== o && JSON.stringify(x) !== JSON.stringify(o)))); continue; }
        try { await relay("/duel", { method: "POST", body: o }); } catch { return false; }
        if (RELAY.data) RELAY.data.duels.push(Object.assign({}, o, { p: player() }));
        LS.set("duelsPending", JSON.stringify(lsJSON("duelsPending", []).filter(x => x.id !== o.id)));
      }
      return true;
    })().finally(() => { duelSync = null; });
    return duelSync;
  }
  if (!cfg.token || !lsJSON("duelsPending", []).length) return Promise.resolve(!lsJSON("duelsPending", []).length);
  duelSync = (async () => {
    for (let i = 0; i < 4; i++) {
      const ops = lsJSON("duelsPending", []);
      try {
        const branch = await getBranch(), f = await gh(repoPath(`/contents/${DUELS}?ref=${encodeURIComponent(branch)}`));
        const old = f ? JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(f.content.replace(/\s/g, "")), c => c.charCodeAt(0)))) : [];
        const list = mergeDuels(old, ops), last = ops[ops.length - 1];
        await gh(repoPath(`/contents/${DUELS}`), { method: "PUT", body: JSON.stringify({ branch, ...(f ? { sha: f.sha } : {}),
          message: last.del ? "Remove a duel" : `Duel: ${last.me} vs ${last.ai}${last.p ? ` (${last.p})` : ""}`, content: b64encode("[\n" + list.map(x => JSON.stringify(x)).join(",\n") + "\n]\n") }) });
        const done = new Set(ops.map(o => JSON.stringify(o)));
        LS.set("duelsPending", JSON.stringify(lsJSON("duelsPending", []).filter(o => !done.has(JSON.stringify(o)))));
        Store.duels = list; Store.tree = null;
        return true;
      } catch (e) { if (e.status !== 409 && e.status !== 422) return false; await new Promise(r => setTimeout(r, 700 * (i + 1))); }
    }
    return false;
  })().finally(() => { duelSync = null; });
  return duelSync;
}
function changeDuels(op) { LS.set("duelsPending", JSON.stringify([...lsJSON("duelsPending", []), op])); return syncDuels(); }
function tally(duels) {
  const w = duels.filter(x => x.r === "w").length, l = duels.filter(x => x.r === "l").length, d = duels.length - w - l;
  return { n: duels.length, w, l, d, rate: duels.length ? (w + d / 2) / duels.length : null };
}
const score = t => `${t.w}–${t.l}${t.d ? "–" + t.d : ""}`;
const groupBy = (list, f) => { const m = new Map(); for (const x of list) { const k = f(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
const RES = { w: ["W", "Win", "good", "1–0 win"], l: ["L", "Loss", "bad", "0–1 loss"], d: ["D", "Draw", "grey", "½–½ draw"] };
const dots = duels => `<span class="dots">${duels.map(x => `<i class="${x.r}" title="${esc(`${RES[x.r][1]}: ${deckFull(x.me)} vs ${deckFull(x.ai)}`)}">${RES[x.r][0]}</i>`).join("")}</span>`;
const deckName = n => { const d = deckByName(n); return d ? `<a class="dname" href="#/deck/${encodeURIComponent(n)}">${deckThumb(n)}<span class="dn"><b>${esc(deckTitle(d))}</b>${verBadge(d)}</span></a>` : `<span class="dname muted">${esc(n)} (deleted)</span>`; };
// a win rate as a coloured pill
const ratePill = r => `<span class="rpill" style="${heat(r)}">${pct(r, 0)}</span>`;
const ago = t => { const m = Math.max(0, Math.round((Date.now() - new Date(t)) / 60000)); return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} day${Math.round(m / 1440) === 1 ? "" : "s"} ago`; };
const dur = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
// Overview of a set of duels: totals, then a table per opponent (or per own deck), then every duel.
const duelSide = n => { const d = deckByName(n); return `<span class="dside">${deckThumb(n)}<span>${esc(d ? deckTitle(d) : n)}</span>${d ? verBadge(d).replace(/<span class="vlab">.*?<\/span>/, "") : ""}</span>`; };
function duelsView(el, duels, by, redraw) {
  const t = tally(duels), first = tally(duels.filter(x => x.first)), second = tally(duels.filter(x => !x.first));
  const table = (title, key) => { const rows = [...groupBy(duels, x => x[key])].map(([k, v]) => [k, tally(v), v]).sort((a, b) => b[1].n - a[1].n || b[1].rate - a[1].rate);
    return `<div class="panel"><h2>${title}</h2><table class="compact"><thead><tr><th>Deck</th><th class="num" title="Your wins – the computer's wins">You–CPU</th><th class="num">Win rate</th><th class="hidem">Last duels</th></tr></thead><tbody>${rows.map(([k, r, v]) =>
      `<tr><td>${deckName(k)}</td><td class="num">${score(r)}</td><td class="num">${ratePill(r.rate)}</td><td class="hidem">${dots(v.slice(0, 5))}</td></tr>`).join("")}</tbody></table></div>`; };
  const meter = (label, r) => `<div class="rmeter"><div class="row spread"><span>${label}</span><b>${r.n ? pct(r.rate, 0) : "–"}</b></div><div class="rbar"><i style="width:${r.n ? Math.round(100 * r.rate) : 0}%"></i></div><small class="muted">${r.n ? `${score(r)} in ${r.n} duel${r.n === 1 ? "" : "s"}` : "no duels yet"}</small></div>`;
  const last = duels.slice(0, 10), form = [...last.map(x => `<i class="${x.r}" title="${esc(`${RES[x.r][1]}: ${deckFull(x.me)} vs ${deckFull(x.ai)}, ${fmtDate(x.at)}`)}">${RES[x.r][0]}</i>`), ...Array(10 - last.length).fill("<i></i>")].join("");
  el.innerHTML = `<div class="panel rsum">
      <div class="rhead"><div class="rbig" style="--c:${t.rate >= .5 ? "var(--good)" : "var(--bad)"}"><b>${pct(t.rate, 0)}</b><span>your win rate</span></div>
        <div class="rrec"><b>${score(t)}</b><span>you–computer in ${t.n} duel${t.n === 1 ? "" : "s"}</span><span>${(duels.reduce((a, x) => a + x.turns, 0) / t.n).toFixed(1)} turns per duel on average</span></div></div>
      <div class="rmeters">${meter("Going first", first)}${meter("Going second", second)}</div>
      <div class="rform"><div class="row spread small muted"><span>Last ${last.length} duel${last.length === 1 ? "" : "s"}</span><span>newest on the left</span></div><div class="rstrip">${form}</div></div></div>
    <div class="${by.length > 1 ? "grid2 " : ""}section">${by.map(([k, title]) => table(title, k)).join("")}</div>
    <div class="panel section"><h2>All duels</h2><div class="duels">${duels.map(x => `<div class="duelrow"><span class="tag ${RES[x.r][2]}" title="${RES[x.r][1]} · you–computer">${RES[x.r][3]}</span><span class="who">${duelSide(x.me)}<span class="muted">vs</span>${duelSide(x.ai)}</span>
      <span class="muted small what">${x.vs ? `against ${esc(x.vs)} · ` : x.agent === "claude" ? "against Claude · " : ""}${x.game ? `match, game ${x.game} · ` : ""}turn ${x.turns} · went ${x.first ? "first" : "second"}${x.why ? " · " + esc(x.why) : ""}${x.helped ? ` · ${ico("bot")} helped ${x.helped}×` : ""} · ${fmtDate(x.at)}</span><button type="button" class="btn sm" data-del="${esc(x.id)}" title="Remove this duel from your results" aria-label="Remove this duel">×</button></div>`).join("")}</div></div>`;
  $$("[data-del]", el).forEach(b => b.onclick = async () => { if (!confirm("Remove this duel from your results?")) return; b.disabled = true; await changeDuels({ del: b.dataset.del }); redraw(); });
}

// ------------------------------------------------------------------ jobs on GitHub (trainings and tests)
async function loadJobs() {
  const r = await gh(repoPath("/actions/runs?per_page=60"));
  const out = [];
  for (const x of (r && r.workflow_runs) || []) {
    const m = (x.display_title || "").match(/^(Train|Test|Fight): (.*?)(?: · (\d+) min)?$/);
    if (m) out.push({ id: x.id, train: m[1] === "Train", name: m[2], minutes: +m[3] || 165, busy: x.status !== "completed", waiting: x.status !== "completed" && x.status !== "in_progress",
      ok: x.conclusion === "success", result: x.conclusion, started: x.run_started_at || x.created_at, url: x.html_url });
  }
  return out;
}
const bar = (x, text) => `<div class="prog"><div class="bar"><i style="width:${Math.round(100 * Math.min(1, x))}%"></i></div><span class="small muted">${text}</span></div>`;
// Calls draw() now and again every 30 s while it returns true and the page is still open.
function poll(draw) { const at = location.hash; const run = async () => { if (location.hash !== at) return; const again = await draw(); clearTimeout(poll.t); if (again && location.hash === at) poll.t = setTimeout(run, 30000); }; return run(); }

// ------------------------------------------------------------------ deck fingerprint and rules
// Fingerprint of main + extra deck; the same as scripts/decksig.py (FNV-1a, 32 bits).
function deckSig(d) {
  const z = a => [...a].sort((x, y) => x - y).join(","), text = z(d.main) + "|" + z(d.extra);
  let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}
const rulesOf = d => ((d && formatOf(d)) || (Store.formats || [])[0] || {}).rules || "mr3";

// ------------------------------------------------------------------ the meta: newest result of every matchup, over all tests
async function loadMeta() {
  const ids = await loadRunList(), decks = Store.decks.filter(d => !d.kept && !d.archived);
  const tests = (await Promise.all(ids.slice(0, 40).map(id => loadSummary(id).catch(() => null)))).filter(r => r && r.brains);
  // Only games of the strongest player count, as soon as they cover most decks well enough to rank them; until then the older tests.
  // "search": the learned computer, thinking ahead or not (about equally strong, docs/agents.md 30 Dec 2026); the nightly tier list is without thinking
  const by = k => tests.filter(r => (r.agent === "search" || r.agent === "net") === (k === "search"));
  const covers = rs => { const o = new Map(decks.map(d => [d.name, new Set()]));
    for (const r of rs) for (const m of r.matchups) if (m.games && o.has(m.a) && o.has(m.b)) { o.get(m.a).add(m.b); o.get(m.b).add(m.a); }
    return [...o.values()].filter(x => x.size >= (decks.length - 1) / 2).length > decks.length / 2; };
  const player = covers(by("search")) ? "search" : "heuristic", runs = by(player);
  const pairs = new Map(), exists = new Set(decks.map(d => d.name)), seen = new Map(), listed = new Map();
  for (const r of runs) {
    for (const m of r.matchups) {
      if (!m.games || !exists.has(m.a) || !exists.has(m.b)) continue;
      const k = [m.a, m.b].sort().join("|"), rate = (m.wins_a + m.draws / 2) / m.games;
      if (!pairs.has(k)) pairs.set(k, { a: m.a, b: m.b, rate, games: m.games, run: r });
      for (const n of [m.a, m.b]) if (!seen.has(n)) seen.set(n, r);
    }
    for (const [n, s] of Object.entries(r.lists || {})) if (!listed.has(n)) listed.set(n, s);
  }
  const rows = decks.map(d => {
    const opp = [...pairs.values()].filter(p => p.a === d.name || p.b === d.name).map(p => p.a === d.name ? { name: p.b, rate: p.rate, games: p.games, run: p.run } : { name: p.a, rate: 1 - p.rate, games: p.games, run: p.run }).sort((a, b) => b.rate - a.rate);
    const enough = opp.length >= Math.max(1, (decks.length - 1) / 2);
    return { deck: d.name, opp, rate: opp.length ? opp.reduce((a, o) => a + o.rate, 0) / opp.length : null, ranked: enough, last: seen.get(d.name) || null, changed: listed.has(d.name) && listed.get(d.name) !== deckSig(d), rank: 0 };
  });
  rows.sort((a, b) => b.ranked - a.ranked || (b.rate ?? -1) - (a.rate ?? -1));
  rows.filter(r => r.ranked).forEach((r, i) => { r.rank = i + 1; });
  return { rows, runs, player, byDeck: new Map(rows.map(r => [r.deck, r])), ranked: rows.filter(r => r.ranked).length };
}
// The meta, loaded once per visit (pickers and the Play page read it)
const getMeta = () => Store.metaP || (Store.metaP = loadMeta().then(m => (Store.meta = m)).catch(() => { Store.metaP = null; return null; }));
// Win rate of deck a against deck b in the meta tests: { rate, games } or null
function matchupOf(meta, a, b) {
  const r = meta && meta.byDeck.get(a), o = r && r.opp.find(x => x.name === b);
  return o ? { rate: o.rate, games: o.games } : null;
}
// Tier, meta win rate and rank of a deck, as on the Decks page ("" while unknown)
function metaLine(meta, name) {
  const m = meta && meta.byDeck.get(name);
  return m && m.ranked ? `${tierBadge(m)} <b>${pct(m.rate, 0)}</b> <span class="muted">#${m.rank}</span>` : meta ? '<span class="muted">meta –</span>' : "";
}
const TIERS = [["S", 0.65, "65% or more"], ["A", 0.58, "58–65%"], ["B", 0.5, "50–58%"], ["C", 0.4, "40–50%"], ["D", 0, "under 40%"]];
const tierOf = rate => TIERS.findIndex(t => rate >= t[1]);
const tierBadge = m => { const t = tierOf(m.rate); return `<span class="tbadge t${t}" title="Tier: ${TIERS[t][0]}, ${TIERS[t][2]}">${TIERS[t][0]}</span>`; };
const NO_TIER = '<span class="tbadge none" title="No tier yet: not tested in the meta">–</span>';
const timeText = m => m < 100 ? `${m} min` : `${Math.round(m / 60)} h`;
// thinking players: 13.7 s per game and machine, measured on the test of 25 Dec 2026 (55,000 games, 209 machine hours), on at most 15 machines
const testMinutes = (pairs, games, slow) => slow ? Math.round(4 + pairs * games * 13.7 / 60 / Math.min(15, Math.max(1, Math.ceil(pairs / 4)))) : Math.max(4, Math.round(4 + pairs * games / 5000));

// ------------------------------------------------------------------ choosing decks
// One picker for every place that asks for a deck: pictures, search (deck, version or card name) and filters.
const deckByName = n => allDecks().find(d => d.name === n);
// Where to look for a deck and how to narrow it down, the same everywhere (Decks page, pickers): my crate, the decks I made, everybody
// else's, or all; filters on the maker, tier, format and legal. Searching looks in every deck.
function deckSieve(decks, all = "") {   // all: "first" / "last" adds the tab with every deck
  const me = player() || OWNER, made = d => sameName(d.creator || OWNER, me), kept = lsJSON("metaRates", {});   // kept: the tiers of the last visit, until the tests have loaded
  const own = [["crate", "My crate", d => d.mine], ["mine", "My decks", made], ["other", "Other", d => !made(d)]], every = [["all", "All", () => true]];
  const tabs = (all === "first" ? [...every, ...own] : all ? [...own, ...every] : own).map(t => ({ k: t[0], t: t[1], f: t[2], n: decks.filter(t[2]).length }));
  const makers = [...new Set(decks.filter(d => !made(d)).map(d => d.creator || OWNER))].filter(c => !sameName(c, "Claude")).sort((a, b) => a.localeCompare(b)), formats = [...new Set(decks.map(d => d.format).filter(Boolean))];
  const rate = d => { const x = Store.meta && Store.meta.byDeck.get(d.name); return Store.meta ? x && x.ranked ? x.rate : -1 : kept[d.name] ?? -1; }, tier = d => rate(d) < 0 ? -1 : tierOf(rate(d));
  const F = { by: "", tier: null, format: "", legal: false }, byMaker = t => t === "other" || t === "all";
  const chips = (k, list) => `<div class="fchips">${list.map(([v, t]) => `<button type="button" data-f="${k}" data-v="${esc(v)}" aria-pressed="${String(F[k] ?? "") === v}">${t}</button>`).join("")}</div>`;
  const S = { tabs, made, rate, tier, F, tab: all === "first" ? "all" : (tabs.find(t => t.n) || tabs[0]).k,
    pick: q => decks.filter(d => (q || tabs.find(t => t.k === S.tab).f(d)) && (!F.by || !byMaker(S.tab) || sameName(d.creator || OWNER, F.by)) && (F.tier === null || tier(d) === F.tier) && (!F.format || d.format === F.format) && (!F.legal || !validate(d).length) && deckMatch(d, q) !== null),
    go: t => { S.tab = t; if (!byMaker(t)) F.by = ""; },
    set: b => { const k = b.dataset.f, v = b.dataset.v; F[k] = k === "tier" ? v === "" ? null : +v : k === "legal" ? v === "true" : v; },
    count: () => (F.by && S.tab !== "other" ? 1 : 0) + (F.tier !== null) + !!F.format + F.legal,
    tabsHtml: q => `<div class="ptabs" role="tablist">${tabs.map(x => `<button type="button" role="tab" data-tab="${x.k}" aria-selected="${!q && x.k === S.tab}">${x.t}<small>${x.n}</small></button>`).join("")}</div>`,
    // in Other the maker is always there; the rest behind the button "Filter"
    filtersHtml: open => { const by = makers.length && byMaker(S.tab) ? `<div class="pfr"><span>Made by</span>${chips("by", [["", "Everyone"], ...makers.map(c => [c, esc(c)])])}</div>` : "";
      return (S.tab === "other" || open ? by : "") + (open ? `<div class="pfr"><span>Tier</span>${chips("tier", [["", "Any"], ...TIERS.map((t, k) => [String(k), t[0]]).filter(t => decks.some(d => tier(d) === +t[0])), ["-1", "Not tested"]])}</div>
        ${formats.length > 1 ? `<div class="pfr"><span>Format</span>${chips("format", [["", "Any"], ...formats.map(f => [f, esc((Store.formats.find(x => x.id === f) || {}).name || f)])])}</div>` : ""}
        <div class="pfr"><span>Legal</span>${chips("legal", [["false", "Any"], ["true", "Only legal decks"]])}</div>` : ""); } };
  return S;
}
const plain = s => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
// null: no match; "": the deck itself matches; else the name of a card in the deck that matches
function deckMatch(d, query) {
  const words = plain(query).split(" ").filter(Boolean);
  if (!words.length) return "";
  const own = plain([d.name, d.family, d.variant, d.creator, formatOf(d)?.name || d.format].join(" "));
  if (words.every(w => own.includes(w))) return "";
  for (const id of new Set([...d.main, ...d.extra])) { const nm = plain(card(id).name); if (words.every(w => nm.includes(w))) return card(id).name; }
  return null;
}
// A deck's picture is its family's (the first version's); a version shows its own picture small, in front of its name (verBadge)
// The deck's picture: the pure version's (no variant) when there is one; else a card every version plays, picked like an automatic picture
const famCovers = new Map();
const famCover = d => {
  const vs = versionsOf(d); if (vs.length < 2) return coverOf(d);
  const key = vs.map(x => x.name + ":" + (x.cover || 0)).join("|"); if (famCovers.has(key)) return famCovers.get(key);
  const pure = vs.find(x => !x.variant);
  let id = pure && coverOf(pure);
  if (!id) { const ids = x => new Set([...x.main, ...x.extra]), shared = vs.slice(1).reduce((s, x) => { const h = ids(x); return new Set([...s].filter(i => h.has(i))); }, ids(vs[0]));
    const all = [...vs[0].main, ...vs[0].extra].filter(i => shared.has(i)); id = all.length ? autoCover({ name: famOf(d), main: all, extra: [] }) : coverOf(vs[0]); }
  famCovers.set(key, id); return id;
};
const deckArt = d => { const id = d && famCover(d); return id ? artTag(id) : '<span class="art"></span>'; };
// The version's own picture only when it differs from the deck's: the pure version shows its name alone
const verBadge = d => { if (!d || versionsOf(d).length < 2) return ""; const id = coverOf(d) === famCover(d) ? 0 : coverOf(d);
  return `<span class="vbadge">${id ? `<span class="vpic">${artTag(id)}</span>` : ""}<span class="vlab">${esc(shortLabel(d))}</span></span>`; };
const deckThumb = name => { const d = deckByName(name); return d ? `<span class="dthumb">${deckArt(d)}</span>` : ""; };
const diffCount = (a, b) => { const x = deckDiff(a, b), n = f => x.filter(f).reduce((t, y) => t + Math.abs(y.n), 0); return Math.max(n(y => y.n > 0), n(y => y.n < 0)); };
const deckThumbOwn = d => { const id = coverOf(d); return `<span class="dthumb">${id ? artTag(id) : '<span class="art"></span>'}</span>`; };   // a version's own picture
const deckSub = d => (versionsOf(d).length > 1 ? versionLabel(d) : "") || formatOf(d)?.name || d.format || `${d.main.length} cards`;
// The format most decks use: the deck list only names a deck's format when it is a different one.
const usualFormat = () => { const n = {}; for (const d of Store.decks || []) n[d.format] = (n[d.format] || 0) + 1; return Object.keys(n).sort((a, b) => n[b] - n[a])[0]; };
const deckFlags = d => `${d.mine ? `<span title="In my crate">${ico("crate")}</span>` : ""}${validate(d).length ? `<span class="neg" title="Not legal in its format">${ico("alert")}</span>` : ""}`;
// Button showing the chosen deck; tapping it should open pickDecks
// sub: what to show under the name instead of the format and marks (the Play page shows the deck's tier there)
const deckButton = (id, d, label, sub) => `<button type="button" class="deckbtn" id="${id}">${deckArt(d)}<span class="info"><small>${esc(label)}</small><b>${esc(d ? deckTitle(d) : "Choose a deck")}</b>${verBadge(d)}<small>${sub !== undefined ? sub : d ? `${esc(deckSub(d))} ${deckFlags(d)}` : ""}</small></span><span class="chg">Change</span></button>`;
// Row of chosen decks (pictures, × removes one) ending with a button that opens the picker
function deckTiles(names, { max = 12, add = "Choose" } = {}) {
  const shown = names.length > max ? names.slice(0, max - 1) : names;
  return `<div class="decktiles">${shown.map(n => `<span class="dtile" title="${esc(deckFull(n))}">${deckArt(deckByName(n))}<span class="cap">${esc(deckFull(n))}</span><button type="button" class="x" data-rm="${esc(n)}" aria-label="Remove ${esc(deckFull(n))}">×</button></span>`).join("")}
    ${shown.length < names.length ? `<button type="button" class="dtile more" data-open>+${names.length - shown.length}<span class="cap">more</span></button>` : ""}
    <button type="button" class="dtile addt" data-open>＋<span class="cap">${esc(add)}</span></button></div>`;
}
function rememberDeck(name) { LS.set("recentDecks", [name, ...LS.get("recentDecks", "").split(",").filter(n => n && n !== name)].slice(0, 6).join(",")); }
// Opens the picker. Single: onPick(name) at the first tap. Multi: tap to switch decks on and off, onPick(names) with Done.
// Three places to look: my crate (where choosing your deck starts), the decks I made, and everybody else's, there with a filter on who made
// them. against: the deck to play against (also when choosing several): starts with every deck, by tier. Filters: maker, tier, format, legal.
// Decks you can play WITH: the app's decks (yours, Claude's and the others in the repository), plus your own decks and your crate.
// Another player's personal decks are not yours to play, however many players there are, unless you added one to your crate;
// you can still face them (computer's deck, tournament opponents).
const playable = d => !d.shared || d.mine || sameName(d.creator || "", player());
function pickDecks({ title, selected = [], multi = false, exclude = [], random = false, against = false, vs = "", vsIsMine = false, play = false, onPick }) {
  const decks = Store.decks.filter(d => !exclude.includes(d.name) && (!play || playable(d))), chosen = new Set(selected.filter(n => decks.some(d => d.name === n)));
  const m = document.createElement("div"), opener = document.activeElement, S = deckSieve(decks, against || multi ? "first" : ""), { rate, tier } = S;
  let query = "", open = false, shown = [];
  const close = () => { m.remove(); document.removeEventListener("keydown", key); window.removeEventListener("hashchange", close); document.body.style.overflow = ""; if (opener && opener.isConnected) opener.focus(); };
  const key = e => { if (e.key === "Escape") close(); };
  m.className = "modal"; m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true"); m.setAttribute("aria-label", title);
  m.innerHTML = `<div class="box picker"><div class="phead"><div class="row spread"><h2>${esc(title)}</h2><button type="button" class="btn sm" data-close>${multi ? "Cancel" : "Close"}</button></div>
      <div class="ptabsbox"></div>
      <div class="psearch"><input type="search" id="pq" placeholder="Search a deck or card" autocomplete="off" aria-label="Search decks"><button type="button" class="btn" data-fopen aria-expanded="false"></button></div>
      <div class="pfilters"></div></div>
    <div class="pbody"></div>
    ${multi ? `<div class="pfoot"><span class="row"><button type="button" class="btn sm" data-all>Select shown</button><button type="button" class="btn sm" data-none>Clear</button></span><button type="button" class="btn primary" data-done></button></div>`
      : random ? `<div class="pfoot"><button type="button" class="btn" data-random>${ico("dice")} Surprise me</button></div>` : ""}</div>`;
  const item = d => { const on = chosen.has(d.name), why = deckMatch(d, query);
    return `<button type="button" class="pitem ${on ? "on" : ""}" data-deck="${esc(d.name)}" aria-pressed="${on}" title="${esc(d.name)}">${deckArt(d)}${on ? '<span class="tick">✓</span>' : ""}<b>${esc(deckTitle(d))}</b>${verBadge(d) || '<span class="vbadge"></span>'}${why || (d.format && d.format !== usualFormat()) ? `<small class="pwhy">${esc(why ? "has " + why : formatOf(d)?.name || d.format)}</small>` : ""}${pstat(d)}</button>`; };
  // the deck's tier and meta win rate and, when choosing against a deck, the matchup: short enough for four in a row on a phone
  const pstat = d => { const meta = Store.meta, mu = vs && vs !== d.name && (vsIsMine ? matchupOf(meta, vs, d.name) : matchupOf(meta, d.name, vs)), x = rate(d);
    return `<small class="pstat">${x < 0 ? "" : `${tierBadge({ rate: x })} <b>${pct(x, 0)}</b>`}</small><small class="pmu">${mu ? `<span title="${esc(deckFull(vsIsMine ? vs : d.name))} against ${esc(deckFull(vsIsMine ? d.name : vs))}: ${mu.games} games in the meta tests">${vsIsMine ? "you" : "wins"} <b style="${heat(mu.rate)}">${pct(mu.rate, 0)}</b></span>` : ""}</small>`; };
  const group = (name, list, fam) => list.length ? `<div class="pgroup">${name ? `<h3>${name}${fam && multi ? ` <button type="button" class="link" data-fam="${esc(fam)}">select all ${list.length}</button>` : ""}</h3>` : ""}<div class="pgrid">${list.map(item).join("")}</div></div>` : "";
  const byName = (a, b) => deckTitle(a).localeCompare(deckTitle(b)) || versionOrder(a, b), byTier = (a, b) => rate(b) - rate(a) || byName(a, b);
  const drawFilters = () => { const n = S.count(), b = $("[data-fopen]", m); b.textContent = n ? `Filter · ${n}` : "Filter"; b.setAttribute("aria-expanded", open); b.classList.toggle("on", !!n); $(".pfilters", m).innerHTML = S.filtersHtml(open); $(".ptabsbox", m).innerHTML = S.tabsHtml(query); };
  const draw = () => {
    const tab = S.tab; shown = S.pick(query); let html;
    // decks whose own name matches come before decks that only contain a matching card
    if (query) { shown.sort((a, b) => (deckMatch(a, query) ? 1 : 0) - (deckMatch(b, query) ? 1 : 0) || (b.mine ? 1 : 0) - (a.mine ? 1 : 0) || byName(a, b)); html = group("", shown); }
    else if (multi) {
      const fams = [...new Set(shown.map(famKey))].filter(x => shown.filter(d => famKey(d) === x).length > 1).sort((a, b) => a.localeCompare(b)), single = shown.filter(d => !fams.includes(famKey(d)));
      html = group(fams.length ? "Decks" : "", single) + fams.map(x => group(esc(famOf(shown.find(d => famKey(d) === x))) + " versions", shown.filter(d => famKey(d) === x).sort(versionOrder), x)).join("");
    } else if (tab === "all" || tab === "other") {   // by tier, the strongest first
      shown.sort(byTier); html = [...TIERS.map((t, k) => [k, `${tierBadge({ rate: t[1] })} <span class="muted small">${t[2]}</span>`]), [-1, `${NO_TIER} <span class="muted small">not tested yet</span>`]].map(([k, t]) => group(t, shown.filter(d => tier(d) === k))).join("");
    } else {   // my own: the ones I used last come first
      const last = LS.get("recentDecks", "").split(","), at = d => { const i = last.indexOf(d.name); return i < 0 ? 99 : i; };
      shown.sort((a, b) => at(a) - at(b) || byName(a, b)); html = group("", shown);
    }
    const none = tab === "crate" && !query && !decks.some(d => d.mine) ? "Your crate is empty. Put decks in it on the Decks page." : tab === "mine" && !query && !decks.some(S.made) ? "You haven't made a deck yet." : "No deck matches. Try another word or filter.";
    $(".pbody", m).innerHTML = html || `<div class="empty">${none}</div>`;
    drawFilters();
    if (multi) $("[data-done]", m).textContent = `Done · ${chosen.size} deck${chosen.size === 1 ? "" : "s"}`;
    const rnd = $("[data-random]", m); if (rnd) rnd.disabled = !shown.length;
  };
  const top = () => { $(".pbody", m).scrollTop = 0; };
  const choose = n => { rememberDeck(n); useVersion(deckByName(n)); close(); onPick(n); };
  m.onclick = e => {
    const b = e.target.closest("button");
    if (!b) { if (e.target === m) close(); return; }
    const s = b.dataset;
    if ("close" in s) close();
    else if (s.tab) { S.go(s.tab); query = $("#pq", m).value = ""; draw(); top(); }
    else if ("fopen" in s) { open = !open; drawFilters(); }
    else if (s.f) { S.set(b); draw(); top(); }
    else if (s.deck && !multi) choose(s.deck);
    else if (s.deck) { chosen.has(s.deck) ? chosen.delete(s.deck) : chosen.add(s.deck); draw(); }
    else if (s.fam) { shown.filter(d => famKey(d) === s.fam).forEach(d => chosen.add(d.name)); draw(); }
    else if ("all" in s) { shown.forEach(d => chosen.add(d.name)); draw(); }
    else if ("none" in s) { chosen.clear(); draw(); }
    else if ("random" in s) { if (shown.length) choose(shown[Math.floor(Math.random() * shown.length)].name); }
    else if ("done" in s) { close(); onPick(decks.filter(d => chosen.has(d.name)).map(d => d.name)); }
  };
  $("#pq", m).oninput = e => { query = e.target.value.trim(); draw(); top(); };
  document.addEventListener("keydown", key); window.addEventListener("hashchange", close);
  document.body.style.overflow = "hidden"; document.body.appendChild(m); draw();
  if (!Store.meta) getMeta().then(x => { if (x && m.isConnected) { const y = $(".pbody", m).scrollTop; draw(); $(".pbody", m).scrollTop = y; } });
  if (matchMedia("(hover: hover)").matches) $("#pq", m).focus(); // on touch screens the keyboard would hide the pictures
}

// ------------------------------------------------------------------ pages
const pages = {};

pages.decks = async (app) => {
  const duels = loadDuels().catch(() => []), [decks] = await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  let meta = null, mine = groupBy(await Promise.race([duels, new Promise(r => setTimeout(r, 120, []))]), x => x.me);   // your results may follow a moment later
  app.innerHTML = `
    <div class="deckbar"><input type="search" id="dq" placeholder="Search ${decks.length} decks…" autocomplete="off" aria-label="Search a deck, version or card">
      <button class="btn" id="dopt" aria-expanded="false" aria-controls="dopts">Filter</button><a class="btn primary" href="#/edit/">${ico("plus")} New</a></div>
    <div id="dtabs"></div><div class="pfilters" id="dfil"></div>
    <div id="dopts" class="pfr dsortr" hidden><span>Sort</span><select id="dsort" aria-label="Sort"><option value="rate">By tier</option><option value="name">By name</option><option value="mine">My best win rate</option><option value="played">My most played</option></select></div>
    ${decks.length ? `<div id="dlist"></div>`
      : '<div class="panel empty">No decks yet. Create one with “New deck”.</div>'}`;
  let query = "", sort = "rate", open = false;
  const S = deckSieve(decks, "last"), was = LS.get("decks.tab", ""); if (S.tabs.some(t => t.k === was && t.n)) S.tab = was;   // the tab of last time, at first my crate
  const drawList = () => {
    const box = $("#dlist", app); if (!box) return;
    const list = S.pick(query);
    const my = d => tally(mine.get(d.name) || []), rate = d => sort === "played" ? my(d).n : sort === "mine" ? my(d).rate ?? -1 : S.rate(d);
    const byCard = d => query && deckMatch(d, query) ? 1 : 0; // decks found by their name come before those that only have the card
    const order = (a, b) => byCard(a) - byCard(b) || (sort === "name" ? 0 : rate(b) - rate(a));
    const away = allDecks().filter(d => d.archived && !d.mine && deckMatch(d, query) !== null);
    const awayHtml = away.length && !isMember() ? `<details class="archived" ${query ? "open" : ""}><summary>${ico("files")} Archived <span class="muted small">${away.length}</span></summary>${away.map(d => `<div class="trow"><a class="dname" href="#/deck/${encodeURIComponent(d.name)}">${deckThumb(d.name)}<b>${esc(deckFull(d))}</b></a><span class="grow"></span><button class="btn sm" data-restore="${esc(d.name)}">Restore</button></div>`).join("")}</details>` : "";
    const none = !query && !S.count() && S.tab === "crate" ? 'Your crate is empty. Put the decks you want to play with in it: tap “Change my crate”, or “Add to my crate” on a deck’s page. Any deck can go in, whoever made it.'
      : !query && !S.count() && S.tab === "mine" ? 'You haven’t made a deck yet. <a href="#/edit/">Make one</a>, or open any deck and tap “Make my version”.' : "No deck matches. Try another word or filter.";
    box.innerHTML = (S.tab === "crate" && !query ? `<div class="cratebar"><button class="btn sm" id="crate">${ico("crate")} Change my crate</button></div>` : "")
      + (list.length ? decksByFamily(list, order) : `<div class="panel empty">${none}</div>`) + (query || S.tab === "all" ? awayHtml : "");
    $("#dtabs", app).innerHTML = S.tabsHtml(query); $("#dfil", app).innerHTML = S.filtersHtml(open); $("#dopts", app).hidden = !open;
    const opt = $("#dopt", app), n = S.count() + (sort !== "rate"); opt.classList.toggle("on", !!n); opt.textContent = n ? `Filter · ${n}` : "Filter";
    const pick = $("#crate", app); if (pick) pick.onclick = chooseCrate;
    $$("#dtabs [data-tab]", app).forEach(b => b.onclick = () => { S.go(b.dataset.tab); LS.set("decks.tab", S.tab); query = $("#dq").value = ""; drawList(); });
    $$("#dfil [data-f]", app).forEach(b => b.onclick = () => { S.set(b); drawList(); });
    fillLatest();
  };
  const chooseCrate = () => {
    pickDecks({ title: "Decks in my crate", multi: true, selected: decks.filter(d => d.mine).map(d => d.name), onPick: async names => {
      const btn = $("#crate"), before = new Set(decks.filter(d => d.mine).map(d => d.name)); if (btn) btn.disabled = true;
      try {
        await saveCrate(set => { before.forEach(n => set.delete(n)); names.forEach(n => set.add(n)); }, "Update my crate");
        toast(`${names.length} deck${names.length === 1 ? "" : "s"} in your crate${cfg.token || isMember() ? "" : ", on this device"}`); route(); return;
      } catch (e) { toast("Could not save your crate: " + e.message, true); }
      if (btn) btn.disabled = false;
    } });
  };
  if (decks.length) {
    $("#dlist").onclick = async e => {
      const back = e.target.closest("[data-restore]");
      if (back) {
        if (needToken()) return;
        back.disabled = true;
        try { await setArchived(deckByName(back.dataset.restore), false); toast(deckFull(back.dataset.restore) + " is back"); if (location.hash.startsWith("#/decks")) route(); }
        catch (err) { toast("Could not save: " + err.message, true); back.disabled = false; }
        return;
      }
    };
    $("#dopt").onclick = e => { open = !open; e.currentTarget.setAttribute("aria-expanded", open); drawList(); };
    $("#dq").oninput = e => { query = e.target.value.trim(); drawList(); };
    $("#dsort").onchange = e => { sort = e.target.value; drawList(); };
  }
  // One tile per version, the versions of a deck side by side; decks in order of their best version.
  function decksByFamily(list, order) {
    const fams = [...groupBy(list, famKey).values()].map(v => ({ all: [...v].sort(versionOrder), key: [...v].sort((a, b) => order(a, b))[0] }));
    fams.sort((a, b) => order(a.key, b.key) || famOf(a.key).localeCompare(famOf(b.key)));
    return `<div class="decks">${fams.flatMap(f => f.all).map(deckCardHtml).join("")}</div>`;
  }
  // Every tile has the same places, filled or not: picture, tier letter and name, version, maker
  function deckCardHtml(d) {
      const issues = validate(d), why = deckMatch(d, query), fmt = why ? "has " + why : d.format && d.format !== usualFormat() ? formatOf(d)?.name || d.format : "";
      return `<a class="deckcard" href="#/deck/${encodeURIComponent(d.name)}">
        <span class="artwrap">${deckArt(d)}</span>
        <span class="info"><span class="nrow"><span class="tier1" data-latest="${esc(d.name)}">${NO_TIER}</span><span class="name" title="${esc(d.name)}">${esc(deckTitle(d))}</span></span>${verBadge(d) || '<span class="vbadge">&nbsp;</span>'}
          <span class="meta"><span class="by">${d.creator ? playerPic(d.creator, "tiny") + esc(d.creator) : "&nbsp;"}</span>${d.newer || d.kept ? `<span title="${d.kept ? "Its maker deleted this deck; you keep your list" : "Its maker has a newer list"}">${ico("alert")}</span>` : ""}${issues.length ? `<span class="neg" title="${esc(issues.join("\n"))}">${ico("alert")} ${issues.length}</span>` : ""}${fmt ? `<span class="fmt">${esc(fmt)}</span>` : ""}${d.mine && !(!query && S.tab === "crate") ? `<span class="incrate" title="In my crate">${ico("crate")}</span>` : ""}</span></span>
      </a>`;
  }
  // tier in the meta, filled in once the tests have loaded
  function fillLatest() {
    if (!meta) return;
    $$("[data-latest]", app).forEach(el => { const m = meta.byDeck.get(el.dataset.latest); el.innerHTML = m && m.ranked ? tierBadge(m) : NO_TIER; });
  }
  drawList();
  duels.then(l => { mine = groupBy(l, x => x.me); if (l.length && $("#dlist", app)) drawList(); });
  meta = await loadMeta().catch(() => null);
  if (meta) { Store.meta = meta; Store.metaP = Promise.resolve(meta); }
  if (meta) LS.set("metaRates", JSON.stringify(Object.fromEntries(meta.rows.filter(r => r.ranked).map(r => [r.deck, +r.rate.toFixed(4)]))));
  if (sort === "rate") drawList(); else fillLatest();
};

// ---- card filters of the deck editor. Within one group any choice will do (Level 3 or 4), the groups go together (DARK and Level 4).
const FLT = {
  mtype: [["normal", "Normal", T.NORMAL], ["effect", "Effect", T.EFFECT], ["tuner", "Tuner", T.TUNER], ["flip", "Flip", T.FLIP], ["spirit", "Spirit", T.SPIRIT], ["union", "Union", 0x400], ["gemini", "Gemini", 0x800], ["toon", "Toon", 0x400000], ["ritual", "Ritual", T.RITUAL], ["pendulum", "Pendulum", T.PENDULUM]],
  xtype: [["fusion", "Fusion", T.FUSION], ["synchro", "Synchro", T.SYNCHRO], ["xyz", "Xyz", T.XYZ], ["link", "Link", T.LINK]],
  stype: [["normal", "Normal", 0], ["quick", "Quick-Play", T.QUICK], ["cont", "Continuous", T.CONT], ["equip", "Equip", T.EQUIP], ["field", "Field", T.FIELD], ["ritual", "Ritual", T.RITUAL]],
  ttype: [["normal", "Normal", 0], ["cont", "Continuous", T.CONT], ["counter", "Counter", T.COUNTER]],
};
const SUBTYPES = T.QUICK | T.CONT | T.EQUIP | T.FIELD | T.RITUAL | T.COUNTER;
const F_SETS = ["mtype", "xtype", "attr", "race", "level", "rank", "stype", "ttype", "limit"], F_MON = ["mtype", "xtype", "attr", "race", "level", "rank"], F_NUM = ["atk0", "atk1", "def0", "def1"];
const noFilters = () => ({ ...Object.fromEntries(F_SETS.map(k => [k, new Set()])), atk0: null, atk1: null, def0: null, def1: null, set: 0, setText: "", legal: true, sort: "" });
const filterCount = F => F_SETS.filter(k => F[k].size).length + (F.atk0 !== null || F.atk1 !== null) + (F.def0 !== null || F.def1 !== null) + !!F.set;
// another kind of card: choices that mean nothing for it go
function keepFor(F, kind) {
  const no = { all: [], monster: ["xtype", "rank", "stype", "ttype"], extra: ["stype", "ttype"], spell: [...F_MON, "ttype"], trap: [...F_MON, "stype"] }[kind], n = { ...F };
  for (const k of no) n[k] = new Set();
  if (kind === "spell" || kind === "trap") for (const k of F_NUM) n[k] = null;
  return n;
}
// Cards that came out after the format's time are not playable (as in deck searches): official lists up to the next list, Personal up to 2016;
// a format's "specially allowed" cards always are.
function formatCutoff(fm) {
  const m = /^(\d{4})-(\d\d)-tcg$/.exec(fm.id); if (!m) return 20160101;
  const later = (Store.formats || []).map(f => /^(\d{4})-(\d\d)-tcg$/.exec(f.id)).filter(Boolean).map(x => +(x[1] + x[2] + "01")).filter(x => x > +(m[1] + m[2] + "01")).sort((a, b) => a - b);
  return later[0] || 20160101;
}
function cardFilter(F, fm) {
  const cut = fm ? formatCutoff(fm) : 0, allow = new Set((fm && fm.allow || []).map(n => n.toLowerCase()));
  const mon = F_MON.some(k => F[k].size) || F_NUM.some(k => F[k] !== null), spell = F.stype.size > 0, trap = F.ttype.size > 0, only = mon || spell || trap;
  const one = (k, type) => FLT[k].some(([id, , bit]) => F[k].has(id) && (bit ? type & bit : !(type & SUBTYPES)));
  return c => {
    if (F.legal && fm && (limitIn(fm, c.id) === 0 || !(allow.has(c.lname) || (c.date && c.date < cut)) && DB.sets.length)) return false;
    if (F.limit.size && !F.limit.has(String(limitIn(fm, c.id)))) return false;
    if (F.set && !c.sets.some(s => (s & 0xfff) === (F.set & 0xfff) && (s & F.set & 0xf000) === (F.set & 0xf000))) return false;
    if (!only) return true;
    if (c.type & T.SPELL) return spell && one("stype", c.type);
    if (c.type & T.TRAP) return trap && one("ttype", c.type);
    if (!mon) return false;
    if ((F.mtype.size || F.xtype.size) && !one("mtype", c.type) && !one("xtype", c.type)) return false;
    if (F.attr.size && !F.attr.has(String(c.attr))) return false;
    if (F.race.size && !F.race.has(raceName(c.race))) return false;
    if ((F.level.size || F.rank.size) && !(c.type & T.LINK ? false : (c.type & T.XYZ ? F.rank : F.level).has(String(c.level)))) return false;
    if (F.atk0 !== null && c.atk < F.atk0 || F.atk1 !== null && (c.atk < 0 || c.atk > F.atk1)) return false;
    if ((F.def0 !== null || F.def1 !== null) && c.def === null) return false;
    return !(F.def0 !== null && c.def < F.def0 || F.def1 !== null && (c.def < 0 || c.def > F.def1));
  };
}
function filterPanel(F, kind, fm) {
  const chips = (k, list) => `<div class="fchips">${list.map(([v, t]) => `<button type="button" data-f="${k}" data-val="${esc(v)}" aria-pressed="${F[k].has(String(v))}">${esc(t)}</button>`).join("")}</div>`;
  const group = (t, html) => `<div class="fgroup"><h4>${t}</h4>${html}</div>`, nums = n => Array.from({ length: n }, (_, i) => [i + 1, i + 1]);
  const range = k => `<div class="frange"><input type="number" inputmode="numeric" step="100" min="0" data-n="${k}0" value="${F[k + "0"] ?? ""}" placeholder="from" aria-label="${k.toUpperCase()} from"><span>to</span><input type="number" inputmode="numeric" step="100" min="0" data-n="${k}1" value="${F[k + "1"] ?? ""}" placeholder="to" aria-label="${k.toUpperCase()} to"></div>`;
  const mon = ["all", "monster", "extra"].includes(kind), out = [];
  if (fm) out.push(`<label class="check fcheck"><input type="checkbox" data-n="legal" ${F.legal ? "checked" : ""}> <span>Only playable in ${esc(fm.name)}<small class="muted">Hides forbidden cards and cards that came out later</small></span></label>`);
  if (mon) {
    out.push(group("Monster card", chips("mtype", kind === "extra" ? FLT.mtype.filter(x => ["effect", "tuner", "pendulum"].includes(x[0])) : FLT.mtype) + (kind === "monster" ? "" : chips("xtype", FLT.xtype))));
    out.push(group("Attribute", chips("attr", Object.entries(ATTR).map(([v, t]) => [v, t]))));
    if (kind !== "extra") out.push(group("Level", chips("level", nums(12)))); else out.push(group("Level <small>Fusion, Synchro</small>", chips("level", nums(12))));
    if (kind !== "monster") out.push(group("Rank <small>Xyz</small>", chips("rank", nums(12))));
    out.push(group("Type", chips("race", RACES.filter(r => DB.list.some(c => raceName(c.race) === r)).sort().map(r => [r, r]))));
    out.push(`<div class="fpair">${group("ATK", range("atk"))}${group("DEF", range("def"))}</div>`);
  }
  if (kind === "all" || kind === "spell") out.push(group("Spell", chips("stype", FLT.stype)));
  if (kind === "all" || kind === "trap") out.push(group("Trap", chips("ttype", FLT.ttype)));
  if (fm) out.push(group(`Copies allowed <small>${esc(fm.name)}</small>`, chips("limit", [[0, "Forbidden"], [1, "Limited (1)"], [2, "Semi-limited (2)"], [3, "Unlimited (3)"]])));
  if (DB.sets.length) out.push(group("Archetype", `<input type="search" data-n="set" list="setlist" value="${esc(F.setText)}" placeholder="e.g. Blackwing" autocomplete="off"><datalist id="setlist">${DB.sets.map(x => `<option value="${esc(x[0])}">`).join("")}</datalist>`));
  return out.join("");
}

pages.edit = async (app, name) => {
  // Edit the newest version, never the saved one. (Not Store.refreshing: that waits for this page to be drawn.)
  if (name && (Store.treePromise || !Store.tree || Date.now() - Store.treeAt > 60000)) { await (Store.treePromise || repoTree(true)).catch(() => {}); Store.decks = null; }
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const existing = name ? deckByName(name) : null;
  if (existing && !canEdit(existing)) { app.innerHTML = `<div class="panel empty"><p>This deck is ${esc(existing.creator || OWNER)}'s. Make your own version and change that one.</p><button class="btn primary" id="copydeck">${ico("files")} Make my version</button></div>`; $("#copydeck").onclick = () => makeVersion(existing); return; }
  if (name && !existing) { app.innerHTML = `<div class="panel empty">Deck “${esc(name)}” not found.</div>`; return; }
  const d = existing ? JSON.parse(JSON.stringify(existing)) : { name: "", format: (Store.formats[0] || {}).id || "", main: [], extra: [], side: [] };
  let dirty = false, query = "", filter = "all", shown = 60, F = noFilters();
  window.onbeforeunload = () => dirty ? true : undefined;

  app.innerHTML = `
    <div class="head" style="margin-bottom:10px">
      <div class="row"><span id="coverbox"></span>
        <label class="field">Deck name<input id="dname" type="text" value="${esc(existing ? deckFull(d) : "")}" placeholder="e.g. Dark Magician" ${existing ? "disabled" : ""}></label>
        ${isMember() ? "" : `<label class="field" title="Who made the deck">Creator<input id="dcreator" type="text" list="creatorlist" value="${esc(d.creator || (existing ? "" : player() || ""))}" placeholder="e.g. Paul"><datalist id="creatorlist">${[...new Set(["Paul", "Claude"])].map(c => `<option value="${esc(c)}">`).join("")}</datalist></label>`}
        <label class="field">Format<select id="dformat"><option value="">(none)</option>${Store.formats.map(f => `<option value="${esc(f.id)}" ${f.id === d.format ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></label>
        <details class="vedit" ${d.variant ? "open" : ""}><summary>Version of a deck</summary><div class="vform">
          <label class="field" title="Decks with the same name here are versions of one deck">Deck<input data-v="family" list="famlist" value="${esc(d.family)}" placeholder="${esc(d.name || "e.g. volcanic")}"></label>
          <label class="field" title="What this version is called on the deck's page">Version name<input data-v="variant" maxlength="40" value="${esc(d.variant)}" placeholder="Standard"></label>
          <datalist id="famlist">${[...new Map(Store.decks.map(d => [famKey(d), famOf(d)])).values()].sort().map(f => `<option value="${esc(f)}">`).join("")}</datalist></div></details>
      </div>
      <div class="row">
        <button class="btn" id="import">Import list</button>
        ${existing ? `<a class="btn" href="#/deck/${encodeURIComponent(d.name)}">Cancel</a><button class="btn danger" id="del">Delete</button>` : ""}
        <button class="btn primary" id="save">Save deck</button>
      </div>
    </div>
    <div id="importbox" class="panel" hidden style="margin-bottom:12px">
      <p class="small muted" style="margin-top:0">Paste lines like <code>3 Scrap Golem</code> with optional <code># main</code> / <code># extra</code> / <code># side</code> headers, or a .ydk file. This replaces the current list.</p>
      <textarea id="importtext"></textarea>
      <div class="row" style="margin-top:8px"><button class="btn primary" id="doimport">Replace deck with this list</button><button class="btn" id="cancelimport">Cancel</button><span id="importmsg" class="small"></span></div>
    </div>
    <div class="builder">
      <div class="panel search">
        <input id="q" type="search" placeholder="Search card name or text…" autocomplete="off">
        <div class="seg fkind" role="group" aria-label="Kind of card">${[["all", "All"], ["monster", "Monster"], ["spell", "Spell"], ["trap", "Trap"], ["extra", "Extra"]].map(([f, t]) => `<button type="button" data-kind="${f}" aria-pressed="${f === "all"}">${t}</button>`).join("")}</div>
        <div class="fbar"><button type="button" class="btn sm" id="fopen" aria-expanded="false" aria-controls="filters">${ico("filter")} Filters<b id="fcount" hidden></b></button><button type="button" class="link" id="fclear" hidden>Clear</button><span class="grow"></span>
          <label class="small muted">Sort <select id="fsort">${[["", "Name"], ["level", "Level / Rank"], ["atk", "ATK"], ["def", "DEF"], ["new", "Newest"]].map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select></label></div>
        <div class="fbox" id="fbox" hidden><div id="filters" class="filters"></div><button type="button" class="btn primary" id="fshow">Show cards</button></div>
        <div class="fsum small muted" id="fsum" aria-live="polite"></div>
        <div class="results" id="results"></div>
      </div>
      <div><div class="issuebar" id="issues"></div><div id="decklist"></div>
        <p class="small muted">Click a card to read it or move it; × removes one copy. In the search, + adds a card.</p></div>
    </div>`;

  const fm = () => Store.formats.find(f => f.id === d.format);
  const count = id => [...d.main, ...d.extra, ...d.side].filter(x => x === id).length;
  const add = (id, zone) => {
    const c = card(id);
    if (zone !== "side") zone = isExtra(c) ? "extra" : "main";
    if (count(id) >= 3) { toast(`Already 3 copies of ${c.name}`, true); return; }
    d[zone].push(id); dirty = true; drawDeck(); drawCopies();
  };
  const remove = (id, zone) => { const i = d[zone].lastIndexOf(id); if (i >= 0) { d[zone].splice(i, 1); dirty = true; drawDeck(); drawCopies(); } };
  const open = (id, zone) => {
    const c = card(id);
    const acts = zone
      ? `<button class="btn" data-act="minus" data-keep="1">− Remove one</button><button class="btn" data-act="plus" data-keep="1">+ Add one</button>${zone === "side" ? `<button class="btn" data-act="toDeck">Move to deck</button>` : `<button class="btn" data-act="toSide">Move to side</button>`}`
      : `<button class="btn primary" data-act="add" data-keep="1">+ ${isExtra(c) ? "Extra" : "Main"}</button><button class="btn" data-act="side" data-keep="1">+ Side</button>`;
    showCard(id, { limit: limitIn(fm(), id), actions: acts, onAction: a => {
      if (a === "minus") remove(id, zone); else if (a === "plus") add(id, zone); else if (a === "add") add(id, "main"); else if (a === "side") add(id, "side");
      else if (a === "toSide") { remove(id, zone); d.side.push(id); drawDeck(); drawCopies(); } else if (a === "toDeck") { remove(id, "side"); add(id, "main"); }
    } });
  };
  // copies of each found card that are in the deck, updated in place so the list keeps its position
  const drawCopies = () => $$("#results [data-have]").forEach(b => { const n = count(+b.dataset.have); b.textContent = n ? "×" + n : ""; b.hidden = !n; });
  const drawResults = () => {
    const q = query.toLowerCase().trim(), n = filterCount(F), any = q || n || filter !== "all";
    $("#fcount").hidden = !n; $("#fcount").textContent = n; $("#fclear").hidden = !n && !q && filter === "all";
    $("#fshow").textContent = "Show cards";
    if (!any) { $("#fsum").textContent = ""; $("#results").innerHTML = '<div class="empty small">Type a card name, or use the filters.</div>'; return; }
    const fits = cardFilter(F, fm()); let list = DB.list.filter(c => (filter === "all" || kind(c) === filter) && fits(c));
    if (q) {
      const starts = [], name = [], text = [];
      for (const c of list) {
        if (c.lname.startsWith(q)) starts.push(c);
        else if (c.lname.includes(q)) name.push(c);
        else if (q.length > 3 && DB.textsLoaded && c.ltext && c.ltext.includes(q)) text.push(c);
      }
      list = [...starts, ...name, ...text];
    }
    const S = F.sort, by = { level: c => c.level, atk: c => c.atk, def: c => c.def ?? -9, new: c => c.date }[S];
    if (by) list = list.filter(c => S === "new" || c.type & T.MONSTER).concat(S === "new" ? [] : list.filter(c => !(c.type & T.MONSTER))).sort((a, b) => S !== "new" && !(a.type & b.type & T.MONSTER) ? (b.type & T.MONSTER) - (a.type & T.MONSTER) : by(b) - by(a));
    $("#fsum").textContent = `${list.length} card${list.length === 1 ? "" : "s"}${F.legal && fm() ? " playable in " + fm().name : ""}`;
    $("#fshow").textContent = list.length ? `Show ${list.length} card${list.length === 1 ? "" : "s"}` : "No cards found";
    $("#results").innerHTML = list.length ? `<div class="searchgrid">${list.slice(0, shown).map(c => `<div>${tile(c.id, { limit: limitIn(fm(), c.id), extra: `<b class="have" data-have="${c.id}" hidden></b><button class="add" data-add="${c.id}" title="Add" aria-label="Add ${esc(c.name)}">+</button>` })}<div class="cap">${esc(c.name)}</div></div>`).join("")}</div>${list.length > shown ? `<p style="text-align:center;margin:4px 0 14px"><button type="button" class="btn sm" id="fmore">Show more</button></p>` : ""}`
      : `<div class="empty small">No cards found.${F.legal && fm() ? " Cards that are forbidden or came out later are hidden: turn off “Only playable” in the filters to see them." : ""}</div>`;
    drawCopies();
    if ($("#fmore")) $("#fmore").onclick = () => { const at = $("#results").scrollTop; shown += 60; drawResults(); $("#results").scrollTop = at; };
  };
  const refind = () => { shown = 60; $("#results").scrollTop = 0; drawResults(); };
  const drawFilters = () => { $("#filters").innerHTML = filterPanel(F, filter, fm()); };
  $("#filters").onclick = e => {
    const b = e.target.closest("[data-f]"); if (!b) return;
    const k = b.dataset.f, v = b.dataset.val; F[k].has(v) ? F[k].delete(v) : F[k].add(v);
    b.setAttribute("aria-pressed", F[k].has(v));
    if (k === "limit" && v === "0" && F[k].has(v) && F.legal) { F.legal = false; $('[data-n="legal"]').checked = false; }   // asked for forbidden cards: show them
    refind();
  };
  $("#filters").oninput = e => {
    const k = e.target.dataset.n; if (!k) return;
    if (k === "legal") F.legal = e.target.checked;
    else if (k === "set") { const x = DB.sets.find(y => y[0].toLowerCase() === e.target.value.trim().toLowerCase()); F.set = x ? x[1] : 0; F.setText = e.target.value; e.target.classList.toggle("bad", !!e.target.value.trim() && !x); }
    else F[k] = e.target.value.trim() === "" ? null : +e.target.value;
    refind();
  };
  $("#fopen").onclick = () => { const box = $("#fbox"); box.hidden = !box.hidden; $("#fopen").setAttribute("aria-expanded", !box.hidden); if (!box.hidden) drawFilters(); };
  $("#fshow").onclick = () => { $("#fopen").click(); $("#q").scrollIntoView({ block: "center" }); };
  $("#fclear").onclick = () => { const sort = F.sort; F = noFilters(); F.sort = sort; query = ""; $("#q").value = ""; filter = "all"; drawKinds(); drawFilters(); refind(); };
  $("#fsort").onchange = e => { F.sort = e.target.value; refind(); };
  const drawKinds = () => $$("[data-kind]").forEach(b => b.setAttribute("aria-pressed", b.dataset.kind === filter));
  $$("[data-kind]").forEach(b => b.onclick = () => { filter = b.dataset.kind; F = keepFor(F, filter); drawKinds(); drawFilters(); refind(); });
  const drawDeck = () => {
    const issues = validate(d);
    $("#issues").innerHTML = issues.length ? issues.map(i => `<span class="tag bad">${esc(i)}</span>`).join("") : `<span class="tag good">✓ Legal${fm() ? " in " + esc(fm().name) : ""}</span>`;
    $("#decklist").innerHTML = deckGrid(d, { editable: true });
    $("#coverbox").innerHTML = coverButton(d);
    $("#cover").onclick = () => pickCover(d, id => { d.cover = id; dirty = true; drawDeck(); });
  };
  app.onclick = e => {
    const add_ = e.target.closest("[data-add]"), rm = e.target.closest("[data-rm]"), t = e.target.closest(".tile");
    if (add_) { e.stopPropagation(); add(+add_.dataset.add, "main"); }
    else if (rm) { e.stopPropagation(); remove(+rm.dataset.rm, rm.dataset.z); }
    else if (t) open(+t.dataset.id, t.dataset.z);
  };
  $("#q").oninput = e => { query = e.target.value; refind(); if (query.trim().length > 3 && !DB.textsLoaded) loadTexts().then(drawResults); };
  $("#dformat").onchange = e => { d.format = e.target.value; dirty = true; drawDeck(); drawFilters(); drawResults(); };
  $$("[data-v]").forEach(i => i.oninput = () => { d[i.dataset.v] = i.value.trim(); dirty = true; });
  if ($("#dcreator")) $("#dcreator").oninput = e => { d.creator = e.target.value.trim(); dirty = true; };
  $("#import").onclick = () => { $("#importbox").hidden = false; $("#importtext").focus(); };
  $("#cancelimport").onclick = () => $("#importbox").hidden = true;
  $("#doimport").onclick = () => {
    const { deck, problems } = parseTextList($("#importtext").value);
    if (!deck.main.length && !deck.extra.length) { $("#importmsg").innerHTML = '<span class="neg">Nothing recognised.</span>'; return; }
    Object.assign(d, deck); dirty = true; drawDeck(); drawCopies();
    $("#importmsg").innerHTML = problems.length ? `<span class="neg">${esc(problems.join("; "))}</span>` : '<span class="pos">Imported.</span>';
    if (!problems.length) $("#importbox").hidden = true;
  };
  $("#save").onclick = async () => {
    if (isMember()) return saveMine(d, existing, $("#dname") ? $("#dname").value : d.name, () => { dirty = false; });
    if (needToken()) return;
    const nm = existing ? d.name : slug($("#dname").value);
    if (!existing && !d.family) d.family = $("#dname").value.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!nm) { toast("Give the deck a name", true); return; }
    if (!existing && await nameTaken(nm)) { toast(`A deck called “${nm}” already exists`, true); return; }
    const btn = $("#save"); btn.disabled = true; btn.textContent = "Saving…";
    try {
      d.name = nm;
      if (d.cover && !hasCard(d, d.cover)) d.cover = 0;
      await putFile(`decks/${nm}.ydk`, toYdk(d), `${existing ? "Update" : "Add"} deck ${nm}`, existing && existing.sha);
      await putFile(`decks/${nm}.txt`, toTxt(d), `Update decklist ${nm}`);
      dirty = false; Store.decks = null;
      toast("Saved " + deckFull(d));
      location.hash = "#/deck/" + encodeURIComponent(nm);
    } catch (err) { toast("Save failed: " + err.message, true); btn.disabled = false; btn.textContent = "Save deck"; }
  };
  if (existing) {
    $("#del").onclick = async () => {
      if (isMember()) { if (!confirm(`Delete your deck “${deckFull(d)}”? Players who have it in their crate keep it there.`)) return;
        try { if (existing.mine) await saveCrate(x => x.delete(d.name), ""); await relay("/deck/" + encodeURIComponent(d.name), { method: "DELETE" }); RELAY.data = null; Store.decks = Store.all = null; dirty = false; toast("Deleted " + deckFull(d)); location.hash = "#/decks"; }
        catch (err) { toast("Delete failed: " + err.message, true); } return; }
      if (needToken() || !confirm(`Delete deck “${deckFull(d)}”? Results of past tests stay, and players who have it in their crate keep it there.`)) return;
      try {
        for (const ext of [".ydk", ".txt", ".brain.json"]) await deleteFile(`decks/${d.name}${ext}`, `Delete deck ${d.name}`);
        if (existing.archived) await setArchived(existing, false); else if (existing.mine) await saveCrate(x => x.delete(d.name), `Take ${d.name} out of my crate`);
        Store.decks = null; dirty = false; toast("Deleted " + deckFull(d)); location.hash = "#/decks";
      } catch (err) { toast("Delete failed: " + err.message, true); }
    };
  }
  drawResults(); drawDeck();
};

// ------------------------------------------------------------------ versions tab
async function versionsTab(el, d) {
  const vs = versionsOf(d), others = vs.filter(x => x.name !== d.name);
  const row = x => { const n = x.name === d.name ? 0 : diffCount(x, d);
    return `<a class="vrow ${x.name === d.name ? "on" : ""}" href="#/deck/${encodeURIComponent(x.name)}?tab=versions" title="${esc(x.name)}">${deckThumbOwn(x)}<span class="grow"><b>${esc(versionLabel(x))}</b><small>${x.creator ? `by ${esc(x.creator)}` : "&nbsp;"}</small></span>
      <small>${x.name === d.name ? "this one" : n ? `${n} card${n > 1 ? "s" : ""} different` : "same cards"}</small><span class="incrate">${x.mine ? `<span title="In my crate">${ico("crate")}</span>` : ""}</span></a>`; };
  const def = others.find(x => x.name === d.parent) || others[0];
  el.innerHTML = `<div class="panel"><div class="row spread"><h3 style="margin:0">${esc(famOf(d))}: ${vs.length} version${vs.length > 1 ? "s" : ""}</h3><button class="btn" id="vnew">${ico("files")} Make my version</button></div>
      <div class="vrows">${vs.map(row).join("")}</div>
      ${vs.length > 1 && !isMember() ? `<a class="btn" href="#/test?decks=${encodeURIComponent(vs.filter(x => !x.kept).map(x => x.name).join(","))}">${ico("test")} Test them against the field</a>` : ""}</div>
    ${others.length ? `<div class="panel" style="margin-top:12px"><div class="row spread"><h3 style="margin:0">Card differences</h3>
      <div class="vcmp">${others.map(x => `<button type="button" class="vpick" data-cmp="${esc(x.name)}" title="${esc(x.name)}">${deckThumbOwn(x)}${esc(versionLabel(x))}</button>`).join("")}</div></div><div id="vdiff"></div></div>
    <div class="panel" style="margin-top:12px"><h3>Results side by side</h3><div id="vres"><p class="muted">Loading results…</p></div></div>` : ""}`;
  $("#vnew").onclick = () => makeVersion(d);
  if (!others.length) return;
  let cmp = def.name;
  const drawDiff = () => {
    $$("[data-cmp]", el).forEach(b => b.classList.toggle("on", b.dataset.cmp === cmp));
    const o = deckByName(cmp), diff = deckDiff(d, o);
    const plus = diff.filter(x => x.n > 0), minus = diff.filter(x => x.n < 0);
    const grid = (list, cls) => list.length ? `<div class="diffgrid">${list.map(x => tile(x.id, { badge: (x.n > 0 ? "+" : "−") + Math.abs(x.n), badgeCls: cls })).join("")}</div>` : '<p class="muted small">None</p>';
    $("#vdiff").innerHTML = !diff.length ? '<p class="muted">Same cards.</p>' : `<div class="grid2"><div><b class="small">Only in ${esc(versionLabel(d))} (${plus.reduce((a, x) => a + x.n, 0)})</b>${grid(plus, "pos")}</div>
      <div><b class="small">Only in ${esc(versionLabel(o))} (${-minus.reduce((a, x) => a + x.n, 0)})</b>${grid(minus, "neg")}</div></div>`;
    $$("#vdiff .tile").forEach(t => t.onclick = () => showCard(+t.dataset.id));
  };
  $$("[data-cmp]", el).forEach(b => b.onclick = () => { cmp = b.dataset.cmp; drawDiff(); });
  drawDiff();
  // the latest fight that includes the most versions: same opponents, so the numbers compare fairly
  const runs = await loadRunList().catch(() => []);
  const loaded = (await Promise.all(runs.slice(0, 30).map(id => loadSummary(id).catch(() => null)))).filter(Boolean);
  const names = new Set(vs.map(x => x.name));
  let best = null, bestN = 0;
  for (const r of loaded) { const n = (r.ranking || []).filter(x => names.has(x.deck)).length; if (n > bestN) { best = r; bestN = n; } }
  if (!best || bestN < 2) { $("#vres").innerHTML = `<p class="muted">No test with two or more of these versions yet.</p>`; return; }
  const rows = best.ranking.filter(x => names.has(x.deck));
  const top = Math.max(...rows.map(x => x.win_rate));
  $("#vres").innerHTML = `<div class="small muted" style="margin-bottom:6px">From <a href="#/run/${encodeURIComponent(best.id)}">${esc(testName(best.name))}</a> · ${fmtDate(best.created)} · ${bestN} of ${vs.length} versions</div>
    <table class="vtable"><tr><th>Version</th><th>Deck</th><th>Win rate</th><th>vs best</th><th>Rank</th></tr>${rows.map(x => { const v = deckByName(x.deck);
      return `<tr><td>${esc(v ? versionLabel(v) : x.deck)}</td><td><a href="#/deck/${encodeURIComponent(x.deck)}?tab=versions">${esc(deckFull(x.deck))}</a></td><td class="wr" style="${heat(x.win_rate)}">${pct(x.win_rate)}</td><td>${x.win_rate === top ? "best" : sign(x.win_rate - top)}</td><td>#${x.rank} of ${best.ranking.length}</td></tr>`; }).join("")}</table>`;
}

pages.deck = async (app, name, params) => {
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const d = deckByName(name);
  if (!d) { app.innerHTML = `<div class="panel empty">Deck “${esc(name)}” not found.</div>`; return; }
  useVersion(d);
  const tab = ["deck", "duels", "stats", "versions"].includes(params.get("tab")) ? params.get("tab") : "deck";
  const link = t => `#/deck/${encodeURIComponent(name)}${t === "deck" ? "" : "?tab=" + t}`;
  const issues = validate(d);
  app.innerHTML = `<div class="head" style="margin-bottom:8px"><div class="deckhead">${coverButton(d)}<div><h1>${esc(deckTitle(d))}</h1>
      <div class="muted small">${versionsOf(d).length > 1 || d.variant ? `<a href="${link("versions")}">${esc(versionLabel(d))}</a> · ` : ""}${d.creator ? `by ${esc(d.creator)} · ` : ""}${d.format ? esc(formatOf(d)?.name || d.format) : "no format"} · ${issues.length ? `<span class="neg" title="${esc(issues.join("\n"))}">${issues.length} issue${issues.length > 1 ? "s" : ""}</span>` : '<span class="pos">legal</span>'}</div><div class="small" id="dtier">&nbsp;</div></div></div>
    <div class="row deckbtns"><button class="btn" id="crate"></button><button class="btn" id="copydeck">${ico("files")} Make my version</button>${canEdit(d) ? `<a class="btn" href="#/edit/${encodeURIComponent(d.name)}">${ico("edit")} Edit</a>${isMember() ? "" : '<button class="btn" id="archive"></button>'}` : ""}</div></div>
    ${versionTabs(d, x => `#/deck/${encodeURIComponent(x.name)}${tab === "deck" ? "" : "?tab=" + tab}`)}
    <nav class="tabs"><a href="${link("deck")}" class="${tab === "deck" ? "on" : ""}">Deck</a><a href="${link("duels")}" class="${tab === "duels" ? "on" : ""}">My results</a><a href="${link("stats")}" class="${tab === "stats" ? "on" : ""}">Meta</a><a href="${link("versions")}" class="${tab === "versions" ? "on" : ""}">Versions${versionsOf(d).length > 1 ? ` (${versionsOf(d).length})` : ""}</a></nav>
    <div id="tab"></div>`;
  if (d.archived && d.mine) $(".head", app).insertAdjacentHTML("afterend", `<div class="notice">${ico("archive")} ${esc(d.creator || OWNER)} put this deck away; you keep it in your crate.</div>`);
  else if (d.archived) $(".head", app).insertAdjacentHTML("afterend", `<div class="notice" id="archnote">${ico("archive")} This deck is archived: it is left out of the deck lists and the meta.</div>`);
  else loadMeta().then(meta => {
    const m = meta.byDeck.get(d.name), box = $("#dtier", app); if (!box || !m) return;
    box.innerHTML = m.ranked ? `${tierBadge(m)} <b>${pct(m.rate, 0)}</b> <span class="muted">#${m.rank} of ${meta.ranked}${m.changed ? " · list changed since" : ""}</span>` : '<span class="muted">Not ranked in the meta yet</span>';
  }).catch(() => {});
  $("#copydeck").onclick = () => makeVersion(d);
  if (d.kept || d.newer) {
    const by = esc(d.creator || "its maker"), diff = d.newer ? diffCount(d.newer, d) : 0;
    $(".head", app).insertAdjacentHTML("afterend", `<div class="notice info" id="keptnote">${d.kept ? `${by} deleted this deck. You keep the list you added to your crate.`
      : `${by} changed this deck since you added it to your crate${diff ? ` (${diff} card${diff > 1 ? "s" : ""})` : ""}. This is the list you added.<div class="row" style="margin-top:8px"><button class="btn sm" id="seenew">See the changes</button><button class="btn sm" id="takenew">Take the new list</button></div><div id="newdiff"></div>`}</div>`);
    if (d.newer) {
      $("#seenew").onclick = () => { const x = deckDiff(d.newer, d), g = (l, cls) => `<div class="diffgrid">${l.map(y => tile(y.id, { badge: (y.n > 0 ? "+" : "−") + Math.abs(y.n), badgeCls: cls })).join("")}</div>`;
        $("#newdiff").innerHTML = x.length ? g(x.filter(y => y.n > 0), "pos") + g(x.filter(y => y.n < 0), "neg") : '<p class="small">Only the side deck, the order or the format changed.</p>'; $$("#newdiff .tile").forEach(t => t.onclick = () => showCard(+t.dataset.id)); };
      $("#takenew").onclick = async e => { e.target.disabled = true; try { await saveCrate(() => {}, `Newer list of ${d.name} in my crate`, d.name); toast("Your crate has the new list"); route(); } catch (err) { toast("Could not save: " + err.message, true); e.target.disabled = false; } };
    }
  }
  const archBtn = $("#archive") || document.createElement("button");
  archBtn.innerHTML = ico("archive") + (d.archived ? " Restore" : " Archive");
  archBtn.title = d.archived ? "Put it back in the deck lists" : "Put this deck away; you can restore it at any time";
  archBtn.onclick = async () => {
    if (needToken()) return;
    const on = !d.archived; archBtn.disabled = true;
    try { await setArchived(d, on); toast(on ? `${deckFull(d)} archived. You find it at the bottom of the Decks page` : `${deckFull(d)} is back`); if (on) location.hash = "#/decks"; else route(); }
    catch (e) { toast("Could not save: " + e.message, true); archBtn.disabled = false; }
  };
  const crateBtn = $("#crate");
  if (d.archived && !d.mine) crateBtn.hidden = true;
  const drawCrate = () => { crateBtn.innerHTML = ico("crate") + (d.mine ? " In my crate" : " Add to my crate"); crateBtn.title = d.mine ? "Tap to take it out" : ""; crateBtn.classList.toggle("mine", d.mine); };
  drawCrate();
  crateBtn.onclick = async () => {
    const mine = !d.mine; crateBtn.disabled = true;
    if (!mine && d.kept && !confirm(`${d.creator || "Its maker"} deleted this deck: if you take it out of your crate, it is gone. Take it out?`)) { crateBtn.disabled = false; return; }
    try { await saveCrate(set => mine ? set.add(d.name) : set.delete(d.name), mine ? `Add ${d.name} to my crate` : `Take ${d.name} out of my crate`); toast((mine ? "Added to your crate" : "Taken out of your crate") + (cfg.token || isMember() ? "" : ", on this device")); if (d.kept) location.hash = "#/decks"; else route(); return; }
    catch (e) { toast("Could not save: " + e.message, true); }
    crateBtn.disabled = false;
  };
  if ($("#cover")) $("#cover").onclick = () => {
    if (!isMember() && needToken()) return;
    pickCover(d, async id => {
      const btn = $("#cover"); btn.disabled = true;
      try {
        await saveCover(d, id);
        $(".art", btn).outerHTML = artTag(coverOf(d)); toast("Deck image saved");
      } catch (e) { toast("Could not save the image: " + e.message, true); }
      btn.disabled = false;
    });
  };
  const el = $("#tab");
  if (tab === "versions") return versionsTab(el, d);
  if (tab === "deck") {
    el.innerHTML = deckGrid(d) + (issues.length ? `<div class="issuebar" style="margin-top:10px">${issues.map(i => `<span class="tag bad">${esc(i)}</span>`).join("")}</div>` : "");
    $$(".tile", el).forEach(t => t.onclick = () => showCard(+t.dataset.id, { limit: limitIn(formatOf(d), t.dataset.id) }));
  } else if (tab === "duels") {
    const show = async () => {
      const duels = (await loadDuels()).filter(x => x.me === name);
      if (!duels.length) { el.innerHTML = `<div class="panel empty">You haven't finished a duel with this deck yet.</div>`; return; }
      duelsView(el, duels, [["ai", "Against"]], show);
      const cur = duels.filter(x => x.list === deckSig(d));
      if (cur.length !== duels.length) el.insertAdjacentHTML("afterbegin", `<div class="notice">With the current list: ${cur.length ? `<b>${score(tally(cur))}</b> (${pct(tally(cur).rate, 0)})` : "no duels yet"}. The numbers below also count duels with earlier versions of the list.</div>`);
    };
    await show();
  } else if (tab === "stats") {
    el.innerHTML = '<p class="muted">Loading results…</p>';
    const meta = await loadMeta(), m = meta.byDeck.get(name) || { opp: [] }, rows = [];
    for (const r of await Promise.all((await loadRunList()).map(id => loadSummary(id).catch(() => null)))) if (r && !r.nocards && r.ranking.some(x => x.deck === name)) rows.push(r);
    const test = isMember() || d.kept ? "" : `<a class="btn" href="#/test?deck=${encodeURIComponent(name)}">${ico("test")} Test this deck</a>`;
    if (!rows.length) { el.innerHTML = `<div class="panel empty">This deck has not been tested against the others yet.<p>${test}</p></div>`; return; }
    el.innerHTML = `${m.opp.length ? `<div class="panel"><div class="row spread"><div class="stats"><div class="stat"><b>${pct(m.rate)}</b><span>average win rate</span></div><div class="stat"><b>${m.ranked ? `#${m.rank} of ${meta.ranked}` : "–"}</b><span>${m.ranked ? "in the meta" : "not ranked yet"}</span></div>
        <div class="stat"><b>${m.opp.filter(o => o.rate > 0.5).length}–${m.opp.filter(o => o.rate <= 0.5).length}</b><span>good–bad matchups</span></div></div>${test}</div>
        ${m.changed ? '<div class="notice section">The list changed since the last test, so these numbers are for the previous version.</div>' : ""}
        <h3 class="section">Matchups, best to worst</h3><div class="mugrid">${m.opp.map(o => `<a class="mu" href="#/deck/${encodeURIComponent(o.name)}?tab=stats" title="${o.games} games · ${fmtDate(o.run.created)}">${deckThumb(o.name)}<span>${esc(deckFull(o.name))}</span><b style="${heat(o.rate)}">${pct(o.rate, 0)}</b></a>`).join("")}</div></div>` : ""}
      <div class="row spread section"><h2 style="margin:0">Details of one test</h2><label class="field" style="min-width:min(320px,100%)"><select id="runsel" aria-label="Test">${rows.map((r, i) => `<option value="${i}">${esc(testName(r.name))} · ${fmtDate(r.created)} · ${pct(r.ranking.find(x => x.deck === name).win_rate)}</option>`).join("")}</select></label></div><div id="dstats" class="section"></div>`;
    const show = async i => {
      const box = $("#dstats"); box.innerHTML = '<p class="muted">Loading…</p>';
      const run = await loadRun(rows[i].id); if (box.isConnected && +$("#runsel").value === i) deckStats(box, run, name);
    };
    $("#runsel").onchange = e => show(+e.target.value);
    await show(0);
  }
};

function deckStats(el, run, name) {
  const s = run.deck_stats[name];
  const deck = deckByName(name);
  const fm = deck ? formatOf(deck) : null;
  const ms = run.matchups.filter(m => m.a === name || m.b === name).map(m => m.a === name ? { opp: m.b, rate: m.win_rate_a, ci: m.ci95_a, games: m.games } : { opp: m.a, rate: 1 - m.win_rate_a - m.draws / Math.max(m.games, 1), ci: [1 - m.ci95_a[1], 1 - m.ci95_a[0]], games: m.games });
  const reasons = Object.entries(s.win_reasons || {}).sort((a, b) => b[1] - a[1]);
  el.innerHTML = `${location.hash.startsWith("#/run/") ? `<h2 class="section">${esc(deckFull(name))}</h2>` : ""}<div class="panel"><div class="row spread"><div class="stats">
      <div class="stat"><b>${pct(s.win_rate)}</b><span>win rate (${pct(s.ci95[0], 0)}–${pct(s.ci95[1], 0)})</span></div>
      <div class="stat"><b>${s.wins}–${s.losses}${s.draws ? "–" + s.draws : ""}</b><span>wins–losses</span></div>
      <div class="stat"><b>${pct(s.going_first.rate)}</b><span>going first</span></div>
      <div class="stat"><b>${pct(s.going_second.rate)}</b><span>going second</span></div>
      <div class="stat"><b>${s.avg_turns}</b><span>avg turns</span></div>
      <div class="stat"><b>${s.avg_turns_when_winning ?? "–"}</b><span>turns when winning</span></div></div>
      <a class="small" href="#/run/${encodeURIComponent(run.id)}">Whole test →</a></div></div>
    <div class="grid3 section">
      <div class="panel"><h3>Matchups</h3><table class="compact"><tbody>${ms.map(m => `<tr><td><a class="dname" href="#/deck/${encodeURIComponent(m.opp)}?tab=stats">${deckThumb(m.opp)}${esc(deckFull(m.opp))}</a></td><td class="num"><b>${pct(m.rate)}</b></td><td style="width:40%"><div class="bar"><i style="width:${100 * m.rate}%"></i></div></td></tr>`).join("")}</tbody></table></div>
      <div class="panel"><h3>Game length</h3>${histogram(s.turn_histogram)}</div>
      <div class="panel"><h3>How games end</h3><div class="row small">${reasons.map(([k, v]) => `<span class="tag grey">${esc(k.replace(/_/g, " "))}: ${v}</span>`).join("")}</div></div>
    </div>
    <div class="panel section"><div class="row spread"><h3 style="margin:0">Cards</h3>
      <label class="field cvs" hidden>Against<select id="cvs"><option value="">all opponents</option>${ms.map(m => `<option value="${esc(m.opp)}">${esc(deckFull(m.opp))} (${pct(m.rate, 0)})</option>`).join("")}</select></label></div>
      <div id="ctable" class="scrollx"></div></div>
    <div class="panel section" id="bestvs" hidden></div>`;
  cardStatsView(s.cards, $("#ctable", el), fm);
  // this deck's cards against each opponent (results/runs/<id>/cards/<deck>.json, written by the test)
  getJSON(`results/runs/${run.id}/cards/${name}.json`).catch(() => null).then(pc => {
    if (!pc || !pc.vs || !el.isConnected) return;
    const base = new Map(s.cards.map(c => [c.code, c])), gamesVs = opp => (ms.find(m => m.opp === opp) || {}).games || 0;
    const vsCards = opp => (pc.vs[opp] || []).map(([code, g, imp, wu, wn]) => ({ ...(base.get(code) || { code, name: card(code).name, zone: "main" }),
      games_used: g, impact: imp, win_rate_used: wu, win_rate_not_used: wn, used_pct: g / Math.max(1, gamesVs(opp) || g), times_used: undefined, drawn_pct: undefined, win_rate_drawn: undefined, win_rate_not_drawn: undefined }));
    $(".cvs", el).hidden = false;
    $("#cvs", el).onchange = e => cardStatsView(e.target.value ? vsCards(e.target.value) : s.cards, $("#ctable", el), fm);
    const rows = ms.filter(m => pc.vs[m.opp]).map(m => ({ m, top: vsCards(m.opp).filter(c => c.games_used >= MIN_GAMES / 2 && c.impact > 0.02).sort((a, b) => b.impact - a.impact).slice(0, 4) }));
    const box = $("#bestvs", el); box.hidden = false;
    box.innerHTML = `<h3>Best cards against each deck</h3><p class="small muted" style="margin-top:0">The cards with the most impact in each matchup: how much more often the deck wins when it plays them.</p>
      <div class="bestvs">${rows.map(({ m, top }) => `<div class="bvrow" data-opp="${esc(m.opp)}"><a class="dname" href="#/deck/${encodeURIComponent(m.opp)}?tab=stats">${deckThumb(m.opp)}<span class="dn"><b>${esc(deckFull(m.opp))}</b><small>${pct(m.rate, 0)}</small></span></a>
        <div class="bvcards">${top.length ? top.map(c => tile(c.code, { limit: limitIn(fm, c.code), badge: sign(c.impact), badgeCls: "pos" })).join("") : '<span class="small muted">no card stands out</span>'}</div></div>`).join("")}</div>`;
    $$(".bvcards .tile", box).forEach(t => t.onclick = () => { const sel = $("#cvs", el), opp = t.closest(".bvrow").dataset.opp; sel.value = opp; sel.onchange({ target: sel }); $("#ctable", el).scrollIntoView({ behavior: "smooth", block: "start" }); });
  });
}

pages.test = async (app, _, params) => {
  await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const decks = Store.decks.filter(d => !d.kept && !d.archived);
  const preList = (params.get("decks") || "").split(",").filter(n => decks.some(d => d.name === n));
  const pre = params.get("deck") || preList[0];
  const tested0 = preList.length ? preList : pre ? [pre] : [];
  const state = { mode: "gauntlet", tested: new Set(tested0), opps: new Set(decks.map(d => d.name).filter(n => !tested0.includes(n))) };
  const firstFmt = pre ? formatOf(decks.find(d => d.name === pre) || {}) : Store.formats[0];
  app.innerHTML = `<div class="head"><div><h1>Custom test</h1><div class="muted">Choose which decks play each other. The computer plays both sides; the results count for the meta.</div></div><a class="btn" href="#/meta">← Meta</a></div>
    <div class="panel">
      <div class="row"><label class="check"><input type="radio" name="mode" value="gauntlet" checked> <span><b>Some decks</b> against a set of opponents</span></label>
      <label class="check"><input type="radio" name="mode" value="round-robin"> <span><b>All against all</b></span></label></div>
      <div class="section"><h3 id="t1">Decks to test</h3><div id="tested"></div></div>
      <div class="section" id="oppbox"><h3><span id="t2">Opponents</span> <a class="small" href="#" id="allopp">all</a> · <a class="small" href="#" id="noopp">none</a></h3><div id="opps"></div></div>
      <div class="form section">
        <label class="field">Name<input id="fname" type="text" placeholder="e.g. scrap vs field"></label>
        <label class="field">Games per matchup<input id="games" type="number" value="100" min="20" max="20000"></label>
      </div><details class="section"><summary>More settings</summary><div class="form section">
        <label class="field">Rules<select id="rules">${["mr2", "mr3", "mr3-draw", "mr4", "mr5"].map(r => `<option ${r === ((firstFmt && firstFmt.rules) || "mr3") ? "selected" : ""}>${r}</option>`).join("")}</select></label>
        <label class="field">Seed<input id="seed" type="number" value="${Math.floor(Math.random() * 100000)}"></label>
      </div></details>
      <div id="warn" class="section"></div>
      <div class="row spread"><span id="summary" class="muted"></span><button class="btn primary" id="go">${ico("test")} Start test</button></div>
    </div>`;
  const draw = () => {
    const rr = state.mode === "round-robin";
    $("#oppbox").hidden = rr;
    const count = (n, t) => n ? `${t} (${n})` : t;
    $("#t1").textContent = count(state.tested.size, rr ? "Decks playing each other" : "Decks to test"); $("#t2").textContent = count(state.opps.size, "Opponents");
    const show = (el, key, title, add) => {
      el.innerHTML = deckTiles(decks.map(d => d.name).filter(n => state[key].has(n)), { max: key === "opps" ? 10 : 24, add });
      $$("[data-rm]", el).forEach(b => b.onclick = () => { state[key].delete(b.dataset.rm); draw(); });
      $$("[data-open]", el).forEach(b => b.onclick = () => pickDecks({ title, multi: true, selected: [...state[key]], onPick: v => {
        if (key === "tested" && !rr) v.forEach(n => { if (!state.tested.has(n)) state.opps.delete(n); }); // a deck newly under test is no longer its own opponent
        state[key] = new Set(v); draw(); } }));
    };
    show($("#tested"), "tested", rr ? "Decks playing each other" : "Decks to test", "Choose"); show($("#opps"), "opps", "Opponents", "Choose");
    const illegal = decks.filter(d => (state.tested.has(d.name) || (!rr && state.opps.has(d.name))) && validate(d).length).map(d => d.name);
    $("#warn").innerHTML = illegal.length ? `<div class="notice">Not legal in their format: <b>${illegal.map(n => esc(deckFull(n))).join(", ")}</b>. The test will still run; fix them in the deck editor if you want a fair test.</div>` : "";
    let pairs = 0;
    if (rr) pairs = state.tested.size * (state.tested.size - 1) / 2;
    else { const seen = new Set(); for (const a of state.tested) for (const b of state.opps) if (a !== b) seen.add([a, b].sort().join("|")); pairs = seen.size; }
    const g = +$("#games").value || 0;
    state.pairs = pairs;
    const mins = testMinutes(pairs, g, true);
    $("#summary").innerHTML = pairs ? `<b>${pairs}</b> matchup${pairs > 1 ? "s" : ""} × ${g} games = <b>${(pairs * g).toLocaleString()}</b> games · roughly ${timeText(mins)}` : "Pick at least two different decks.";
    $("#go").disabled = !pairs;
  };
  $$("input[name=mode]").forEach(r => r.onchange = () => { state.mode = r.value; draw(); });
  $("#games").oninput = draw;
  $("#allopp").onclick = e => { e.preventDefault(); decks.forEach(d => state.opps.add(d.name)); draw(); };
  $("#noopp").onclick = e => { e.preventDefault(); state.opps.clear(); draw(); };
  $("#go").onclick = async () => {
    if (needToken()) return;
    const rr = state.mode === "round-robin";
    const allOpps = state.opps.size === decks.length, field = decks.every(d => state.opps.has(d.name) || state.tested.has(d.name));
    const name = $("#fname").value.trim() || (rr ? "all against all: " + [...state.tested].map(deckFull).join(", ") : [...state.tested].map(deckFull).join(", ") + " vs " + (allOpps || field ? "all" : [...state.opps].map(deckFull).join(", ")));
    try {
      $("#go").disabled = true;
      await dispatch("fight.yml", { name: name.slice(0, 80), mode: state.mode, decks: [...state.tested].join(","), opponents: rr ? "" : (allOpps ? "all" : [...state.opps].join(",")),
        games: String(+$("#games").value), agent: "search", brains: "true", rules: $("#rules").value, seed: String(+$("#seed").value) });
      toast("Test started"); location.hash = "#/meta";
    } catch (e) { toast("Could not start: " + e.message, true); $("#go").disabled = false; }
  };
  draw();
};

// The decks under test in a "some decks against opponents" test; null when all decks played each other.
const underTest = r => r.mode === "gauntlet" && !/^\s*(all|\*)\s*$/i.test(r.decks || "") ? new Set((r.decks || "").split(",").map(x => x.trim())) : null;

// addresses of before the rework
pages.runs = async () => { location.replace("#/meta"); };
pages.fight = async (app, arg, params) => { location.replace("#/test?" + params); };

// Versions of one deck that played in the same fight, side by side.
function versionsInRun(r) {
  const byName = new Map(allDecks().map(d => [d.name, d]));
  const fams = new Map();
  for (const x of r.ranking) { const d = byName.get(x.deck); if (!d) continue; const f = famOf(d); if (!fams.has(f)) fams.set(f, []); fams.get(f).push({ x, d }); }
  const multi = [...fams].filter(([, v]) => v.length > 1);
  if (!multi.length) return "";
  return `<div class="panel" style="margin-top:12px"><h2>Versions</h2><p class="small muted">Versions of the same deck in this test. A difference is solid when the 95% ranges don't overlap.</p>
    ${multi.map(([f, v]) => { const top = Math.max(...v.map(y => y.x.win_rate));
      return `<h3 style="margin-top:10px">${esc(f)}</h3><table class="vtable"><tr><th>Version</th><th>Deck</th><th class="num">Win rate</th><th class="num">95% range</th><th class="num">vs best</th></tr>
      ${v.map(({ x, d }) => `<tr><td>${esc(versionLabel(d))}</td><td><a href="#/deck/${encodeURIComponent(d.name)}?tab=versions">${esc(deckFull(d))}</a></td><td class="num wr" style="${heat(x.win_rate)}">${pct(x.win_rate)}</td><td class="num small muted">${pct(x.ci95[0], 0)}–${pct(x.ci95[1], 0)}</td><td class="num">${x.win_rate === top ? "best" : sign(x.win_rate - top)}</td></tr>`).join("")}</table>`; }).join("")}</div>`;
}

pages.run = async (app, id) => {
  await Promise.all([loadCards(), loadDecks().catch(() => null)]);
  const r = await loadRun(id);
  if (!r) { app.innerHTML = '<div class="panel empty">Test not found.</div>'; return; }
  // some decks against opponents: rank only the decks under test, the others played just those
  const some = underTest(r), ranking = some ? r.ranking.filter(x => some.has(x.deck)) : r.ranking, names = ranking.map(x => x.deck);
  const cell = (a, b) => {
    const m = r.matchups.find(m => (m.a === a && m.b === b) || (m.a === b && m.b === a));
    if (!m) return null;
    return m.a === a ? { rate: m.win_rate_a, games: m.games } : { rate: (m.wins_b + 0.5 * m.draws) / Math.max(m.games, 1), games: m.games };
  };
  const mean = n => { const c = names.map(a => a === n ? null : cell(a, n)).filter(Boolean); return c.reduce((a, x) => a + x.rate, 0) / Math.max(c.length, 1); };
  const rowsM = some ? [...new Set(r.matchups.flatMap(m => [m.a, m.b]))].sort((a, b) => mean(b) - mean(a)) : names;
  app.innerHTML = `<div class="head"><div><h1>${esc(testName(r.name))}</h1><div class="muted">${fmtDate(r.created)} · ${r.games_total.toLocaleString()} games, ${r.games_per_matchup} per matchup${r.agent !== "heuristic" ? ` · player: ${esc(r.agent)}` : ""}${r.brains ? "" : " · untrained players"}</div></div><a class="btn" href="#/meta">← Meta</a></div>
    ${r.errors_total ? `<div class="notice">${r.errors_total} games stopped with an engine error and are not counted.</div>` : ""}
    <div class="grid2">
      <div class="panel"><h2>Ranking</h2><table><thead><tr><th>#</th><th>Deck</th><th class="num">Win rate</th><th class="num hidem">95% range</th><th class="num">Matchups won</th></tr></thead><tbody>
        ${ranking.map(x => `<tr class="link" data-deck="${esc(x.deck)}"><td>${x.rank === 1 ? '<b style="color:var(--gold)">1</b>' : x.rank}</td><td><span class="dname">${deckThumb(x.deck)}<b>${esc(deckFull(x.deck))}</b></span></td><td class="num"><b>${pct(x.win_rate)}</b></td><td class="num small muted hidem">${pct(x.ci95[0], 0)}–${pct(x.ci95[1], 0)}</td><td class="num">${x.matchups_won}/${x.matchups}</td></tr>`).join("")}
      </tbody></table><p class="small muted">Tap a deck for its card statistics in this test.</p></div>
      <div class="panel" style="overflow-x:auto"><h2>Matchups</h2><p class="small muted">${some ? "Win rate of the tested deck (top) against each opponent (left), easiest first." : "Win rate of the deck on the left against the deck on top."}</p>
        <table class="matrix"><thead><tr><th></th>${names.map(n => `<th title="${esc(deckFull(n))}">${deckThumb(n) || esc(n)}</th>`).join("")}</tr></thead><tbody>
        ${rowsM.map(a => `<tr><th class="rowh small"><span class="dname">${deckThumb(a)}${esc(deckFull(a))}</span></th>${names.map(b => { const c = a === b ? null : some ? cell(b, a) : cell(a, b); return c ? `<td class="cell" style="${heat(c.rate)}" title="${c.games} games">${pct(c.rate, 0)}</td>` : '<td class="cell" style="background:var(--soft)"></td>'; }).join("")}</tr>`).join("")}
        </tbody></table></div>
    </div>
    ${versionsInRun(r)}
    <div id="dstats"></div>`;
  const pick = (tr, scroll) => { $$("tr.link", app).forEach(x => x.style.background = ""); tr.style.background = "var(--accent-soft)"; deckStats($("#dstats"), r, tr.dataset.deck); if (scroll) $("#dstats").scrollIntoView({ behavior: "smooth" }); };
  $$("tr.link", app).forEach(tr => tr.onclick = () => pick(tr, true));
  const first = $("tr.link", app); if (first) pick(first, false);
};

// ------------------------------------------------------------------ Play: your results
const playTabs = on => `<nav class="tabs"><a href="#/play" class="${on === "play" ? "on" : ""}">New duel</a><a href="#/play/tournament" class="${on === "tournament" ? "on" : ""}">Tournament</a><a href="#/record" class="${on === "record" ? "on" : ""}">My results</a><a href="#/players" class="${on === "players" ? "on" : ""}">Players</a></nav>`;
// Claude's duels: the duels players played against Claude's computer, seen from Claude's side
const claudeDuels = list => list.filter(x => x.agent === "claude").map(x => ({ ...x, r: x.r === "w" ? "l" : x.r === "l" ? "w" : x.r, me: x.ai, ai: x.me, first: !x.first, vs: playerOf(x) }));
// the decks a player made, as the Decks page shows them (families together)
const madeDecks = list => `<div class="decks">${[...list].sort((a, b) => famOf(a).localeCompare(famOf(b)) || versionOrder(a, b)).map(d =>
  `<a class="deckcard" href="#/deck/${encodeURIComponent(d.name)}"><span class="artwrap">${deckArt(d)}</span><span class="info"><span class="name" title="${esc(d.name)}">${esc(deckTitle(d))}</span>${verBadge(d)}</span></a>`).join("")}</div>`;
pages.record = async (app, _arg, params) => {
  const who = params.get("player") || player(), mine = who === player(), at = location.hash;
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const show = async () => {
    const duels = who === "Claude" ? claudeDuels(await loadAllDuels()) : await loadDuels(who); await loadFaces().catch(() => {});
    const tours = (await loadTournaments().catch(() => [])).filter(s => s.who === who);
    app.innerHTML = `${playTabs(mine ? "record" : "players")}<h2 class="section pwho">${playerPic(who, "big")}${esc(who)} ${mine ? (isMember() ? `<a class="btn small pswitch" href="#/account">${ico("user")} My account</a>` : `<a class="btn small pswitch" href="#/player">${RELAY.url ? "Switch account" : "Change player"}</a>`) : '<a class="small" href="#/players">← all players</a>'}</h2><div id="rec"></div><div id="ptour">${tours.length ? tourPanel(tours, "Tournaments") : ""}</div>`;
    if (!duels.length) $("#rec").innerHTML = '<div class="panel empty">No duels yet. Finish a duel on the Play page and it appears here by itself.</div>';
    else duelsView($("#rec"), duels, [["me", "Your decks"], ["ai", "Against"]], show);
    if (duels.length && tours.length) $("#rec").firstElementChild.after($("#ptour")); // right under the win rate
    const made = allDecks().filter(d => d.creator === who && !d.archived);
    if (made.length) $("#rec").insertAdjacentHTML(duels.length ? "beforeend" : "afterend", `<div class="panel section"><h2>Decks ${mine ? "you" : esc(who)} made <span class="muted small">${made.length}</span></h2>${madeDecks(made)}</div>`);
    if (!mine) { // someone else's results: "their"
      $$(".stat span", app).forEach(s => { s.textContent = s.textContent.replace("your win rate", "win rate").replace("you–computer", "won–lost"); });
      $$("#rec h2").forEach(h => { h.textContent = h.textContent.replace("Your decks", "Decks"); });
      if (!duels.length) $("#rec").innerHTML = who === "Claude" ? '<p class="muted small">No duels against Claude yet: choose Claude as your opponent on the Play page.</p>' : `<div class="panel empty">${esc(who)} has no duels yet.</div>`;
    }
    const waiting = lsJSON("duelsPending", []), wait = waiting.length, unsent = duels.filter(x => waiting.some(o => o.id === x.id)).length;
    if (!cfg.token) {
      $$("[data-del]", app).forEach(b => { if (!waiting.some(o => o.id === b.dataset.del)) b.remove(); }); // already on GitHub: only a connected device can remove it
      if (unsent) {
        $("#rec").insertAdjacentHTML("afterbegin", `<div class="notice row spread"><span>${unsent} duel${unsent > 1 ? "s are" : " is"} on this device only.</span><span class="row">${who === OWNER ? '<a class="btn primary" href="#/settings">Connect this device</a>' : ""}<button class="btn ${who === OWNER ? "" : "primary"}" id="sendres">${who === OWNER ? "Send as a link" : `Send to ${OWNER}`}</button></span></div>`);
        $("#sendres").onclick = () => sendResults(who);
      }
    } else if (wait) $("#rec").insertAdjacentHTML("afterbegin", `<div class="notice">${wait} change${wait > 1 ? "s are" : " is"} saved in this browser only and will be sent again later.</div>`);
  };
  await show();
  if (cfg.token && lsJSON("duelsPending", []).length && await syncDuels() && location.hash === at) show();
};

// ------------------------------------------------------------------ Play: players
pages.account = async app => { if (isMember()) return accountPage(app); location.replace("#/player"); };
// "Who is playing?": shown before anything else on a device without a player, and from the name at the top.
pages.player = async (app, _arg, params) => {
  if (isMember()) return accountPage(app);   // a player with an account is always themselves
  const now = player(), next = params && params.get("next") || "#/record", list = await loadPlayers();
  await loadFaces().catch(() => {}); // pictures are extra
  const ownerHere = !!cfg.token && !!(await relayUrl());
  const accounts = new Set(ownerHere ? ((await relayData()).players || []).filter(n => !sameName(n, OWNER)).map(n => n.toLowerCase()) : []);
  if (ownerHere) {   // the owner's device: you are Paul (admin); a player account is only opened to see what that player sees
    const accs = list.filter(n => accounts.has(n.toLowerCase()));
    app.innerHTML = `<div class="who1"><h1>Switch account</h1>
      <div class="panel acme">${playerPic(OWNER, "big")}<div><b>${esc(OWNER)}</b><small class="muted">You, with admin rights. This device stays on your account.</small></div><a class="btn small" href="#/record">${ico("chart")} My results</a></div>
      <h2 class="section">Player accounts</h2>
      <p class="small muted">Open one to see the app exactly as that player does (you need their password). Log out to come back here as ${esc(OWNER)}.</p>
      ${accs.length ? `<div class="panel acclist">${accs.map(n => `<button type="button" class="accrow" data-acc="${esc(n)}">${playerPic(n)}<b>${esc(n)}</b><span class="small muted">Log in ›</span></button>`).join("")}</div>` : '<p class="muted">No player accounts yet.</p>'}</div>`;
    $$("[data-acc]", app).forEach(b => b.onclick = () => asPlayer(b.dataset.acc));
    return;
  }
  app.innerHTML = `<div class="who1"><h1>Who is playing?</h1>
    ${`<div class="plist">${list.map(n => `<button type="button" class="btn pbtn ${n === now ? "on" : ""}" data-p="${esc(n)}">${playerPic(n, "big")}<b>${esc(n)}</b>${n === now ? "<small>playing now</small>" : accounts.has(n.toLowerCase()) ? "<small>account: log in</small>" : ""}</button>`).join("")}</div>`}
    <form class="panel" id="reg"><h2>New player</h2>
      <label class="field">Your name<input type="text" id="pname" maxlength="20" autocomplete="nickname" placeholder="First name or nickname"></label>
      <p class="small muted">Your results are kept under this name. They are public, so a nickname is fine.</p>
      <p class="small neg" id="perr" role="alert"></p><button class="btn primary">Register</button></form>
    ${cfg.token ? "" : `<p class="small muted">Duels played here stay on this device until you send them from My results. ${OWNER} can <a href="#/settings">connect this device</a> to save them automatically, by pasting the GitHub token in Settings.</p>`}</div>`;
  const go = async n => {
    if (accounts.has(n.toLowerCase())) return asPlayer(n);   // a player with an account: be them, with their view
    setPlayer(n); await applyCrate().catch(() => {}); toast(`Playing as ${n}`); location.hash = next; };
  $$("[data-p]", app).forEach(b => b.onclick = () => go(b.dataset.p));
  $("#reg").onsubmit = async e => {
    e.preventDefault();
    const n = cleanName($("#pname").value), err = t => { $("#perr").textContent = t; };
    if (!validName(n)) return err("Use 2 to 20 letters or numbers.");
    const known = list.find(x => sameName(x, n));
    if (known && !confirm(`${known} is already registered. Is that you?`)) return err("Choose another name.");
    const name = known || n;
    LS.set("playersHere", JSON.stringify([...new Set([...lsJSON("playersHere", []), name])]));
    savePlayer(name).catch(() => {}); // not saved now: the first duel brings the name along
    go(name);
  };
};

// ---- results of players without a token, sent to the owner as a link
const LINK_KEYS = ["id", "at", "me", "ai", "r", "first", "turns", "why", "rules", "list", "agent", "helped", "match", "game"];
const b64url = bytes => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
async function resultsLink(name, duels) {
  const raw = new TextEncoder().encode(JSON.stringify([name, ...duels.map(x => LINK_KEYS.map(k => x[k] ?? 0))]));
  const pack = window.CompressionStream ? "z" + b64url(await pipe(raw, new CompressionStream("deflate-raw"))) : "j" + b64url(raw);
  return location.origin + location.pathname + "#/import/" + pack;
}
// Only what a duel can contain gets through: the link comes from outside.
async function readResultsLink(pack) {
  if (pack.length > 60000) throw new Error("too long");
  const bytes = unb64url(pack.slice(1)), raw = pack[0] === "z" ? await pipe(bytes, new DecompressionStream("deflate-raw")) : bytes;
  if (raw.length > 1e6) throw new Error("too long");
  const [who, ...rows] = JSON.parse(new TextDecoder().decode(raw)), name = cleanName(who);
  if (!validName(name)) throw new Error("name");
  const word = s => typeof s === "string" && /^[a-z0-9._-]{1,60}$/i.test(s), duels = [];
  for (const row of rows.slice(0, 300)) {
    const x = Object.fromEntries(LINK_KEYS.map((k, i) => [k, row[i]])), at = new Date(x.at);
    if (!/^[a-z0-9]{8,24}$/.test(x.id) || isNaN(at) || !word(x.me) || !word(x.ai) || !["w", "l", "d"].includes(x.r)) continue;
    duels.push({ id: x.id, full: true, at: at.toISOString(), me: x.me, ai: x.ai, r: x.r, first: !!x.first, turns: Math.max(0, Math.min(999, x.turns | 0)), why: String(x.why || "").slice(0, 60),
      rules: word(x.rules) ? x.rules : "", list: word(x.list) ? x.list : "", ...(x.agent === "think" ? { agent: "think" } : {}), ...(x.helped > 0 ? { helped: Math.min(999, x.helped | 0) } : {}), ...(x.game > 0 && word(x.match) ? { match: x.match, game: Math.min(99, x.game | 0) } : {}), p: name });
  }
  return { name, duels };
}
pages.import = async (app, pack) => {
  let got;
  try { got = await readResultsLink(pack); } catch { app.innerHTML = '<div class="notice err">This results link is damaged or incomplete. Ask for a new one.</div>'; return; }
  await Promise.all([loadCards(), loadDecks()]);
  const have = new Set((await loadAllDuels(true)).map(x => x.id)), known = await loadPlayers(), fresh = got.duels.filter(x => !have.has(x.id));
  const name = known.find(x => sameName(x, got.name)) || got.name; for (const x of fresh) if (name === OWNER) delete x.p; else x.p = name;
  app.innerHTML = `<div class="who1"><h1>Results from ${esc(name)}</h1><div class="panel">${!cfg.token ? `<p>These results can only be added on a device of ${OWNER} that is connected to GitHub. Open this link there.</p>`
    : !fresh.length ? `<p>You already have all ${got.duels.length} duels of this link.</p><a class="btn" href="#/players">Players</a>`
    : `<p><b>${fresh.length} new duel${fresh.length > 1 ? "s" : ""}</b>: ${score(tally(fresh))} against the computer${known.some(x => sameName(x, name)) ? "" : `. ${esc(name)} is a new player`}.</p><div class="row"><button class="btn primary" id="iadd">Add to ${esc(name)}'s results</button><a class="btn" href="#/players">Not now</a></div>`}</div></div>`;
  if ($("#iadd")) $("#iadd").onclick = async e => {
    e.target.disabled = true;
    LS.set("duelsPending", JSON.stringify([...lsJSON("duelsPending", []), ...fresh]));
    toast(await syncDuels() ? `${fresh.length} duel${fresh.length > 1 ? "s" : ""} of ${name} added` : "Kept on this device; it will be sent to GitHub later");
    updateConn(); location.hash = "#/record?player=" + encodeURIComponent(name);
  };
};
async function sendResults(name) {
  const duels = (await loadDuels(name)).filter(x => lsJSON("duelsPending", []).some(o => o.id === x.id)).slice(0, 200);
  const url = await resultsLink(name, duels), text = `My YGOsim results (${duels.length} duel${duels.length > 1 ? "s" : ""})`;
  if (navigator.share) { try { await navigator.share({ title: text, text, url }); return; } catch (e) { if (e.name === "AbortError") return; } }
  try { await navigator.clipboard.writeText(url); toast(`Link copied: paste it in a message to ${OWNER}`); } catch { prompt(`Send this link to ${OWNER}:`, url); }
}
const roundName = (left, short) => left === 1 ? "Final" : left === 2 ? (short ? "Semis" : "Semi-finals") : left === 4 ? (short ? "Quarters" : "Quarter-finals") : short ? "Last " + 2 * left : "Round of " + 2 * left;
const placeText = s => s.reached >= s.rounds ? "Winner" : s.reached === s.rounds - 1 ? "Finalist" : "Out in the " + roundName(2 ** (s.rounds - 1 - s.reached)).toLowerCase().replace(/s$/, "");
const cup = (place, rounds) => `<span class="tcup ${place >= rounds ? "gold" : place === rounds - 1 ? "silver" : place === rounds - 2 && rounds > 2 ? "bronze" : "none"}">${ico("meta")}</span>`;
// Every finished tournament: { id, at, who, rounds, players: [[name, deck, you]], m: rounds of [a, b, "a"|"b", winsA, winsB], champion, reached }.
// The files in results/tournaments and the ones still waiting on this device, latest first.
async function loadTournaments() {
  const all = new Map();
  try {
    const files = (await listDir("results/tournaments")).filter(f => f.name.endsWith(".json")).slice(-300);
    for (const s of await Promise.all(files.map(f => getJSON(f.path).catch(() => null)))) if (s && s.id) all.set(s.id, s);
  } catch {}
  const names = new Set([player() || OWNER, OWNER, ...lsJSON("playersHere", [])]);
  for (const n of names) for (const s of lsJSON("tournaments." + n, [])) all.set(s.id, s);
  return [...all.values()].sort((a, b) => b.at.localeCompare(a.at));
}
// what a player did in their tournaments
function tourStats(list) {
  const r = { n: list.length, won: 0, final: 0, mw: 0, ml: 0, gw: 0, gl: 0 };
  for (const s of list) {
    if (s.reached >= s.rounds) r.won++; if (s.reached >= s.rounds - 1) r.final++;
    const me = s.players.findIndex(p => p[2]);
    for (const [a, b, win, wa, wb] of s.m.flat()) { if (a !== me && b !== me) continue; const x = a === me ? "a" : "b"; win === x ? r.mw++ : r.ml++; r.gw += x === "a" ? wa : wb; r.gl += x === "a" ? wb : wa; }
  }
  return r;
}
function tourPanel(list, title) {
  const r = tourStats(list), box = (b, l, c = "") => `<div class="jstat"><b class="${c}">${b}</b><span>${l}</span></div>`;
  const row = s => { const y = s.players.find(p => p[2]); return `<a class="jrow" href="#/play/tournament?t=${encodeURIComponent(s.id)}">${cup(s.reached, s.rounds)}<div class="grow"><b>${placeText(s)}</b><div class="small muted">${esc(y ? deckFull(y[1]) : "")} · ${s.players.length} players · ${new Date(s.at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</div></div></a>`; };
  return `<div class="panel section"><div class="row spread"><h2>${title}</h2><span class="small muted">${r.n} played</span></div>
    <div class="jstats tstats four">${box(r.won, "won", "tg")}${box(r.final, r.final === 1 ? "final" : "finals")}${box(`${r.mw}–${r.ml}`, "matches")}${box(`${r.gw}–${r.gl}`, "games")}</div>
    <div class="tlist">${list.slice(0, 5).map(row).join("")}${list.length > 5 ? `<details><summary class="small">${list.length - 5} older</summary>${list.slice(5).map(row).join("")}</details>` : ""}</div></div>`;
}
// The players side by side
pages.players = async (app) => {
  await Promise.all([loadCards(), loadDecks()]);
  await loadFaces().catch(() => {});
  const everyone = await loadAllDuels(), all = groupBy(everyone, playerOf), now = player(), made = groupBy(allDecks().filter(d => d.creator && !d.archived), d => d.creator), tours = groupBy(await loadTournaments().catch(() => []), s => s.who);
  const names = [...new Set([...(await loadPlayers()), ...made.keys()])];   // players, and whoever made decks (Claude too)
  const rows = names.map(n => { const v = n === "Claude" ? claudeDuels(everyone) : all.get(n) || [], decks = [...groupBy(v, x => x.me)].sort((a, b) => b[1].length - a[1].length); return { n, v, t: tally(v), deck: decks[0] && decks[0][0], made: (made.get(n) || []).length, tour: tourStats(tours.get(n) || []) }; })
    .sort((a, b) => (b.t.n > 0) - (a.t.n > 0) || (b.t.rate ?? 0) - (a.t.rate ?? 0) || b.t.n - a.t.n || b.made - a.made);
  app.innerHTML = `${playTabs("players")}
    <div class="panel"><table class="compact"><thead><tr><th>Player</th><th class="num hidem">Duels</th><th class="num" title="Wins – the computer's wins">Won–lost</th><th class="num">Win rate</th><th class="num" title="Tournaments won / played">${ico("meta")}<span class="hidem"> Tournaments</span></th><th class="num" title="Decks they made">Decks<span class="hidem"> made</span></th><th class="hidem">Most played</th><th class="hidem">Last duels</th></tr></thead><tbody>
    ${rows.map(r => `<tr class="link" data-n="${esc(r.n)}"><td><span class="pwho">${playerPic(r.n)}<b>${esc(r.n)}</b>${r.n === now ? ' <span class="tag">you</span>' : ""}</span></td><td class="num hidem">${r.t.n}</td><td class="num">${r.t.n ? score(r.t) : "–"}</td><td class="num">${r.t.n ? ratePill(r.t.rate) : "–"}</td><td class="num">${r.tour.n ? `${r.tour.won ? `<b class="tg">${r.tour.won}</b>` : 0} of ${r.tour.n}` : "–"}</td><td class="num">${r.made || "–"}</td><td class="hidem">${r.deck ? deckName(r.deck) : ""}</td><td class="hidem">${dots(r.v.slice(0, 5))}</td></tr>`).join("")}</tbody></table>
    <p class="small muted">Everybody's duels against the computer, tournaments won, and the decks each one made. Tap a player for the details.</p></div>`;
  $$("tr.link", app).forEach(tr => tr.onclick = () => location.hash = "#/record?player=" + encodeURIComponent(tr.dataset.n));
};
// ------------------------------------------------------------------ jobs: what runs on GitHub, what is planned
const wfOf = x => (x.path || "").split("/").pop();
// a page's status block: what matters now on this page (title, one sentence), its actions, and a few numbers on the side
const heroHtml = ({ cls = "", title, text = "", acts = "", side = [], art = "" }) => `<div class="hero ${cls}">${art}<div class="grow"><h2>${title}</h2>${text ? `<p>${text}</p>` : ""}${acts ? `<div class="acts">${acts}</div>` : ""}</div>${side.length ? `<div class="side">${side.map(([b, t]) => `<div><b>${b}</b><span>${t}</span></div>`).join("")}</div>` : ""}</div>`;
// A player's emblem: an original little badge (a shape on a colour), always the same for a name. n: index in a list (a tournament's
// players) gives everyone a different one; without it the name decides.
const EMBLEM_SHAPES = [
  '<path d="M12 3l7 9-7 9-7-9z"/>',                                                       // diamond
  '<path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.5 6.6 19.5l1.2-6-4.5-4.2 6.1-.7z"/>', // star
  '<path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z"/>',                                         // hexagon
  '<path d="M15.5 3.5A9 9 0 1 0 20.5 15 7 7 0 0 1 15.5 3.5z"/>',                             // crescent
  '<path d="M13.5 2 5 13.5h6L9.5 22 19 10h-6z"/>',                                          // bolt
  '<path d="M12 2c1 4 6 6 6 12a6 6 0 0 1-12 0c0-3 2-4.5 2.5-7 1 1.5 1.5 2.5 1.5 4 2-2 2.5-5 2-9z"/>', // flame
  '<path d="M12 2.5 19.5 5v6.5c0 4.6-3.2 8.3-7.5 10-4.3-1.7-7.5-5.4-7.5-10V5z"/>',           // shield
  '<path d="M3.5 8 8 11.5 12 5l4 6.5L20.5 8 19 18H5z"/>',                                   // crown
  '<path d="M12 2.5c3 4.5 7 7.6 7 12a7 7 0 0 1-14 0c0-4.4 4-7.5 7-12z"/>',                  // drop
  '<path d="M12 2l2.2 7.8L22 12l-7.8 2.2L12 22l-2.2-7.8L2 12l7.8-2.2z"/>',                  // spark
  '<path d="M4 20C4 10 10 4 20 4c0 10-6 16-16 16z"/>',                                       // leaf
  '<path d="M12 3.5 21 19.5H3z"/>',                                                         // triangle
  '<circle cx="12" cy="12" r="4.2"/><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4M4.6 4.6l2.8 2.8M16.6 16.6l2.8 2.8M4.6 19.4l2.8-2.8M16.6 7.4l2.8-2.8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>', // sun
  '<path d="M3 12a9 9 0 0 1 18 0zM3 14h18a9 9 0 0 1-18 0z" opacity=".9"/>',                 // split orb
];
const EMBLEM_COLORS = ["#3b6fd8", "#2e9a6a", "#c2563a", "#8a4fc9", "#c99318", "#1f8fa6", "#c74b7f", "#5a6b85", "#6f8f2a", "#3a4cb0"];
const emblem = (name, n = null, cls = "") => {
  let h = 2166136261; for (const ch of String(name || "").toLowerCase()) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  const k = n === null ? h : n * 3, sh = EMBLEM_SHAPES[k % EMBLEM_SHAPES.length], c = EMBLEM_COLORS[(n === null ? h >>> 8 : n * 7) % EMBLEM_COLORS.length];
  return `<span class="emb ${cls}" style="--ec:${c}" title="${esc(name || "")}"><svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">${sh}</svg></span>`;
};
// A player's picture: the image of the deck they played most, all its versions together (the latest one when equal); the emblem until they have played.
// The card is remembered on the device, so the picture is there at once and offline.
const playerPic = (name, cls = "") => {
  const id = +(lsJSON("faces", {})[String(name || "").toLowerCase()] || 0), e = emblem(name, null, "face " + cls);
  return id ? e.replace("</span>", `<img src="${artImg(id)}" alt="" onerror="this.remove()"></span>`) : e;
};
async function loadFaces() {
  await Promise.all([loadCards(), loadDecks()]);
  const faces = {};
  for (const [who, duels] of groupBy(await loadAllDuels(), playerOf)) {
    const last = v => v.reduce((m, x) => x.at > m ? x.at : m, "");
    const best = [...groupBy(duels.filter(x => deckByName(x.me)), x => famKey(deckByName(x.me)))].sort((a, b) => b[1].length - a[1].length || last(b[1]).localeCompare(last(a[1])))[0];
    if (best) faces[who.toLowerCase()] = famCover(deckByName(best[1][0].me));
  }
  // Claude: the deck it played most against players, else its main deck
  const cd = claudeDuels(await loadAllDuels()).filter(x => deckByName(x.me));
  const cbest = [...groupBy(cd, x => x.me)].sort((a, b) => b[1].length - a[1].length)[0];
  const cmain = cbest ? deckByName(cbest[0]) : deckByName((((await fetch("claude.json").then(r => r.json()).catch(() => ({}))) || {}).crate || ["infernoid"])[0]);
  if (cmain) faces.claude = famCover(cmain);
  const text = JSON.stringify(faces); if (text !== LS.get("faces", "")) { LS.set("faces", text); updateConn(); }
}
const ico = (n, cls = "") => `<svg class="ico ${cls}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const HEAVY_JOBS = ["fight.yml", "deck-search.yml", "train.yml", "combos.yml", "bench.yml", "exam.yml"];
const strip = (t, re) => (t || "").replace(re, "").replace(/ · \d+ min$/, "").replace(/ · \d+ × \d+ min$/, "");
// every GitHub workflow in plain words: icon, colour, name
const JOBS = {
  "self-play.yml": { ic: ico("loop"), c: "learn", name: (x, g) => g ? `Learning · generation ${g}` : "Learning · one generation" },
  "loop-wait.yml": { ic: ico("pause"), c: "wait", name: () => "Learning paused, waiting" },
  "fight.yml": { ic: ico("swords"), c: "test", name: x => "Meta test · " + strip(x.display_title, /^(Test|Fight): /) },
  "surprises.yml": { ic: ico("brain"), c: "test", name: x => /learn/.test(x.display_title || "") ? "Learning from mistakes, a test" : "Collecting mistakes, beside the learning" },
  "tiers.yml": { ic: ico("meta"), c: "test", name: () => "Tier list, beside the learning" },
  "train.yml": { ic: ico("brain"), c: "train", name: x => "Training " + strip(x.display_title, /^Train: /) },
  "deck-search.yml": { ic: ico("search"), c: "test", name: x => "Deck search · " + strip(x.display_title, /^Deck search: /).replace(/ \(.*$/, "") },
  "combos.yml": { ic: ico("book"), c: "test", name: () => "Combos and weaknesses" },
  "bench.yml": { ic: ico("ruler"), c: "test", name: () => "Benchmark" },
  "exam.yml": { ic: ico("exam"), c: "test", name: () => "Strength exam" },
  "auto-train.yml": { ic: ico("brain"), c: "train", name: () => "Automatic training" },
  "night.yml": { ic: ico("moon"), c: "site", name: () => "Backup check" },
  "pages.yml": { ic: ico("globe"), c: "site", name: () => "Updating the site" },
  "web-engine.yml": { ic: ico("cog"), c: "site", name: () => "Updating the browser engine" },
  "convert-decks.yml": { ic: ico("files"), c: "site", name: () => "Converting deck lists" },
};
const jobOf = x => JOBS[wfOf(x)] || { ic: ico("cog"), c: "site", name: () => x.display_title || x.name };
const mins = (a, b = Date.now()) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));
const span = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? " " + String(m % 60).padStart(2, "0") : ""}`;

// The rating of the last generations, and the latest contest between the ways of learning (section Progress)
function generationsPanel(H) {
  if (!H.length) return ""; const last = H[H.length - 1];
    const NAMES = { "self-play": ["Self-play", "machines playing themselves"], together: ["All together", "every machine averaged"], lessons: ["With lessons", "all, plus the lessons"], lines: ["Full turns", "self-play, plus good full turns"], surprises: ["Bad surprises", "self-play, plus corrections after bad surprises"] };
      // the rating of every generation, measured in matches against fixed older versions (scripts/yardstick.py, since 31 Dec 2026)
      const R = H.filter(e => e.strength).slice(-30); let chart = "";
      if (R.length > 2) {
        const ys = R.map(e => e.rating), lo = Math.min(...ys) - 5, hi = Math.max(...ys) + 5, W = 600, HH = 150, X = i => 10 + i * (W - 20) / (R.length - 1), Y = v => HH - 12 - (v - lo) / Math.max(1, hi - lo) * (HH - 24);
        const dot = (e, i, c, w) => `<line x1="${X(i).toFixed(1)}" x2="${X(i).toFixed(1)}" y1="${Y(e.rating).toFixed(1)}" y2="${Y(e.rating).toFixed(1)}" stroke="${c}" stroke-width="${w}" stroke-linecap="round" vector-effect="non-scaling-stroke"><title>Generation ${e.generation}: rating ${Math.round(e.rating)} ±${Math.round(e.strength.pm)}${e.published ? " · better version" : e.discarded ? " · not kept" : ""}</title></line>`;
        chart = `<div class="gchart"><div class="small muted gcap">Rating of each generation (±${Math.round(R[R.length - 1].strength.pm)}) · <span class="gdot"></span> better version · <span class="gdot bad"></span> not kept</div>
        <svg viewBox="0 0 ${W} ${HH}" class="jchart" preserveAspectRatio="none" role="img" aria-label="Rating per generation">
          <line x1="0" x2="${W}" y1="${Y(hi - 5)}" y2="${Y(hi - 5)}" class="grid"/><line x1="0" x2="${W}" y1="${Y(lo + 5)}" y2="${Y(lo + 5)}" class="grid"/>
          <polyline points="${R.map((e, i) => `${X(i).toFixed(1)},${Y(e.rating).toFixed(1)}`).join(" ")}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
          ${R.map((e, i) => e.published ? dot(e, i, "var(--good)", 11) : e.discarded ? dot(e, i, "var(--bad)", 7) : "").join("")}
        </svg><div class="row spread small muted"><span>gen ${R[0].generation}</span><span>${Math.round(lo + 5)} – ${Math.round(hi - 5)}</span><span>gen ${last.generation}</span></div></div>`;
      }
      const C = H.filter(e => e.candidates), lc = C[C.length - 1];
      let contest = "";
      if (lc) {
        const tally = {}; for (const e of C) { const k = NAMES[e.chosen] ? e.chosen : "way"; tally[k] = (tally[k] || 0) + 1; }
        const vals = Object.values(lc.candidates), clo = Math.min(.44, ...vals) - .01, chi = Math.max(.56, ...vals) + .01, CX = v => (100 * (v - clo) / (chi - clo)).toFixed(1);
        const res = lc.held_back ? ["", "better, but not published: it lost too much with unknown cards"] : lc.published ? ["good", "better: players use it now"] : lc.discarded ? ["bad", "weaker: the next one starts again from the best"] : ["", "as good, not clearly better: learning goes on from it"];
        const hunt = lc.exploiters ? Math.max(...Object.values(lc.exploiters)) : null;
        contest = `<div class="gcontest"><div class="small muted gcap">Generation ${lc.generation} · ${ago(new Date(lc.time.replace(" ", "T") + "Z"))} · ways of learning against the best</div>
          <div class="cbars" style="--mid:${CX(.5)}%">${Object.entries(lc.candidates).map(([k, v]) => `<div class="cbar ${k === lc.chosen ? "on" : ""}" title="${(NAMES[k] || ["", ""])[1]}"><span class="cname"><b>${esc((NAMES[k] || [k.replace(/^way (.)/, (m, c) => c.toUpperCase()).replace(/-/g, " ")])[0])}</b></span><span class="ctrack"><i style="width:${CX(v)}%"></i></span><b class="cval">${pct(v, 0)}</b></div>`).join("")}</div>
          <div class="cres ${res[0]}"><b>${pct(lc.vs_published, 1)}</b> against the best on more games: ${res[1]}.</div>
          <div class="gfacts small muted">${lc.strength ? `<span>rating <b>${Math.round(lc.rating)}</b> ±${Math.round(lc.strength.pm)}</span>` : ""}${hunt != null ? `<span><b>${pct(hunt, 0)}</b> weakness hunter</span>` : ""}</div>
          <div class="ctally small muted">Chosen so far: ${Object.keys(NAMES).map(k => `<span>${NAMES[k][0]} <b>${tally[k] || 0}</b></span>`).join("")}${tally.way ? `<span>One setting <b>${tally.way}</b></span>` : ""}</div>
          ${lc.way_change ? `<div class="small muted">New learning setting tried: ${esc(lc.way_change)}</div>` : ""}</div>`;
      }
      return `<div class="panel section"><h2>Generations</h2><div class="ggrid">${chart}${contest}</div></div>`;
}
// ---- The Computer page has three sections, each its own address and each loading only what it shows
const CPU_TABS = [["computer", "Now", "computer"], ["stats", "Progress", "chart"], ["ideas", "Ideas and tests", "bulb"]];
const cpuTabs = on => `<nav class="ctabs" aria-label="Computer">${CPU_TABS.map(([k, t, i]) => `<a href="#/${k}" ${k === on ? 'class="on" aria-current="page"' : ""}>${ico(i)}<span>${t}</span></a>`).join("")}</nav>`;
// The learning history without the bulky parts (now.json of branch learned-player, written by scripts/selfplay.py). It shows what this
// device knew last time at once, and calls draw again when there is something newer.
const slimHistory = H => ({
  games: H.reduce((a, e) => a + Object.values(e.played || {}).reduce((b, v) => b + (v.games || 0), 0), 0), decks: (H[H.length - 1] || {}).decks || {},
  history: H.map(({ decks, played, ways, unknown, ...e }) => unknown ? { ...e, unknown: { self: unknown.self, fixed: unknown.fixed, reserved: unknown.reserved } } : e) });
async function cpuNow(draw) {
  const old = lsJSON("cpuNow", null); if (old && old.history) draw(old, true);
  const at = n => fetch(`${cfg.raw}/${cfg.owner}/${cfg.repo}/learned-player/${n}`, { cache: "no-store" }).then(x => x.ok ? x.json() : null).catch(() => null);
  const small = await at("now.json"), big = small ? null : await at("history.json"), now = small || (Array.isArray(big) ? slimHistory(big) : null);
  if (now) { LS.set("cpuNow", JSON.stringify(now)); draw(now, false); } else if (!old) draw({ history: [], decks: {}, games: 0 }, false);
  return now || old;
}
pages.jobs = async (app) => {
  app.innerHTML = `${cpuTabs("computer")}<div id="jhero" class="panel chero2"><div class="ch1"><b class="chg muted">…</b></div><div class="ch3"><span class="jdot"></span><b>Checking the machines…</b></div></div>
    <div id="jwork"></div><div id="jlearn"></div><div id="jother"></div><div class="panel jtabs"><div class="tabs" role="tablist"><a href="javascript:void 0" data-jt="next" class="on">What comes next</a><a href="javascript:void 0" data-jt="recent">Done recently</a></div><div class="jbody"><div id="jnext"></div><div id="jrecent" hidden></div></div></div>`;
  let lcfg = lsJSON("cpuCfg", {}), GEN = +lcfg.minutes || 30; const MERGE = 15;
  const readCfg = () => getFile("learning.json").then(f => { if (f) { lcfg = JSON.parse(f.text); GEN = +lcfg.minutes || 30; LS.set("cpuCfg", f.text); } }).catch(() => {}), getCfg = readCfg().then(() => Store.refreshing && Store.refreshing.then(readCfg));
  let noWin = !lcfg.heavy_window; const win = lcfg.heavy_window || { weekday: 6, start_utc: 7, end_utc: 19 };
  const inWindow = (d = new Date()) => !noWin && ((d.getUTCDay() + 6) % 7) === +win.weekday && d.getUTCHours() >= +win.start_utc && d.getUTCHours() < +win.end_utc;
  const nextWindow = () => { if (noWin) return null; const d = new Date(); for (let i = 0; i < 8; i++) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + i, +win.start_utc)); if (((x.getUTCDay() + 6) % 7) === +win.weekday && (i > 0 || d.getUTCHours() < +win.end_utc)) return x; } return null; };
  const hm = d => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const day = d => d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
  $$("[data-jt]", app).forEach(a => a.onclick = () => {
    $$("[data-jt]", app).forEach(x => x.classList.toggle("on", x === a));
    $("#jnext").hidden = a.dataset.jt !== "next"; $("#jrecent").hidden = a.dataset.jt !== "recent";
  });
  // ---- the machines: how many work, and what you can give them to do
  let saving = false;
  const work = (active, jobsOf, loop, heavy, waits) => {
    const el = $("#jwork"); if (!el || saving) return;
    work.again = () => work(active, jobsOf, loop, heavy, waits);
    const busy = [...jobsOf.values()].flat().filter(j => j.status === "in_progress").length, now = roleCount(lcfg.roles) || +lcfg.workers || 12;
    const test = heavy.length > 0;
    const b = (id, icon, text, time, off) => `<button class="btn sm" id="${id}" ${off ? `disabled title="One test at a time"` : ""}>${ico(icon)} ${text}${time ? ` <small>${time}</small>` : ""}</button>`;
    // who has the machines: one coloured piece per kind of job, the rest is free
    const shares = active.map(x => ({ x, n: (jobsOf.get(x.id) || []).filter(q => q.status === "in_progress").length })).filter(q => q.n);
    const kindOf = x => x === loop ? ["learn", "learning"] : heavy.includes(x) ? ["test", esc(jobOf(x).name(x))] : ["site", esc(jobOf(x).name(x))];
    el.innerHTML = `<div class="panel section jwork"><div class="jwh"><h2>Machines</h2><span class="small muted"><b>${busy}</b>/${MACHINES}</span>
        <div class="seg" id="jw" role="group" aria-label="Machines for learning" title="Machines for learning, from the next generation">${ico("loop")}${[6, 12, 17].map(n => `<button type="button" data-w="${n}" aria-pressed="${n === now}">${n}</button>`).join("")}</div></div>
      <div class="mbar" role="img" aria-label="${busy} of about ${MACHINES} machines busy">${shares.map(q => `<i class="${kindOf(q.x)[0]}" style="flex:${q.n}"></i>`).join("")}${busy < MACHINES ? `<i style="flex:${MACHINES - busy}"></i>` : ""}</div>
      <div class="mleg small muted">${shares.map(q => `<span><i class="${kindOf(q.x)[0]}"></i><b>${q.n}</b> ${kindOf(q.x)[1]}</span>`).join("")}${busy < MACHINES ? `<span><i></i><b>${MACHINES - busy}</b> free</span>` : ""}</div>
      <div class="btnrow">${!loop && !waits && !heavy.length ? b("jstart", "run", "Learn", "") : ""}${b("jtiers", "meta", "Update tiers", "1 h", active.some(x => wfOf(x) === "tiers.yml"))}${b("jexam", "exam", "Exam", "90 min", test)}</div></div>`;
    $$("#jw button").forEach(x => x.onclick = async () => {
      const n = +x.dataset.w; if (n === now || needToken()) return;
      saving = true; $$("#jw button").forEach(y => { y.disabled = true; y.setAttribute("aria-pressed", y === x); });
      try {
        await repoTree(true); const f = await getFile("learning.json"), c = JSON.parse(f.text); c.workers = n; c.roles = rolesFor(n);
        await putFile("learning.json", JSON.stringify(c, null, 2) + "\n", `Learning on ${n} machines`, f.sha); lcfg = c; toast(`Learning uses ${n} machines from the next generation`);
      } catch (e) { toast("Not saved: " + e.message, true); }
      saving = false; work.again();
    });
    const start = (id, question, go) => { const x = $("#" + id); if (x) x.onclick = async () => {
      if (needToken() || (question && !confirm(question))) return;
      saving = true; $$("#jwork .btnrow .btn").forEach(y => { y.disabled = true; });
      try { await go(); toast("Started. The machines need a minute to appear here."); } catch (e) { toast("Could not start: " + e.message, true); }
      setTimeout(() => { saving = false; if (location.hash.startsWith("#/jobs")) poll(draw); }, 6000); }; };
    const meta = inputs => startTest({ games: "100", agent: "search", brains: "true", rules: rulesOf(null), seed: String(Math.floor(Math.random() * 100000)), ...inputs });
    start("jstart", "", () => dispatch("self-play.yml", { generations: String(lcfg.generations_per_run || 12), minutes: String(GEN), workers: String(now), roles: lcfg.roles || "" }));
    start("jtiers", "", startTiers);
    start("jexam", "Start the strength exam? Learning waits until it's done.", () => dispatch("exam.yml", { games: "8" }));
  };
  // Everything arrives by itself (history, running jobs, their machines) and is painted at once; the first paint uses what this device saw last.
  const S = { runs: null, jobs: new Map(), now: null, fresh: false };
  const KEEP = ["id", "path", "status", "conclusion", "display_title", "name", "created_at", "run_started_at", "updated_at", "html_url"];
  const draw = async () => {
    if (!$("#jhero")) return false;
    const first = !S.now;
    if (first) { const o = lsJSON("cpuRuns", null); if (o && Date.now() - o.at < 6 * 36e5) { S.runs = o.runs; S.jobs = new Map(o.jobs); } }
    const later = [cpuNow(n => { S.now = n; paint(); }), getCfg.then(() => { noWin = !lcfg.heavy_window; paint(); }),
      gh(repoPath("/actions/runs?per_page=30")).then(async r => {
        const runs = r.workflow_runs.map(x => Object.fromEntries(KEEP.map(k => [k, x[k]]))), act = runs.filter(x => x.status !== "completed" && wfOf(x) !== "night.yml");
        S.runs = runs; if (first && !act.some(x => !S.jobs.has(x.id))) { S.fresh = true; paint(); }
        await Promise.all(act.map(x => runJobs(x.id).then(j => S.jobs.set(x.id, j.map(({ name, status, conclusion, started_at }) => ({ name, status, conclusion, started_at })))).catch(() => {})));
        S.fresh = true; paint(); LS.set("cpuRuns", JSON.stringify({ at: Date.now(), runs, jobs: act.filter(x => S.jobs.has(x.id)).map(x => [x.id, S.jobs.get(x.id)]) }));
      }).catch(() => { S.runs = S.runs || []; S.fresh = true; paint(); })];
    await Promise.all(later);
    return !!$("#jhero");
  };
  const paint = () => {
    if (!$("#jhero") || !S.now) return;
    const runs = S.runs || [], H = S.now.history, last = H[H.length - 1] ? { ...H[H.length - 1], decks: S.now.decks } : null;
    const active = runs.filter(x => x.status !== "completed" && wfOf(x) !== "night.yml");
    const jobsOf = new Map(active.map(x => [x.id, S.jobs.get(x.id) || []]));
    const loop = active.find(x => wfOf(x) === "self-play.yml"), waits = active.find(x => wfOf(x) === "loop-wait.yml");
    const heavy = active.filter(x => HEAVY_JOBS.includes(wfOf(x))), gen = last ? last.generation + 1 : null;
    // ---- the big status
    let cls, title, text, prog = "";
    if (loop) {
      const js = jobsOf.get(loop.id) || [], players = js.filter(j => j.name !== "plan" && j.name !== "merge");
      const playing = players.filter(j => j.status === "in_progress").length, queued = players.filter(j => j.status !== "completed" && j.status !== "in_progress").length;
      const merge = js.find(j => j.name === "merge"), merging = merge && merge.status === "in_progress";
      // each machine plays GEN minutes from its own start; the generation ends ~MERGE minutes after the last one
      const runningLeft = players.filter(j => j.status === "in_progress" && j.started_at).map(j => Math.max(0, GEN + 2 - mins(j.started_at)));
      const total = GEN + MERGE + 3, leftNow = merging ? Math.max(2, MERGE - mins(merge.started_at)) : (runningLeft.length ? Math.max(...runningLeft) : GEN) + MERGE, el = total - leftNow;
      cls = "on"; title = `Learning · generation ${gen ?? ""}`;
      text = merging ? ""
        : playing || queued ? queued ? `${queued} machine${queued === 1 ? "" : "s"} waiting for GitHub.` : ""
        : "Getting the machines ready.";
      prog = `<div class="jbar"><i style="width:${Math.max(3, Math.min(100, Math.round(100 * el / total)))}%"></i></div><div class="small muted">${merging ? "measuring" : "playing"}${queued && !merging ? "" : ` · ~${span(Math.max(1, leftNow))} left`}</div>`;
    } else if (inWindow()) { cls = "pause"; title = "Sunday break"; text = "Updating the meta; learning resumes after."; }
    else if (heavy.length) { cls = "pause"; title = "Paused for your job"; text = `${heavy.map(x => `<b>${esc(jobOf(x).name(x))}</b>`).join(", ")} first; learning resumes after.`; }
    else if (waits) { cls = "pause"; title = "About to start again"; text = ""; }
    else if (!S.fresh) { cls = ""; title = "Checking the machines…"; text = ""; }
    else { cls = "off"; title = "Not running"; text = "It restarts by itself."; }
    work(active, jobsOf, loop, heavy, waits);
    // ---- the computer you face (the best version, on the site) and the training beside it
    const pubs = H.filter(e => e.published), best = pubs[pubs.length - 1], when = e => new Date(e.time.replace(" ", "T") + "Z");
    let rating = null; for (const e of H) if (e.published && e.rating) rating = e.rating;
    const unkR = H.filter(e => e.unknown && e.unknown.reserved).slice(-5), unkBest = unkR.length ? unkR.reduce((a, e) => a + e.unknown.reserved.self, 0) / unkR.length : null;
    $("#jhero").className = "panel chero2 " + cls;
    $("#jhero").innerHTML = `${best ? `<div class="ch1"><b class="chg">Generation ${best.generation}</b><span class="small muted">you play against this one · ${ago(when(best))}</span></div>
      <div class="ch2 small muted">${rating ? `<span><b>${Math.round(rating)}</b> rating</span>` : ""}<span><b>${pubs.length}</b> better versions</span>${unkBest != null ? `<span title="How often it wins with a deck whose cards it doesn’t know, against itself knowing them (test decks kept out of the practice, last 5 generations). 50% = no loss"><b>${pct(unkBest, 0)}</b> with unknown cards</span>` : ""}</div>` : ""}
      <div class="ch3"><span class="jdot"></span><b>${title}</b>${text ? `<span class="small muted">${text}</span>` : ""}${prog}</div>`;
    // ---- for the other players: how it learns, and a few figures
    if (isMember() && H.length) {
      const games = S.now.games, years = games * 20 / 60 / 24 / 365;
      const dk = Object.entries(last.decks || {}).sort((a, b) => b[1] - a[1]), nm = n => { const d = deckByName(n); return esc(d ? deckTitle(d) : n); };
      $("#jlearn").innerHTML = `<div class="panel section"><h2>How it learns</h2>
        <p>Nobody teaches the computer how to play. It plays millions of duels against itself and against its earlier versions, on GitHub's machines, and learns from what wins.
        Every generation tries a few ways of learning; a new version only replaces the one you face when it clearly beats it, so it can only get stronger.</p>
        <p class="small muted">Claude's computer is different: it plays with what Claude knows about the game instead of what it learned by playing. Choose “Claude” as your opponent to face it.</p>
        <div class="jstats">${games ? `<div class="jstat"><b>${games >= 1e6 ? (games / 1e6).toFixed(1) + "M" : Math.round(games / 1e3) + "k"}</b><span>training duels played</span></div>
          <div class="jstat"><b>${Math.round(years).toLocaleString("en-GB")}</b><span>years of non-stop play for one person</span></div>` : ""}
          ${dk.length ? `<div class="jstat"><b>${nm(dk[0][0])}</b><span>the deck it plays best</span></div><div class="jstat"><b>${nm(dk[dk.length - 1][0])}</b><span>the deck it plays worst</span></div>` : ""}</div></div>`;
    }
    // ---- other jobs running now
    const others = active.filter(x => x !== loop && x !== waits);
    $("#jother").innerHTML = others.length ? `<div class="panel section"><h2>Also running</h2>${others.map(x => {
      const j = jobOf(x), js = jobsOf.get(x.id) || [], done = js.filter(q => q.status === "completed").length, run = js.filter(q => q.status === "in_progress").length;
      return `<div class="jcard ${j.c}"><span class="jic">${j.ic}</span><div class="grow"><b>${esc(j.name(x))}</b><div class="small muted">${x.status === "in_progress" ? "started " + ago(x.run_started_at || x.created_at) : "waiting for machines"}${js.length > 1 ? ` · ${done} of ${js.length} parts done${run ? `, ${run} running` : ""}` : ""}</div>
        ${js.length > 1 ? `<div class="jbar thin"><i style="width:${Math.round(100 * done / js.length)}%"></i></div>` : ""}</div>
        <div class="jact"><a class="link small" href="${esc(x.html_url)}" target="_blank" rel="noopener">details</a>${cfg.token ? `<button class="link small neg" data-cancel="${x.id}">stop</button>` : ""}</div></div>`; }).join("")}</div>` : "";
    // ---- what comes next
    const nw = nextWindow(), steps = [];
    if (loop) steps.push([ico("loop"), "Next generation", "right after this one"]);
    else if (heavy.length || waits) steps.push([ico("loop"), "Learning resumes", "when the machines are free"]);
    steps.push([ico("loop"), "Each generation", `${GEN} min on ${esc(rolesText(lcfg.roles))}, ~${MERGE} min to measure`]);
    if (nw) steps.push([ico("calendar"), inWindow() ? "Sunday break, now" : `Sunday break · ${day(nw)}`, `${hm(nw)}–${hm(new Date(Date.UTC(nw.getUTCFullYear(), nw.getUTCMonth(), nw.getUTCDate(), +win.end_utc)))}: meta update`]);
    $("#jnext").innerHTML = `<ol class="jtime">${steps.map(([ic, t, d]) => `<li><span class="jic">${ic}</span><div><b>${t}</b><div class="small muted">${d}</div></div></li>`).join("")}</ol>`;
    // ---- done recently (site upkeep only when it failed)
    const RES = { success: ["good", "done"], failure: ["bad", "failed"], cancelled: ["grey", "stopped"], skipped: ["grey", "skipped"] };
    const recent = runs.filter(x => x.status === "completed" && wfOf(x) !== "night.yml" && (JOBS[wfOf(x)] || {}).c !== "site" || (x.status === "completed" && x.conclusion === "failure")).slice(0, 12);
    $("#jrecent").innerHTML = `${recent.map(x => { const j = jobOf(x), [c, t] = RES[x.conclusion] || ["grey", x.conclusion || ""];
      return `<a class="jrow" href="${esc(x.html_url)}" target="_blank" rel="noopener"><span class="jic">${j.ic}</span><div class="grow"><b>${esc(j.name(x))}</b><div class="small muted">${ago(x.updated_at)} · took ${span(mins(x.run_started_at || x.created_at, x.updated_at))}</div></div><span class="tag ${c}">${t}</span></a>`; }).join("") || '<p class="muted">Nothing yet.</p>'}`;
    $$("[data-cancel]").forEach(b => b.onclick = async () => {
      if (!confirm("Stop this job?")) return;
      b.disabled = true;
      try { await gh(repoPath(`/actions/runs/${b.dataset.cancel}/cancel`), { method: "POST" }); toast("Stopping…"); setTimeout(draw, 4000); } catch (e) { toast("Could not stop: " + e.message, true); b.disabled = false; }
    });
    return !!cfg.token;
  };
  poll(draw);
};
// what each machine of a generation does (learning.json roles)
const ROLE_WORDS = { surprises: ["machine learning from bad surprises", "machines learning from bad surprises"], lines: ["machine looking for good full turns", "machines looking for good full turns"], expert: ["machine writing lessons", "machines writing lessons"], league: ["machine playing itself and earlier versions", "machines playing themselves and earlier versions"], exploit: ["weakness hunter", "weakness hunters"], practice: ["machine learning to read cards", "machines learning to read cards"], belief: ["machine learning to guess hidden cards", "machines learning to guess hidden cards"] };
const MACHINES = 20; // GitHub runs about this many jobs at a time
const roleCount = r => (r || "").split(",").reduce((s, p) => s + (+p.split(":")[1] || 0), 0);
const rolesFor = n => { const e = Math.round(n / 6); return `league:${n - e - 1},lines:${e},exploit:1`; };
const rolesText = r => (r || "").split(",").map(p => { const [k, n] = p.split(":"); const w = ROLE_WORDS[k.trim()] || [k, k]; return `${+n} ${+n === 1 ? w[0] : w[1]}`; }).filter(x => !x.startsWith("NaN")).join(", ") || "the usual machines";
// ------------------------------------------------------------------ training statistics (#/stats)
// history.json (branch learned-player) has one entry per generation; "played" says what the machines played. Generations from before
// that was recorded are in learning-played.json (recounted from GitHub's logs).
const STAT_ROLES = [["league", "Plays itself and earlier versions"], ["exploit", "Hunts for weaknesses of the best version"], ["belief", "Learns to guess hidden cards"], ["lines", "Looks for good full turns to learn from"], ["surprises", "Learns from moves the opponent punished"], ["expert", "Thinks ahead and writes lessons"], ["practice", "Practises with generated decks, to learn to read cards"]];
const big = n => n >= 1e9 ? (n / 1e9).toFixed(2) + " billion" : n >= 1e6 ? (n / 1e6).toFixed(1) + " million" : Math.round(n).toLocaleString("en-GB");
const short = n => n >= 1e9 ? (n / 1e9).toFixed(1) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e4 ? Math.round(n / 1e3) + "k" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(Math.round(n));
pages.stats = async (app) => {
  app.innerHTML = `${cpuTabs("stats")}<p class="muted">Loading…</p>`;
  // at once with the history this device saw last, then again when there is a newer generation
  const here = () => location.hash.startsWith("#/stats"), KEY = "learned-player-history", ver = H => H.length + "|" + ((H[H.length - 1] || {}).time || "");
  const extra = Promise.all([getFile("learning-played.json").then(f => f && JSON.parse(f.text).generations || {}).catch(() => ({})), loadDecks().catch(() => null),
    fetch("ideas.json" + (BUILD === "dev" ? "" : "?v=" + BUILD)).then(r => r.json()).then(j => j.ideas || []).catch(() => [])]);
  const fresh = fetch(`${cfg.raw}/${cfg.owner}/${cfg.repo}/learned-player/history.json`, { cache: "no-store" }).then(x => { if (!x.ok) throw new Error("The training history could not be read (" + x.status + ")"); return x.text(); });
  fresh.catch(() => {});
  let shown = null; const kept = await blobCacheGet(KEY);
  if (kept) try { const H = JSON.parse(kept), [old, , ideas] = await extra; if (here()) { drawStats(app, H, old, ideas); shown = ver(H); } } catch (e) { console.warn(e); }
  let text; try { text = await fresh; } catch (e) { if (shown) return; throw e; }
  const H = JSON.parse(text); blobCachePut(KEY, text);
  if (here() && ver(H) !== shown) { const [old, , ideas] = await extra; if (here()) drawStats(app, H, old, ideas); }
};
function drawStats(app, H, old, IDEAS) {
  if (!H.length) { app.innerHTML = `${cpuTabs("stats")}<div class="notice">No training yet.</div>`; return; }
  const KEYS = ["games", "decisions", "lessons", "playouts", "minutes", "machines"], zero = () => Object.fromEntries(KEYS.map(k => [k, 0]));
  const add = (a, b) => { for (const k of KEYS) a[k] += b[k] || 0; return a; };
  const when = e => new Date(e.time.replace(" ", "T") + "Z"), day = d => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }), hm = d => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const byRole = {}, G = H.map(e => { const p = e.played || old[e.generation] || null, sum = zero();
    for (const [r, v] of Object.entries(p || {})) { add(sum, v); add(byRole[r] = byRole[r] || zero(), v); }
    return { e, p, sum }; });
  const T = G.reduce((a, g) => add(a, g.sum), zero()), unknown = G.filter(g => !g.p).length, pubs = H.filter(e => e.published), thrown = H.filter(e => e.discarded).length;
  const d24 = G.filter(g => Date.now() - when(g.e) < 864e5).reduce((a, g) => add(a, g.sum), zero()), n24 = G.filter(g => Date.now() - when(g.e) < 864e5).length;
  const stat = (b, l, h = "") => `<div class="jstat"><b>${b}</b><span>${l}</span>${h ? `<small>${h}</small>` : ""}</div>`;
  // ---- charts
  const W = 600, HH = 120, N = G.length, x = i => N > 1 ? 6 + i * (W - 12) / (N - 1) : W / 2;
  let run = 0; const cum = G.map(g => run += g.sum.games), Y = v => HH - 8 - v / Math.max(1, run) * (HH - 18);
  const line = cum.map((v, i) => `${x(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
  // rating of the version in use: rises only when a better one is found
  let best = null; const rate = H.map(e => { if (e.published && e.rating) best = e.rating; return best; }), RI = rate.map((v, i) => [v, i]).filter(q => q[0] != null);
  const r0 = RI.length ? Math.min(1000, ...RI.map(q => q[0])) : 0, r1 = RI.length ? Math.max(...RI.map(q => q[0])) : 1, RY = v => HH - 10 - (v - r0) / Math.max(1, r1 - r0) * (HH - 22);
  const xr = i => RI.length > 1 ? 6 + (i - RI[0][1]) * (W - 12) / Math.max(1, N - 1 - RI[0][1]) : W / 2;
  const steps = RI.map(([v, i], k) => (k ? `${xr(i).toFixed(1)},${RY(RI[k - 1][0]).toFixed(1)} ` : "") + `${xr(i).toFixed(1)},${RY(v).toFixed(1)}`).join(" ");
  // ---- decks: last generations against the first ones that had the deck (skipping thrown-away ones)
  const good = H.filter(e => !e.discarded && e.strength && e.decks), LAST = 5, names = [...new Set(good.slice(-LAST).flatMap(e => Object.keys(e.decks || {})))].filter(n => !allDecks().length || deckByName(n));
  const avg = a => a.reduce((s, v) => s + v, 0) / a.length;
  const decks = names.map(n => { const v = good.map(e => (e.decks || {})[n]).filter(q => q != null); return { n, now: v.length ? avg(v.slice(-LAST)) : null, gain: v.length >= 2 * LAST ? avg(v.slice(-LAST)) - avg(v.slice(0, LAST)) : null, k: v.length }; }).filter(q => q.now != null).sort((a, b) => a.now - b.now);
  const outcome = e => e.published ? '<span class="tag good">better version</span>' : e.discarded ? '<span class="tag bad">not kept</span>' : '<span class="tag grey">kept learning</span>';
  const last = H[H.length - 1], years = T.games * 20 / 60 / 24 / 365, CH = { "self-play": "Self-play", together: "All together", lessons: "With lessons", lines: "Full turns", surprises: "Bad surprises" }, chName = k => CH[k] || esc(k.replace(/^way (.)/, (m, c) => c.toUpperCase()).replace(/-/g, " "));
  const deckRow = q => { const d = allDecks().length && deckByName(q.n);
    return `<div class="sdeck">${d ? `<span class="tdk">${deckArt(d)}</span>` : ""}<span class="sdn">${d ? esc(d.family || q.n) : esc(q.n)}${d && d.variant ? `<small>${esc(d.variant)}</small>` : ""}</span><span class="sdbar"><i style="width:${Math.round(100 * q.now)}%"></i></span><b>${pct(q.now, 0)}</b><span class="sdg ${q.gain == null ? "muted" : q.gain >= .09 ? "pos" : q.gain <= -.09 ? "neg" : "muted"}">${q.gain == null ? "new" : (q.gain >= 0 ? "+" : "−") + Math.abs(100 * q.gain).toFixed(0)}</span></div>`; };
  const pubRow = e => `<tr><td>${e.generation}</td><td>${day(when(e))} ${hm(when(e))}</td><td class="num">${pct(e.vs_published, 1)}</td><td class="num">${e.rating ? Math.round(e.rating) : "–"}</td></tr>`;
  const P = [...pubs].reverse();
  // ---- how it is going: rating now against 1 and 7 days ago, better versions, time since the last one
  const tNow = Date.now(), ratingAt = t => { let r = null; for (const e of H) { if (when(e) > t) break; if (e.published && e.rating) r = e.rating; } return r; };
  const rNow = best, r1d = ratingAt(new Date(tNow - 864e5)), r7d = ratingAt(new Date(tNow - 7 * 864e5)) ?? RI[0]?.[0];
  const pub7 = pubs.filter(e => tNow - when(e) < 7 * 864e5).length, pub1 = pubs.filter(e => tNow - when(e) < 864e5).length;
  const lastPub = pubs.length ? when(pubs[pubs.length - 1]) : null, hSince = lastPub ? (tNow - lastPub) / 36e5 : null;
  const gaps = pubs.slice(1).map((e, k) => (when(e) - when(pubs[k])) / 36e5).slice(-8), usual = gaps.length ? gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : null;
  const sign = v => v == null ? "–" : (v >= 0 ? "+" : "−") + Math.abs(Math.round(v));
  const stalled = hSince != null && usual != null && hSince > Math.max(24, 3 * usual);
  const verdict = rNow == null ? "Not rated yet." : stalled ? `No better version for ${Math.round(hSince / 24) >= 2 ? Math.round(hSince / 24) + " days" : Math.round(hSince) + " hours"} (usually one every ${usual < 24 ? Math.round(usual) + " h" : Math.round(usual / 24) + " days"}). Learning goes on; a pause is normal, a long one is worth a look.`
    : r7d != null && rNow - r7d >= 20 ? `Getting stronger: ${sign(rNow - r7d)} rating points this week, ${pub7} better version${pub7 === 1 ? "" : "s"}.` : `About as strong as a week ago (${sign(rNow - (r7d ?? rNow))} points). Learning goes on.`;
  // ---- rating over time (by date), each better version a dot, and the start of each learning idea as a marker
  const pts = H.filter(e => e.published && e.rating).map(e => ({ t: +when(e), r: e.rating, g: e.generation }));
  const tA = pts.length ? Math.min(pts[0].t, +when(H[0])) : 0, tB = tNow, TX = t => 8 + (t - tA) / Math.max(1, tB - tA) * (W - 16);
  const rA = pts.length ? Math.min(...pts.map(q => q.r)) - 10 : 0, rB = pts.length ? Math.max(...pts.map(q => q.r)) + 10 : 1, TY = v => HH - 10 - (v - rA) / Math.max(1, rB - rA) * (HH - 24);
  let prevR = pts.length ? pts[0].r : 0, path = "";
  for (const q of pts) { path += `${path ? " " : ""}${TX(q.t).toFixed(1)},${TY(prevR).toFixed(1)} ${TX(q.t).toFixed(1)},${TY(q.r).toFixed(1)}`; prevR = q.r; }
  if (pts.length) path += ` ${TX(tB).toFixed(1)},${TY(prevR).toFixed(1)}`;
  const marks = IDEAS.filter(x => x.area === "Learning computer" && /^\d{4}-\d\d-\d\d$/.test(x.started || "") && !["dropped"].includes(x.status)).map(x => ({ x, t: +new Date(x.started + "T12:00:00") })).filter(m => m.t >= tA && m.t <= tB).sort((a, b) => a.t - b.t);
  const dayTicks = []; for (let t = new Date(new Date(tA).toDateString()).getTime() + 864e5; t < tB; t += 864e5 * Math.max(1, Math.ceil((tB - tA) / 864e5 / 6))) dayTicks.push(t);
  const M = Object.entries(byRole).sort((a, b) => b[1].minutes - a[1].minutes), roleName = k => (STAT_ROLES.find(r => r[0] === k) || [k, k])[1];
  app.innerHTML = `${cpuTabs("stats")}
    <div class="panel section sprog"><h2>How it's going</h2><p class="sverdict ${stalled ? "warn" : ""}">${verdict}</p>
      <div class="sprogn">
        <div><b>${rNow != null ? Math.round(rNow) : "–"}</b><span>rating now</span></div>
        <div><b class="${r1d != null && rNow - r1d > 0 ? "pos" : ""}">${r1d != null ? sign(rNow - r1d) : "–"}</b><span>last 24 h</span></div>
        <div><b class="${r7d != null && rNow - r7d > 0 ? "pos" : ""}">${r7d != null ? sign(rNow - r7d) : "–"}</b><span>last 7 days</span></div>
        <div><b>${pub7}</b><span>better versions this week${pub1 ? ` (${pub1} in the last 24 h)` : ""}</span></div>
      </div>
      ${pts.length ? `<svg viewBox="0 0 ${W} ${HH}" class="jchart schart" preserveAspectRatio="none" role="img" aria-label="Rating over time">
        ${dayTicks.map(t => `<line x1="${TX(t).toFixed(1)}" x2="${TX(t).toFixed(1)}" y1="0" y2="${HH}" stroke="var(--line)" vector-effect="non-scaling-stroke"/>`).join("")}
        ${marks.map(m => `<line x1="${TX(m.t).toFixed(1)}" x2="${TX(m.t).toFixed(1)}" y1="0" y2="${HH}" stroke="var(--gold)" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>`).join("")}
        <polyline points="${path}" fill="none" stroke="var(--good)" stroke-width="2.5" vector-effect="non-scaling-stroke"/></svg>
        <div class="sticks small muted">${dayTicks.map(t => `<span style="left:${(100 * (TX(t) / W)).toFixed(1)}%">${day(new Date(t))}</span>`).join("")}</div>
        ${marks.length ? `<details class="smore"><summary class="small">What the dashed lines are</summary><ul class="smarks small">${marks.map((m, k) => `<li><i></i><b>${day(new Date(m.t))}</b> ${esc(m.x.short || m.x.title)}</li>`).join("")}</ul></details>` : ""}
        <p class="small muted">Rating of the version you play against, from matches against fixed older versions, give or take about 6 points. 100 points more means winning 64% of the duels. (Until 31 December the app added up every small gain and showed up to 130 points too many.) Dashed lines: when a change to the learning started, to see whether it helped. <a href="#/ideas">Ideas and tests</a></p>` : ""}
    </div>
    ${generationsPanel(H)}
    ${unknownPanel(H)}
    <div class="panel section"><h2>What the machines do</h2>
      <div class="mbar sroles" role="img" aria-label="Share of computing time">${M.map(([k, v], n) => `<i class="r${n % 6}" style="flex:${v.minutes}"></i>`).join("")}</div>
      <ul class="sroleleg small">${M.map(([k, v], n) => `<li><i class="r${n % 6}"></i><span>${esc(roleName(k))}</span><b>${pct(v.minutes / Math.max(1, T.minutes), 0)}</b><small class="muted">${short(v.games)} duels${v.lessons ? `, ${short(v.lessons)} lessons` : ""}</small></li>`).join("")}</ul>
      <div class="jstats lstats">
        ${stat(big(T.games), "training duels", `about ${Math.round(years).toLocaleString("en-GB")} years of play for one person`)}
        ${stat(Math.round(T.minutes / 60).toLocaleString("en-GB") + " h", "of computing", `${short(d24.games)} duels in the last 24 h`)}
        ${stat(N, "generations", `${pubs.length} better, ${thrown} not kept`)}
        ${stat(Object.keys(last.decks || {}).length, "decks it learns")}
      </div>
      <p class="small muted">Since ${day(when(H[0]))}, up to generation ${last.generation} (${ago(when(last))})${unknown ? `; ${unknown} early generation${unknown === 1 ? " is" : "s are"} not counted` : ""}.</p></div>
    <div class="panel section"><h2>Better versions</h2><p class="small muted">Each one's wins against the best version before it (a little flattered: it was chosen for them), and its rating.</p><div class="lscroll"><table><thead><tr><th>Generation</th><th>Found</th><th class="num">vs before</th><th class="num">Rating</th></tr></thead><tbody>${P.slice(0, 6).map(pubRow).join("")}</tbody></table></div>
      ${P.length > 6 ? `<details class="smore"><summary class="small">${P.length - 6} older ones</summary><table><tbody>${P.slice(6).map(pubRow).join("")}</tbody></table></details>` : ""}</div>
    <div class="panel section"${decks.length ? "" : " hidden"}><h2>Progress with each deck</h2><p class="small muted">Wins against older versions with the same deck, last ${LAST} generations (±5 points). Lowest first: with those decks it learned the least since then. The change is against the first ${LAST} generations measured this way.</p>
      <div class="sdecks" style="--rows:${Math.ceil(Math.min(8, decks.length) / 2)}">${decks.slice(0, 8).map(deckRow).join("")}</div>
      ${decks.length > 8 ? `<details class="smore"><summary class="small">All ${decks.length} decks</summary><div class="sdecks" style="--rows:${Math.ceil((decks.length - 8) / 2)}">${decks.slice(8).map(deckRow).join("")}</div></details>` : ""}</div>
    <details class="panel section"><summary><b>All ${N} generations</b></summary><div class="lscroll"><table><thead><tr><th>#</th><th>Finished</th><th class="num">Duels</th><th>Approach</th><th class="num">vs best</th><th>Result</th></tr></thead><tbody>${[...G].reverse().map(({ e, p, sum }) => `<tr><td>${e.generation}</td><td>${day(when(e))} ${hm(when(e))}</td><td class="num">${p ? short(sum.games) : "–"}</td><td>${e.chosen ? chName(e.chosen) : '<span class="muted">–</span>'}</td><td class="num">${pct(e.vs_published, 1)}</td><td>${outcome(e)}</td></tr>`).join("")}</tbody></table></div></details>`;
}
pages.computer = (app, arg, params) => pages.jobs(app, arg, params);
// Ideas and tests (site/ideas.json): what was tried for the computers and decks, the numbers, and when we decide. A shared memory
// for the next changes to the learning, and Paul's way to follow them. Nothing is dropped on one test: it waits for its "decide" date.
pages.ideas = async (app) => {
  app.innerHTML = `${cpuTabs("ideas")}<p class="muted">Loading…</p>`;
  const j = await fetch("ideas.json" + (BUILD === "dev" ? "" : "?v=" + BUILD), { cache: "no-store" }).then(r => r.json()).catch(() => null);
  if (!j) { app.innerHTML = `${cpuTabs("ideas")}<div class="notice">The list of ideas could not be read.</div>`; return; }
  const DAY = 864e5, ms = s => +new Date((s.length === 7 ? s + "-01" : s) + "T12:00:00"), now = Date.now(), today = new Date().toISOString().slice(0, 10), done = x => ["kept", "dropped"].includes(x.status);
  const d = (s, long) => { if (!s) return ""; const [y, m, dd] = s.split("-").map(Number); return new Date(y, m - 1, dd || 1).toLocaleDateString("en-GB", dd ? (long ? { weekday: "short", day: "numeric", month: "short" } : { day: "numeric", month: "short" }) : { month: "short", year: "numeric" }); };
  const SHOW = { testing: ["test", "Testing now"], running: ["run", "In use"], kept: ["run", "In use"], waiting: ["wait", "Waiting"], retest: ["re", "No gain yet"], idea: ["idea", "Not started"], dropped: ["drop", "Stopped"] };
  const chip = x => `<span class="ichip ${SHOW[x.status][0]}">${SHOW[x.status][1]}</span>`, signed = v => (v > 0.04 ? "+" : v < -0.04 ? "−" : "") + Math.abs(v).toFixed(1);
  // ---- what an idea brought, in win points. The two being tested are measured every generation: always the newest numbers
  const live = H => {
    const L = H.filter(e => e.lines && e.lines.vs_games), P = H.filter(e => e.practice && e.practice.all_cards), out = {};
    if (L.length) { const n = L.reduce((a, e) => a + e.lines.vs_games, 0); out["full-turns"] = { v: 100 * L.reduce((a, e) => a + e.lines.vs_base * e.lines.vs_games, 0) / n - 50, pm: 98 / Math.sqrt(n), n: L.length, pts: L.map(e => 100 * e.lines.vs_base), base: 50, what: "wins against the same network without these lessons" }; }
    const U = H.filter(e => e.surprises && e.surprises.vs_games);
    if (U.length) { const n = U.reduce((a, e) => a + e.surprises.vs_games, 0); out["surprise-lessons"] = { v: 100 * U.reduce((a, e) => a + e.surprises.vs_base * e.surprises.vs_games, 0) / n - 50, pm: 98 / Math.sqrt(n), n: U.length, pts: U.map(e => 100 * e.surprises.vs_base), base: 50, what: "wins against the same network without these lessons" }; }
    if (P.length) { const Q = P.slice(-5), b = 100 * P[0].practice.before; out["practice-cards"] = { v: Q.reduce((a, e) => a + 100 * e.practice.reserved, 0) / Q.length - b, pm: 3, n: P.length, pts: P.map(e => 100 * e.practice.reserved), base: b, what: "score on real decks it never practised (50% = plays them as well as decks it knows)" }; }
    return out; };
  const draw = N => {
    if (!location.hash.startsWith("#/ideas")) return;
    const open = new Set($$(".irow[open]", app).map(x => x.dataset.id)), wasOpen = new Set($$(".igr[open]", app).map(x => x.id)), LV = live(N.history), eff = x => x.status === "testing" && LV[x.id] || x.effect;   // once decided: the verdict in ideas.json
    // 1. the result of every measured idea: one bar each, coloured only when it is more than luck
    const E = j.ideas.filter(eff).map(x => { const e = eff(x), sure = e.pm != null && Math.abs(e.v) > e.pm; return { x, e, c: !sure ? "" : e.v > 0 ? "good" : "bad" }; }).sort((a, b) => b.e.v - a.e.v);
    const LIM = 6, px = v => 50 + 50 * Math.max(-LIM, Math.min(LIM, v)) / LIM;
    const effect = ({ x, e, c }) => { const off = Math.abs(e.v) > LIM, a = px(Math.min(0, e.v)), b = px(Math.max(0, e.v));
      return `<a class="efrow" href="javascript:void 0" data-go="${x.id}" title="${esc(e.pm != null ? `${signed(e.v)} points, ±${e.pm.toFixed(1)}` : `${signed(e.v)} points, within luck`)}"><span class="efn">${esc(x.short)}</span><span class="eft"><i class="efb ${c}" style="left:${a}%;width:${Math.max(.8, b - a)}%"></i>${e.pm != null && !off ? `<i class="efw" style="left:${px(e.v - e.pm)}%;width:${px(e.v + e.pm) - px(e.v - e.pm)}%"></i>` : ""}${off ? '<i class="efo">›</i>' : ""}</span><b class="efv">${signed(e.v)}</b></a>`; };
    const clear = E.filter(q => q.c).length;
    // 2. time: every idea that is not finished, from its start to the day we decide; the first row shows the better versions
    const T = j.ideas.filter(x => !done(x) && x.decide), order = { testing: 0, running: 1, waiting: 2, retest: 3, idea: 4 };
    T.sort((a, b) => order[a.status] - order[b.status] || a.decide.localeCompare(b.decide));
    const t0 = ms("2026-12-23"), t1 = Math.max(now + 14 * DAY, ...T.map(x => ms(x.decide))) + 2 * DAY, tx = t => (100 * (Math.max(t0, Math.min(t1, t)) - t0) / (t1 - t0)).toFixed(2);
    const ticks = []; for (let t = new Date(t0); +t < t1; t.setDate(t.getDate() + 1)) if (t.getDate() === 1 || t.getDate() === 15) ticks.push(+t);
    const pubs = N.history.filter(e => e.published).map(e => +new Date(e.time.replace(" ", "T") + "Z")).filter(t => t >= t0);
    const row = x => `<a class="tlr" href="javascript:void 0" data-go="${x.id}"><span class="tln">${esc(x.short)}</span><span class="tlt"><i class="tlb ${SHOW[x.status][0]}" style="left:${tx(ms(x.started || today))}%;width:${(tx(ms(x.decide)) - tx(ms(x.started || today))).toFixed(2)}%"></i>${x.next && x.next >= today && x.next !== x.decide ? `<i class="tlc" style="left:${tx(ms(x.next))}%" title="Check ${d(x.next)}"></i>` : ""}<i class="tld" style="left:${tx(ms(x.decide))}%" title="We decide ${d(x.decide)}"></i></span></a>`;
    // the next days on which something happens
    const days = [...new Set(j.ideas.filter(x => !done(x)).flatMap(x => [x.next, x.decide]).filter(t => t && t >= today))].sort().slice(0, 3);
    const names = xs => xs.map(x => esc(x.short)).join(" · "), dayRow = t => { const de = j.ideas.filter(x => !done(x) && x.decide === t), ch = j.ideas.filter(x => !done(x) && x.next === t && x.decide !== t);
      return `<li><b class="icd">${t === today ? "Today" : d(t, 1)}</b><span>${de.length ? `<i class="tld in"></i>Decide: ${names(de)}` : ""}${de.length && ch.length ? "<br>" : ""}${ch.length ? `<i class="tlc in"></i>Check: ${ch.length > 3 ? `${ch.length} ideas` : names(ch)}` : ""}</span></li>`; };
    // 3. what is being tested now, one card each, with its own small graph
    const testCard = x => { const e = LV[x.id]; let g = "";
      if (e) { const W = 300, HH = 90, all = [...e.pts, e.base], lo = Math.min(...all) - 1.5, hi = Math.max(...all) + 1.5, X = i => e.pts.length > 1 ? 8 + i * (W - 16) / (e.pts.length - 1) : W / 2, Y = v => 6 + (hi - v) / (hi - lo) * (HH - 12);
        g = `<svg class="tgr" viewBox="0 0 ${W} ${HH}" preserveAspectRatio="none" role="img" aria-label="${esc(e.what)}"><line x1="0" x2="${W}" y1="${Y(e.base)}" y2="${Y(e.base)}" class="tbase"/><polyline points="${e.pts.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ")}" class="tline"/>${e.pts.map((v, i) => `<line x1="${X(i).toFixed(1)}" x2="${X(i).toFixed(1)}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="tdot"><title>Round ${i + 1}: ${v.toFixed(1)}%</title></line>`).join("")}</svg>
          <p class="small muted">${esc(e.what[0].toUpperCase() + e.what.slice(1))}, per round. Dashed: ${e.base.toFixed(1)}% without it.</p>`; }
      else if (x.bars) { const hi = Math.max(...x.bars.map(b => b[1])); g = `<div class="tbars">${x.bars.map(([t, v], k) => `<span>${esc(t)}</span><span class="tbt"><i class="${k ? "" : "ref"}" style="width:${(100 * v / hi).toFixed(1)}%"></i></span><b>${v.toFixed(1)}%</b>`).join("")}</div>${x.bars_note ? `<p class="small muted">${esc(x.bars_note)}</p>` : ""}`; }
      const say = e ? Math.abs(e.v) <= e.pm ? `${signed(e.v)} points after ${e.n} round${e.n > 1 ? "s" : ""}: still within luck (±${e.pm.toFixed(1)})` : `${signed(e.v)} points after ${e.n} rounds: more than luck` : x.now;
      return `<div class="panel tcard"><div class="tch"><b>${esc(x.short)}</b><span class="small muted">decide ${d(x.decide)}</span></div><p>${esc(x.plain || x.what)}</p>${g}<p class="tsay">${esc(say)}</p></div>`; };
    // 4. everything, one line each; the full notes (also for the AI) are folded away
    const item = x => { const e = eff(x); return `<details class="irow" data-id="${x.id}" id="idea-${x.id}"${open.has(x.id) ? " open" : ""}><summary><span class="it"><b>${esc(x.short || x.title)}</b><small>${esc(x.now || "")}</small></span>${["waiting", "idea"].includes(x.status) ? chip(x) : !done(x) && x.decide ? `<span class="iwhen" title="We decide">${d(x.decide)}</span>` : ""}</summary>
      <div class="ibody"><p class="small muted">${esc(x.area)}${x.started ? ` · since ${d(x.started)}` : ""}${!done(x) && x.next ? ` · next check ${d(x.next)}` : ""}${!done(x) && x.decide ? ` · we decide ${d(x.decide)}` : ""}</p><p>${esc(x.what)}</p>${x.decision ? `<p class="idec"><b>${x.status === "dropped" ? "Why not" : "Decision"}:</b> ${esc(x.decision)}</p>` : ""}
      ${x.results.length ? `<h4>All measurements</h4><ul class="ires">${x.results.map(r => `<li><span class="muted">${d(r.date)}</span> ${esc(r.text)}</li>`).join("")}</ul>` : ""}</div></details>`; };
    const GROUPS = [["test", "Testing now", ["testing"]], ["run", "In use", ["running", "kept"]], ["re", "No gain yet", ["retest"]], ["wait", "Waiting", ["waiting", "idea"]], ["drop", "Stopped", ["dropped"]]], testing = j.ideas.filter(x => x.status === "testing");
    const cnt = k => j.ideas.filter(x => GROUPS.find(g => g[0] === k)[2].includes(x.status)).length;
    app.innerHTML = `${cpuTabs("ideas")}
      <div class="isum">${GROUPS.slice(0, 4).map(([k, t]) => `<button type="button" data-jump="${k}" ${cnt(k) ? "" : "disabled"}><b>${cnt(k)}</b><span>${t.toLowerCase()}</span></button>`).join("")}</div>
      ${testing.length ? `<h2 class="ih" id="itest">Testing now</h2><div class="tcards">${testing.map(testCard).join("")}</div>` : ""}
      <div class="panel section"><h2>What did each idea bring?</h2><p class="small muted">Change in wins, in points. ${clear ? `Only coloured bars are more than luck.` : "Nothing is more than luck yet."}</p>
        <div class="efh small muted"><span></span><span class="efax"><i>−${LIM}</i><i>0</i><i>+${LIM}</i></span><span></span></div>${E.map(effect).join("")}
        <p class="efleg small muted"><span><i class="efb good"></i>helps</span><span><i class="efb bad"></i>hurts</span><span><i class="efb"></i>could be luck</span><span><i class="efw"></i>margin</span></p></div>
      <div class="panel section"><h2>Timeline</h2><div class="tl"><div class="tlg">${ticks.map(t => `<i style="left:${tx(t)}%"></i>`).join("")}<i class="now" style="left:${tx(now)}%"></i></div>
        <div class="tlr tla"><span class="tln"></span><span class="tlt">${ticks.map(t => `<em style="left:${tx(t)}%">${d(new Date(t).toISOString().slice(0, 10))}</em>`).join("")}<em class="now" style="left:${tx(now)}%">today</em></span></div>
        ${pubs.length ? `<div class="tlr"><span class="tln">Better versions</span><span class="tlt">${pubs.map(t => `<i class="tlp" style="left:${tx(t)}%"></i>`).join("")}</span></div>` : ""}${T.map(row).join("")}</div>
        <p class="efleg small muted"><span><i class="tlc in"></i>check</span><span><i class="tld in"></i>we decide</span><span><i class="tlb test"></i>testing</span><span><i class="tlb run"></i>in use</span><span><i class="tlb wait"></i>waiting</span><span><i class="tlb re"></i>no gain yet</span></p>
        <ol class="iday">${days.map(dayRow).join("")}</ol></div>
      <h2 class="ih">All ideas</h2>${GROUPS.map(([k, t, st]) => { const xs = j.ideas.filter(x => st.includes(x.status)); return xs.length ? `<details class="panel igr" id="ig-${k}"${wasOpen.has("ig-" + k) || xs.some(x => open.has(x.id)) ? " open" : ""}><summary><b>${t}</b><span class="muted small">${xs.length}</span></summary>${xs.map(item).join("")}</details>` : ""; }).join("")}
      <p class="small muted">Nothing is given up after one test: every idea has a date on which we decide.</p>`;
    // the blocks at the top: the tests have their own cards, the others their list under "All ideas"
    $$("[data-jump]", app).forEach(b => b.onclick = () => { const x = b.dataset.jump === "test" ? $("#itest") : $("#ig-" + b.dataset.jump); if (!x) return; if (x.matches("details")) x.open = true; x.scrollIntoView({ behavior: "smooth", block: "start" }); });
    $$("[data-go]", app).forEach(a => a.onclick = () => { const x = $("#idea-" + a.dataset.go); x.closest(".igr").open = true; x.open = true; x.scrollIntoView({ behavior: "smooth", block: "center" }); });
  };
  draw(lsJSON("cpuNow", null) || { history: [] });
  cpuNow((n, old) => { if (!old) draw(n); });
};

pages.training = (app, arg, params) => pages.jobs(app, arg, params);  // old links: deck training is gone, the learning loop is on the Computer page

// How well the computer plays decks whose cards it has never seen (scripts/unknown.py): per generation, and really new decks
function unknownPanel(H) {
  // the decks of tests/unknown-decks/reserved.txt: their cards were never forgotten in training, so it can't have learned the test by heart
  const U = H.filter(e => e.unknown && e.unknown.reserved); if (!U.length) return "";
  const last = U[U.length - 1], W = 600, HH = 120, all = U.map(e => e.unknown.reserved.self), lo = Math.min(...all) - .02, hi = Math.max(.52, ...all) + .01;
  const X = i => U.length > 1 ? 6 + i * (W - 12) / (U.length - 1) : W / 2, Y = v => 8 + (hi - v) / (hi - lo) * (HH - 16), mean = i => { const v = U.slice(Math.max(0, i - 4), i + 1).map(e => e.unknown.reserved.self); return v.reduce((a, x) => a + x, 0) / v.length; };
  const line = `<polyline points="${U.map((e, i) => `${X(i).toFixed(1)},${Y(mean(i)).toFixed(1)}`).join(" ")}" fill="none" stroke="var(--gold)" stroke-width="2.5" vector-effect="non-scaling-stroke"/>`;
  const ln = H.filter(e => e.lines);
  const pr = H.filter(e => e.practice && e.practice.all_cards);
  const D = Object.entries(last.unknown.decks || {}).sort((a, b) => a[1] - b[1]), nm = n => esc(allDecks().length ? deckFull(n) : n), fresh = H.flatMap(e => (e.new_decks || []).map(x => ({ ...x, g: e.generation }))).slice(-6).reverse();
  return `<div class="panel section"><h2>Decks it has never seen</h2>
    <p class="small muted">For the test, the computer forgets a deck's own cards and must play it from what is printed on them. 50% means that costs nothing.</p>
    <div class="jstats lstats"><div class="jstat"><b style="color:var(--gold)">${pct(mean(U.length - 1), 0)}</b><span>against itself, knowing the cards (17 decks kept out of the practice, last 5 generations, ±2)</span></div></div>
    ${U.length > 1 ? `<svg viewBox="0 0 ${W} ${HH}" class="jchart" preserveAspectRatio="none" role="img" aria-label="Unknown-cards score by generation"><line x1="0" x2="${W}" y1="${Y(.5)}" y2="${Y(.5)}" class="grid"/>${line}</svg>
    <div class="row spread small muted"><span>generation ${U[0].generation}</span><span>average of up to 5 generations</span><span>generation ${last.generation}</span></div>` : ""}
    ${pr.length && pr[pr.length - 1] === H[H.length - 1] ? `<p class="small">Since generation ${pr[0].generation}, some machines practise with generated decks of every card in the format. On test decks whose real lists are never practised: <b>${pct(pr.slice(-5).reduce((s, e) => s + e.practice.reserved, 0) / Math.min(5, pr.length), 1)}</b> now, ${pct(pr[0].practice.before, 1)} before (±2).</p>` : ""}
    ${ln.length ? `<p class="small">Since generation ${ln[0].generation}, some machines look for whole turns that win more than normal play, also when played again with other draws. Learning from them: <b>${pct(ln.reduce((s, e) => s + e.lines.vs_base * e.lines.vs_games, 0) / ln.reduce((s, e) => s + e.lines.vs_games, 0), 1)}</b> against the same network without them (${ln.length} generation${ln.length > 1 ? "s" : ""}, 50% = no difference, ±${(98 / Math.sqrt(ln.reduce((s, e) => s + e.lines.vs_games, 0))).toFixed(1)}).</p>` : ""}
    ${D.length > 5 ? `<p class="small">Hardest without knowing the cards: ${D.slice(0, 4).map(([n, v]) => `${nm(n)} <b>${pct(v, 0)}</b>`).join(", ")}. Easiest: ${D.slice(-3).reverse().map(([n, v]) => `${nm(n)} <b>${pct(v, 0)}</b>`).join(", ")}.</p>` : ""}
    ${fresh.length ? `<p class="small">Really new decks, tried before training on them, against the old rule-based player: ${fresh.map(x => `${nm(x.deck)} <b>${pct(x.vs_rules, 0)}</b> (generation ${x.g})`).join(", ")}.</p>` : ""}</div>`;
}

// ------------------------------------------------------------------ Meta: how good is each deck?
// Does the simulated meta look like real tournaments? Rank agreement (Spearman) with formats/real-tiers.json, and the decks the
// simulation rates most differently. A strong player should bring this up by itself: combo decks up, decks living on misplays down.
async function drawReality(ranked) {
  let ref = null;
  try { const f = await getFile("formats/real-tiers.json"); ref = f && JSON.parse(f.text).tiers; } catch { return; }
  const el = $("#mreal"); if (!ref || !el) return;
  const both = ranked.filter(r => ref[r.deck] != null && r.rate != null);
  if (both.length < 6) return;
  const rank = vals => { const o = vals.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]), r = new Array(vals.length);
    for (let i = 0; i < o.length;) { let j = i; while (j + 1 < o.length && o[j + 1][0] === o[i][0]) j++; for (let k = i; k <= j; k++) r[o[k][1]] = (i + j) / 2; i = j + 1; } return r; };
  const a = rank(both.map(r => -r.rate)), b = rank(both.map(r => ref[r.deck])), n = both.length, ma = a.reduce((x, y) => x + y) / n, mb = b.reduce((x, y) => x + y) / n;
  let sab = 0, sa = 0, sb = 0; for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); sa += (a[i] - ma) ** 2; sb += (b[i] - mb) ** 2; }
  const rho = sab / Math.sqrt(sa * sb), gap = both.map((r, i) => ({ deck: r.deck, d: b[i] - a[i], tier: ref[r.deck] })).sort((x, y) => y.d - x.d);
  const TN = ["", "top tier", "competitive", "rogue", "casual"], chip = g => `<a class="tag" href="#/deck/${encodeURIComponent(g.deck)}">${esc(deckFull(g.deck))} <span class="muted">(${TN[g.tier]})</span></a>`;
  const word = rho >= 0.6 ? "close to" : rho >= 0.3 ? "somewhat like" : rho >= 0 ? "hardly like" : "the opposite of";
  if ($("#mrho")) $("#mrho").textContent = rho.toFixed(2);
  el.innerHTML = `<div class="panel section"><h2>Compared with real tournaments</h2>
    <div class="row" style="gap:16px;align-items:center"><div class="stat"><b>${rho.toFixed(2)}</b><span>rank agreement (1 = same order)</span></div>
    <p class="small muted" style="margin:0;flex:1">The simulated ranking is ${word} how these ${n} decks did in real 2013-2015 tournaments. A stronger computer player should raise this by itself.</p></div>
    <p class="small" style="margin:10px 0 4px">Rated <b>higher</b> than in reality: ${gap.filter(g => g.d > 0).slice(0, 4).map(chip).join(" ") || "–"}</p>
    <p class="small" style="margin:4px 0">Rated <b>lower</b> than in reality: ${gap.filter(g => g.d < 0).slice(-4).reverse().map(chip).join(" ") || "–"}</p>
    <p class="small muted" style="margin:6px 0 0">Reference: <code>formats/real-tiers.json</code> (from memory of the era's results; edit it if you disagree).</p></div>`;
}
pages.meta = async (app) => {
  if (isMember()) return memberMeta(app);
  await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const meta = await loadMeta(), { rows } = meta, ranked = rows.filter(r => r.ranked), rest = rows.filter(r => !r.ranked);
  const stale = rows.filter(r => !r.ranked || r.changed), N = rows.length;
  const last = meta.runs.find(r => r.nocards);
  const cell = (a, b) => (meta.byDeck.get(a).opp.find(o => o.name === b) || null);
  const names = rows.filter(r => r.opp.length).map(r => r.deck);
  const top = [...ranked].sort((a, b) => b.rate - a.rate)[0];
  app.innerHTML = `
    <div id="mjobs"></div>
    <div class="panel mtest"><div class="small">${stale.length ? `<b>${stale.length} deck${stale.length > 1 ? "s" : ""}</b> new, changed or barely tested` : "<b>Every deck is tested</b> with its current list"}</div>
      <p class="small muted" style="margin:4px 0 0">${last ? `Tiers of ${fmtDate(last.created)}, generation ${last.network}. ` : ""}They follow by themselves every night, beside the learning.</p>
      <div class="btnrow"><button class="btn ${stale.length ? "primary" : ""}" id="mtiers">${ico("meta")} Update the tiers now <small>~1 h</small></button><a class="btn" href="#/test">Custom…</a></div></div>
    ${ranked.length ? `<div class="panel section"><h2>Tier list</h2>${TIERS.map(([t, , txt], i) => { const list = ranked.filter(r => tierOf(r.rate) === i);
      return list.length ? `<div class="tier t${i}"><div class="tname2"><b>${t}</b><small>${txt}</small></div><div class="tdecks">${list.map(r => `<a class="tdeck" href="#/deck/${encodeURIComponent(r.deck)}?tab=stats" title="${esc(deckFull(r.deck))}: tested against ${r.opp.length} of ${N - 1} decks">${deckArt(deckByName(r.deck))}<b>${pct(r.rate, 0)}</b><small>${esc(deckByName(r.deck) ? deckTitle(deckByName(r.deck)) : r.deck)}</small>${verBadge(deckByName(r.deck))}${r.changed ? `<span class="flag" title="Its list changed since the last test">${ico("edit")}</span>` : ""}</a>`).join("")}</div></div>` : ""; }).join("")}
      <p class="small muted">Tap a deck for its matchups and best cards.${ranked.some(r => r.changed) ? ` ${ico("edit")} = the list changed since its last test.` : ""}</p></div>` : ""}
    <div id="mreal"></div>
    ${rest.length ? `<div class="panel section"><h2>Not ranked yet</h2><p class="small muted">Tested against fewer than half of the other decks.</p><div class="tdecks">${rest.map(r => `<a class="tdeck" href="#/deck/${encodeURIComponent(r.deck)}?tab=stats">${deckArt(deckByName(r.deck))}<b>${r.opp.length}/${N - 1}</b><small>${esc(deckByName(r.deck) ? deckTitle(deckByName(r.deck)) : r.deck)}</small>${verBadge(deckByName(r.deck))}</a>`).join("")}</div></div>` : ""}
    ${names.length ? `<details class="panel section"><summary><h2>All matchups</h2></summary><p class="small muted">Win rate of the deck on the left against the deck on top. Newest result of each matchup.</p><div class="scrollx"><table class="matrix"><thead><tr><th></th>${names.map(n => `<th title="${esc(n)}">${deckThumb(n)}</th>`).join("")}</tr></thead><tbody>
      ${names.map(a => `<tr><th class="rowh small"><span class="dname">${deckThumb(a)}${esc(deckFull(a))}</span></th>${names.map(b => { const c = a !== b && cell(a, b); return c ? `<td class="cell" style="${heat(c.rate)}" title="${esc(deckFull(a))} vs ${esc(deckFull(b))} · ${c.games} games · ${fmtDate(c.run.created)}">${pct(c.rate, 0)}</td>` : '<td class="cell" style="background:var(--soft)"></td>'; }).join("")}</tr>`).join("")}</tbody></table></div></details>` : ""}
    <div class="panel section"><h2>Past tests</h2><div id="mlist"></div></div>`;
  drawReality(ranked);
  const runs = (await Promise.all((await loadRunList()).map(id => loadSummary(id).catch(() => null)))).filter(Boolean);
  if (!$("#mlist")) return;
  const listRow = r => { const u = underTest(r), top = r.ranking.find(x => !u || u.has(x.deck)); return `<a class="trow" href="#/run/${encodeURIComponent(r.id)}"><span class="grow"><b>${esc(testName(r.name))}</b><small class="muted">${fmtDate(r.created)} · ${r.games_total.toLocaleString()} games</small></span>${top ? `<span class="dname small">${deckThumb(top.deck)}${esc(deckFull(top.deck))} <b>${pct(top.win_rate, 0)}</b></span>` : ""}</a>`; };
  $("#mlist").innerHTML = runs.length ? runs.slice(0, 5).map(listRow).join("") + (runs.length > 5 ? `<details><summary class="small">${runs.length - 5} older tests</summary>${runs.slice(5).map(listRow).join("")}</details>` : "") : '<p class="muted">No tests yet.</p>';
  $("#mtiers").onclick = async e => {
    if (needToken()) return; const b = e.currentTarget; b.disabled = true;
    try { await startTiers(); toast("Started on one machine, beside the learning. The tiers follow in about an hour."); setTimeout(() => { if (location.hash.startsWith("#/meta")) poll(jobs); }, 4000); }
    catch (x) { toast("Could not start: " + x.message, true); b.disabled = false; }
  };
  let seen = null;
  const jobs = async () => {
    const list = (await loadJobs().catch(() => [])).filter(j => !j.train), busy = list.filter(j => j.busy), el = $("#mjobs");
    if (!el) return false;
    if (seen && [...seen].some(id => !busy.some(j => j.id === id))) { Store.runs = null; Store.tree = null; toast("Test finished"); pages.meta(app); return false; }
    seen = new Set(busy.map(j => j.id));
    const parts = await Promise.all(busy.map(async j => { const r = j.waiting ? null : await runJobs(j.id).then(jobs => ({ jobs, total_count: jobs.length })).catch(() => null);
      const p = ((r && r.jobs) || []).filter(x => / of \d+$| vs /.test(x.name)); return [p.filter(x => x.status === "completed").length, p.length]; }));
    const lastFail = list[0] && !list[0].busy && !list[0].ok && list[0].result !== "cancelled" && Date.now() - new Date(list[0].started) < 864e5 ? list[0] : null;
    el.innerHTML = busy.map((j, i) => `<div class="panel jobcard"><b>Testing: ${esc(j.name)}</b>${bar(parts[i][1] ? parts[i][0] / parts[i][1] : 0.02, parts[i][1] ? (parts[i][0] === parts[i][1] ? "adding up the results…" : `${parts[i][0]} of ${parts[i][1]} parts done · started ${ago(j.started)}`) : `started ${ago(j.started)}`)}<div class="small muted">The results appear on this page by themselves.</div></div>`).join("")
      + (lastFail ? `<div class="notice err">The test “${esc(lastFail.name)}” did not finish completely. <a href="${esc(lastFail.url)}" target="_blank" rel="noopener">Technical details</a></div>` : "");
    return busy.length > 0;
  };
  poll(jobs);
};
const startTest = inputs => dispatch("fight.yml", inputs);
const startTiers = () => dispatch("tiers.yml", { games: "100" });   // one machine beside the learning (scripts/tiers.py)

// Formats and settings share a page: the settings are folded at the end, and #/settings opens them. They are drawn first
// and on their own, so a wrong token or repository (formats don't load) can still be corrected.
pages.formats = async (app, arg, params, openSettings = false) => {
  app.innerHTML = `<details class="fold" id="fmtfold" open><summary><h2>${ico("list")} Formats</h2><span class="chev">${ico("chevron")}</span></summary><div id="fmts"><p class="muted">Loading…</p></div></details>
    <div class="section">${themePicker()}</div>
    <details class="fold section" id="setts" ${cfg.token ? "" : "open"}><summary><h2>${ico("cog")} Connection and devices</h2><span class="chev">${ico("chevron")}</span></summary><div id="settsin"></div></details>`;
  drawSettings($("#settsin"));
  const el = $("#fmts");
  try { await drawFormats(el, params); }
  catch (e) { console.error(e); el.innerHTML = `<div class="head"><div><h1>Formats</h1></div></div><div class="notice err">${esc(e.message)}</div>`; if (!e.offline) $("#setts").open = true; }
};
pages.settings = (app, arg, params) => isMember() ? accountPage(app) : pages.formats(app, arg, params, true);
async function drawFormats(app, params) {
  await Promise.all([loadCards(), loadFormats()]);
  const formats = Store.formats;
  if (!formats || !formats.length) throw new Error("The formats could not be loaded. Check the token and repository in Settings below.");
  let cur = formats.find(f => f.id === (params.get("f") || "")) || formats[0];
  const defaultCompare = f => {
    if (f.base && formats.some(x => x.id === f.base)) return f.base;
    const i = formats.indexOf(f), older = formats.slice(i + 1).find(x => x.id !== f.id && !x.base);
    return older ? older.id : (formats.find(x => x !== f) || {}).id;
  };
  let cmp = params.get("vs") || defaultCompare(cur);
  const LIMN = ["Forbidden", "Limited", "Semi-limited", "Unlimited"];
  const RULES = [["mr2", "MR2 (before 2014)"], ["mr3", "MR3 (2014–2017)"], ["mr3-draw", "MR3, first player draws"], ["mr4", "MR4 (2017–2020)"], ["mr5", "MR5 (2020+)"]];
  const byName = (a, b) => card(a).name.localeCompare(card(b).name);
  // Specially allowed: cards newer than the format, allowed anyway (formats.json "allow", by name)
  const isAllowed = id => (cur.allow || []).some(n => n.toLowerCase() === card(id).name.toLowerCase());
  const allowIds = () => (cur.allow || []).map(n => (DB.list.find(c => c.lname === n.toLowerCase()) || {}).id).filter(Boolean).sort(byName);
  const toggleAllow = id => { const n = card(id).name; cur.allow = isAllowed(id) ? cur.allow.filter(x => x.toLowerCase() !== n.toLowerCase()) : [...(cur.allow || []), n]; cur.dirty = true; draw(); };
  const editCard = id => {
    const now = limitIn(cur, id), note = cur.comments && cur.comments[id];
    showCard(id, { limit: now,
      stats: `<p class="small" style="margin-top:10px">${esc(cur.name)}: <b>${LIMN[now]}</b>${isAllowed(id) ? " · specially allowed" : ""}${note ? ` · <i>${esc(note)}</i>` : ""}</p>`,
      actions: [0, 1, 2, 3].map(v => `<button class="btn ${v === now ? "primary" : ""}" data-act="${v}">${LIMN[v]}</button>`).join("") +
        `<button class="btn ${isAllowed(id) ? "primary" : ""}" data-act="allow">${isAllowed(id) ? "✓ Specially allowed" : "Allow anyway"}</button>`,
      onAction: a => { if (a === "allow") return toggleAllow(id); const v = +a; v === 3 ? cur.limits.delete(id) : cur.limits.set(id, v); cur.dirty = true; draw(); } });
  };
  const draw = () => {
    const other = formats.find(f => f.id === cmp);
    // changes: every card restricted in either list whose limit differs
    const ids = new Set([...cur.limits.keys(), ...(other ? other.limits.keys() : [])]);
    const groups = [[], [], [], []];
    for (const id of ids) { const a = limitIn(other, id), b = limitIn(cur, id); if (a !== b) groups[b].push({ id, a, b }); }
    const changes = groups.reduce((n, g) => n + g.length, 0);
    const zoneCls = ["forb", "lim", "semi", "free"];
    app.innerHTML = `<div class="fbar"><select id="fsel">${formats.map(f => `<option value="${esc(f.id)}" ${f === cur ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select>
      <button class="btn" id="newf">${ico("plus")} New</button><button class="btn" id="importb">${ico("upload")} Import</button><button class="btn primary" id="fsave">${cur.dirty ? "Save changes" : "Save"}</button></div>
      <div class="panel"><div class="row">
        <label class="field">Name<input id="fn" type="text" value="${esc(cur.name)}"></label>
        <label class="field">Rules<select id="fr">${RULES.map(([v, n]) => `<option value="${v}" ${v === cur.rules ? "selected" : ""}>${n}</option>`).join("")}</select></label>
        <div class="small muted" style="flex:1;min-width:240px">${esc(cur.notes || "")}</div>
        <div class="stats"><div class="stat"><b>${[...cur.limits.values()].filter(v => v === 0).length}</b><span>forbidden</span></div>
          <div class="stat"><b>${[...cur.limits.values()].filter(v => v === 1).length}</b><span>limited</span></div>
          <div class="stat"><b>${[...cur.limits.values()].filter(v => v === 2).length}</b><span>semi-limited</span></div></div></div></div>
      <div id="importbox" class="panel" hidden><p class="small muted" style="margin-top:0">Paste an EDOPro <code>.lflist.conf</code> (lines like <code>12345678 1 --Card name</code>) or lines like <code>Pot of Greed 0</code> / <code>Card name: limited</code>. This replaces the list.</p>
        <textarea id="paste"></textarea><div class="row" style="margin-top:8px"><button class="btn" id="dopaste">Replace list</button><button class="btn" id="cancelpaste">Cancel</button></div></div>
      <div class="panel section" id="allowbox"><div class="row spread"><h2 style="margin:0">Specially allowed</h2><span class="small muted">newer cards allowed anyway</span></div>
        <div class="banzone allow">${allowIds().length ? `<div class="dgrid x12">${allowIds().map(id => tile(id, { limit: limitIn(cur, id) })).join("")}</div>` : '<div class="empty">None</div>'}</div>
        <div style="margin-top:10px"><input id="aq" type="text" placeholder="Allow another card…" style="min-width:240px"></div><div id="ares"></div></div>
      <div class="panel section"><div class="row spread"><h2 style="margin:0">Changes compared with
        <select id="csel">${formats.filter(f => f !== cur).map(f => `<option value="${esc(f.id)}" ${f.id === cmp ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></h2>
        <span class="small muted">${changes} change${changes === 1 ? "" : "s"}</span></div>
        ${changes ? `<div class="bangroups">${groups.map((g, v) => g.length ? `<div class="banzone ${zoneCls[v]}"><h4>Now ${LIMN[v].toLowerCase()} (${g.length})</h4><div class="dgrid x12">${g.sort((x, y) => byName(x.id, y.id)).map(x => tile(x.id, { limit: x.b, badge: `${["0", "1", "2", "3"][x.a]} → ${["0", "1", "2", "3"][x.b]}`, badgeCls: x.b < x.a ? "neg" : "pos" })).join("")}</div></div>` : "").join("")}</div>`
          : '<p class="muted">No differences.</p>'}
      </div>
      <details class="panel section" id="full" ${LS.get("fullopen", "") ? "open" : ""}><summary class="row spread" style="cursor:pointer"><h2 style="margin:0;display:inline">Full list (${cur.limits.size} cards)</h2>
        <span class="small muted">click to show or hide</span></summary>
        <div style="margin-top:10px"><input id="bq" type="text" placeholder="Add or find a card…" style="min-width:240px"></div><div id="bres"></div>
        <div class="bangroups" style="margin-top:10px">${[0, 1, 2].map(v => { const list = [...cur.limits].filter(([, n]) => n === v).map(([id]) => id).sort(byName);
          return `<div class="banzone ${zoneCls[v]}"><h4>${LIMN[v]} (${list.length})</h4>${list.length ? `<div class="dgrid x12">${list.map(id => tile(id, { limit: v })).join("")}</div>` : '<div class="empty">None</div>'}</div>`; }).join("")}</div>
        <p class="small muted">Click a card to read it or change its limit. Cards not listed can be played at 3.</p></details>`;
    $("#full").ontoggle = e => LS.set("fullopen", e.target.open ? "1" : "");
    $("#fsel").onchange = e => { if (cur.dirty && !confirm("Leave without saving your changes to this list?")) { e.target.value = cur.id; return; } cur = formats.find(f => f.id === e.target.value); cmp = defaultCompare(cur); draw(); };
    $("#csel").onchange = e => { cmp = e.target.value; draw(); };
    $("#fn").oninput = e => { cur.name = e.target.value; cur.dirty = true; };
    $("#fr").onchange = e => { cur.rules = e.target.value; cur.dirty = true; };
    $$(".bangroups .tile, #allowbox .banzone .tile", app).forEach(t => t.onclick = () => editCard(+t.dataset.id));
    $("#aq").oninput = e => {
      const q = e.target.value.toLowerCase().trim();
      $("#ares").innerHTML = q.length < 2 ? "" : `<div class="searchgrid" style="grid-template-columns:repeat(8,minmax(0,1fr));padding:10px 0">${DB.list.filter(c => c.lname.includes(q)).slice(0, 16).map(c => `<div>${tile(c.id, { limit: limitIn(cur, c.id) })}<div class="cap">${esc(c.name)}</div></div>`).join("")}</div>`;
      $$("#ares .tile").forEach(t => t.onclick = () => toggleAllow(+t.dataset.id));
    };
    $("#newf").onclick = () => {
      const n = prompt("Name of the new list (it starts as a copy of " + cur.name + "):"); if (!n) return;
      const f = { id: slug(n), name: n, rules: cur.rules, banlist: `formats/${slug(n)}.lflist.conf`, base: cur.id, limits: new Map(cur.limits), comments: {}, dirty: true };
      formats.unshift(f); cur = f; cmp = f.base; draw();
    };
    $("#importb").onclick = () => { $("#importbox").hidden = false; $("#paste").focus(); };
    $("#cancelpaste").onclick = () => $("#importbox").hidden = true;
    $("#bq").oninput = e => {
      const q = e.target.value.toLowerCase().trim();
      $("#bres").innerHTML = q.length < 2 ? "" : `<div class="searchgrid" style="grid-template-columns:repeat(8,minmax(0,1fr));padding:10px 0">${DB.list.filter(c => c.lname.includes(q)).slice(0, 16).map(c => `<div>${tile(c.id, { limit: limitIn(cur, c.id) })}<div class="cap">${esc(c.name)}</div></div>`).join("")}</div>`;
      $$("#bres .tile").forEach(t => t.onclick = () => editCard(+t.dataset.id));
    };
    $("#dopaste").onclick = () => {
      const lim = new Map(), bad = [];
      const byN = new Map(DB.list.map(c => [c.lname, c]));
      for (let line of $("#paste").value.split(/\r?\n/)) {
        line = line.trim(); if (!line || /^[#!$]/.test(line)) continue;
        let m = line.match(/^(\d{4,})\s+(\d)/);
        if (m) { lim.set(+m[1], +m[2]); continue; }
        m = line.match(/^(.+?)\s*[:\t,-]?\s*(0|1|2|forbidden|banned|limited|semi-limited|semi)\s*$/i);
        if (!m) { bad.push(line); continue; }
        const c = byN.get(m[1].trim().toLowerCase()); if (!c) { bad.push(m[1]); continue; }
        const w = m[2].toLowerCase(); lim.set(c.id, /^\d$/.test(w) ? +w : w.startsWith("semi") ? 2 : w === "limited" ? 1 : 0);
      }
      if (!lim.size) { toast("Nothing recognised", true); return; }
      cur.limits = lim; cur.dirty = true; draw();
      toast(`${lim.size} cards read${bad.length ? `, ${bad.length} lines not understood: ${bad.slice(0, 3).join("; ")}` : ""}`, bad.length > 0);
    };
    $("#fsave").onclick = async () => {
      if (needToken()) return;
      const groupsOut = [[0, "Forbidden"], [1, "Limited"], [2, "Semi-limited"]];
      const text = [`#[${cur.name}]`, `!${cur.name}`, ...groupsOut.flatMap(([v, h]) => [`#${h}`, ...[...cur.limits].filter(([, n]) => n === v).sort((a, b) => byName(a[0], b[0])).map(([id]) => `${id} ${v} --${card(id).name}`)])].join("\n") + "\n";
      try {
        $("#fsave").disabled = true;
        await putFile(cur.banlist, text, `Update banlist ${cur.name}`);
        const out = { formats: formats.map(({ id, name, rules, banlist, notes, base, comments, allow }) => ({ id, name, rules, banlist, ...(notes ? { notes } : {}), ...(base ? { base } : {}), ...(allow && allow.length ? { allow } : {}), ...(comments && Object.keys(comments).length ? { comments } : {}) })) };
        await putFile("formats/formats.json", JSON.stringify(out, null, 1) + "\n", `Update format ${cur.name}`);
        cur.dirty = false; toast("Format saved"); draw();
      } catch (e) { toast("Save failed: " + e.message, true); $("#fsave").disabled = false; }
    };
  };
  draw();
}

// Setup links (#/connect/…) carried the GitHub token; they were removed on 28 Dec 2026 and no longer work.
pages.connect = async (app) => { history.replaceState(null, "", location.pathname + "#/settings");
  app.innerHTML = '<div class="notice">Setup links are no longer used. To connect this device, paste your GitHub token in <a href="#/settings">Settings</a>.</div>'; };

function drawSettings(app) {
  app.innerHTML = `<div class="panel"><p class="small muted" style="margin-top:0">Stored only in this browser.</p><div class="form">
      <label class="field">GitHub owner<input id="owner" type="text" value="${esc(cfg.owner)}"></label>
      <label class="field">Repository<input id="repo" type="text" value="${esc(cfg.repo)}"></label>
      <label class="field" style="grid-column:span 2">Access token<input id="token" type="password" value="${esc(cfg.token)}" placeholder="github_pat_…"></label>
    </div>
    <div class="row section"><button class="btn primary" id="ssave">Save and test</button><button class="btn" id="sclear">Remove token</button><span id="smsg"></span></div></div>
    <div class="panel"><h2>Offline (phone app)</h2>
      <p class="small muted">The app keeps decks, the computer player, card scripts and pictures on this device, so you can play without internet.
      Duels you play offline are sent to GitHub when you're back online. Tests and saving decks need the internet.</p>
      <div id="offstatus" class="small"></div>
      <div class="row section"><button class="btn" id="offnow">${ico("download")} Update offline copy now</button><span id="offprog" class="small muted"></span></div></div>
    ${RELAY.url ? `<div class="panel"><h2>${ico("user")} Other players' accounts</h2><div id="acctadm"><p class="small muted">Loading…</p></div></div>` : ""}
    <div class="panel" ${RELAY.url ? "hidden" : ""}><h2>${ico("shield")} App password</h2>
      <p class="small muted">To share the app: anyone opening it on a new device must type this password once. Give it only to the people you share the app with.
      Changing decks, results or tests still needs your GitHub token, which stays on your devices. ${cfg.token ? "" : "Only a device with the token can set it."}</p>
      <div class="row"><input id="apppass" type="password" autocomplete="new-password" placeholder="${access && access.hash ? "New password" : "Password"}" aria-label="App password" style="flex:1;min-width:200px">
      <button class="btn primary" id="apppset">${access && access.hash ? "Change" : "Set password"}</button>${access && access.hash ? '<button class="btn" id="appprem">Remove</button>' : ""}</div>
      <p class="small muted" id="apppmsg">${access && access.hash ? "The app has a password." : "The app has no password: anyone with the link can open it."}</p></div>
    <div class="panel"><h2>Getting a token (once)</h2><ol class="small">
      <li>Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub → Settings → Fine-grained tokens → Generate new token</a>.</li>
      <li>Repository access: <b>Only select repositories</b> → <code>${esc(cfg.repo)}</code>.</li>
      <li>Permissions → Repository: <b>Contents: Read and write</b>, <b>Actions: Read and write</b> (Metadata: read is added automatically).</li>
      <li>Generate, copy and paste it above. It stays in this browser only; anyone using this browser profile can use it.</li></ol>
      <p class="small muted">Without a token you can browse decks and results (GitHub allows about 60 page loads per hour), but not save decks or start tests.</p></div>`;
  drawOfflineStatus();
  $("#offnow").onclick = async () => {
    if (isOffline()) return toast(offlineError("updating the offline copy").message, true);
    $("#offnow").disabled = true; await prepareOffline(true).catch(e => toast(e.message, true)); $("#offnow").disabled = false; drawOfflineStatus();
  };
  $("#ssave").onclick = async () => {
    if (!cfg.token && $("#token").value.trim()) LS.set("player", ""); // now it is the owner's device
    cfg.owner = $("#owner").value.trim(); cfg.repo = $("#repo").value.trim(); cfg.token = $("#token").value.trim(); cfg.branch = null;
    LS.set("owner", cfg.owner); LS.set("repo", cfg.repo); LS.set("token", cfg.token);
    Object.assign(Store, { decks: null, formats: null, runs: null, tree: null }); Store.runCache.clear(); Store.brains.clear();
    try {
      await checkRepo();
      if (!cfg.token) { $("#smsg").innerHTML = `<span class="pos">Connected to ${esc(cfg.repoInfo.full_name)} (read only, no token).</span>`; }
      else {
        $("#smsg").innerHTML = '<span class="muted">Connected, checking what the token may do…</span>';
        const write = await canWrite();
        let actions = true;
        try { await gh(repoPath("/actions/workflows?per_page=1")); } catch { actions = false; }
        $("#smsg").innerHTML = write
          ? `<span class="pos">Connected to ${esc(cfg.repoInfo.full_name)}: can save decks and formats${actions ? " and start tests" : ""}.</span>`
          : `<span class="neg">Connected, but this token cannot save files: give it <b>Contents: Read and write</b> for ${esc(cfg.repo)} on GitHub (Settings → Developer settings → Fine-grained tokens → edit), then test again.</span>`;
      }
      updateConn();
    } catch (e) { $("#smsg").innerHTML = `<span class="neg">${esc(e.message)}</span>`; }
  };
  drawAccountsAdmin($("#acctadm"));
  const passDo = async pass => { if (needToken()) return; const m = $("#apppmsg");
    if (pass !== "" && pass.length < 6) { toast("Choose at least 6 characters", true); return; }
    if (pass === "" && !confirm("Remove the app password? Anyone with the link can then open the app.")) return;
    m.textContent = "Saving…";
    try { await setAppPassword(pass); m.textContent = pass ? "Saved. In a minute or two, new devices will need it (this one is already unlocked)." : "Removed."; $("#apppass").value = ""; }
    catch (e) { m.textContent = "Could not save: " + e.message; } };
  $("#apppset").onclick = () => passDo($("#apppass").value);
  if ($("#appprem")) $("#appprem").onclick = () => passDo("");
  $("#sclear").onclick = () => { cfg.token = ""; LS.set("token", ""); $("#token").value = ""; updateConn(); toast("Token removed"); };
}

// The play page lives in play.js, tournaments (#/play/tournament) in tournament.js; both are loaded on first visit.
const loadScript = name => new Promise((ok, fail) => { const s = document.createElement("script"); s.src = name + (BUILD === "dev" ? "" : "?v=" + BUILD); s.onload = ok; s.onerror = () => fail(new Error(name + " failed to load")); document.head.appendChild(s); });
pages.play = async (app, arg, params) => {
  if (!window.playPage) await loadScript("play.js");
  if (arg === "tournament") { if (!window.tournamentPage) await loadScript("tournament.js"); return window.tournamentPage(app, params); }
  return window.playPage(app, arg, params);
};

// ------------------------------------------------------------------ router
async function updateConn() {
  const el = $("#conn");
  const waiting = lsJSON("duelsPending", []).length + await outboxCount();
  const wait = waiting ? ` · ${waiting} to send` : "";
  if (isOffline()) { el.className = "conn off"; el.innerHTML = ico("offline") + " Offline" + esc(wait); el.title = "Playing and browsing work. Saving and tests wait for the internet."; return; }
  el.className = "conn " + (cfg.token ? "ok" : "ro");
  el.href = isMember() ? "#/account" : "#/record";
  el.innerHTML = `${player() ? playerPic(player()) : ""}${esc(`${player() || "Register"}${cfg.token ? wait : ""}`)}`;
  if (isMember()) { el.title = "Your account: results, decks, password, log out"; return; }
  el.title = `${cfg.token ? waiting ? "Saved on this device, will be sent to GitHub. " : "Connected. " : "This device can't save to GitHub. "}Tap for your results`;
}
window.addEventListener("offline", () => { updateConn(); toast("You're offline. You can still play and browse; saving and tests wait for the internet."); });
window.addEventListener("online", async () => {
  updateConn();
  toast("Back online");
  await syncDuels(); await flushOutbox(); updateConn();
  refreshTree();
});

// ---- outbox: files to save on GitHub (full duel records), kept on the device until they are sent
const OUTBOX = "ygosim-outbox";
const outboxKey = path => location.origin + "/__ygosim_outbox/" + encodeURIComponent(path);
async function outboxCount() { try { return (await (await caches.open(OUTBOX)).keys()).length; } catch { return 0; } }
async function outboxAdd(path, text, message) {
  try { await (await caches.open(OUTBOX)).put(outboxKey(path), new Response(JSON.stringify({ path, text, message }))); } catch {}
  updateConn();
  return flushOutbox();
}
async function flushOutbox() {
  if (!cfg.token || isOffline() || flushOutbox.running) return false;
  flushOutbox.running = true;
  let all = true;
  try {
    const c = await caches.open(OUTBOX);
    for (const k of await c.keys()) {
      const x = await (await c.match(k)).json();
      try { await putFile(x.path, x.text, x.message); await c.delete(k); }
      catch (e) { all = false; if (e.offline || e.status === 401 || e.status === 403) break; console.warn("not sent yet:", x.path, e.message); }
    }
  } catch { all = false; } finally { flushOutbox.running = false; updateConn(); }
  return all;
}

// ---- offline copy: everything a duel needs (decks with their per-deck card data and combo books, card scripts and pictures)
const CARD_SCRIPTS = "https://raw.githubusercontent.com/ProjectIgnis/CardScripts/master/";
const ROOT_SCRIPTS = ["constant.lua", "utility.lua", "archetype_setcode_constants.lua", "card_counter_constants.lua",
  "cards_specific_functions.lua", "chain.lua", "debug_utility.lua", "deprecated_functions.lua", "proc_equip.lua",
  "proc_fusion.lua", "proc_fusion_spell.lua", "proc_gemini.lua", "proc_link.lua", "proc_maximum.lua", "proc_normal.lua",
  "proc_pendulum.lua", "proc_persistent.lua", "proc_ritual.lua", "proc_rush.lua", "proc_skill.lua", "proc_spirit.lua",
  "proc_synchro.lua", "proc_union.lua", "proc_workaround.lua", "proc_xyz.lua"]; // same list as engine/worker.js
const offline = { running: false, done: 0, total: 0, step: "" };
async function prepareOffline(manual = false) {
  if (offline.running || isOffline() || !("serviceWorker" in navigator)) return;
  if (!manual && navigator.connection && navigator.connection.saveData) return;
  const t = await repoTree().catch(() => null); if (!t) return;
  const key = t.commit + "/" + BUILD;
  if (!manual && LS.get("offline.ready", "") === key) return;
  Object.assign(offline, { running: true, done: 0, total: 0, step: "decks" });
  const show = () => { const el = $("#offprog"); if (el) el.textContent = offline.running ? `${offline.step}: ${offline.done}/${offline.total}` : ""; };
  const pool = async (items, fn) => {
    offline.total += items.length; let i = 0;
    await Promise.all(Array.from({ length: 6 }, async () => { while (i < items.length) { const x = items[i++]; try { await fn(x); } catch {} offline.done++; show(); } }));
  };
  try {
    await navigator.serviceWorker.ready;
    const decks = await loadDecks(); await loadFormats(); await loadCards();
    await pool(decks, async d => { await loadBrain(d.name); if (d.hasBook) await loadBook(d.name); });
    await loadDuels().catch(() => {});
    offline.step = "card scripts";
    const eng = await (await fetch("data/engine-cards.json")).json();
    const codes = new Set();
    for (const d of decks) for (const id of [...d.main, ...d.extra, ...d.side]) { codes.add(id); const a = eng.cards[id] && eng.cards[id][0]; if (a) codes.add(a); }
    await pool([...ROOT_SCRIPTS.map(n => CARD_SCRIPTS + n), ...[...codes].map(c => c)], async x => {
      if (typeof x === "string") return fetch(x);
      const r = await fetch(`${CARD_SCRIPTS}official/c${x}.lua`);
      if (!r.ok) await fetch(`${CARD_SCRIPTS}unofficial/c${x}.lua`);
    });
    offline.step = "card pictures";
    await pool([...codes].filter(id => DB.byId.has(id)), id => fetch(img(id), { mode: "no-cors" }));
    await pool([...new Set(allDecks().map(coverOf).filter(Boolean))], id => fetch(artImg(id), { mode: "no-cors" }));   // deck pictures
    saveSnapshot();
    LS.set("offline.ready", key); LS.set("offline.at", new Date().toISOString()); LS.set("offline.cards", String(codes.size)); LS.set("offline.decks", String(decks.length));
  } finally { offline.running = false; show(); const el = $("#offstatus"); if (el) drawOfflineStatus(); }
}
function drawOfflineStatus() {
  const el = $("#offstatus"); if (!el) return;
  const at = LS.get("offline.at", ""), standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  el.innerHTML = `${at ? `✓ Ready offline: ${esc(LS.get("offline.decks", "?"))} decks, ${esc(LS.get("offline.cards", "?"))} cards (scripts and pictures). Updated ${ago(at)}.` : "Not downloaded yet."}
    ${standalone ? "" : `<br><button type="button" class="btn sm" id="install">${ico("install")} Install the app</button>${DEVICE.ios ? " On iPhone the offline copy is only kept for the installed app." : ""}`}`;
  const b = $("#install", el); if (b) b.onclick = () => installSheet();
}
// ---- installing the app. Android and desktop Chrome/Edge let the page ask (one tap, then the phone's own question); iPhones have no such
// button, there the steps are shown; the browser inside WhatsApp, Instagram... can't install at all: from there the page opens in the real browser.
let installPrompt = null, installing = false;
const inApp = () => matchMedia("(display-mode: standalone)").matches || matchMedia("(display-mode: fullscreen)").matches || !!navigator.standalone;
const DEVICE = (() => { const u = navigator.userAgent, ios = /iPhone|iPad|iPod/.test(u) || (/Macintosh/.test(u) && navigator.maxTouchPoints > 1), android = /Android/.test(u);
  return { ios, android, phone: ios || android, inside: /FBAN|FBAV|FB_IAB|Instagram|Line\/|WhatsApp|Snapchat|TikTok|musical_ly|Messenger|Discord|Telegram|; wv\)/i.test(u) || (ios && /AppleWebKit/.test(u) && !/Safari\//.test(u)), firefox: /Firefox/.test(u), samsung: /SamsungBrowser/.test(u), safari: ios && !/CriOS|FxiOS|EdgiOS/.test(u) }; })();
const canInstall = () => !inApp() && (!!installPrompt || (DEVICE.phone && (DEVICE.ios || LS.get("installed", "") !== "1")));
function drawInstallButton() { const b = $("#getapp"); if (b) { b.hidden = !canInstall(); b.onclick = () => installSheet(); } }
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); installPrompt = e; LS.set("installed", ""); drawOfflineStatus(); drawInstallButton(); if (installSheet.draw) installSheet.draw(); });
window.addEventListener("appinstalled", () => { installPrompt = null; installing = false; LS.set("installed", "1"); drawInstallButton(); if (installSheet.draw) installSheet.draw("done"); else toast("YGOsim is on your home screen. Open it from there."); });
function installSheet(first = false) {
  if ($(".isheet")) return;
  const el = document.createElement("div"); el.className = "isheet"; el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", "Install YGOsim");
  const close = () => { el.remove(); installSheet.draw = null; LS.set("installSeen", String(Date.now())); }, url = location.origin + location.pathname;
  const step = (n, icon, text) => `<li><span class="isn">${n}</span><span class="isi"><svg class="ico" aria-hidden="true"><use href="#i-${icon}"/></svg></span><span>${text}</span></li>`;
  const manual = () => DEVICE.ios ? `<ol class="isteps">${step(1, "ios-share", DEVICE.safari ? "Tap <b>Share</b> in Safari's bar. Not there? Tap <b>•••</b> first, then <b>Share</b>." : "Tap <b>Share</b>, next to the address.")}${step(2, "ios-add", "Scroll down and tap <b>Add to Home Screen</b>.")}${step(3, "install", "Tap <b>Add</b>. Then open YGOsim from your home screen.")}</ol>
      ${DEVICE.ios && !cfg.token ? '<p class="small muted">On iPhone the app keeps its own data, so log in once more in the app.</p>' : ""}`
    : `<ol class="isteps">${step(1, "dots", DEVICE.firefox || DEVICE.samsung ? "Open the browser's <b>menu</b>." : "Tap the <b>⋮</b> menu at the top right.")}${step(2, "ios-add", "Tap <b>Install app</b> or <b>Add to Home screen</b>.")}${step(3, "install", "Tap <b>Install</b>. Then open YGOsim from your home screen.")}</ol><p class="small muted">Does the menu say <b>Open in Chrome</b>? Tap that first.</p>`;
  let hand = false;   // the steps by hand, after the button couldn't do it
  const draw = installSheet.draw = state => {
    const done = state === "done" || (!installPrompt && !installing && !DEVICE.ios && LS.get("installed", "") === "1");
    let body, act = "";
    if (done) { body = '<p class="isbig">Done! YGOsim is on your home screen.</p><p class="muted">Close the browser and open the app from there.</p>'; }
    else if (installing) { body = '<p class="isbig">Installing…</p><div class="jbar"><i class="isgo"></i></div><p class="muted">The icon appears on your home screen in a few seconds.</p>'; }
    else if (DEVICE.inside) {
      const open = DEVICE.android ? `intent://${url.replace(/^https?:\/\//, "")}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(url)};end` : `x-safari-${url}`;
      body = `<p>You opened YGOsim inside another app. Open it in ${DEVICE.android ? "Chrome" : "Safari"} first; there you can install it.</p>`;
      act = `<a class="btn primary big" href="${esc(open)}">Open in ${DEVICE.android ? "Chrome" : "Safari"}</a><button type="button" class="btn" data-copy>Copy the link</button>`;
    } else if (installPrompt) { act = '<button type="button" class="btn primary big" data-install>Install the app</button>'; body = '<p class="small muted">Free, no app store. Your phone asks once to confirm.</p>'.replace("phone", DEVICE.phone ? "phone" : "computer"); }
    else if (DEVICE.android && !DEVICE.firefox && !hand) { act = '<button type="button" class="btn primary big" data-install>Install the app</button>'; body = ""; }
    else body = manual();
    el.innerHTML = `<div class="ispanel"><img class="islogo" src="icons/app-192.png" alt="" width="72" height="72"><h2>${done ? "Installed" : "Get the YGOsim app"}</h2>
      ${done || installing ? "" : `<ul class="iswhy"><li>${ico("run")}<span>Opens at once, full screen</span></li><li>${ico("offline")}<span>Duels work without internet</span></li><li>${ico("play")}<span>More room for the duel field</span></li></ul>`}
      ${body}${act ? `<div class="isact">${act}</div>` : ""}<button type="button" class="link isskip" data-close>${done ? "Close" : first ? "Continue in the browser" : "Not now"}</button></div>`;
    $("[data-close]", el).onclick = close;
    const c = $("[data-copy]", el); if (c) c.onclick = async () => { try { await navigator.clipboard.writeText(url); toast("Link copied. Paste it in your browser."); } catch { prompt("Copy this link:", url); } };
    const b = $("[data-install]", el); if (b) b.onclick = async () => {
      if (!installPrompt) { b.disabled = true; b.textContent = "One moment…"; for (let i = 0; i < 12 && !installPrompt; i++) await new Promise(r => setTimeout(r, 250)); }   // the browser is still checking the app
      if (!installPrompt) { hand = true; draw(); return; }
      const e = installPrompt; installPrompt = null; e.prompt(); const { outcome } = await e.userChoice;
      if (outcome === "accepted") { installing = true; draw(); setTimeout(() => { if (installing) { installing = false; LS.set("installed", "1"); drawInstallButton(); draw("done"); } }, 20000); } else { hand = true; draw(); }
    };
  };
  draw(); document.body.append(el); el.onclick = e => { if (e.target === el) close(); };
  const k = e => { if (e.key === "Escape") { close(); removeEventListener("keydown", k); } }; addEventListener("keydown", k);
}
// The first time on a phone, before logging in (an iPhone app keeps its own login): once, and again after two weeks in the browser.
async function offerInstall() {
  drawInstallButton();
  if (inApp()) { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); return; }
  const page = location.hash.slice(2).split(/[/?]/)[0]; if (!DEVICE.phone || ["import", "connect"].includes(page) || $(".duel")) return;
  // the browser knows when the app is already on this phone
  if (navigator.getInstalledRelatedApps) try { if ((await navigator.getInstalledRelatedApps()).length) { LS.set("installed", "1"); drawInstallButton(); } } catch {}
  if (Date.now() - +LS.get("installSeen", "0") < 14 * 864e5 || LS.get("installed", "") === "1") return;
  installSheet(true);
}

// a player's own deck, saved through the relay (creator: the player)
async function saveMine(d, existing, rawName, done) {
  const nm = existing ? d.name : slug(rawName || "");
  if (!existing && !d.family) d.family = String(rawName || "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!nm) { toast("Give the deck a name", true); return; }
  if (!existing && await nameTaken(nm)) { toast(`A deck called “${nm}” already exists`, true); return; }
  const btn = $("#save"); if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
  try {
    d.name = nm; d.creator = player();
    if (d.cover && !hasCard(d, d.cover)) d.cover = 0;
    await relay("/deck", { method: "PUT", body: { name: nm, text: toYdk(d) } });
    RELAY.data = null; Store.decks = Store.all = null; if (done) done();
    toast("Saved " + deckFull(d)); location.hash = "#/deck/" + encodeURIComponent(nm);
  } catch (err) { toast("Save failed: " + err.message, true); if (btn) { btn.disabled = false; btn.textContent = "Save deck"; } }
}
// is there a deck with this name already? Asked to the newest saved data: two players may make one at the same time
async function nameTaken(nm) {
  if (deckByName(nm)) return true;
  if (((await relayData(true)).decks || []).some(x => x.file === nm)) return true;
  await repoTree(true).catch(() => {}); return !!(await getFile(`decks/${nm}.ydk`).catch(() => null));
}
// Everyone makes a new version the same way: a copy of a deck under their own name, opened in the editor
function makeVersion(d) {
  if (!isMember() && needToken()) return;
  const m = document.createElement("div"), me = player() || OWNER, used = new Set(versionsOf(d).map(x => variantOf(x).toLowerCase()));
  let def = `${me}'s version`, i = 2; while (used.has(def.toLowerCase())) def = `${me}'s version ${i++}`;
  const close = () => { m.remove(); document.removeEventListener("keydown", key); }, key = e => { if (e.key === "Escape") close(); };
  m.className = "modal"; m.setAttribute("role", "dialog"); m.setAttribute("aria-label", "Make my version");
  m.innerHTML = `<div class="box one"><form><h2>Make my version</h2><p class="small muted">A copy of ${esc(deckTitle(d))} (${esc(versionLabel(d))}) that is yours to change. It shows with the other versions of the deck, and in My decks.</p>
    <label class="field">Name of your version<input id="mvname" type="text" maxlength="40" required value="${esc(def)}" placeholder="e.g. more traps"></label>
    <p class="small neg" id="mverr" role="alert"></p><div class="row"><button class="btn primary">Make it and edit</button><button type="button" class="btn" data-close>Cancel</button></div></form></div>`;
  m.onclick = e => { if (e.target === m || e.target.closest("[data-close]")) close(); };
  document.addEventListener("keydown", key); document.body.appendChild(m); $("#mvname", m).select();
  $("form", m).onsubmit = async e => {
    e.preventDefault(); const label = $("#mvname", m).value.replace(/\s+/g, " ").trim(), err = t => { $("#mverr", m).textContent = t; }, btn = $("button.primary", m);
    if (!label) return err("Give your version a name.");
    if (used.has(label.toLowerCase())) return err("This deck already has a version with that name.");
    btn.disabled = true; err("");
    try {
      const base = slug(`${famOf(d)} ${label}`.replace(/['’]/g, "")).slice(0, 46) || slug(d.name + "-2"); let nm = base, k = 2; while (await nameTaken(nm)) nm = `${base}-${k++}`;
      const copy = { ...d, name: nm, family: famOf(d), variant: label, parent: d.name, creator: me };
      if (isMember()) { await relay("/deck", { method: "PUT", body: { name: nm, text: toYdk(copy) } }); RELAY.data = null; }
      else {
        await putFile(`decks/${nm}.ydk`, toYdk(copy), `Add deck ${nm} (version of ${d.name})`);
        await putFile(`decks/${nm}.txt`, toTxt(copy), `Add decklist ${nm}`);
        // copy the parent's per-deck card data (the old rule-based player's, frozen): the network reads it, so versions are compared on equal terms
        const brain = d.hasBrain ? await loadBrain(d.name) : null;
        if (brain) await putFile(`decks/${nm}.brain.json`, JSON.stringify({ ...brain, deck: nm, from: d.name }, null, 1) + "\n", `Card data for ${nm} (from ${d.name})`);
      }
      Store.decks = null; close(); toast("Your version is ready: now change the cards"); location.hash = "#/edit/" + encodeURIComponent(nm);
    } catch (x) { err("Could not make it: " + x.message); btn.disabled = false; }
  };
}
// ------------------------------------------------------------------ the Meta page for the other players
// The current meta only (with where it comes from), and a test of one of their decks against it, played in their own browser
// by the computer (both sides), like the background games of a tournament.
async function memberMeta(app) {
  const meta = await loadMeta(), ranked = meta.rows.filter(r => r.ranked), N = meta.rows.length;
  const mine = (Store.decks || []).filter(d => d.creator && sameName(d.creator, player()) && d.main.length >= 40);
  app.innerHTML = `<div class="panel"><h2>The current meta</h2>
      <p class="small">How strong each deck is today. These results come from the computer playing every deck against every other one, thousands of
      duels on GitHub's machines (both sides played by the computer), not from people's games. Tap a deck for its matchups.</p></div>
    <div class="panel section mytest"><h2>${ico("test")} Test one of my decks</h2>
      ${mine.length ? `<p class="small muted">Your deck plays against the decks of the tier list, the computer playing both sides, here in your browser. A few minutes; keep this page open.</p>
        <div class="row"><select id="mtdeck" style="flex:1;min-width:180px">${mine.map(d => `<option value="${esc(d.name)}">${esc(deckTitle(d))}${d.variant ? " · " + esc(d.variant) : ""}</option>`).join("")}</select>
        <select id="mtsize"><option value="2">Quick (2 duels per deck)</option><option value="4" selected>Normal (4 per deck)</option><option value="8">Precise (8 per deck)</option></select>
        <button class="btn primary" id="mtgo">Start</button></div><div id="mtout"></div>`
      : '<p class="small muted">Create a deck of your own first (Decks, New, or copy one from Other decks); then test it here against the meta.</p>'}</div>
    ${ranked.length ? `<div class="panel section"><h2>Tier list</h2>${TIERS.map(([t, , txt], i) => { const list = ranked.filter(r => tierOf(r.rate) === i);
      return list.length ? `<div class="tier t${i}"><div class="tname2"><b>${t}</b><small>${txt}</small></div><div class="tdecks">${list.map(r => `<a class="tdeck" href="#/deck/${encodeURIComponent(r.deck)}?tab=stats" title="${esc(deckFull(r.deck))}: tested against ${r.opp.length} of ${N - 1} decks">${deckArt(deckByName(r.deck))}<b>${pct(r.rate, 0)}</b><small>${esc(deckByName(r.deck) ? deckTitle(deckByName(r.deck)) : r.deck)}</small>${verBadge(deckByName(r.deck))}</a>`).join("")}</div></div>` : ""; }).join("")}</div>` : '<div class="panel empty">No meta yet.</div>'}`;
  if (!mine.length) return;
  let stop = null;
  $("#mtgo").onclick = async () => {
    if (stop) { stop(); return; }
    const deck = deckByName($("#mtdeck").value), per = +$("#mtsize").value, opps = ranked.map(r => deckByName(r.deck)).filter(d => d && d.name !== deck.name);
    if (!window.YGSPlay) await loadScript("play.js");
    await loadCards();
    const out = $("#mtout"), btn = $("#mtgo"), res = new Map(opps.map(o => [o.name, { w: 0, l: 0, d: 0 }])), jobs = [];
    for (const o of opps) for (let k = 0; k < per; k++) jobs.push({ o, first: k % 2 === 0 });
    let done = 0, alive = true; const workers = [];
    stop = () => { alive = false; workers.forEach(w => w.terminate()); stop = null; btn.textContent = "Start"; };
    btn.textContent = "Stop";
    const draw = () => {
      const t = [...res.values()].reduce((a, x) => ({ w: a.w + x.w, l: a.l + x.l, d: a.d + x.d }), { w: 0, l: 0, d: 0 }), n = t.w + t.l + t.d, rate = n ? (t.w + t.d / 2) / n : null;
      const rows = [...res].filter(([, x]) => x.w + x.l + x.d).sort((a, b) => (b[1].w - b[1].l) - (a[1].w - a[1].l));
      out.innerHTML = `<div class="jbar section"><i style="width:${(100 * done / jobs.length).toFixed(1)}%"></i></div>
        <p>${done < jobs.length && alive ? `Duel ${done} of ${jobs.length}…` : alive ? "Done." : "Stopped."} ${n ? `Your deck wins <b style="${heat(rate)}">${pct(rate, 0)}</b> of ${n} duels${done === jobs.length ? `: about <b>${TIERS[tierOf(rate)][0]}</b> in this meta` : ""}.` : ""}</p>
        ${rows.length ? `<div class="mtrows">${rows.map(([nm, x]) => { const d = deckByName(nm), r = (x.w + x.d / 2) / (x.w + x.l + x.d); return `<div class="mtrow"><span class="dname">${deckThumb(nm)}${esc(d ? deckTitle(d) : nm)}</span><span class="small muted">${x.w}–${x.l}${x.d ? "–" + x.d : ""}</span><b style="${heat(r)}">${pct(r, 0)}</b></div>`; }).join("")}</div>` : ""}`;
    };
    draw();
    const [bMine] = await Promise.all([loadBrain(deck.name).catch(() => null)]);
    const play = () => new Promise(resolve => {
      const next = () => {
        if (!alive) return resolve();
        const j = jobs.shift(); if (!j) return resolve();
        const go = async () => {
          const bOpp = await loadBrain(j.o.name).catch(() => null), [p0, p1, b0, b1] = j.first ? [deck, j.o, bMine, bOpp] : [j.o, deck, bOpp, bMine];
          const w = new Worker("engine/worker.js" + (BUILD === "dev" ? "" : "?v=" + BUILD)); workers.push(w);
          const end = winner => { w.terminate(); if (winner !== undefined) { const x = res.get(j.o.name); if (winner > 1) x.d++; else if ((winner === 0) === j.first) x.w++; else x.l++; } done++; draw(); next(); };
          w.onerror = () => end(undefined);
          w.onmessage = ev => { const r = ev.data; if (r.type === "error") end(undefined); else if (r.type === "done") end(r.winner); };
          w.postMessage({ type: "start", scriptBase: YGSPlay.SCRIPT_BASE, cardsUrl: new URL("data/engine-cards.json", location.href).href,
            cfg: { seed: Math.floor(Math.random() * 1e9), flags: YGSPlay.RULES.mr3, human: 0, main0: p0.main, extra0: p0.extra, main1: p1.main, extra1: p1.extra,
              think: false, auto: true, brain: YGSPlay.brainKV(b1), yourBrain: YGSPlay.brainKV(b0) } });
        };
        go().catch(() => { done++; draw(); next(); });
      };
      next();
    });
    const lanes = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    await Promise.all(Array.from({ length: lanes }, play));
    if (alive) { stop = null; btn.textContent = "Start again"; }
    draw();
  };
}

// ------------------------------------------------------------------ accounts (the relay: worker/, docs/relay.md)
// Other players have an account on the relay: they sign up with the club password, then log in with their name and password on any
// device. The relay saves their own decks, crate and duels in a private data repository; the owner's devices (with the GitHub token)
// keep saving to this repository as before, and see everyone's shared decks and duels too.
const RELAY = { url: null, data: null };
async function relayUrl() {
  if (RELAY.url !== null) return RELAY.url;
  const last = LS.get("relayUrl", "");   // the address of last time at once; a new one is read in the background
  if (last) { RELAY.url = last; fetch("relay.json?t=" + Date.now(), { cache: "no-store" }).then(r => r.ok ? r.json() : null).then(j => { if (j) { RELAY.url = String(j.url || "").replace(/\/+$/, ""); LS.set("relayUrl", RELAY.url); } }).catch(() => {}); return last; }
  try { const r = await fetch("relay.json?t=" + Date.now(), { cache: "no-store" }); RELAY.url = r.ok ? String((await r.json()).url || "").replace(/\/+$/, "") : ""; }
  catch { RELAY.url = LS.get("relayUrl", ""); } // offline: the last address seen
  LS.set("relayUrl", RELAY.url);
  return RELAY.url;
}
const sessionKey = () => LS.get("session", "");
const isMember = () => !cfg.token && !!sessionKey();   // a player with an account (not the owner)
async function relay(path, { method = "GET", body } = {}) {
  const url = await relayUrl(); if (!url) throw new Error("accounts are not set up yet");
  const headers = { "Content-Type": "application/json" };
  if (cfg.token) headers["X-GitHub-Token"] = cfg.token; else if (sessionKey()) headers.Authorization = "Bearer " + sessionKey();
  let r; try { r = await fetch(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); } catch { throw offlineError("reaching the accounts service"); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && isMember() && path !== "/login") { LS.set("session", ""); } // logged out elsewhere, or blocked
  if (!r.ok) { const e = new Error(j.error || "accounts service: error " + r.status); e.status = r.status; throw e; }
  return j;
}
// everything the players shared: { decks: [{ player, file, text }], crates: { name: [...] }, duels: [...] }
async function relayData(force = false) {
  if (RELAY.data && !force) return RELAY.data;
  const none = { decks: [], crates: {}, crateLists: {}, duels: [] };
  if (!(await relayUrl()) || (!cfg.token && !sessionKey())) return (RELAY.data = none);
  // the first time after opening the app: what this device saw last, at once; the newest follows and redraws the page if it differs
  const kept = !force && !RELAY.seen && lsJSON("relayData", null); RELAY.seen = true;
  if (kept) {
    RELAY.data = kept; const was = LS.get("relayData", "");
    relay("/data").then(async d => {
      const now = JSON.stringify(d); if (now === was) return;
      if (RELAY.data === kept) { RELAY.data = d; LS.set("relayData", now); }   // else something was saved meanwhile: that is newer still
      await routing.catch(() => {});
      await loadDecks(true); redrawQuietly();
    }).catch(() => {});
    return kept;
  }
  try { RELAY.data = await relay("/data"); try { LS.set("relayData", JSON.stringify(RELAY.data)); } catch {} }
  catch { RELAY.data = lsJSON("relayData", none); }
  return RELAY.data;
}
function accountScreen(app, mode = "login", name = "") {
  $$("[data-nav]").forEach(a => a.classList.remove("on"));
  document.body.classList.add("gate");   // no menu and no player name while nobody is logged in
  const su = mode === "signup", sw = !!LS.get("ownerToken", "") && !!name && !su;   // sw: the owner switching to a player's account
  const done = () => document.body.classList.remove("gate");
  if (sw) app.innerHTML = `<div class="who1 lock"><div class="panel">
    <h1 class="pwho">${playerPic(name, "big")}${esc(name)}</h1>
    <p class="small muted" style="margin-top:0">Player account. You'll see the app exactly as this player does, until you log out.</p>
    <form id="acctf" class="form1"><input id="aname" type="hidden" value="${esc(name)}">
      <label class="field">Password<input id="apass" type="password" autocomplete="current-password" required></label>
      <p id="acctm" class="small neg" role="alert"></p><button class="btn primary">Log in</button></form>
    <p class="small"><a href="#" id="acancel">${ico("back")} Cancel</a></p></div></div>`;
  else app.innerHTML = `<div class="who1 lock"><h1>${ico("shield")} YGOsim</h1><div class="panel">
    <div class="seg acctseg"><button type="button" data-m="login" aria-pressed="${!su}">Log in</button><button type="button" data-m="signup" aria-pressed="${su}">Create an account</button></div>
    <form id="acctf" class="form1">
      ${su ? `<label class="field">Club password<input id="aclub" type="password" autocomplete="off" required placeholder="The password ${OWNER} gave you"></label>` : ""}
      <label class="field">Player name<input id="aname" type="text" autocomplete="username" maxlength="24" required value="${esc(name)}" placeholder="${su ? "First name or nickname" : "Your player name"}"></label>
      <label class="field">${su ? "Choose your password" : "Password"}<input id="apass" type="password" autocomplete="${su ? "new-password" : "current-password"}" required minlength="${su ? 6 : 1}"></label>
      <p id="acctm" class="small neg" role="alert"></p><button class="btn primary">${su ? "Create my account" : "Log in"}</button></form>
    <p class="small muted">${su ? "Your decks and results are kept under this name and follow you on every device. Names and results are seen by the other players." : "New here? Choose “Create an account” and use the club password you were given."}</p>
    ${LS.get("ownerToken", "") ? `<p class="small"><a href="#" id="acancel">${ico("back")} Cancel, stay ${OWNER}</a></p>` : ""}</div></div>`;
  $$("[data-m]", app).forEach(b => b.onclick = () => accountScreen(app, b.dataset.m));
  $(su ? "#aclub" : name ? "#apass" : "#aname").focus();
  if ($("#acancel")) $("#acancel").onclick = e => { e.preventDefault(); done(); logOut(); };
  $("#acctf").onsubmit = async e => {
    e.preventDefault(); const btn = $("#acctf button.primary"), m = $("#acctm"); btn.disabled = true; m.textContent = "";
    try {
      const j = await relay(su ? "/signup" : "/login", { method: "POST", body: { club: su ? $("#aclub").value : undefined, name: $("#aname").value, password: $("#apass").value } });
      LS.set("session", j.session); setPlayer(j.name); RELAY.data = null; Store.decks = Store.all = null; done();
      toast(su ? `Welcome, ${j.name}` : `Logged in as ${j.name}`); location.hash = "#/decks"; route();
    } catch (err) { m.textContent = err.message === "wrong name or password" ? "Wrong password" : err.message; btn.disabled = false; }
  };
}
// The owner can see the app as a friend does: the GitHub key is put aside on this device while logged in to an account,
// and comes back at log out
async function asPlayer(name = "") {
  if (!cfg.token) return;
  LS.set("ownerToken", cfg.token); LS.set("token", ""); cfg.token = ""; LS.set("player", "");
  RELAY.data = null; Object.assign(Store, { decks: null, all: null, formats: null, runs: null, tree: null });
  history.replaceState(null, "", "#/decks"); accountScreen($("#app"), "login", name);
}
async function logOut() {
  try { await relay("/logout", { method: "POST" }); } catch {}
  const back = LS.get("ownerToken", "");
  if (back) { LS.set("token", back); LS.set("ownerToken", ""); cfg.token = back; Object.assign(Store, { formats: null, runs: null, tree: null }); }
  LS.set("session", ""); LS.set("player", back ? OWNER : ""); LS.set("relayData", ""); RELAY.data = null; Store.decks = Store.all = null;
  document.body.classList.remove("gate"); updateConn(); if (back) toast(`Back to ${OWNER}'s view`);
  location.hash = "#/decks"; route();
}
// a player's own account page (the owner has Settings instead)
function accountPage(app) {
  const me = player(), back = LS.get("ownerToken", "");
  const tile = (href, icon, t, sub) => `<a class="acttile" href="${href}">${ico(icon)}<b>${t}</b><small>${sub}</small></a>`;
  app.innerHTML = `<div class="who1"><h1 class="pwho">${playerPic(me, "big")}${esc(me)}</h1>
    <p class="small muted">Your account works on any device: log in with your name and password, your decks, crate and results follow you.</p>
    <div class="acttiles">
      ${tile("#/record", "chart", "My results", "Wins, losses, every duel")}
      ${tile("#/decks", "decks", "My decks", "Make, edit, copy decks")}
      ${tile("#/play", "play", "Play", "Duel the computer or Claude")}
      ${tile("#/players", "user", "Players", "Everyone's results")}
    </div>
    ${themePicker()}
    <details class="panel"><summary><b>Change my password</b></summary>
    <form id="apw" style="margin-top:10px">
      <label class="field">Current password<input id="aold" type="password" autocomplete="current-password" required></label>
      <label class="field">New password<input id="anew" type="password" autocomplete="new-password" minlength="6" required></label>
      <p class="small" id="apwm" role="alert"></p><button class="btn primary">Change password</button></form></details>
    <div class="panel"><button class="btn" id="alogout">Log out</button>${back ? `<p class="small muted" style="margin:6px 0 0">You go back to ${esc(OWNER)}'s account.</p>` : ""}
      ${back ? "" : `<p class="small muted" style="margin:6px 0 0">On a shared device, log out when you're done.</p>`}</div></div>`;
  $$(".acttile[href='#/decks']", app).forEach(a => a.onclick = () => LS.set("decks.tab", "mine"));
  $("#alogout").onclick = logOut;
  $("#apw").onsubmit = async e => { e.preventDefault(); const m = $("#apwm");
    try { await relay("/password", { method: "POST", body: { old: $("#aold").value, password: $("#anew").value } }); m.className = "small pos"; m.textContent = "Password changed."; e.target.reset(); }
    catch (err) { m.className = "small neg"; m.textContent = err.message; } };
}
// the owner's panel in Settings: club password and accounts
async function drawAccountsAdmin(el) {
  if (!el) return;
  const url = await relayUrl();
  if (!url) { el.innerHTML = '<p class="small muted">Accounts for other players need the relay (see docs/relay.md). Not installed yet.</p>'; return; }
  let a; try { a = await relay("/admin/accounts"); } catch (e) { el.innerHTML = `<p class="small neg">The accounts service did not answer: ${esc(e.message)}</p>`; return; }
  el.innerHTML = `<p class="small muted">${a.open ? "Sign-ups are open: new players create an account with the club password." : "Sign-ups are closed: set a club password to open them."}</p>
    <div class="row"><input id="clubp" type="password" autocomplete="new-password" placeholder="${a.open ? "New club password" : "Club password"}" aria-label="Club password" style="flex:1;min-width:180px">
      <button class="btn primary" id="clubset">${a.open ? "Change" : "Open sign-ups"}</button>${a.open ? '<button class="btn" id="clubclose">Close sign-ups</button>' : ""}</div>
    ${a.accounts.length ? `<table class="section"><thead><tr><th>Player</th><th>Since</th><th></th></tr></thead><tbody>${a.accounts.map(x => `<tr><td>${esc(x.name)}${x.blocked ? ' <span class="tag bad">blocked</span>' : ""}</td><td class="small muted">${esc(String(x.created || "").slice(0, 10))}</td>
      <td class="row" style="justify-content:flex-end"><button class="link small" data-reset="${esc(x.name)}">new password</button><button class="link small ${x.blocked ? "" : "neg"}" data-block="${esc(x.name)}" data-on="${x.blocked ? "" : "1"}">${x.blocked ? "unblock" : "block"}</button></td></tr>`).join("")}</tbody></table>` : '<p class="small muted section">No accounts yet.</p>'}`;
  const club = async p => { try { await relay("/admin/club", { method: "POST", body: { password: p } }); toast(p ? "Club password saved" : "Sign-ups closed"); drawAccountsAdmin(el); } catch (e) { toast(e.message, true); } };
  $("#clubset", el).onclick = () => { const p = $("#clubp", el).value; if (p.length < 6) return toast("Choose at least 6 characters", true); club(p); };
  if ($("#clubclose", el)) $("#clubclose", el).onclick = () => club("");
  $$("[data-reset]", el).forEach(b => b.onclick = async () => { const p = prompt(`New password for ${b.dataset.reset} (at least 6 characters). Give it to them; they can change it after logging in.`); if (!p) return;
    try { await relay("/admin/reset", { method: "POST", body: { name: b.dataset.reset, password: p } }); toast("Password changed"); } catch (e) { toast(e.message, true); } });
  $$("[data-block]", el).forEach(b => b.onclick = async () => { if (b.dataset.on && !confirm(`Block ${b.dataset.block}? They are logged out everywhere and can't log in.`)) return;
    try { await relay("/admin/block", { method: "POST", body: { name: b.dataset.block, blocked: !!b.dataset.on } }); drawAccountsAdmin(el); } catch (e) { toast(e.message, true); } });
}

// ------------------------------------------------------------------ app password
// The site is a public page: the password keeps people without it out of the app (they can't open it on a new device), and the
// GitHub token stays on the owner's devices (typed in Settings): changing anything needs it.
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const unhex = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
async function pbkdf2(pass, salt, iter, usage) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits", "deriveKey"]);
  const p = { name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" };
  return usage ? crypto.subtle.deriveKey(p, base, { name: "AES-GCM", length: 256 }, false, usage) : crypto.subtle.deriveBits(p, base, 256);
}
let access = undefined; // site/access.json: { salt, hash, iter } when the app has a password
async function loadAccess() {
  if (access !== undefined) return access;
  try { const r = await fetch("access.json?t=" + Date.now(), { cache: "no-store" }); access = r.ok ? await r.json() : null; }
  catch { access = LS.get("accessFile", "") ? JSON.parse(LS.get("accessFile", "")) : null; } // offline: the last one seen
  if (access) LS.set("accessFile", JSON.stringify(access));
  return access;
}
const unlocked = async () => { const a = await loadAccess(); return !a || !a.hash || LS.get("access", "") === a.hash; };
function lockScreen(app) {
  $$("[data-nav]").forEach(a => a.classList.remove("on"));
  app.innerHTML = `<div class="who1 lock"><h1>${ico("shield")} YGOsim</h1><div class="panel"><p>This app is private. Enter the password you were given.</p>
    <form id="lockf" class="row"><input id="lockp" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" style="flex:1">
    <button class="btn primary">Open</button></form><p id="lockm" class="small neg"></p></div></div>`;
  $("#lockp").focus();
  $("#lockf").onsubmit = async e => {
    e.preventDefault(); const a = access;
    const h = hex(await pbkdf2($("#lockp").value, unhex(a.salt), a.iter || 150000));
    if (h === a.hash) { LS.set("access", h); route(); } else { $("#lockm").textContent = "Wrong password."; $("#lockp").select(); }
  };
}
async function setAppPassword(pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iter = 150000;
  const a = pass ? { salt: hex(salt), iter, hash: hex(await pbkdf2(pass, salt, iter)), note: "App password (PBKDF2-SHA256). Set in Settings." } : { hash: "", note: "No app password." };
  await putFile("site/access.json", JSON.stringify(a, null, 1) + "\n", pass ? "App password changed" : "App password removed");
  if (a.hash) LS.set("access", a.hash); access = a; LS.set("accessFile", JSON.stringify(a));
}

async function route(quiet = false) {
  document.body.classList.remove("gate");
  touched = false;
  window.onbeforeunload = null;
  const app = $("#app"); app.onclick = null;
  const [path, query] = location.hash.slice(1).split("?");
  const parts = (path || "/decks").split("/").filter(Boolean);
  const page = parts[0] || "decks", arg = parts[1] ? decodeURIComponent(parts[1]) : "";
  const navKey = { deck: "decks", edit: "decks", run: "meta", test: "meta", record: "play", players: "play", player: "play", import: "play", formats: "settings", jobs: "computer", training: "computer", stats: "computer", ideas: "computer" }[page] || page;
  $$("[data-nav]").forEach(a => a.classList.toggle("on", a.dataset.nav === navKey));
  if (!pages[page]) { location.hash = "#/decks"; return; }
  if (await relayUrl()) { if (!cfg.token && !sessionKey() && page !== "connect") return accountScreen(app); }   // accounts: log in first
  else if (!(await unlocked())) return lockScreen(app);
  document.body.classList.toggle("member", isMember());
  if (!player() && !["player", "settings", "connect", "import"].includes(page)) { location.replace("#/player?next=" + encodeURIComponent(location.hash || "#/decks")); return; }
  if (quiet !== true) app.innerHTML = '<p class="muted">Loading…</p>';   // quiet: the page stays until the new one is ready
  try { await pages[page](app, arg, new URLSearchParams(query || "")); window.scrollTo(0, 0); if (page === "settings" && $("#setts")) $("#setts").scrollIntoView(); }
  catch (e) {
    console.error(e);
    app.innerHTML = e.offline ? `<div class="notice">${ico("offline")} ${esc(e.message)}</div><p><a class="btn" href="#/play">Play a duel</a> <a class="btn" href="#/decks">Decks</a></p>`
      : `<div class="notice err">${esc(e.message)}</div>${e.status === 404 || /not found/i.test(e.message) || e.status === 401 ? '<p><a class="btn" href="#/settings">Check settings</a></p>' : ""}`;
  }
}
let routing = Promise.resolve(), touched = false; // touched: you did something on this page since it was drawn
for (const ev of ["pointerdown", "keydown"]) window.addEventListener(ev, () => { touched = true; }, { capture: true, passive: true });
// Browsers keep the site's files for a while after a new version is published. version.txt is always read fresh; when it
// differs from this page's version, the page reloads: at once if you are not busy on it, else when you go to another page.
const BUILD = document.documentElement.dataset.build || "dev";
let newBuild = "";
function updateSite() {
  try { if (sessionStorage.getItem("ygosim.build") === newBuild) return false; sessionStorage.setItem("ygosim.build", newBuild); } catch { return false; } // once per version
  location.reload(); return true;
}
async function checkBuild() {
  if (BUILD === "dev" || document.hidden) return;
  const r = await fetch("version.txt", { cache: "no-store" }).catch(() => null), v = r && r.ok ? (await r.text()).trim() : "";
  if (!v || v === BUILD) return;
  newBuild = v;
  if (!touched && !$(".modal, .isheet") && !$(".duel")) updateSite();
}
document.addEventListener("visibilitychange", checkBuild);
window.addEventListener("hashchange", () => { if (newBuild && updateSite()) return; routing = route(); });
updateConn();
// light / dark theme (dark by default; index.html applies it before the first paint), chosen in Settings (players: on their account page)
function themePicker() {
  const cur = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  return `<div class="panel tpick"><b>${ico("sun")} Appearance</b><div class="seg" role="group" aria-label="Appearance">${[["dark", "Dark"], ["light", "Light"]].map(([v, t]) => `<button type="button" data-theme="${v}" aria-pressed="${v === cur}">${t}</button>`).join("")}</div></div>`;
}
document.addEventListener("click", e => { const b = e.target.closest("[data-theme]"); if (!b) return;
  document.documentElement.dataset.theme = b.dataset.theme; LS.set("theme", b.dataset.theme);
  $$("[data-theme]").forEach(x => x.setAttribute("aria-pressed", x.dataset.theme === b.dataset.theme)); });
(async () => {
  // the offline app (sw.js): only for published versions, so local development isn't cached
  if ("serviceWorker" in navigator && BUILD !== "dev") navigator.serviceWorker.register("sw.js").catch(e => console.warn("offline app not available", e));
  loadCards().catch(() => {});
  if (await readSnapshot()) refreshTree();
  routing = route();
  offerInstall();
  checkBuild();
  await routing;
  await syncDuels(); await flushOutbox(); updateConn();
  loadFaces().catch(() => {});
  setTimeout(() => prepareOffline().catch(() => {}), 8000); // keep the offline copy up to date, quietly
})();
