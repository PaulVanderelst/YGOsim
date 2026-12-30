// Plays many duels between two decks and writes statistics.
//
// Usage:
//   run --cdb DIR --scripts DIR --deck-a A.ydk --deck-b B.ydk [options]
// Options:
//   --games N          number of games (default 100); A goes first in even games
//   --seed S           base seed (default 1); same seed = same games
//   --agent-a KIND     random | heuristic (default heuristic)
//   --agent-b KIND     random | heuristic (default heuristic)
//   --threads T        games in parallel (default: all cores)
//   --turn-limit N     a game still going after N turns is a draw (default 100)
//   --rules R          mr2 | mr3 | mr4 | mr5 (default mr3); add -draw (mr3-draw) for "first player draws"
//   --brain-a FILE     learned values for deck A's heuristic player (decks/<deck>.brain.json)
//   --book-a FILE      combo book for deck A (decks/<deck>.book.json); --book-b for deck B
//   --agent-a audit    plays like heuristic but judges each choice with look-ahead (YGOSIM_AUDIT=file)
//   YGOSIM_LINES=file  record each own turn's main-phase actions, position change and result (for scripts/book.py)
//   --brain-b FILE     same for deck B
//   search player:     --agent-a search [--search-rollouts 20] [--search-horizon 1] [--search-options 12]
//                      [--search-procs CORES] [--search-chains 1] [--search-fair 1]  (plays one game at a time, rollouts in parallel)
//   learned player:    --agent-a net --net site/engine/net.bin   (runner/net.h; with --net, "search" uses the network too, --search-net 0 = not)
//   --out DIR          output folder (default results)
//
// Output in DIR:
//   summary.json   totals, win rates with 95% intervals, turn statistics, per-card statistics
//   games.csv      one line per game
//   games.jsonl    one JSON object per game, with the cards each side drew and used
#include <chrono>
#include <cmath>
#include <set>
#include <thread>
#include "net.h"
#include "search.h"

using namespace ygosim;

// ---------------------------------------------------------------- what we record per game
struct SideLog {
	std::set<uint32_t> drawn;              // reached the hand (draw or added to hand)
	std::map<uint32_t, int> used;          // summoned, set or effect activated, by card
	std::map<uint32_t, int> first_used;    // turn the card was first used
	int lp = 8000;
	int self_targets = 0;                  // own cards hit by own harmful targeting effects (a misplay)
};

struct GameResult {
	int game = 0;
	bool a_first = true;
	int winner_side = -2;  // 0 = deck A, 1 = deck B, -1 = draw, -3 = turn limit
	int reason = -1;       // engine win reason: 1 life points, 2 deck out, 0x10+ card effect
	int turns = 0;
	uint32_t final_blow = 0; // card that dealt the last damage (approximate)
	SideLog side[2];        // indexed by deck: 0 = A, 1 = B
	bool error = false;
	std::string err;
};

static int g_turn_limit = 100;
// Time limits (0 = none): a game longer than g_game_seconds ends as a limit draw (some card loops make a game endless with
// look-ahead players); after g_max_seconds no new game starts and the games played so far are reported.
static double g_game_seconds = 0, g_max_seconds = 0;

// ---------------------------------------------------------------- diagnostics (YGOSIM_DIAG=1, YGOSIM_TRACE=file)
// Counted per agent kind ("heuristic"/"random") so two player versions can be compared.
struct Diag {
	long attacks = 0, direct = 0, att_win = 0, att_trade = 0, att_lose = 0, att_bounce = 0;
	long chain_offers = 0, chain_used = 0, own_turns = 0, idle_turns = 0, extra_summons = 0;
	long decisions = 0, retries = 0, normal_summons = 0, hand_end_sum = 0;
	std::map<int, long> retries_by_type;
};
static bool g_diag = false;
static std::mutex g_diag_mutex;
static std::map<std::string, Diag> g_diag_by_agent;
static std::string g_trace_path;
static int g_trace_game = 0;

