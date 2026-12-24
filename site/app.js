// YGOsim web interface. Everything is stored in the GitHub repository:
//   decks/<name>.ydk (+ .txt, .brain.json), formats/*, results/runs/<id>/run.json (tests), results/duels.json (your duels)
// Three areas: Play (you against the computer), Training (makes the computer good), Meta (tests how good decks are).
// Tests and training run as GitHub Actions workflows started from here.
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
const artTag = id => `<span class="art k-${kind(card(id))}"><span class="tname">${esc(card(id).name)}</span><img class="full" loading="lazy" decoding="async" src="${img(+id)}" alt="" onerror="this.remove()"></span>`;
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
      const files = [], keep = new Set();
      for (const [p, e] of t.map) {
        if (!/^(decks|formats|results)(\/|$)/.test(p)) continue;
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
    const x = await (await caches.open("ygosim-snapshot")).match(SNAP()); if (!x) return false;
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
  if (any(/^formats\//)) await loadFormats(true);
  if (any(/^results\/runs/)) Store.runs = null;
  if (any(/^results\/duels/)) Store.duels = null;
  const page = location.hash.slice(2).split(/[/?]/)[0] || "decks";
  if (["decks", "deck", "meta", "training", "record", "run", "play"].includes(page) && !touched && !$(".modal") && !$(".duel, .sidescreen")) { const y = scrollY; await route(); scrollTo(0, y); }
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
function needToken() { if (!cfg.token) { toast("Add a GitHub token here, in Settings, to save or start runs.", true); location.hash = "#/settings"; return true; } return false; }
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
  if (isOffline()) throw offlineError("starting fights and training on GitHub");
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
  const { cards } = await (have || await get()).json();
  if (have) setTimeout(() => get().catch(() => {}), 5000);
  for (const [id, name, type, atk, def, level, race, attr] of cards) {
    const c = { id, name, type, atk, def, level, race, attr, text: "", lname: name.toLowerCase() };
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
  const d = { name, format: "", cover: 0, family: "", era: "", variant: "", tweak: "", parent: "", main: [], extra: [], side: [] };
  let zone = "main";
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    if (line === "#main") { zone = "main"; continue; }
    if (line === "#extra") { zone = "extra"; continue; }
    if (line === "!side") { zone = "side"; continue; }
    if (line.startsWith("#format")) { d.format = line.slice(7).trim(); continue; }
    if (line.startsWith("#cover")) { d.cover = parseInt(line.slice(6), 10) || 0; continue; }
    const vm = line.match(/^#(family|era|variant|tweak|parent)\s+(.*)$/);
    if (vm) { d[vm[1]] = vm[2].trim(); continue; }
    if (line[0] === "#" || line[0] === "!") continue;
    if (/^\d+$/.test(line)) d[zone].push(+line);
  }
  return d;
}
// ------------------------------------------------------------------ deck versions
// Versions of one deck are separate deck files sharing a #family, described on three levels:
//   era (e.g. 2011 / 2015), variant (a twist: "Hero" vs "pure") and tweak (a slight change: "more traps").
// #parent names the deck a version was made from (used for the card differences).
const VERSION_KEYS = ["family", "era", "variant", "tweak", "parent"];
const famOf = d => d.family || d.name;
const eraOf = d => d.era || ((d.format || "").match(/^(\d{4})/) || [])[1] || "";
const variantOf = d => d.variant || "standard";
const versionsOf = d => allDecks().filter(x => famOf(x) === famOf(d) && (!x.archived || x.name === d.name)).sort(versionOrder);
function versionOrder(a, b) {
  return eraOf(a).localeCompare(eraOf(b)) || (a.variant || "").localeCompare(b.variant || "") || (a.tweak || "").localeCompare(b.tweak || "") || a.name.localeCompare(b.name);
}
// Short label of a version inside its family: only the levels that differ between its versions.
function versionLabel(d) {
  const vs = versionsOf(d), parts = [];
  if (new Set(vs.map(eraOf)).size > 1 || (vs.length === 1 && eraOf(d))) parts.push(eraOf(d) || "no era");
  if (new Set(vs.map(variantOf)).size > 1 || d.variant) parts.push(variantOf(d));
  if (d.tweak) parts.push(d.tweak);
  return parts.join(" · ") || d.name;
}
// Versions are equal; the one you used last stands for the deck (remembered on this device), else one from your crate.
const activeVersion = (d, among = versionsOf(d)) => { const last = LS.get("version." + famOf(d), ""); return among.find(x => x.name === last) || among.find(x => x.mine) || among[0] || d; };
const useVersion = d => { if (d && versionsOf(d).length > 1) LS.set("version." + famOf(d), d.name); };
const deckTitle = d => versionsOf(d).length > 1 ? famOf(d) : d.name;
// Label on the switch: just the variant when that tells the versions apart
function shortLabel(d) {
  const vs = versionsOf(d);
  return new Set(vs.map(variantOf)).size === vs.length ? variantOf(d) : versionLabel(d).replace(/^no era( · )?/, "") || "base";
}
// Switch between the versions of a deck: buttons with data-ver, or links when `link` gives an address
function versionTabs(d, link) {
  const vs = versionsOf(d); if (vs.length < 2) return "";
  return `<div class="vtabs" role="group" aria-label="Versions of ${esc(famOf(d))}">${vs.map(x => { const at = `class="${x === d ? "on" : ""}" title="${esc(x.name)}"`, on = x === d;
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
  return ["#created by YGOsim", ...(d.format ? ["#format " + d.format] : []), ...(d.cover ? ["#cover " + d.cover] : []), ...VERSION_KEYS.filter(k => d[k]).map(k => `#${k} ${d[k]}`), "#main", ...d.main, "#extra", ...d.extra, "!side", ...d.side].join("\n") + "\n";
}
function toTxt(d) {
  const out = [];
  if (d.format) out.push("# format " + d.format);
  if (d.cover) out.push(`# cover ${d.cover} ${card(d.cover).name}`);
  for (const k of VERSION_KEYS) if (d[k]) out.push(`# ${k} ${d[k]}`);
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
const coverButton = d => `<button class="coverbtn" id="cover" title="Change the deck image" aria-label="Change the deck image">${coverOf(d) ? artTag(coverOf(d)) : '<span class="art"></span>'}<i>✎</i></button>`;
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
// decks/crate.json lists the decks the user owns ("my crate"); all others are training opponents.
async function loadCrate() { const c = await getJSON("decks/crate.json").catch(() => null); return new Set((c && c.decks) || []); }
// change(set) edits the newest saved list of deck names
async function saveDeckNames(path, change, message) {
  await repoTree(true);
  const f = await getFile(path), set = new Set(f ? JSON.parse(f.text).decks : []);
  change(set);
  const text = JSON.stringify({ decks: [...set].sort() }, null, 1) + "\n";
  if (!f || f.text !== text) await putFile(path, text, message);
  return set;
}
async function saveCrate(change, message) {
  const set = await saveDeckNames("decks/crate.json", change, message);
  for (const d of allDecks()) d.mine = set.has(d.name);
}
// decks/archive.json lists the decks put away: Store.decks (lists, pickers, meta, training) leaves them out,
// allDecks() and deckByName() still know them, for old duels and tests.
const allDecks = () => Store.all || Store.decks || [];
async function setArchived(d, on) {
  if (on && (Store.decks || []).length < 3) throw new Error("keep at least two decks");
  const set = await saveDeckNames("decks/archive.json", s => on ? s.add(d.name) : s.delete(d.name), `${on ? "Archive" : "Restore"} ${d.name}`);
  for (const x of allDecks()) x.archived = set.has(x.name);
  Store.decks = allDecks().filter(x => !x.archived);
  Store.meta = Store.metaP = null;
}
async function loadDecks(force = false) {
  if (Store.decks && !force) return Store.decks;
  const files = await listDir("decks");
  const names = files.filter(f => f.name.endsWith(".ydk")).map(f => f.name.slice(0, -4));
  const brainSet = new Set(files.filter(f => f.name.endsWith(".brain.json")).map(f => f.name.slice(0, -11)));
  const txtSet = new Set(files.filter(f => f.name.endsWith(".txt")).map(f => f.name.slice(0, -4)));
  const bookSet = new Set(files.filter(f => f.name.endsWith(".book.json")).map(f => f.name.slice(0, -10)));
  const crate = await loadCrate(), away = new Set(((await getJSON("decks/archive.json").catch(() => null)) || {}).decks || []);
  const decks = await Promise.all(names.map(async n => {
    const f = await getFile(`decks/${n}.ydk`);
    const d = parseYdk(f ? f.text : "", n);
    d.sha = f && f.sha; d.hasBrain = brainSet.has(n); d.hasTxt = txtSet.has(n); d.mine = crate.has(n); d.hasBook = bookSet.has(n); d.archived = away.has(n);
    return d;
  }));
  Store.all = decks.sort((a, b) => a.name.localeCompare(b.name));
  Store.decks = Store.all.filter(d => !d.archived);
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
  return mergeDuels(Store.duels, lsJSON("duelsPending", []));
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
  for (const n of [...saved, ...(await loadAllDuels()).map(playerOf), ...lsJSON("playersHere", [])]) if (validName(n) && !out.some(x => sameName(x, n))) out.push(n);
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
const dots = duels => `<span class="dots">${duels.map(x => `<i class="${x.r}" title="${esc(`${RES[x.r][1]}: ${x.me} vs ${x.ai}`)}">${RES[x.r][0]}</i>`).join("")}</span>`;
const deckName = n => deckByName(n) ? `<a class="dname" href="#/deck/${encodeURIComponent(n)}">${deckThumb(n)}<b>${esc(n)}</b></a>` : `<span class="dname muted">${esc(n)} (deleted)</span>`;
const ago = t => { const m = Math.max(0, Math.round((Date.now() - new Date(t)) / 60000)); return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} day${Math.round(m / 1440) === 1 ? "" : "s"} ago`; };
const dur = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
// Overview of a set of duels: totals, then a table per opponent (or per own deck), then every duel.
function duelsView(el, duels, by, redraw) {
  const t = tally(duels), first = tally(duels.filter(x => x.first)), second = tally(duels.filter(x => !x.first));
  const table = (title, key) => { const rows = [...groupBy(duels, x => x[key])].map(([k, v]) => [k, tally(v), v]).sort((a, b) => b[1].n - a[1].n || b[1].rate - a[1].rate);
    return `<div class="panel"><h2>${title}</h2><table class="compact"><thead><tr><th>Deck</th><th class="num" title="Your wins – the computer's wins">You–CPU</th><th class="num">Win rate</th><th class="hidem">Last duels</th></tr></thead><tbody>${rows.map(([k, r, v]) =>
      `<tr><td>${deckName(k)}</td><td class="num">${score(r)}</td><td class="num wr" style="${heat(r.rate)}">${pct(r.rate, 0)}</td><td class="hidem">${dots(v.slice(0, 5))}</td></tr>`).join("")}</tbody></table></div>`; };
  el.innerHTML = `<div class="panel"><div class="stats"><div class="stat"><b>${pct(t.rate, 0)}</b><span>your win rate</span></div><div class="stat"><b>${score(t)}</b><span>you–computer in ${t.n} duel${t.n === 1 ? "" : "s"}</span></div>
      <div class="stat"><b>${first.n ? pct(first.rate, 0) : "–"}</b><span>going first (${first.n})</span></div><div class="stat"><b>${second.n ? pct(second.rate, 0) : "–"}</b><span>going second (${second.n})</span></div>
      <div class="stat"><b>${(duels.reduce((a, x) => a + x.turns, 0) / t.n).toFixed(1)}</b><span>avg turns</span></div><div class="stat">${dots(duels.slice(0, 10))}<span>latest first</span></div></div></div>
    <div class="${by.length > 1 ? "grid2 " : ""}section">${by.map(([k, title]) => table(title, k)).join("")}</div>
    <div class="panel section"><h2>All duels</h2><div class="duels">${duels.map(x => `<div class="duelrow"><span class="tag ${RES[x.r][2]}" title="${RES[x.r][1]} · you–computer">${RES[x.r][3]}</span><span class="who">${deckThumb(x.me)}<span>${esc(x.me)}</span> <span class="muted">vs</span> ${deckThumb(x.ai)}<span>${esc(x.ai)}</span></span>
      <span class="muted small what">${x.game ? `match, game ${x.game} · ` : ""}turn ${x.turns} · went ${x.first ? "first" : "second"}${x.why ? " · " + esc(x.why) : ""}${x.helped ? ` · 🤖 helped ${x.helped}×` : ""} · ${fmtDate(x.at)}</span><button type="button" class="btn sm" data-del="${esc(x.id)}" title="Remove this duel from your results" aria-label="Remove this duel">×</button></div>`).join("")}</div></div>`;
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

// ------------------------------------------------------------------ training state
// Fingerprint of main + extra deck; the same as scripts/decksig.py (FNV-1a, 32 bits).
function deckSig(d) {
  const z = a => [...a].sort((x, y) => x - y).join(","), text = z(d.main) + "|" + z(d.extra);
  let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}
function trainState(d, brain) {
  if (!brain) return "new";
  const t = brain.training || {};
  return t.list && t.list !== deckSig(d) ? "changed" : (t.player || 2) !== PLAYER ? "rules" : "ok";
}
const PLAYER = 3; // version of the computer's rules, as in scripts/decksig.py
const TRAIN_WHY = { rules: "The computer's rules improved since its training", new: "Not trained yet", changed: "List changed since its training", ok: "Up to date" };
const rulesOf = d => ((d && formatOf(d)) || (Store.formats || [])[0] || {}).rules || "mr3";
const startTraining = d => dispatch("train.yml", { deck: d.name, opponents: "all", minutes: "165", games: "20", rules: rulesOf(d), fresh: "false" });

// ------------------------------------------------------------------ the meta: newest result of every matchup, over all tests
async function loadMeta() {
  const ids = await loadRunList(), decks = Store.decks;
  const tests = (await Promise.all(ids.slice(0, 40).map(id => loadSummary(id).catch(() => null)))).filter(r => r && r.brains);
  // Only games of the strongest player count, as soon as they cover most decks well enough to rank them; until then the older tests.
  const by = k => tests.filter(r => (r.agent === "search") === (k === "search") && r.agent !== "net");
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
const TIERS = [["S", 0.6, "60% or more"], ["A", 0.55, "55–60%"], ["B", 0.5, "50–55%"], ["C", 0.4, "40–50%"], ["D", 0, "under 40%"]];
const tierOf = rate => TIERS.findIndex(t => rate >= t[1]);
const tierBadge = m => { const t = tierOf(m.rate); return `<span class="tbadge t${t}" title="Tier: ${TIERS[t][0]}, ${TIERS[t][2]}">${TIERS[t][0]}</span>`; };
const timeText = m => m < 100 ? `${m} min` : `${Math.round(m / 60)} h`;
const testMinutes = (pairs, games, slow) => slow ? Math.round(4 + Math.max(1, pairs / 60) * games * 9 / 60) : Math.max(4, Math.round(4 + pairs * games / 5000));

// ------------------------------------------------------------------ choosing decks
// One picker for every place that asks for a deck: pictures, search (deck, version or card name) and filters.
const deckByName = n => allDecks().find(d => d.name === n);
const DECK_FILTERS = [["all", "All", () => true], ["mine", "📦 My crate", d => d.mine], ["others", "Training decks", d => !d.mine], ["trained", "🧠 Trained", d => d.hasBrain], ["untrained", "Not trained", d => !d.hasBrain],
  ["legal", "Legal", d => !validate(d).length], ["illegal", "⚠ Not legal", d => validate(d).length > 0]];
const plain = s => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
// null: no match; "": the deck itself matches; else the name of a card in the deck that matches
function deckMatch(d, query) {
  const words = plain(query).split(" ").filter(Boolean);
  if (!words.length) return "";
  const own = plain([d.name, d.family, d.era, d.variant, d.tweak, formatOf(d)?.name || d.format].join(" "));
  if (words.every(w => own.includes(w))) return "";
  for (const id of new Set([...d.main, ...d.extra])) { const nm = plain(card(id).name); if (words.every(w => nm.includes(w))) return card(id).name; }
  return null;
}
const deckArt = d => { const id = d && coverOf(d); return id ? artTag(id) : '<span class="art"></span>'; };
const deckThumb = name => { const d = deckByName(name); return d ? `<span class="dthumb">${deckArt(d)}</span>` : ""; };
const deckSub = d => (versionsOf(d).length > 1 ? versionLabel(d) : "") || formatOf(d)?.name || d.format || `${d.main.length} cards`;
// The format most decks use: the deck list only names a deck's format when it is a different one.
const usualFormat = () => { const n = {}; for (const d of Store.decks || []) n[d.format] = (n[d.format] || 0) + 1; return Object.keys(n).sort((a, b) => n[b] - n[a])[0]; };
const deckFlags = d => `${d.mine ? '<span title="In my crate">📦</span>' : ""}${d.hasBrain ? '<span title="Has a trained player">🧠</span>' : ""}${validate(d).length ? '<span class="neg" title="Not legal in its format">⚠</span>' : ""}`;
// Button showing the chosen deck; tapping it should open pickDecks
// sub: what to show under the name instead of the format and marks (the Play page shows the deck's tier there)
const deckButton = (id, d, label, sub) => `<button type="button" class="deckbtn" id="${id}">${deckArt(d)}<span class="info"><small>${esc(label)}</small><b>${esc(d ? d.name : "Choose a deck")}</b><small>${sub !== undefined ? sub : d ? `${esc(deckSub(d))} ${deckFlags(d)}` : ""}</small></span><span class="chg">Change</span></button>`;
// Row of chosen decks (pictures, × removes one) ending with a button that opens the picker
function deckTiles(names, { max = 12, add = "Choose" } = {}) {
  const shown = names.length > max ? names.slice(0, max - 1) : names;
  return `<div class="decktiles">${shown.map(n => `<span class="dtile" title="${esc(n)}">${deckArt(deckByName(n))}<span class="cap">${esc(n)}</span><button type="button" class="x" data-rm="${esc(n)}" aria-label="Remove ${esc(n)}">×</button></span>`).join("")}
    ${shown.length < names.length ? `<button type="button" class="dtile more" data-open>+${names.length - shown.length}<span class="cap">more</span></button>` : ""}
    <button type="button" class="dtile addt" data-open>＋<span class="cap">${esc(add)}</span></button></div>`;
}
function rememberDeck(name) { LS.set("recentDecks", [name, ...LS.get("recentDecks", "").split(",").filter(n => n && n !== name)].slice(0, 6).join(",")); }
// Opens the picker. Single: onPick(name) at the first tap. Multi: tap to switch decks on and off, onPick(names) with Done.
function pickDecks({ title, selected = [], multi = false, exclude = [], random = false, vs = "", vsIsMine = false, onPick }) {
  const decks = Store.decks.filter(d => !exclude.includes(d.name)), chosen = new Set(selected.filter(n => decks.some(d => d.name === n)));
  const m = document.createElement("div"), opener = document.activeElement;
  let query = "", filter = "all", shown = [];
  const close = () => { m.remove(); document.removeEventListener("keydown", key); window.removeEventListener("hashchange", close); document.body.style.overflow = ""; if (opener && opener.isConnected) opener.focus(); };
  const key = e => { if (e.key === "Escape") close(); };
  m.className = "modal"; m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true"); m.setAttribute("aria-label", title);
  m.innerHTML = `<div class="box picker"><div class="phead"><div class="row spread"><h2>${esc(title)}</h2><button type="button" class="btn sm" data-close>${multi ? "Cancel" : "Close"}</button></div>
      <input type="search" id="pq" placeholder="Search a deck, version or card…" autocomplete="off" aria-label="Search decks">
      <div class="fchips">${DECK_FILTERS.map(([k, n]) => `<button type="button" data-filter="${k}">${n}</button>`).join("")}</div></div>
    <div class="pbody"></div>
    ${multi ? `<div class="pfoot"><span class="row"><button type="button" class="btn sm" data-all>Select shown</button><button type="button" class="btn sm" data-none>Clear</button></span><button type="button" class="btn primary" data-done></button></div>`
      : random ? `<div class="pfoot"><button type="button" class="btn" data-random>${ico("dice")} Surprise me</button></div>` : ""}</div>`;
  const item = d => { const on = chosen.has(d.name), why = deckMatch(d, query);
    return `<button type="button" class="pitem ${on ? "on" : ""}" data-deck="${esc(d.name)}" aria-pressed="${on}" title="${esc(d.name)}">${deckArt(d)}<span class="flags">${deckFlags(d)}</span>${on ? '<span class="tick">✓</span>' : ""}<b>${esc(d.name)}</b><small>${esc(why ? "has " + why : deckSub(d))}</small>${pstat(d)}</button>`; };
  // what the Decks page shows (tier, meta win rate, rank) and, when choosing against a deck, the matchup
  const pstat = d => { const meta = Store.meta, mu = vs && vs !== d.name && (vsIsMine ? matchupOf(meta, vs, d.name) : matchupOf(meta, d.name, vs)), line = metaLine(meta, d.name);
    return line || mu ? `<small class="pstat">${line}${mu ? ` <span class="mu" title="${esc(vsIsMine ? vs : d.name)} against ${esc(vsIsMine ? d.name : vs)}: ${mu.games} games in the meta tests">· ${vsIsMine ? "you win" : "vs " + esc(vs)} <b style="${heat(mu.rate)}">${pct(mu.rate, 0)}</b></span>` : ""}</small>` : ""; };
  // one deck to pick: one picture per deck, with a switch for its versions
  const one = d => versionsOf(d).filter(x => decks.includes(x)).length < 2 ? item(d) : `<div class="pfam">${item(d).replace(`<b>${esc(d.name)}</b>`, () => `<b>${esc(famOf(d))}</b>`)}${versionTabs(d)}</div>`;
  const perDeck = list => [...groupBy(list, famOf).values()].map(v => activeVersion(v[0], v));
  const group = (name, list, fam) => list.length ? `<div class="pgroup">${name ? `<h3>${esc(name)}${fam && multi ? ` <button type="button" class="link" data-fam="${esc(fam)}">select all ${list.length}</button>` : ""}</h3>` : ""}<div class="pgrid">${list.map(multi ? item : one).join("")}</div></div>` : "";
  const draw = () => {
    const f = DECK_FILTERS.find(x => x[0] === filter)[2];
    shown = decks.filter(d => f(d) && deckMatch(d, query) !== null);
    // decks whose own name matches come before decks that only contain a matching card
    if (query) shown.sort((a, b) => (deckMatch(a, query) ? 1 : 0) - (deckMatch(b, query) ? 1 : 0));
    let html;
    if (query) html = group("", multi ? shown : perDeck(shown));
    else if (!multi) {
      const recent = filter !== "all" ? [] : LS.get("recentDecks", "").split(",").map(n => decks.find(d => d.name === n)).filter(Boolean);
      html = group("Recently used", perDeck(recent)) + group(recent.length ? "Decks" : "", perDeck(shown).sort((a, b) => deckTitle(a).localeCompare(deckTitle(b))));
    }
    else {
      const fams = [...new Set(shown.map(famOf))].filter(x => shown.filter(d => famOf(d) === x).length > 1).sort((a, b) => a.localeCompare(b));
      const single = shown.filter(d => !fams.includes(famOf(d)));
      html = group(fams.length ? "Decks" : "", single) + fams.map(x => group(x + " versions", shown.filter(d => famOf(d) === x).sort(versionOrder), x)).join("");
    }
    $(".pbody", m).innerHTML = html || '<div class="empty">No deck matches. Try another word or filter.</div>';
    $$("[data-filter]", m).forEach(b => { b.classList.toggle("on", b.dataset.filter === filter); b.setAttribute("aria-pressed", b.dataset.filter === filter); });
    if (multi) $("[data-done]", m).textContent = `Done · ${chosen.size} deck${chosen.size === 1 ? "" : "s"}`;
  };
  const choose = n => { rememberDeck(n); useVersion(deckByName(n)); close(); onPick(n); };
  m.onclick = e => {
    const b = e.target.closest("button");
    if (!b) { if (e.target === m) close(); return; }
    const s = b.dataset;
    if ("close" in s) close();
    else if (s.ver) { const top = $(".pbody", m).scrollTop; useVersion(deckByName(s.ver)); draw(); $(".pbody", m).scrollTop = top; }
    else if (s.filter) { filter = s.filter; draw(); }
    else if (s.deck && !multi) choose(s.deck);
    else if (s.deck) { chosen.has(s.deck) ? chosen.delete(s.deck) : chosen.add(s.deck); draw(); }
    else if (s.fam) { shown.filter(d => famOf(d) === s.fam).forEach(d => chosen.add(d.name)); draw(); }
    else if ("all" in s) { shown.forEach(d => chosen.add(d.name)); draw(); }
    else if ("none" in s) { chosen.clear(); draw(); }
    else if ("random" in s) { if (shown.length) choose(shown[Math.floor(Math.random() * shown.length)].name); }
    else if ("done" in s) { close(); onPick(decks.filter(d => chosen.has(d.name)).map(d => d.name)); }
  };
  $("#pq", m).oninput = e => { query = e.target.value; draw(); $(".pbody", m).scrollTop = 0; };
  document.addEventListener("keydown", key); window.addEventListener("hashchange", close);
  document.body.style.overflow = "hidden"; document.body.appendChild(m); draw();
  if (!Store.meta) getMeta().then(x => { if (x && m.isConnected) { const top = $(".pbody", m).scrollTop; draw(); $(".pbody", m).scrollTop = top; } });
  if (matchMedia("(hover: hover)").matches) $("#pq", m).focus(); // on touch screens the keyboard would hide the pictures
}

// ------------------------------------------------------------------ pages
const pages = {};

pages.decks = async (app) => {
  const [decks] = await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  let meta = null; const mine = groupBy(await loadDuels().catch(() => []), x => x.me);
  app.innerHTML = `
    <div class="head"><div><h1>Decks</h1><div class="muted">Your crate and every deck the computer knows. Tap one for its list, matchups and best cards.</div></div></div>
    <div id="dhero"></div>
    <div class="deckbar"><input type="search" id="dq" placeholder="Search ${decks.length} decks…" autocomplete="off" aria-label="Search a deck, version or card">
      <button class="btn" id="dopt" aria-expanded="false" aria-controls="dopts">Filter</button></div>
    <div id="dopts" class="dopts" hidden><div class="fchips">${DECK_FILTERS.map(([k, n]) => `<button type="button" data-filter="${k}">${n}</button>`).join("")}</div>
      <label class="small muted">Sort <select id="dsort"><option value="rate">By tier</option><option value="name">By name</option><option value="mine">My best win rate</option><option value="played">My most played</option></select></label></div>
    ${decks.length ? `<div id="dlist"></div>`
      : '<div class="panel empty">No decks yet. Create one with “New deck”.</div>'}`;
  let query = "", filter = "all", sort = "rate";
  const lastRates = lsJSON("metaRates", {}); // the order of the last visit, until the tests have loaded
  const rateOf = m => m && m.ranked ? m.rate : -1; // no tier yet: at the end
  const drawList = () => {
    const box = $("#dlist", app); if (!box) return;
    const list = decks.filter(d => DECK_FILTERS.find(x => x[0] === filter)[2](d) && deckMatch(d, query) !== null);
    const my = d => tally(mine.get(d.name) || []), rate = d => sort === "played" ? my(d).n : sort === "mine" ? my(d).rate ?? -1 : meta ? rateOf(meta.byDeck.get(d.name)) : lastRates[d.name] ?? -1;
    const byCard = d => query && deckMatch(d, query) ? 1 : 0; // decks found by their name come before those that only have the card
    const order = (a, b) => byCard(a) - byCard(b) || (sort === "name" ? 0 : rate(b) - rate(a));
    const away = allDecks().filter(d => d.archived && deckMatch(d, query) !== null);
    box.innerHTML = (list.length ? decksByFamily(list, order) : '<div class="panel empty">No deck matches. Try another word or filter.</div>')
      + (away.length ? `<details class="archived" ${query ? "open" : ""}><summary>${ico("files")} Archived <span class="muted small">${away.length}</span></summary>${away.map(d => `<div class="trow"><a class="dname" href="#/deck/${encodeURIComponent(d.name)}">${deckThumb(d.name)}<b>${esc(d.name)}</b></a><span class="grow"></span><button class="btn sm" data-restore="${esc(d.name)}">Restore</button></div>`).join("")}</details>` : "");
    $$("[data-filter]", app).forEach(b => { b.classList.toggle("on", b.dataset.filter === filter); b.setAttribute("aria-pressed", b.dataset.filter === filter); });
    const opt = $("#dopt", app); opt.classList.toggle("on", filter !== "all" || sort !== "rate");
    const pick = $("#crate", app); if (pick) pick.onclick = chooseCrate;
    fillLatest();
  };
  const chooseCrate = () => {
    if (needToken()) return;
    pickDecks({ title: "Which decks are in your crate?", multi: true, selected: decks.filter(d => d.mine).map(d => d.name), onPick: async names => {
      const btn = $("#crate"), before = new Set(decks.filter(d => d.mine).map(d => d.name)); if (btn) btn.disabled = true;
      try {
        await saveCrate(set => { before.forEach(n => set.delete(n)); names.forEach(n => set.add(n)); }, "Update my crate");
        for (const d of decks) d.mine = names.includes(d.name);
        toast(`${names.length} deck${names.length === 1 ? "" : "s"} in your crate`); drawList();
      } catch (e) { toast("Could not save your crate: " + e.message, true); }
      if (btn) btn.disabled = false;
    } });
  };
  if (decks.length) {
    $("#dlist").onclick = async e => { // switch the version shown on a tile, in place
      const back = e.target.closest("[data-restore]");
      if (back) {
        if (needToken()) return;
        back.disabled = true;
        try { await setArchived(deckByName(back.dataset.restore), false); toast(back.dataset.restore + " is back"); if (location.hash.startsWith("#/decks")) route(); }
        catch (err) { toast("Could not save: " + err.message, true); back.disabled = false; }
        return;
      }
      const b = e.target.closest("[data-ver]"); if (!b) return;
      const d = deckByName(b.dataset.ver), box = document.createElement("template");
      useVersion(d); box.innerHTML = deckCardHtml(d).trim();
      const tile = box.content.firstChild; b.closest(".deckcard").replaceWith(tile); $(".vtabs .on", tile).focus(); fillLatest();
    };
    $("#dopt").onclick = e => { const box = $("#dopts"); box.hidden = !box.hidden; e.currentTarget.setAttribute("aria-expanded", !box.hidden); };
    $("#dq").oninput = e => { query = e.target.value; drawList(); };
    $("#dsort").onchange = e => { sort = e.target.value; drawList(); };
    $$("[data-filter]", app).forEach(b => b.onclick = () => { filter = b.dataset.filter; drawList(); });
  }
  // One tile per deck. A deck with several versions shows one of them: the one used last, or one that matches the search or filter.
  function decksByFamily(list, order) {
    const blocks = [...groupBy(list, famOf).values()].map(v => ({ v: versionsOf(v[0]), show: activeVersion(v[0], v) }));
    blocks.sort((a, b) => order(a.show, b.show) || deckTitle(a.show).localeCompare(deckTitle(b.show)));
    const html = list => `<div class="decks">${list.map(x => deckCardHtml(x.show)).join("")}</div>`;
    // the user's own decks first; a deck with at least one version in the crate counts as theirs
    const own = blocks.filter(x => x.v.some(d => d.mine)), rest = blocks.filter(x => !own.includes(x));
    if (!own.length) return (decks.some(d => d.mine) || query ? "" : '<button class="btn cratehint" id="crate">📦 Choose which decks are yours</button>') + html(rest);
    // your decks in one block (no mark on each deck), then the others
    return `<section class="crate"><h3 class="group">${ico("crate")} My crate <span class="muted small">${own.length}</span> <button class="link" id="crate">change</button></h3>${html(own)}</section>${rest.length ? `<h3 class="group">Training decks</h3>${html(rest)}` : ""}`;
  }
  const myScore = d => mine.has(d.name) ? ` <span title="Your duels with this deck: wins–losses">you <b>${score(tally(mine.get(d.name)))}</b></span>` : "";
  function deckCardHtml(d) {
      const issues = validate(d), id = coverOf(d), why = deckMatch(d, query);
      const several = versionsOf(d).length > 1, own = d.mine ? "mine" : "", link = `href="#/deck/${encodeURIComponent(d.name)}"`;
      return `${several ? `<div class="deckcard several ${own}"><a class="dmain" ${link}>` : `<a class="deckcard ${own}" ${link}>`}
        ${id ? artTag(id) : '<span class="art"></span>'}
        <span class="info"><span class="name" title="${esc(d.name)}">${esc(deckTitle(d))}</span>
          <span class="res"><span data-latest="${esc(d.name)}"><span class="muted">…</span></span>${myScore(d)}</span>
          <span class="meta">${issues.length ? `<span class="neg" title="${esc(issues.join("\n"))}">⚠ ${issues.length}</span>` : ""}<span class="fmt" title="${d.main.length} main · ${d.extra.length} extra · ${d.side.length} side">${esc(why ? "has " + why : d.format && d.format !== usualFormat() ? formatOf(d)?.name || d.format : "")}</span></span></span>
      </a>${several ? versionTabs(d) + "</div>" : ""}`;
  }
  // place in the meta, filled in once the tests have loaded
  function fillLatest() {
    if (!meta) return;
    $$("[data-latest]", app).forEach(el => {
      const m = meta.byDeck.get(el.dataset.latest);
      el.innerHTML = m && m.ranked ? `${tierBadge(m)} <b>${pct(m.rate, 0)}</b> <span class="muted">#${m.rank}</span>` : '<span class="muted" title="Not ranked in the meta yet">meta –</span>';
      if (m && m.ranked) el.title = `Meta: average win rate against ${m.opp.length} decks, number ${m.rank} of ${meta.ranked}`;
    });
  }
  const fillHero = () => {
    const box = $("#dhero", app); if (!box) return;
    const crate = decks.filter(d => d.mine), pool = crate.length ? crate : decks, all = tally([...mine.values()].flat());
    const fams = list => new Set(list.map(famOf)).size;   // decks counted as on the tiles: one per deck, whatever its versions
    const rate = d => meta ? rateOf(meta.byDeck.get(d.name)) : lastRates[d.name] ?? -1;
    const best = [...pool].sort((a, b) => rate(b) - rate(a))[0], br = best && rate(best);
    box.innerHTML = heroHtml({
      title: crate.length ? `${fams(crate)} decks in your crate` : `${fams(decks)} decks`,
      text: best && br >= 0 ? `Strongest ${crate.length ? "of yours" : ""} in the meta: <a href="#/deck/${encodeURIComponent(best.name)}"><b>${esc(best.name)}</b></a>, ${pct(br, 0)} on average against the others.` : "Tap a deck to see how it does.",
      acts: `<a class="btn primary" href="#/play">${ico("play")} Duel the computer</a><a class="btn" href="#/edit/">${ico("plus")} New deck</a>`,
      side: [[String(fams(decks)), "decks in all"], [all.n ? score(all) : "–", "your duels, wins–losses"]] });
  };
  fillHero();
  drawList();
  meta = await loadMeta().catch(() => null);
  fillHero();
  if (meta) LS.set("metaRates", JSON.stringify(Object.fromEntries(meta.rows.filter(r => r.ranked).map(r => [r.deck, +r.rate.toFixed(4)]))));
  if (sort === "rate") drawList(); else fillLatest();
};

pages.edit = async (app, name) => {
  // Edit the newest version, never the saved one. (Not Store.refreshing: that waits for this page to be drawn.)
  if (Store.treePromise || !Store.tree || Date.now() - Store.treeAt > 60000) { await (Store.treePromise || repoTree(true)).catch(() => {}); Store.decks = null; }
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const existing = name ? deckByName(name) : null;
  if (name && !existing) { app.innerHTML = `<div class="panel empty">Deck “${esc(name)}” not found.</div>`; return; }
  const d = existing ? JSON.parse(JSON.stringify(existing)) : { name: "", format: (Store.formats[0] || {}).id || "", main: [], extra: [], side: [] };
  let dirty = false, query = "", filter = "all";
  window.onbeforeunload = () => dirty ? true : undefined;

  app.innerHTML = `
    <div class="head" style="margin-bottom:10px">
      <div class="row"><span id="coverbox"></span>
        <label class="field">Deck name<input id="dname" type="text" value="${esc(d.name)}" placeholder="my-deck" ${existing ? "disabled" : ""}></label>
        <label class="field">Format<select id="dformat"><option value="">(none)</option>${Store.formats.map(f => `<option value="${esc(f.id)}" ${f.id === d.format ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></label>
        <details class="vedit"><summary>Version${d.family || d.variant || d.tweak ? `: ${esc([d.family, d.era, d.variant, d.tweak].filter(Boolean).join(" · "))}` : ""}</summary><div class="vform">
          <label class="field" title="Decks with the same family are versions of one deck">Family<input data-v="family" list="famlist" value="${esc(d.family)}" placeholder="${esc(d.name || "e.g. volcanic")}"></label>
          <label class="field" title="Period of the deck. Empty: taken from the format">Era<input data-v="era" value="${esc(d.era)}" placeholder="${esc(eraOf(d) || "e.g. 2011")}"></label>
          <label class="field" title="A twist on the deck, e.g. Hero vs pure">Variant<input data-v="variant" value="${esc(d.variant)}" placeholder="standard"></label>
          <label class="field" title="A slight change, e.g. more traps">Tweak<input data-v="tweak" value="${esc(d.tweak)}" placeholder="base"></label>
          <datalist id="famlist">${[...new Set(Store.decks.map(famOf))].sort().map(f => `<option value="${esc(f)}">`).join("")}</datalist></div></details>
      </div>
      <div class="row">
        <button class="btn" id="import">Import list</button>
        ${existing ? `<a class="btn" href="#/deck/${encodeURIComponent(d.name)}">Cancel</a><button class="btn" id="dup">Duplicate</button><button class="btn danger" id="del">Delete</button>` : ""}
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
        <input id="q" type="text" placeholder="Search card name or text…" autocomplete="off">
        <div class="row small" style="margin-top:8px">${["all", "monster", "spell", "trap", "extra"].map(f => `<label class="check"><input type="radio" name="flt" value="${f}" ${f === "all" ? "checked" : ""}>${f}</label>`).join("")}</div>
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
    d[zone].push(id); dirty = true; drawDeck();
  };
  const remove = (id, zone) => { const i = d[zone].lastIndexOf(id); if (i >= 0) { d[zone].splice(i, 1); dirty = true; drawDeck(); } };
  const open = (id, zone) => {
    const c = card(id);
    const acts = zone
      ? `<button class="btn" data-act="minus" data-keep="1">− Remove one</button><button class="btn" data-act="plus" data-keep="1">+ Add one</button>${zone === "side" ? `<button class="btn" data-act="toDeck">Move to deck</button>` : `<button class="btn" data-act="toSide">Move to side</button>`}`
      : `<button class="btn primary" data-act="add" data-keep="1">+ ${isExtra(c) ? "Extra" : "Main"}</button><button class="btn" data-act="side" data-keep="1">+ Side</button>`;
    showCard(id, { limit: limitIn(fm(), id), actions: acts, onAction: a => {
      if (a === "minus") remove(id, zone); else if (a === "plus") add(id, zone); else if (a === "add") add(id, "main"); else if (a === "side") add(id, "side");
      else if (a === "toSide") { remove(id, zone); d.side.push(id); drawDeck(); } else if (a === "toDeck") { remove(id, "side"); add(id, "main"); }
    } });
  };
  const drawResults = () => {
    const q = query.toLowerCase().trim();
    let list = DB.list;
    if (filter !== "all") list = list.filter(c => kind(c) === filter);
    if (q) {
      const starts = [], name = [], text = [];
      for (const c of list) {
        if (c.lname.startsWith(q)) starts.push(c);
        else if (c.lname.includes(q)) name.push(c);
        else if (q.length > 3 && DB.textsLoaded && c.ltext.includes(q)) text.push(c);
        if (starts.length + name.length > 60) break;
      }
      list = [...starts, ...name, ...text];
    }
    $("#results").innerHTML = (q || filter !== "all") ? (list.length ? `<div class="searchgrid">${list.slice(0, 60).map(c => `<div>${tile(c.id, { limit: limitIn(fm(), c.id), extra: `<button class="add" data-add="${c.id}" title="Add">+</button>` })}<div class="cap">${esc(c.name)}</div></div>`).join("")}</div>` : '<div class="empty">No cards found</div>')
      : '<div class="empty small">Type a card name to search.</div>';
  };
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
  $("#q").oninput = e => { query = e.target.value; drawResults(); if (query.trim().length > 3 && !DB.textsLoaded) loadTexts().then(drawResults); };
  $$("input[name=flt]").forEach(r => r.onchange = () => { filter = r.value; drawResults(); });
  $("#dformat").onchange = e => { d.format = e.target.value; dirty = true; drawDeck(); drawResults(); };
  $$("[data-v]").forEach(i => i.oninput = () => { d[i.dataset.v] = i.value.trim(); dirty = true; });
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
    if (!existing && deckByName(nm)) { toast(`A deck called “${nm}” already exists`, true); return; }
    const btn = $("#save"); btn.disabled = true; btn.textContent = "Saving…";
    try {
      d.name = nm;
      if (d.cover && !hasCard(d, d.cover)) d.cover = 0;
      await putFile(`decks/${nm}.ydk`, toYdk(d), `${existing ? "Update" : "Add"} deck ${nm}`, existing && existing.sha);
      await putFile(`decks/${nm}.txt`, toTxt(d), `Update decklist ${nm}`);
      dirty = false; Store.decks = null;
      toast("Saved " + nm);
      location.hash = "#/deck/" + encodeURIComponent(nm);
    } catch (err) { toast("Save failed: " + err.message, true); btn.disabled = false; btn.textContent = "Save deck"; }
  };
  if (existing) {
    $("#del").onclick = async () => {
      if (needToken() || !confirm(`Delete deck “${d.name}” and its trained player? Results of past tests stay.`)) return;
      try {
        for (const ext of [".ydk", ".txt", ".brain.json"]) await deleteFile(`decks/${d.name}${ext}`, `Delete deck ${d.name}`);
        if (existing.archived) await setArchived(existing, false);
        Store.decks = null; dirty = false; toast("Deleted " + d.name); location.hash = "#/decks";
      } catch (err) { toast("Delete failed: " + err.message, true); }
    };
    $("#dup").onclick = async () => {
      if (needToken()) return;
      const nm = slug(prompt("Name for the copy:", d.name + "-v2") || "");
      if (!nm) return;
      if (deckByName(nm)) { toast("That name is taken", true); return; }
      try {
        const copy = { ...d, name: nm, family: famOf(d), parent: d.name };
        await putFile(`decks/${nm}.ydk`, toYdk(copy), `Add deck ${nm} (copy of ${d.name})`);
        await putFile(`decks/${nm}.txt`, toTxt(copy), `Add decklist ${nm}`);
        Store.decks = null; toast("Created " + nm); location.hash = "#/edit/" + encodeURIComponent(nm);
      } catch (err) { toast("Copy failed: " + err.message, true); }
    };
  }
  drawResults(); drawDeck();
};

