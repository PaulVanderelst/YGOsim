// Sets up one duel with the real engine and prints the first messages.
// Usage: smoke <cdb_dir> <scripts_dir> <deck0.ydk> <deck1.ydk>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <map>
#include <random>
#include <sstream>
#include <string>
#include <vector>
#include <sqlite3.h>
#include "ocgapi.h"
#include "ocgapi_constants.h"

namespace fs = std::filesystem;

struct Card {
	OCG_CardData data;
	std::vector<uint16_t> setcodes;
};

static std::map<uint32_t, Card> g_cards;
static std::map<std::string, std::string> g_scripts; // file name -> full path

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
	}
	sqlite3_finalize(st);
	sqlite3_close(db);
}

static void index_scripts(const std::string& root) {
	for (auto& e : fs::directory_iterator(root)) {
		if (e.is_regular_file() && e.path().extension() == ".lua")
			g_scripts.emplace(e.path().filename().string(), e.path().string());
	}
	for (const char* sub : {"official", "unofficial"}) {
		fs::path dir = fs::path(root) / sub;
		if (!fs::exists(dir)) continue;
		for (auto& e : fs::recursive_directory_iterator(dir)) {
			if (e.is_regular_file() && e.path().extension() == ".lua")
				g_scripts.emplace(e.path().filename().string(), e.path().string());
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
	auto it = g_scripts.find(base);
	if (it == g_scripts.end()) return false;
	std::ifstream f(it->second, std::ios::binary);
	std::stringstream ss;
	ss << f.rdbuf();
	std::string s = ss.str();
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
	if (count++ < 40) printf("[core log type %d] %s\n", type, s);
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
	int zone = 0; // 0 main, 1 extra, 2 side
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

static void hex(const uint8_t* p, uint32_t n) {
	printf("    ");
	for (uint32_t i = 0; i < n; i++) printf("%02x ", p[i]);
	printf("\n");
}

static void dump_messages(const uint8_t* buf, uint32_t len) {
	uint32_t pos = 0;
	while (pos + 5 <= len) {
		uint32_t mlen;
		std::memcpy(&mlen, buf + pos, 4);
		if (mlen == 0 || pos + 4 + mlen > len) {
			printf("  FRAMING MISMATCH at byte %u (length field %u, total %u)\n", pos, mlen, len);
			hex(buf + pos, std::min<uint32_t>(64, len - pos));
			return;
		}
		bool last = (pos + 4 + mlen >= len);
		printf("  message type=%u length=%u\n", buf[pos + 4], mlen);
		hex(buf + pos + 4, std::min<uint32_t>(last ? 600 : 40, mlen));
		pos += 4 + mlen;
	}
}

static uint64_t splitmix(uint64_t& x) {
	uint64_t z = (x += 0x9e3779b97f4a7c15ULL);
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
	z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
	return z ^ (z >> 31);
}

int main(int argc, char** argv) {
	if (argc < 5) {
		fprintf(stderr, "usage: smoke <cdb_dir> <scripts_dir> <deck0.ydk> <deck1.ydk>\n");
		return 2;
	}
	load_cards(std::string(argv[1]) + "/cards.cdb");
	index_scripts(argv[2]);
	printf("cards loaded: %zu, script files indexed: %zu\n", g_cards.size(), g_scripts.size());
	int major = 0, minor = 0;
	OCG_GetVersion(&major, &minor);
	printf("engine API version %d.%d\n", major, minor);

	Deck decks[2] = {read_ydk(argv[3]), read_ydk(argv[4])};
	uint64_t seed = 12345;

	OCG_DuelOptions opts;
	std::memset(&opts, 0, sizeof(opts));
	for (int i = 0; i < 4; i++) opts.seed[i] = splitmix(seed);
	opts.flags = DUEL_MODE_MR3;
	opts.team1 = {8000, 5, 1};
	opts.team2 = {8000, 5, 1};
	opts.cardReader = card_reader;
	opts.scriptReader = script_reader;
	opts.logHandler = log_handler;
	opts.cardReaderDone = card_reader_done;

	OCG_Duel duel = nullptr;
	int status = OCG_CreateDuel(&duel, &opts);
	printf("create duel status: %d\n", status);
	if (status != OCG_DUEL_CREATION_SUCCESS) return 1;

	for (const char* s : {"constant.lua", "utility.lua"})
		printf("load %s: %s\n", s, load_script(duel, s) ? "ok" : "FAILED");

	std::mt19937_64 rng(seed);
	for (int p = 0; p < 2; p++) {
		std::shuffle(decks[p].main.begin(), decks[p].main.end(), rng);
		for (uint32_t code : decks[p].main) {
			OCG_NewCardInfo info = {};
			info.team = (uint8_t)p;
			info.duelist = 0;
			info.code = code;
			info.con = (uint8_t)p;
			info.loc = LOCATION_DECK;
			info.seq = 0;
			info.pos = POS_FACEDOWN_DEFENSE;
			OCG_DuelNewCard(duel, &info);
		}
		for (uint32_t code : decks[p].extra) {
			OCG_NewCardInfo info = {};
			info.team = (uint8_t)p;
			info.duelist = 0;
			info.code = code;
			info.con = (uint8_t)p;
			info.loc = LOCATION_EXTRA;
			info.seq = 0;
			info.pos = POS_FACEDOWN_DEFENSE;
			OCG_DuelNewCard(duel, &info);
		}
	}
	OCG_StartDuel(duel);
	printf("duel started\n");

	for (int step = 0; step < 200; step++) {
		int st = OCG_DuelProcess(duel);
		uint32_t len = 0;
		uint8_t* buf = (uint8_t*)OCG_DuelGetMessage(duel, &len);
		printf("process #%d: status=%d, message bytes=%u\n", step, st, len);
		if (buf && len) dump_messages(buf, len);
		if (st == OCG_DUEL_STATUS_END || st == OCG_DUEL_STATUS_AWAITING) break;
	}
	OCG_DestroyDuel(duel);
	return 0;
}