static std::string decision_text(uint8_t type, const std::vector<uint8_t>& req, const std::vector<uint8_t>& resp) {
	Rd r(req.data(), req.size());
	int32_t v = 0;
	if (resp.size() >= 4) std::memcpy(&v, resp.data(), 4);
	auto nm = [](uint32_t c) { return card_name(c); };
	std::string out;
	switch (type) {
	case MSG_SELECT_IDLECMD: {
		r.get<uint8_t>();
		std::vector<std::pair<int, uint32_t>> opts[6];
		size_t extra[6] = {6, 6, 3, 6, 6, 15};
		for (int t = 0; t < 6; t++) {
			uint32_t c = r.get<uint32_t>();
			for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t code = r.get<uint32_t>(); r.skip(extra[t]); opts[t].push_back({(int)i, code}); }
		}
		const char* tn[] = {"summon", "special summon", "change position", "set monster", "set spell/trap", "activate"};
		std::string avail;
		for (int t = 0; t < 6; t++) for (auto& o : opts[t]) avail += std::string(avail.empty() ? "" : ", ") + tn[t] + " " + nm(o.second);
		int t = v & 0xffff, i = v >> 16;
		if (t <= 5 && i < (int)opts[t].size()) out = std::string(tn[t]) + " " + nm(opts[t][i].second);
		else out = t == 6 ? "go to battle" : t == 7 ? "end turn" : "?";
		return out + "   [options: " + (avail.empty() ? "none" : avail) + "]";
	}
	case MSG_SELECT_BATTLECMD: {
		r.get<uint8_t>();
		uint32_t c = r.get<uint32_t>();
		std::vector<uint32_t> act, atk;
		for (uint32_t i = 0; i < c && r.ok; i++) { act.push_back(r.get<uint32_t>()); r.skip(15); }
		uint32_t a = r.get<uint32_t>();
		for (uint32_t i = 0; i < a && r.ok; i++) { atk.push_back(r.get<uint32_t>()); r.skip(4); }
		int t = v & 0xffff, i = v >> 16;
		if (t == 0 && i < (int)act.size()) return "activate " + nm(act[i]);
		if (t == 1 && i < (int)atk.size()) return "attack with " + nm(atk[i]);
		return t == 2 ? "main phase 2" : t == 3 ? "end turn" : "?";
	}
	case MSG_SELECT_CHAIN: {
		r.skip(3); r.skip(8);
		uint32_t c = r.get<uint32_t>();
		std::vector<uint32_t> codes;
		for (uint32_t i = 0; i < c && r.ok; i++) { codes.push_back(r.get<uint32_t>()); r.skip(19); }
		if (v < 0 || v >= (int)codes.size()) { std::string o; for (auto x : codes) o += (o.empty() ? "" : ", ") + nm(x); return "pass (could chain: " + o + ")"; }
		return "chain " + nm(codes[v]);
	}
	case MSG_SELECT_CARD: case MSG_SELECT_TRIBUTE: {
		r.skip(2); r.skip(8);
		uint32_t c = r.get<uint32_t>();
		std::vector<uint32_t> codes;
		size_t L = type == MSG_SELECT_CARD ? 10 : 7;
		for (uint32_t i = 0; i < c && r.ok; i++) { codes.push_back(r.get<uint32_t>()); r.skip(L); }
		std::string o = "choose";
		if (resp.size() >= 8) {
			uint32_t k; std::memcpy(&k, resp.data() + 4, 4);
			for (uint32_t j = 0; j < k && 8 + 2 * j + 1 < resp.size(); j++) { uint16_t ix; std::memcpy(&ix, resp.data() + 8 + 2 * j, 2); if (ix < codes.size()) o += " " + nm(codes[ix]) + ";"; }
		}
		return o;
	}
	case MSG_SELECT_EFFECTYN: { r.get<uint8_t>(); uint32_t code = r.get<uint32_t>(); return std::string(v ? "use " : "don't use ") + nm(code); }
	case MSG_SELECT_POSITION: { r.get<uint8_t>(); uint32_t code = r.get<uint32_t>(); return nm(code) + (v & POS_ATTACK ? " in attack" : v & POS_FACEDOWN ? " face-down defense" : " in defense"); }
	case MSG_SELECT_YESNO: return v ? "yes" : "no";
	default: { char b[48]; snprintf(b, sizeof b, "answer (%zu bytes)", resp.size()); return b; }
	}
}
static uint64_t g_rules = DUEL_MODE_MR3;
static std::string g_rules_name = "mr3";
static const Brain* g_brain[2] = {nullptr, nullptr}; // by deck side
static const Book* g_book[2] = {nullptr, nullptr};   // combo books, by deck side
static FILE* g_lines = nullptr;                        // YGOSIM_LINES: each own turn's main-phase actions (JSON lines)
static std::string jstr(const std::string& s);
static std::mutex g_lines_mutex;