// ------------------------------------------------------------------ versions tab
async function versionsTab(el, d) {
  const vs = versionsOf(d), others = vs.filter(x => x !== d);
  const eras = [...new Set(vs.map(eraOf))];
  const chip = x => `<a class="vchip ${x === d ? "on" : ""}" href="#/deck/${encodeURIComponent(x.name)}?tab=versions" title="${esc(x.name)}">${esc(x.tweak || "base")}${x.hasBrain ? "<small>🧠</small>" : ""}</a>`;
  const tree = eras.map(e => { const inEra = vs.filter(x => eraOf(x) === e);
    return `<div class="vera"><b>${esc(e || "no era")}</b>${[...new Set(inEra.map(variantOf))].map(v => `<div class="vvar"><span>${esc(v)}</span><div class="vlist">${inEra.filter(x => variantOf(x) === v).map(chip).join("")}</div></div>`).join("")}</div>`; }).join("");
  const def = others.find(x => x.name === d.parent) || vs.find(x => x.name === d.parent) || others[0];
  el.innerHTML = `<div class="grid2">
    <div class="panel"><h3>${esc(famOf(d))}: versions</h3><div class="vtree">${tree}</div>
      <p class="small muted">Three levels: <b>era</b> (e.g. 2011 vs 2015), <b>variant</b> – a twist like Hero Volcanic vs pure Volcanic – and <b>tweak</b>, a slight change like more traps. Each version is its own deck with its own trained player.</p>
      ${vs.length > 1 ? `<a class="btn primary" href="#/test?decks=${encodeURIComponent(vs.map(x => x.name).join(","))}">${ico("test")} Compare all ${vs.length} versions</a>` : ""}</div>
    <div class="panel"><h3>New version of ${esc(d.name)}</h3>
      <div class="vform">
        <label class="field">What changes<select id="vlevel"><option value="tweak">Tweak – a slight change</option><option value="variant">Variant – a twist</option><option value="era">Era – another period</option></select></label>
        <label class="field">Label<input id="vlabel" type="text" placeholder="e.g. more traps"></label>
        <label class="field" id="vfmtw" hidden>Format<select id="vfmt"><option value="">(none)</option>${Store.formats.map(f => `<option value="${esc(f.id)}" ${f.id === d.format ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></label>
        <label class="field">Deck name<input id="vname" type="text"></label>
        <button class="btn primary" id="vcreate">Create and edit</button>
      </div><p class="small muted">The new version starts as a copy of this one${d.hasBrain ? ", with its trained player" : ""}, then opens in the editor.</p></div></div>
    ${others.length ? `<div class="panel" style="margin-top:12px"><div class="row spread"><h3 style="margin:0">Card differences</h3>
      <div class="vcmp">${others.map(x => `<button type="button" class="vpick" data-cmp="${esc(x.name)}" title="${esc(x.name)}">${deckThumb(x.name)}${esc(versionLabel(x))}</button>`).join("")}</div></div><div id="vdiff"></div></div>
    <div class="panel" style="margin-top:12px"><h3>Results side by side</h3><div id="vres"><p class="muted">Loading results…</p></div></div>` : ""}`;
  const placeholders = { tweak: "e.g. more traps", variant: "e.g. Hero, pure", era: "e.g. 2011" };
  const suggest = () => {
    const lvl = $("#vlevel").value, lab = $("#vlabel").value.trim();
    $("#vlabel").placeholder = placeholders[lvl]; $("#vfmtw").hidden = lvl !== "era";
    const era = lvl === "era" ? lab : eraOf(d), variant = lvl === "variant" ? lab : lvl === "era" ? d.variant : d.variant, tweak = lvl === "tweak" ? lab : "";
    let nm = slug([famOf(d), era, variant, tweak].filter(Boolean).join(" ")) || d.name + "-v2", base = nm, i = 2;
    while (deckByName(nm)) nm = base + "-" + i++;
    $("#vname").value = nm;
  };
  $("#vlevel").onchange = suggest; $("#vlabel").oninput = suggest; suggest();
  $("#vcreate").onclick = async () => {
    if (needToken()) return;
    const lvl = $("#vlevel").value, lab = $("#vlabel").value.trim(), nm = slug($("#vname").value);
    if (!lab) return toast("Give the version a label", true);
    if (!nm || deckByName(nm)) return toast("Pick another deck name", true);
    const v = { ...d, name: nm, family: famOf(d), parent: d.name, era: eraOf(d), main: [...d.main], extra: [...d.extra], side: [...d.side] };
    if (lvl === "era") { v.era = lab; v.tweak = ""; v.format = $("#vfmt").value; }
    else if (lvl === "variant") { v.variant = lab; v.tweak = ""; }
    else v.tweak = lab;
    $("#vcreate").disabled = true;
    try {
      await putFile(`decks/${nm}.ydk`, toYdk(v), `Add deck ${nm} (new version of ${d.name})`);
      await putFile(`decks/${nm}.txt`, toTxt(v), `Add decklist ${nm}`);
      // start from the parent's trained player, so versions are compared on equal terms
      const brain = d.hasBrain ? await loadBrain(d.name) : null;
      if (brain) await putFile(`decks/${nm}.brain.json`, JSON.stringify({ ...brain, deck: nm, from: d.name }, null, 1) + "\n", `Trained player for ${nm} (from ${d.name})`);
      Store.decks = null; toast("Created " + nm + " – now edit the cards"); location.hash = "#/edit/" + encodeURIComponent(nm);
    } catch (e) { toast("Could not create: " + e.message, true); $("#vcreate").disabled = false; }
  };
  if (!others.length) return;
  let cmp = def.name;
  const drawDiff = () => {
    $$("[data-cmp]", el).forEach(b => b.classList.toggle("on", b.dataset.cmp === cmp));
    const o = deckByName(cmp), diff = deckDiff(d, o);
    const plus = diff.filter(x => x.n > 0), minus = diff.filter(x => x.n < 0);
    const grid = (list, cls) => list.length ? `<div class="diffgrid">${list.map(x => tile(x.id, { badge: (x.n > 0 ? "+" : "−") + Math.abs(x.n), badgeCls: cls })).join("")}</div>` : '<p class="muted small">None</p>';
    $("#vdiff").innerHTML = !diff.length ? '<p class="muted">Same cards.</p>' : `<div class="grid2"><div><b class="small">Only in ${esc(d.name)} (${plus.reduce((a, x) => a + x.n, 0)})</b>${grid(plus, "pos")}</div>
      <div><b class="small">Only in ${esc(o.name)} (${-minus.reduce((a, x) => a + x.n, 0)})</b>${grid(minus, "neg")}</div></div>`;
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
  if (!best || bestN < 2) { $("#vres").innerHTML = `<p class="muted">No test with two or more of these versions yet.</p><a class="btn" href="#/test?decks=${encodeURIComponent(vs.map(x => x.name).join(","))}">${ico("test")} Compare the versions</a>`; return; }
  const rows = best.ranking.filter(x => names.has(x.deck));
  const top = Math.max(...rows.map(x => x.win_rate));
  $("#vres").innerHTML = `<div class="small muted" style="margin-bottom:6px">From <a href="#/run/${encodeURIComponent(best.id)}">${esc(best.name)}</a> · ${fmtDate(best.created)} · ${bestN} of ${vs.length} versions</div>
    <table class="vtable"><tr><th>Version</th><th>Deck</th><th>Win rate</th><th>vs best</th><th>Rank</th></tr>${rows.map(x => { const v = deckByName(x.deck);
      return `<tr><td>${esc(v ? versionLabel(v) : x.deck)}</td><td><a href="#/deck/${encodeURIComponent(x.deck)}?tab=versions">${esc(x.deck)}</a></td><td class="wr" style="${heat(x.win_rate)}">${pct(x.win_rate)}</td><td>${x.win_rate === top ? "best" : sign(x.win_rate - top)}</td><td>#${x.rank} of ${best.ranking.length}</td></tr>`; }).join("")}</table>`;
}

// Combo book and weakness report of a deck, with the two dedicated trainings (workflow combos.yml)
const ACTION_WORDS = { 0: "Normal Summon", 1: "Special Summon", 2: "Change position", 3: "Set", 4: "Set", 5: "Activate" };
async function drawBookBox(box, d) {
  const book = await loadBook(d.name);
  const rules = (formatOf(d) && formatOf(d).rules) || "mr3-draw";
  const t = book && book.test, w = book && book.weakness;
  const step = s => `<span class="bstep" title="${esc(ACTION_WORDS[s[0]] || "")} ${esc(card(s[1]).name)}">${tile(s[1])}<small>${esc(ACTION_WORDS[s[0]] || "?")}</small></span>`;
  box.innerHTML = `<h3>Combos and weaknesses</h3>
    <p class="small muted">Two special trainings on GitHub (about 1–1.5 hours each). <b>Learn combos</b>: the look-ahead player plays this deck;
    its best turns become a combo book the computer follows, kept only if it wins more. <b>Find weaknesses</b>: the computer plays while the
    look-ahead player judges each decision; the clearly worse ones are listed here, and the next normal training focuses on those cards.</p>
    <div class="row"><button class="btn" data-mode="combos">🧩 Learn combos</button><button class="btn" data-mode="weaknesses">🔎 Find weaknesses</button><button class="btn" data-mode="both">Both</button></div>
    ${!book ? '<p class="muted small" style="margin-top:8px">Nothing learned yet.</p>' : `
    <div class="grid2 section"><div><h4>Combo book ${t ? `<span class="small muted">· tested: ${t.wins_with}–${t.wins_without} vs. without (${t.games} games), ${t.kept ? "kept" : "not kept"}</span>` : ""}</h4>
      ${(book.lines || []).length ? (book.lines || []).slice(0, 10).map(l => `<div class="bline">${l.steps.map(step).join('<span class="barrow">→</span>')}<span class="small muted">+${(l.gain ?? 0).toFixed(2)}${l.seen > 1 ? ` · seen ${l.seen}×` : ""}</span></div>`).join("") : '<p class="muted small">No line kept yet.</p>'}
      ${(book.order || []).length ? `<h4 style="margin-top:10px">Play first</h4>${book.order.slice(0, 8).map(o => `<div class="bline">${tile(o[0])}<span class="barrow">before</span>${tile(o[1])}<span class="small muted">+${o[2].toFixed(2)} · ${o[3]} turns</span></div>`).join("")}` : ""}</div>
    <div><h4>Weaknesses</h4>${w && w.decisions ? `<div class="stats"><div class="stat"><b>${pct(w.rate)}</b><span>of ${w.decisions} judged decisions clearly worse than the best</span></div></div>
      <table class="compact">${(w.top || []).slice(0, 10).map(m => `<tr><td>${m.cards.map(c => tile(c)).join("")}</td><td class="small"><b>${esc(m.did)}</b> → better: ${esc(m.better)}<br><span class="muted">${m.times}× · ${esc(m.when)} · −${m.gap.toFixed(2)}</span></td></tr>`).join("")}</table>`
      : '<p class="muted small">No weakness check yet.</p>'}</div></div>`}`;
  $$(".tile", box).forEach(x => x.onclick = () => showCard(+x.dataset.id));
  $$("[data-mode]", box).forEach(b => b.onclick = async () => {
    if (needToken()) return;
    b.disabled = true;
    try {
      await dispatch("combos.yml", { deck: d.name, mode: b.dataset.mode, minutes: "45", rules, test_games: "300" });
      toast("Started on GitHub – results appear here when it's done");
    } catch (e) { toast("Could not start: " + e.message, true); b.disabled = false; }
  });
}

pages.deck = async (app, name, params) => {
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const d = deckByName(name);
  if (!d) { app.innerHTML = `<div class="panel empty">Deck “${esc(name)}” not found.</div>`; return; }
  useVersion(d);
  const tab = params.get("tab") || "deck";
  const link = t => `#/deck/${encodeURIComponent(name)}${t === "deck" ? "" : "?tab=" + t}`;
  const issues = validate(d);
  app.innerHTML = `<div class="head" style="margin-bottom:8px"><div class="deckhead">${coverButton(d)}<div><h1>${esc(d.name)}</h1>
      <div class="muted small">${versionsOf(d).length > 1 || d.family ? `<a href="${link("versions")}">${esc(famOf(d))}: ${esc(versionLabel(d))}</a> · ` : ""}${d.format ? esc(formatOf(d)?.name || d.format) : "no format"} · ${issues.length ? `<span class="neg" title="${esc(issues.join("\n"))}">${issues.length} issue${issues.length > 1 ? "s" : ""}</span>` : '<span class="pos">legal</span>'}</div><div class="small" id="dtier">&nbsp;</div></div></div>
    <div class="row deckbtns"><button class="btn" id="crate"></button><a class="btn" href="#/edit/${encodeURIComponent(d.name)}">✎ Edit</a><button class="btn" id="archive"></button><a class="btn primary" href="#/play?deck=${encodeURIComponent(d.name)}">▶ Play</a></div></div>
    ${versionTabs(d, x => `#/deck/${encodeURIComponent(x.name)}${tab === "deck" ? "" : "?tab=" + tab}`)}
    <nav class="tabs"><a href="${link("deck")}" class="${tab === "deck" ? "on" : ""}">Deck</a><a href="${link("duels")}" class="${tab === "duels" ? "on" : ""}">My duels</a><a href="${link("stats")}" class="${tab === "stats" ? "on" : ""}">Meta</a><a href="${link("brain")}" class="${tab === "brain" ? "on" : ""}">Training</a><a href="${link("versions")}" class="${tab === "versions" ? "on" : ""}">Versions${versionsOf(d).length > 1 ? ` (${versionsOf(d).length})` : ""}</a></nav>
    <div id="tab"></div>`;
  if (d.archived) $(".head", app).insertAdjacentHTML("afterend", '<div class="notice" id="archnote">🗄 This deck is archived: it is left out of the deck lists, the meta and the training.</div>');
  else loadMeta().then(meta => {
    const m = meta.byDeck.get(d.name), box = $("#dtier", app); if (!box || !m) return;
    box.innerHTML = m.ranked ? `${tierBadge(m)} <b>${pct(m.rate, 0)}</b> <span class="muted">#${m.rank} of ${meta.ranked}${m.changed ? " · list changed since" : ""}</span>` : '<span class="muted">Not ranked in the meta yet</span>';
  }).catch(() => {});
  const archBtn = $("#archive");
  archBtn.textContent = d.archived ? "🗄 Restore" : "🗄 Archive";
  archBtn.title = d.archived ? "Put it back in the deck lists" : "Put this deck away; you can restore it at any time";
  archBtn.onclick = async () => {
    if (needToken()) return;
    const on = !d.archived; archBtn.disabled = true;
    try { await setArchived(d, on); toast(on ? `${d.name} archived. You find it at the bottom of the Decks page` : `${d.name} is back`); if (on) location.hash = "#/decks"; else route(); }
    catch (e) { toast("Could not save: " + e.message, true); archBtn.disabled = false; }
  };
  const crateBtn = $("#crate");
  if (d.archived) crateBtn.hidden = true;
  const drawCrate = () => { crateBtn.textContent = d.mine ? "📦 In my crate ✓" : "📦 Add to crate"; crateBtn.title = d.mine ? "Tap to take it out" : ""; crateBtn.classList.toggle("mine", d.mine); };
  drawCrate();
  crateBtn.onclick = async () => {
    if (needToken()) return;
    const mine = !d.mine; crateBtn.disabled = true;
    try { await saveCrate(set => mine ? set.add(d.name) : set.delete(d.name), mine ? `Add ${d.name} to my crate` : `Take ${d.name} out of my crate`); d.mine = mine; drawCrate(); toast(mine ? "Added to your crate" : "Taken out of your crate"); }
    catch (e) { toast("Could not save: " + e.message, true); }
    crateBtn.disabled = false;
  };
  $("#cover").onclick = () => {
    if (needToken()) return;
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
      if (!duels.length) { el.innerHTML = `<div class="panel empty">You haven't finished a duel with this deck yet.<p><a class="btn primary" href="#/play?deck=${encodeURIComponent(name)}">${ico("run")} Play it</a></p></div>`; return; }
      duelsView(el, duels, [["ai", "Against"]], show);
      const cur = duels.filter(x => x.list === deckSig(d));
      if (cur.length !== duels.length) el.insertAdjacentHTML("afterbegin", `<div class="notice">With the current list: ${cur.length ? `<b>${score(tally(cur))}</b> (${pct(tally(cur).rate, 0)})` : "no duels yet"}. The numbers below also count duels with earlier versions of the list.</div>`);
    };
    await show();
  } else if (tab === "stats") {
    el.innerHTML = '<p class="muted">Loading results…</p>';
    const meta = await loadMeta(), m = meta.byDeck.get(name) || { opp: [] }, rows = [];
    for (const r of await Promise.all((await loadRunList()).map(id => loadSummary(id).catch(() => null)))) if (r && r.ranking.some(x => x.deck === name)) rows.push(r);
    const test = `<a class="btn" href="#/test?deck=${encodeURIComponent(name)}">${ico("test")} Test this deck</a>`;
    if (!rows.length) { el.innerHTML = `<div class="panel empty">This deck has not been tested against the others yet.<p>${test}</p></div>`; return; }
    el.innerHTML = `${m.opp.length ? `<div class="panel"><div class="row spread"><div class="stats"><div class="stat"><b>${pct(m.rate)}</b><span>average win rate</span></div><div class="stat"><b>${m.ranked ? `#${m.rank} of ${meta.ranked}` : "–"}</b><span>${m.ranked ? "in the meta" : "not ranked yet"}</span></div>
        <div class="stat"><b>${m.opp.filter(o => o.rate > 0.5).length}–${m.opp.filter(o => o.rate <= 0.5).length}</b><span>good–bad matchups</span></div></div>${test}</div>
        ${m.changed ? '<div class="notice section">The list changed since the last test, so these numbers are for the previous version.</div>' : ""}
        <h3 class="section">Matchups, best to worst</h3><div class="mugrid">${m.opp.map(o => `<a class="mu" href="#/deck/${encodeURIComponent(o.name)}?tab=stats" title="${o.games} games · ${fmtDate(o.run.created)}">${deckThumb(o.name)}<span>${esc(o.name)}</span><b style="${heat(o.rate)}">${pct(o.rate, 0)}</b></a>`).join("")}</div></div>` : ""}
      <div class="row spread section"><h2 style="margin:0">Details of one test</h2><label class="field" style="min-width:min(320px,100%)"><select id="runsel" aria-label="Test">${rows.map((r, i) => `<option value="${i}">${esc(r.name)} · ${fmtDate(r.created)} · ${pct(r.ranking.find(x => x.deck === name).win_rate)}</option>`).join("")}</select></label></div><div id="dstats" class="section"></div>`;
    const show = async i => {
      const box = $("#dstats"); box.innerHTML = '<p class="muted">Loading…</p>';
      const run = await loadRun(rows[i].id); if (box.isConnected && +$("#runsel").value === i) deckStats(box, run, name);
    };
    $("#runsel").onchange = e => show(+e.target.value);
    await show(0);
  } else {
    el.innerHTML = '<div class="panel" id="brain"></div>';
    brainPanel($("#brain"), d);
  }
};

