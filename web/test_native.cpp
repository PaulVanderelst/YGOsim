// Native test of the browser engine: plays full duels through ygs_start / ygs_step / ygs_auto,
// with cards read from cards.cdb and scripts from disk (what the page does over the network).
// Build: g++ -std=c++17 -O2 -I<core> web/test_native.cpp -L<core build> -locgcore -lsqlite3
#include "web.cpp"
#include <sqlite3.h>
#include <fstream>
#include <sstream>

static sqlite3* db;
static std::string scripts_root;
int js_card(uint32_t code, int32_t* out) {
	sqlite3_stmt* st;
	sqlite3_prepare_v2(db, "select alias, setcode, type, atk, def, level, race, attribute from datas where id=?", -1, &st, nullptr);
	sqlite3_bind_int64(st, 1, code);
	int ok = 0;
	if (sqlite3_step(st) == SQLITE_ROW) {
		out[0] = (int32_t)sqlite3_column_int64(st, 0);
		uint64_t sc = (uint64_t)sqlite3_column_int64(st, 1);
		for (int i = 0; i < 4; i++) out[1 + i] = (int32_t)((sc >> (16 * i)) & 0xffff);
		out[5] = (int32_t)sqlite3_column_int64(st, 2);
		out[6] = (int32_t)sqlite3_column_int64(st, 3);
		out[7] = (int32_t)sqlite3_column_int64(st, 4);
		out[8] = (int32_t)sqlite3_column_int64(st, 5);
		out[9] = (int32_t)sqlite3_column_int64(st, 6);
		out[10] = (int32_t)sqlite3_column_int64(st, 7);
		out[11] = 0;
		ok = 1;
	}
	sqlite3_finalize(st);
	return ok;
}
char* js_script(const char* name) {
	for (const char* dir : {"", "official/", "unofficial/"}) {
		std::ifstream f(scripts_root + "/" + dir + name, std::ios::binary);
		if (!f) continue;
		std::stringstream ss; ss << f.rdbuf();
		return strdup(ss.str().c_str());
	}
	return nullptr;
}
char* js_effect_string(uint32_t code, uint32_t idx) {
	if (idx >= 16) return nullptr;
	sqlite3_stmt* st;
	std::string q = "select str" + std::to_string(idx + 1) + " from texts where id=?";
	sqlite3_prepare_v2(db, q.c_str(), -1, &st, nullptr);
	sqlite3_bind_int64(st, 1, code);
	char* out = nullptr;
	if (sqlite3_step(st) == SQLITE_ROW && sqlite3_column_text(st, 0)) out = strdup((const char*)sqlite3_column_text(st, 0));
	sqlite3_finalize(st);
	return out;
}
static int log_count = 0;
void js_log(const char* s) { if (log_count++ < 10) fprintf(stderr, "%s\n", s); }

static std::string ydk(const char* path, bool extra) {
	std::ifstream f(path); std::string line, out; bool in_extra = false, side = false;
	while (std::getline(f, line)) {
		if (line == "#extra") { in_extra = true; continue; }
		if (line == "!side") { side = true; continue; }
		if (line.empty() || line[0] == '#' || side) continue;
		if (in_extra == extra) out += (out.empty() ? "" : ",") + line;
	}
	return out;
}

int main(int argc, char** argv) {
	sqlite3_open(argv[1], &db);
	scripts_root = argv[2];
	int games = argc > 5 ? atoi(argv[5]) : 3;
	int wins[3] = {0, 0, 0};
	for (int g = 0; g < games; g++) {
		std::string cfg = std::to_string(1000 + g) + "\n" + std::to_string((unsigned long long)DUEL_MODE_MR3) + "\n" + std::to_string(g % 2) + "\n" +
			ydk(argv[3], false) + "\n" + ydk(argv[3], true) + "\n" + ydk(argv[4], false) + "\n" + ydk(argv[4], true) + "\nBRAIN\ng battle_eagerness 2\n";
		int rc = ygs_start(cfg.c_str());
		if (rc) { printf("start failed %d\n", rc); return 1; }
		int steps = 0, questions = 0;
		std::string last;
		for (; steps < 5000; steps++) {
			std::string out = ygs_step();
			if (steps == 0 && g == 0) printf("first step: %.300s...\n", out.c_str());
			if (out.find("\"winner\":-1") == std::string::npos) { last = out; break; }
			if (out.find("\"q\":null") != std::string::npos) { printf("stalled without question\n"); return 1; }
			questions++;
			ygs_auto(); // the helper answers for the "human"
		}
		auto w = last.find("\"winner\":");
		int win = atoi(last.c_str() + w + 9);
		wins[win > 1 ? 2 : win]++;
		printf("game %d: human = player %d, %d questions to the human, winner %d, last board %zu bytes\n", g, g % 2, questions, win, last.size());
	}
	printf("wins p0 %d p1 %d draws %d\n", wins[0], wins[1], wins[2]);
	return 0;
}