static GameResult play_game(const Deck& A, const Deck& B, const std::string& kindA, const std::string& kindB,
                            int game, uint64_t seed) {
	GameResult res;
	res.game = game;
	res.a_first = (game % 2 == 0);
	const auto game_t0 = std::chrono::steady_clock::now();
	// player index in the engine -> deck side
	int side_of[2] = {res.a_first ? 0 : 1, res.a_first ? 1 : 0};
	const Deck* decks[2] = {res.a_first ? &A : &B, res.a_first ? &B : &A};
	std::unique_ptr<Agent> agents[2];
	SearchAgent* searchers[2] = {nullptr, nullptr};
	for (int p = 0; p < 2; p++) {
		const std::string& kind = side_of[p] == 0 ? kindA : kindB;
		uint64_t s = seed * 7919 + (p ? 101 : 13);
		if (kind == "search" || kind == "audit") {
			auto sa = std::make_unique<SearchAgent>(s, g_brain[side_of[p]] ? *g_brain[side_of[p]] : Brain());
			sa->brains[0] = g_brain[side_of[0]];
			sa->brains[1] = g_brain[side_of[1]];
			sa->audit = kind == "audit";
			sa->deck_name = decks[p]->name;
			searchers[p] = sa.get();
			agents[p] = std::move(sa);
		} else {
			if (kind == "net") agents[p] = std::make_unique<NetAgent>(s, &g_net, g_brain[side_of[p]] ? *g_brain[side_of[p]] : Brain());
			else agents[p] = make_agent(kind, s, g_brain[side_of[p]]);
		}
		if (auto* h = dynamic_cast<HeuristicAgent*>(agents[p].get())) h->book = g_book[side_of[p]];
	}

	OCG_Duel duel = create_duel(decks, seed, g_rules);
	if (!duel) {
		res.error = true;
		res.err = "duel creation failed";
		return res;
	}
	GameView view;
	view.duel = duel;
	std::vector<uint32_t> deck_cards[2];
	for (int p = 0; p < 2; p++) {
		deck_cards[p] = decks[p]->main;
		deck_cards[p].insert(deck_cards[p].end(), decks[p]->extra.begin(), decks[p]->extra.end());
		view.deck_cards[p] = &deck_cards[p];
	}
	uint32_t zone[2][16] = {}; // card codes on each player's monster/spell zones, for the attacker lookup
	std::vector<uint32_t> chain_codes;
	uint32_t source = 0;       // card currently dealing damage
	int lp[2] = {8000, 8000};

	auto use = [&](uint8_t player, uint32_t code) {
		if (player > 1 || !code) return;
		SideLog& s = res.side[side_of[player]];
		if (s.used[code]++ == 0) s.first_used[code] = res.turns;
	};
	auto zone_slot = [](const Loc& l) -> int {
		if (l.loc == LOCATION_MZONE && l.seq < 8) return (int)l.seq;
		if (l.loc == LOCATION_SZONE && l.seq < 8) return 8 + (int)l.seq;
		return -1;
	};

	Diag dg[2];                       // by engine player
	bool acted[2] = {false, false};   // summoned/activated/set something this turn
	int hand[2] = {0, 0};
	std::set<uint32_t> extra_codes[2];
	for (int p = 0; p < 2; p++) extra_codes[p] = std::set<uint32_t>(decks[p]->extra.begin(), decks[p]->extra.end());
	FILE* trace = nullptr;
	if (!g_trace_path.empty() && game == g_trace_game) {
		trace = std::fopen(g_trace_path.c_str(), "w");
		if (trace) fprintf(trace, "Game %d: player 0 = %s (%s), player 1 = %s (%s)\n", game, decks[0]->name.c_str(),
			agents[0]->name(), decks[1]->name.c_str(), agents[1]->name());
	}
	// Turn recorder (YGOSIM_LINES): each player's main-phase actions in its own turns, and how the position changed.
	struct TurnRec { int turn = 0; double start = 0; std::vector<uint32_t> hand; std::vector<IdleStep> steps; };
	TurnRec cur_turn[2];
	bool rec_open[2] = {false, false};
	std::vector<std::pair<int, std::string>> turn_lines;  // (engine player, JSON without the result)
	auto close_turn = [&](int p) {
		if (!rec_open[p]) return;
		rec_open[p] = false;
		double end = position_value(duel, (uint8_t)p, lp);
		std::string js = "{\"deck\":" + jstr(decks[p]->name) + ",\"agent\":" + jstr(side_of[p] == 0 ? kindA : kindB) + ",\"first\":" + (p == 0 ? "true" : "false") +
			",\"turn\":" + std::to_string(cur_turn[p].turn) + ",\"gain\":" + std::to_string(end - cur_turn[p].start) + ",\"hand\":[";
		for (size_t i = 0; i < cur_turn[p].hand.size(); i++) js += (i ? "," : "") + std::to_string(cur_turn[p].hand[i]);
		js += "],\"steps\":[";
		for (size_t i = 0; i < cur_turn[p].steps.size(); i++) {
			const IdleStep& st = cur_turn[p].steps[i];
			js += (i ? ",[" : "[") + std::to_string(st.t) + "," + std::to_string(st.code) + "," + std::to_string(st.desc) + "," + std::to_string(st.loc) + "]";
		}
		turn_lines.push_back({p, js + "]"});
	};
	auto end_turn_bookkeeping = [&]() {
		if (res.turns > 0) { dg[view.turn_player].own_turns++; if (!acted[view.turn_player]) dg[view.turn_player].idle_turns++; dg[view.turn_player].hand_end_sum += hand[view.turn_player]; }
		acted[0] = acted[1] = false;
	};

	OCG_StartDuel(duel);
	std::vector<uint8_t> last_req;
	uint8_t last_type = 0;
	int attempts = 0;
	for (long iter = 0; iter < 400000; ++iter) {
		int st = OCG_DuelProcess(duel);
		uint32_t len = 0;
		uint8_t* buf = (uint8_t*)OCG_DuelGetMessage(duel, &len);
		uint32_t pos = 0;
		uint8_t lt = 0;
		const uint8_t* lp_ = nullptr;
		size_t ll = 0;
		bool won = false;
		while (buf && pos + 5 <= len) {
			uint32_t m;
			std::memcpy(&m, buf + pos, 4);
			if (m == 0 || pos + 4 + m > len) break;
			uint8_t t = buf[pos + 4];
			const uint8_t* pl = buf + pos + 5;
			size_t pln = m - 1;
			Rd r(pl, pln);
			switch (t) {
			case MSG_WIN: {
				uint8_t w = r.get<uint8_t>();
				res.reason = r.get<uint8_t>();
				res.winner_side = w > 1 ? -1 : side_of[w];
				won = true;
				break;
			}
			case MSG_NEW_TURN:
				end_turn_bookkeeping();
				if (g_lines) { close_turn(0); close_turn(1); }
				if (trace) fprintf(trace, "\n=== turn %d (LP %d / %d)\n", res.turns + 1, lp[0], lp[1]);
				res.turns++;
				view.turn = res.turns;
				view.turn_player = r.get<uint8_t>() & 1;
				view.attack_declared = false;
				agents[0]->on_new_turn();
				agents[1]->on_new_turn();
				break;
			case MSG_HINT: {
				uint8_t ht = r.get<uint8_t>(), hp = r.get<uint8_t>();
				uint64_t desc = r.get<uint64_t>();
				if (r.ok && ht == HINT_SELECTMSG && hp <= 1) view.hint[hp] = desc;
				break;
			}
			case MSG_NEW_PHASE:
				view.summoned_by = 2;
				view.phase = r.get<uint16_t>();
				if (!(view.phase & (PHASE_BATTLE_STEP | PHASE_DAMAGE | PHASE_DAMAGE_CAL))) view.attack_declared = false;
				break;
			case MSG_DRAW: {
				uint8_t pl0 = r.get<uint8_t>() & 1;
				uint32_t cnt = r.get<uint32_t>();
				hand[pl0] += (int)cnt;
				for (uint32_t i = 0; i < cnt && r.ok; i++) {
					uint32_t code = r.get<uint32_t>();
					r.get<uint32_t>();
					res.side[side_of[pl0]].drawn.insert(code);
				}
				break;
			}
			case MSG_MOVE: {
				uint32_t code = r.get<uint32_t>();
				Loc from = read_loc(r), to = read_loc(r);
				if (!r.ok) break;
				view.on_move(code, from, to);
				int fs = zone_slot(from), ts = zone_slot(to);
				if (from.loc == LOCATION_HAND && from.con <= 1) hand[from.con]--;
				if (to.loc == LOCATION_HAND && to.con <= 1) hand[to.con]++;
				if (trace && (to.loc & (LOCATION_GRAVE | LOCATION_REMOVED)) && (from.loc & (LOCATION_ONFIELD))) fprintf(trace, "   - %s (P%d) leaves the field\n", card_name(code).c_str(), from.con);
				if (fs >= 0 && from.con <= 1) zone[from.con][fs] = 0;
				if (ts >= 0 && to.con <= 1) zone[to.con][ts] = code;
				if (to.loc == LOCATION_HAND && from.loc != LOCATION_HAND && to.con <= 1 &&
				    (from.loc & (LOCATION_DECK | LOCATION_GRAVE | LOCATION_REMOVED)))
					res.side[side_of[to.con]].drawn.insert(code);
				break;
			}
			case MSG_SUMMONING:
			case MSG_SPSUMMONING:
			case MSG_FLIPSUMMONING:
			case MSG_SET: {
				uint32_t code = r.get<uint32_t>();
				Loc l = read_loc(r);
				if (r.ok) {
					use(l.con, code);
					if (t != MSG_SET && l.con <= 1) view.on_summon(l.con, t == MSG_SUMMONING);
					if (l.con <= 1) {
						acted[l.con] = true;
						if (t == MSG_SPSUMMONING && extra_codes[l.con].count(code)) dg[l.con].extra_summons++;
						if (t == MSG_SUMMONING) dg[l.con].normal_summons++;
						if (trace) fprintf(trace, "   + P%d %s %s\n", l.con, t == MSG_SET ? "sets" : t == MSG_SUMMONING ? "summons" : t == MSG_FLIPSUMMONING ? "flip summons" : "special summons", card_name(code).c_str());
					}
					int s = zone_slot(l);
					if (s >= 0 && l.con <= 1) zone[l.con][s] = code;
				}
				break;
			}
			case MSG_CHAINING: {
				uint32_t code = r.get<uint32_t>();
				Loc l = read_loc(r);
				uint8_t tc = r.get<uint8_t>();
				if (r.ok) {
					// Monster effects are counted on summon already; count each activation anyway,
					// since "used" means the card did something.
					use(tc <= 1 ? tc : l.con, code);
					if (tc <= 1) acted[tc] = true;
					if (trace) fprintf(trace, "   * P%d activates %s\n", tc <= 1 ? tc : l.con, card_name(code).c_str());
					view.chain.push_back(tc <= 1 ? tc : l.con);
					r.skip(5); view.on_chaining(code, tc <= 1 ? tc : l.con, r.get<uint64_t>());
					view.summoned_by = 2;
					chain_codes.push_back(code);
				}
				break;
			}
			case MSG_CHAIN_SOLVING: {
				uint8_t c = r.get<uint8_t>();
				if (c >= 1 && c <= chain_codes.size()) source = chain_codes[c - 1];
				view.on_chain_solving(c);
				break;
			}
			case MSG_CHAIN_SOLVED:
				view.on_chain_solved();
				break;
			case MSG_CHAIN_END:
				view.chain.clear();
				view.on_chain_end();
				chain_codes.clear();
				break;
			case MSG_BECOME_TARGET: {
				// Misplay counter: a card whose text says "hit the opponent" targeting its own controller's card.
				uint32_t cnt = r.get<uint32_t>();
				auto it = g_targets.find(view.acting_code);
				bool harmful = view.acting_code && view.acting_player <= 1 && it != g_targets.end() && it->second.aim > 0;
				for (uint32_t i = 0; i < cnt && r.ok; i++) {
					Loc l = read_loc(r);
					if (r.ok && harmful && l.con == view.acting_player && (l.loc & LOCATION_ONFIELD)) {
						res.side[side_of[view.acting_player]].self_targets++;
						if (trace) fprintf(trace, "   ! P%d %s targets its own card\n", view.acting_player, card_name(view.acting_code).c_str());
					}
				}
				break;
			}
			case MSG_BATTLE: {
				Loc a = read_loc(r); r.skip(8); uint8_t ad = r.get<uint8_t>();
				Loc d = read_loc(r); r.skip(8); uint8_t dd = r.get<uint8_t>();
				if (r.ok && a.con <= 1) {
					Diag& x = dg[a.con];
					x.attacks++;
					if (d.loc == 0) x.direct++;
					else if (dd && !ad) x.att_win++;
					else if (dd && ad) x.att_trade++;
					else if (ad) x.att_lose++;
					else x.att_bounce++;
				}
				break;
			}
			case MSG_ATTACK: {
				Loc a = read_loc(r);
				int s = zone_slot(a);
				if (r.ok && s >= 0 && a.con <= 1) source = zone[a.con][s];
				view.attack_declared = true;
				break;
			}
			case MSG_DAMAGE:
			case MSG_PAY_LPCOST: {
				uint8_t p = r.get<uint8_t>() & 1;
				uint32_t v = r.get<uint32_t>();
				lp[p] -= (int)v;
				if (trace) fprintf(trace, "   ! P%d %s %u (LP %d)\n", p, t == MSG_DAMAGE ? "takes" : "pays", v, lp[p]);
				if (t == MSG_DAMAGE && lp[p] <= 0) res.final_blow = source;
				break;
			}
			case MSG_RECOVER: {
				uint8_t p = r.get<uint8_t>() & 1;
				lp[p] += (int)r.get<uint32_t>();
				break;
			}
			case MSG_LPUPDATE: {
				uint8_t p = r.get<uint8_t>() & 1;
				lp[p] = (int)r.get<uint32_t>();
				break;
			}
			default:
				break;
			}
			lt = t;
			lp_ = pl;
			ll = pln;
			pos += 4 + m;
			if (won) break;
		}
		if (won || st == OCG_DUEL_STATUS_END) break;
		if (res.turns > g_turn_limit) { res.winner_side = -3; break; }
		if (g_game_seconds > 0 && std::chrono::duration<double>(std::chrono::steady_clock::now() - game_t0).count() > g_game_seconds) { res.winner_side = -3; break; }
		if (st == OCG_DUEL_STATUS_AWAITING) {
			if (lt == MSG_RETRY) {
				attempts++;
			} else {
				attempts = 0;
				last_type = lt;
				last_req.assign(lp_, lp_ + ll);
			}
			if (attempts > 60) {
				res.error = true;
				res.err = "too many invalid responses to message type " + std::to_string(last_type);
				break;
			}
			uint8_t who = last_req.empty() ? 0 : (last_req[0] & 1);
			if (last_type == MSG_SELECT_IDLECMD || last_type == MSG_SELECT_BATTLECMD) view.summoned_by = 2;
			if (last_type == MSG_SELECT_PLACE || last_type == MSG_SELECT_DISFIELD) who = last_req[0] & 1;
			view.lp[0] = lp[0]; view.lp[1] = lp[1];
			if (searchers[who]) { searchers[who]->lp[0] = lp[0]; searchers[who]->lp[1] = lp[1]; }
			std::vector<uint8_t> resp = agents[who]->respond(last_type, last_req.data(), last_req.size(), attempts, view);
			if (g_lines && last_type == MSG_SELECT_IDLECMD && attempts == 0 && who == view.turn_player && resp.size() >= 4) {
				if (!rec_open[who]) {
					rec_open[who] = true;
					cur_turn[who] = TurnRec();
					cur_turn[who].turn = view.turn;
					cur_turn[who].start = position_value(duel, who, lp);
					cur_turn[who].hand = query_codes(duel, who, LOCATION_HAND);
				}
				int32_t val; std::memcpy(&val, resp.data(), 4);
				IdleStep st = idle_step(last_req.data(), last_req.size(), val);
				if (st.t >= 0 && st.t <= 5) cur_turn[who].steps.push_back(st);
			}
			if (g_diag) {
				Diag& x = dg[who];
				x.decisions++;
				if (attempts) { x.retries++; x.retries_by_type[last_type]++; }
				if (last_type == MSG_SELECT_CHAIN && last_req.size() > 2 && !last_req[2]) {
					uint32_t cnt = 0;
					if (last_req.size() >= 15) std::memcpy(&cnt, last_req.data() + 11, 4);
					if (cnt) { x.chain_offers++; int32_t v; std::memcpy(&v, resp.data(), 4); if (v >= 0) x.chain_used++; }
				}
			}
			if (trace) fprintf(trace, "%s P%d: %s\n", attempts ? "   (retry)" : "", who, decision_text(last_type, last_req, resp).c_str());
			if (resp.empty() && last_type != MSG_SELECT_PLACE && last_type != MSG_SELECT_DISFIELD &&
			    last_type != MSG_SELECT_COUNTER) {
				res.error = true;
				res.err = "unsupported message type " + std::to_string(last_type);
				break;
			}
			OCG_DuelSetResponse(duel, resp.data(), (uint32_t)resp.size());
		}
	}
	if (res.winner_side == -2 && !res.error) res.winner_side = -3;
	end_turn_bookkeeping();
	if (trace) { fprintf(trace, "\nResult: %s\n", res.winner_side == 0 ? "deck A wins" : res.winner_side == 1 ? "deck B wins" : "draw"); std::fclose(trace); }
	if (g_diag) {
		std::lock_guard<std::mutex> lock(g_diag_mutex);
		for (int p = 0; p < 2; p++) {
			Diag& t = g_diag_by_agent[agents[p]->name()];
			const Diag& x = dg[p];
			t.attacks += x.attacks; t.direct += x.direct; t.att_win += x.att_win; t.att_trade += x.att_trade; t.att_lose += x.att_lose; t.att_bounce += x.att_bounce;
			t.chain_offers += x.chain_offers; t.chain_used += x.chain_used; t.own_turns += x.own_turns; t.idle_turns += x.idle_turns;
			t.extra_summons += x.extra_summons; t.decisions += x.decisions; t.retries += x.retries; t.normal_summons += x.normal_summons; t.hand_end_sum += x.hand_end_sum;
			for (auto& [k, v] : x.retries_by_type) t.retries_by_type[k] += v;
		}
	}
	res.side[side_of[0]].lp = lp[0];
	res.side[side_of[1]].lp = lp[1];
	if (g_lines && !res.error) {
		close_turn(0); close_turn(1);
		std::lock_guard<std::mutex> lock(g_lines_mutex);
		for (auto& [p, js] : turn_lines) {
			double won = res.winner_side == side_of[p] ? 1.0 : res.winner_side == 1 - side_of[p] ? 0.0 : 0.5;
			fprintf(g_lines, "%s,\"won\":%.1f}\n", js.c_str(), won);
		}
		fflush(g_lines);
	}
	OCG_DestroyDuel(duel);
	return res;
}

