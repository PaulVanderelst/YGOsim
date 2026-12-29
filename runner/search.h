// Look-ahead player ("search").
//
// At important decisions (main phase actions, battle actions, chain responses, yes/no effects) it
// tries every option: the running game is copied with fork(), the option is played, and the game
// continues for a few turns with the rule-based player on both sides. Each option is tried several
// times; the option with the best average result is chosen.
//
// Hidden information: in each copy both decks are reshuffled (different order per copy), so future
// draws are not known, and (fair mode, default) the opponent's hidden hand and face-down field cards
// are re-dealt at random from their deck, so the look-ahead cannot see them; see docs/agents.md.
#pragma once
#ifndef YGOSIM_WEB // the browser build copies the engine's memory instead of forking (web/web.cpp, site/engine/worker.js)
#include <sys/wait.h>
#include <unistd.h>
#endif
#include <cmath>
#include "agent.h"
#include "net.h"

namespace ygosim {

struct SearchConfig {
	int rollouts = 20;    // play-outs per option, on average
	int horizon = 1;      // turns to play ahead before scoring the position
	int max_options = 12; // options considered per decision
	double min_prob = 0.03;  // with a network: only options it finds at least this plausible are tried (AlphaZero's idea; 0 = all)
	double bonus = 0.02;  // head start of the fast player's own choice: another option must look this much better
	int procs = 2;        // play-outs run at the same time
	bool chains = true;   // also search chain responses
	const nn::Net* net = nullptr; // learned player: used for the play-outs and to judge the position at the end
	bool fair = true;     // re-deal the opponent's hidden cards in every copy (needs the patched engine)
};
inline SearchConfig g_search;
// Guessed hidden cards (runner/belief.h): per card code, weights for hand / face-down Spell-Trap / face-down monster. Set by the
// thinking player before its play-outs; empty = every card equally likely. Each play-out deals the opponent's hidden cards from it.
inline std::vector<uint32_t> g_belief_codes;
inline std::vector<float> g_belief_weights;
inline FILE* g_search_log = nullptr; // YGOSIM_SEARCH_LOG: where the search player disagreed with the rules
inline FILE* g_audit_log = nullptr;  // YGOSIM_AUDIT: every judged decision of the "audit" player (JSON lines)
inline std::mutex g_search_log_mutex;

// Card behind an option of a question (0 if none), e.g. the card an idle-command option plays.
inline uint32_t option_card(uint8_t type, const uint8_t* p, size_t n, const std::vector<uint8_t>& resp) {
	if (resp.size() < 4) return 0;
	int32_t v; std::memcpy(&v, resp.data(), 4);
	Rd r(p, n);
	if (type == MSG_SELECT_IDLECMD) {
		int t = v & 0xffff, idx = v >> 16;
		if (t > 5) return 0;
		r.get<uint8_t>();
		size_t extra[6] = {6, 6, 3, 6, 6, 15};
		for (int k = 0; k < 6; k++) {
			uint32_t c = r.get<uint32_t>();
			for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t code = r.get<uint32_t>(); r.skip(extra[k]); if (k == t && (int)i == idx) return code; }
		}
	} else if (type == MSG_SELECT_CHAIN) {
		if (v < 0) return 0;
		r.skip(11);
		uint32_t c = r.get<uint32_t>();
		for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t code = r.get<uint32_t>(); r.skip(19); if ((int)i == v) return code; }
	}
	return 0;
}

// Score of a position for player `me`, between 0 (lost) and 1 (won).
inline double position_value(OCG_Duel duel, uint8_t me, const int lp[2]) {
	auto cards = [&](uint8_t p) {
		return (int)OCG_DuelQueryCount(duel, p, LOCATION_HAND) + (int)OCG_DuelQueryCount(duel, p, LOCATION_MZONE) +
		       (int)OCG_DuelQueryCount(duel, p, LOCATION_SZONE);
	};
	double lpd = (double)(std::max(lp[me], 0) - std::max(lp[1 - me], 0)) / 4000.0;
	double cd = (cards(me) - cards(1 - me)) / 4.0;
	double atk = 0;
	for (int s = 0; s < 2; s++)
		for (auto& m : query_monsters(duel, (uint8_t)(s == 0 ? me : 1 - me)))
			if (m.present) atk += (s == 0 ? 1 : -1) * std::max(m.atk, 0) / 6000.0;
	return 0.5 + 0.5 * std::tanh(lpd + 0.6 * cd + 0.4 * atk);
}

