// Learning from the thinking player ("expert iteration", the loop behind AlphaZero).
//
// The thinking player below decides like "search" (runner/search.h): it copies the game, plays options forward with the
// network and judges the result with the network. Two differences:
//   1. The network decides where the thinking goes (Gumbel MuZero's root search, Danihelka et al. 2022): only the options it
//      finds most promising are tried, then the better half gets more play-outs, and so on (sequential halving). In training a
//      little random noise picks which options are tried, so new ideas get a chance.
//   2. Every decision leaves a lesson: the network's opinion of each option, corrected by what the play-outs found
//      (softmax(network score + sigma(found win chance))). The network is then trained to give that corrected opinion directly
//      (runner/learn.cpp, mode "expert"), and to predict the winner. A better network makes better play-outs, which make better
//      lessons: the loop that gets better by itself.
// Hidden cards: in every play-out the opponent's hidden hand and face-down cards are dealt again, from the guesses of
// runner/belief.h when there is a guesser, else uniformly.
#pragma once
#ifndef YGOSIM_WEB
#include <poll.h>
#include <signal.h>
#include "search.h"
#include "belief.h"

namespace ygosim {

struct ExpertConfig {
	int sims = 32;          // play-outs per decision
	int consider = 8;       // options tried at most (the network's best, with noise in training)
	double c_visit = 50, c_scale = 0.1;  // how strongly found win chances correct the network: sigma(q) = (c_visit + most play-outs) * c_scale * q
	bool noise = true;      // training: Gumbel noise chooses which options are tried and which is played
	int rollout_seconds = 20;  // a play-out that takes longer is given up (some card loops never end)
	// > 0: search like the Play page (runner/search.h), measured stronger on 24 Dec 2026 (the network's top 8 with 16-32
	// play-outs won only 42-44% against it): every option the network finds plausible, this many play-outs per option on
	// average, the better half by win rate gets more, the best win rate is played. The lessons are made the same way.
	int per_option = 0;
};
inline ExpertConfig g_expert;
inline const bl::Belief* g_belief = nullptr;
inline std::atomic<long> g_ex_searched{0}, g_ex_agree{0}, g_ex_rollouts{0}, g_ex_timeouts{0};  // counters of all thinking players

struct Lesson {
	nn::State s;
	std::vector<nn::Option> opts;
	std::vector<float> pi;   // corrected opinion over opts
	float v_search = 0;      // win chance found by the thinking (0..1)
	float z = 0;             // filled when the game is over: -1 lost, +1 won
	uint8_t me = 0;
};

struct ExpertAgent : NetAgent {
	const Brain* brains[2] = {nullptr, nullptr};
	std::vector<Lesson>* lessons = nullptr;
	explicit ExpertAgent(uint64_t s, const nn::Net* n, Brain b = Brain()) : NetAgent(s, n, std::move(b)) { keep_last = true; }
	const char* name() const override { return "expert"; }

