// Players that answer the engine's questions.
//   random    - picks any legal option (the original random-v0 player)
//   heuristic - simple rules: summon and use effects first, attack only when it pays,
//               remove the opponent's strongest monster, keep traps for the opponent's moves
#pragma once
#include <memory>
#include <numeric>
#ifndef YGOSIM_WEB
#include <nlohmann/json.hpp>
#endif
#include "common.h"
#include "book.h"

namespace ygosim {

// What the runner knows about the game state, updated from the message stream.
struct GameView {
	OCG_Duel duel = nullptr;
	int turn = 0;
	uint8_t turn_player = 0;
	uint16_t phase = 0;
	std::vector<uint8_t> chain; // controller of each open chain link
	bool attack_declared = false;
	uint64_t hint[2] = {0, 0};  // purpose of the next card selection, per player (HINTMSG_*)
	uint8_t summoned_by = 2;    // player who just summoned (2 = nobody): a window to answer the summon
	const std::vector<uint32_t>* deck_cards[2] = {nullptr, nullptr}; // each player's decklist (main + extra)
	uint32_t acting_code = 0;   // card whose effect is being activated or resolved (0 = none)
	uint8_t acting_player = 2;
	int lp[2] = {8000, 8000};   // life points, by engine player
	std::vector<uint32_t> chain_codes; // card of each open chain link
	// Keep acting_code up to date from the engine messages (shared by the native runner, search and the browser build).
	// How often each player activated a card this turn: an effect that can be used again and again without doing anything
	// (T.G. Wonder Magician when its Synchro Summon isn't possible) would otherwise never let the duel go on.
	std::map<uint32_t, int> uses_this_turn[2]; int uses_turn = -1;
	uint64_t acting_desc = 0; std::vector<uint64_t> chain_descs;   // which effect of the card (the engine's description)
	void on_chaining(uint32_t code, uint8_t player, uint64_t desc = 0) { chain_descs.resize(chain_codes.size()); chain_descs.push_back(desc); acting_desc = desc; if (uses_turn != (int)turn) { uses_this_turn[0].clear(); uses_this_turn[1].clear(); uses_turn = (int)turn; } if (player <= 1) uses_this_turn[player][code]++; chain_codes.push_back(code); acting_code = code; acting_player = player; }
	// Summons this turn, per player (the network sees them; valid while summons_turn is the current turn)
	int summons[2] = {0, 0}, normal_summons[2] = {0, 0}, summons_turn = -1;
	void on_summon(uint8_t player, bool normal) {
		summoned_by = player;
		if (summons_turn != turn) { summons_turn = turn; summons[0] = summons[1] = normal_summons[0] = normal_summons[1] = 0; }
		if (player <= 1) { summons[player]++; if (normal) normal_summons[player]++; }
	}
	void on_chain_solving(uint8_t link) {
		if (link >= 1 && link <= chain_codes.size()) { acting_code = chain_codes[link - 1]; acting_desc = link <= chain_descs.size() ? chain_descs[link - 1] : 0; acting_player = link <= chain.size() ? chain[link - 1] : 2; }
	}
	void on_chain_solved() { acting_code = 0; acting_player = 2; }
	// Cards everybody has seen going to a player's hand (searched, or returned from field, GY or banished) and that are still there.
	std::vector<uint32_t> known_hand[2];
	void on_move(uint32_t code, const Loc& from, const Loc& to) {
		if (!code) return;
		if (from.loc == LOCATION_HAND && from.con <= 1) { auto& k = known_hand[from.con]; auto it = std::find(k.begin(), k.end(), code); if (it != k.end()) k.erase(it); }
		bool seen = (from.loc & (LOCATION_DECK | LOCATION_GRAVE)) || ((from.loc & (LOCATION_ONFIELD | LOCATION_REMOVED)) && !(from.pos & POS_FACEDOWN));
		if (to.loc == LOCATION_HAND && to.con <= 1 && from.loc != LOCATION_HAND && seen) known_hand[to.con].push_back(code);
	}
	void on_chain_end() { chain_codes.clear(); chain_descs.clear(); acting_desc = 0; acting_code = 0; acting_player = 2; }
};

// Selection purposes (HINTMSG_* in the card scripts)
enum : uint64_t {
	H_RELEASE = 500, H_DISCARD = 501, H_DESTROY = 502, H_REMOVE = 503, H_TOGRAVE = 504, H_RTOHAND = 505, H_ATOHAND = 506,
	H_TODECK = 507, H_SUMMON = 508, H_SPSUMMON = 509, H_SET = 510, H_FMATERIAL = 511, H_SMATERIAL = 512,
	H_XMATERIAL = 513, H_FACEUP = 514, H_FACEDOWN = 515, H_EQUIP = 518, H_REMOVEXYZ = 519, H_CONTROL = 520,
	H_DESREPLACE = 521, H_TOFIELD = 527, H_POSCHANGE = 528, H_TRIBUTE = 531, H_DEATTACHFROM = 532,
	H_LMATERIAL = 533, H_ATTACKTARGET = 549,
};
// Selections that hurt the owner of the chosen cards (aim them at the opponent)
inline bool hint_harmful(uint64_t h) {
	return h == H_DESTROY || h == H_REMOVE || h == H_RTOHAND || h == H_TODECK || h == H_CONTROL ||
	       h == H_POSCHANGE || h == H_FACEDOWN || h == H_DEATTACHFROM || h == H_REMOVEXYZ;
}
// Selections that spend our own cards (pick the least valuable)
inline bool hint_cost(uint64_t h) {
	return h == H_DISCARD || h == H_TRIBUTE || h == H_FMATERIAL || h == H_SMATERIAL || h == H_XMATERIAL ||
	       h == H_LMATERIAL || h == H_DESREPLACE;
}
// Selections that gain something (pick the most valuable)
inline bool hint_gain(uint64_t h) {
	return h == H_ATOHAND || h == H_SPSUMMON || h == H_SUMMON || h == H_SET || h == H_TOFIELD;
}

inline std::vector<uint8_t> i32(int32_t v) {
	std::vector<uint8_t> b(4);
	std::memcpy(b.data(), &v, 4);
	return b;
}

// response format for card selections: [int32 type=1][uint32 count][uint16 index...]
inline std::vector<uint8_t> cards_resp(const std::vector<uint32_t>& idx) {
	std::vector<uint8_t> b(8 + 2 * idx.size());
	int32_t t = 1;
	uint32_t c = (uint32_t)idx.size();
	std::memcpy(&b[0], &t, 4);
	std::memcpy(&b[4], &c, 4);
	for (size_t k = 0; k < idx.size(); k++) {
		uint16_t v = (uint16_t)idx[k];
		std::memcpy(&b[8 + 2 * k], &v, 2);
	}
	return b;
}

// same level-sum check the engine uses for SELECT_SUM
inline bool sum_check1(const std::vector<int32_t>& o, int size, int index, int32_t acc) {
	if (acc == 0 || index == size) return false;
	int32_t o1 = o[index] & 0xffff;
	int32_t o2 = o[index] >> 16;
	if (index == size - 1) return acc == o1 || acc == o2;
	return (acc > o1 && sum_check1(o, size, index + 1, acc - o1)) ||
	       (o2 > 0 && acc > o2 && sum_check1(o, size, index + 1, acc - o2));
}

inline bool sum_valid(uint8_t mode, int32_t acc, uint32_t mn, uint32_t mx,
                      const std::vector<int32_t>& must, const std::vector<int32_t>& chosen) {
	std::vector<int32_t> o(must);
	o.insert(o.end(), chosen.begin(), chosen.end());
	if (mode == 0) {
		if (chosen.size() < mn || chosen.size() > mx) return false;
		return sum_check1(o, (int)o.size(), 0, acc);
	}
	int32_t sum = 0, mxs = 0, mns = 0x7fffffff;
	for (int32_t op : o) {
		int32_t o1 = op & 0xffff, o2 = op >> 16;
		int32_t ms = (o2 && o2 < o1) ? o2 : o1;
		sum += ms;
		mxs += (o2 > o1) ? o2 : o1;
		if (ms < mns) mns = ms;
	}
	if (o.empty() || mxs < acc || sum - mns >= acc) return false;
	return true;
}

// ---------------------------------------------------------------- brain: what a deck has learned
// A brain is a JSON file (decks/<deck>.brain.json) with per-card values and a few global settings.
// Missing values keep the default heuristic behaviour, so an empty brain = plain heuristic player.
struct CardBrain {
	double play = 1.0;   // eagerness to summon/set/activate this card (multiplier)
	double chain = 1.0;  // eagerness to chain/respond with this card (multiplier)
	double pick = 0;     // bonus when choosing it from deck/hand/graveyard (searches, revives)
	double keep = 0;     // bonus to protect it from being used as cost or tribute
	int aim = 9;         // targeting effects: +1 aim at the opponent's cards, -1 at our own, 0 no rule, 9 = read from card text
};

struct Brain {
	std::map<uint32_t, CardBrain> cards;
	double attack_margin = 0;   // attack only if our ATK beats theirs by more than this
	double battle_eagerness = 1;// multiplier on going to battle phase
	double chain_vs_opponent = 0.65, chain_on_own = 0.15, chain_vs_attack = 0.6;
	double chain_opp_turn = 0.15, chain_own_turn = 0.25, chain_vs_summon = 0.75;
	double set_below_atk = 1500;// set monsters weaker than this

	const CardBrain& card(uint32_t code) const {
		static const CardBrain def;
		auto it = cards.find(code);
		return it == cards.end() ? def : it->second;
	}
	// Which side a card's targeting effect should hit: learned value if any, else the card text.
	int aim(uint32_t code) const {
		static const bool off = std::getenv("YGOSIM_NO_AIM") != nullptr; // for measuring: the old behaviour
		if (off) return 0;
		static const char* mode = std::getenv("YGOSIM_AIM_MODE"); // experiments: "harm" = only aim at the opponent
		int a = card(code).aim;
		if (a != 9) return a;
		auto it = g_targets.find(code);
		int t = it == g_targets.end() ? 0 : it->second.aim;
		if (mode && std::string(mode) == "harm" && t < 0) return 0;
		return t;
	}

	// Compact text form, used by the browser build: "g <name> <value>" and "c <code> <play> <chain> <pick> <keep>" lines.
	static Brain parse_kv(const std::string& text) {
		Brain b;
		std::istringstream in(text);
		std::string kind;
		while (in >> kind) {
			if (kind == "g") {
				std::string k; double v; in >> k >> v;
				if (k == "attack_margin") b.attack_margin = v; else if (k == "battle_eagerness") b.battle_eagerness = v;
				else if (k == "chain_vs_opponent") b.chain_vs_opponent = v; else if (k == "chain_on_own") b.chain_on_own = v;
				else if (k == "chain_vs_attack") b.chain_vs_attack = v; else if (k == "chain_opp_turn") b.chain_opp_turn = v;
				else if (k == "chain_own_turn") b.chain_own_turn = v; else if (k == "chain_vs_summon") b.chain_vs_summon = v;
				else if (k == "set_below_atk") b.set_below_atk = v;
			} else if (kind == "c") {
				std::string line; std::getline(in, line);
				std::istringstream ls(line);
				uint32_t code; CardBrain c; ls >> code >> c.play >> c.chain >> c.pick >> c.keep;
				int aim; if (ls >> aim) c.aim = aim;  // optional 6th value
				b.cards[code] = c;
			} else {
				std::string rest; std::getline(in, rest);
			}
		}
		return b;
	}
#ifndef YGOSIM_WEB
	static Brain load(const std::string& path) {
		Brain b;
		std::ifstream f(path);
		if (!f) { fprintf(stderr, "cannot open brain %s\n", path.c_str()); exit(2); }
		nlohmann::json j;
		try { f >> j; } catch (std::exception& e) { fprintf(stderr, "bad brain %s: %s\n", path.c_str(), e.what()); exit(2); }
		auto g = j.value("global", nlohmann::json::object());
		b.attack_margin = g.value("attack_margin", b.attack_margin);
		b.battle_eagerness = g.value("battle_eagerness", b.battle_eagerness);
		b.chain_vs_opponent = g.value("chain_vs_opponent", b.chain_vs_opponent);
		b.chain_on_own = g.value("chain_on_own", b.chain_on_own);
		b.chain_vs_attack = g.value("chain_vs_attack", b.chain_vs_attack);
		b.chain_opp_turn = g.value("chain_opp_turn", b.chain_opp_turn);
		b.chain_own_turn = g.value("chain_own_turn", b.chain_own_turn);
		b.chain_vs_summon = g.value("chain_vs_summon", b.chain_vs_summon);
		b.set_below_atk = g.value("set_below_atk", b.set_below_atk);
		nlohmann::json cards = j.value("cards", nlohmann::json::object());
		for (auto& [k, v] : cards.items()) {
			if (!v.is_object()) continue;
			CardBrain c;
			c.play = v.value("play", 1.0);
			c.chain = v.value("chain", 1.0);
			c.pick = v.value("pick", 0.0);
			c.keep = v.value("keep", 0.0);
			c.aim = v.value("aim", 9);
			b.cards[(uint32_t)std::stoul(k)] = c;
		}
		return b;
	}
#endif
};

struct Act {
	int32_t value;
	int w;
};

// ---------------------------------------------------------------- random player
struct Agent {
	std::mt19937_64 rng;
	explicit Agent(uint64_t s) : rng(s) {}
	virtual ~Agent() = default;
	virtual const char* name() const { return "random"; }
	virtual void on_new_turn() {}

