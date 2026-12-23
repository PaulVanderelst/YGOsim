// Native test of the browser engine: plays full duels through ygs_start / ygs_step / ygs_auto,
// with cards read from cards.cdb and scripts from disk (what the page does over the network).
// Build: g++ -std=c++17 -O2 -I<core> web/test_native.cpp -L<core build> -locgcore -lsqlite3
#include "web.cpp"

#include "native_stubs.h"
#include <nlohmann/json.hpp>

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
	if (const char* np = std::getenv("YGOSIM_NET")) { std::ifstream f(np, std::ios::binary); std::string s((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>()); printf("network loaded: %d\n", ygs_net((const uint8_t*)s.data(), (int)s.size())); }
	int wins[3] = {0, 0, 0};
	for (int g = 0; g < games; g++) {
		std::string cfg = std::to_string(1000 + g) + "\n" + std::to_string((unsigned long long)DUEL_MODE_MR3) + "\n" + std::to_string(g % 2) + "\n" +
			ydk(argv[3], false) + "\n" + ydk(argv[3], true) + "\n" + ydk(argv[4], false) + "\n" + ydk(argv[4], true) + "\nBRAIN\ng battle_eagerness 2\n";
		int rc = ygs_start(cfg.c_str());
		if (rc) { printf("start failed %d\n", rc); return 1; }
		int steps = 0, questions = 0;
		nlohmann::json rec = {{"me", "test"}, {"ai", "test"}, {"resps", nlohmann::json::array()}};
		{
			auto ids = [&](const std::string& csv) { nlohmann::json a = nlohmann::json::array(); std::stringstream ss(csv); std::string t; while (std::getline(ss, t, ',')) if (!t.empty()) a.push_back(std::stoul(t)); return a; };
			rec["cfg"] = {{"seed", 1000 + g}, {"flags", (unsigned long long)DUEL_MODE_MR3}, {"human", g % 2},
				{"main0", ids(ydk(argv[3], false))}, {"extra0", ids(ydk(argv[3], true))}, {"main1", ids(ydk(argv[4], false))}, {"extra1", ids(ydk(argv[4], true))}};
		}
		std::string last;
		for (; steps < 5000; steps++) {
			std::string out = ygs_step();
			nlohmann::json parsed = nlohmann::json::parse(out);  // keep it alive while looping over a part of it
			for (auto& r : parsed["resps"]) rec["resps"].push_back(r);
			if (steps == 0 && g == 0) printf("first step: %.300s...\n", out.c_str());
			if (out.find("\"winner\":-1") == std::string::npos) { last = out; break; }
			if (out.find("\"q\":null") != std::string::npos) { printf("stalled without question\n"); return 1; }
			questions++;
			ygs_auto(); // the helper answers for the "human"
		}
		if (const char* rp = std::getenv("YGOSIM_RECORD")) std::ofstream(std::string(rp) + std::to_string(g) + ".json") << rec.dump();
		auto w = last.find("\"winner\":");
		int win = atoi(last.c_str() + w + 9);
		wins[win > 1 ? 2 : win]++;
		printf("game %d: human = player %d, %d questions to the human, winner %d, last board %zu bytes\n", g, g % 2, questions, win, last.size());
	}
	printf("wins p0 %d p1 %d draws %d\n", wins[0], wins[1], wins[2]);
	return 0;
}
