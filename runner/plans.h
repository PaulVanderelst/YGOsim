// The plan test ("learn plans"): is it worth remembering good lines of play? At the start of some of its turns the player looks for a
// line over its next two turns that works better than what it would normally play, as chess players remember good plans.
//   1. Scouts: many play-outs with more variety; each remembers its own choices in this turn and the next own turn (the plan). The network
//      judges the position after those turns.
//   2. The best plans are played again, with other draws and other hidden cards, to the end of the duel, next to the normal play.
//   3. The best one is measured once more with fresh luck: whole plan, only its first turn, and normal play. Only this last number counts,
//      because the choice itself (1 and 2) picks lucky plans.
// A plan is a list of choices (which card, what kind of action), not of positions. It is followed as long as the next choice is possible;
// else the player goes on normally for that turn. It measures; it changes nothing in how anyone plays.
#pragma once
#include "search.h"

namespace ygosim {
struct Step { uint8_t turn = 0, type = 0; int16_t kind = 0; uint16_t fx = 0, sure = 0; uint32_t code = 0; };   // turn: 0 = this turn, 1 = next own turn; sure: the network's own opinion, in 1/1000
struct PlanAgent : NetAgent {
	std::vector<Step> plan, made; int limit = 2; double scout_temp = 0;   // limit: own turns the plan is followed
	uint32_t from = 0; uint8_t me = 0; int now = -1; size_t ptr = 0; bool broken = false, recording = false, off = false;
	uint8_t q_type = 0; int done = 0;
	PlanAgent(uint64_t s, const nn::Net* n, Brain b) : NetAgent(s, n, std::move(b)) {}
	Step key(const NetQuestion& q, size_t i) const {
		Step k; k.type = q_type; k.turn = (uint8_t)now; k.code = q.code[i]; k.fx = q.opts[i].fx;
		int32_t v = 0; if (q.resp.size() > i && q.resp[i].size() >= 4) std::memcpy(&v, q.resp[i].data(), 4);
		if (q_type == MSG_SELECT_IDLECMD || q_type == MSG_SELECT_BATTLECMD) k.kind = (int16_t)(v & 0xffff);
		else if (q_type == MSG_SELECT_CHAIN) k.kind = v < 0 ? -1 : 0;
		else if (q_type == MSG_SELECT_CARD || q_type == MSG_SELECT_TRIBUTE) k.kind = (int16_t)(q.opts[i].con * 256 + q.opts[i].loc);
		else k.kind = (int16_t)v;
		return k;
	}
	static bool same(const Step& a, const Step& b) { return a.type == b.type && a.kind == b.kind && a.code == b.code && a.fx == b.fx; }
	static bool main_type(uint8_t t) { return t == MSG_SELECT_IDLECMD || t == MSG_SELECT_BATTLECMD; }
	size_t choose_option(const std::vector<float>& logit, const std::vector<char>& out, float& logp) override {
		size_t o = NetAgent::choose_option(logit, out, logp);
		if (now < 0 || !asked) return o;
		if (!recording && !broken && now < limit) {
			while (ptr < plan.size() && plan[ptr].turn < now) ptr++;
			size_t j = ptr; if (main_type(q_type)) while (j < plan.size() && plan[j].turn == now && !main_type(plan[j].type)) j++;   // choices that didn't come up this time
			if (j < plan.size() && plan[j].turn == now) {
				size_t best = logit.size();
				for (size_t i = 0; i < logit.size(); i++) if (!out[i] && same(key(*asked, i), plan[j]) && (best == logit.size() || logit[i] > logit[best])) best = i;
				if (best < logit.size()) { o = best; ptr = j + 1; done++; }
				else if (main_type(q_type)) broken = true;
			}
		}
		if (recording) {
			double top = -1e30, sum = 0; for (float l : logit) top = std::max(top, (double)l); for (size_t i = 0; i < logit.size(); i++) if (!out[i]) sum += std::exp(logit[i] - top);
			Step k = key(*asked, o); k.sure = (uint16_t)(1000 * std::exp(logit[o] - top) / sum); if (made.size() < 300) made.push_back(k);
		}
		return o;
	}
	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		int t = (int)v.turn - (int)from, was = now; now = v.turn_player == me && t % 2 == 0 && t / 2 < 2 ? t / 2 : -1; q_type = type;
		if (now != was && now >= 0) broken = false;
		temperature = v.turn < from + 4 ? (v.turn_player == me && recording ? scout_temp : 0) : 0.5;   // plan and normal play: its best moves; after those turns: some variety
		return NetAgent::respond(type, p, n, attempt, v);
	}
};
struct PlanConfig { double share = 0.2, temp = 1.0; int scouts = 32, keep = 5, check = 16, per = 64; };
inline PlanConfig g_plan;
struct PlanTester : NetAgent {
	const Brain* brains[2] = {nullptr, nullptr}; FILE* out = nullptr; std::string deck, against; uint64_t game = 0; uint32_t last_turn = 0;
	PlanTester(uint64_t s, const nn::Net* n, Brain b) : NetAgent(s, n, std::move(b)) {}
	struct Back { double val = -1; int done = 0, n = 0; Step s[300]; };
	// one play-out: scout = remember its choices; else follow `plan` (empty: normal play)
	Back once(uint8_t type, const uint8_t* p, size_t n, const GameView& v, const std::vector<Step>& plan, int limit, bool scout, uint64_t luck, int salt) {
		static Back b; b = Back(); int fds[2]; if (pipe(fds)) return b;
		fflush(nullptr); pid_t pid = fork();
		if (pid == 0) {
			close(fds[0]); alarm(20); uint8_t me = p[0] & 1; PlanAgent mine(luck * 31 + 7, net, *brains[me]);
			mine.me = me; mine.from = v.turn; mine.plan = plan; mine.limit = limit; mine.recording = scout; mine.scout_temp = g_plan.temp; mine.activations = activations;
			std::vector<uint8_t> r = mine.respond(type, p, n, 0, v);
			g_rollout_agent[me] = &mine; g_search.horizon = scout ? 3 : 1000;
			PlanAgent other(luck * 31 + 11, net, *brains[1 - me]); other.me = 9; other.from = v.turn; g_rollout_agent[1 - me] = &other;
			b.val = rollout(v.duel, v, me, r, luck, brains, v.lp[0], v.lp[1], salt);
			b.done = mine.done; b.n = (int)mine.made.size(); std::copy(mine.made.begin(), mine.made.end(), b.s);
			ssize_t w = write(fds[1], &b, sizeof b); (void)w; _exit(0);
		}
		close(fds[1]); size_t got = 0; while (pid > 0 && got < sizeof b) { ssize_t k = read(fds[0], (char*)&b + got, sizeof b - got); if (k <= 0) break; got += (size_t)k; }
		if (got != sizeof b) b = Back();
		close(fds[0]); if (pid > 0) waitpid(pid, nullptr, 0);
		return b;
	}
	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		std::map<uint32_t, int> act = activations;
		std::vector<uint8_t> base = NetAgent::respond(type, p, n, attempt, v);
		if (attempt > 0 || !out || type != MSG_SELECT_IDLECMD || v.turn == last_turn || v.turn > 12) return base;
		last_turn = v.turn; if (std::uniform_real_distribution<double>(0, 1)(rng) > g_plan.share || search_options(type, p, n).size() < 3) return base;
		nn::Net::Cache vc; net->forward(net_state(*net, v, p[0] & 1, type), {}, vc); double value = vc.v; if (std::abs(value) > 0.85) return base;
		std::map<uint32_t, int> after = activations; activations = act;
		struct Cand { std::vector<Step> s; double seen = 0; int n = 0; double win = 0; int m = 0; }; std::map<std::string, Cand> by;
		uint64_t l1 = rng(), l2 = rng(), l3 = rng();
		for (int k = 0; k < g_plan.scouts; k++) { Back b = once(type, p, n, v, {}, 2, true, l1 + (uint64_t)k * 7919, k); if (b.val < 0 || !b.n) continue; std::string id((const char*)b.s, sizeof(Step) * (size_t)b.n); auto& c = by[id]; c.s.assign(b.s, b.s + b.n); c.seen += b.val; c.n++; }
		std::vector<Cand> c; for (auto& [k, x] : by) c.push_back(x);
		std::sort(c.begin(), c.end(), [](const Cand& a, const Cand& b) { return a.seen / a.n > b.seen / b.n; }); if ((int)c.size() > g_plan.keep) c.resize((size_t)g_plan.keep);
		if (c.empty()) { activations = after; return base; }
		double n2 = 0; int m2 = 0;
		for (int k = 0; k < g_plan.check; k++) { uint64_t l = l2 + (uint64_t)k * 7919; for (auto& x : c) { Back b = once(type, p, n, v, x.s, 2, false, l, k); if (b.val >= 0) { x.win += b.val; x.m++; } } Back b = once(type, p, n, v, {}, 2, false, l, k); if (b.val >= 0) { n2 += b.val; m2++; } }
		const Cand* best = &c[0]; for (auto& x : c) if (x.win / std::max(1, x.m) > best->win / std::max(1, best->m)) best = &x;
		double sum[3] = {0, 0, 0}; int cnt = 0; double done[3] = {0, 0, 0};
		for (int k = 0; k < g_plan.per; k++) { uint64_t l = l3 + (uint64_t)k * 7919; double val[3]; int dn[3]; bool ok = true;
			for (int w = 0; w < 3; w++) { Back b = once(type, p, n, v, w < 2 ? best->s : std::vector<Step>(), w == 0 ? 2 : 1, false, l, k); val[w] = b.val; dn[w] = b.done; ok &= b.val >= 0; }
			if (ok) { cnt++; for (int w = 0; w < 3; w++) { sum[w] += val[w]; done[w] += dn[w]; } } }
		int s1 = 0, s2 = 0, unsure = 0; double low = 1; for (auto& s : best->s) { (s.turn ? s2 : s1)++; if (!s.turn) { unsure += s.sure < 500; low = std::min(low, s.sure / 1000.0); } }
		double z = std::max(1, cnt);
		fprintf(out, "{\"game\":%llu,\"deck\":\"%s\",\"against\":\"%s\",\"turn\":%d,\"value\":%.3f,\"scouts\":%zu,\"check\":%.4f,\"check_normal\":%.4f,\"n\":%d,\"plan\":%.4f,\"first\":%.4f,\"normal\":%.4f,\"steps1\":%d,\"steps2\":%d,\"done\":%.2f,\"done1\":%.2f,\"unsure\":%d,\"low\":%.3f,\"line\":[",
			(unsigned long long)game, deck.c_str(), against.c_str(), v.turn, value, by.size(), best->win / std::max(1, best->m), n2 / std::max(1, m2), cnt, sum[0] / z, sum[1] / z, sum[2] / z, s1, s2, done[0] / z, done[1] / z, unsure, low);
		for (size_t i = 0; i < best->s.size(); i++) { auto& s = best->s[i]; fprintf(out, "%s[%d,%d,%d,%u,%d]", i ? "," : "", s.turn, s.type, s.kind, s.code, s.sure); }
		fprintf(out, "]}\n"); fflush(out);
		activations = after; return base;
	}
};
} // namespace ygosim