	uint32_t rnd(uint32_t n) { return n ? (uint32_t)(rng() % n) : 0; }
	bool chance(double p) { return std::uniform_real_distribution<double>(0, 1)(rng) < p; }

	int32_t choose(const std::vector<Act>& a) {
		uint32_t total = 0;
		for (auto& x : a) total += (uint32_t)x.w;
		uint32_t r = rnd(total);
		for (auto& x : a) {
			if (r < (uint32_t)x.w) return x.value;
			r -= (uint32_t)x.w;
		}
		return a.back().value;
	}

	std::vector<uint32_t> pick(uint32_t n, uint32_t k) {
		std::vector<uint32_t> v(n);
		std::iota(v.begin(), v.end(), 0u);
		std::shuffle(v.begin(), v.end(), rng);
		v.resize(std::min(k, n));
		return v;
	}

	bool parse_sum(const uint8_t* p, size_t n, size_t L, uint8_t& mode, int32_t& acc,
	               uint32_t& mn, uint32_t& mx, std::vector<int32_t>& must, std::vector<int32_t>& cand) {
		Rd r(p, n);
		r.get<uint8_t>();
		mode = r.get<uint8_t>();
		acc = (int32_t)r.get<uint32_t>();
		mn = r.get<uint32_t>();
		mx = r.get<uint32_t>();
		uint32_t mc = r.get<uint32_t>();
		if (!r.ok || mc > 200) return false;
		must.clear();
		cand.clear();
		for (uint32_t i = 0; i < mc; i++) { r.skip(4 + L); must.push_back((int32_t)r.get<uint32_t>()); }
		uint32_t cnt = r.get<uint32_t>();
		if (!r.ok || cnt > 200) return false;
		for (uint32_t i = 0; i < cnt; i++) { r.skip(4 + L); cand.push_back((int32_t)r.get<uint32_t>()); }
		return r.ok && r.i == n;
	}

	virtual std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView&) {
		return respond_random(type, p, n, attempt);
	}

	std::vector<uint8_t> respond_random(uint8_t type, const uint8_t* p, size_t n, int attempt) {
		Rd r(p, n);
		switch (type) {
		case MSG_SELECT_IDLECMD: {
			if (attempt > 30) return i32(7);
			r.get<uint8_t>();
			std::vector<Act> acts;
			auto list = [&](int t, size_t entry, int w) {
				uint32_t c = r.get<uint32_t>();
				for (uint32_t i = 0; i < c && r.ok; i++) {
					r.skip(entry);
					acts.push_back({(int32_t)((i << 16) | (uint32_t)t), w});
				}
			};
			list(0, 10, 3); // normal summon
			list(1, 10, 3); // special summon
			list(2, 7, 1);  // reposition
			list(3, 10, 2); // set monster
			list(4, 10, 2); // set spell/trap
			list(5, 19, 3); // activate effect
			uint8_t bp = r.get<uint8_t>();
			uint8_t ep = r.get<uint8_t>();
			if (bp) acts.push_back({6, 2});
			if (ep) acts.push_back({7, 1});
			if (!r.ok || acts.empty()) return i32(7);
			return i32(choose(acts));
		}
		case MSG_SELECT_BATTLECMD: {
			if (attempt > 30) return i32(3);
			r.get<uint8_t>();
			std::vector<Act> acts;
			uint32_t c = r.get<uint32_t>();
			for (uint32_t i = 0; i < c && r.ok; i++) { r.skip(19); acts.push_back({(int32_t)(i << 16), 3}); }
			uint32_t a = r.get<uint32_t>();
			for (uint32_t i = 0; i < a && r.ok; i++) { r.skip(8); acts.push_back({(int32_t)((i << 16) | 1u), 6}); }
			uint8_t m2 = r.get<uint8_t>();
			uint8_t ep = r.get<uint8_t>();
			if (m2) acts.push_back({2, 1});
			if (ep) acts.push_back({3, 1});
			if (!r.ok || acts.empty()) return i32(3);
			return i32(choose(acts));
		}
		case MSG_SELECT_EFFECTYN:
			return i32(rnd(10) < 8 ? 1 : 0);
		case MSG_SELECT_YESNO:
			return i32((int32_t)rnd(2));
		case MSG_SELECT_OPTION: {
			r.get<uint8_t>();
			uint8_t cnt = r.get<uint8_t>();
			return i32((int32_t)rnd(cnt));
		}
		case MSG_SELECT_CARD: {
			r.get<uint8_t>();
			r.get<uint8_t>();
			uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), cnt = r.get<uint32_t>();
			if (mx > cnt) mx = cnt;
			if (mn > mx) mn = mx;
			uint32_t k = (attempt > 0) ? mn : mn + rnd(mx - mn + 1);
			return cards_resp(pick(cnt, k));
		}
		case MSG_SELECT_TRIBUTE: {
			r.get<uint8_t>();
			r.get<uint8_t>();
			uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), cnt = r.get<uint32_t>();
			std::vector<int> rp;
			for (uint32_t i = 0; i < cnt && r.ok; i++) { r.skip(10); rp.push_back(r.get<uint8_t>()); }
			std::vector<uint32_t> order = pick((uint32_t)rp.size(), (uint32_t)rp.size());
			std::vector<uint32_t> out;
			int sum = 0;
			for (uint32_t i : order) {
				if (sum >= (int)mn || out.size() >= mx) break;
				out.push_back(i);
				sum += rp[i];
			}
			return cards_resp(out);
		}
		case MSG_SELECT_UNSELECT_CARD: {
			r.get<uint8_t>();
			uint8_t fin = r.get<uint8_t>();
			uint8_t canc = r.get<uint8_t>();
			r.skip(8);
			uint32_t nsel = r.get<uint32_t>();
			if (fin) return i32(-1);
			if (nsel == 0 && canc) return i32(-1);
			std::vector<uint8_t> b(8);
			int32_t one = 1, idx = (int32_t)rnd(std::max<uint32_t>(nsel, 1));
			std::memcpy(&b[0], &one, 4);
			std::memcpy(&b[4], &idx, 4);
			return b;
		}
		case MSG_SELECT_CHAIN: {
			r.get<uint8_t>();
			r.get<uint8_t>();
			uint8_t forced = r.get<uint8_t>();
			r.skip(8);
			uint32_t cnt = r.get<uint32_t>();
			if (!r.ok || cnt == 0) return i32(-1);
			if (forced) return i32((int32_t)rnd(cnt));
			return rnd(2) ? i32((int32_t)rnd(cnt)) : i32(-1);
		}
		case MSG_SELECT_PLACE:
		case MSG_SELECT_DISFIELD: {
			uint8_t pl = r.get<uint8_t>();
			uint8_t cnt = r.get<uint8_t>();
			uint32_t flag = r.get<uint32_t>();
			std::vector<uint8_t> out;
			for (int k = 0; k < cnt; k++) {
				std::vector<int> freeb;
				for (int b = 0; b < 32; b++) {
					int g = b / 8, s = b % 8;
					bool valid = (g % 2 == 0) ? (s <= 6) : true;
					if (valid && !(flag & (1u << b))) freeb.push_back(b);
				}
				if (freeb.empty()) break;
				int b = freeb[rnd((uint32_t)freeb.size())];
				flag |= 1u << b;
				int g = b / 8, s = b % 8;
				out.push_back((uint8_t)(g < 2 ? pl : 1 - pl));
				out.push_back((uint8_t)(g % 2 == 0 ? LOCATION_MZONE : LOCATION_SZONE));
				out.push_back((uint8_t)s);
			}
			return out;
		}
		case MSG_SELECT_POSITION: {
			r.get<uint8_t>();
			r.get<uint32_t>();
			uint8_t pos = r.get<uint8_t>();
			if (pos & 0x1) return i32(0x1);
			if (pos & 0x4) return i32(0x4);
			if (pos & 0x8) return i32(0x8);
			return i32(0x2);
		}
		case MSG_SORT_CHAIN:
		case MSG_SORT_CARD:
			return std::vector<uint8_t>{0xff};
		case MSG_SELECT_COUNTER: {
			r.get<uint8_t>();
			r.get<uint16_t>();
			uint16_t need = r.get<uint16_t>();
			uint32_t cnt = r.get<uint32_t>();
			std::vector<uint8_t> out;
			for (uint32_t i = 0; i < cnt && r.ok; i++) {
				r.skip(7);
				uint16_t have = r.get<uint16_t>();
				uint16_t take = std::min(have, need);
				need = (uint16_t)(need - take);
				out.push_back((uint8_t)(take & 0xff));
				out.push_back((uint8_t)(take >> 8));
			}
			return out;
		}
		case MSG_SELECT_SUM: {
			uint8_t mode = 0;
			int32_t acc = 0;
			uint32_t mn = 0, mx = 0;
			std::vector<int32_t> must, cand;
			bool parsed = false;
			for (size_t L : {10, 12, 9, 8, 11}) {
				if (parse_sum(p, n, L, mode, acc, mn, mx, must, cand)) { parsed = true; break; }
			}
			if (!parsed) return cards_resp({});
			acc &= 0xffff;
			size_t cn = std::min<size_t>(cand.size(), 20);
			uint32_t total = 1u << cn;
			uint32_t start = rnd(total);
			uint32_t limit = std::min<uint32_t>(total, 200000);
			for (uint32_t t = 0; t < limit; ++t) {
				uint32_t mask = (t + start) & (total - 1);
				std::vector<int32_t> chosen;
				std::vector<uint32_t> idx;
				for (size_t i = 0; i < cn; i++) {
					if (mask & (1u << i)) { chosen.push_back(cand[i]); idx.push_back((uint32_t)i); }
				}
				if (sum_valid(mode, acc, mn, mx, must, chosen)) return cards_resp(idx);
			}
			return cards_resp({});
		}
		case MSG_ANNOUNCE_RACE: {
			r.get<uint8_t>();
			uint8_t cnt = r.get<uint8_t>();
			uint64_t av = r.get<uint64_t>();
			std::vector<int> bits;
			for (int b = 0; b < 64; b++) if (av & (1ULL << b)) bits.push_back(b);
			std::shuffle(bits.begin(), bits.end(), rng);
			uint64_t v = 0;
			for (int i = 0; i < cnt && i < (int)bits.size(); i++) v |= 1ULL << bits[i];
			std::vector<uint8_t> b(8);
			std::memcpy(b.data(), &v, 8);
			return b;
		}
		case MSG_ANNOUNCE_ATTRIB: {
			r.get<uint8_t>();
			uint8_t cnt = r.get<uint8_t>();
			uint32_t av = r.get<uint32_t>();
			std::vector<int> bits;
			for (int b = 0; b < 32; b++) if (av & (1u << b)) bits.push_back(b);
			std::shuffle(bits.begin(), bits.end(), rng);
			uint32_t v = 0;
			for (int i = 0; i < cnt && i < (int)bits.size(); i++) v |= 1u << bits[i];
			std::vector<uint8_t> b(4);
			std::memcpy(b.data(), &v, 4);
			return b;
		}
		case MSG_ANNOUNCE_CARD:
			return i32((int32_t)g_codes[rnd((uint32_t)g_codes.size())]);
		case MSG_ANNOUNCE_NUMBER: {
			r.get<uint8_t>();
			uint8_t cnt = r.get<uint8_t>();
			return i32((int32_t)rnd(cnt));
		}
		case MSG_ROCK_PAPER_SCISSORS:
			return i32(1 + (int32_t)rnd(3));
		default:
			return {};
		}
	}
};

