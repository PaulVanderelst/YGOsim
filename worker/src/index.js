// YGOsim relay (Cloudflare Worker + one Durable Object).
//
// Lets the app's other players have an account (sign up with the club password, then log in with their own name and password on
// any device) and save their own decks, crate and duels without the owner's GitHub token. Everything is checked here; the token that
// writes to the private data repository (env.DATA_TOKEN, a Worker secret) never leaves the Worker. The owner is recognised by his
// own GitHub token (the app sends it; the Worker asks GitHub whose it is) and can set the club password, reset or block accounts.
//
// Data repository (env.DATA_REPO, e.g. PaulVanderelst/YGOsim-data):
//   decks/<player>/<deck>.ydk   crates/<player>.json   duels/<player>/<id>.json
// The Durable Object keeps a copy of every file it wrote, so reading the shared data costs no call to GitHub.

const MAX_DECK = 20000, MAX_DUEL = 60000, MAX_CRATE = 400000, MAX_DECKS_PER_PLAYER = 60, SESSION_DAYS = 180, ITER = 10000;

export default {
	async fetch(req, env) {
		const cors = corsHeaders(req, env);
		if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
		const hub = env.HUB.get(env.HUB.idFromName("main"));
		const res = await hub.fetch(req);
		const out = new Response(res.body, res);
		for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
		return out;
	},
};

