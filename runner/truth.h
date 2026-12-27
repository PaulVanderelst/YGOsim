// The truth test ("learn truth"): how good are the network's own choices really? Two copies of the network play; at some of their
// decisions every option (also those the network finds implausible) is played out TO THE END many times by the network on both
// sides, with the same luck for every option. No opinion of the network is used, only who won. Each option's play-outs are split
// in two halves: one half picks the best option, the other says how much better it is, so luck doesn't look like a mistake.
// Output: JSON lines, summed up by scripts/truth.py. It measures; it changes nothing in how anyone plays.
#pragma once
#include "search.h"

namespace ygosim {
struct TruthAgent : NetAgent {
	const Brain* brains[2] = {nullptr, nullptr};
	double share = 0.02; int per = 48, max_opts = 6; FILE* out = nullptr;
	std::string deck, against; uint64_t game = 0; long judged = 0;
	TruthAgent(uint64_t s, const nn::Net* n, Brain b) : NetAgent(s, n, std::move(b)) {}
	static const char* kind(uint8_t type, int32_t v) {
		static const char* idle[8] = {"normal summon", "special summon", "change position", "set monster", "set spell/trap", "activate (own turn)", "go to battle", "end turn"};
		if (type == MSG_SELECT_IDLECMD) return idle[std::min(7, v & 0xffff)];
		if (type == MSG_SELECT_BATTLECMD) { static const char* b[4] = {"activate in battle", "attack", "go to main phase 2", "end turn from battle"}; return b[std::min(3, v & 0xffff)]; }
		if (type == MSG_SELECT_CHAIN) return v < 0 ? "don't respond" : "respond";
		return v ? "yes" : "no";
	}
	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		std::vector<uint8_t> base = NetAgent::respond(type, p, n, attempt, v);
		if (attempt > 0 || !out || v.turn > 25) return base;
		auto opts = search_options(type, p, n);
		if (opts.size() < 2 || std::uniform_real_distribution<double>(0, 1)(rng) > share) return base;
		nn::Net::Cache vc; net->forward(net_state(*net, v, p[0] & 1, type), {}, vc); double value = vc.v;
		if (std::abs(value) > 0.9) return base;   // decided already: nothing to learn there
		auto plaus = plausible;
		if (std::find(opts.begin(), opts.end(), base) == opts.end()) return base;
		std::shuffle(opts.begin(), opts.end(), rng);
		std::stable_partition(opts.begin(), opts.end(), [&](auto& o) { return o == base; });
		if ((int)opts.size() > max_opts) opts.resize((size_t)max_opts);
		uint8_t me = p[0] & 1; uint64_t luck = rng();
		std::vector<std::array<double, 2>> sum(opts.size(), {0, 0}); std::vector<std::array<int, 2>> cnt(opts.size(), {0, 0});
		for (int k = 0; k < per; k++) for (size_t o = 0; o < opts.size(); o++) {
			int fds[2]; if (pipe(fds)) continue;
			fflush(nullptr); pid_t pid = fork();
			if (pid == 0) { close(fds[0]); alarm(20); double val = rollout(v.duel, v, me, opts[o], luck + (uint64_t)k * 7919, brains, v.lp[0], v.lp[1], k); ssize_t w = write(fds[1], &val, sizeof val); (void)w; _exit(0); }
			close(fds[1]); double val = -1; if (pid < 0 || read(fds[0], &val, sizeof val) != (ssize_t)sizeof val) val = -1;
			close(fds[0]); if (pid > 0) waitpid(pid, nullptr, 0);
			if (val >= 0) { sum[o][k & 1] += val; cnt[o][k & 1]++; }
		}
		uint32_t h = v.turn_player == me;
		fprintf(out, "{\"game\":%llu,\"deck\":\"%s\",\"against\":\"%s\",\"type\":%d,\"turn\":%d,\"phase\":%d,\"mine\":%u,\"value\":%.3f,\"o\":[", (unsigned long long)game, deck.c_str(), against.c_str(), type, v.turn, v.phase, h, value);
		for (size_t o = 0; o < opts.size(); o++) {
			int32_t ov; std::memcpy(&ov, opts[o].data(), 4); auto it = plaus.find(opts[o]);
			fprintf(out, "%s{\"k\":\"%s\",\"c\":%u,\"p\":%.4f,\"a\":%.4f,\"b\":%.4f}", o ? "," : "", kind(type, ov), option_card(type, p, n, opts[o]), it == plaus.end() ? -1.0 : it->second, sum[o][0] / std::max(1, cnt[o][0]), sum[o][1] / std::max(1, cnt[o][1]));
		}
		fprintf(out, "]}\n"); fflush(out); judged++;
		return base;
	}
};
} // namespace ygosim
