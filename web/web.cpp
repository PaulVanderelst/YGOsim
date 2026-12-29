// Browser build of the simulator: you play one side, the rule-based player (with the deck's brain)
// plays the other. Compiled to WebAssembly with Emscripten (web/build.sh); driven by site/engine/worker.js.
//
// Exported functions (all strings are UTF-8, results are JSON):
//   ygs_start(config)   new duel; config lines: seed / flags / human player / deck0 main / deck0 extra /
//                       deck1 main / deck1 extra, then "BRAIN" and the AI brain in Brain::parse_kv form
//   ygs_step()          run until you have to decide or the duel ends: {"events","q","board","winner"}
//   ygs_respond(p, n)   your answer to the pending question (raw engine response bytes)
//   ygs_auto()          let the rule-based player answer your pending question for you
//
// Think-ahead opponent (config line "THINK 1"): at a decision worth searching ygs_step() stops with
// "think":{"n":options,"base":the rule-based choice}. The worker then tries the options: it copies the
// engine's memory (0..ygs_heap_end()), calls ygs_rollout(option, k), puts the memory back, and so on -
// also in helper workers, which get the same memory. ygs_choose(option) plays the best one.
//
// Computer against computer (config line "AUTO 1", tournaments): both sides are played by the computer; ygs_step() never asks.
#define YGOSIM_WEB
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#else
#include "emscripten_stub.h" // native tests (web/test_native.cpp)
#endif
#include <memory>
#include <string>
#include <unistd.h>
#include "../runner/search.h"
#include "../runner/claude.h"

using namespace ygosim;

// ---------------------------------------------------------------- calls into the page
EM_JS(int, js_card, (uint32_t code, int32_t* out), { return Module.ygsCard(code, out) ? 1 : 0; });
EM_JS(char*, js_script, (const char* name), {
	const s = Module.ygsScript(UTF8ToString(name));
	if (s === null || s === undefined) return 0;
	const n = lengthBytesUTF8(s) + 1;
	const p = _malloc(n);
	stringToUTF8(s, p, n);
	return p;
});
EM_JS(void, js_log, (const char* s), { if (Module.ygsLog) Module.ygsLog(UTF8ToString(s)); });
EM_JS(char*, js_effect_string, (uint32_t code, uint32_t idx), {
	const s = Module.ygsEffectString ? Module.ygsEffectString(code, idx) : "";
	if (!s) return 0;
	const n = lengthBytesUTF8(s) + 1, p = _malloc(n);
	stringToUTF8(s, p, n);
	return p;
});
// Effect names ("destroy target"...) come from the page, lower case
static std::string web_effect_string(uint32_t code, uint32_t idx) {
	char* p = js_effect_string(code, idx);
	if (!p) return "";
	std::string s(p);
	free(p);
	std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return (char)std::tolower(c); });
	return s;
}

// Card data comes from the page: [alias, setcode x4, type, atk, def, level(raw), race, attribute, flags]
static const Card* web_card(uint32_t code) {
	int32_t v[12] = {0};
	if (!js_card(code, v)) return nullptr;
	Card& c = g_cards[code];
	std::memset(&c.data, 0, sizeof(c.data));
	c.data.code = code;
	c.data.alias = (uint32_t)v[0];
	c.setcodes.clear();
	for (int i = 1; i <= 4; i++) if (v[i]) c.setcodes.push_back((uint16_t)v[i]);
	c.setcodes.push_back(0);
	c.data.setcodes = c.setcodes.data();
	c.data.type = (uint32_t)v[5];
	c.data.attack = v[6];
	c.data.defense = v[7];
	uint32_t lv = (uint32_t)v[8];
	c.data.level = lv & 0xff;
	c.data.lscale = (lv >> 24) & 0xff;
	c.data.rscale = (lv >> 16) & 0xff;
	c.data.race = (uint64_t)(uint32_t)v[9];
	c.data.attribute = (uint32_t)v[10];
	if (c.data.type & TYPE_LINK) { c.data.link_marker = (uint32_t)c.data.defense; c.data.defense = 0; }
	c.name = std::to_string(code);
	if (v[11] & 1) g_locks_special.insert(code);
	if (v[11] & 2) g_board_wipes.insert(code);
	if (v[11] & 512) g_summon_effect.insert(code);
	if (v[11] & 1024) g_pump[code] = 1500;
	if (v[11] & 4096) g_play_first.insert(code);
	if (v[11] & 2048) g_searchers.insert(code);
	if (v[11] & 8192) g_floats.insert(code);
	if (v[11] & 16384) g_trades_own.insert(code);
	if (v[11] & (1 << 21)) g_discard_gain.insert(code);
	if (v[11] & (1 << 22)) g_revives.insert(code);
	if (v[11] & (1 << 23)) g_discarders.insert(code);
	if (v[11] & (1 << 20)) g_tribute_draw.insert(code);
	if ((v[11] >> 15) & 31) g_ritual[code] = (uint8_t)((v[11] >> 15) & 31);
	if (v[11] & (4 | 8 | 256)) { // targeting: 4 aim at opponent, 8 at own, 256 two-sided; bits 16-64 zone; 128 face-up
		TargetInfo t;
		t.aim = (v[11] & 4) ? 1 : (v[11] & 8) ? -1 : 0;
		t.dual = (v[11] & 256) != 0;
		t.zone = (uint8_t)((v[11] >> 4) & 7);
		t.faceup = (v[11] & 128) != 0;
		g_targets[code] = t;
	}
	return &c;
}