// Another judge of positions, for a separate player (Claude's computer, runner/claude.h). Empty for the learned players.
inline double (*g_judge_hook)(OCG_Duel, const GameView&, uint8_t, const int*) = nullptr;
// Claude's computer: cards of its game plans are always tried, even when the network finds them implausible (it may never have
// seen them). Empty for the learners.
inline bool (*g_keep_hook)(uint32_t code) = nullptr;
// With the hook and a network (Claude's computer, hybrid): share of the hook in the score, the rest is the network's guess. 1 = hook only.
inline double g_judge_mix = 1.0;
// Same, judged by the learned network when there is one: its estimate of the chance to win, mixed with a little of the hand-written score.
inline double judge_position(OCG_Duel duel, GameView& view, uint8_t me, const int lp[2]) {
	double hook = g_judge_hook ? g_judge_hook(duel, view, me, lp) : 0;
	if (g_judge_hook && (!g_search.net || g_judge_mix >= 1)) return hook;
	double rough = position_value(duel, me, lp);
	if (!g_search.net) return rough;
	view.lp[0] = lp[0]; view.lp[1] = lp[1];
	nn::Net::Cache c;
	g_search.net->forward(net_state(*g_search.net, view, me, MSG_SELECT_IDLECMD), {}, c);
	if (g_judge_hook) return g_judge_mix * hook + (1 - g_judge_mix) * (0.5 + 0.5 * c.v);
	return 0.9 * (0.5 + 0.5 * c.v) + 0.1 * rough;
}

// Leaves out what the network finds implausible, so that the play-outs go to the real candidates. `base` always stays.
inline void drop_implausible(std::vector<std::vector<uint8_t>>& opts, const std::vector<uint8_t>& base, const std::map<std::vector<uint8_t>, double>& plausible,
                             uint8_t type = 0, const uint8_t* p = nullptr, size_t n = 0) {
	if (!g_search.net || g_search.min_prob <= 0 || plausible.empty()) return;
	std::vector<std::vector<uint8_t>> keep;
	for (auto& o : opts) { auto it = plausible.find(o); if (o == base || it == plausible.end() || it->second >= g_search.min_prob || (g_keep_hook && p && g_keep_hook(option_card(type, p, n, o)))) keep.push_back(o); }
	opts.swap(keep);
}

