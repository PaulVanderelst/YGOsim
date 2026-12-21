// Plays N duels between two decks with a random-legal agent and writes a result file.
// Usage: run <cdb_dir> <scripts_dir> <deckA.ydk> <deckB.ydk> <games> <seed> <out.json>
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <map>
#include <numeric>
#include <random>
#include <sstream>
#include <string>
#include <vector>
#include <sqlite3.h>
#include "ocgapi.h"
#include "ocgapi_constants.h"

namespace fs = std::filesystem;

// ---------------------------------------------------------------- card data
struct Card {
	OCG_CardData data;
	std::vector<uint16_t> setcodes;
};

static std::map<uint32_t, Card> g_cards;
static std::vector<uint32_t> g_codes; // cards that can be declared (Mind Crush etc.)
static std::map<std::string, std::string> g_script_paths;
static std::map<std::string, std::string> g_script_text;

static void load_cards(const std::string& path) {
	sqlite3* db = nullptr;
	if (sqlite3_open_v2(path.c_str(), &db, SQLITE_OPEN_READONLY, nullptr) != SQLITE_OK) {
		fprintf(stderr, "cannot open %s\n", path.c_str());
		exit(2);
	}
	sqlite3_stmt* st = nullptr;
	sqlite3_prepare_v2(db,
		"select id, alias, setcode, type, atk, def, level, race, attribute from datas",
		-1, &st, nullptr);
	while (sqlite3_step(st) == SQLITE_ROW) {
		uint32_t id = (uint32_t)sqlite3_column_int64(st, 0);
		Card& c = g_cards[id];
		std::memset(&c.data, 0, sizeof(c.data));
		c.data.code = id;
		c.data.alias = (uint32_t)sqlite3_column_int64(st, 1);
		uint64_t sc = (uint64_t)sqlite3_column_int64(st, 2);
		for (int i = 0; i < 4; i++) {
			uint16_t v = (uint16_t)((sc >> (16 * i)) & 0xffff);
			if (v) c.setcodes.push_back(v);
		}
		c.setcodes.push_back(0);
		c.data.setcodes = c.setcodes.data();
		c.data.type = (uint32_t)sqlite3_column_int64(st, 3);
		c.data.attack = (int32_t)sqlite3_column_int64(st, 4);
		c.data.defense = (int32_t)sqlite3_column_int64(st, 5);
		uint32_t lv = (uint32_t)sqlite3_column_int64(st, 6);
		c.data.level = lv & 0xff;
		c.data.lscale = (lv >> 24) & 0xff;
		c.data.rscale = (lv >> 16) & 0xff;
		c.data.race = (uint64_t)sqlite3_column_int64(st, 7);
		c.data.attribute = (uint32_t)sqlite3_column_int64(st, 8);
		if (c.data.type & TYPE_LINK) {
			c.data.link_marker = (uint32_t)c.data.defense;
			c.data.defense = 0;
		}
		if (!c.data.alias && !(c.data.type & TYPE_TOKEN)) g_codes.push_back(id);
	}
	sqlite3_finalize(st);
	sqlite3_close(db);
}

static void index_scripts(const std::string& root) {
	for (auto& e : fs::directory_iterator(root)) {
		if (e.is_regular_file() && e.path().extension() == ".lua")
			g_script_paths.emplace(e.path().filename().string(), e.path().string());
	}
	for (const char* sub : {"official", "unofficial"}) {
		fs::path dir = fs::path(root) / sub;
		if (!fs::exists(dir)) continue;
		for (auto& e : fs::recursive_directory_iterator(dir)) {
			if (e.is_regular_file() && e.path().extension() == ".lua")
				g_script_paths.emplace(e.path().filename().string(), e.path().string());
		}
	}
}

static void card_reader(void*, uint32_t code, OCG_CardData* data) {
	static uint16_t zero = 0;
	auto it = g_cards.find(code);
	if (it == g_cards.end()) {
		std::memset(data, 0, sizeof(*data));
		data->code = code;
		data->setcodes = &zero;
		return;
	}
	*data = it->second.data;
}

