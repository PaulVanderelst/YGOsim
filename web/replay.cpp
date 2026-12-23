// Replays a duel played on the Play page (results/duels/<id>.json) move by move, natively, and prints what
// happened: every event with card names and every answer given to the engine (yours and the computer's).
// The engine is deterministic for a seed, so the same answers give the same duel; if the replay goes
// differently from what the page showed, the page and the engine disagreed.
// Also shows both hands at every main phase decision and what could be chained at each chance.
// (Duels saved before 23 Dec 2026, 10:00 were shuffled with another function and do not replay natively.)
// Build: g++ -std=c++17 -O2 -I<core> web/replay.cpp -L<core build> -locgcore -lsqlite3
// Run:   replay <cdb dir> <scripts dir> duel.json
#include "web.cpp"
#include "native_stubs.h"
#include <nlohmann/json.hpp>

static std::string cname(uint32_t code) {
	if (!code) return "a hidden card";
	sqlite3_stmt* st;
	sqlite3_prepare_v2(db, "select name from texts where id=?", -1, &st, nullptr);
	sqlite3_bind_int64(st, 1, code);
	std::string n = std::to_string(code);
	if (sqlite3_step(st) == SQLITE_ROW) n = (const char*)sqlite3_column_text(st, 0);
	sqlite3_finalize(st);
	return n;
}
static const char* locname(int l) {
	switch (l) { case 1: return "Deck"; case 2: return "hand"; case 4: return "Monster Zone"; case 8: return "Spell/Trap Zone";
	case 0x10: return "GY"; case 0x20: return "banished"; case 0x40: return "Extra Deck"; case 0x80: return "material"; }
	return "?";
}

static void print_events(const std::string& events, int human) {
	nlohmann::json ev = nlohmann::json::parse("[" + events + "]");
	auto who = [&](int p) { return std::string(p == human ? "YOU" : "AI "); };
	for (auto& e : ev) {
		std::string t = e.value("t", "");
		int p = e.value("p", -1);
		uint32_t c = e.contains("c") && e["c"].is_number() ? e["c"].get<uint32_t>() : 0;
		if (t == "turn") printf("\n=== turn %d (%s)\n", e["n"].get<int>(), p == human ? "you" : "computer");
		else if (t == "phase") printf("  -- phase %d\n", e["ph"].get<int>());
		else if (t == "summon" || t == "spsummon" || t == "flip" || t == "set")
			printf("  %s %s %s\n", who(p).c_str(), t == "summon" ? "Normal Summons" : t == "spsummon" ? "Special Summons" : t == "flip" ? "Flip Summons" : "sets", cname(c).c_str());
		else if (t == "chain") printf("  %s activates %s\n", who(p).c_str(), cname(c).c_str());
		else if (t == "target") { printf("     targets:"); for (auto& x : e["x"]) printf(" [player %d %s #%d]", x[0].get<int>(), locname(x[1].get<int>()), x[2].get<int>()); printf("\n"); }
		else if (t == "attack") printf("  %s attacks (zone %d -> %d)\n", who(p).c_str(), e["from"].get<int>(), e["to"].get<int>());
		else if (t == "damage" || t == "cost" || t == "recover") printf("  %s %s %d\n", who(p).c_str(), t == "damage" ? "takes damage" : t == "cost" ? "pays" : "gains", e["v"].get<int>());
		else if (t == "move") printf("  %s's %s: %s -> %s\n", who(p).c_str(), cname(c).c_str(), locname(e["from"].get<int>()), locname(e["to"].get<int>()));
		else if (t == "draw") { printf("  %s draws", who(p).c_str()); for (auto& x : e["c"]) printf(" %s;", cname(x.get<uint32_t>()).c_str()); printf("\n"); }
		else if (t == "win") printf("\n*** winner: %s (reason %d)\n", e["p"].get<int>() == human ? "you" : e["p"].get<int>() == 2 ? "draw" : "computer", e["r"].get<int>());
	}
}

static std::vector<uint8_t> unhex(const std::string& h) {
	std::vector<uint8_t> v;
	for (size_t i = 0; i + 1 < h.size(); i += 2) v.push_back((uint8_t)std::stoul(h.substr(i, 2), nullptr, 16));
	return v;
}

