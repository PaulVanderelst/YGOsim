// Lessons from bad surprises (mode "surprises", asked by Paul on 31 Dec 2026): the player activates or targets something, the opponent
// answers, and suddenly the position is much worse (White Oak answers a target with two monsters). Self-play only learns from who won in
// the end, where such a moment gets lost among 200 decisions. For every card; no card or rule is named here.
//   1. A duel is played at full speed; the network's win chance is kept at every own decision. Where it falls sharply within the same turn,
//      after the opponent did something, the last decisions before the fall are marked.
//   2. The same duel (same luck) is played again and stops at the marked decisions: every plausible choice is played to the end of the duel in
//      copies, with other draws and other hidden cards. Just bad luck (an unlucky guess about a hidden card) disappears here.
//   3. A choice that wins clearly more is measured again with fresh luck; only then it becomes a lesson. A part of them is measured a third
//      time: that is the honest value (1 and 2 choose, so they promise too much).
// Where the player's own choice held up, its own opinion is written down unchanged, so that learning the corrections doesn't shift the rest.
#pragma once
#include "expert.h"

namespace ygosim {
struct SurpriseConfig { double drop = 0.12, least = 0.08, control = 0.25, push = 0.7, min_prob = 0.003; int options = 8, first = 8, second = 16, confirm = 48, back = 3; std::chrono::steady_clock::time_point until = std::chrono::steady_clock::time_point::max(); };
inline SurpriseConfig g_surprise;
struct SurpriseCounts { std::map<int, long> by_type, kept_type; long games = 0, surprises = 0, looked = 0, promising = 0, kept = 0, controlled = 0, lessons = 0, lost_track = 0; double gain = 0, promise = 0; };
struct SurpriseGame {   // what both players of one duel share: the first pass fills it, the second reads it
	struct Moment { uint8_t me, type; int turn; float win; bool main, open; };   // open: there was something to choose
	std::vector<Moment> m; std::vector<uint8_t> acted;   // acted[i]: the other player did something between moment i and the next own one
	std::set<size_t> marked; int pass = 1; size_t at = 0;
	size_t mark() {   // -> number of surprises
		size_t found = 0;
		for (size_t i = 0; i < m.size(); i++) {
			size_t j = i + 1; while (j < m.size() && m[j].me != m[i].me) j++;
			if (j >= m.size() || m[j].turn != m[i].turn || !acted[i] || m[i].win - m[j].win < g_surprise.drop) continue;
			found++; int left = g_surprise.back;
			for (size_t k = i + 1; k-- > 0 && left > 0;) { if (m[k].me != m[i].me) continue; if (m[k].turn != m[i].turn) break; if (m[k].open) { marked.insert(k); left--; } if (m[k].main) break; }   // back to the move of the main or battle phase that started it
		}
		return found;
	}
};
struct SurpriseMaker : NetAgent {
	const Brain* brains[2] = {nullptr, nullptr}; SurpriseGame* game = nullptr; SurpriseCounts* n_ = nullptr; std::deque<Lesson>* lessons = nullptr; std::mt19937_64* luck = nullptr; int last_type = 0;
	SurpriseMaker(uint64_t s, const nn::Net* n, Brain b) : NetAgent(s, n, std::move(b)) { keep_last = true; }
	double once(const GameView& v, uint8_t me, const std::vector<uint8_t>& resp, uint64_t seed, int salt) {   // one play-out to the end of the duel, in a copy
		int fds[2]; if (pipe(fds)) return -1;
		fflush(nullptr); pid_t pid = fork();
		if (pid == 0) { close(fds[0]); alarm(20); g_search.horizon = 1000; double val = rollout(v.duel, v, me, resp, seed, brains, v.lp[0], v.lp[1], salt); ssize_t w = write(fds[1], &val, sizeof val); (void)w; _exit(0); }
		close(fds[1]); double val = -1; if (pid > 0 && read(fds[0], &val, sizeof val) != (ssize_t)sizeof val) val = -1;
		close(fds[0]); if (pid > 0) waitpid(pid, nullptr, 0);
		return val;
	}
	struct Tried { size_t opt; double sum = 0; int n = 0; double win() const { return n ? sum / n : -1; } };
	void play_all(const GameView& v, uint8_t me, std::vector<Tried*> t, int per) {   // every choice gets the same luck
		uint64_t l0 = (*luck)(); for (int k = 0; k < per; k++) for (Tried* x : t) { double r = once(v, me, last_q.resp[x->opt], l0 + (uint64_t)k * 7919, k); if (r >= 0) { x->sum += r; x->n++; } }
	}
	double versus(const GameView& v, uint8_t me, size_t a, size_t b, int games) {
		double d = 0; int c = 0; uint64_t l0 = (*luck)();
		for (int k = 0; k < games; k++) { uint64_t l = l0 + (uint64_t)k * 7919; double x = once(v, me, last_q.resp[a], l, k), y = once(v, me, last_q.resp[b], l, k); if (x >= 0 && y >= 0) { d += x - y; c++; } }
		return c * 2 >= games ? d / c : -1;
	}
	std::vector<size_t> choices(const std::vector<std::vector<uint8_t>>& allowed) const {   // what the network finds at least a little plausible, best first
		std::vector<size_t> c; double top = -1e30, sum = 0;
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i]) top = std::max(top, (double)last_logit[i]);
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i]) sum += std::exp(last_logit[i] - top);
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i] && std::exp(last_logit[i] - top) / sum >= g_surprise.min_prob && std::find(allowed.begin(), allowed.end(), last_q.resp[i]) != allowed.end()) c.push_back(i);
		std::sort(c.begin(), c.end(), [&](size_t a, size_t b) { return last_logit[a] > last_logit[b]; });
		return c;
	}
	void teach(uint8_t me, size_t to, double push) {
		Lesson L; L.s = last_q.s; L.me = me; L.v_search = 0.5f; double top = -1e30, sum = 0;   // no opinion about winning: learned with --value-weight 0
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i]) top = std::max(top, (double)last_logit[i]);
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i]) sum += std::exp(last_logit[i] - top);
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i]) { L.opts.push_back(last_q.opts[i]); L.pi.push_back((float)((1 - push) * std::exp(last_logit[i] - top) / sum + (i == to ? push : 0))); }
		lessons->push_back(std::move(L)); n_->lessons++;
	}
	void look(const GameView& v, uint8_t me, const std::vector<uint8_t>& base, const std::vector<std::vector<uint8_t>>& allowed) {
		std::vector<size_t> c = choices(allowed); size_t own = last_q.opts.size();
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i] && last_q.resp[i] == base) { own = i; break; }
		if (own == last_q.opts.size()) return;
		for (size_t i = 0; i < last_q.opts.size(); i++) if (!last_out[i] && last_logit[i] > last_logit[own]) return;   // a random try, not what it thinks best: nothing to correct
		c.erase(std::remove(c.begin(), c.end(), own), c.end()); if ((int)c.size() > g_surprise.options - 1) c.resize((size_t)g_surprise.options - 1); if (c.empty()) return;
		n_->looked++; n_->by_type[last_type]++; std::vector<Tried> t; t.push_back({own}); for (size_t i : c) t.push_back({i});
		std::vector<Tried*> live; for (auto& x : t) live.push_back(&x);
		play_all(v, me, live, g_surprise.first);
		std::sort(live.begin() + 1, live.end(), [](Tried* a, Tried* b) { return a->win() > b->win(); }); if (live.size() > 4) live.resize(4);
		play_all(v, me, live, g_surprise.second);
		Tried* best = live[1]; for (size_t i = 2; i < live.size(); i++) if (live[i]->win() > best->win()) best = live[i];
		if (best->win() - t[0].win() >= g_surprise.least) {
			n_->promising++; double d = versus(v, me, best->opt, own, g_surprise.confirm);
			if (d >= g_surprise.least) {
				n_->kept++; n_->kept_type[last_type]++; n_->promise += d; teach(me, best->opt, g_surprise.push);
				if (std::uniform_real_distribution<double>(0, 1)(*luck) < g_surprise.control) { double g = versus(v, me, best->opt, own, g_surprise.confirm); if (g > -1) { n_->controlled++; n_->gain += g; } }
			}
		} else teach(me, own, 0);
	}
	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		last_ok = false; std::vector<uint8_t> base = NetAgent::respond(type, p, n, attempt, v);
		if (attempt > 0 || !game) return base;
		last_type = type; const uint8_t me = n ? p[0] & 1 : 0; const bool main = type == MSG_SELECT_IDLECMD || type == MSG_SELECT_BATTLECMD;
		int32_t val = -1; if (base.size() >= 4) std::memcpy(&val, base.data(), 4);
		if (game->pass == 1 && type == MSG_SELECT_CHAIN && val >= 0) for (size_t i = game->m.size(); i-- > 0;) if (game->m[i].me != me) { game->acted[i] = 1; break; }   // an answer to the other player's last decision
		if (!last_ok) return base;
		const size_t i = game->at++;
		if (game->pass == 1) {
			bool open = false; if (!last_q.multi) { int k = 0; for (char o : last_out) k += !o; open = k > 1; }
			game->m.push_back({me, type, (int)v.turn, 0.5f + 0.5f * last_value, main, open}); game->acted.push_back(0); return base;
		}
		if (i >= game->m.size() || game->m[i].me != me || game->m[i].type != type || std::abs(game->m[i].win - (0.5f + 0.5f * last_value)) > 1e-4f) { n_->lost_track++; game->marked.clear(); game->at = game->m.size(); return base; }
		if (game->marked.count(i) && std::chrono::steady_clock::now() < g_surprise.until) {
			auto allowed = last_q.resp; if (type == MSG_SELECT_IDLECMD) { allowed = search_options(type, p, n); drop_idle_end(v.duel, type, p, n, allowed); }   // every kind of choice, also which card to target (search_options leaves those out)
			std::map<uint32_t, int> act = activations; look(v, me, base, allowed); activations = act;
		}
		return base;
	}
};
} // namespace ygosim