function deckStats(el, run, name) {
  const s = run.deck_stats[name];
  const deck = deckByName(name);
  const fm = deck ? formatOf(deck) : null;
  const ms = run.matchups.filter(m => m.a === name || m.b === name).map(m => m.a === name ? { opp: m.b, rate: m.win_rate_a, ci: m.ci95_a, games: m.games } : { opp: m.a, rate: 1 - m.win_rate_a - m.draws / Math.max(m.games, 1), ci: [1 - m.ci95_a[1], 1 - m.ci95_a[0]], games: m.games });
  const reasons = Object.entries(s.win_reasons || {}).sort((a, b) => b[1] - a[1]);
  el.innerHTML = `${location.hash.startsWith("#/run/") ? `<h2 class="section">${esc(name)}</h2>` : ""}<div class="panel"><div class="row spread"><div class="stats">
      <div class="stat"><b>${pct(s.win_rate)}</b><span>win rate (${pct(s.ci95[0], 0)}–${pct(s.ci95[1], 0)})</span></div>
      <div class="stat"><b>${s.wins}–${s.losses}${s.draws ? "–" + s.draws : ""}</b><span>wins–losses</span></div>
      <div class="stat"><b>${pct(s.going_first.rate)}</b><span>going first</span></div>
      <div class="stat"><b>${pct(s.going_second.rate)}</b><span>going second</span></div>
      <div class="stat"><b>${s.avg_turns}</b><span>avg turns</span></div>
      <div class="stat"><b>${s.avg_turns_when_winning ?? "–"}</b><span>turns when winning</span></div></div>
      <a class="small" href="#/run/${encodeURIComponent(run.id)}">Whole test →</a></div></div>
    <div class="grid3 section">
      <div class="panel"><h3>Matchups</h3><table class="compact"><tbody>${ms.map(m => `<tr><td><a class="dname" href="#/deck/${encodeURIComponent(m.opp)}?tab=stats">${deckThumb(m.opp)}${esc(m.opp)}</a></td><td class="num"><b>${pct(m.rate)}</b></td><td style="width:40%"><div class="bar"><i style="width:${100 * m.rate}%"></i></div></td></tr>`).join("")}</tbody></table></div>
      <div class="panel"><h3>Game length</h3>${histogram(s.turn_histogram)}</div>
      <div class="panel"><h3>How games end</h3><div class="row small">${reasons.map(([k, v]) => `<span class="tag grey">${esc(k.replace(/_/g, " "))}: ${v}</span>`).join("")}</div></div>
    </div>
    <div class="panel section"><h3>Cards</h3><div id="ctable" class="scrollx"></div></div>`;
  cardStatsView(s.cards, $("#ctable", el), fm);
}