// ---------------------------------------------------------------- statistics
struct Interval { double rate, lo, hi; };
// Wilson score interval, 95%.
static Interval wilson(int k, int n) {
	if (n == 0) return {0, 0, 0};
	double z = 1.96, p = (double)k / n;
	double d = 1 + z * z / n;
	double c = (p + z * z / (2 * n)) / d;
	double h = z * std::sqrt(p * (1 - p) / n + z * z / (4.0 * n * n)) / d;
	return {p, std::max(0.0, c - h), std::min(1.0, c + h)};
}

static std::string jstr(const std::string& s) {
	std::string o = "\"";
	for (char c : s) {
		if (c == '"' || c == '\\') { o += '\\'; o += c; }
		else if ((unsigned char)c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o += b; }
		else o += c;
	}
	return o + "\"";
}

static std::string reason_name(int r) {
	switch (r) {
	case 0: return "surrender";
	case 1: return "life_points";
	case 2: return "deck_out";
	case -1: return "none";
	default: { char b[32]; snprintf(b, sizeof b, "card_effect_0x%x", r); return b; }
	}
}

static double percentile(std::vector<int> v, double q) {
	if (v.empty()) return 0;
	std::sort(v.begin(), v.end());
	double idx = q * (v.size() - 1);
	size_t lo = (size_t)idx;
	size_t hi = std::min(lo + 1, v.size() - 1);
	return v[lo] + (v[hi] - v[lo]) * (idx - lo);
}