// ---------------------------------------------------------------- rule-based player, version 1 (frozen, for comparison)
struct HeuristicV1Agent : Agent {
	Brain brain;
	explicit HeuristicV1Agent(uint64_t s, Brain b = Brain()) : Agent(s), brain(std::move(b)) {}
	const char* name() const override { return "heuristic-v1"; }

	int idle_decisions = 0;                 // decisions this turn, to stop endless loops
	std::map<uint32_t, int> activations;    // effect uses this turn, by card
	bool choosing_attack_target = false;
	int32_t attacker_atk = 0;

	void on_new_turn() override {
		idle_decisions = 0;
		activations.clear();
		choosing_attack_target = false;
	}

	struct Board {
		std::vector<FieldCard> mine, theirs;
		int32_t their_max_atk = 0;  // strongest face-up attack-position monster
		int their_count = 0;
	};
	Board board(const GameView& v, uint8_t me) {
		Board b;
		b.mine = query_monsters(v.duel, me);
		b.theirs = query_monsters(v.duel, (uint8_t)(1 - me));
		for (auto& c : b.theirs) {
			if (!c.present) continue;
			b.their_count++;
			if (c.pos & POS_FACEUP) b.their_max_atk = std::max(b.their_max_atk, c.atk);
			else b.their_max_atk = std::max(b.their_max_atk, 1500);
		}
		return b;
	}

	// Value that has to be beaten to destroy this monster in battle (unknown face-down = 1500).
	static int32_t battle_wall(const FieldCard& c) {
		if (!(c.pos & POS_FACEUP)) return 1500;
		return (c.pos & POS_ATTACK) ? c.atk : c.def;
	}

	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		if (attempt > 3) return respond_random(type, p, n, attempt); // our rule was rejected: fall back
		switch (type) {
		case MSG_SELECT_IDLECMD: return idle(p, n, v);
		case MSG_SELECT_BATTLECMD: return battle(p, n, v);
		case MSG_SELECT_EFFECTYN: return i32(chance(0.9) ? 1 : 0);
		case MSG_SELECT_YESNO: return i32(chance(0.7) ? 1 : 0);
		case MSG_SELECT_CHAIN: return chain(p, n, v);
		case MSG_SELECT_CARD: return select_card(p, n, v);
		case MSG_SELECT_TRIBUTE: return tribute(p, n);
		case MSG_SELECT_POSITION: return position(p, n, v);
		default: return respond_random(type, p, n, attempt);
		}
	}

	std::vector<uint8_t> idle(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		Board b = board(v, me);
		idle_decisions++;
		struct Opt { uint32_t code; int32_t value; double w; };
		std::vector<Opt> opts;
		auto read_list = [&](int t, size_t extra) {
			uint32_t c = r.get<uint32_t>();
			std::vector<uint32_t> codes;
			for (uint32_t i = 0; i < c && r.ok; i++) {
				uint32_t code = r.get<uint32_t>();
				r.skip(extra);
				codes.push_back(code);
				opts.push_back({code, (int32_t)((i << 16) | (uint32_t)t), 0});
			}
			return codes;
		};
		size_t s0 = opts.size(); read_list(0, 6);  size_t s1 = opts.size(); // normal summon
		read_list(1, 6);  size_t s2 = opts.size();                         // special summon
		read_list(2, 3);  size_t s3 = opts.size();                         // reposition
		read_list(3, 6);  size_t s4 = opts.size();                         // set monster
		read_list(4, 6);  size_t s5 = opts.size();                         // set spell/trap
		read_list(5, 15); size_t s6 = opts.size();                         // activate
		uint8_t bp = r.get<uint8_t>();
		uint8_t ep = r.get<uint8_t>();
		if (!r.ok) return i32(ep ? 7 : 6);

		bool can_attack_well = false;
		for (auto& m : b.mine)
			if (m.present && (m.pos & POS_ATTACK) && (b.their_count == 0 || m.atk > b.their_max_atk + brain.attack_margin)) can_attack_well = true;

		for (size_t i = s0; i < s1; i++) { // normal summon: stronger monsters first
			int32_t atk = base_atk(opts[i].code);
			opts[i].w = 6 + atk / 500.0;
		}
		for (size_t i = s1; i < s2; i++) opts[i].w = 9;
		for (size_t i = s2; i < s3; i++) { // reposition: to attack if it can win fights
			opts[i].w = 0.2;
			for (auto& m : b.mine)
				if (m.present && m.code == opts[i].code && !(m.pos & POS_ATTACK) && m.atk > b.their_max_atk && m.atk >= 1500)
					opts[i].w = 4;
		}
		for (size_t i = s3; i < s4; i++) { // set weak monsters, summon strong ones
			int32_t atk = base_atk(opts[i].code);
			opts[i].w = (atk < brain.set_below_atk || atk < b.their_max_atk) ? 6 : 1;
		}
		for (size_t i = s4; i < s5; i++) opts[i].w = 3; // set spells/traps
		for (size_t i = s5; i < s6; i++) {
			int used = activations[opts[i].code];
			opts[i].w = 8.0 / (1 + 3 * used); // repeated use of the same card gets less likely
		}
		for (size_t i = s0; i < s6; i++) if (i < s2 || i >= s3) opts[i].w *= brain.card(opts[i].code).play;

		// Done playing? Move on.
		double phase_w = (idle_decisions > 25) ? 1000 : 0.6;
		if (bp && v.turn > 1) opts.push_back({0, 6, (can_attack_well ? phase_w * 3 : phase_w) * brain.battle_eagerness});
		if (ep) opts.push_back({0, 7, phase_w * (bp && can_attack_well ? 0.1 : 1)});
		if (opts.empty()) return i32(7);

		// Mostly greedy, some variety.
		size_t best = 0;
		if (chance(0.75)) {
			for (size_t i = 1; i < opts.size(); i++) if (opts[i].w > opts[best].w) best = i;
		} else {
			double tot = 0;
			for (auto& o : opts) tot += o.w;
			double x = std::uniform_real_distribution<double>(0, tot)(rng);
			for (best = 0; best + 1 < opts.size(); best++) { x -= opts[best].w; if (x <= 0) break; }
		}
		if (best >= s5 && best < s6) activations[opts[best].code]++;
		return i32(opts[best].value);
	}

	std::vector<uint8_t> battle(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		Board b = board(v, me);
		uint32_t c = r.get<uint32_t>();
		std::vector<uint32_t> act_codes;
		for (uint32_t i = 0; i < c && r.ok; i++) { act_codes.push_back(r.get<uint32_t>()); r.skip(15); }
		uint32_t a = r.get<uint32_t>();
		struct Atk { uint32_t idx; uint32_t code; uint8_t seq; bool direct; };
		std::vector<Atk> attackers;
		for (uint32_t i = 0; i < a && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			r.get<uint8_t>();
			r.get<uint8_t>();
			uint8_t seq = r.get<uint8_t>();
			uint8_t direct = r.get<uint8_t>();
			attackers.push_back({i, code, seq, direct != 0});
		}
		uint8_t m2 = r.get<uint8_t>();
		uint8_t ep = r.get<uint8_t>();
		if (!r.ok) return i32(ep ? 3 : 2);

		// Weakest thing standing in the way.
		int32_t weakest = INT32_MAX;
		for (auto& t : b.theirs) if (t.present) weakest = std::min(weakest, battle_wall(t));

		int best = -1;
		int32_t best_atk = -1;
		for (size_t i = 0; i < attackers.size(); i++) {
			int32_t atk = (attackers[i].seq < b.mine.size()) ? b.mine[attackers[i].seq].atk : base_atk(attackers[i].code);
			bool good = attackers[i].direct || b.their_count == 0 || atk > weakest + brain.attack_margin;
			if (good && atk > best_atk) { best = (int)i; best_atk = atk; }
		}
		if (best >= 0) {
			choosing_attack_target = true;
			attacker_atk = best_atk;
			return i32((int32_t)((attackers[best].idx << 16) | 1u));
		}
		if (c > 0 && chance(0.3)) {
			uint32_t i = rnd(c);
			activations[act_codes[i]]++;
			return i32((int32_t)(i << 16));
		}
		if (m2) return i32(2);
		if (ep) return i32(3);
		return respond_random(MSG_SELECT_BATTLECMD, p, n, 0);
	}

	std::vector<uint8_t> chain(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		r.get<uint8_t>();
		uint8_t forced = r.get<uint8_t>();
		r.skip(8);
		uint32_t cnt = r.get<uint32_t>();
		if (!r.ok || cnt == 0) return i32(-1);
		// each entry: code u32, loc_info, description u64, client mode u8
		std::vector<uint32_t> codes;
		for (uint32_t i = 0; i < cnt && r.ok; i++) { codes.push_back(r.get<uint32_t>()); r.skip(19); }
		uint32_t best = rnd(cnt);
		double best_v = -1;
		if (r.ok) {
			for (uint32_t i = 0; i < cnt; i++) {
				double cv = brain.card(codes[i]).chain + 0.01 * rnd(100);
				if (cv > best_v) { best_v = cv; best = i; }
			}
		} else best_v = 1;
		if (forced) return i32((int32_t)best);
		double pr;
		if (!v.chain.empty() && v.chain.back() != me) pr = brain.chain_vs_opponent;   // answer the opponent
		else if (!v.chain.empty()) pr = brain.chain_on_own;                          // don't stack on ourselves much
		else if (v.turn_player != me && v.attack_declared) pr = brain.chain_vs_attack; // opponent attacks
		else if (v.turn_player != me) pr = brain.chain_opp_turn;
		else pr = brain.chain_own_turn;
		return chance(pr * std::max(0.0, best_v)) ? i32((int32_t)best) : i32(-1);
	}

	std::vector<uint8_t> select_card(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		r.get<uint8_t>();
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), cnt = r.get<uint32_t>();
		struct C { uint32_t i, code; Loc l; };
		std::vector<C> cs;
		for (uint32_t i = 0; i < cnt && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			Loc l = read_loc(r);
			cs.push_back({i, code, l});
		}
		bool attack_target = choosing_attack_target;
		choosing_attack_target = false;
		if (!r.ok || cs.empty()) return respond_random(MSG_SELECT_CARD, p, n, 0);
		if (mx > cnt) mx = cnt;
		if (mn > mx) mn = mx;

		bool any_theirs = false, all_theirs = true;
		for (auto& c : cs) { bool t = c.l.con != me; any_theirs |= t; all_theirs &= t; }
		Board b = board(v, me);
		auto cur_atk = [&](const C& c) -> int32_t {
			if (c.l.loc == LOCATION_MZONE && c.l.con != me && c.l.seq < b.theirs.size() && b.theirs[c.l.seq].present)
				return battle_wall(b.theirs[c.l.seq]);
			if (c.l.loc == LOCATION_MZONE && c.l.con == me && c.l.seq < b.mine.size() && b.mine[c.l.seq].present)
				return b.mine[c.l.seq].atk;
			return base_atk(c.code);
		};

		std::vector<uint32_t> order(cs.size());
		std::iota(order.begin(), order.end(), 0u);
		std::shuffle(order.begin(), order.end(), rng);
		if (attack_target && all_theirs) {
			// Strongest monster we can still beat, otherwise the weakest one.
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
				int32_t ax = cur_atk(cs[x]), ay = cur_atk(cs[y]);
				bool bx = ax < attacker_atk, by = ay < attacker_atk;
				if (bx != by) return bx;
				return bx ? ax > ay : ax < ay;
			});
			return cards_resp({cs[order[0]].i});
		}
		if (any_theirs) {
			// Effects that touch the opponent: hit their strongest cards, as many as allowed.
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
				bool tx = cs[x].l.con != me, ty = cs[y].l.con != me;
				if (tx != ty) return tx;
				return cur_atk(cs[x]) > cur_atk(cs[y]);
			});
			uint32_t theirs = 0;
			for (auto& c : cs) theirs += c.l.con != me;
			uint32_t k = std::max(mn, std::min(mx, theirs));
			order.resize(k);
			return cards_resp(order);
		}
		// Only our own cards: costs and searches. Pay as little as possible;
		// when cards leave the field, give up the weakest; from deck or hand take the strongest.
		bool on_field = cs[0].l.loc & (LOCATION_MZONE | LOCATION_SZONE);
		std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
			const CardBrain &bx = brain.card(cs[x].code), &by = brain.card(cs[y].code);
			if (on_field) return cur_atk(cs[x]) + bx.keep < cur_atk(cs[y]) + by.keep;
			return cur_atk(cs[x]) + bx.pick > cur_atk(cs[y]) + by.pick;
		});
		order.resize(std::max<uint32_t>(mn, 1u) > mx ? mx : std::max<uint32_t>(mn, 1u));
		return cards_resp(order);
	}

	std::vector<uint8_t> tribute(const uint8_t* p, size_t n) {
		Rd r(p, n);
		r.get<uint8_t>();
		r.get<uint8_t>();
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), cnt = r.get<uint32_t>();
		struct T { uint32_t i, code; int rp; };
		std::vector<T> ts;
		for (uint32_t i = 0; i < cnt && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			r.skip(6);
			int rp = r.get<uint8_t>();
			ts.push_back({i, code, rp});
		}
		if (!r.ok) return respond_random(MSG_SELECT_TRIBUTE, p, n, 0);
		std::stable_sort(ts.begin(), ts.end(), [&](const T& a, const T& b) {
			return base_atk(a.code) + brain.card(a.code).keep < base_atk(b.code) + brain.card(b.code).keep;
		});
		std::vector<uint32_t> out;
		int sum = 0;
		for (auto& t : ts) {
			if (sum >= (int)mn || out.size() >= mx) break;
			out.push_back(t.i);
			sum += t.rp;
		}
		return cards_resp(out);
	}

	std::vector<uint8_t> position(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		uint32_t code = r.get<uint32_t>();
		uint8_t pos = r.get<uint8_t>();
		Board b = board(v, me);
		int32_t atk = base_atk(code);
		bool attack = atk >= brain.set_below_atk && atk >= b.their_max_atk;
		if (attack && (pos & POS_FACEUP_ATTACK)) return i32(POS_FACEUP_ATTACK);
		if (!attack && (pos & POS_FACEUP_DEFENSE)) return i32(POS_FACEUP_DEFENSE);
		if (!attack && (pos & POS_FACEDOWN_DEFENSE)) return i32(POS_FACEDOWN_DEFENSE);
		for (uint8_t f : {POS_FACEUP_ATTACK, POS_FACEUP_DEFENSE, POS_FACEDOWN_DEFENSE, POS_FACEDOWN_ATTACK})
			if (pos & f) return i32(f);
		return i32(POS_FACEUP_ATTACK);
	}
};