static std::unordered_map<std::string, std::string> g_scripts;
static bool web_load_script(OCG_Duel duel, const std::string& name) {
	auto it = g_scripts.find(name);
	if (it == g_scripts.end()) {
		char* s = js_script(name.c_str());
		if (!s) return false;
		it = g_scripts.emplace(name, std::string(s)).first;
		free(s);
	}
	return OCG_LoadScript(duel, it->second.data(), (uint32_t)it->second.size(), name.c_str()) != 0;
}
// Text of a script, for reading what the cards do (runner/cardfx.h)
static std::string web_script_source(const std::string& name) {
	auto it = g_scripts.find(name);
	if (it == g_scripts.end()) { char* s = js_script(name.c_str()); if (!s) return ""; it = g_scripts.emplace(name, std::string(s)).first; free(s); }
	return it->second;
}
static int web_script_reader(void*, OCG_Duel duel, const char* name) {
	std::string n(name);
	auto p = n.find_last_of("/\\");
	if (p != std::string::npos) n = n.substr(p + 1);
	return web_load_script(duel, n) ? 1 : 0;
}
static void web_log(void*, const char* s, int type) {
	std::string m = "[engine " + std::to_string(type) + "] " + s;
	js_log(m.c_str());
}

// ---------------------------------------------------------------- tiny JSON helpers
static std::string js_str(const std::string& s) {
	std::string o = "\"";
	for (char c : s) {
		if (c == '"' || c == '\\') { o += '\\'; o += c; }
		else if ((unsigned char)c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o += b; }
		else o += c;
	}
	return o + "\"";
}
static std::string hex(const std::vector<uint8_t>& v) {
	static const char* d = "0123456789abcdef";
	std::string o;
	for (uint8_t b : v) { o += d[b >> 4]; o += d[b & 15]; }
	return o;
}

// ---------------------------------------------------------------- the duel
struct Game {
	OCG_Duel duel = nullptr;
	GameView view;
	std::unique_ptr<NetAgent> ai;           // the opponent (the learned network when the page has loaded one, else the rules)
	std::unique_ptr<HeuristicAgent> helper; // answers for you on request
	std::unique_ptr<NetAgent> ai2;          // AUTO: plays the other side
	bool both = false;                      // AUTO
	uint8_t thinker = 0;                    // whose decision is waiting for ygs_choose()
	uint8_t human = 0;
	int lp[2] = {8000, 8000};
	std::vector<uint8_t> req;
	uint8_t req_type = 0;
	bool waiting = false;   // a question for the human is pending
	bool retry = false;
	int winner = -1;        // 0/1 player, 2 draw
	int reason = -1;
	std::vector<uint32_t> deck_cards[2];
	std::string events;     // JSON items collected since the last step
	std::string cur;        // events since the last board snapshot
	std::string frames;     // [{"e":[events],"b":board}] one per engine batch, to replay the opponent's moves step by step
	std::string resps;      // every answer given to the engine since the last step (hex), yours and the computer's:
	                        // with the seed they replay the duel exactly (web/replay.cpp)
	int attempts = 0;
	// think-ahead opponent
	bool think = false;     // the opponent looks ahead
	bool claude = false;    // the opponent is Claude's computer (config line "CLAUDE 1"): look-ahead without the network, Claude's judge
	bool thinking = false;  // a decision of the opponent is waiting for ygs_choose()
	std::vector<std::vector<uint8_t>> opts;
	std::vector<uint8_t> base;
	uint64_t think_seed = 0;
	Brain brains[2];        // of engine players 0 and 1, for the play-outs
};
static Game G;
static std::string g_out;