	// play-outs in copies of the game (fork), `procs` at a time; a copy that takes too long is stopped
	void run(const GameView& v, uint8_t me, const std::vector<std::vector<uint8_t>>& resp, const std::vector<size_t>& jobs, int salt0,
	         std::vector<double>& sum, std::vector<int>& cnt) {
		struct Run { pid_t pid; int fd; size_t opt; std::chrono::steady_clock::time_point t0; };
		std::vector<Run> running;
		size_t next = 0; int salt = salt0;
		auto start = [&](size_t opt) {
			int fds[2];
			if (pipe(fds) != 0) return false;
			fflush(nullptr);
			uint64_t seed = rng() ^ (uint64_t)(salt * 7919 + (int)opt);
			int k = salt++;
			pid_t pid = fork();
			if (pid < 0) { close(fds[0]); close(fds[1]); return false; }
			if (pid == 0) {
				close(fds[0]);
				double val = rollout(v.duel, v, me, resp[opt], seed, brains, v.lp[0], v.lp[1], k);
				ssize_t w = write(fds[1], &val, sizeof val); (void)w;
				_exit(0);
			}
			close(fds[1]);
			running.push_back({pid, fds[0], opt, std::chrono::steady_clock::now()});
			return true;
		};
		while (next < jobs.size() || !running.empty()) {
			while (next < jobs.size() && (int)running.size() < g_search.procs) { if (!start(jobs[next])) { next = jobs.size(); break; } next++; }
			if (running.empty()) break;
			std::vector<pollfd> pf; for (auto& r : running) pf.push_back({r.fd, POLLIN, 0});
			poll(pf.data(), pf.size(), 1000);
			for (size_t i = running.size(); i-- > 0;) {
				bool ready = pf[i].revents != 0;
				bool late = std::chrono::steady_clock::now() - running[i].t0 > std::chrono::seconds(g_expert.rollout_seconds);
				if (!ready && !late) continue;
				double val = -1;
				if (ready && read(running[i].fd, &val, sizeof val) != (ssize_t)sizeof val) val = -1;
				if (!ready) { kill(running[i].pid, SIGKILL); g_ex_timeouts++; }
				close(running[i].fd); waitpid(running[i].pid, nullptr, 0);
				if (val >= 0) { sum[running[i].opt] += val; cnt[running[i].opt]++; g_ex_rollouts++; }
				running.erase(running.begin() + (long)i);
			}
		}
	}

	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		if (attempt > 0) return NetAgent::respond(type, p, n, attempt, v);
		auto sopts = search_options(type, p, n);
		drop_idle_end(v.duel, type, p, n, sopts);
		std::vector<uint8_t> base = NetAgent::respond(type, p, n, attempt, v);
		if (sopts.size() < 2 || !last_ok || last_q.multi) return base;
		const NetQuestion& q = last_q;
		// options the network sees that the search may try
		std::vector<size_t> cand;
		for (size_t i = 0; i < q.opts.size(); i++) if (!last_out[i] && std::find(sopts.begin(), sopts.end(), q.resp[i]) != sopts.end()) cand.push_back(i);
		if (cand.size() < 2) return base;
		uint8_t me = n ? p[0] & 1 : 0;
		g_ex_searched++;
		// the network's scores, plus Gumbel noise in training
		std::vector<double> logit(q.opts.size(), -1e9), g(q.opts.size(), 0);
		for (size_t i = 0; i < q.opts.size(); i++) if (!last_out[i]) logit[i] = last_logit[i];
		if (g_expert.noise) for (size_t i : cand) { double u = std::uniform_real_distribution<double>(1e-12, 1.0)(rng); g[i] = -std::log(-std::log(u)); }
		std::vector<size_t> alive = cand;
		const bool style_search = g_expert.per_option > 0;
		if (style_search) {
			alive.clear();
			for (size_t i : cand) { auto it = plausible.find(q.resp[i]); if (q.resp[i] == base || g_search.min_prob <= 0 || (it != plausible.end() && it->second >= g_search.min_prob)) alive.push_back(i); }
			if (alive.size() < 2) return base;
		} else {
			std::sort(alive.begin(), alive.end(), [&](size_t a, size_t b) { return g[a] + logit[a] > g[b] + logit[b]; });
			if ((int)alive.size() > g_expert.consider) alive.resize((size_t)g_expert.consider);
		}
		// the guessed hidden cards, once for all play-outs of this decision
		if (g_belief) bl::belief_weights(*g_belief, *net, v, me, g_belief_codes, g_belief_weights); else { g_belief_codes.clear(); g_belief_weights.clear(); }
		std::vector<double> sum(q.opts.size(), 0); std::vector<int> cnt(q.opts.size(), 0);
		auto Q = [&](size_t i) { return cnt[i] ? sum[i] / cnt[i] : 0.5; };
		auto sigma = [&](double qv) { int mx = 0; for (int c : cnt) mx = std::max(mx, c); return (g_expert.c_visit + mx) * g_expert.c_scale * qv; };
		size_t best = alive[0];
		if (style_search) {
			// successive halving as runner/search.h: everyone gets 2 play-outs, the better half twice as many, ... until the budget is spent
			auto mean = [&](size_t i) { return cnt[i] ? Q(i) + (q.resp[i] == base ? g_search.bonus : 0.0) : -1.0; };
			long budget = (long)g_expert.per_option * (long)alive.size(); int per = 2, salt = 0;
			std::vector<size_t> live = alive;
			while (budget > 0 && !live.empty()) {
				std::vector<size_t> jobs;
				for (int k = 0; k < per; k++) for (size_t i : live) jobs.push_back(i);
				if ((long)jobs.size() > budget) jobs.resize((size_t)budget);
				budget -= (long)jobs.size();
				run(v, me, q.resp, jobs, salt, sum, cnt);
				salt += (int)jobs.size();
				if (live.size() <= 2) { if (budget > 0) { per = (int)std::max<long>(1, budget / (long)live.size()); continue; } break; }
				std::sort(live.begin(), live.end(), [&](size_t a, size_t b) { return mean(a) > mean(b); });
				live.resize((live.size() + 1) / 2);
				per *= 2;
			}
			double bv = -2;
			for (size_t i : alive) if (cnt[i] && mean(i) > bv) { bv = mean(i); best = i; }
		} else {
		int rounds = std::max(1, (int)std::ceil(std::log2((double)alive.size())));
		int budget = std::max(g_expert.sims, 2 * (int)alive.size()), salt = 0;
		while (true) {
			int per = std::max(1, budget / (rounds * (int)alive.size()));
			std::vector<size_t> jobs;
			for (int k = 0; k < per; k++) for (size_t i : alive) jobs.push_back(i);
			run(v, me, q.resp, jobs, salt, sum, cnt);
			salt += (int)jobs.size();
			if (alive.size() <= 1) break;
			std::sort(alive.begin(), alive.end(), [&](size_t a, size_t b) { return g[a] + logit[a] + sigma(Q(a)) > g[b] + logit[b] + sigma(Q(b)); });
			alive.resize((alive.size() + 1) / 2);
			if (alive.size() == 1) break;
		}
		best = alive[0];
		}
		// the lesson: completed win chances (options not tried count as the mixed value), corrected opinion
		double vnet = 0.5 + 0.5 * last_value, pis = 0, piq = 0; int tot = 0;
		{
			double mx = -1e30, s = 0; for (size_t i = 0; i < q.opts.size(); i++) if (!last_out[i]) mx = std::max(mx, logit[i]);
			std::vector<double> pr(q.opts.size(), 0);
			for (size_t i = 0; i < q.opts.size(); i++) if (!last_out[i]) s += pr[i] = std::exp(logit[i] - mx);
			for (size_t i = 0; i < q.opts.size(); i++) if (cnt[i]) { pis += pr[i] / s; piq += pr[i] / s * Q(i); tot += cnt[i]; }
		}
		double vmix = pis > 0 ? (vnet + tot * piq / pis) / (1 + tot) : vnet;
		if (lessons) {
			Lesson L; L.s = q.s; L.me = me;
			std::vector<double> t;
			for (size_t i = 0; i < q.opts.size(); i++) if (!last_out[i]) { L.opts.push_back(q.opts[i]); t.push_back(logit[i] + sigma(cnt[i] ? Q(i) : vmix)); }
			double mx = *std::max_element(t.begin(), t.end()), s = 0;
			for (double& x : t) s += x = std::exp(x - mx);
			double vs = 0; size_t j = 0;
			for (size_t i = 0; i < q.opts.size(); i++) if (!last_out[i]) { float pi = (float)(t[j] / s); L.pi.push_back(pi); vs += pi * (cnt[i] ? Q(i) : vmix); j++; }
			L.v_search = (float)vs;
			lessons->push_back(std::move(L));
		}
		const std::vector<uint8_t>& out = q.resp[best];
		if (out == base) { g_ex_agree++; return base; }
		if (type == MSG_SELECT_BATTLECMD) { int32_t val; std::memcpy(&val, out.data(), 4); choosing_attack_target = (val & 0xffff) == 1; }
		played(type, out);
		return out;
	}
};

} // namespace ygosim
#endif