// ---------------------------------------------------------------- rule-based player
struct HeuristicAgent : Agent {
	Brain brain;
	explicit HeuristicAgent(uint64_t s, Brain b = Brain()) : Agent(s), brain(std::move(b)) {}
	const char* name() const override { return "heuristic"; }

	int idle_decisions = 0;                 // decisions this turn, to stop endless loops
	std::map<uint32_t, int> activations;    // effect uses this turn, by card
	bool choosing_attack_target = false;
	bool pendulum_summoning = false;         // the next card selection is a Pendulum Summon: take as many as allowed
	const Book* book = nullptr;              // combo book of the deck (optional)
	int line = -1;                           // line of the book being followed this turn
	size_t line_pos = 0;                     // next step of that line
	std::set<int> lines_done;                // lines already started this turn
	int actions_this_turn = 0;               // main-phase actions taken this turn
	int32_t attacker_atk = 0;
	static constexpr uint32_t kBambooShoot = 20174189; // Tribute Summoned with a "Naturia" monster: the opponent cannot activate Spells/Traps
	// "Negate the Summon" cards and Torrential Tribute can also be used on our own Summon: that is (nearly) always a mistake.
	static bool negates_summon(uint32_t code) { return code == 84749824 || code == 41420027 || code == 40605147 || code == 98069388; }
	static constexpr uint32_t kTorrential = 53582587;
	bool naturia_tribute = false;            // Bamboo Shoot is being summoned: pay with a "Naturia" monster
	static bool is_naturia(uint32_t code) {
		const Card* c = card_info(code);
		if (!c) return false;
		for (uint16_t sc : c->setcodes) if ((sc & 0xfff) == 0x2a) return true;
		return false;
	}
	bool take_floats = true;                 // the rules for cards that pay when destroyed; off only to measure them (agent "heuristic-nofloat")

	// Rules added on 23 Dec 2026, switchable to measure each one (agent "heuristic-r<sum of numbers>"; "heuristic-r0" = before).
	enum : unsigned { R_RITUAL = 1, R_SUM = 2, R_RELEASE = 4, R_DUPLICATE = 8, R_NOBLUFF = 16, R_TRADE = 32, R_STACK = 64, R_DISCARD = 128 };
	unsigned rules = 255;
	bool sure = false;                       // this answer follows from what the cards do: the network does not overrule it



	bool is_cost(uint64_t h) const { return hint_cost(h) || ((rules & R_RELEASE) && h == H_RELEASE); }

	static bool is_ritual(uint32_t code, uint32_t kind) {
		const Card* c = card_info(code);
		return c && (c->data.type & TYPE_RITUAL) && (c->data.type & kind);
	}
	static uint8_t rit(uint32_t code) { auto it = g_ritual.find(code); return it == g_ritual.end() ? 0 : it->second; }
	static bool same_archetype(uint32_t a, uint32_t b) {
		const Card *x = card_info(a), *y = card_info(b);
		if (!x || !y) return false;
		bool any = false;
		for (uint16_t s1 : x->setcodes) if (s1) for (uint16_t s2 : y->setcodes) if (s2) { any = true; if ((s1 & 0xfff) == (s2 & 0xfff)) return true; }
		return !any;  // neither belongs to an archetype: assume they fit
	}

	// Best Ritual Summon possible with these cards in hand (0 = none), from what lies on the field, in the GY and in the Extra Deck.
	struct RitualPool { std::vector<uint32_t> spells, field, grave, extra; bool opp_full = true; };
	RitualPool ritual_pool(const GameView& v, uint8_t me) const {
		RitualPool q;
		for (uint32_t c : query_codes(v.duel, me, LOCATION_SZONE)) if (c && is_ritual(c, TYPE_SPELL)) q.spells.push_back(c);
		for (uint32_t c : query_codes(v.duel, me, LOCATION_MZONE)) if (c) q.field.push_back(c);
		for (uint32_t c : query_codes(v.duel, me, LOCATION_GRAVE)) if (c && is_monster(c)) q.grave.push_back(c);
		for (uint32_t c : query_codes(v.duel, me, LOCATION_EXTRA)) if (c) q.extra.push_back(c);
		uint8_t op = (uint8_t)(1 - me);
		q.opp_full = count_cards(v.duel, op, LOCATION_HAND) && count_cards(v.duel, op, LOCATION_ONFIELD) && count_cards(v.duel, op, LOCATION_GRAVE);
		return q;
	}
	static int material_level(uint32_t c) {  // Xyz and Link monsters have no Level
		const Card* i = card_info(c);
		return i && (i->data.type & TYPE_MONSTER) && !(i->data.type & (TYPE_XYZ | TYPE_LINK)) ? card_level(c) : 0;
	}
	double ritual_value(const std::vector<uint32_t>& hand, const RitualPool& q) const {
		std::vector<uint32_t> spells = q.spells;
		for (uint32_t c : hand) if (c && is_ritual(c, TYPE_SPELL)) spells.push_back(c);
		double best = 0;
		for (size_t h = 0; h < hand.size(); h++) {
			uint32_t m = hand[h];
			if (!m || !is_ritual(m, TYPE_MONSTER)) continue;
			int lv = card_level(m);
			double val = body(m);
			if ((rit(m) & RIT_FULL) && !q.opp_full) val -= 1500;
			if (val <= best) continue;
			auto usable = [&](uint32_t c) { int l = material_level(c); return (l > 0 && !((rit(m) & RIT_NOSAME) && l == lv)) ? l : 0; };
			for (uint32_t s : spells) {
				if (!same_archetype(s, m)) continue;
				uint32_t reach = 1;  // bit k = Levels adding up to k
				auto add = [&](uint32_t c) { if (int l = usable(c)) reach |= (rit(s) & RIT_EXACT) ? reach << l : (reach << l) | (l >= lv ? 1u << lv : 0); };
				bool ok = false;
				if (rit(s) & RIT_EXTRA) {      // one monster: same Level
					for (auto* z : {&q.extra, &q.field}) for (uint32_t c : *z) ok |= usable(c) == lv;
					for (size_t k = 0; k < hand.size(); k++) if (k != h) ok |= usable(hand[k]) == lv;
				} else {
					for (uint32_t c : q.field) add(c);
					for (size_t k = 0; k < hand.size(); k++) if (k != h) add(hand[k]);
					if (rit(s) & RIT_GRAVE) for (uint32_t c : q.grave) if (same_archetype(s, c)) add(c);
					ok = (rit(s) & RIT_EXACT) ? (reach >> lv) & 1 : (reach >> lv) != 0;
				}
				if (ok) { best = val; break; }
			}
		}
		return best;
	}

	// Extra value of adding this card to our hand: it completes a Ritual Summon, or brings the half we are missing.
	double search_bonus(uint32_t c, const std::vector<uint32_t>& hand, const RitualPool& q) const {
		double x = 0;
		if (rules & R_DUPLICATE) for (uint32_t h : hand) if (h == c) { x -= 900; break; }
		if (!(rules & R_RITUAL)) return x;
		bool rs = is_ritual(c, TYPE_SPELL), rm = is_ritual(c, TYPE_MONSTER);
		bool have_s = !q.spells.empty(), have_m = false;
		for (uint32_t h : hand) { have_s |= h && is_ritual(h, TYPE_SPELL); have_m |= h && is_ritual(h, TYPE_MONSTER); }
		if (!rs && !rm && !have_s && !have_m) return x;
		double now = ritual_value(hand, q);
		std::vector<uint32_t> after = hand;
		after.push_back(c);
		double then = ritual_value(after, q);
		if (then > now) x += (now > 0 ? 0 : 3000) + (then - now);
		else if (now <= 0 && rs && !have_s) x += 2500;
		else if (now <= 0 && rm && !have_m) x += 2500;
		return x;
	}

	void on_new_turn() override {
		idle_decisions = 0;
		activations.clear();
		choosing_attack_target = false;
		line = -1; line_pos = 0; lines_done.clear(); actions_this_turn = 0;
	}

	struct Board {
		std::vector<FieldCard> mine, theirs;
		int32_t their_max_atk = 0;  // strongest face-up attack-position monster
		int their_count = 0;
	};
	Board board(const GameView& v, uint8_t me) {
		Board b;
		b.mine = query_monsters(v.duel, me);
		b.theirs = query_monsters(v.duel, (uint8_t)(1 - me));
		for (auto& c : b.theirs) {
			if (!c.present) continue;
			b.their_count++;
			if (c.pos & POS_FACEUP) b.their_max_atk = std::max(b.their_max_atk, c.atk);
			else b.their_max_atk = std::max(b.their_max_atk, 1500);
		}
		return b;
	}