static void event(const std::string& json) {
	if (!G.events.empty()) G.events += ",";
	G.events += json;
	if (!G.cur.empty()) G.cur += ",";
	G.cur += json;
}

struct QCard { uint32_t code = 0, pos = 0; int32_t atk = 0, def = 0; int overlays = 0; bool present = false; };
static std::vector<QCard> query(uint8_t player, uint32_t loc) {
	OCG_QueryInfo q = {};
	q.flags = QUERY_CODE | QUERY_POSITION | QUERY_ATTACK | QUERY_DEFENSE | QUERY_OVERLAY_CARD;
	q.con = player;
	q.loc = loc;
	uint32_t len = 0;
	const uint8_t* b = (const uint8_t*)OCG_DuelQueryLocation(G.duel, &len, &q);
	std::vector<QCard> out;
	if (!b || len < 4) return out;
	Rd r(b, len);
	r.get<uint32_t>();
	while (r.ok && r.i < r.n) {
		QCard c;
		uint16_t sz = r.get<uint16_t>();
		if (sz == 0) { out.push_back(c); continue; }
		c.present = true;
		for (;;) {
			if (!r.ok) break;
			uint32_t flag = r.get<uint32_t>();
			size_t body = sz >= 4 ? sz - 4 : 0;
			if (flag == QUERY_END) break;
			if (flag == QUERY_OVERLAY_CARD && body >= 4) {
				size_t start = r.i;
				c.overlays = (int)r.get<uint32_t>();
				r.i = start;
				r.skip(body);
			} else if (body == 4) {
				uint32_t v = r.get<uint32_t>();
				if (flag == QUERY_CODE) c.code = v;
				else if (flag == QUERY_POSITION) c.pos = v;
				else if (flag == QUERY_ATTACK) c.atk = (int32_t)v;
				else if (flag == QUERY_DEFENSE) c.def = (int32_t)v;
			} else r.skip(body);
			sz = r.get<uint16_t>();
		}
		out.push_back(c);
	}
	return out;
}

static std::string board_json() {
	std::string o = "[";
	for (uint8_t p = 0; p < 2; p++) {
		bool mine = p == G.human;
		auto cards = [&](uint32_t loc, bool zone, bool hide_facedown, bool hide_all) {
			std::string s = "[";
			auto v = query(p, loc);
			for (size_t i = 0; i < v.size(); i++) {
				const QCard& c = v[i];
				if (i) s += ",";
				if (!c.present) { s += "null"; continue; }
				bool hidden = hide_all || (hide_facedown && !(c.pos & POS_FACEUP));
				s += "{\"c\":" + std::to_string(hidden ? 0 : c.code) + ",\"p\":" + std::to_string(c.pos);
				if (zone) s += ",\"a\":" + std::to_string(c.atk) + ",\"d\":" + std::to_string(c.def) + ",\"o\":" + std::to_string(c.overlays);
				s += "}";
			}
			(void)zone;
			return s + "]";
		};
		if (p) o += ",";
		o += "{\"lp\":" + std::to_string(G.lp[p]);
		o += ",\"deck\":" + std::to_string(OCG_DuelQueryCount(G.duel, p, LOCATION_DECK));
		o += ",\"extra\":" + cards(LOCATION_EXTRA, false, false, !mine); // yours: all visible; the opponent's: hidden
		o += ",\"hand\":" + cards(LOCATION_HAND, false, false, !mine);
		o += ",\"m\":" + cards(LOCATION_MZONE, true, !mine, false);
		o += ",\"s\":" + cards(LOCATION_SZONE, true, !mine, false);
		o += ",\"gy\":" + cards(LOCATION_GRAVE, false, false, false);
		o += ",\"ban\":" + cards(LOCATION_REMOVED, false, true, false);
		o += "}";
	}
	return o + "]";
}