// Runs inside the copied game: answer the pending question with `resp`, play on, return the score.
inline double rollout(OCG_Duel duel, GameView view, uint8_t me, const std::vector<uint8_t>& resp, uint64_t seed,
                      const Brain* brains[2], int lp0, int lp1, int salt) {
	g_log_count = 1 << 30; // the copies stay quiet
	// different deck order (and other luck) in every copy
	{
		std::string lua = "for i=1," + std::to_string(1 + salt % 97) + " do Duel.GetRandomNumber(1,1000) end Duel.ShuffleDeck(0)";
		OCG_LoadScript(duel, lua.data(), (uint32_t)lua.size(), "shuffle0.lua");
		std::string lua1 = "Duel.ShuffleDeck(1)";
		OCG_LoadScript(duel, lua1.data(), (uint32_t)lua1.size(), "shuffle1.lua");
		if (g_search.fair) {
			if (!g_belief_codes.empty()) OCG_DuelResampleHiddenWeighted(duel, (uint8_t)(1 - me), seed * 2654435761ULL + (uint64_t)salt, g_belief_codes.data(), g_belief_weights.data(), (uint32_t)g_belief_codes.size());
			else OCG_DuelResampleHidden(duel, (uint8_t)(1 - me), seed * 2654435761ULL + (uint64_t)salt);
		}
	}
	NetAgent a0(seed * 31 + 7, g_search.net, brains[0] ? *brains[0] : Brain());
	NetAgent a1(seed * 31 + 11, g_search.net, brains[1] ? *brains[1] : Brain());
	a0.temperature = a1.temperature = 0.5;  // some variety between play-outs
	Agent* ag[2] = {&a0, &a1};
	int lp[2] = {lp0, lp1};
	int start_turn = view.turn;
	OCG_DuelSetResponse(duel, resp.data(), (uint32_t)resp.size());
	std::vector<uint8_t> last_req;
	uint8_t last_type = 0;
	int attempts = 0;
	for (int iter = 0; iter < 20000; iter++) {
		int st = OCG_DuelProcess(duel);
		uint32_t len = 0;
		const uint8_t* buf = (const uint8_t*)OCG_DuelGetMessage(duel, &len);
		uint32_t pos = 0;
		uint8_t lt = 0;
		const uint8_t* lpp = nullptr;
		size_t ll = 0;
		while (buf && pos + 5 <= len) {
			uint32_t m;
			std::memcpy(&m, buf + pos, 4);
			if (m == 0 || pos + 4 + m > len) break;
			uint8_t t = buf[pos + 4];
			const uint8_t* pl = buf + pos + 5;
			size_t pln = m - 1;
			Rd r(pl, pln);
			switch (t) {
			case MSG_WIN: { uint8_t w = r.get<uint8_t>(); return w == me ? 1.0 : w > 1 ? 0.5 : 0.0; }
			case MSG_NEW_TURN:
				view.turn++; view.turn_player = r.get<uint8_t>() & 1; view.attack_declared = false;
				a0.on_new_turn(); a1.on_new_turn();
				if (view.turn > start_turn + g_search.horizon) return judge_position(duel, view, me, lp);
				break;
			case MSG_NEW_PHASE: view.phase = r.get<uint16_t>(); view.summoned_by = 2; break;
			case MSG_HINT: { uint8_t ht = r.get<uint8_t>(), hp = r.get<uint8_t>(); uint64_t d = r.get<uint64_t>(); if (ht == HINT_SELECTMSG && hp <= 1) view.hint[hp] = d; break; }
			case MSG_SUMMONING: case MSG_SPSUMMONING: case MSG_FLIPSUMMONING: {
				r.get<uint32_t>(); Loc l = read_loc(r); if (r.ok && l.con <= 1) view.on_summon(l.con, t == MSG_SUMMONING); break;
			}
			case MSG_CHAINING: { uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r); uint8_t tc = r.get<uint8_t>(); view.chain.push_back(tc <= 1 ? tc : l.con); r.skip(5); view.on_chaining(code, tc <= 1 ? tc : l.con, r.get<uint64_t>()); view.summoned_by = 2; break; }
			case MSG_CHAIN_SOLVING: view.on_chain_solving(r.get<uint8_t>()); break;
			case MSG_CHAIN_SOLVED: view.on_chain_solved(); break;
			case MSG_MOVE: { uint32_t code = r.get<uint32_t>(); Loc from = read_loc(r), to = read_loc(r); if (r.ok) view.on_move(code, from, to); break; }
			case MSG_CHAIN_END: view.chain.clear(); view.on_chain_end(); break;
			case MSG_ATTACK: view.attack_declared = true; break;
			case MSG_DAMAGE: case MSG_PAY_LPCOST: { uint8_t p = r.get<uint8_t>() & 1; lp[p] -= (int)r.get<uint32_t>(); break; }
			case MSG_RECOVER: { uint8_t p = r.get<uint8_t>() & 1; lp[p] += (int)r.get<uint32_t>(); break; }
			case MSG_LPUPDATE: { uint8_t p = r.get<uint8_t>() & 1; lp[p] = (int)r.get<uint32_t>(); break; }
			default: break;
			}
			lt = t; lpp = pl; ll = pln;
			pos += 4 + m;
		}
		if (st == OCG_DUEL_STATUS_END) return judge_position(duel, view, me, lp);
		if (st == OCG_DUEL_STATUS_AWAITING) {
			if (lt == MSG_RETRY) attempts++;
			else { attempts = 0; last_type = lt; last_req.assign(lpp, lpp + ll); }
			if (attempts > 40) return judge_position(duel, view, me, lp);
			uint8_t who = last_req.empty() ? 0 : (last_req[0] & 1);
			if (last_type == MSG_SELECT_IDLECMD || last_type == MSG_SELECT_BATTLECMD) view.summoned_by = 2;
			view.lp[0] = lp[0]; view.lp[1] = lp[1];
			std::vector<uint8_t> rsp = ag[who]->respond(last_type, last_req.data(), last_req.size(), attempts, view);
			OCG_DuelSetResponse(duel, rsp.data(), (uint32_t)rsp.size());
		}
	}
	return judge_position(duel, view, me, lp);
}