	// Value that has to be beaten to destroy this monster in battle (unknown face-down = 1500).
	static int32_t battle_wall(const FieldCard& c) {
		if (!(c.pos & POS_FACEUP)) return 1500;
		return (c.pos & POS_ATTACK) ? c.atk : c.def;
	}

	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		if (attempt > 3) return respond_random(type, p, n, attempt); // our rule was rejected: fall back
		switch (type) {
		case MSG_SELECT_IDLECMD: return idle(p, n, v);
		case MSG_SELECT_BATTLECMD: return battle(p, n, v);
		case MSG_SELECT_UNSELECT_CARD: return select_unselect(p, n, v);
		case MSG_SELECT_EFFECTYN: {
			// optional effects: yes, unless it targets and there is nothing on the side it should hit
			Rd r(p, n);
			uint8_t me = r.get<uint8_t>();
			uint32_t code = r.get<uint32_t>();
			r.skip(10);
			uint64_t desc = r.get<uint64_t>();
			// Here the engine often doesn't say which effect it asks about; a card that also searches or draws
			// (Scrap Raptor) is then most likely offering that, not its targeting effect.
			bool unclear = !(desc >> 20) && gives_cards(code);
			if (r.ok && !unclear && target_missing(v, me, code, desc)) return i32(0);
			return i32(chance(0.99) ? 1 : 0);
		}
		case MSG_ANNOUNCE_NUMBER: {
			// Dante: send as many cards as allowed (more ATK, more effects), while the Deck lasts.
			uint8_t me = n ? p[0] & 1 : 0, cnt = n > 1 ? p[1] : 0;
			if (cnt > 1) return i32(count_cards(v.duel, me, LOCATION_DECK) > 12 ? cnt - 1 : 0);
			return respond_random(type, p, n, attempt);
		}
		case MSG_SELECT_OPTION: {
			// Scrap Golem: "Special Summon to your field" / "... to the opponent's field": keep our monsters
			Rd r(p, n);
			r.get<uint8_t>();
			uint8_t c = r.get<uint8_t>();
			int own = -1;
			bool theirs = false;
			for (uint8_t k = 0; k < c && r.ok; k++) {
				std::string es = effect_string(r.get<uint64_t>());
				if (es.find("opponent's field") != std::string::npos) theirs = true;
				else if (es.find("your field") != std::string::npos) own = k;
			}
			if (take_floats && r.ok && theirs && own >= 0) return i32(own);
			return respond_random(type, p, n, attempt);
		}
		case MSG_SELECT_YESNO: return i32(chance(0.95) ? 1 : 0);
		case MSG_SELECT_CHAIN: return chain(p, n, v);
		case MSG_SELECT_CARD: return select_card(p, n, v);
		case MSG_SELECT_TRIBUTE: return tribute(p, n);
		case MSG_SELECT_POSITION: return position(p, n, v);
		case MSG_ANNOUNCE_CARD: {
			// Name a card the opponent plays (weighted by copies); the engine rejects names that do
			// not fit the effect, and after a few tries we fall back to the random player.
			uint8_t me = n ? p[0] & 1 : 0;
			const std::vector<uint32_t>* opp = v.deck_cards[1 - me];
			if (opp && !opp->empty()) return i32((int32_t)(*opp)[rnd((uint32_t)opp->size())]);
			return respond_random(type, p, n, attempt);
		}
		case MSG_SELECT_SUM: return (rules & R_SUM) ? select_sum(p, n, v) : respond_random(type, p, n, attempt);
		default: return respond_random(type, p, n, attempt);
		}
	}

	// Cards whose Levels add up (Ritual tributes, Synchro materials): the cheapest combination that fits;
	// when the chosen cards are summoned (Nekroz Kaleidoscope), the most valuable one.
	std::vector<uint8_t> select_sum(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>(), mode = r.get<uint8_t>();
		int32_t acc = (int32_t)r.get<uint32_t>();
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), mc = r.get<uint32_t>();
		std::vector<int32_t> must, par;
		std::vector<double> price;
		if (mc > 200) return respond_random(MSG_SELECT_SUM, p, n, 0);
		for (uint32_t i = 0; i < mc && r.ok; i++) { r.get<uint32_t>(); read_loc(r); must.push_back((int32_t)r.get<uint32_t>()); }
		uint32_t cnt = r.get<uint32_t>();
		bool gain = hint_gain(v.hint[me]);
		std::vector<FieldCard> mine = query_monsters(v.duel, me);
		for (uint32_t i = 0; i < cnt && cnt <= 200 && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			Loc l = read_loc(r);
			par.push_back((int32_t)r.get<uint32_t>());
			const CardBrain& cb = brain.card(code);
			double x;
			if (gain) x = 500 + body(code) + cb.pick;
			else if (l.loc & (LOCATION_GRAVE | LOCATION_EXTRA)) x = 200 + 0.1 * base_atk(code);  // costs us nothing on the board
			else if (l.loc == LOCATION_MZONE) x = 300 + (l.seq < mine.size() && mine[l.seq].present ? mine[l.seq].atk : base_atk(code)) + cb.keep;
			else x = 700 + base_atk(code) + cb.keep;                                             // hand: a card we lose
			price.push_back(x);
		}
		if (!r.ok || cnt == 0 || cnt > 200) return respond_random(MSG_SELECT_SUM, p, n, 0);
		size_t cn = std::min<size_t>(par.size(), 14);
		double best = 0;
		std::vector<uint32_t> pick_idx;
		bool found = false;
		for (uint32_t mask = 0; mask < (1u << cn); mask++) {
			double x = 0;
			std::vector<int32_t> chosen;
			for (size_t i = 0; i < cn; i++) if (mask >> i & 1) { x += price[i]; chosen.push_back(par[i]); }
			if (gain) x = -x;
			if (found && x >= best) continue;
			if (!sum_valid(mode, acc, mn, mx, must, chosen)) continue;
			found = true; best = x;
			pick_idx.clear();
			for (size_t i = 0; i < cn; i++) if (mask >> i & 1) pick_idx.push_back((uint32_t)i);
		}
		return found ? cards_resp(pick_idx) : respond_random(MSG_SELECT_SUM, p, n, 0);
	}

	// One of the card's effects is named "search", "draw" or "add ...".
	static bool gives_cards(uint32_t code) {
		for (uint64_t k = 0; k < 16; k++) {
			std::string es = effect_string(((uint64_t)code << 20) | k);
			if (es.find("search") != std::string::npos || es.find("draw") != std::string::npos || es.find("add ") != std::string::npos) return true;
		}
		return false;
	}

	// How good a monster is to have on the field: many strong ones (Dante: 1000 / 2500) hold the field in defense.
	static int32_t body(uint32_t code) {
		const Card* c = card_info(code);
		if (!c) return 0;
		return std::max<int32_t>(c->data.attack, (c->data.type & TYPE_LINK) ? 0 : c->data.defense);
	}

	std::vector<uint8_t> idle(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		Board b = board(v, me);
		idle_decisions++;
		struct Opt { uint32_t code; int32_t value; double w; uint64_t desc = 0; uint8_t loc = 0; };
		std::vector<Opt> opts;
		auto read_list = [&](int t, size_t extra) {
			uint32_t c = r.get<uint32_t>();
			std::vector<uint32_t> codes;
			for (uint32_t i = 0; i < c && r.ok; i++) {
				uint32_t code = r.get<uint32_t>();
				uint64_t desc = 0;
				uint8_t loc = 0;
				if (extra == 6 || extra == 15) {   // con, loc, seq (+ description and mode for activations)
					r.get<uint8_t>(); loc = r.get<uint8_t>(); r.get<uint32_t>();
					if (extra == 15) { desc = r.get<uint64_t>(); r.get<uint8_t>(); } // activate: the effect's description
				} else r.skip(extra);
				codes.push_back(code);
				opts.push_back({code, (int32_t)((i << 16) | (uint32_t)t), 0, desc, loc});
			}
			return codes;
		};
		size_t s0 = opts.size(); read_list(0, 6);  size_t s1 = opts.size(); // normal summon
		read_list(1, 6);  size_t s2 = opts.size();                         // special summon
		read_list(2, 3);  size_t s3 = opts.size();                         // reposition
		read_list(3, 6);  size_t s4 = opts.size();                         // set monster
		read_list(4, 6);  size_t s5 = opts.size();                         // set spell/trap
		read_list(5, 15); size_t s6 = opts.size();                         // activate
		uint8_t bp = r.get<uint8_t>();
		uint8_t ep = r.get<uint8_t>();
		if (!r.ok) return i32(ep ? 7 : 6);

		bool can_attack_well = false;
		for (auto& m : b.mine)
			if (m.present && (m.pos & POS_ATTACK) && (b.their_count == 0 || m.atk > b.their_max_atk + brain.attack_margin)) can_attack_well = true;

		for (size_t i = s0; i < s1; i++) { // normal summon: stronger monsters first
			int32_t atk = base_atk(opts[i].code);
			opts[i].w = 6 + atk / 500.0;
			if (g_summon_effect.count(opts[i].code)) opts[i].w += 2;
		}
		for (size_t i = s1; i < s2; i++) opts[i].w = 9 + body(opts[i].code) / 1000.0; // prefer stronger special summons
		for (size_t i = s2; i < s3; i++) { // reposition: to attack if it can win fights
			opts[i].w = 0.2;
			for (auto& m : b.mine)
				if (m.present && m.code == opts[i].code && !(m.pos & POS_ATTACK) && m.atk > b.their_max_atk && m.atk >= 1500)
					opts[i].w = 4;
		}
		for (size_t i = s3; i < s4; i++) { // set weak monsters, summon strong ones
			int32_t atk = base_atk(opts[i].code);
			opts[i].w = (atk < brain.set_below_atk || atk < b.their_max_atk) ? 6 : 1;
			if (g_summon_effect.count(opts[i].code)) opts[i].w = 0.5; // its effect needs a face-up summon
		}
		for (size_t i = s4; i < s5; i++) {             // set spells/traps
			opts[i].w = 3;
			const Card* ci = card_info(opts[i].code);
			bool spell = ci && (ci->data.type & TYPE_SPELL) && !(ci->data.type & (TYPE_QUICKPLAY | TYPE_FIELD));
			for (size_t k = s5; k < s6 && spell; k++)
				if (opts[k].code == opts[i].code) { opts[i].w = 0.3; break; } // could just activate it
		}
		for (size_t i = s5; i < s6; i++) {
			int used = activations[opts[i].code];
			opts[i].w = 8.0 / (1 + 3 * used); // repeated use of the same card gets less likely
			if (target_missing(v, me, opts[i].code, opts[i].desc)) opts[i].w = 0; // nothing to aim at: never
			if (take_floats && opts[i].loc == LOCATION_MZONE && g_trades_own.count(opts[i].code) && count_cards(v.duel, me, LOCATION_ONFIELD) <= 1) opts[i].w = 0; // it would have to destroy itself
		}
		// Summoning a monster whose summon forces a harmful targeting effect (Caius: "If this card is Tribute
		// Summoned: target 1 card; banish it") when only our own cards could be hit: hold it back.
		for (size_t i = s0; i < s1; i++) {
			auto it = g_targets.find(opts[i].code);
			if (it != g_targets.end() && it->second.summon_trigger && it->second.aim > 0 && target_missing(v, me, opts[i].code, 0)) opts[i].w *= 0.1;
		}
		for (size_t i = s0; i < s6; i++) if (i < s2 || i >= s3) opts[i].w *= brain.card(opts[i].code).play;
		// Ritual Summons. The spell first, as soon as it works; it is never set (it only does something in our Main Phase
		// and would sit there to be destroyed). Ritual Monsters are not discarded for their effect while they complete a summon.
		if (rules & R_RITUAL) {
			std::vector<uint32_t> hand = query_codes(v.duel, me, LOCATION_HAND);
			RitualPool q = ritual_pool(v, me);
			double now = ritual_value(hand, q);
			for (size_t i = s4; i < s5; i++) if (is_ritual(opts[i].code, TYPE_SPELL)) opts[i].w = 0;
			for (size_t i = s5; i < s6; i++) {
				if (is_ritual(opts[i].code, TYPE_SPELL) && opts[i].loc != LOCATION_GRAVE)
					opts[i].w = (now == 0 || now >= 1300 ? 13 : 0.3) * brain.card(opts[i].code).play;
				if (is_ritual(opts[i].code, TYPE_MONSTER) && opts[i].loc == LOCATION_HAND && now > 0) {
					std::vector<uint32_t> rest = hand;
					auto at = std::find(rest.begin(), rest.end(), opts[i].code);
					if (at != rest.end()) rest.erase(at);
					if (ritual_value(rest, q) < now) opts[i].w *= 0.03;
				}
				if (is_ritual(opts[i].code, TYPE_MONSTER) && opts[i].loc == LOCATION_HAND) {  // protection (Gungnir): an answer, not for our own turn
					auto t = g_targets.find(opts[i].code);
					if (t != g_targets.end() && t->second.aim < 0 && t->second.zone == 1) opts[i].w *= 0.02;
				}
			}
		}
		// Tributing monsters from hand or field to draw (Nekroz of Valkyrus): only with something cheap to give up.
		if (rules & R_TRADE)
			for (size_t i = s5; i < s6; i++) {
				if (opts[i].loc != LOCATION_MZONE || !g_tribute_draw.count(opts[i].code)) continue;
				bool cheap = false;
				for (uint32_t h : query_codes(v.duel, me, LOCATION_HAND)) cheap |= h && is_monster(h);
				for (auto& m : b.mine) cheap |= m.present && m.atk <= 1500 && m.code != opts[i].code;
				if (!cheap) opts[i].w = 0;
			}
		if (rules & R_NOBLUFF)
			for (size_t i = s4; i < s5; i++) {
				const Card* ci = card_info(opts[i].code);
				if (ci && (ci->data.type & TYPE_SPELL) && !(ci->data.type & (TYPE_QUICKPLAY | TYPE_FIELD | TYPE_CONTINUOUS | TYPE_EQUIP))) opts[i].w = 0;
			}
		// Pendulum: set up two scales, then Pendulum Summon (many monsters at once).
		{
			static const bool off = std::getenv("YGOSIM_NO_PEND") != nullptr; // for measuring: the old behaviour
			std::vector<uint32_t> hand = query_codes(v.duel, me, LOCATION_HAND);
			std::vector<uint32_t> st = query_codes(v.duel, me, LOCATION_SZONE);
			std::vector<int> scales;  // scales already in our Pendulum Zones
			for (size_t z = 0; z < st.size(); z++) if (st[z] && is_pendulum(st[z]) && (z == 0 || z == 4 || z >= 6)) scales.push_back(pend_scale(st[z]));
			auto summonable_between = [&](int lo, int hi) {  // monsters in hand a Pendulum Summon could bring out
				int n = 0;
				for (uint32_t h : hand) if (h && is_monster(h) && card_level(h) > lo && card_level(h) < hi) n++;
				return n;
			};
			for (size_t i = 0; i < opts.size() && !off; i++) {
				bool pend = is_pendulum(opts[i].code);
				if (i >= s1 && i < s2 && opts[i].loc == LOCATION_SZONE) opts[i].w = 30;  // the Pendulum Summon itself
				if (i >= s5 && i < s6 && pend && opts[i].loc == LOCATION_HAND && scales.size() < 2) {
					// placing a scale: good when it makes a pair with room for monsters from our hand
					int sc = pend_scale(opts[i].code), best = 0;
					std::vector<int> others = scales;
					if (scales.empty()) for (uint32_t h : hand) if (h && h != opts[i].code && is_pendulum(h)) others.push_back(pend_scale(h));
					for (int o : others) best = std::max(best, summonable_between(std::min(sc, o), std::max(sc, o)));
					opts[i].w = best > 0 ? 14 + best : scales.empty() ? 2 : 4;
				}
				// don't Normal Summon / set a Pendulum monster that should be a scale
				if (i < s1 || (i >= s3 && i < s4)) {
					if (!pend || scales.size() >= 2) continue;
					int pendulums_in_hand = 0;
					for (uint32_t h : hand) if (h && is_pendulum(h)) pendulums_in_hand++;
					if (pendulums_in_hand + (int)scales.size() >= 2) opts[i].w *= 0.2;
				}
			}
		}
		// Board wipes: only when the opponent's monsters are worth more than ours.
		{
			int32_t mine = 0, theirs = 0;
			for (auto& m : b.mine) if (m.present) mine += std::max(m.atk, 1000);
			for (auto& m : b.theirs) if (m.present) theirs += (m.pos & POS_FACEUP) ? std::max(m.atk, 1000) : 1500;
			for (size_t i = s5; i < s6; i++)
				if (g_board_wipes.count(opts[i].code) && theirs <= mine) opts[i].w *= 0.03;
		}
		// With a good attack available, attack first and set Spells/Traps afterwards (Main Phase 2).
		if (bp && can_attack_well && v.turn > 1)
			for (size_t i = s4; i < s5; i++) opts[i].w *= 0.1;
		// Monsters first: some only leave the hand while we control no Spells/Traps (Burning Abyss).
		for (size_t k = s5; k < s6; k++)
				if (opts[k].loc == LOCATION_HAND && opts[k].w > 0 && is_monster(opts[k].code) && !is_pendulum(opts[k].code)) {
					for (size_t i = s4; i < s5; i++) opts[i].w *= 0.1;
					break;
				}
		// Scrap Factory, Supply Squad: on the field before any of our monsters is destroyed.
			for (size_t i = s5; i < s6; i++)
				if (g_play_first.count(opts[i].code) && opts[i].loc != LOCATION_MZONE && opts[i].w > 0 && !activations[opts[i].code])
					opts[i].w = 20 * std::min(1.0, brain.card(opts[i].code).play);
		// Tribute Summon: not when the tributed monster is about as good.
			for (size_t i = s0; i < s1; i++) {
				int lv = card_level(opts[i].code), need = lv >= 7 ? 2 : lv >= 5 ? 1 : 0;
				std::vector<int32_t> own;
				for (auto& m : b.mine) if (m.present) own.push_back(std::max(body(m.code), m.atk));
				if (!need || (int)own.size() < need) continue;
				std::sort(own.begin(), own.end());
				if (own[(size_t)need - 1] + 300 > body(opts[i].code)) opts[i].w *= 0.05;
			}
		// Naturia Bamboo Shoot: a priority with a small "Naturia" monster to tribute, a waste without one.
		if (take_floats) {
			bool fodder = false, there = false;
			for (auto& m : b.mine) if (m.present) { there |= m.code == kBambooShoot; fodder |= m.code != kBambooShoot && is_naturia(m.code) && body(m.code) < 2200; }
			for (size_t i = s0; i < s1; i++) if (opts[i].code == kBambooShoot) opts[i].w = (fodder && !there ? 14 : 0.02) * brain.card(kBambooShoot).play;
			for (size_t i = s3; i < s4; i++) if (opts[i].code == kBambooShoot) opts[i].w = 0.01;
		}
		if (rules & R_DISCARD) {
			// Monsters that pay when discarded (Dark World): use the cards that discard them, with one of them in hand.
			bool plays_them = false, gain = false, grapha = false, fodder = false, body_there = false;
			if (v.deck_cards[me]) for (uint32_t c : *v.deck_cards[me]) plays_them |= g_discard_gain.count(c) > 0;
			if (plays_them) {
				uint32_t arch = 0;
				for (uint32_t h : query_codes(v.duel, me, LOCATION_HAND)) gain |= g_discard_gain.count(h) > 0;
				for (uint32_t g : query_codes(v.duel, me, LOCATION_GRAVE)) {
					if (g_revives.count(g) && g_discard_gain.count(g)) { grapha = true; arch = g; }
					else if (const Card* c = card_info(g)) fodder |= (c->data.type & TYPE_MONSTER) && c->data.race == 0x8;
				}
				for (auto& m : b.mine) body_there |= m.present && arch && m.code != arch && same_archetype(arch, m.code);
				std::set<uint32_t> field;  // our Spells/Traps on the field
				for (uint32_t c : query_codes(v.duel, me, LOCATION_SZONE)) if (c) field.insert(c);
				for (size_t i = s4; i < s6; i++) {
					const Card* c = card_info(opts[i].code);
					bool fld = c && (c->data.type & TYPE_FIELD), from_hand = i < s5 || opts[i].loc == LOCATION_HAND;
					if (fld && from_hand) { opts[i].w = field.count(opts[i].code) ? 0.05 : i >= s5 ? 17 * brain.card(opts[i].code).play : 0.05; continue; }
					if (i < s5 || !g_discarders.count(opts[i].code)) continue;
					opts[i].w = gain && opts[i].w > 0 && !activations[opts[i].code] ? 15 * brain.card(opts[i].code).play : opts[i].w * 0.3;
					if (fld && grapha && !fodder) opts[i].w *= 0.1;  // The Gates would have to banish Grapha
				}
				// Grapha waits in the GY: any other monster of its archetype on the field brings it back.
				if (grapha && !body_there)
					for (size_t i = s0; i < s1; i++) if (same_archetype(arch, opts[i].code) && card_level(opts[i].code) <= 4) opts[i].w += 6;
			}
		}
		// "You cannot Special Summon the turn you activate this": only once no Special Summon is on offer.
		if (s2 > s1)
			for (size_t i = s5; i < s6; i++) if (g_locks_special.count(opts[i].code)) opts[i].w *= 0.05;

		// Combo book: "A before B" rules, then follow a remembered line of strong play.
		int book_pick = -1;
		static const bool book_off = std::getenv("YGOSIM_NO_BOOK") != nullptr;
		if (book && !book_off && v.turn_player == me) {
			size_t n_main = opts.size();
			for (size_t i = 0; i < n_main; i++)
				for (size_t j = 0; j < n_main; j++)
					if (i != j && opts[i].code != opts[j].code && opts[i].w > 0 && book->before.count({opts[i].code, opts[j].code})) opts[j].w *= 0.3;
			auto type_of = [&](size_t i) { return (int)(opts[i].value & 0xffff); };
			auto find_step = [&](const Book::Step& st) -> int {
				for (size_t i = 0; i < n_main; i++)
					if (type_of(i) == st.t && opts[i].code == st.code && (st.t != 5 || !st.desc || opts[i].desc == st.desc) &&
					    (!st.loc || !opts[i].loc || st.loc == opts[i].loc) && opts[i].w > 0) return (int)i;
				return -1;
			};
			if (line >= 0) {
				book_pick = line_pos < book->lines[(size_t)line].steps.size() ? find_step(book->lines[(size_t)line].steps[line_pos]) : -1;
				if (book_pick < 0) {
					static const bool dbg2 = std::getenv("YGOSIM_BOOK_DEBUG") != nullptr;
					if (dbg2 && line_pos < book->lines[(size_t)line].steps.size()) {
						auto& st = book->lines[(size_t)line].steps[line_pos];
						fprintf(stderr, "  break: wanted t%d %s desc %llu loc %d; offered:", st.t, card_name(st.code).c_str(), (unsigned long long)st.desc, st.loc);
						for (size_t i = 0; i < n_main; i++) fprintf(stderr, " [t%d %s %llu loc %d w%.1f]", type_of(i), card_name(opts[i].code).c_str(), (unsigned long long)opts[i].desc, opts[i].loc, opts[i].w);
						fprintf(stderr, "\n");
					}
					line = -1;  // the line can't go on: back to the rules
				}
			}
			if (line < 0 && actions_this_turn == 0) {  // lines are whole turns: start them at the beginning
				std::map<uint32_t, std::set<uint32_t>> where;  // location -> our cards there
				for (uint32_t loc : {LOCATION_HAND, LOCATION_MZONE, LOCATION_SZONE, LOCATION_EXTRA, LOCATION_GRAVE})
					for (uint32_t c : query_codes(v.duel, me, loc)) if (c) where[loc].insert(c);
				// Each step's card must be where the step found it: on the field (or put there by an earlier step of
				// the line), in hand or Extra Deck. One card in hand may be missing: the line may search it.
				auto feasible = [&](const Book::Line& L) {
					std::set<uint32_t> placed;
					int missing = 0;
					bool searched = false;
					for (auto& st : L.steps) {
						bool ok;
						if (st.loc & (LOCATION_MZONE | LOCATION_SZONE)) ok = where[st.loc].count(st.code) || placed.count(st.code);
						else if (st.loc == LOCATION_HAND || st.loc == LOCATION_EXTRA) ok = where[st.loc].count(st.code) > 0;
						else ok = true;
						if (!ok && (st.loc & (LOCATION_MZONE | LOCATION_SZONE))) return false;
						if (!ok && (!searched || ++missing > 1)) return false;  // only a card an earlier activation may have searched
						if (st.t <= 5) placed.insert(st.code);
						if (st.t == 5 && g_searchers.count(st.code)) searched = true;
					}
					return true;
				};
				double best_score = -1e9;
				for (size_t L = 0; L < book->lines.size(); L++) {
					if (lines_done.count((int)L) || !feasible(book->lines[L])) continue;
					int k = find_step(book->lines[L].steps[0]);
					if (k >= 0 && book->lines[L].score > best_score) { best_score = book->lines[L].score; line = (int)L; book_pick = k; }
				}
				if (line >= 0) { line_pos = 0; lines_done.insert(line); }
			}
			if (book_pick >= 0) opts[(size_t)book_pick].w = 60;
			static const bool dbg = std::getenv("YGOSIM_BOOK_DEBUG") != nullptr;
			if (dbg) fprintf(stderr, "turn %d: line %d step %zu -> option %d (%s)\n", v.turn, line, line_pos, book_pick, book_pick >= 0 ? card_name(opts[(size_t)book_pick].code).c_str() : "-");
		}

		// Done playing? Move on.
		double phase_w = (idle_decisions > 25) ? 1000 : 0.6;
		if (bp && v.turn > 1) opts.push_back({0, 6, (can_attack_well ? phase_w * 3 : phase_w) * brain.battle_eagerness});
		if (ep) opts.push_back({0, 7, phase_w * (bp && can_attack_well ? 0.1 : 1)});
		if (opts.empty()) return i32(7);

		// Mostly greedy, some variety.
		size_t best = 0;
		if (chance(0.92)) {
			for (size_t i = 1; i < opts.size(); i++) if (opts[i].w > opts[best].w) best = i;
		} else {
			double tot = 0;
			for (auto& o : opts) tot += o.w;
			double x = std::uniform_real_distribution<double>(0, tot)(rng);
			for (best = 0; best + 1 < opts.size(); best++) { if (opts[best].w <= 0) continue; x -= opts[best].w; if (x <= 0) break; }
			while (best < opts.size() && opts[best].w <= 0) best++;
			if (best >= opts.size()) return i32(ep ? 7 : 6);
		}
		if (book_pick >= 0) {   // a remembered line is followed, not explored around
			best = (size_t)book_pick;
			static const bool force = std::getenv("YGOSIM_BOOK_FORCE") != nullptr;   // test: the network follows the line too
			if (force) sure = true;
		}
		if (best < s6) actions_this_turn++;
		if (rules & R_DISCARD) {  // discard engine with something to discard; a body that brings Grapha back
			if (best >= s5 && best < s6 && opts[best].w > 10 && g_discarders.count(opts[best].code) && brain.card(opts[best].code).play > 0.3) sure = true;
			if (best < s1 && opts[best].w > 11 && g_discard_gain.count(opts[best].code)) sure = true;
		}
		naturia_tribute = take_floats && best < s1 && opts[best].code == kBambooShoot;
		if (best >= s5 && best < s6) activations[opts[best].code]++;
		if (best >= s1 && best < s2 && opts[best].loc == LOCATION_SZONE) pendulum_summoning = true;
		if (line >= 0) { if ((int)best == book_pick) line_pos++; else line = -1; }
		return i32(opts[best].value);
	}

	std::vector<uint8_t> battle(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		Board b = board(v, me);
		uint32_t c = r.get<uint32_t>();
		std::vector<uint32_t> act_codes;
		std::vector<uint64_t> act_descs;
		for (uint32_t i = 0; i < c && r.ok; i++) { act_codes.push_back(r.get<uint32_t>()); r.skip(6); act_descs.push_back(r.get<uint64_t>()); r.skip(1); }
		uint32_t a = r.get<uint32_t>();
		struct Atk { uint32_t idx; uint32_t code; uint8_t seq; bool direct; };
		std::vector<Atk> attackers;
		for (uint32_t i = 0; i < a && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			r.get<uint8_t>();
			r.get<uint8_t>();
			uint8_t seq = r.get<uint8_t>();
			uint8_t direct = r.get<uint8_t>();
			attackers.push_back({i, code, seq, direct != 0});
		}
		uint8_t m2 = r.get<uint8_t>();
		uint8_t ep = r.get<uint8_t>();
		if (!r.ok) return i32(ep ? 3 : 2);

		// Weakest thing standing in the way.
		int32_t weakest = INT32_MAX;
		for (auto& t : b.theirs) if (t.present) weakest = std::min(weakest, battle_wall(t));

		int best = -1;
		int32_t best_atk = -1;
		for (size_t i = 0; i < attackers.size(); i++) {
			int32_t atk = (attackers[i].seq < b.mine.size()) ? b.mine[attackers[i].seq].atk : base_atk(attackers[i].code);
			bool good = attackers[i].direct || b.their_count == 0 || atk > weakest + brain.attack_margin;
			if (good && atk > best_atk) { best = (int)i; best_atk = atk; }
		}
		if (best >= 0) {
			choosing_attack_target = true;
			attacker_atk = best_atk;
			return i32((int32_t)((attackers[best].idx << 16) | 1u));
		}
		if (c > 0 && chance(0.3)) {
			uint32_t i = rnd(c);
			if (!target_missing(v, me, act_codes[i], act_descs[i])) {
				activations[act_codes[i]]++;
				return i32((int32_t)(i << 16));
			}
		}
		if (m2) return i32(2);
		if (ep) return i32(3);
		return respond_random(MSG_SELECT_BATTLECMD, p, n, 0);
	}

	// A targeting card with nothing on the side it should hit (e.g. Fiendish Chain when the opponent has no
	// monster: the only target would be our own). Activating it then is a misplay.
	// desc: the effect being offered. Only effects that target count: by their name ("destroy target",
	// "return to hand"...) or, without a name, when the card's first sentence (its activation) targets.
	// Side to aim at right now. Two-sided cards (Forbidden Lance): protect our monster when answering the
	// opponent's card, otherwise weaken theirs. `answering` = the link before ours is the opponent's.
	int aim_now(uint32_t code, bool answering) const {
		int a = brain.aim(code);
		if (a != 0 || brain.card(code).aim != 9) return a;
		static const bool off = std::getenv("YGOSIM_NO_AIM") != nullptr;
		auto it = g_targets.find(code);
		if (off || it == g_targets.end() || !it->second.dual) return 0;
		return answering ? -1 : 1;
	}

	bool target_missing(const GameView& v, uint8_t me, uint32_t code, uint64_t desc) const {
		int a = aim_now(code, !v.chain.empty() && v.chain.back() != me);
		if (a == 0) return false;
		auto it = g_targets.find(code);
		TargetInfo ti = it == g_targets.end() ? TargetInfo{} : it->second;
		std::string es = effect_string(desc);
		auto has = [&](const char* w) { return es.find(w) != std::string::npos; };
		if (!es.empty()) {
			bool targets = has("target") || (a > 0 ? (has("destroy") || has("return") || has("banish") || has("negate") || has("change") || has("control") || has("send"))
			                                      : (has("special summon") || has("equip") || has("gain") || has("protect")));
			if (!targets) return false;
		} else if (!ti.first) {
			return false;
		}
		uint8_t side = (uint8_t)(a > 0 ? 1 - me : me);
		switch (ti.zone) {
		case 1:
			if (!ti.faceup) return count_cards(v.duel, side, LOCATION_MZONE) == 0;
			for (auto& m : query_monsters(v.duel, side)) if (m.present && (m.pos & POS_FACEUP)) return false;
			return true;
		case 2: return count_cards(v.duel, side, LOCATION_SZONE) == 0;
		case 4: return count_cards(v.duel, side, LOCATION_GRAVE) == 0;
		default: return count_cards(v.duel, side, LOCATION_ONFIELD) == 0;
		}
	}

	std::vector<uint8_t> chain(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		r.get<uint8_t>();
		uint8_t forced = r.get<uint8_t>();
		r.skip(8);
		uint32_t cnt = r.get<uint32_t>();
		if (!r.ok || cnt == 0) return i32(-1);
		// each entry: code u32, loc_info, description u64, client mode u8
		std::vector<uint32_t> codes;
		std::vector<uint64_t> descs;
		std::vector<uint8_t> locs;
		for (uint32_t i = 0; i < cnt && r.ok; i++) { codes.push_back(r.get<uint32_t>()); locs.push_back(read_loc(r).loc); descs.push_back(r.get<uint64_t>()); r.skip(1); }
		// Free gains when something of ours was destroyed or sent to the GY: take them, one after the other.
		if (r.ok && take_floats) {
			int free_gain = -1;
			double gain = -1;
			for (uint32_t i = 0; i < cnt; i++) {
				bool spell = !is_monster(codes[i]);
				if (!g_floats.count(codes[i]) || !(spell ? (locs[i] & LOCATION_SZONE) : (locs[i] & (LOCATION_GRAVE | LOCATION_REMOVED)))) continue;
				if (spell && !(card_info(codes[i]) && (card_info(codes[i])->data.type & (TYPE_CONTINUOUS | TYPE_FIELD)))) continue;
				double w = brain.card(codes[i]).chain;
				if (w > 0.1 && w > gain && !target_missing(v, me, codes[i], descs[i])) { gain = w; free_gain = (int)i; }
			}
			if (free_gain >= 0 && chance(0.98)) return i32(free_gain);
		}
		uint32_t best = rnd(cnt);
		double best_v = -1;
		bool own_action = take_floats && (v.chain.empty() ? v.summoned_by == me : v.chain.back() == me);
		int own_minus_theirs = 0;
		if (own_action) {
			Board b = board(v, me);
			for (auto& m : b.mine) own_minus_theirs += m.present;
			own_minus_theirs -= b.their_count;
		}
		if (r.ok) {
			for (uint32_t i = 0; i < cnt; i++) {
				double cv = brain.card(codes[i]).chain + 0.01 * rnd(100);
				if (target_missing(v, me, codes[i], descs[i])) cv = forced ? 0.001 : -1;  // nothing to aim at
				if (own_action && !forced && (negates_summon(codes[i]) || (codes[i] == kTorrential && own_minus_theirs >= 0))) cv = -1;
				if ((rules & R_RITUAL) && !forced && locs[i] == LOCATION_HAND && is_ritual(codes[i], TYPE_MONSTER) &&
				    !(!v.chain.empty() && v.chain.back() != me) && !(v.attack_declared && v.turn_player != me)) cv = -1;  // protection from hand (Gungnir): only as an answer
				if (cv > best_v) { best_v = cv; best = i; }
			}
		} else best_v = 1;
		if (forced) return i32((int32_t)best);
		if (best_v < 0) return i32(-1);
		double pr;
		bool opp_has_cards = false;
		for (auto& c : query_monsters(v.duel, (uint8_t)(1 - me))) opp_has_cards |= c.present;
		if (!opp_has_cards) opp_has_cards = count_cards(v.duel, (uint8_t)(1 - me), LOCATION_SZONE) > 0;
		if (!v.chain.empty() && v.chain.back() != me) pr = brain.chain_vs_opponent;   // answer the opponent
		else if (!v.chain.empty()) pr = (rules & R_STACK) && !is_monster(codes[best]) ? 0 : brain.chain_on_own * 0.2;                    // rarely stack on our own chain
		else if (v.summoned_by == 1 - me) pr = brain.chain_vs_summon;               // the opponent just summoned
		else if (v.turn_player != me && v.attack_declared) pr = brain.chain_vs_attack; // opponent attacks
		else if (v.turn_player != me) pr = brain.chain_opp_turn;
		else pr = brain.chain_own_turn;
		if (!opp_has_cards && v.chain.empty()) pr *= 0.1;                            // nothing to hit
		return chance(pr * std::max(0.0, best_v)) ? i32((int32_t)best) : i32(-1);
	}

	// Cards chosen one at a time, then "finish" (Pendulum Summon, some materials and costs).
	std::vector<uint8_t> select_unselect(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		uint8_t fin = r.get<uint8_t>(), canc = r.get<uint8_t>();
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>();
		uint32_t cnt = r.get<uint32_t>();
		std::vector<std::pair<uint32_t, Loc>> sel;
		for (uint32_t i = 0; i < cnt && r.ok; i++) { uint32_t code = r.get<uint32_t>(); sel.push_back({code, read_loc(r)}); }
		uint32_t chosen = r.get<uint32_t>();
		(void)mn;
		if (!r.ok) return respond_random(MSG_SELECT_UNSELECT_CARD, p, n, 0);
		uint64_t hint = v.hint[me];
		bool take_all = pendulum_summoning || hint_gain(hint);
		if (sel.empty() || chosen >= mx || (fin && !take_all)) {
			pendulum_summoning = false;
			if (fin || canc) return i32(-1);
		}
		if (sel.empty()) return respond_random(MSG_SELECT_UNSELECT_CARD, p, n, 0);
		// strongest for gains, weakest of ours for costs
		size_t best = 0;
		for (size_t i = 1; i < sel.size(); i++) {
			double a = base_atk(sel[i].first) + brain.card(sel[i].first).pick, b0 = base_atk(sel[best].first) + brain.card(sel[best].first).pick;
			if (is_cost(hint) ? a < b0 : a > b0) best = i;
		}
		std::vector<uint8_t> b(8);
		int32_t one = 1, idx = (int32_t)best;
		std::memcpy(&b[0], &one, 4);
		std::memcpy(&b[4], &idx, 4);
		return b;
	}

	std::vector<uint8_t> select_card(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		r.get<uint8_t>();
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), cnt = r.get<uint32_t>();
		struct C { uint32_t i, code; Loc l; };
		std::vector<C> cs;
		for (uint32_t i = 0; i < cnt && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			Loc l = read_loc(r);
			cs.push_back({i, code, l});
		}
		bool attack_target = choosing_attack_target;
		choosing_attack_target = false;
		bool pend_summon = pendulum_summoning;
		pendulum_summoning = false;
		if (!r.ok || cs.empty()) return respond_random(MSG_SELECT_CARD, p, n, 0);
		uint64_t hint = v.hint[me];
		if (mx > cnt) mx = cnt;
		if (mn > mx) mn = mx;

		bool any_theirs = false, all_theirs = true;
		for (auto& c : cs) { bool t = c.l.con != me; any_theirs |= t; all_theirs &= t; }
		Board b = board(v, me);
		auto cur_atk = [&](const C& c) -> int32_t {
			if (c.l.loc == LOCATION_MZONE && c.l.con != me && c.l.seq < b.theirs.size() && b.theirs[c.l.seq].present)
				return battle_wall(b.theirs[c.l.seq]);
			if (c.l.loc == LOCATION_MZONE && c.l.con == me && c.l.seq < b.mine.size() && b.mine[c.l.seq].present)
				return b.mine[c.l.seq].atk;
			return base_atk(c.code);
		};

		std::vector<uint32_t> order(cs.size());
		std::iota(order.begin(), order.end(), 0u);
		std::shuffle(order.begin(), order.end(), rng);
		if (attack_target && all_theirs) {
			// Strongest monster we can still beat, otherwise the weakest one.
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
				int32_t ax = cur_atk(cs[x]), ay = cur_atk(cs[y]);
				bool bx = ax < attacker_atk, by = ay < attacker_atk;
				if (bx != by) return bx;
				return bx ? ax > ay : ax < ay;
			});
			return cards_resp({cs[order[0]].i});
		}
		// Searching: what does our hand need?
		std::vector<double> bonus;
		if ((rules & (R_RITUAL | R_DUPLICATE)) && !any_theirs && (hint == H_ATOHAND || hint == H_SPSUMMON)) {
			std::vector<uint32_t> hand = query_codes(v.duel, me, LOCATION_HAND);
			RitualPool q = ritual_pool(v, me);
			for (auto& c : cs) {
				if (hint == H_ATOHAND) bonus.push_back(search_bonus(c.code, hand, q));
				else bonus.push_back((rules & R_RITUAL) && (rit(c.code) & RIT_FULL) && !q.opp_full ? -1500 : 0);
			}
		}
		auto value = [&](const C& c) -> double {
			const CardBrain& cb = brain.card(c.code);
			double base = is_monster(c.code) ? cur_atk(c) : 1200;  // spells/traps: middling value
			return base + cb.pick + (c.i < bonus.size() ? bonus[c.i] : 0);
		};
		// The effect being activated says which side to hit when the selection's purpose is unclear
		// (e.g. "select a face-up card" for Fiendish Chain).
		int aim = (v.acting_code && v.acting_player == me && !is_cost(hint) && !hint_gain(hint) && !hint_harmful(hint) && !attack_target)
			? aim_now(v.acting_code, v.chain.size() >= 2 && v.chain[v.chain.size() - 2] != me) : 0;
		if (aim > 0) hint = H_DESTROY;  // treat as harmful: the opponent's cards first
		if (aim < 0) {
			// Helpful to the chosen cards: our own best ones.
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
				bool ox = cs[x].l.con == me, oy = cs[y].l.con == me;
				if (ox != oy) return ox;
				return value(cs[x]) > value(cs[y]);
			});
			order.resize(std::max<uint32_t>(mn, 1u) > mx ? mx : std::max<uint32_t>(mn, 1u));
			return cards_resp(order);
		}
		if (hint_harmful(hint) && !any_theirs) {
			// Something bad happens to the chosen cards and only ours are offered:
			// choose none if allowed, otherwise the least valuable ones.
			if (mn == 0) return cards_resp({});
			auto price = [&](const C& c) {  // monsters that pay when destroyed are the cheapest
				double x = value(c) + brain.card(c.code).keep;
				if ((rules & R_DISCARD) && c.l.loc == LOCATION_GRAVE && g_revives.count(c.code)) x += 5000;  // Grapha comes back from there
				if (take_floats && c.l.loc == LOCATION_MZONE && is_monster(c.code) && g_floats.count(c.code)) x -= 1500;
				return x;
			};
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) { return price(cs[x]) < price(cs[y]); });
			if ((rules & R_DISCARD) && cs[order.back()].l.loc == LOCATION_GRAVE && g_revives.count(cs[order.back()].code) && !g_revives.count(cs[order[0]].code)) sure = true;
			order.resize(mn);
			return cards_resp(order);
		}
		if (is_cost(hint) || (hint == H_TOGRAVE && !any_theirs)) {
			// Paying with our own cards: the least valuable, as few as allowed.
			if ((rules & R_DISCARD) && v.acting_code && !any_theirs && (hint == H_DISCARD || hint == H_TOGRAVE)) {
				// Discarded by an effect: monsters that pay for it first, the biggest effects (Grapha, then those that summon themselves) in front.
				auto price = [&](const C& c) {
					double x = value(c) + brain.card(c.code).keep;
					if (c.l.loc == LOCATION_HAND && g_discard_gain.count(c.code))
						x = -3000 + brain.card(c.code).keep - (target_missing(v, me, c.code, 0) ? 0 : base_atk(c.code));
					return x;
				};
				std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) { return price(cs[x]) < price(cs[y]); });
				order.resize(std::max<uint32_t>(mn, 1u) > mx ? mx : std::max<uint32_t>(mn, 1u));
				sure = cs[order[0]].l.loc == LOCATION_HAND && g_discard_gain.count(cs[order[0]].code) > 0;
				return cards_resp(order);
			}
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
				bool tx = cs[x].l.con != me, ty = cs[y].l.con != me;
				if (tx != ty) return ty;  // our cards first (opponent's are rarely offered for costs)
				if ((rules & R_TRADE) && hint == H_RELEASE && cs[x].l.loc != cs[y].l.loc) {  // a monster in hand before a strong one on the field
					double px = value(cs[x]) + brain.card(cs[x].code).keep + (cs[x].l.loc == LOCATION_MZONE && cur_atk(cs[x]) > 1500 ? 1500 : 0);
					double py = value(cs[y]) + brain.card(cs[y].code).keep + (cs[y].l.loc == LOCATION_MZONE && cur_atk(cs[y]) > 1500 ? 1500 : 0);
					if (cs[x].l.loc != LOCATION_EXTRA && cs[y].l.loc != LOCATION_EXTRA) return px < py;
				}
				if ((rules & R_RELEASE) && hint == H_RELEASE) {  // Extra Deck monsters cost nothing; there, a higher Level brings out more
					bool ex = cs[x].l.loc == LOCATION_EXTRA, ey = cs[y].l.loc == LOCATION_EXTRA;
					if (ex != ey) return ex;
					if (ex && card_level(cs[x].code) != card_level(cs[y].code)) return card_level(cs[x].code) > card_level(cs[y].code);
				}
				return value(cs[x]) + brain.card(cs[x].code).keep < value(cs[y]) + brain.card(cs[y].code).keep;
			});
			order.resize(std::max<uint32_t>(mn, 1u) > mx ? mx : std::max<uint32_t>(mn, 1u));
			return cards_resp(order);
		}
		if (pend_summon && hint == H_SPSUMMON) {
			// Pendulum Summon: as many monsters as allowed, strongest first
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) { return value(cs[x]) > value(cs[y]); });
			order.resize(mx);
			return cards_resp(order);
		}
		if (hint_gain(hint)) {
			// Gaining cards (search, revive, special summon): the most valuable, ours or theirs.
			if ((rules & R_DISCARD) && hint == H_ATOHAND && !any_theirs) {
				// First copy of the one that destroys and comes back (Grapha), if it is neither in hand nor in the GY.
				bool have = false;
				for (uint32_t z : {LOCATION_HAND, LOCATION_GRAVE, LOCATION_MZONE}) for (uint32_t c : query_codes(v.duel, me, z)) have |= g_revives.count(c) && g_discard_gain.count(c);
				if (!have) for (auto& c : cs) if (g_revives.count(c.code) && g_discard_gain.count(c.code)) { sure = true; std::vector<uint32_t> one_{c.i}; return cards_resp(one_); }
			}
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) { return value(cs[x]) > value(cs[y]); });
			order.resize(std::max<uint32_t>(mn, 1u) > mx ? mx : std::max<uint32_t>(mn, 1u));
			return cards_resp(order);
		}
		if (any_theirs) {
			// Effects that touch the opponent: hit their strongest cards, as many as allowed.
			std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
				bool tx = cs[x].l.con != me, ty = cs[y].l.con != me;
				if (tx != ty) return tx;
				return cur_atk(cs[x]) > cur_atk(cs[y]);
			});
			uint32_t theirs = 0;
			for (auto& c : cs) theirs += c.l.con != me;
			uint32_t k = std::max(mn, std::min(mx, theirs));
			order.resize(k);
			return cards_resp(order);
		}
		// Only our own cards: costs and searches. Pay as little as possible;
		// when cards leave the field, give up the weakest; from deck or hand take the strongest.
		bool on_field = cs[0].l.loc & (LOCATION_MZONE | LOCATION_SZONE);
		std::stable_sort(order.begin(), order.end(), [&](uint32_t x, uint32_t y) {
			const CardBrain &bx = brain.card(cs[x].code), &by = brain.card(cs[y].code);
			if (on_field) return cur_atk(cs[x]) + bx.keep < cur_atk(cs[y]) + by.keep;
			return cur_atk(cs[x]) + bx.pick > cur_atk(cs[y]) + by.pick;
		});
		order.resize(std::max<uint32_t>(mn, 1u) > mx ? mx : std::max<uint32_t>(mn, 1u));
		return cards_resp(order);
	}

	std::vector<uint8_t> tribute(const uint8_t* p, size_t n) {
		Rd r(p, n);
		r.get<uint8_t>();
		r.get<uint8_t>();
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), cnt = r.get<uint32_t>();
		struct T { uint32_t i, code; int rp; };
		std::vector<T> ts;
		for (uint32_t i = 0; i < cnt && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			r.skip(6);
			int rp = r.get<uint8_t>();
			ts.push_back({i, code, rp});
		}
		if (!r.ok) return respond_random(MSG_SELECT_TRIBUTE, p, n, 0);
		auto price = [&](const T& t) {
			double x = base_atk(t.code) + brain.card(t.code).keep;
			if (take_floats && g_floats.count(t.code)) x -= 1500;      // pays when sent to the GY (Naturia Cliff)
			if (naturia_tribute && !is_naturia(t.code)) x += 10000;
			return x;
		};
		std::stable_sort(ts.begin(), ts.end(), [&](const T& a, const T& b) { return price(a) < price(b); });
		naturia_tribute = false;
		std::vector<uint32_t> out;
		int sum = 0;
		for (auto& t : ts) {
			if (sum >= (int)mn || out.size() >= mx) break;
			out.push_back(t.i);
			sum += t.rp;
		}
		return cards_resp(out);
	}

	std::vector<uint8_t> position(const uint8_t* p, size_t n, const GameView& v) {
		Rd r(p, n);
		uint8_t me = r.get<uint8_t>();
		uint32_t code = r.get<uint32_t>();
		uint8_t pos = r.get<uint8_t>();
		Board b = board(v, me);
		int32_t atk = base_atk(code);
		// Dante: attack position when it can raise its ATK and attack this turn
		auto pump = g_pump.find(code);
		if (pump != g_pump.end() && v.turn_player == me && v.turn > 1 && v.phase == PHASE_MAIN1 && (pos & POS_FACEUP_ATTACK)
		    && atk + pump->second > b.their_max_atk) return i32(POS_FACEUP_ATTACK);
		bool attack = atk >= brain.set_below_atk && atk >= b.their_max_atk;
		if (attack && (pos & POS_FACEUP_ATTACK)) return i32(POS_FACEUP_ATTACK);
		if (!attack && (pos & POS_FACEUP_DEFENSE)) return i32(POS_FACEUP_DEFENSE);
		if (!attack && (pos & POS_FACEDOWN_DEFENSE)) return i32(POS_FACEDOWN_DEFENSE);
		for (uint8_t f : {POS_FACEUP_ATTACK, POS_FACEUP_DEFENSE, POS_FACEDOWN_DEFENSE, POS_FACEDOWN_ATTACK})
			if (pos & f) return i32(f);
		return i32(POS_FACEUP_ATTACK);
	}
};

inline std::unique_ptr<Agent> make_agent(const std::string& kind, uint64_t seed, const Brain* brain = nullptr) {
	if (kind == "heuristic") return std::make_unique<HeuristicAgent>(seed, brain ? *brain : Brain());
	if (kind.rfind("heuristic-r", 0) == 0) {  // only some of the newer rules, to measure them
		auto a = std::make_unique<HeuristicAgent>(seed, brain ? *brain : Brain());
		a->rules = (unsigned)std::atoi(kind.c_str() + 11);
		return a;
	}
	if (kind == "heuristic-nofloat") {
		auto a = std::make_unique<HeuristicAgent>(seed, brain ? *brain : Brain());
		a->take_floats = false;
		return a;
	}
	if (kind == "heuristic-v1") return std::make_unique<HeuristicV1Agent>(seed, brain ? *brain : Brain());
	if (kind == "random") return std::make_unique<Agent>(seed);
	return nullptr;
}

} // namespace ygosim