static void handle_message(uint8_t t, const uint8_t* pl, size_t pln) {
	Rd r(pl, pln);
	GameView& v = G.view;
	switch (t) {
	case MSG_WIN: {
		uint8_t w = r.get<uint8_t>();
		G.reason = r.get<uint8_t>();
		G.winner = w > 1 ? 2 : w;
		event("{\"t\":\"win\",\"p\":" + std::to_string(G.winner) + ",\"r\":" + std::to_string(G.reason) + "}");
		break;
	}
	case MSG_NEW_TURN:
		v.turn++;
		v.turn_player = r.get<uint8_t>() & 1;
		v.attack_declared = false;
		G.ai->on_new_turn();
		G.helper->on_new_turn();
		if (G.ai2) G.ai2->on_new_turn();
		event("{\"t\":\"turn\",\"n\":" + std::to_string(v.turn) + ",\"p\":" + std::to_string(v.turn_player) + "}");
		break;
	case MSG_NEW_PHASE:
		v.phase = r.get<uint16_t>();
		v.summoned_by = 2;
		event("{\"t\":\"phase\",\"ph\":" + std::to_string(v.phase) + "}");
		break;
	case MSG_HINT: {
		uint8_t ht = r.get<uint8_t>(), hp = r.get<uint8_t>();
		uint64_t d = r.get<uint64_t>();
		if (ht == HINT_SELECTMSG && hp <= 1) v.hint[hp] = d;
		if (r.ok && hp <= 1) event("{\"t\":\"hint\",\"h\":" + std::to_string(ht) + ",\"p\":" + std::to_string(hp) + ",\"d\":" + std::to_string(d) + "}");
		break;
	}
	case MSG_DRAW: {
		uint8_t p = r.get<uint8_t>() & 1;
		uint32_t cnt = r.get<uint32_t>();
		std::string codes;
		for (uint32_t i = 0; i < cnt && r.ok; i++) {
			uint32_t code = r.get<uint32_t>(); r.get<uint32_t>();
			if (i) codes += ",";
			codes += std::to_string(p == G.human ? code : 0);
		}
		event("{\"t\":\"draw\",\"p\":" + std::to_string(p) + ",\"c\":[" + codes + "]}");
		break;
	}
	case MSG_SUMMONING: case MSG_SPSUMMONING: case MSG_FLIPSUMMONING: {
		uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r);
		if (r.ok && l.con <= 1) v.on_summon(l.con, t == MSG_SUMMONING);
		const char* k = t == MSG_SUMMONING ? "summon" : t == MSG_SPSUMMONING ? "spsummon" : "flip";
		event(std::string("{\"t\":\"") + k + "\",\"p\":" + std::to_string(l.con) + ",\"c\":" + std::to_string(code) + ",\"l\":" + std::to_string(l.loc) + ",\"s\":" + std::to_string(l.seq) + "}");
		break;
	}
	case MSG_SET: {
		uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r);
		event("{\"t\":\"set\",\"p\":" + std::to_string(l.con) + ",\"c\":" + std::to_string(l.con == G.human ? code : 0) + ",\"l\":" + std::to_string(l.loc) + ",\"s\":" + std::to_string(l.seq) + "}");
		break;
	}
	case MSG_CHAINING: {
		uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r); uint8_t tc = r.get<uint8_t>();
		r.get<uint8_t>(); r.get<uint32_t>(); uint64_t desc = r.get<uint64_t>();
		uint8_t who = tc <= 1 ? tc : l.con;
		v.chain.push_back(who);
		v.on_chaining(code, who, desc);
		v.summoned_by = 2;
		event("{\"t\":\"chain\",\"p\":" + std::to_string(who) + ",\"c\":" + std::to_string(code) + ",\"d\":" + std::to_string(desc) +
		      ",\"o\":" + std::to_string(l.con) + ",\"l\":" + std::to_string(l.loc) + ",\"s\":" + std::to_string(l.seq) + "}");
		break;
	}
	case MSG_CHAIN_END: v.chain.clear(); v.on_chain_end(); break;
	case MSG_CHAIN_SOLVING: v.on_chain_solving(r.get<uint8_t>()); break;
	case MSG_CHAIN_SOLVED: v.on_chain_solved(); break;
	case MSG_BECOME_TARGET: {
		uint32_t n = r.get<uint32_t>();
		std::string xs;
		for (uint32_t i = 0; i < n && r.ok; i++) {
			Loc l = read_loc(r);
			if (!r.ok) break;
			if (!xs.empty()) xs += ",";
			xs += "[" + std::to_string(l.con) + "," + std::to_string(l.loc) + "," + std::to_string(l.seq) + "]";
		}
		event("{\"t\":\"target\",\"x\":[" + xs + "]}");
		break;
	}
	case MSG_ATTACK: {
		Loc a = read_loc(r); Loc d = read_loc(r);
		v.attack_declared = true;
		event("{\"t\":\"attack\",\"p\":" + std::to_string(a.con) + ",\"from\":" + std::to_string(a.seq) + ",\"to\":" + std::to_string(d.loc ? (int)d.seq : -1) +
		      ",\"tp\":" + std::to_string(d.con) + "}");
		break;
	}
	case MSG_DAMAGE: case MSG_PAY_LPCOST: {
		uint8_t p = r.get<uint8_t>() & 1; uint32_t val = r.get<uint32_t>();
		G.lp[p] -= (int)val;
		event("{\"t\":\"" + std::string(t == MSG_DAMAGE ? "damage" : "cost") + "\",\"p\":" + std::to_string(p) + ",\"v\":" + std::to_string(val) + "}");
		break;
	}
	case MSG_RECOVER: {
		uint8_t p = r.get<uint8_t>() & 1; uint32_t val = r.get<uint32_t>();
		G.lp[p] += (int)val;
		event("{\"t\":\"recover\",\"p\":" + std::to_string(p) + ",\"v\":" + std::to_string(val) + "}");
		break;
	}
	case MSG_LPUPDATE: { uint8_t p = r.get<uint8_t>() & 1; G.lp[p] = (int)r.get<uint32_t>(); break; }
	case MSG_CONFIRM_CARDS: { // cards shown to a player (a searched card, a revealed hand...): the opponent's ones are shown to you
		uint8_t viewer = r.get<uint8_t>(); uint32_t n = r.get<uint32_t>();
		for (uint32_t i = 0; i < n && r.ok && i < 60; i++) {
			uint32_t code = r.get<uint32_t>(); uint8_t con = r.get<uint8_t>(), loc = r.get<uint8_t>(); r.get<uint32_t>();
			if (r.ok && viewer == G.human && con != G.human && code)
				event("{\"t\":\"reveal\",\"p\":" + std::to_string(con) + ",\"c\":" + std::to_string(code) + ",\"loc\":" + std::to_string(loc) + "}");
		}
		break;
	}
	case MSG_MOVE: {
		uint32_t code = r.get<uint32_t>(); Loc from = read_loc(r), to = read_loc(r);
		if (!r.ok) break;
		v.on_move(code, from, to);
		bool vis = (to.loc & (LOCATION_GRAVE | LOCATION_REMOVED)) && !(to.loc == LOCATION_REMOVED && (to.pos & POS_FACEDOWN));
		if ((from.loc & LOCATION_ONFIELD) || (to.loc & (LOCATION_GRAVE | LOCATION_REMOVED)))
			event("{\"t\":\"move\",\"p\":" + std::to_string(from.con) + ",\"c\":" + std::to_string(vis || from.con == G.human ? code : 0) +
				",\"from\":" + std::to_string(from.loc) + ",\"to\":" + std::to_string(to.loc) + "}");
		break;
	}
	default: break;
	}
}