static void write_card_stats(FILE* f, const Deck& d, int side, const std::vector<GameResult>& games) {
	std::map<uint32_t, int> copies;
	for (uint32_t c : d.main) copies[c]++;
	for (uint32_t c : d.extra) copies[c]++;
	std::set<uint32_t> extra(d.extra.begin(), d.extra.end());

	int n = 0, wins = 0;
	for (auto& g : games) if (!g.error) { n++; wins += g.winner_side == side; }
	double base = n ? (double)wins / n : 0;

	fprintf(f, "[\n");
	bool firstc = true;
	for (auto& [code, cp] : copies) {
		int drawn = 0, drawn_w = 0, nd = 0, nd_w = 0, used = 0, used_w = 0, nu = 0, nu_w = 0, uses = 0, blows = 0;
		long first_turn_sum = 0;
		for (auto& g : games) {
			if (g.error) continue;
			bool w = g.winner_side == side;
			const SideLog& s = g.side[side];
			bool dr = s.drawn.count(code) > 0;
			auto it = s.used.find(code);
			bool us = it != s.used.end();
			if (dr) { drawn++; drawn_w += w; } else { nd++; nd_w += w; }
			if (us) { used++; used_w += w; uses += it->second; first_turn_sum += s.first_used.at(code); }
			else { nu++; nu_w += w; }
			if (w && g.final_blow == code) blows++;
		}
		auto rate = [](int k, int m) { return m ? (double)k / m : -1.0; };
		double wr_drawn = rate(drawn_w, drawn), wr_nd = rate(nd_w, nd);
		double wr_used = rate(used_w, used), wr_nu = rate(nu_w, nu);
		// Impact: how much more often the deck wins when the card was used than when it wasn't.
		double impact = (used && nu) ? wr_used - wr_nu : 0;
		fprintf(f,
			"%s    {\"code\": %u, \"name\": %s, \"zone\": \"%s\", \"copies\": %d,\n"
			"     \"games_drawn\": %d, \"win_rate_drawn\": %.4f, \"win_rate_not_drawn\": %.4f,\n"
			"     \"games_used\": %d, \"times_used\": %d, \"avg_first_use_turn\": %.1f,\n"
			"     \"win_rate_used\": %.4f, \"win_rate_not_used\": %.4f, \"impact\": %.4f,\n"
			"     \"final_blows\": %d}",
			firstc ? "" : ",\n", code, jstr(card_name(code)).c_str(), extra.count(code) ? "extra" : "main", cp,
			drawn, wr_drawn, wr_nd, used, uses, used ? (double)first_turn_sum / used : 0.0,
			wr_used, wr_nu, impact, blows);
		firstc = false;
	}
	(void)base;
	fprintf(f, "\n  ]");
}