static void card_reader_done(void*, OCG_CardData*) {}

static bool load_script(OCG_Duel duel, const std::string& base) {
	auto cached = g_script_text.find(base);
	if (cached == g_script_text.end()) {
		auto it = g_script_paths.find(base);
		if (it == g_script_paths.end()) return false;
		std::ifstream f(it->second, std::ios::binary);
		std::stringstream ss;
		ss << f.rdbuf();
		cached = g_script_text.emplace(base, ss.str()).first;
	}
	const std::string& s = cached->second;
	return OCG_LoadScript(duel, s.data(), (uint32_t)s.size(), base.c_str()) != 0;
}

static int script_reader(void*, OCG_Duel duel, const char* name) {
	std::string n(name);
	auto p = n.find_last_of("/\\");
	if (p != std::string::npos) n = n.substr(p + 1);
	return load_script(duel, n) ? 1 : 0;
}

static void log_handler(void*, const char* s, int type) {
	static int count = 0;
	if (count++ < 20) fprintf(stderr, "[core log type %d] %s\n", type, s);
}

struct Deck {
	std::vector<uint32_t> main, extra;
};

static Deck read_ydk(const std::string& path) {
	Deck d;
	std::ifstream f(path);
	if (!f) {
		fprintf(stderr, "cannot open deck %s\n", path.c_str());
		exit(2);
	}
	std::string line;
	int zone = 0;
	while (std::getline(f, line)) {
		if (!line.empty() && line.back() == '\r') line.pop_back();
		if (line.empty()) continue;
		if (line == "#main") { zone = 0; continue; }
		if (line == "#extra") { zone = 1; continue; }
		if (line == "!side") { zone = 2; continue; }
		if (line[0] == '#') continue;
		uint32_t code = (uint32_t)std::stoul(line);
		if (zone == 0) d.main.push_back(code);
		else if (zone == 1) d.extra.push_back(code);
	}
	return d;
}

// ---------------------------------------------------------------- byte helpers
struct Rd {
	const uint8_t* p;
	size_t n;
	size_t i = 0;
	bool ok = true;
	Rd(const uint8_t* p_, size_t n_) : p(p_), n(n_) {}
	template<class T> T get() {
		T v{};
		if (i + sizeof(T) > n) { ok = false; i = n; return v; }
		std::memcpy(&v, p + i, sizeof(T));
		i += sizeof(T);
		return v;
	}
	void skip(size_t k) {
		if (i + k > n) { ok = false; i = n; }
		else i += k;
	}
};

static std::vector<uint8_t> i32(int32_t v) {
	std::vector<uint8_t> b(4);
	std::memcpy(b.data(), &v, 4);
	return b;
}