static std::string board_json();
// All answers to the engine go through here, so the duel can be replayed.
static void engine_answer(const uint8_t* p, size_t n) {
	OCG_DuelSetResponse(G.duel, p, (uint32_t)n);
	if (!G.resps.empty()) G.resps += ",";
	G.resps += "\"" + hex(std::vector<uint8_t>(p, p + n)) + "\"";
}
// Board snapshot after each batch of engine messages (each batch ends at a decision), with the events that led to it.
static void snapshot() {
	if (G.cur.empty()) return;
	if (!G.frames.empty()) G.frames += ",";
	G.frames += "{\"e\":[" + G.cur + "],\"b\":" + board_json() + "}";
	G.cur.clear();
}

static void run() {
	if (!G.duel) return;
	for (int iter = 0; iter < 100000 && G.winner < 0; iter++) {
		int st = OCG_DuelProcess(G.duel);
		uint32_t len = 0;
		const uint8_t* buf = (const uint8_t*)OCG_DuelGetMessage(G.duel, &len);
		uint32_t pos = 0;
		uint8_t lt = 0;
		const uint8_t* lp_ = nullptr;
		size_t ll = 0;
		while (buf && pos + 5 <= len) {
			uint32_t m;
			std::memcpy(&m, buf + pos, 4);
			if (m == 0 || pos + 4 + m > len) break;
			uint8_t t = buf[pos + 4];
			handle_message(t, buf + pos + 5, m - 1);
			lt = t; lp_ = buf + pos + 5; ll = m - 1;
			pos += 4 + m;
			if (G.winner >= 0) break;
		}
		snapshot();
		if (G.winner >= 0 || st == OCG_DUEL_STATUS_END) break;
		if (st == OCG_DUEL_STATUS_AWAITING) {
			bool retry = lt == MSG_RETRY;
			if (!retry) { G.req_type = lt; G.req.assign(lp_, lp_ + ll); G.attempts = 0; }
			else G.attempts++;
			uint8_t who = G.req.empty() ? 0 : (G.req[0] & 1);
			if (G.req_type == MSG_SELECT_IDLECMD || G.req_type == MSG_SELECT_BATTLECMD) G.view.summoned_by = 2;
			// questions with nothing to decide are answered for you
			bool trivial = G.req_type == MSG_SORT_CHAIN || G.req_type == MSG_SORT_CARD || G.req_type == MSG_SELECT_COUNTER;
			if (G.req_type == MSG_SELECT_CHAIN && G.req.size() >= 15) {
				uint32_t cnt; std::memcpy(&cnt, G.req.data() + 11, 4);
				if (cnt == 0) trivial = true;
			}
			if (who == G.human && !G.both && !trivial && G.attempts < 20) { G.waiting = true; G.retry = retry; return; }
			NetAgent* player = who != G.human ? G.ai.get() : G.ai2.get();   // null: your side
			HeuristicAgent* a = player ? player : G.helper.get();
			bool search = false;
			if (G.think && player && !trivial && G.attempts == 0) {
				G.opts = search_options(G.req_type, G.req.data(), G.req.size());
				drop_idle_end(G.duel, G.req_type, G.req.data(), G.req.size(), G.opts);
				search = G.opts.size() >= 2;
			}
			G.view.lp[0] = G.lp[0]; G.view.lp[1] = G.lp[1];
			std::vector<uint8_t> resp = a->respond(G.req_type, G.req.data(), G.req.size(), G.attempts, G.view);
			if (search) { drop_implausible(G.opts, resp, player->plausible, G.req_type, G.req.data(), G.req.size()); search = G.opts.size() >= 2; }
			if (search) {
				G.base = resp;
				splitmix(G.think_seed);
				G.thinking = true; G.thinker = who;
				return;
			}
			engine_answer(resp.data(), resp.size());
		}
	}
}