static void write_outputs(const std::string& dir, const Deck& A, const Deck& B, const std::string& kindA,
                          const std::string& kindB, uint64_t seed, double secs, const std::vector<GameResult>& games) {
	fs::create_directories(dir);
	int played = 0, wa = 0, wb = 0, draws = 0, limit = 0, errors = 0;
	int af = 0, afw = 0, as = 0, asw = 0;
	std::vector<int> turns, turns_a, turns_b;
	std::map<std::string, int> reasons;
	std::map<int, int> hist;
	for (auto& g : games) {
		if (g.error) { errors++; continue; }
		played++;
		turns.push_back(g.turns);
		hist[std::min(g.turns, 999)]++;
		(g.a_first ? af : as)++;
		if (g.winner_side == 0) { wa++; (g.a_first ? afw : asw)++; turns_a.push_back(g.turns); }
		else if (g.winner_side == 1) { wb++; turns_b.push_back(g.turns); }
		else { draws++; if (g.winner_side == -3) limit++; }
		reasons[g.winner_side == -3 ? "turn_limit" : reason_name(g.reason)]++;
	}
	auto avg = [](const std::vector<int>& v) { double s = 0; for (int x : v) s += x; return v.empty() ? 0.0 : s / v.size(); };
	Interval ia = wilson(wa, played), ib = wilson(wb, played);
	Interval iaf = wilson(afw, af), ias = wilson(asw, as);

	FILE* f = std::fopen((dir + "/summary.json").c_str(), "w");
	if (!f) { fprintf(stderr, "cannot write %s/summary.json\n", dir.c_str()); return; }
	fprintf(f, "{\n");
	fprintf(f, "  \"deck_a\": %s,\n  \"deck_b\": %s,\n", jstr(A.name).c_str(), jstr(B.name).c_str());
	fprintf(f, "  \"agent_a\": %s,\n  \"agent_b\": %s,\n", jstr(kindA).c_str(), jstr(kindB).c_str());
	fprintf(f, "  \"brain_a\": %s,\n  \"brain_b\": %s,\n", g_brain[0] ? "true" : "false", g_brain[1] ? "true" : "false");
	fprintf(f, "  \"rules\": %s,\n  \"engine_api\": \"11.0\",\n  \"seed\": %llu,\n  \"turn_limit\": %d,\n",
		jstr(g_rules_name).c_str(), (unsigned long long)seed, g_turn_limit);
	fprintf(f, "  \"games_requested\": %zu,\n  \"games_played\": %d,\n  \"errors\": %d,\n", games.size(), played, errors);
	fprintf(f, "  \"wins_a\": %d,\n  \"wins_b\": %d,\n  \"draws\": %d,\n  \"turn_limit_draws\": %d,\n", wa, wb, draws, limit);
	fprintf(f, "  \"win_rate_a\": {\"rate\": %.4f, \"ci95\": [%.4f, %.4f]},\n", ia.rate, ia.lo, ia.hi);
	fprintf(f, "  \"win_rate_b\": {\"rate\": %.4f, \"ci95\": [%.4f, %.4f]},\n", ib.rate, ib.lo, ib.hi);
	fprintf(f, "  \"a_going_first\": {\"games\": %d, \"wins\": %d, \"rate\": %.4f, \"ci95\": [%.4f, %.4f]},\n", af, afw, iaf.rate, iaf.lo, iaf.hi);
	fprintf(f, "  \"a_going_second\": {\"games\": %d, \"wins\": %d, \"rate\": %.4f, \"ci95\": [%.4f, %.4f]},\n", as, asw, ias.rate, ias.lo, ias.hi);
	fprintf(f, "  \"turns\": {\"mean\": %.2f, \"median\": %.1f, \"p10\": %.1f, \"p90\": %.1f, \"min\": %d, \"max\": %d,\n",
		avg(turns), percentile(turns, 0.5), percentile(turns, 0.1), percentile(turns, 0.9),
		turns.empty() ? 0 : *std::min_element(turns.begin(), turns.end()),
		turns.empty() ? 0 : *std::max_element(turns.begin(), turns.end()));
	fprintf(f, "            \"mean_when_a_wins\": %.2f, \"mean_when_b_wins\": %.2f,\n", avg(turns_a), avg(turns_b));
	fprintf(f, "            \"histogram\": {");
	bool first = true;
	for (auto& [t, c] : hist) { fprintf(f, "%s\"%d\": %d", first ? "" : ", ", t, c); first = false; }
	fprintf(f, "}},\n  \"win_reasons\": {");
	first = true;
	for (auto& [r, c] : reasons) { fprintf(f, "%s%s: %d", first ? "" : ", ", jstr(r).c_str(), c); first = false; }
	long sta = 0, stb = 0;
	for (auto& g : games) if (!g.error) { sta += g.side[0].self_targets; stb += g.side[1].self_targets; }
	fprintf(f, "},\n  \"misplays\": {\"self_targets_a\": %ld, \"self_targets_b\": %ld},\n  \"cards_a\": ", sta, stb);
	write_card_stats(f, A, 0, games);
	fprintf(f, ",\n  \"cards_b\": ");
	write_card_stats(f, B, 1, games);
	fprintf(f, ",\n  \"seconds\": %.1f\n}\n", secs);
	std::fclose(f);

	FILE* c = std::fopen((dir + "/games.csv").c_str(), "w");
	FILE* j = std::fopen((dir + "/games.jsonl").c_str(), "w");
	if (c) fprintf(c, "game,first,winner,reason,turns,lp_a,lp_b,final_blow,cards_used_a,cards_used_b,error\n");
	for (auto& g : games) {
		const char* win = g.error ? "error" : g.winner_side == 0 ? "A" : g.winner_side == 1 ? "B" : "draw";
		std::string reason = g.error ? "" : g.winner_side == -3 ? "turn_limit" : reason_name(g.reason);
		if (c) {
			std::string blow = g.final_blow ? card_name(g.final_blow) : "";
			std::replace(blow.begin(), blow.end(), ',', ' ');
			std::string err = g.err;
			std::replace(err.begin(), err.end(), ',', ' ');
			fprintf(c, "%d,%s,%s,%s,%d,%d,%d,%s,%zu,%zu,%s\n", g.game, g.a_first ? "A" : "B", win, reason.c_str(),
				g.turns, g.side[0].lp, g.side[1].lp, blow.c_str(), g.side[0].used.size(), g.side[1].used.size(), err.c_str());
		}
		if (j) {
			fprintf(j, "{\"game\": %d, \"first\": \"%s\", \"winner\": \"%s\", \"reason\": \"%s\", \"turns\": %d, "
				"\"final_blow\": %u", g.game, g.a_first ? "A" : "B", win, reason.c_str(), g.turns, g.final_blow);
			for (int s = 0; s < 2; s++) {
				const SideLog& sl = g.side[s];
				fprintf(j, ", \"%s\": {\"lp\": %d, \"drawn\": [", s == 0 ? "A" : "B", sl.lp);
				bool fz = true;
				for (uint32_t code : sl.drawn) { fprintf(j, "%s%u", fz ? "" : ", ", code); fz = false; }
				fprintf(j, "], \"used\": {");
				fz = true;
				for (auto& [code, k] : sl.used) { fprintf(j, "%s\"%u\": %d", fz ? "" : ", ", code, k); fz = false; }
				fprintf(j, "}}");
			}
			if (g.error) fprintf(j, ", \"error\": %s", jstr(g.err).c_str());
			fprintf(j, "}\n");
		}
	}
	if (c) std::fclose(c);
	if (j) std::fclose(j);
}