// The options a question offers (as ready-to-send answers), or nothing if it is not worth searching.
// A Trap left in the hand does nothing: with fewer than two cards set, ending the turn (or leaving the Battle Phase without
// Main Phase 2) while a Trap could still be set is no option. The play-outs hardly see the difference, so chance decided.
inline void drop_idle_end(OCG_Duel duel, uint8_t type, const uint8_t* p, size_t n, std::vector<std::vector<uint8_t>>& opts) {
	static const bool off = std::getenv("YGOSIM_NO_DROP_END") != nullptr; // for measuring: the old behaviour
	if (off || n == 0 || (type != MSG_SELECT_IDLECMD && type != MSG_SELECT_BATTLECMD)) return;
	uint8_t me = p[0] & 1;
	if (count_cards(duel, me, LOCATION_SZONE) >= 2) return;
	auto drop = [&](int32_t v) { auto it = std::find(opts.begin(), opts.end(), i32(v)); if (it != opts.end() && opts.size() > 1) opts.erase(it); };
	auto is_trap = [](uint32_t code) { const Card* c = card_info(code); return c && (c->data.type & TYPE_TRAP); };
	if (type == MSG_SELECT_IDLECMD) {
		Rd r(p, n);
		r.get<uint8_t>();
		size_t extra[5] = {10, 10, 7, 10, 10};
		bool trap = false;
		for (int t = 0; t < 5; t++) {
			uint32_t c = r.get<uint32_t>();
			for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t code = r.get<uint32_t>(); r.skip(extra[t] - 4); if (t == 4 && is_trap(code)) trap = true; }
		}
		if (r.ok && trap) drop(7);
	} else if (std::find(opts.begin(), opts.end(), i32(2)) != opts.end()) {
		for (uint32_t code : query_codes(duel, me, LOCATION_HAND)) if (is_trap(code)) { drop(3); break; }
	}
}

inline std::vector<std::vector<uint8_t>> search_options(uint8_t type, const uint8_t* p, size_t n) {
	std::vector<std::vector<uint8_t>> out;
	Rd r(p, n);
	switch (type) {
	case MSG_SELECT_IDLECMD: {
		r.get<uint8_t>();
		size_t extra[6] = {10, 10, 7, 10, 10, 19};
		for (int t = 0; t < 6; t++) {
			uint32_t c = r.get<uint32_t>();
			for (uint32_t i = 0; i < c && r.ok; i++) { r.skip(extra[t]); out.push_back(i32((int32_t)((i << 16) | (uint32_t)t))); }
		}
		uint8_t bp = r.get<uint8_t>(), ep = r.get<uint8_t>();
		if (bp) out.push_back(i32(6));
		if (ep) out.push_back(i32(7));
		break;
	}
	case MSG_SELECT_BATTLECMD: {
		r.get<uint8_t>();
		uint32_t c = r.get<uint32_t>();
		for (uint32_t i = 0; i < c && r.ok; i++) { r.skip(19); out.push_back(i32((int32_t)(i << 16))); }
		uint32_t a = r.get<uint32_t>();
		for (uint32_t i = 0; i < a && r.ok; i++) { r.skip(8); out.push_back(i32((int32_t)((i << 16) | 1u))); }
		uint8_t m2 = r.get<uint8_t>(), ep = r.get<uint8_t>();
		if (m2) out.push_back(i32(2));
		if (ep) out.push_back(i32(3));
		break;
	}
	case MSG_SELECT_CHAIN: {
		if (!g_search.chains) break;
		r.skip(2);
		uint8_t forced = r.get<uint8_t>();
		r.skip(8);
		uint32_t c = r.get<uint32_t>();
		if (!r.ok || c == 0) break;
		if (!forced) out.push_back(i32(-1));
		for (uint32_t i = 0; i < c && i < 6; i++) out.push_back(i32((int32_t)i));
		break;
	}
	case MSG_SELECT_EFFECTYN:
	case MSG_SELECT_YESNO:
		out.push_back(i32(1));
		out.push_back(i32(0));
		break;
	default: break;
	}
	if (!r.ok) out.clear();
	if ((int)out.size() > g_search.max_options) out.resize(g_search.max_options);
	return out;
}