// response format for card selections: [int32 type=1][uint32 count][uint16 index...]
static std::vector<uint8_t> cards_resp(const std::vector<uint32_t>& idx) {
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
static bool sum_check1(const std::vector<int32_t>& o, int size, int index, int32_t acc) {
	if (acc == 0 || index == size) return false;
	int32_t o1 = o[index] & 0xffff;
	int32_t o2 = o[index] >> 16;
	if (index == size - 1) return acc == o1 || acc == o2;
	return (acc > o1 && sum_check1(o, size, index + 1, acc - o1)) ||
	       (o2 > 0 && acc > o2 && sum_check1(o, size, index + 1, acc - o2));
}

static bool sum_valid(uint8_t mode, int32_t acc, uint32_t mn, uint32_t mx,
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

// ---------------------------------------------------------------- the agent
struct Act {
	int32_t value;
	int w;
};

struct Agent {
	std::mt19937_64 rng;
	explicit Agent(uint64_t s) : rng(s) {}
	uint32_t rnd(uint32_t n) { return n ? (uint32_t)(rng() % n) : 0; }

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

	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt) {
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

// ---------------------------------------------------------------- one duel
static uint64_t splitmix(uint64_t& x) {
	uint64_t z = (x += 0x9e3779b97f4a7c15ULL);
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
	z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
	return z ^ (z >> 31);
}

struct GameResult {
	int winner = -2; // 0 or 1 = that player won, -1 = draw, -2 = unknown, -3 = turn limit
	int turns = 0;
	bool error = false;
	std::string err;
};

static const int TURN_LIMIT = 60;

static GameResult play_game(const Deck& d0, const Deck& d1, uint64_t seed) {
	GameResult res;
	Agent agent(seed * 7919 + 13);
	uint64_t s = seed;

	OCG_DuelOptions opts;
	std::memset(&opts, 0, sizeof(opts));
	for (int i = 0; i < 4; i++) opts.seed[i] = splitmix(s);
	opts.flags = DUEL_MODE_MR3;
	opts.team1 = {8000, 5, 1};
	opts.team2 = {8000, 5, 1};
	opts.cardReader = card_reader;
	opts.scriptReader = script_reader;
	opts.logHandler = log_handler;
	opts.cardReaderDone = card_reader_done;

	OCG_Duel duel = nullptr;
	if (OCG_CreateDuel(&duel, &opts) != OCG_DUEL_CREATION_SUCCESS) {
		res.error = true;
		res.err = "duel creation failed";
		return res;
	}
	load_script(duel, "constant.lua");
	load_script(duel, "utility.lua");

	std::mt19937_64 rng(seed);
	const Deck* decks[2] = {&d0, &d1};
	for (int p = 0; p < 2; p++) {
		std::vector<uint32_t> mainDeck = decks[p]->main;
		std::shuffle(mainDeck.begin(), mainDeck.end(), rng);
		for (int z = 0; z < 2; z++) {
			const std::vector<uint32_t>& list = (z == 0) ? mainDeck : decks[p]->extra;
			for (uint32_t code : list) {
				OCG_NewCardInfo info = {};
				info.team = (uint8_t)p;
				info.duelist = 0;
				info.code = code;
				info.con = (uint8_t)p;
				info.loc = (z == 0) ? LOCATION_DECK : LOCATION_EXTRA;
				info.seq = 0;
				info.pos = POS_FACEDOWN_DEFENSE;
				OCG_DuelNewCard(duel, &info);
			}
		}
	}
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
		const uint8_t* lp = nullptr;
		size_t ll = 0;
		while (buf && pos + 5 <= len) {
			uint32_t m;
			std::memcpy(&m, buf + pos, 4);
			if (m == 0 || pos + 4 + m > len) break;
			uint8_t t = buf[pos + 4];
			const uint8_t* pl = buf + pos + 5;
			size_t pln = m - 1;
			if (t == MSG_WIN && pln >= 1) res.winner = pl[0] > 1 ? -1 : pl[0];
			else if (t == MSG_NEW_TURN) res.turns++;
			lt = t;
			lp = pl;
			ll = pln;
			pos += 4 + m;
		}
		if (st == OCG_DUEL_STATUS_END) break;
		if (res.turns > TURN_LIMIT) { res.winner = -3; break; }
		if (st == OCG_DUEL_STATUS_AWAITING) {
			if (lt == MSG_RETRY) {
				attempts++;
			} else {
				attempts = 0;
				last_type = lt;
				last_req.assign(lp, lp + ll);
			}
			if (attempts > 60) {
				res.error = true;
				res.err = "too many invalid responses to message type " + std::to_string(last_type);
				break;
			}
			std::vector<uint8_t> resp = agent.respond(last_type, last_req.data(), last_req.size(), attempts);
			if (resp.empty() && last_type != MSG_SELECT_PLACE && last_type != MSG_SELECT_DISFIELD &&
			    last_type != MSG_SELECT_COUNTER) {
				res.error = true;
				res.err = "unsupported message type " + std::to_string(last_type);
				break;
			}
			OCG_DuelSetResponse(duel, resp.data(), (uint32_t)resp.size());
		}
	}
	if (res.winner == -2 && !res.error) res.winner = -3;
	OCG_DestroyDuel(duel);
	return res;
}

// ---------------------------------------------------------------- many duels
static std::string base_name(const std::string& path) {
	auto s = path.find_last_of('/');
	std::string n = (s == std::string::npos) ? path : path.substr(s + 1);
	auto d = n.rfind('.');
	return d == std::string::npos ? n : n.substr(0, d);
}

int main(int argc, char** argv) {
	if (argc < 8) {
		fprintf(stderr, "usage: run <cdb_dir> <scripts_dir> <deckA.ydk> <deckB.ydk> <games> <seed> <out.json>\n");
		return 2;
	}
	load_cards(std::string(argv[1]) + "/cards.cdb");
	index_scripts(argv[2]);
	Deck A = read_ydk(argv[3]), B = read_ydk(argv[4]);
	int games = std::atoi(argv[5]);
	uint64_t base_seed = std::strtoull(argv[6], nullptr, 10);
	std::string out_path = argv[7];
	printf("cards: %zu, scripts: %zu, games: %d\n", g_cards.size(), g_script_paths.size(), games);

	int winsA = 0, winsB = 0, draws = 0, timeouts = 0, errors = 0;
	int a_first_games = 0, a_first_wins = 0, a_second_games = 0, a_second_wins = 0;
	long total_turns = 0;
	int shown_errors = 0;
	auto t0 = std::chrono::steady_clock::now();

	for (int g = 0; g < games; g++) {
		bool a_first = (g % 2 == 0);
		GameResult res = play_game(a_first ? A : B, a_first ? B : A, base_seed * 1000003ULL + (uint64_t)g);
		if (res.error) {
			errors++;
			if (shown_errors++ < 5) printf("game %d error: %s\n", g, res.err.c_str());
			continue;
		}
		(a_first ? a_first_games : a_second_games)++;
		total_turns += res.turns;
		if (res.winner == -3) { timeouts++; draws++; }
		else if (res.winner == -1) draws++;
		else {
			bool a_wins = (res.winner == 0) ? a_first : !a_first;
			if (a_wins) { winsA++; (a_first ? a_first_wins : a_second_wins)++; }
			else winsB++;
		}
		if ((g + 1) % 10 == 0) printf("... %d games played\n", g + 1);
	}

	double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
	int played = games - errors;
	FILE* f = std::fopen(out_path.c_str(), "w");
	if (f) {
		fprintf(f,
			"{\n"
			"  \"deck_a\": \"%s\",\n  \"deck_b\": \"%s\",\n"
			"  \"games_requested\": %d,\n  \"games_played\": %d,\n"
			"  \"wins_a\": %d,\n  \"wins_b\": %d,\n  \"draws\": %d,\n"
			"  \"turn_limit_draws\": %d,\n  \"errors\": %d,\n"
			"  \"a_first_games\": %d,\n  \"a_first_wins\": %d,\n"
			"  \"a_second_games\": %d,\n  \"a_second_wins\": %d,\n"
			"  \"avg_turns\": %.1f,\n"
			"  \"rules\": \"MR3\",\n  \"agent\": \"random-v0\",\n  \"engine_api\": \"11.0\",\n"
			"  \"seed\": %llu,\n  \"seconds\": %.1f\n}\n",
			base_name(argv[3]).c_str(), base_name(argv[4]).c_str(), games, played,
			winsA, winsB, draws, timeouts, errors,
			a_first_games, a_first_wins, a_second_games, a_second_wins,
			played ? (double)total_turns / played : 0.0,
			(unsigned long long)base_seed, secs);
		std::fclose(f);
	}
	printf("done: A wins %d, B wins %d, draws %d (turn limit %d), errors %d, %.1f s (%.2f games/s)\n",
		winsA, winsB, draws, timeouts, errors, secs, secs > 0 ? games / secs : 0.0);
	return 0;
}
