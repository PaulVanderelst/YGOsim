// Offline app: keeps the site, the duel engine, the card data, card scripts and card pictures on the device.
// VERSION is set at deploy time (pages.yml) to the build id the page's files carry (?v=...).
"use strict";
const VERSION = "dev";
const V = VERSION === "dev" ? "" : "?v=" + VERSION;
const APP = "ygosim-app-" + VERSION;      // this version's files
const SCRIPTS = "ygosim-scripts";           // card scripts (ProjectIgnis/CardScripts), kept across versions
const IMAGES = "ygosim-images";             // card pictures, kept across versions
const SHELL = ["./", "index.html", "app.js" + V, "play.js" + V, "tournament.js" + V, "style.css" + V, "manifest.webmanifest",
  "engine/worker.js" + V, "engine/ygosim.js" + V, "engine/ygosim.wasm" + V, "engine/strings.json",
  "data/cards.json", "data/engine-cards.json", "data/cards-text.json",
  "icons/logo.svg", "icons/app-192.png", "icons/app-512.png", "icons/app-180.png",
  "fonts/barlow-condensed-latin-600-normal.woff2", "fonts/barlow-condensed-latin-700-normal.woff2"];

self.addEventListener("install", ev => {
  ev.waitUntil((async () => {
    const c = await caches.open(APP);
    // one by one: a file that fails (e.g. offline during an update) doesn't stop the others
    await Promise.all(SHELL.map(u => fetch(u, { cache: "no-store" }).then(r => r.ok ? c.put(u, r) : null).catch(() => null)));
    self.skipWaiting();
  })());
});

self.addEventListener("activate", ev => {
  ev.waitUntil((async () => {
    // keep this version and the one before (a page still open may need it), drop older ones
    const apps = (await caches.keys()).filter(k => k.startsWith("ygosim-app-") && k !== APP);
    for (const k of apps.slice(0, -1)) await caches.delete(k);
    await self.clients.claim();
  })());
});

const isScript = u => u.hostname === "raw.githubusercontent.com" && u.pathname.startsWith("/ProjectIgnis/CardScripts/");
const isImage = u => u.hostname === "images.ygoprodeck.com";

self.addEventListener("fetch", ev => {
  const req = ev.request;
  if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin === location.origin) {
    if (u.pathname.endsWith("/version.txt")) return;            // always asks the network (update check)
    if (u.pathname.includes("/__ygosim_")) return;               // the page's own cache keys
    ev.respondWith(sameOrigin(req, u));
  } else if (isScript(u)) ev.respondWith(cacheFirst(req, SCRIPTS, false));
  else if (isImage(u)) ev.respondWith(cacheFirst(req, IMAGES, true));
  // GitHub API and repository files: the page keeps its own copy (decks, brains, results)
});

async function sameOrigin(req, u) {
  // the page and the install manifest (app name and icon): always the newest when online
  const page = req.mode === "navigate" || u.pathname.endsWith("/") || u.pathname.endsWith("/index.html") || u.pathname.endsWith(".webmanifest");
  if (page) {
    // newest page when online (it names the newest files), else the saved one
    try {
      // a slow connection: after 0.8 s the saved page; the page itself notices a new version (version.txt) and reloads
      const saved = await (await caches.open(APP)).match(u.pathname.endsWith(".webmanifest") ? "manifest.webmanifest" : "index.html");
      const key = u.pathname.endsWith(".webmanifest") ? "manifest.webmanifest" : "index.html";
      const net = fetch(req).then(async r => { if (r.ok) await (await caches.open(APP)).put(key, r.clone()); return r; });   // kept also when it comes too late for this time
      net.catch(() => {});
      return await Promise.race([net, new Promise((_, fail) => setTimeout(() => fail(new Error("timeout")), saved ? 800 : 8000))]);
    } catch {
      const key = u.pathname.endsWith(".webmanifest") ? "manifest.webmanifest" : "index.html";
      return (await (await caches.open(APP)).match(key)) || (await caches.match(key, { ignoreSearch: true })) || offlinePage();
    }
  }
  // this version's copy first (an older version's file with the same address must not win)
  const hit = await (await caches.open(APP)).match(req);
  if (hit) {
    if (/\/data\/|\/engine\/strings/.test(u.pathname)) refresh(req, APP); // unversioned data: update for next time
    return hit;
  }
  try {
    const r = await fetch(req);
    if (r.ok) (await caches.open(APP)).put(req, r.clone()).catch(() => {});
    return r;
  } catch {
    // an older version of the same file is better than nothing offline
    return (await caches.match(req, { ignoreSearch: true })) || new Response("Offline and not saved on this device", { status: 503 });
  }
}

async function cacheFirst(req, name, image) {
  const c = await caches.open(name);
  const hit = await c.match(req.url);
  if (hit) return hit;
  try {
    let r;
    if (image) {
      // with CORS when the site allows it (stored at its real size), else as an opaque picture
      try { r = await fetch(req.url, { mode: "cors" }); } catch { r = await fetch(req.url, { mode: "no-cors" }); }
    } else r = await fetch(req);
    if (r.ok || r.type === "opaque") c.put(req.url, r.clone()).catch(() => {}); // storage full: still shown
    return r;
  } catch {
    return new Response("", { status: 504, statusText: "offline" });
  }
}

function refresh(req, name) {
  fetch(req, { cache: "no-store" }).then(async r => { if (r.ok) await (await caches.open(name)).put(req, r); }).catch(() => {});
}
function offlinePage() {
  return new Response(`<!doctype html><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;padding:24px">
    <h2>YGOsim</h2><p>You're offline and the app isn't saved on this device yet. Open it once with internet, then it works offline.</p>`,
    { headers: { "content-type": "text/html" } });
}

// The page asks how much is stored (Settings → Offline)
self.addEventListener("message", async ev => {
  if (ev.data && ev.data.type === "status") {
    const count = async n => (await (await caches.open(n)).keys()).length;
    ev.source.postMessage({ type: "status", version: VERSION, app: await count(APP), scripts: await count(SCRIPTS), images: await count(IMAGES) });
  }
});