// ---------------------------------------------------------------- main
int main(int argc, char** argv) {
	std::map<std::string, std::string> a = {
		{"--games", "100"}, {"--seed", "1"}, {"--agent-a", "heuristic"}, {"--agent-b", "heuristic"},
		{"--threads", std::to_string(std::max(1u, std::thread::hardware_concurrency()))},
		{"--turn-limit", "100"}, {"--out", "results"}, {"--rules", "mr3"},
	};
	for (int i = 1; i + 1 < argc; i += 2) a[argv[i]] = argv[i + 1];
	for (const char* req : {"--cdb", "--scripts", "--deck-a", "--deck-b"}) {
		if (!a.count(req)) {
			fprintf(stderr, "usage: run --cdb DIR --scripts DIR --deck-a A.ydk --deck-b B.ydk [--games N] [--seed S]\n"
			                "           [--agent-a random|heuristic] [--agent-b random|heuristic] [--threads T]\n"
			                "           [--turn-limit N] [--rules mr2|mr3|mr4|mr5] [--brain-a FILE] [--brain-b FILE] [--out DIR]\n");
			return 2;
		}
	}
	bool any_search = false;
	for (const char* k : {"--agent-a", "--agent-b"}) {
		if (a[k] == "search" || a[k] == "audit") { any_search = true; continue; }
		if (a[k] == "net" && a.count("--net")) continue;
		if (!make_agent(a[k], 0)) { fprintf(stderr, "unknown agent '%s' (use random, heuristic, heuristic-v1, search or audit)\n", a[k].c_str()); return 2; }
	}
	if (a.count("--search-rollouts")) g_search.rollouts = std::max(1, std::atoi(a["--search-rollouts"].c_str()));
	if (a.count("--search-horizon")) g_search.horizon = std::max(1, std::atoi(a["--search-horizon"].c_str()));
	if (a.count("--search-bonus")) g_search.bonus = std::atof(a["--search-bonus"].c_str());
	if (a.count("--search-minprob")) g_search.min_prob = std::atof(a["--search-minprob"].c_str());
	if (a.count("--search-options")) g_search.max_options = std::max(2, std::atoi(a["--search-options"].c_str()));
	if (a.count("--search-chains")) g_search.chains = a["--search-chains"] != "0";
	if (a.count("--search-fair")) g_search.fair = a["--search-fair"] != "0";
	if (const char* sl = std::getenv("YGOSIM_SEARCH_LOG")) g_search_log = std::fopen(sl, "a");
	if (const char* al = std::getenv("YGOSIM_AUDIT")) g_audit_log = std::fopen(al, "a");
	if (const char* ll = std::getenv("YGOSIM_LINES")) g_lines = std::fopen(ll, "a");
	g_search.procs = a.count("--search-procs") ? std::max(1, std::atoi(a["--search-procs"].c_str())) : (int)std::max(1u, std::thread::hardware_concurrency());
	if (any_search) a["--threads"] = "1"; // copying the game with fork() needs a single-threaded program
	load_cards(a["--cdb"] + "/cards.cdb");
	index_scripts(a["--scripts"]);
	if (a.count("--net")) {
		if (!g_net.load_file(a["--net"])) { fprintf(stderr, "cannot read network %s\n", a["--net"].c_str()); return 2; }
		g_net_ready = true;
		if (!a.count("--search-net") || a["--search-net"] != "0") g_search.net = &g_net;
	}
	Deck A = read_ydk(a["--deck-a"]), B = read_ydk(a["--deck-b"]);
	if (g_net_ready) for (const Deck* d : {&A, &B}) { g_net.add_cards(d->main); g_net.add_cards(d->extra); }  // cards newer than the network
	int games = std::atoi(a["--games"].c_str());
	uint64_t seed = std::strtoull(a["--seed"].c_str(), nullptr, 10);
	int threads = std::max(1, std::atoi(a["--threads"].c_str()));
	g_turn_limit = std::atoi(a["--turn-limit"].c_str());
	if (a.count("--game-minutes")) g_game_seconds = 60 * std::atof(a["--game-minutes"].c_str());
	if (a.count("--max-minutes")) g_max_seconds = 60 * std::atof(a["--max-minutes"].c_str());
	g_diag = std::getenv("YGOSIM_DIAG") != nullptr;
	if (const char* tp = std::getenv("YGOSIM_TRACE")) { g_trace_path = tp; g_diag = true; }
	if (const char* tg = std::getenv("YGOSIM_TRACE_GAME")) g_trace_game = std::atoi(tg);
	const std::map<std::string, uint64_t> rules = {
		{"mr2", DUEL_MODE_MR2}, {"mr3", DUEL_MODE_MR3}, {"mr4", DUEL_MODE_MR4}, {"mr5", DUEL_MODE_MR5},
		{"mr3-draw", DUEL_MODE_MR3 | DUEL_1ST_TURN_DRAW}, {"mr5-draw", DUEL_MODE_MR5 | DUEL_1ST_TURN_DRAW}};
	g_rules_name = a["--rules"];
	if (!rules.count(g_rules_name)) { fprintf(stderr, "unknown rules '%s' (mr2, mr3, mr4, mr5, mr3-draw, mr5-draw)\n", g_rules_name.c_str()); return 2; }
	g_rules = rules.at(g_rules_name);
	Brain brains[2];
	for (int sd = 0; sd < 2; sd++) {
		std::string k = sd == 0 ? "--brain-a" : "--brain-b";
		if (a.count(k) && !a[k].empty()) { brains[sd] = Brain::load(a[k]); g_brain[sd] = &brains[sd]; }
	}
	Book books[2];
	for (int sd = 0; sd < 2; sd++) {
		std::string k = sd == 0 ? "--book-a" : "--book-b";
		if (a.count(k) && !a[k].empty()) { books[sd] = Book::load(a[k]); g_book[sd] = &books[sd]; }
	}
	printf("cards: %zu, scripts: %zu, games: %d, threads: %d, %s (%s) vs %s (%s)\n", g_cards.size(),
		g_script_paths.size(), games, threads, A.name.c_str(), a["--agent-a"].c_str(), B.name.c_str(), a["--agent-b"].c_str());
	fflush(stdout);

	std::vector<GameResult> results(games);
	std::atomic<int> next{0}, done{0};
	auto t0 = std::chrono::steady_clock::now();
	auto worker = [&]() {
		for (;;) {
			if (g_max_seconds > 0 && std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count() > g_max_seconds) break;
			int g = next++;
			if (g >= games) break;
			results[g] = play_game(A, B, a["--agent-a"], a["--agent-b"], g, seed * 1000003ULL + (uint64_t)g);
			int d = ++done;
			if (d % 50 == 0) { printf("... %d games played\n", d); fflush(stdout); }
		}
	};
	std::vector<std::thread> pool;
	for (int t = 0; t < threads; t++) pool.emplace_back(worker);
	for (auto& t : pool) t.join();
	if (next < games) { printf("time budget reached: %d of %d games played\n", (int)next, games); results.resize((size_t)std::max(0, (int)next)); games = (int)results.size(); }
	double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();

	int shown = 0, wa = 0, wb = 0, dr = 0, er = 0;
	for (auto& r : results) {
		if (r.error) { er++; if (shown++ < 5) printf("game %d error: %s\n", r.game, r.err.c_str()); }
		else if (r.winner_side == 0) wa++;
		else if (r.winner_side == 1) wb++;
		else dr++;
	}
	write_outputs(a["--out"], A, B, a["--agent-a"], a["--agent-b"], seed, secs, results);
	if (g_diag) {
		for (auto& [name, d] : g_diag_by_agent) {
			auto pc = [](long k, long n) { return n ? 100.0 * k / n : 0.0; };
			fprintf(stderr, "DIAG %s: own turns %ld, idle turns %.1f%%, normal summons/turn %.2f, extra deck summons/turn %.2f, hand at end of turn %.1f\n",
				name.c_str(), d.own_turns, pc(d.idle_turns, d.own_turns), d.own_turns ? (double)d.normal_summons / d.own_turns : 0, d.own_turns ? (double)d.extra_summons / d.own_turns : 0, d.own_turns ? (double)d.hand_end_sum / d.own_turns : 0);
			fprintf(stderr, "DIAG %s: attacks %ld: direct %.1f%%, win %.1f%%, trade %.1f%%, LOSE %.1f%%, bounce %.1f%% | chain offers %ld used %.1f%% | decisions %ld, rejected %.2f%%",
				name.c_str(), d.attacks, pc(d.direct, d.attacks), pc(d.att_win, d.attacks), pc(d.att_trade, d.attacks), pc(d.att_lose, d.attacks), pc(d.att_bounce, d.attacks), d.chain_offers, pc(d.chain_used, d.chain_offers), d.decisions, pc(d.retries, d.decisions));
			for (auto& [k, v] : d.retries_by_type) fprintf(stderr, " [type %d: %ld]", k, v);
			fprintf(stderr, "\n");
		}
	}
	Interval ia = wilson(wa, games - er);
	printf("done: %s %d, %s %d, draws %d, errors %d | %s win rate %.1f%% (95%%: %.1f-%.1f%%) | %.1f s (%.2f games/s)\n",
		A.name.c_str(), wa, B.name.c_str(), wb, dr, er, A.name.c_str(), 100 * ia.rate, 100 * ia.lo, 100 * ia.hi,
		secs, secs > 0 ? games / secs : 0.0);
	return 0;
}