extern "C" {

EMSCRIPTEN_KEEPALIVE int ygs_start(const char* config) {
	if (G.duel) { OCG_DestroyDuel(G.duel); G.duel = nullptr; }
	G = Game();
	g_card_fallback = web_card;
	g_effect_string_fallback = web_effect_string;
	std::istringstream in(config);
	std::string line;
	auto next = [&]() { std::getline(in, line); return line; };
	uint64_t seed = std::strtoull(next().c_str(), nullptr, 10);
	uint64_t flags = std::strtoull(next().c_str(), nullptr, 10);
	G.human = (uint8_t)(std::atoi(next().c_str()) & 1);
	std::vector<uint32_t> lists[4];
	for (int k = 0; k < 4; k++) {
		std::istringstream ls(next());
		std::string tok;
		while (std::getline(ls, tok, ',')) if (!tok.empty()) lists[k].push_back((uint32_t)std::strtoul(tok.c_str(), nullptr, 10));
	}
	std::string brain_text, your_brain, rest;
	std::string* to = nullptr;
	while (std::getline(in, rest)) {
		if (rest == "BRAIN") to = &brain_text;
		else if (rest == "YOUR BRAIN") to = &your_brain; // how the play-outs expect you to play your deck
		else if (rest == "THINK 1") G.think = true;
		else if (rest == "AUTO 1") G.both = true;
		else if (rest == "CLAUDE 1") { G.claude = true; G.think = true; }
		else if (to) *to += rest + "\n";
	}
	Brain brain = Brain::parse_kv(brain_text);
	G.brains[1 - G.human] = brain;
	G.brains[G.human] = Brain::parse_kv(your_brain);
	G.think_seed = seed ^ 0x7468696e6bULL;
	static Book book;
	book = Book::parse_kv(brain_text);  // "L" and "O" lines of the combo book come with the brain
	if (g_net_ready) for (auto& l : lists) g_net.add_cards(l);  // cards newer than the network
	// Claude's computer (hybrid since 28 Dec): the network plays the play-outs and picks the options to try, the score is half
	// Claude's judge, half the network's guess (measured 58.8% against the network alone, the pure judge 22%)
	g_search.net = g_net_ready ? &g_net : nullptr;
	g_judge_hook = G.claude ? claude_value : nullptr;
	g_judge_mix = 0.5;
	g_search.horizon = SearchConfig().horizon;
	G.ai = std::make_unique<NetAgent>(seed * 31 + 7, g_search.net, brain);
	G.ai->book = book.empty() ? nullptr : &book;
	if (G.both) G.ai2 = std::make_unique<NetAgent>(seed * 31 + 13, g_search.net, G.brains[G.human]);
	G.helper = std::make_unique<HeuristicAgent>(seed * 31 + 11);
	for (int p = 0; p < 2; p++) {
		G.deck_cards[p] = lists[2 * p];
		G.deck_cards[p].insert(G.deck_cards[p].end(), lists[2 * p + 1].begin(), lists[2 * p + 1].end());
		G.view.deck_cards[p] = &G.deck_cards[p];
	}

	OCG_DuelOptions opts;
	std::memset(&opts, 0, sizeof(opts));
	uint64_t s = seed;
	for (int i = 0; i < 4; i++) opts.seed[i] = splitmix(s);
	opts.flags = flags;
	opts.team1 = {8000, 5, 1};
	opts.team2 = {8000, 5, 1};
	opts.cardReader = card_reader;
	opts.scriptReader = web_script_reader;
	opts.logHandler = web_log;
	opts.cardReaderDone = card_reader_done;
	if (OCG_CreateDuel(&G.duel, &opts) != OCG_DUEL_CREATION_SUCCESS) { G.duel = nullptr; return 1; }
	G.view.duel = G.duel;
	if (!web_load_script(G.duel, "constant.lua") || !web_load_script(G.duel, "utility.lua")) return 2;
	std::mt19937_64 rng(seed);
	for (int p = 0; p < 2; p++) {
		std::vector<uint32_t> mainDeck = lists[2 * p];
		// not std::shuffle: its order differs between the browser and a native build, and web/replay.cpp needs the same duel
		for (size_t i = mainDeck.size(); i > 1; i--) std::swap(mainDeck[i - 1], mainDeck[(size_t)(rng() % i)]);
		for (int z = 0; z < 2; z++) {
			const std::vector<uint32_t>& l = z == 0 ? mainDeck : lists[2 * p + 1];
			for (uint32_t code : l) {
				OCG_NewCardInfo info = {};
				info.team = (uint8_t)p; info.duelist = 0; info.code = code; info.con = (uint8_t)p;
				info.loc = z == 0 ? LOCATION_DECK : LOCATION_EXTRA; info.seq = 0; info.pos = POS_FACEDOWN_DEFENSE;
				OCG_DuelNewCard(G.duel, &info);
			}
		}
	}
	OCG_StartDuel(G.duel);
	return 0;
}

// The learned player's network (site/engine/net.bin); call it before ygs_start. n = 0: play by the rules only.
EMSCRIPTEN_KEEPALIVE int ygs_net(const uint8_t* p, int n) {
	g_card_fallback = web_card;
	fx::g_script_source = web_script_source;
	g_net_ready = n > 0 && g_net.load((const char*)p, (size_t)n);
	return g_net_ready ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE const char* ygs_step() {
	G.events.clear();
	G.frames.clear();
	G.cur.clear();
	G.waiting = false;
	if (!G.thinking) run();
	std::string q = "null";
	if (G.waiting && G.winner < 0)
		q = "{\"t\":" + std::to_string(G.req_type) + ",\"p\":\"" + hex(G.req) + "\",\"retry\":" + (G.retry ? "true" : "false") +
		    ",\"hint\":" + std::to_string(G.view.hint[G.human]) + "}";
	std::string think = "null";
	if (G.thinking) {
		auto it = std::find(G.opts.begin(), G.opts.end(), G.base);
		think = "{\"n\":" + std::to_string(G.opts.size()) + ",\"base\":" + std::to_string(it == G.opts.end() ? -1 : (int)(it - G.opts.begin())) + "}";
	}
	g_out = "{\"resps\":[" + G.resps + "],\"events\":[" + G.events + "],\"frames\":[" + G.frames + "],\"q\":" + q + ",\"think\":" + think + ",\"board\":" + (G.duel ? board_json() : "null") +
	        ",\"winner\":" + std::to_string(G.winner) + ",\"reason\":" + std::to_string(G.reason) +
	        ",\"turn\":" + std::to_string(G.view.turn) + ",\"tp\":" + std::to_string(G.view.turn_player) +
	        ",\"phase\":" + std::to_string(G.view.phase) + ",\"human\":" + std::to_string(G.human) + "}";
	G.resps.clear();  // handed over with this step
	return g_out.c_str();
}

EMSCRIPTEN_KEEPALIVE void ygs_respond(const uint8_t* p, int n) {
	if (!G.duel || !G.waiting) return;
	engine_answer(p, (size_t)n);
	G.view.hint[G.human] = 0; // a selection hint only applies to the question it came with
	G.waiting = false;
}

EMSCRIPTEN_KEEPALIVE void ygs_auto() {
	if (!G.duel || !G.waiting) return;
	std::vector<uint8_t> resp = G.helper->respond(G.req_type, G.req.data(), G.req.size(), G.attempts, G.view);
	engine_answer(resp.data(), resp.size());
	G.view.hint[G.human] = 0;
	G.waiting = false;
}

// End of the memory in use: everything the duel consists of lies below it.
EMSCRIPTEN_KEEPALIVE uint32_t ygs_heap_end() { return (uint32_t)(uintptr_t)sbrk(0); }

// Plays option `opt` and the next turns; returns the score for the player who decides (0..1). Destroys the duel:
// the caller puts the memory back afterwards.
EMSCRIPTEN_KEEPALIVE double ygs_rollout(int opt, int k) {
	if (!G.duel || !G.thinking || opt < 0 || opt >= (int)G.opts.size()) return -1;
	const Brain* brains[2] = {&G.brains[0], &G.brains[1]};
	return rollout(G.duel, G.view, G.thinker, G.opts[(size_t)opt], G.think_seed ^ (uint64_t)(k * 7919 + opt), brains, G.lp[0], G.lp[1], k);
}

EMSCRIPTEN_KEEPALIVE void ygs_choose(int opt) { // -1: the rule-based choice
	if (!G.duel || !G.thinking) return;
	const std::vector<uint8_t>& resp = opt < 0 || opt >= (int)G.opts.size() ? G.base : G.opts[(size_t)opt];
	if (resp != G.base && G.req_type == MSG_SELECT_BATTLECMD) {
		int32_t v; std::memcpy(&v, resp.data(), 4);
		NetAgent* a = G.thinker != G.human ? G.ai.get() : G.ai2.get();
		a->choosing_attack_target = (v & 0xffff) == 1;
		a->played(G.req_type, resp);
	}
	engine_answer(resp.data(), resp.size());
	G.thinking = false;
}

} // extern "C"