int main(int argc, char** argv) {
	if (argc < 4) { fprintf(stderr, "usage: replay <cdb dir> <scripts dir> duel.json\n"); return 2; }
	sqlite3_open((std::string(argv[1]) + "/cards.cdb").c_str(), &db);
	scripts_root = argv[2];
	nlohmann::json d = nlohmann::json::parse(std::ifstream(argv[3]));
	auto& c = d["cfg"];
	auto list = [&](const char* k) { std::string s; for (auto& x : c[k]) s += (s.empty() ? "" : ",") + std::to_string(x.get<uint32_t>()); return s; };
	int human = c["human"].get<int>();
	std::string cfg = std::to_string(c["seed"].get<uint64_t>()) + "\n" + std::to_string(c["flags"].get<uint64_t>()) + "\n" + std::to_string(human) + "\n" +
		list("main0") + "\n" + list("extra0") + "\n" + list("main1") + "\n" + list("extra1") + "\nBRAIN\n";
	if (ygs_start(cfg.c_str())) { fprintf(stderr, "could not start the duel\n"); return 1; }
	std::vector<std::string> resps = d["resps"].get<std::vector<std::string>>();
	printf("%s (you) vs %s (computer), seed %llu, %zu answers recorded\n", d.value("me", "?").c_str(), d.value("ai", "?").c_str(),
		(unsigned long long)c["seed"].get<uint64_t>(), resps.size());
	size_t ri = 0;
	for (long iter = 0; iter < 200000; iter++) {
		int st = OCG_DuelProcess(G.duel);
		uint32_t len = 0;
		const uint8_t* buf = (const uint8_t*)OCG_DuelGetMessage(G.duel, &len);
		uint32_t pos = 0;
		uint8_t lt = 0;
		std::vector<uint8_t> req;
		G.events.clear();
		while (buf && pos + 5 <= len) {
			uint32_t m;
			std::memcpy(&m, buf + pos, 4);
			if (m == 0 || pos + 4 + m > len) break;
			uint8_t t = buf[pos + 4];
			handle_message(t, buf + pos + 5, m - 1);
			lt = t;
			req.assign(buf + pos + 5, buf + pos + 4 + m);
			pos += 4 + m;
		}
		print_events(G.events, human);
		if (G.winner >= 0 || st == OCG_DUEL_STATUS_END) break;
		if (st == OCG_DUEL_STATUS_AWAITING) {
			if (ri >= resps.size()) { printf("\n(the recording ends here: %zu answers used)\n", ri); break; }
			std::vector<uint8_t> r = unhex(resps[ri++]);
			int who = req.empty() ? -1 : (req[0] & 1);
			std::string what;
			int32_t v = 0;
			if (r.size() >= 4) std::memcpy(&v, r.data(), 4);
			if (lt == MSG_SELECT_IDLECMD || lt == MSG_SELECT_CHAIN) {
				if (lt == MSG_SELECT_IDLECMD) {
				printf("     [%s hand:", who == human ? "you" : "AI");
				OCG_QueryInfo q{}; q.flags = QUERY_CODE; q.con = (uint8_t)who; q.loc = LOCATION_HAND; q.seq=0; q.overlay_seq=0;
				for (uint32_t i = 0; i < OCG_DuelQueryCount(G.duel, (uint8_t)who, LOCATION_HAND); i++) { q.seq = i; uint32_t l2=0; auto* b=(const uint8_t*)OCG_DuelQuery(G.duel,&l2,&q); uint32_t cc=0; if(b&&l2>=10) std::memcpy(&cc,b+6,4); printf(" %s;", cname(cc).c_str()); }
				printf("]\n"); }
				if (lt == MSG_SELECT_CHAIN) { Rd rr(req.data(), req.size()); rr.skip(3+8); uint32_t n=rr.get<uint32_t>(); if(n){ printf("     [%s could chain:", who==human?"you":"AI"); for(uint32_t i=0;i<n&&rr.ok;i++){ uint32_t cc=rr.get<uint32_t>(); rr.skip(10+8+1); printf(" %s;",cname(cc).c_str()); } printf("]\n"); } }
			}
			if (lt == MSG_SELECT_IDLECMD) {
				IdleStep s = idle_step(req.data(), req.size(), v);
				static const char* names[] = {"Normal Summon", "Special Summon", "change position of", "set", "set", "activate", "go to Battle Phase", "end turn", "shuffle hand"};
				what = std::string(s.t >= 0 && s.t <= 8 ? names[s.t] : "?") + (s.code ? " " + cname(s.code) : "");
			} else if (lt == MSG_SELECT_CHAIN) what = v < 0 ? "no chain" : "chain option " + std::to_string(v) + " (" + cname(option_card(lt, req.data(), req.size(), r)) + ")";
			else if (lt == MSG_RETRY) what = "(the engine refused the previous answer)";
			else what = "answer to question type " + std::to_string(lt) + ": " + hex(r);
			printf("     > %s: %s\n", who == human ? "you" : "AI", what.c_str());
			OCG_DuelSetResponse(G.duel, r.data(), (uint32_t)r.size());
		}
	}
	if (ri < resps.size()) printf("\n!! %zu recorded answers were not used: the replay ended earlier than the duel on the page\n", resps.size() - ri);
	return 0;
}