#ifndef YGOSIM_WEB
struct SearchAgent : NetAgent {
	const Brain* brains[2] = {nullptr, nullptr}; // brains of engine players 0 and 1 (for play-outs)
	int lp[2] = {8000, 8000};                    // kept up to date by the runner
	long searched = 0, rollouts_run = 0;
	bool audit = false;          // weakness finding: judge the fast player's choices with look-ahead, but play them
	std::string deck_name;
	explicit SearchAgent(uint64_t s, Brain b = Brain()) : NetAgent(s, g_search.net, std::move(b)) {}
	const char* name() const override { return audit ? "audit" : "search"; }

	// One judged decision: what the fast player chose, what looked best, and how much worse its choice scored.
	void audit_line(uint8_t type, const uint8_t* p, size_t n, const GameView& v, const std::vector<uint8_t>& base,
	                const std::vector<uint8_t>& best, double gap, size_t options) {
		auto describe = [&](const std::vector<uint8_t>& r) {
			int32_t val = 0;
			if (r.size() >= 4) std::memcpy(&val, r.data(), 4);
			std::string s = "{\"v\":" + std::to_string(val) + ",\"card\":" + std::to_string(option_card(type, p, n, r));
			if (type == MSG_SELECT_IDLECMD) { IdleStep st = idle_step(p, n, val); s += ",\"t\":" + std::to_string(st.t) + ",\"desc\":" + std::to_string(st.desc); }
			if (type == MSG_SELECT_BATTLECMD) {  // the card that activates (t 0) or attacks (t 1)
				int t = val & 0xffff, idx = val >> 16;
				uint32_t code = 0;
				Rd r(p, n);
				r.get<uint8_t>();
				uint32_t c = r.get<uint32_t>();
				for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t k = r.get<uint32_t>(); r.skip(15); if (t == 0 && (int)i == idx) code = k; }
				uint32_t a = r.get<uint32_t>();
				for (uint32_t i = 0; i < a && r.ok; i++) { uint32_t k = r.get<uint32_t>(); r.skip(4); if (t == 1 && (int)i == idx) code = k; }
				s = "{\"v\":" + std::to_string(val) + ",\"card\":" + std::to_string(code) + ",\"t\":" + std::to_string(t);
			}
			return s + "}";
		};
		std::lock_guard<std::mutex> lock(g_search_log_mutex);
		fprintf(g_audit_log, "{\"deck\":\"%s\",\"type\":%d,\"turn\":%d,\"phase\":%d,\"own_turn\":%s,\"options\":%zu,\"chosen\":%s,\"best\":%s,\"gap\":%.4f}\n",
		        deck_name.c_str(), type, v.turn, v.phase, v.turn_player == (n ? (p[0] & 1) : 0) ? "true" : "false", options,
		        describe(base).c_str(), describe(best).c_str(), gap);
		fflush(g_audit_log);
	}

	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		if (attempt > 0) return NetAgent::respond(type, p, n, attempt, v);
		auto opts = search_options(type, p, n);
		drop_idle_end(v.duel, type, p, n, opts);
		if (opts.size() < 2) return NetAgent::respond(type, p, n, attempt, v);
		uint8_t me = n ? p[0] & 1 : 0;
		searched++;
		// the rule-based choice gets a small bonus: it wins ties and close calls
		std::vector<uint8_t> base = NetAgent::respond(type, p, n, attempt, v);
		drop_implausible(opts, base, plausible, type, p, n);
		if (opts.size() < 2) return base;
		std::vector<double> score(opts.size(), 0);
		std::vector<int> count(opts.size(), 0);
		struct Job { size_t opt; int k; };
		struct Run { pid_t pid; int fd; size_t opt; };
		std::vector<Run> running;
		int salt = 0;
		auto start = [&](const Job& j) {
			int fds[2];
			if (pipe(fds) != 0) return false;
			fflush(nullptr);
			pid_t pid = fork();
			if (pid < 0) { close(fds[0]); close(fds[1]); return false; }
			if (pid == 0) {
				close(fds[0]);
				double val = rollout(v.duel, v, me, opts[j.opt], rng() ^ (uint64_t)(j.k * 7919 + j.opt), brains, lp[0], lp[1], j.k);
				ssize_t w = write(fds[1], &val, sizeof val);
				(void)w;
				_exit(0);
			}
			close(fds[1]);
			running.push_back({pid, fds[0], j.opt});
			return true;
		};
		auto finish = [&](size_t idx) {
			double val = 0.5;
			if (read(running[idx].fd, &val, sizeof val) != (ssize_t)sizeof val) val = -1;
			close(running[idx].fd);
			waitpid(running[idx].pid, nullptr, 0);
			if (val >= 0) { score[running[idx].opt] += val; count[running[idx].opt]++; rollouts_run++; }
			running.erase(running.begin() + (long)idx);
		};
		auto run_jobs = [&](const std::vector<Job>& jobs) {
			size_t next = 0;
			while (next < jobs.size() || !running.empty()) {
				while (next < jobs.size() && (int)running.size() < g_search.procs) {
					if (!start(jobs[next])) { next = jobs.size(); break; }
					next++;
				}
				if (!running.empty()) finish(0);
			}
		};
		auto mean = [&](size_t o) { return count[o] ? score[o] / count[o] + (opts[o] == base ? g_search.bonus : 0.0) : -1.0; };
		// Successive halving: everyone gets a few play-outs, the better half gets more, and so on,
		// until the budget (rollouts x options) is spent.
		long budget = (long)g_search.rollouts * (long)opts.size();
		std::vector<size_t> alive(opts.size());
		std::iota(alive.begin(), alive.end(), (size_t)0);
		int per = 2;
		while (budget > 0 && !alive.empty()) {
			std::vector<Job> jobs;
			for (int k = 0; k < per; k++)
				for (size_t o : alive) jobs.push_back({o, salt + k});
			salt += per;
			if ((long)jobs.size() > budget) jobs.resize((size_t)budget);
			budget -= (long)jobs.size();
			run_jobs(jobs);
			if (alive.size() <= 2) { if (budget > 0) { per = (int)std::max<long>(1, budget / (long)alive.size()); continue; } break; }
			std::sort(alive.begin(), alive.end(), [&](size_t x, size_t y) { return mean(x) > mean(y); });
			alive.resize((alive.size() + 1) / 2);
			per *= 2;
		}
		int best = -1;
		double best_v = -1;
		for (size_t o = 0; o < opts.size(); o++) {
			if (!count[o]) continue;
			double m = mean(o);
			if (m > best_v) { best_v = m; best = (int)o; }
		}
		if (best < 0) return base;
		if (audit) {
			size_t bi = (size_t)(std::find(opts.begin(), opts.end(), base) - opts.begin());
			if (g_audit_log && bi < opts.size()) audit_line(type, p, n, v, base, opts[best], best_v - g_search.bonus * (opts[best] == base) - (mean(bi) - g_search.bonus), opts.size());
			return base;  // the fast player's choice is played; we only judged it
		}
		if (g_search_log && opts[best] != base && (type == MSG_SELECT_IDLECMD || type == MSG_SELECT_CHAIN)) {
			uint32_t chosen = option_card(type, p, n, opts[best]), dropped = option_card(type, p, n, base);
			std::lock_guard<std::mutex> lock(g_search_log_mutex);
			// type, card the search played (0 = pass/phase), card the rules wanted (0 = pass/phase), score gap
			size_t bi = (size_t)(std::find(opts.begin(), opts.end(), base) - opts.begin());
			double gap = bi < opts.size() ? best_v - mean(bi) : 0.0;
			fprintf(g_search_log, "%d %u %u %.3f\n", type, chosen, dropped, gap);
			fflush(g_search_log);
		}
		// remember choices the rule-based player relies on (activation counts etc.)
		if (opts[best] == base) return base;
		if (type == MSG_SELECT_BATTLECMD) {
			int32_t val; std::memcpy(&val, opts[best].data(), 4);
			choosing_attack_target = (val & 0xffff) == 1;
		}
		played(type, opts[best]);
		return opts[best];
	}
};
#endif

} // namespace ygosim
