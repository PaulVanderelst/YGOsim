// Page callbacks for native builds of web/web.cpp (tests, replays): card data from cards.cdb, scripts from disk.
#pragma once
#include <sqlite3.h>
#include <fstream>
#include <sstream>
#include <cstring>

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