async function brainPanel(el, d) {
  const brain = d.hasBrain ? await loadBrain(d.name) : null;
  let topp = null; // chosen opponents; null = all other decks
  const st = trainState(d, brain), jobs = await loadJobs().catch(() => []), now = jobs.find(j => j.train && j.busy && j.name === d.name);
  const form = `<div class="notice ${st === "ok" ? "good" : ""} section row spread"><span>${now ? `Training now, started ${ago(now.started)}. <a href="#/training">Follow it</a>` : TRAIN_WHY[st]}</span>${now ? "" : `<button class="btn ${st === "ok" ? "" : "primary"}" id="tquick">${ico("brain")} Train ${st === "ok" ? "again" : "now"} <small>~3 h</small></button>`}</div>
    <details class="section"><summary>Training with other settings</summary>
    <p class="small muted">The deck plays many games against the chosen opponents. Small changes to how it plays each card are kept only when they win more often. ${brain ? "Training continues from the current brain unless you start fresh." : ""}</p>
    <h4 class="sub">Opponents</h4><div id="topp" style="margin-bottom:12px"></div>
    <div class="form"><label class="field">Minutes (max 210)<input id="tmin" type="number" value="60" min="5" max="210"></label>
      <label class="field">Games per test<input id="tgames" type="number" value="80" min="20" max="500"></label>
      <label class="field">Rules<select id="trules">${["mr2", "mr3", "mr3-draw", "mr4", "mr5"].map(r => `<option ${r === (formatOf(d)?.rules || "mr3") ? "selected" : ""}>${r}</option>`).join("")}</select></label>
      <label class="check" style="align-self:end">${brain ? '<input id="tfresh" type="checkbox"> start fresh' : ""}</label></div>
    <div class="row" style="margin-top:10px"><button class="btn primary" id="train">${ico("brain")} Start training</button></div></details>`;
  if (!brain) { el.innerHTML = `<h2>The computer with this deck</h2><p class="muted">Not trained yet, so it plays this deck with general rules only and is an easier opponent.</p>${form}`; }
  else {
    const t = brain.training || {}, v = t.validation || {};
    const DEF = { play: 1, chain: 1, pick: 0, keep: 0 };
    const words = (k, x) => k === "aim" ? (x > 0 ? "targets the opponent's cards" : x < 0 ? "targets its own cards (on purpose)" : "no targeting rule: either side") : k === "play" ? `plays it ${x > 1 ? "more" : "less"} eagerly (×${x.toFixed(2)})` : k === "chain" ? `${x > 1 ? "more" : "less"} keen to chain it (×${x.toFixed(2)})` : k === "pick" ? `${x > 0 ? "prefers" : "avoids"} fetching it (${x > 0 ? "+" : ""}${Math.round(x)})` : `${x > 0 ? "protects it" : "happy to spend it"} as cost/tribute (${x > 0 ? "+" : ""}${Math.round(x)})`;
    const learned = [];
    for (const [code, c] of Object.entries(brain.cards || {})) for (const k of Object.keys(DEF)) if (c[k] !== undefined && Math.abs(c[k] - DEF[k]) > (k === "play" || k === "chain" ? 0.05 : 50)) learned.push({ code: +code, name: c.name || card(code).name, k, x: c[k], size: k === "play" || k === "chain" ? Math.abs(Math.log(Math.max(c[k], 0.01))) : Math.abs(c[k]) / 1500 });
    for (const [code, c] of Object.entries(brain.cards || {})) if (c.aim !== undefined && c.aim !== 9)
      learned.push({ code: +code, k: "aim", x: c.aim, size: 3 }); // a learned targeting side is worth showing first
    learned.sort((a, b) => b.size - a.size);
    const G = { attack_margin: 0, battle_eagerness: 1, chain_vs_opponent: 0.65, chain_on_own: 0.15, chain_vs_attack: 0.6, chain_opp_turn: 0.15, chain_own_turn: 0.25, chain_vs_summon: 0.75, set_below_atk: 1500 };
    const gl = Object.entries(brain.global || {}).filter(([k, x]) => G[k] !== undefined && Math.abs(x - G[k]) > 1e-6);
    el.innerHTML = `<h2>The computer with this deck 🧠</h2>
      <div class="stats"><div class="stat"><b>${pct(v.win_rate_before)} → ${pct(v.win_rate_after)}</b><span>win rate before and after the last training (±${pct(v.margin95)})</span></div>
      <div class="stat"><b>${t.sessions || 1}</b><span>training${(t.sessions || 1) > 1 ? "s" : ""}${t.finished ? `, last ${ago(t.finished)}` : ""}</span></div><div class="stat"><b>${t.kept_changes ?? "–"} / ${t.iterations ?? "–"}</b><span>changes kept / tried</span></div>
      <div class="stat"><b title="${esc((t.opponents || []).join(", "))}">${(t.opponents || []).length} decks</b><span>trained against</span></div></div>
      ${form}
      <div class="grid2 section"><div><h3>What it learned about cards</h3>${learned.length ? `<table class="compact"><tbody>${learned.slice(0, 25).map(l => `<tr><td class="thumb">${tile(l.code)}</td><td class="small">${esc(words(l.k, l.x))}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Nothing yet.</p>'}</div>
      <div><h3>Play style</h3>${gl.length ? `<dl class="kv">${gl.map(([k, x]) => `<dt>${esc(k.replace(/_/g, " "))}</dt><dd>${G[k]} → <b>${+x.toFixed(2)}</b></dd>`).join("")}</dl>` : '<p class="muted">Default.</p>'}</div></div>`;
  }
  const drawOpp = () => {
    const box = $("#topp", el), all = Store.decks.filter(x => x.name !== d.name).map(x => x.name);
    box.innerHTML = topp ? deckTiles(topp, { add: "Change" }) + '<a class="small" href="#" data-every>Use all other decks</a>'
      : `<button type="button" class="deckbtn" data-open><span class="stack">${all.slice(0, 4).map(n => deckThumb(n)).join("")}</span><span class="info"><b>All ${all.length} other decks</b><small>Recommended</small></span><span class="chg">Change</span></button>`;
    $$("[data-open]", box).forEach(b => b.onclick = () => pickDecks({ title: `Opponents for ${d.name}`, multi: true, selected: topp || [], exclude: [d.name], onPick: v => { topp = v.length && v.length < all.length ? v : null; drawOpp(); } }));
    $$("[data-rm]", box).forEach(b => b.onclick = () => { topp = topp.filter(n => n !== b.dataset.rm); if (!topp.length) topp = null; drawOpp(); });
    const every = $("[data-every]", box); if (every) every.onclick = e => { e.preventDefault(); topp = null; drawOpp(); };
  };
  el.insertAdjacentHTML("beforeend", '<div class="section" id="bookbox"></div>');
  drawBookBox($("#bookbox", el), d);
  drawOpp();
  if ($("#tquick", el)) $("#tquick", el).onclick = async e => {
    if (needToken()) return;
    e.target.disabled = true;
    try { await startTraining(d); toast("Training started"); location.hash = "#/training"; } catch (x) { toast("Could not start: " + x.message, true); e.target.disabled = false; }
  };
  $("#train", el).onclick = async () => {
    if (needToken()) return;
    try {
      await dispatch("train.yml", { deck: d.name, opponents: topp ? topp.join(",") : "all", minutes: $("#tmin", el).value, games: $("#tgames", el).value, rules: $("#trules", el).value, fresh: String(!!($("#tfresh", el) && $("#tfresh", el).checked)) });
      toast("Training started"); location.hash = "#/training";
    } catch (e) { toast("Could not start: " + e.message, true); }
  };
}

pages.test = async (app, _, params) => {
  await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const decks = Store.decks;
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
        <label class="check" style="align-self:end"><input id="brains" type="checkbox" checked> use trained players</label>
      </div></details>
      <div id="warn" class="section"></div>
      <div class="row spread"><span id="summary" class="muted"></span><button class="btn primary" id="go">⚔ Start test</button></div>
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
    $("#warn").innerHTML = illegal.length ? `<div class="notice">Not legal in their format: <b>${illegal.map(esc).join(", ")}</b>. The test will still run; fix them in the deck editor if you want a fair test.</div>` : "";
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
    const name = $("#fname").value.trim() || (rr ? "all against all: " + [...state.tested].join(", ") : [...state.tested].join(", ") + " vs " + (allOpps || field ? "all" : [...state.opps].join(", ")));
    try {
      $("#go").disabled = true;
      await dispatch("fight.yml", { name: name.slice(0, 80), mode: state.mode, decks: [...state.tested].join(","), opponents: rr ? "" : (allOpps ? "all" : [...state.opps].join(",")),
        games: String(+$("#games").value), agent: "search", brains: String($("#brains").checked), rules: $("#rules").value, seed: String(+$("#seed").value) });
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
      ${v.map(({ x, d }) => `<tr><td>${esc(versionLabel(d))}</td><td><a href="#/deck/${encodeURIComponent(d.name)}?tab=versions">${esc(d.name)}</a></td><td class="num wr" style="${heat(x.win_rate)}">${pct(x.win_rate)}</td><td class="num small muted">${pct(x.ci95[0], 0)}–${pct(x.ci95[1], 0)}</td><td class="num">${x.win_rate === top ? "best" : sign(x.win_rate - top)}</td></tr>`).join("")}</table>`; }).join("")}</div>`;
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
  app.innerHTML = `<div class="head"><div><h1>${esc(r.name)}</h1><div class="muted">${fmtDate(r.created)} · ${r.games_total.toLocaleString()} games, ${r.games_per_matchup} per matchup${r.agent !== "heuristic" ? ` · player: ${esc(r.agent)}` : ""}${r.brains ? "" : " · untrained players"}</div></div><a class="btn" href="#/meta">← Meta</a></div>
    ${r.errors_total ? `<div class="notice">${r.errors_total} games stopped with an engine error and are not counted.</div>` : ""}
    <div class="grid2">
      <div class="panel"><h2>Ranking</h2><table><thead><tr><th>#</th><th>Deck</th><th class="num">Win rate</th><th class="num hidem">95% range</th><th class="num">Matchups won</th></tr></thead><tbody>
        ${ranking.map(x => `<tr class="link" data-deck="${esc(x.deck)}"><td>${x.rank === 1 ? '<b style="color:var(--gold)">1</b>' : x.rank}</td><td><span class="dname">${deckThumb(x.deck)}<b>${esc(x.deck)}</b></span></td><td class="num"><b>${pct(x.win_rate)}</b></td><td class="num small muted hidem">${pct(x.ci95[0], 0)}–${pct(x.ci95[1], 0)}</td><td class="num">${x.matchups_won}/${x.matchups}</td></tr>`).join("")}
      </tbody></table><p class="small muted">Tap a deck for its card statistics in this test.</p></div>
      <div class="panel" style="overflow-x:auto"><h2>Matchups</h2><p class="small muted">${some ? "Win rate of the tested deck (top) against each opponent (left), easiest first." : "Win rate of the deck on the left against the deck on top."}</p>
        <table class="matrix"><thead><tr><th></th>${names.map(n => `<th title="${esc(n)}">${deckThumb(n) || esc(n)}</th>`).join("")}</tr></thead><tbody>
        ${rowsM.map(a => `<tr><th class="rowh small"><span class="dname">${deckThumb(a)}${esc(a)}</span></th>${names.map(b => { const c = a === b ? null : some ? cell(b, a) : cell(a, b); return c ? `<td class="cell" style="${heat(c.rate)}" title="${c.games} games">${pct(c.rate, 0)}</td>` : '<td class="cell" style="background:var(--soft)"></td>'; }).join("")}</tr>`).join("")}
        </tbody></table></div>
    </div>
    ${versionsInRun(r)}
    <div id="dstats"></div>`;
  const pick = (tr, scroll) => { $$("tr.link", app).forEach(x => x.style.background = ""); tr.style.background = "var(--accent-soft)"; deckStats($("#dstats"), r, tr.dataset.deck); if (scroll) $("#dstats").scrollIntoView({ behavior: "smooth" }); };
  $$("tr.link", app).forEach(tr => tr.onclick = () => pick(tr, true));
  const first = $("tr.link", app); if (first) pick(first, false);
};

// ------------------------------------------------------------------ Play: your results
const playTabs = on => `<nav class="tabs"><a href="#/play" class="${on === "play" ? "on" : ""}">New duel</a><a href="#/record" class="${on === "record" ? "on" : ""}">My results</a><a href="#/players" class="${on === "players" ? "on" : ""}">Players</a></nav>`;
pages.record = async (app, _arg, params) => {
  const who = params.get("player") || player(), mine = who === player(), at = location.hash;
  await Promise.all([loadCards(), loadDecks(), loadFormats()]);
  const show = async () => {
    const duels = await loadDuels(who);
    app.innerHTML = `<div class="head"><div><h1>Play</h1></div><a class="btn primary" href="#/play">${ico("run")} New duel</a></div>${playTabs(mine ? "record" : "players")}${mine ? "" : `<h2 class="section">${esc(who)} <a class="small" href="#/players">← all players</a></h2>`}<div id="rec"></div>`;
    if (!duels.length) $("#rec").innerHTML = '<div class="panel empty">No duels yet. Finish a duel on the Play page and it appears here by itself.</div>';
    else duelsView($("#rec"), duels, [["me", "Your decks"], ["ai", "Against"]], show);
    if (!mine) { // someone else's results: "their"
      $$(".stat span", app).forEach(s => { s.textContent = s.textContent.replace("your win rate", "win rate").replace("you–computer", "won–lost"); });
      $$("#rec h2").forEach(h => { h.textContent = h.textContent.replace("Your decks", "Decks"); });
      if (!duels.length) $("#rec").innerHTML = `<div class="panel empty">${esc(who)} has no duels yet.</div>`;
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
// "Who is playing?": shown before anything else on a device without a player, and from the name at the top.
pages.player = async (app, _arg, params) => {
  const now = player(), next = params && params.get("next") || "#/play", list = await loadPlayers();
  app.innerHTML = `<div class="who1"><h1>Who is playing?</h1>
    ${`<div class="plist">${list.map(n => `<button type="button" class="btn pbtn ${n === now ? "on" : ""}" data-p="${esc(n)}"><span class="ava">${esc(n[0].toUpperCase())}</span><b>${esc(n)}</b>${n === now ? "<small>playing now</small>" : ""}</button>`).join("")}</div>`}
    <form class="panel" id="reg"><h2>New player</h2>
      <label class="field">Your name<input type="text" id="pname" maxlength="20" autocomplete="nickname" placeholder="First name or nickname"></label>
      <p class="small muted">Your results are kept under this name. They are public, so a nickname is fine.</p>
      <p class="small neg" id="perr" role="alert"></p><button class="btn primary">Register</button></form>
    ${cfg.token ? "" : `<p class="small muted">Duels played here stay on this device until you send them from My results. ${OWNER} can <a href="#/settings">connect this device</a> to save them automatically, with the QR code from a connected device.</p>`}</div>`;
  const go = n => { setPlayer(n); toast(`Playing as ${n}`); location.hash = next; };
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
// The players side by side
pages.players = async (app) => {
  await Promise.all([loadCards(), loadDecks()]);
  const all = groupBy(await loadAllDuels(), playerOf), now = player();
  const rows = (await loadPlayers()).map(n => { const v = all.get(n) || [], decks = [...groupBy(v, x => x.me)].sort((a, b) => b[1].length - a[1].length); return { n, v, t: tally(v), deck: decks[0] && decks[0][0] }; })
    .sort((a, b) => (b.t.n > 0) - (a.t.n > 0) || (b.t.rate ?? 0) - (a.t.rate ?? 0) || b.t.n - a.t.n);
  app.innerHTML = `<div class="head"><div><h1>Play</h1></div><a class="btn" href="#/player?next=${encodeURIComponent("#/players")}">${ico("user")} Change player</a></div>${playTabs("players")}
    <div class="panel"><table class="compact"><thead><tr><th>Player</th><th class="num">Duels</th><th class="num" title="Wins – the computer's wins">Won–lost</th><th class="num">Win rate</th><th class="hidem">Most played</th><th class="hidem">Last duels</th></tr></thead><tbody>
    ${rows.map(r => `<tr class="link" data-n="${esc(r.n)}"><td><b>${esc(r.n)}</b>${r.n === now ? ' <span class="tag">you</span>' : ""}</td><td class="num">${r.t.n}</td><td class="num">${r.t.n ? score(r.t) : "–"}</td><td class="num wr" ${r.t.n ? `style="${heat(r.t.rate)}"` : ""}>${pct(r.t.rate, 0)}</td><td class="hidem">${r.deck ? `<span class="dname">${deckThumb(r.deck)}${esc(r.deck)}</span>` : ""}</td><td class="hidem">${dots(r.v.slice(0, 5))}</td></tr>`).join("")}</tbody></table>
    <p class="small muted">Everybody's duels against the computer. Tap a player for the details.</p></div>`;
  $$("tr.link", app).forEach(tr => tr.onclick = () => location.hash = "#/record?player=" + encodeURIComponent(tr.dataset.n));
};
// ------------------------------------------------------------------ Training: are the computer players good?
// The learning loop of the computer player (workflow Self-play learning): history of the generations, from the state branch
async function drawLoop(sel = "#tloop") {
  const box = $(sel); if (!box) return;
  let h;
  try { const r = await fetch(`${cfg.raw}/${cfg.owner}/${cfg.repo}/learned-player/history.json`, { cache: "no-store" }); if (!r.ok) return; h = await r.json(); } catch { return; }
  if (!Array.isArray(h) || !h.length || !$(sel)) return;
  const last = h[h.length - 1], recent = h.slice(-40);
  const ago = t => { const m = Math.round((Date.now() - new Date(t.replace(" ", "T") + "Z")) / 60000); return m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  // small line chart: rating when known, else win rate against the rule-based player
  const pts = recent.map(e => e.rating ?? null), useR = pts.filter(x => x !== null).length >= 2, ys = useR ? pts : recent.map(e => e.vs_rules * 100);
  const vals = ys.filter(x => x !== null && x !== undefined), lo = Math.min(...vals), hi = Math.max(...vals), W = 320, H = 70;
  const xy = ys.map((y, i) => y === null || y === undefined ? null : [recent.length > 1 ? i * W / (recent.length - 1) : W / 2, H - 6 - (hi > lo ? (y - lo) / (hi - lo) : 0.5) * (H - 12)]).filter(Boolean);
  const chart = `<svg viewBox="0 0 ${W} ${H}" class="loopchart" preserveAspectRatio="none"><polyline points="${xy.map(p => p.map(v => v.toFixed(1)).join(",")).join(" ")}" fill="none" stroke="var(--accent)" stroke-width="2"/>${recent.map((e, i) => e.published && xy[i] ? `<circle cx="${xy[i][0].toFixed(1)}" cy="${xy[i][1].toFixed(1)}" r="3.5" fill="var(--good)"><title>Generation ${e.generation}: published</title></circle>` : "").join("")}</svg>`;
  const pc = x => x === null || x === undefined ? "–" : pct(x, 0);
  const b = last.belief, guess = b && b.equal_chances_error ? 1 - b.guess_error / b.equal_chances_error : null;
  const ex = last.exploiters ? Object.values(last.exploiters) : [];
  const pubs = h.filter(e => e.published).length;
  box.hidden = false;
  box.innerHTML = `<div class="row spread"><h2 style="margin:0">${ico("loop")} Learning loop</h2><span class="muted small">generation ${last.generation} · ${ago(last.time)}</span></div>
    <p class="muted small">The computer player teaches itself: it learns from its own thinking, plays a league of its earlier versions and of weakness hunters, and learns to guess hidden cards. A new version is used only when it clearly beats the best one (${pubs} so far).</p>
    <div class="loopgrid">
      <div class="stat"><b>${last.rating ? Math.round(last.rating) : "–"}</b><span>rating of this generation${useR ? "" : " (first measurements)"}</span></div>
      <div class="stat"><b>${pc(last.vs_published)}</b><span>against the best version</span></div>
      <div class="stat"><b>${pc(last.vs_rules)}</b><span>against the old rule-based player</span></div>
      <div class="stat"><b>${pc(last.expert_vs_league)}</b><span>learning from thinking vs plain self-play</span></div>
      <div class="stat"><b>${guess === null ? "–" : pct(guess, 0)}</b><span>hidden cards: better than blind guessing</span></div>
      <div class="stat"><b>${ex.length ? ex.map(pc).join(" · ") : "–"}</b><span>weakness hunters vs the best</span></div>
    </div>
    <div class="small muted" style="margin-top:8px">${useR ? "Rating" : "Win rate against the rule-based player"}, last ${recent.length} generations (green: a new best version)</div>${chart}`;
}
// ------------------------------------------------------------------ jobs: what runs on GitHub, what is planned
const wfOf = x => (x.path || "").split("/").pop();
// a page's status block: what matters now on this page (title, one sentence), its actions, and a few numbers on the side
const heroHtml = ({ cls = "", title, text = "", acts = "", side = [], art = "" }) => `<div class="hero ${cls}">${art}<div class="grow"><h2>${title}</h2>${text ? `<p>${text}</p>` : ""}${acts ? `<div class="acts">${acts}</div>` : ""}</div>${side.length ? `<div class="side">${side.map(([b, t]) => `<div><b>${b}</b><span>${t}</span></div>`).join("")}</div>` : ""}</div>`;
const ico = (n, cls = "") => `<svg class="ico ${cls}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const HEAVY_JOBS = ["fight.yml", "deck-search.yml", "train.yml", "combos.yml", "bench.yml", "exam.yml"];
const strip = (t, re) => (t || "").replace(re, "").replace(/ · \d+ min$/, "").replace(/ · \d+ × \d+ min$/, "");
// every GitHub workflow in plain words: icon, colour, name
const JOBS = {
  "self-play.yml": { ic: "🔁", c: "learn", name: (x, g) => g ? `Learning · generation ${g}` : "Learning · one generation" },
  "loop-wait.yml": { ic: "⏸️", c: "wait", name: () => "Learning paused, waiting" },
  "fight.yml": { ic: "⚔️", c: "test", name: x => "Meta test · " + strip(x.display_title, /^(Test|Fight): /) },
  "train.yml": { ic: "🧠", c: "train", name: x => "Training " + strip(x.display_title, /^Train: /) },
  "deck-search.yml": { ic: "🔎", c: "test", name: x => "Deck search · " + strip(x.display_title, /^Deck search: /).replace(/ \(.*$/, "") },
  "combos.yml": { ic: "📘", c: "test", name: () => "Combos and weaknesses" },
  "bench.yml": { ic: "📏", c: "test", name: () => "Benchmark" },
  "exam.yml": { ic: "🎓", c: "test", name: () => "Strength exam" },
  "auto-train.yml": { ic: "🧠", c: "train", name: () => "Automatic training" },
  "night.yml": { ic: "🌙", c: "site", name: () => "Backup check" },
  "pages.yml": { ic: "🌐", c: "site", name: () => "Updating the site" },
  "web-engine.yml": { ic: "⚙️", c: "site", name: () => "Updating the browser engine" },
  "convert-decks.yml": { ic: "🗂️", c: "site", name: () => "Converting deck lists" },
};
const jobOf = x => JOBS[wfOf(x)] || { ic: "⚙️", c: "site", name: () => x.display_title || x.name };
const mins = (a, b = Date.now()) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));
const span = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? " " + String(m % 60).padStart(2, "0") : ""}`;

pages.jobs = async (app) => {
  app.innerHTML = `<div class="head"><div><h1>Computer</h1><div class="muted">How strong the computer player is, how it teaches itself, and what runs on GitHub.</div></div></div>
    <div id="jhero" class="jhero"><p class="muted">Loading…</p></div>
    <div id="jprog"></div><div id="jother"></div><div id="jnext"></div><div id="jrecent"></div>
    <div class="panel section row spread"><div><h2 style="margin:0">Deck players</h2><p class="small muted" style="margin:4px 0 0">Each deck also has card weights for the old rule-based player. They are frozen now: the learned player is what gets better.</p></div><a class="btn" href="#/training">${ico("brain")} Deck training</a></div>`;
  let lcfg = {};
  try { const f = await getFile("learning.json"); if (f) lcfg = JSON.parse(f.text); } catch {}
  const GEN = +lcfg.minutes || 30, MERGE = 15;
  const win = lcfg.heavy_window || { weekday: 6, start_utc: 7, end_utc: 19 };
  const inWindow = (d = new Date()) => ((d.getUTCDay() + 6) % 7) === +win.weekday && d.getUTCHours() >= +win.start_utc && d.getUTCHours() < +win.end_utc;
  const nextWindow = () => { const d = new Date(); for (let i = 0; i < 8; i++) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + i, +win.start_utc)); if (((x.getUTCDay() + 6) % 7) === +win.weekday && (i > 0 || d.getUTCHours() < +win.end_utc)) return x; } return null; };
  const hm = d => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const day = d => d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
  const draw = async () => {
    if (!$("#jhero")) return false;
    const [r, hist] = await Promise.all([
      gh(repoPath("/actions/runs?per_page=80")).catch(() => null),
      fetch(`${cfg.raw}/${cfg.owner}/${cfg.repo}/learned-player/history.json`, { cache: "no-store" }).then(x => x.ok ? x.json() : []).catch(() => [])]);
    if (!$("#jhero")) return false;
    const runs = (r && r.workflow_runs) || [], H = Array.isArray(hist) ? hist : [], last = H[H.length - 1];
    const active = runs.filter(x => x.status !== "completed" && wfOf(x) !== "night.yml");
    const jobsOf = new Map(await Promise.all(active.map(x => gh(repoPath(`/actions/runs/${x.id}/jobs?per_page=100`)).then(j => [x.id, (j && j.jobs) || []]).catch(() => [x.id, []]))));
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
      text = merging ? "The machines have played. Now the new version is measured against the best one; it replaces it only if it's clearly stronger."
        : playing || queued ? `${playing} machine${playing === 1 ? " is" : "s are"} playing and learning${queued ? `, ${queued} still waiting for GitHub` : ""}. After ${GEN} minutes the new version is measured against the best one.`
        : "Getting the machines ready.";
      prog = `<div class="jbar"><i style="width:${Math.max(3, Math.min(100, Math.round(100 * el / total)))}%"></i></div><div class="small muted">${merging ? "measuring" : "playing"} · ${queued && !merging ? "the end depends on the machines still waiting" : `about ${span(Math.max(1, leftNow))} left in this generation`}</div>`;
    } else if (inWindow()) { cls = "pause"; title = "Sunday break"; text = "The learning pauses so the meta can be brought up to date with the best version. It starts again by itself at the end of the window."; }
    else if (heavy.length) { cls = "pause"; title = "Paused for your job"; text = `${heavy.map(x => `<b>${esc(jobOf(x).name(x))}</b>`).join(", ")} ${heavy.length > 1 ? "need" : "needs"} the machines first. The learning starts again by itself when ${heavy.length > 1 ? "they're" : "it's"} done.`; }
    else if (waits) { cls = "pause"; title = "About to start again"; text = "The learning was paused; it restarts within 5 minutes."; }
    else { cls = "off"; title = "Not running"; text = "The learning should restart by itself within minutes. If it stays like this, a backup check starts it every half hour."; }
    const pubs = H.filter(e => e.published).length;
    $("#jhero").className = "jhero " + cls;
    $("#jhero").innerHTML = `<div class="grow"><h2><span class="jdot"></span>${title}</h2><p>${text}</p>${prog}</div>
      ${H.length ? `<div class="jside"><b>${pubs}</b><span>better version${pubs === 1 ? "" : "s"} found</span></div>` : ""}`;
    // ---- progress of the computer player
    if (H.length) {
      // scale on the usual range: one broken generation must not flatten the rest (it is drawn at the bottom)
      const R = H.slice(-30), ys = R.map(e => 100 * e.vs_rules), med = [...ys].sort((a, b) => a - b)[Math.floor(ys.length / 2)];
      const lo = Math.floor(Math.max(Math.min(...ys), med - 12) - 1), hi = Math.ceil(Math.max(...ys) + 1), W = 600, HH = 120;
      const X = i => R.length > 1 ? 8 + i * (W - 16) / (R.length - 1) : W / 2, Y = v => HH - 10 - (Math.max(lo, v) - lo) / Math.max(1, hi - lo) * (HH - 20);
      const line = R.map((e, i) => `${X(i).toFixed(1)},${Y(100 * e.vs_rules).toFixed(1)}`).join(" ");
      const b = last.belief, guess = b && b.equal_chances_error ? 1 - b.guess_error / b.equal_chances_error : null;
      const card = (big, label, hint, tone = "") => `<div class="jstat ${tone}"><b>${big}</b><span>${label}</span><small>${hint}</small></div>`;
      const vp = last.vs_published, ve = last.expert_vs_league;
      $("#jprog").innerHTML = `<div class="panel section"><div class="row spread"><h2 style="margin:0">How strong is it?</h2><span class="small muted">last generation: ${last.generation} · ${ago(last.time.replace(" ", "T") + "Z")}</span></div>
        <div class="jstats">
          ${card(pct(last.vs_rules, 0), "wins against the old player", "the rule-based player it started from")}
          ${card(vp == null ? "–" : pct(vp, 0), "against its best version", "a new version needs about 55% to replace it", vp > 0.55 ? "good" : "")}
          ${card(ve == null ? "–" : pct(ve, 0), "thinking vs self-play", "above 50%: learning from its own thinking works better", ve > 0.52 ? "good" : "")}
          ${card(guess == null ? "–" : pct(guess, 0), "better at guessing hidden cards", "than guessing blindly from the decklist")}
        </div>
        <div class="small muted" style="margin:14px 0 4px">Wins against the old player, last ${R.length} generations · <span class="gdot"></span> a better version was found</div>
        <svg viewBox="0 0 ${W} ${HH}" class="jchart" preserveAspectRatio="none">
          <line x1="0" x2="${W}" y1="${Y(hi - 1)}" y2="${Y(hi - 1)}" class="grid"/><line x1="0" x2="${W}" y1="${Y(lo + 1)}" y2="${Y(lo + 1)}" class="grid"/>
          <polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
          ${R.map((e, i) => e.published ? `<line x1="${X(i).toFixed(1)}" x2="${X(i).toFixed(1)}" y1="${Y(100 * e.vs_rules).toFixed(1)}" y2="${Y(100 * e.vs_rules).toFixed(1)}" stroke="var(--good)" stroke-width="10" stroke-linecap="round" vector-effect="non-scaling-stroke"><title>Generation ${e.generation}: a better version</title></line>` : "").join("")}
        </svg><div class="row spread small muted"><span>generation ${R[0].generation}</span><span>between ${lo + 1}% and ${hi - 1}%</span><span>generation ${last.generation}</span></div></div>`;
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
    if (loop) steps.push(["🔁", "Next generation", "right after this one, by itself"]);
    else if (heavy.length || waits) steps.push(["🔁", "Learning starts again", "as soon as the machines are free (checked every 5 minutes)"]);
    steps.push(["🔁", "Every generation", `${GEN} min of play on ${esc(rolesText(lcfg.roles))}, then ~${MERGE} min to measure it`]);
    if (nw) steps.push(["🗓️", inWindow() ? "Sunday break, now" : `Sunday break · ${day(nw)}`, `${hm(nw)}–${hm(new Date(Date.UTC(nw.getUTCFullYear(), nw.getUTCMonth(), nw.getUTCDate(), +win.end_utc)))}: the meta is updated with the best version`]);
    steps.push(["✋", "Your own tests and trainings", "go first: the learning pauses while they run"]);
    $("#jnext").innerHTML = `<div class="panel section"><h2>What comes next</h2><ol class="jtime">${steps.map(([ic, t, d]) => `<li><span class="jic">${ic}</span><div><b>${t}</b><div class="small muted">${d}</div></div></li>`).join("")}</ol></div>`;
    // ---- done recently (site upkeep only when it failed)
    const RES = { success: ["good", "done"], failure: ["bad", "failed"], cancelled: ["grey", "stopped"], skipped: ["grey", "skipped"] };
    const recent = runs.filter(x => x.status === "completed" && wfOf(x) !== "night.yml" && (JOBS[wfOf(x)] || {}).c !== "site" || (x.status === "completed" && x.conclusion === "failure")).slice(0, 12);
    $("#jrecent").innerHTML = `<div class="panel section"><h2>Done recently</h2>${recent.map(x => { const j = jobOf(x), [c, t] = RES[x.conclusion] || ["grey", x.conclusion || ""];
      return `<a class="jrow" href="${esc(x.html_url)}" target="_blank" rel="noopener"><span class="jic">${j.ic}</span><div class="grow"><b>${esc(j.name(x))}</b><div class="small muted">${ago(x.updated_at)} · took ${span(mins(x.run_started_at || x.created_at, x.updated_at))}</div></div><span class="tag ${c}">${t}</span></a>`; }).join("") || '<p class="muted">Nothing yet.</p>'}</div>`;
    $$("[data-cancel]").forEach(b => b.onclick = async () => {
      if (!confirm("Stop this job?")) return;
      b.disabled = true;
      try { await gh(repoPath(`/actions/runs/${b.dataset.cancel}/cancel`), { method: "POST" }); toast("Stopping…"); setTimeout(draw, 4000); } catch (e) { toast("Could not stop: " + e.message, true); b.disabled = false; }
    });
    return !!cfg.token;
  };
  poll(draw);
};
const ROLE_WORDS = { expert: ["learning from its thinking", "learning from their thinking"], league: ["playing the league", "playing the league"], exploit: ["weakness hunter", "weakness hunters"], belief: ["hidden-card guesser", "hidden-card guessers"] };
const rolesText = r => (r || "").split(",").map(p => { const [k, n] = p.split(":"); const w = ROLE_WORDS[k.trim()] || [k, k]; return `${+n} ${+n === 1 ? w[0] : w[1]}`; }).filter(x => !x.startsWith("NaN")).join(", ").replace(/^(\d+) learning/, "$1 machines learning") || "the usual machines";
pages.computer = (app, arg, params) => pages.jobs(app, arg, params);
pages.training = async (app) => {
  let first = loadJobs(); first.catch(() => {});
  const [decks] = await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const brains = new Map(await Promise.all(decks.map(async d => [d.name, d.hasBrain ? await loadBrain(d.name) : null])));
  app.innerHTML = `<div class="head"><div><a class="small" href="#/computer">${ico("back")} Computer</a><h1>Deck training</h1><div class="muted">Makes the computer good at each deck. It plays thousands of games and keeps what wins more often. These are the opponents you meet in Play.</div></div></div>
    <div class="panel" id="tsum"></div><div class="panel section" id="tloop" hidden></div><p class="small"><a href="#/computer">${ico("computer")} See the computer's learning and everything that runs</a></p><div id="tbusy"></div><div id="tneed"></div><div id="tdone"></div>`;
  drawLoop();
  let auto = null, busySeen = null;
  const drawPage = async () => {
    let jobs = [], err = "";
    try { jobs = (await (first || loadJobs())).filter(j => j.train); } catch (e) { err = e.message; }
    first = null;
    if (!$("#tsum")) return false;
    const busy = new Map(), last = new Map();
    for (const j of jobs) { if (j.busy && !busy.has(j.name)) busy.set(j.name, j); if (!j.busy && !last.has(j.name)) last.set(j.name, j); }
    if (busySeen && [...busySeen].some(n => !busy.has(n))) { // a training just finished: read its new player
      Store.tree = null; Store.decks = null; Store.brains.clear(); if (location.hash.startsWith("#/training")) pages.training(app); return false;
    }
    busySeen = new Set(busy.keys());
    const state = d => trainState(d, brains.get(d.name)), need = decks.filter(d => state(d) !== "ok" && !busy.has(d.name)), good = decks.filter(d => state(d) === "ok");
    const running = decks.filter(d => busy.has(d.name));
    $("#tsum").innerHTML = `<div class="row spread"><div class="tcount"><b>${good.length} of ${decks.length}</b> decks have an up-to-date player${bar(good.length / decks.length, running.length ? `${running.length} training now` : need.length ? `${need.length} still to train` : "all done")}</div>
      ${need.length ? `<button class="btn primary" id="tgo">${ico("brain")} Train the ${need.length} deck${need.length > 1 ? "s" : ""} that need${need.length > 1 ? "" : "s"} it</button>` : `<span class="tag good">${running.length ? "Everything else is up to date" : "✓ Nothing to do"}</span>`}</div>
      <p class="small muted section">No automatic nightly training any more: the learned player (learning loop below) is what gets better now. A training started here goes first; the learning loop pauses until it ends.</p>${err ? `<p class="neg small">${esc(err)}</p>` : ""}`;
    const line = (d, info, act = "") => `<div class="trow"><a class="dname" href="#/deck/${encodeURIComponent(d.name)}?tab=brain">${deckThumb(d.name)}<b>${esc(d.name)}</b></a><div class="tinfo">${info}</div>${act}</div>`;
    $("#tbusy").innerHTML = running.length ? `<div class="panel section"><h2>Training now</h2>${running.map(d => { const j = busy.get(d.name), min = Math.round((Date.now() - new Date(j.started)) / 60000), total = j.minutes + 25;
      return line(d, j.waiting ? '<span class="muted small">Waiting for a free machine</span>' : bar(Math.min(0.97, min / total), min < total ? `about ${dur(Math.max(1, total - min))} left` : "finishing…")); }).join("")}</div>` : "";
    $("#tneed").innerHTML = need.length ? `<div class="panel section"><h2>Needs training</h2>${need.map(d => { const j = last.get(d.name), failed = j && !j.ok && j.result !== "cancelled";
      return line(d, `<span class="small ${failed ? "neg" : "muted"}">${failed ? `The last training failed (<a href="${esc(j.url)}" target="_blank" rel="noopener">technical details</a>)` : TRAIN_WHY[state(d)]}</span>`, `<button class="btn sm" data-train="${esc(d.name)}">Train</button>`); }).join("")}</div>` : "";
    const row = d => { const t = brains.get(d.name).training || {}, v = t.validation || {}, up = v.win_rate_after - v.win_rate_before;
      return { v: v.win_rate_after ?? -1, h: `<tr class="link" data-deck="${esc(d.name)}"><td><span class="dname">${deckThumb(d.name)}<b>${esc(d.name)}</b></span></td><td class="num wr" style="${heat(v.win_rate_after)}">${pct(v.win_rate_after, 0)}</td><td class="num ${Math.abs(up) <= (v.margin95 || 0) * 1.4 ? "muted" : up > 0 ? "pos" : "neg"}">${Number.isFinite(up) ? sign(up) : "–"}</td><td class="num">${t.sessions || 1}</td><td class="small muted hidem">${t.finished ? ago(t.finished) : ""}</td></tr>` }; };
    $("#tdone").innerHTML = good.length ? `<div class="panel section"><h2>Trained players</h2><p class="small muted">Win rate against the other decks in the final check, and how many points the last training added (grey: too small to be sure).</p>
      <table><thead><tr><th>Deck</th><th class="num">Wins</th><th class="num">Last gain</th><th class="num">Trainings</th><th class="hidem">When</th></tr></thead><tbody>${good.map(row).sort((a, b) => b.v - a.v).map(x => x.h).join("")}</tbody></table></div>` : "";
    $$("tr.link", app).forEach(tr => tr.onclick = () => location.hash = `#/deck/${encodeURIComponent(tr.dataset.deck)}?tab=brain`);
    const start = async (list, btn) => {
      if (needToken()) return;
      btn.disabled = true; let ok = 0;
      for (const d of list) try { await startTraining(d); ok++; } catch (e) { toast(`Could not start ${d.name}: ${e.message}`, true); break; }
      if (ok) toast(`Training started for ${ok} deck${ok > 1 ? "s" : ""}, about 3 hours each`);
      setTimeout(() => { if (location.hash.startsWith("#/training")) pages.training(app); }, 4000);
    };
    if ($("#tgo")) $("#tgo").onclick = e => start(need, e.target);
    $$("[data-train]", app).forEach(b => b.onclick = () => start([deckByName(b.dataset.train)], b));
    if ($("#tauto")) $("#tauto").onchange = async e => {
      if (needToken()) { e.target.checked = auto; return; }
      const on = e.target.checked;
      try { await gh(repoPath(`/actions/workflows/auto-train.yml/${on ? "enable" : "disable"}`), { method: "PUT" }); auto = on; toast(on ? "Decks are now trained every night when needed" : "Automatic training is off"); }
      catch (x) { e.target.checked = auto; toast(x.message, true); }
    };
    return running.length > 0;
  };
  gh(repoPath("/actions/workflows/auto-train.yml")).then(w => { auto = !!w && w.state === "active"; const c = $("#tauto"); if (c && w) { c.checked = auto; c.disabled = false; } }).catch(() => {});
  await poll(drawPage);
};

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
  const TN = ["", "top tier", "competitive", "rogue", "casual"], chip = g => `<a class="tag" href="#/deck/${encodeURIComponent(g.deck)}">${esc(g.deck)} <span class="muted">(${TN[g.tier]})</span></a>`;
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
  await Promise.all([loadDecks(), loadFormats(), loadCards()]);
  const meta = await loadMeta(), { rows } = meta, ranked = rows.filter(r => r.ranked), rest = rows.filter(r => !r.ranked);
  const stale = rows.filter(r => !r.ranked || r.changed), N = rows.length, all = N * (N - 1) / 2, GAMES = 100;
  const some = stale.length * (N - stale.length) + stale.length * (stale.length - 1) / 2, partial = stale.length > 0 && stale.length < N * 0.7;
  const cell = (a, b) => (meta.byDeck.get(a).opp.find(o => o.name === b) || null);
  const names = rows.filter(r => r.opp.length).map(r => r.deck);
  const top = [...ranked].sort((a, b) => b.rate - a.rate)[0];
  app.innerHTML = `<div class="head"><div><h1>Meta</h1><div class="muted">How strong each deck is when the computer plays both sides. Every number is the average win rate against the other decks.</div></div></div>
    ${heroHtml({ cls: meta.player === "search" ? "" : "pause",
      title: top ? `Top deck: ${esc(top.deck)}` : "No ranking yet",
      text: (meta.player === "search" ? "Played by the current computer player, thinking ahead on both sides." : "Still from the older, weaker player: the test with the current one isn't finished. Decks that live on its mistakes may rank too high.")
        + ` <span id="mrealtxt"></span>`,
      side: [[top ? pct(top.rate, 0) : "–", "the top deck's average"], [String(ranked.length), "decks ranked"], ['<span id="mrho">–</span>', "agreement with real tournaments"]] })}
    <div id="mjobs"></div><p class="small"><a href="#/computer">${ico("computer")} See what runs and what is planned</a></p>
    <div class="panel"><div class="row spread"><div>${stale.length ? `<b>${stale.length} deck${stale.length > 1 ? "s" : ""}</b> ${stale.length > 1 ? "are" : "is"} new, changed or barely tested` : "<b>Every deck is tested</b> with its current list"}<div class="small muted">A test plays ${GAMES} games per matchup; both sides think ahead, so it takes hours.</div></div>
      <div class="row">${partial ? `<button class="btn primary" id="msome">${ico("test")} Test those ${stale.length} <small>~${timeText(testMinutes(some, GAMES, true))}</small></button>` : ""}<button class="btn ${partial ? "" : "primary"}" id="mall">${ico("test")} Test all decks <small>~${timeText(testMinutes(all, GAMES, true))}</small></button><a class="btn" href="#/test">Custom test…</a></div></div></div>
    ${ranked.length ? `<div class="panel section"><h2>Tier list</h2>${TIERS.map(([t, , txt], i) => { const list = ranked.filter(r => tierOf(r.rate) === i);
      return list.length ? `<div class="tier t${i}"><div class="tname2"><b>${t}</b><small>${txt}</small></div><div class="tdecks">${list.map(r => `<a class="tdeck" href="#/deck/${encodeURIComponent(r.deck)}?tab=stats" title="${esc(r.deck)}: tested against ${r.opp.length} of ${N - 1} decks">${deckArt(deckByName(r.deck))}<b>${pct(r.rate, 0)}</b><small>${esc(r.deck)}</small>${r.changed ? '<span class="flag" title="Its list changed since the last test">✎</span>' : ""}</a>`).join("")}</div></div>` : ""; }).join("")}
      <p class="small muted">Tap a deck for its matchups and best cards.${ranked.some(r => r.changed) ? " ✎ = the list changed since its last test." : ""}</p></div>` : ""}
    <div id="mreal"></div>
    ${rest.length ? `<div class="panel section"><h2>Not ranked yet</h2><p class="small muted">Tested against fewer than half of the other decks.</p><div class="tdecks">${rest.map(r => `<a class="tdeck" href="#/deck/${encodeURIComponent(r.deck)}?tab=stats">${deckArt(deckByName(r.deck))}<b>${r.opp.length}/${N - 1}</b><small>${esc(r.deck)}</small></a>`).join("")}</div></div>` : ""}
    ${names.length ? `<details class="panel section"><summary><h2>All matchups</h2></summary><p class="small muted">Win rate of the deck on the left against the deck on top. Newest result of each matchup.</p><div class="scrollx"><table class="matrix"><thead><tr><th></th>${names.map(n => `<th title="${esc(n)}">${deckThumb(n)}</th>`).join("")}</tr></thead><tbody>
      ${names.map(a => `<tr><th class="rowh small"><span class="dname">${deckThumb(a)}${esc(a)}</span></th>${names.map(b => { const c = a !== b && cell(a, b); return c ? `<td class="cell" style="${heat(c.rate)}" title="${esc(a)} vs ${esc(b)} · ${c.games} games · ${fmtDate(c.run.created)}">${pct(c.rate, 0)}</td>` : '<td class="cell" style="background:var(--soft)"></td>'; }).join("")}</tr>`).join("")}</tbody></table></div></details>` : ""}
    <div class="panel section"><h2>Past tests</h2><div id="mlist"></div></div>`;
  drawReality(ranked);
  const runs = (await Promise.all((await loadRunList()).map(id => loadSummary(id).catch(() => null)))).filter(Boolean);
  if (!$("#mlist")) return;
  const listRow = r => { const u = underTest(r), top = r.ranking.find(x => !u || u.has(x.deck)); return `<a class="trow" href="#/run/${encodeURIComponent(r.id)}"><span class="grow"><b>${esc(r.name)}</b><small class="muted">${fmtDate(r.created)} · ${r.games_total.toLocaleString()} games</small></span>${top ? `<span class="dname small">${deckThumb(top.deck)}${esc(top.deck)} <b>${pct(top.win_rate, 0)}</b></span>` : ""}</a>`; };
  $("#mlist").innerHTML = runs.length ? runs.slice(0, 5).map(listRow).join("") + (runs.length > 5 ? `<details><summary class="small">${runs.length - 5} older tests</summary>${runs.slice(5).map(listRow).join("")}</details>` : "") : '<p class="muted">No tests yet.</p>';
  const go = (btn, inputs, n) => btn && (btn.onclick = async () => {
    if (needToken()) return;
    btn.disabled = true;
    try { await startTest({ games: String(GAMES), agent: "search", brains: "true", rules: rulesOf(null), seed: String(Math.floor(Math.random() * 100000)), ...inputs }); toast(`Test started: ${n} matchups`); setTimeout(() => { if (location.hash.startsWith("#/meta")) poll(jobs); }, 4000); }
    catch (e) { toast("Could not start: " + e.message, true); btn.disabled = false; }
  });
  go($("#msome"), { name: `${stale.length} new or changed deck${stale.length > 1 ? "s" : ""}`, mode: "gauntlet", decks: stale.map(r => r.deck).join(","), opponents: "all" }, some);
  go($("#mall"), { name: `All ${N} decks`, mode: "round-robin", decks: "all", opponents: "" }, all);
  let seen = null;
  const jobs = async () => {
    const list = (await loadJobs().catch(() => [])).filter(j => !j.train), busy = list.filter(j => j.busy), el = $("#mjobs");
    if (!el) return false;
    if (seen && [...seen].some(id => !busy.some(j => j.id === id))) { Store.runs = null; Store.tree = null; toast("Test finished"); pages.meta(app); return false; }
    seen = new Set(busy.map(j => j.id));
    const parts = await Promise.all(busy.map(async j => { const r = j.waiting ? null : await gh(repoPath(`/actions/runs/${j.id}/jobs?per_page=100`)).catch(() => null);
      const p = ((r && r.jobs) || []).filter(x => / of \d+$| vs /.test(x.name)); return [p.filter(x => x.status === "completed").length, p.length]; }));
    const lastFail = list[0] && !list[0].busy && !list[0].ok && list[0].result !== "cancelled" && Date.now() - new Date(list[0].started) < 864e5 ? list[0] : null;
    el.innerHTML = busy.map((j, i) => `<div class="panel jobcard"><b>Testing: ${esc(j.name)}</b>${bar(parts[i][1] ? parts[i][0] / parts[i][1] : 0.02, parts[i][1] ? (parts[i][0] === parts[i][1] ? "adding up the results…" : `${parts[i][0]} of ${parts[i][1]} parts done · started ${ago(j.started)}`) : "getting ready…")}<div class="small muted">The results appear on this page by themselves.</div></div>`).join("")
      + (lastFail ? `<div class="notice err">The test “${esc(lastFail.name)}” did not finish completely. <a href="${esc(lastFail.url)}" target="_blank" rel="noopener">Technical details</a></div>` : "");
    return busy.length > 0;
  };
  poll(jobs);
};
const startTest = inputs => dispatch("fight.yml", inputs);

// Formats and settings share a page: the settings are folded at the end, and #/settings opens them. They are drawn first
// and on their own, so a wrong token or repository (formats don't load) can still be corrected.
pages.formats = async (app, arg, params, openSettings = false) => {
  app.innerHTML = `<div class="head"><div><h1>Settings</h1><div class="muted">Formats and banlists, the connection to GitHub, the phone app and your other devices.</div></div></div>
    <details class="section" id="setts" ${openSettings ? "open" : ""}><summary class="panel row spread"><h2 style="margin:0">${ico("cog")} Connection and devices</h2><span class="small muted">GitHub token, offline copy, other devices</span></summary><div id="settsin"></div></details>
    <div id="fmts" class="section"><p class="muted">Loading…</p></div>`;
  drawSettings($("#settsin"));
  const el = $("#fmts");
  try { await drawFormats(el, params); }
  catch (e) { console.error(e); el.innerHTML = `<div class="head"><div><h1>Formats</h1></div></div><div class="notice err">${esc(e.message)}</div>`; if (!e.offline) $("#setts").open = true; }
};
pages.settings = (app, arg, params) => pages.formats(app, arg, params, true);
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
  const editCard = id => {
    const now = limitIn(cur, id), note = cur.comments && cur.comments[id];
    showCard(id, { limit: now,
      stats: `<p class="small" style="margin-top:10px">${esc(cur.name)}: <b>${LIMN[now]}</b>${note ? ` · <i>${esc(note)}</i>` : ""}</p>`,
      actions: [0, 1, 2, 3].map(v => `<button class="btn ${v === now ? "primary" : ""}" data-act="${v}">${LIMN[v]}</button>`).join(""),
      onAction: a => { const v = +a; v === 3 ? cur.limits.delete(id) : cur.limits.set(id, v); cur.dirty = true; draw(); } });
  };
  const draw = () => {
    const other = formats.find(f => f.id === cmp);
    // changes: every card restricted in either list whose limit differs
    const ids = new Set([...cur.limits.keys(), ...(other ? other.limits.keys() : [])]);
    const groups = [[], [], [], []];
    for (const id of ids) { const a = limitIn(other, id), b = limitIn(cur, id); if (a !== b) groups[b].push({ id, a, b }); }
    const changes = groups.reduce((n, g) => n + g.length, 0);
    const zoneCls = ["forb", "lim", "semi", "free"];
    app.innerHTML = `<div class="head" style="margin-bottom:10px"><div><h2 style="margin:0">Formats</h2><div class="muted small">Forbidden &amp; limited lists used to check decks and run fights.</div></div>
      <div class="row"><select id="fsel">${formats.map(f => `<option value="${esc(f.id)}" ${f === cur ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select>
      <button class="btn" id="newf">+ New</button><button class="btn" id="importb">Import list</button><button class="btn primary" id="fsave">${cur.dirty ? "Save changes" : "Save"}</button></div></div>
      <div class="panel"><div class="row">
        <label class="field">Name<input id="fn" type="text" value="${esc(cur.name)}"></label>
        <label class="field">Rules<select id="fr">${RULES.map(([v, n]) => `<option value="${v}" ${v === cur.rules ? "selected" : ""}>${n}</option>`).join("")}</select></label>
        <div class="small muted" style="flex:1;min-width:240px">${esc(cur.notes || "")}</div>
        <div class="stats"><div class="stat"><b>${[...cur.limits.values()].filter(v => v === 0).length}</b><span>forbidden</span></div>
          <div class="stat"><b>${[...cur.limits.values()].filter(v => v === 1).length}</b><span>limited</span></div>
          <div class="stat"><b>${[...cur.limits.values()].filter(v => v === 2).length}</b><span>semi-limited</span></div></div></div></div>
      <div id="importbox" class="panel" hidden><p class="small muted" style="margin-top:0">Paste an EDOPro <code>.lflist.conf</code> (lines like <code>12345678 1 --Card name</code>) or lines like <code>Pot of Greed 0</code> / <code>Card name: limited</code>. This replaces the list.</p>
        <textarea id="paste"></textarea><div class="row" style="margin-top:8px"><button class="btn" id="dopaste">Replace list</button><button class="btn" id="cancelpaste">Cancel</button></div></div>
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
    $$(".bangroups .tile", app).forEach(t => t.onclick = () => editCard(+t.dataset.id));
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
        const out = { formats: formats.map(({ id, name, rules, banlist, notes, base, comments }) => ({ id, name, rules, banlist, ...(notes ? { notes } : {}), ...(base ? { base } : {}), ...(comments && Object.keys(comments).length ? { comments } : {}) })) };
        await putFile("formats/formats.json", JSON.stringify(out, null, 1) + "\n", `Update format ${cur.name}`);
        cur.dirty = false; toast("Format saved"); draw();
      } catch (e) { toast("Save failed: " + e.message, true); $("#fsave").disabled = false; }
    };
  };
  draw();
}

pages.connect = async (app, payload) => {
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const { o, r, t } = JSON.parse(atob(b64 + "===".slice((b64.length + 3) % 4)));
    cfg.owner = o; cfg.repo = r; cfg.token = t; cfg.branch = null;
    LS.set("owner", o); LS.set("repo", r); LS.set("token", t); LS.set("player", ""); // the owner's device
    Object.assign(Store, { decks: null, formats: null, runs: null, tree: null });
    history.replaceState(null, "", location.pathname + "#/decks"); // remove the token from the address bar
    updateConn(); toast("This device is set up");
    route();
  } catch { app.innerHTML = '<div class="notice err">This setup link is damaged. Open Settings (end of the Formats page) on your connected device and show the QR code again.</div>'; }
};

function drawSettings(app) {
  app.innerHTML = `<div class="panel"><p class="small muted" style="margin-top:0">Stored only in this browser.</p><div class="form">
      <label class="field">GitHub owner<input id="owner" type="text" value="${esc(cfg.owner)}"></label>
      <label class="field">Repository<input id="repo" type="text" value="${esc(cfg.repo)}"></label>
      <label class="field" style="grid-column:span 2">Access token<input id="token" type="password" value="${esc(cfg.token)}" placeholder="github_pat_…"></label>
    </div>
    <div class="row section"><button class="btn primary" id="ssave">Save and test</button><button class="btn" id="sclear">Remove token</button><span id="smsg"></span></div></div>
    <div class="panel"><h2>Offline (phone app)</h2>
      <p class="small muted">The app keeps decks, trained players, card scripts and pictures on this device, so you can play without internet.
      Duels you play offline are sent to GitHub when you're back online. Fights, training and saving decks need the internet.</p>
      <div id="offstatus" class="small"></div>
      <div class="row section"><button class="btn" id="offnow">⬇ Update offline copy now</button><span id="offprog" class="small muted"></span></div></div>
    <div class="panel"><h2>Set up your phone or another computer</h2>
      <p class="small muted">Shows a QR code and a link that carry these settings, token included. Scan it with your phone's camera and the site opens ready to use.
      Anyone who gets this code or link can change your repository: only scan or open it on your own devices, and don't send it to others.</p>
      <button class="btn" id="phone">Show QR code</button><div id="qr" style="margin-top:12px"></div></div>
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
          ? `<span class="pos">Connected to ${esc(cfg.repoInfo.full_name)}: can save decks and formats${actions ? " and start tests and trainings" : ""}.</span>`
          : `<span class="neg">Connected, but this token cannot save files: give it <b>Contents: Read and write</b> for ${esc(cfg.repo)} on GitHub (Settings → Developer settings → Fine-grained tokens → edit), then test again.</span>`;
      }
      updateConn();
    } catch (e) { $("#smsg").innerHTML = `<span class="neg">${esc(e.message)}</span>`; }
  };
  $("#phone").onclick = async () => {
    if (!cfg.token) { toast("Save a token first", true); return; }
    const payload = btoa(JSON.stringify({ o: cfg.owner, r: cfg.repo, t: cfg.token })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const url = location.origin + location.pathname + "#/connect/" + payload;
    const box = $("#qr");
    box.innerHTML = `<div id="qrimg" style="background:#fff;padding:10px;display:inline-block;border-radius:8px"></div>
      <div class="row" style="margin-top:8px"><button class="btn sm" id="copylink">Copy link</button><button class="btn sm" id="hideqr">Hide</button></div>`;
    $("#hideqr").onclick = () => box.innerHTML = "";
    $("#copylink").onclick = async () => { try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch { prompt("Copy this link:", url); } };
    try {
      if (!window.QRCode) await new Promise((ok, bad) => { const sc = document.createElement("script"); sc.src = "https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"; sc.onload = ok; sc.onerror = bad; document.head.appendChild(sc); });
      new QRCode($("#qrimg"), { text: url, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.L });
    } catch { $("#qrimg").textContent = "Could not draw the QR code: use Copy link instead."; }
  };
  $("#sclear").onclick = () => { cfg.token = ""; LS.set("token", ""); $("#token").value = ""; updateConn(); toast("Token removed"); };
}

// The play page lives in play.js, loaded on first visit.
pages.play = async (app, arg, params) => {
  if (!window.playPage) await new Promise((ok, fail) => { const s = document.createElement("script"); s.src = "play.js" + (BUILD === "dev" ? "" : "?v=" + BUILD); s.onload = ok; s.onerror = () => fail(new Error("play.js failed to load")); document.head.appendChild(s); });
  return window.playPage(app, arg, params);
};

// ------------------------------------------------------------------ router
async function updateConn() {
  const el = $("#conn");
  const waiting = lsJSON("duelsPending", []).length + await outboxCount();
  const wait = waiting ? ` · ${waiting} to send` : "";
  if (isOffline()) { el.className = "conn off"; el.textContent = "📴 Offline" + wait; el.title = "Playing and browsing work. Saving, fights and training wait for the internet."; return; }
  el.className = "conn " + (cfg.token ? "ok" : "ro");
  el.textContent = `${player() || "Register"}${cfg.token ? wait : ""}`;
  el.title = `${cfg.token ? waiting ? "Saved on this device, will be sent to GitHub. " : "Connected. " : "This device can't save to GitHub. "}Tap to change player`;
}
window.addEventListener("offline", () => { updateConn(); toast("You're offline. You can still play and browse; saving, fights and training wait for the internet."); });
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

// ---- offline copy: everything a duel needs (decks, trained players, combo books, card scripts and pictures)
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
    saveSnapshot();
    LS.set("offline.ready", key); LS.set("offline.at", new Date().toISOString()); LS.set("offline.cards", String(codes.size)); LS.set("offline.decks", String(decks.length));
  } finally { offline.running = false; show(); const el = $("#offstatus"); if (el) drawOfflineStatus(); }
}
function drawOfflineStatus() {
  const el = $("#offstatus"); if (!el) return;
  const at = LS.get("offline.at", ""), standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  el.innerHTML = `${at ? `✓ Ready offline: ${esc(LS.get("offline.decks", "?"))} decks with their trained players, ${esc(LS.get("offline.cards", "?"))} cards (scripts and pictures). Updated ${ago(at)}.` : "Not downloaded yet."}
    ${standalone ? "" : `<br><b>Install it:</b> on iPhone, Safari → Share → <i>Add to Home Screen</i>; on Android, Chrome menu → <i>Install app</i>${installPrompt ? ' or <button class="btn sm" id="install">Install</button>' : ""}. On iPhone the offline copy is only kept for the installed app.`}`;
  const b = $("#install", el); if (b) b.onclick = async () => { installPrompt.prompt(); installPrompt = null; drawOfflineStatus(); };
}
let installPrompt = null;
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); installPrompt = e; drawOfflineStatus(); });

async function route() {
  touched = false;
  window.onbeforeunload = null;
  const app = $("#app"); app.onclick = null;
  const [path, query] = location.hash.slice(1).split("?");
  const parts = (path || "/decks").split("/").filter(Boolean);
  const page = parts[0] || "decks", arg = parts[1] ? decodeURIComponent(parts[1]) : "";
  const navKey = { deck: "decks", edit: "decks", run: "meta", test: "meta", record: "play", players: "play", player: "play", import: "play", formats: "settings", jobs: "computer", training: "computer" }[page] || page;
  $$("[data-nav]").forEach(a => a.classList.toggle("on", a.dataset.nav === navKey));
  if (!pages[page]) { location.hash = "#/decks"; return; }
  if (!player() && !["player", "settings", "connect", "import"].includes(page)) { location.replace("#/player?next=" + encodeURIComponent(location.hash || "#/decks")); return; }
  app.innerHTML = '<p class="muted">Loading…</p>';
  try { await pages[page](app, arg, new URLSearchParams(query || "")); window.scrollTo(0, 0); if (page === "settings" && $("#setts")) $("#setts").scrollIntoView(); }
  catch (e) {
    console.error(e);
    app.innerHTML = e.offline ? `<div class="notice">📴 ${esc(e.message)}</div><p><a class="btn" href="#/play">Play a duel</a> <a class="btn" href="#/decks">Decks</a></p>`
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
  if (!touched && !$(".modal") && !$(".duel")) updateSite();
}
document.addEventListener("visibilitychange", checkBuild);
window.addEventListener("hashchange", () => { if (newBuild && updateSite()) return; routing = route(); });
updateConn();
// light / dark theme (dark by default; index.html applies it before the first paint)
function drawTheme() { const dark = document.documentElement.dataset.theme !== "light", b = $("#theme"); if (b) { b.innerHTML = `<svg class="ico" aria-hidden="true"><use href="#i-${dark ? "sun" : "moon"}"/></svg>`; b.title = dark ? "Switch to light" : "Switch to dark"; } }
if ($("#theme")) $("#theme").onclick = () => { const t = document.documentElement.dataset.theme === "light" ? "dark" : "light"; document.documentElement.dataset.theme = t; LS.set("theme", t); drawTheme(); };
drawTheme();
(async () => {
  // the offline app (sw.js): only for published versions, so local development isn't cached
  if ("serviceWorker" in navigator && BUILD !== "dev") navigator.serviceWorker.register("sw.js").catch(e => console.warn("offline app not available", e));
  loadCards().catch(() => {});
  if (await readSnapshot()) refreshTree();
  routing = route();
  checkBuild();
  await routing;
  await syncDuels(); await flushOutbox(); updateConn();
  setTimeout(() => prepareOffline().catch(() => {}), 8000); // keep the offline copy up to date, quietly
})();