function corsHeaders(req, env) {
	const origin = req.headers.get("Origin") || "";
	const allowed = (env.ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
	const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
	return {
		"Access-Control-Allow-Origin": ok ? origin : allowed[0] || "*",
		"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type, Authorization, X-GitHub-Token",
		"Access-Control-Max-Age": "86400",
		"Vary": "Origin",
	};
}

// ---------------------------------------------------------------- helpers
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
const fail = (status, error) => json({ error }, status);
const randomToken = () => { const b = crypto.getRandomValues(new Uint8Array(32)); return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const sha256 = async s => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function pbkdf2(pass, saltHex) {
	const key = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
	const salt = new Uint8Array(saltHex.match(/../g).map(x => parseInt(x, 16)));
	return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: ITER, hash: "SHA-256" }, key, 256));
}
const newSalt = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const safeEqual = (a, b) => { if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
// player names: letters, digits, spaces, - and _, 2 to 24 characters; files use a lower-case slug
const cleanName = s => String(s || "").normalize("NFC").replace(/\s+/g, " ").trim();
const nameOk = s => /^[\p{L}\p{N}][\p{L}\p{N} _-]{1,23}$/u.test(s);
const slug = s => String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
const b64 = s => { const b = enc.encode(s); let t = ""; for (const x of b) t += String.fromCharCode(x); return btoa(t); };

// A deck file: only card numbers and the header lines the app writes; card numbers are 1 to 9 digits, at most 3 of a card
// checked by the app's format rules, not here (the relay only keeps the file well-formed and small).
function checkDeck(text) {
	if (typeof text !== "string" || text.length > MAX_DECK) return "deck too big";
	const lines = text.replace(/\r/g, "").split("\n");
	if (lines.length > 400) return "deck too long";
	let cards = 0;
	for (const l of lines) {
		const t = l.trim();
		if (!t) continue;
		if (/^\d{1,9}$/.test(t)) { cards++; continue; }
		if (/^(#main|#extra|!side)$/.test(t)) continue;
		if (/^#(created by .{0,40}|format [\w-]{1,30}|cover \d{1,9}|family .{1,40}|era .{1,40}|variant .{1,40}|tweak .{1,40}|parent [\w-]{1,60}|creator .{1,30}|name .{1,60})$/.test(t)) continue;
		return "unexpected line in the deck: " + t.slice(0, 40);
	}
	if (cards < 1 || cards > 120) return "a deck has 1 to 120 cards";
	return null;
}

// ---------------------------------------------------------------- the coordinator
export class Hub {
	constructor(ctx, env) {
		this.ctx = ctx; this.env = env; this.store = ctx.storage;
		this.queue = Promise.resolve();          // commits to GitHub, one after another
		this.hits = new Map();                   // rate limits: key -> [count, window start]
		this.owners = new Map();                 // verified owner tokens (hash -> expiry)
	}

	limit(key, max, seconds) {
		const now = Date.now(), h = this.hits.get(key);
		if (!h || now - h[1] > seconds * 1000) { this.hits.set(key, [1, now]); return false; }
		h[0]++; return h[0] > max;
	}

	async fetch(req) {
		const url = new URL(req.url), path = url.pathname.replace(/\/+$/, "") || "/", m = req.method;
		const ip = req.headers.get("CF-Connecting-IP") || "local";
		try {
			if (path === "/" && m === "GET") return json({ ok: true, service: "YGOsim relay", open: !!(await this.store.get("club")) });
			if (path === "/signup" && m === "POST") return this.signup(await req.json(), ip);
			if (path === "/login" && m === "POST") return this.login(await req.json(), ip);
			if (path.startsWith("/admin/")) {
				if (!(await this.isOwner(req))) return fail(403, "only the owner can do this");
				return this.admin(path.slice(7), m, m === "GET" ? null : await req.json().catch(() => ({})));
			}
			// everything else needs a session (a player) or the owner's token (reading)
			const who = await this.session(req);
			if (path === "/data" && m === "GET") { if (!who && !(await this.isOwner(req))) return fail(401, "log in first"); return this.data(); }
			if (!who) return fail(401, "log in first");
			if (this.limit("w:" + who.key, 60, 60)) return fail(429, "too many changes in a minute; wait a little");
			if (path === "/me" && m === "GET") return json({ name: who.name });
			if (path === "/logout" && m === "POST") { await this.store.delete("sess:" + who.sid); return json({ ok: true }); }
			if (path === "/password" && m === "POST") return this.changePassword(who, await req.json());
			if (path === "/deck" && m === "PUT") return this.putDeck(who, await req.json());
			if (path.startsWith("/deck/") && m === "DELETE") return this.deleteDeck(who, decodeURIComponent(path.slice(6)));
			if (path === "/crate" && m === "PUT") return this.putCrate(who, await req.json());
			if (path === "/duel" && m === "POST") return this.postDuel(who, await req.json());
			return fail(404, "unknown request");
		} catch (e) {
			return fail(500, "relay error: " + (e && e.message || e));
		}
	}

	// -------- accounts
	async signup(body, ip) {
		if (this.limit("su:" + ip, 5, 3600)) return fail(429, "too many tries; wait an hour");
		const club = await this.store.get("club");
		if (!club) return fail(403, "sign-ups are closed (the owner has not set a club password)");
		if (!safeEqual(await pbkdf2(String(body.club || ""), club.salt), club.hash)) return fail(403, "wrong club password");
		const name = cleanName(body.name), pass = String(body.password || "");
		if (!nameOk(name)) return fail(400, "names have 2 to 24 letters, digits, spaces, - or _");
		if (pass.length < 6 || pass.length > 200) return fail(400, "choose a password of at least 6 characters");
		const key = slug(name);
		if (!key || key === slug(this.env.OWNER_NAME || "Paul") || key === "claude") return fail(409, "this name is taken");
		if (await this.store.get("acct:" + key)) return fail(409, "this name is taken");
		const salt = newSalt();
		await this.store.put("acct:" + key, { name, key, salt, hash: await pbkdf2(pass, salt), created: new Date().toISOString(), blocked: false });
		return json({ name, session: await this.newSession(key, name) });
	}

	async login(body, ip) {
		const key = slug(cleanName(body.name));
		if (this.limit("li:" + ip, 20, 900) || this.limit("la:" + key, 10, 900)) return fail(429, "too many tries; wait 15 minutes");
		const a = key && await this.store.get("acct:" + key);
		const ok = a && safeEqual(await pbkdf2(String(body.password || ""), a.salt), a.hash);
		if (!ok) return fail(403, "wrong name or password");
		if (a.blocked) return fail(403, "this account is blocked");
		return json({ name: a.name, session: await this.newSession(key, a.name) });
	}

	async newSession(key, name) {
		const token = randomToken(), sid = await sha256(token);
		await this.store.put("sess:" + sid, { key, name, exp: Date.now() + SESSION_DAYS * 864e5 });
		return token;
	}

	async session(req) {
		const h = req.headers.get("Authorization") || "";
		const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
		if (!token) return null;
		const sid = await sha256(token), s = await this.store.get("sess:" + sid);
		if (!s || s.exp < Date.now()) return null;
		const a = await this.store.get("acct:" + s.key);
		if (!a || a.blocked) return null;
		return { key: s.key, name: a.name, sid };
	}

	async changePassword(who, body) {
		const a = await this.store.get("acct:" + who.key), pass = String(body.password || "");
		if (!safeEqual(await pbkdf2(String(body.old || ""), a.salt), a.hash)) return fail(403, "wrong current password");
		if (pass.length < 6) return fail(400, "choose a password of at least 6 characters");
		a.salt = newSalt(); a.hash = await pbkdf2(pass, a.salt);
		await this.store.put("acct:" + who.key, a);
		return json({ ok: true });
	}

	// -------- the owner: recognised by a GitHub token that belongs to env.OWNER (asked to GitHub, remembered 10 minutes)
	async isOwner(req) {
		const t = (req.headers.get("X-GitHub-Token") || "").trim();
		if (!t) return false;
		if (this.env.DEV_OWNER_TOKEN && t === this.env.DEV_OWNER_TOKEN) return true;   // local tests only (never set online)
		const h = await sha256(t), until = this.owners.get(h);
		if (until && until > Date.now()) return true;
		if (this.limit("own", 30, 60)) return false;
		const r = await fetch("https://api.github.com/user", { headers: { Authorization: "Bearer " + t, "User-Agent": "ygosim-relay", Accept: "application/vnd.github+json" } });
		if (!r.ok) return false;
		const u = await r.json();
		const ok = (u.login || "").toLowerCase() === String(this.env.OWNER || "").toLowerCase();
		if (ok) this.owners.set(h, Date.now() + 600e3);
		return ok;
	}

	async admin(what, m, body) {
		if (what === "club" && m === "POST") {
			const p = String(body.password || "");
			if (!p) { await this.store.delete("club"); return json({ ok: true, open: false }); }
			if (p.length < 6) return fail(400, "choose at least 6 characters");
			const salt = newSalt(); await this.store.put("club", { salt, hash: await pbkdf2(p, salt), set: new Date().toISOString() });
			return json({ ok: true, open: true });
		}
		if (what === "accounts" && m === "GET") {
			const all = await this.store.list({ prefix: "acct:" }), out = [];
			for (const [, a] of all) out.push({ name: a.name, created: a.created, blocked: !!a.blocked });
			return json({ accounts: out, open: !!(await this.store.get("club")) });
		}
		const key = slug(cleanName(body && body.name)), a = key && await this.store.get("acct:" + key);
		if (!a) return fail(404, "no such account");
		if (what === "reset" && m === "POST") {
			const p = String(body.password || ""); if (p.length < 6) return fail(400, "choose at least 6 characters");
			a.salt = newSalt(); a.hash = await pbkdf2(p, a.salt); await this.store.put("acct:" + key, a);
			await this.dropSessions(key); return json({ ok: true });
		}
		if (what === "block" && m === "POST") {
			a.blocked = !!body.blocked; await this.store.put("acct:" + key, a);
			if (a.blocked) await this.dropSessions(key);
			return json({ ok: true, blocked: a.blocked });
		}
		return fail(404, "unknown admin request");
	}

	async dropSessions(key) {
		const all = await this.store.list({ prefix: "sess:" });
		const gone = [...all].filter(([, s]) => s.key === key).map(([k]) => k);
		if (gone.length) await this.store.delete(gone);
	}

	// -------- data
	async data() {
		const files = await this.store.list({ prefix: "file:" }), out = { decks: [], crates: {}, crateLists: {}, duels: [], players: [] };
		for (const [, a] of await this.store.list({ prefix: "acct:" })) if (!a.blocked) out.players.push(a.name);   // every player with an account
		for (const [k, v] of files) {
			const p = k.slice(5);
			let mm;
			if ((mm = p.match(/^decks\/([^/]+)\/([^/]+)\.ydk$/))) out.decks.push({ player: v.player, file: mm[2], text: v.text });
			else if ((mm = p.match(/^crates\/([^/]+)\.json$/))) { const c = JSON.parse(v.text); out.crates[v.player] = Array.isArray(c) ? c : c.decks; out.crateLists[v.player] = Array.isArray(c) ? {} : c.lists; }
			else if (p.startsWith("duels/")) out.duels.push(JSON.parse(v.text));
		}
		return json(out);
	}

	async putDeck(who, body) {
		const name = slug(body.name), text = String(body.text || "");
		if (!name) return fail(400, "the deck needs a name");
		const bad = checkDeck(text); if (bad) return fail(400, bad);
		const path = `decks/${who.key}/${name}.ydk`;
		if (!(await this.store.get("file:" + path))) {
			// a deck is known by its name, so two players can't use the same one
			for (const k of (await this.store.list({ prefix: "file:decks/" })).keys()) if (k.endsWith(`/${name}.ydk`)) return fail(409, `there is already a deck called "${name}"; choose another name`);
			const mine = await this.store.list({ prefix: `file:decks/${who.key}/` });
			if (mine.size >= MAX_DECKS_PER_PLAYER) return fail(400, `at most ${MAX_DECKS_PER_PLAYER} decks per player`);
		}
		// the creator is always the player: a "#creator" line is set here, whatever the file said
		const fixed = text.replace(/\r/g, "").split("\n").filter(l => !/^#creator /.test(l.trim()));
		const at = Math.max(0, fixed.findIndex(l => l.trim() === "#main"));
		fixed.splice(at, 0, "#creator " + who.name);
		return this.write(path, fixed.join("\n"), who, `Deck ${name} by ${who.name}`);
	}

	async deleteDeck(who, name) {
		const path = `decks/${who.key}/${slug(name)}.ydk`;
		if (!(await this.store.get("file:" + path))) return fail(404, "no such deck of yours");
		return this.write(path, null, who, `Deck ${slug(name)} removed by ${who.name}`);
	}

	async putCrate(who, body) {
		const list = Array.isArray(body.decks) ? body.decks.map(x => String(x).slice(0, 80)).slice(0, 300) : null;
		if (!list) return fail(400, "a crate is a list of deck names");
		// decks made by others, as they were when this player added them: they stay when their maker changes or deletes them
		const lists = {};
		for (const [n, text] of Object.entries(body.lists && typeof body.lists === "object" ? body.lists : {})) {
			if (!list.includes(n)) continue;
			const bad = checkDeck(text); if (bad) return fail(400, `${n}: ${bad}`);
			lists[n] = text;
		}
		const data = JSON.stringify({ decks: list, lists });
		if (data.length > MAX_CRATE) return fail(400, "your crate is full: take some decks out first");
		return this.write(`crates/${who.key}.json`, data, who, `Crate of ${who.name}`);
	}

	async postDuel(who, body) {
		const text = JSON.stringify(body || {});
		if (text.length > MAX_DUEL) return fail(400, "duel too big");
		if (this.limit("d:" + who.key, 30, 3600)) return fail(429, "too many duels saved this hour");
		const d = Object.assign({}, body, { p: who.name });      // the duel is always the player's own
		const id = slug(String(body.id || "")) || randomToken().slice(0, 12).toLowerCase();
		return this.write(`duels/${who.key}/${id}.json`, JSON.stringify(d), who, `Duel of ${who.name}`);
	}

	// keep the copy here at once, then commit to GitHub in order (a retry on a conflict)
	async write(path, text, who, message) {
		const old = await this.store.get("file:" + path);
		if (text === null) await this.store.delete("file:" + path);
		else await this.store.put("file:" + path, { text, player: who.name, sha: old && old.sha });
		const job = this.queue.then(() => this.commit(path, text, message)).catch(e => ({ error: String(e && e.message || e) }));
		this.queue = job;
		const r = await job;
		if (r && r.error) { await this.store.put("pend:" + path, 1); return json({ ok: true, saved: "relay", github: r.error }); } // kept here; sent again with the next change
		await this.store.delete("pend:" + path);
		const pend = await this.store.list({ prefix: "pend:", limit: 8 });   // earlier saves GitHub missed (few per request: GitHub calls are limited)
		for (const [k] of pend) {
			const p = k.slice(5), f = await this.store.get("file:" + p);
			const q = await this.commit(p, f ? f.text : null, "Saved again by the relay").catch(e => ({ error: String(e) }));
			if (!q || !q.error) await this.store.delete(k); else break;
		}
		return json({ ok: true, saved: "github" });
	}

	async commit(path, text, message, again = false) {
		const repo = this.env.DATA_REPO, api = `https://api.github.com/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
		const h = { Authorization: "Bearer " + this.env.DATA_TOKEN, "User-Agent": "ygosim-relay", Accept: "application/vnd.github+json", "Content-Type": "application/json" };
		const cur = await this.store.get("file:" + path);
		let sha = cur && cur.sha;
		if (!sha || again) { const g = await fetch(api, { headers: h }); sha = g.ok ? (await g.json()).sha : undefined; }
		if (text === null) {
			if (!sha) return {};
			const r = await fetch(api, { method: "DELETE", headers: h, body: JSON.stringify({ message, sha }) });
			if (r.ok || r.status === 404) return {};
			if ((r.status === 409 || r.status === 422) && !again) return this.commit(path, text, message, true);
			throw new Error("GitHub " + r.status);
		}
		const r = await fetch(api, { method: "PUT", headers: h, body: JSON.stringify({ message, content: b64(text), ...(sha ? { sha } : {}) }) });
		if ((r.status === 409 || r.status === 422) && !again) return this.commit(path, text, message, true);
		if (!r.ok) throw new Error("GitHub " + r.status);
		const j = await r.json(), now = await this.store.get("file:" + path);
		if (now && now.text === text) { now.sha = j.content.sha; await this.store.put("file:" + path, now); }
		return {};
	}
}
