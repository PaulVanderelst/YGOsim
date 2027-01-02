// Self-play learning for the "net" player (runner/net.h).
//
//   learn train --decks DIR --cdb DIR --scripts DIR --in NET --out NET --minutes M [--threads T] [--seed S] [--pool FILE,FILE] [--games N]
//   learn eval  --decks DIR ... --in NET --games N [--against heuristic|NETFILE] [--only deck,deck] [--json FILE]
//   learn surprises --in NET --out FILE.les --minutes M [--json FILE]   lessons from decisions the opponent's answer punished (runner/surprise.h)
//   learn audit   --decks DIR ... --in NET --games N [--only deck,deck] [--json FILE]     counts questionable plays, network and rules
//   learn average --out NET NET NET ...      mean of networks trained in parallel from the same start
//
// Every decision of every game is kept with what the network expected at that moment. When the game is over, each decision
// is judged by how the chance to win developed afterwards (generalized advantage estimation), and the network makes the
// decisions that turned out better than expected more likely, the others less likely, in small safe steps (PPO).
// Opponents: itself, the rule-based player with its trained brains, and earlier versions of itself.
#include <chrono>
#include <deque>
#include <functional>
#include <thread>
#include "net.h"
#include "search.h"
#include "truth.h"
#include "expert.h"
#include "claude.h"
#include "plans.h"
#include "surprise.h"
using namespace ygosim;
using nn::Net; using nn::Decision;

static std::vector<Deck> g_decks;
static std::vector<Brain> g_brains;
static std::vector<Book> g_books;
static const nn::Net* g_book_only = nullptr;   // eval --book-side a: only this network uses the combo books (to measure them)
static uint64_t g_flags = DUEL_MODE_MR3;

// A few card combinations make the engine loop forever inside one step; nothing can interrupt it. The watchdog notices that no
// game has ended for a while and calls `g_stuck` (save what we have and stop the program).
static std::atomic<long> g_alive{0};
static std::atomic<bool> g_watch{false};
static std::function<void()> g_stuck;
static void watchdog(int seconds) {
	std::thread([seconds] {
		long last = -1; int same = 0;
		for (;;) {
			std::this_thread::sleep_for(std::chrono::seconds(1));
			long now = g_alive;
			same = (now == last && g_watch) ? same + 1 : 0; last = now;
			if (same >= seconds) { printf("a game is stuck in the engine: stopping here\n"); fflush(stdout); g_stuck(); fflush(stdout); _exit(75); }
		}
	}).detach();
}

// ---- counting questionable plays (mode "audit"), for any player, from the questions and answers only
struct Audit {
	std::map<std::string, long> n;
	std::map<uint32_t, long> extra;            // monsters Special Summoned from the Extra Deck
	void add(const char* k, long v = 1) { n[k] += v; }
	void merge(const Audit& o) { for (auto& [k, v] : o.n) n[k] += v; for (auto& [k, v] : o.extra) extra[k] += v; }
};
static bool named(uint32_t code, const char* name) { return code && card_name(code) == name; }
static void audit_answer(Audit& a, uint8_t type, const std::vector<uint8_t>& q, const std::vector<uint8_t>& resp, const GameView& v) {
	if (resp.size() < 4 || q.empty()) return;
	int32_t val; std::memcpy(&val, resp.data(), 4);
	uint8_t me = q[0] & 1, op = (uint8_t)(1 - me);
	Rd r(q.data(), q.size()); r.get<uint8_t>();
	int wmin = 99999; bool any = false;
	auto walls = [&] { for (auto& m : query_monsters(v.duel, op)) if (m.present) { any = true; wmin = std::min(wmin, (m.pos & POS_FACEUP) ? ((m.pos & POS_ATTACK) ? m.atk : m.def) : 99998); } };
	if (type == MSG_SELECT_BATTLECMD) {
		walls();
		auto mine = query_monsters(v.duel, me);
		uint32_t c = r.get<uint32_t>(); r.skip(19 * (size_t)c);
		uint32_t k = r.get<uint32_t>(); bool direct = false, safe = false; int sum = 0;
		for (uint32_t i = 0; i < k && r.ok; i++) { r.get<uint32_t>(); r.skip(2); uint8_t sq = r.get<uint8_t>(), d = r.get<uint8_t>(); int at = sq < mine.size() ? mine[sq].atk : 0; if ((d || !any) && at > 0) { direct = true; sum += at; } else if (at > wmin) safe = true; }
		if (k == 0) return;
		bool leave = (val & 0xffff) >= 2;
		bool traps = count_cards(v.duel, op, LOCATION_SZONE) > 0;
		if (direct) { a.add("direct attack possible"); if (leave) { a.add("direct attack not made"); if (!traps) a.add("direct attack not made, opponent has no set card"); } }
		if (direct && sum >= v.lp[op]) { a.add("winning attack possible"); if (leave) a.add("winning attack not made"); }
		if (safe && !direct) { a.add("winning battle possible"); if (leave) a.add("winning battle not fought"); }
	} else if (type == MSG_SELECT_IDLECMD) {
		int cnt[6] = {0}, hand_act = 0; static const size_t ex[6] = {6, 6, 3, 6, 6, 15};
		for (int t = 0; t < 6; t++) { uint32_t c = r.get<uint32_t>(); cnt[t] = (int)c; for (uint32_t i = 0; i < c && r.ok; i++) { r.get<uint32_t>(); size_t at = r.i; r.get<uint8_t>(); uint8_t loc = r.get<uint8_t>(); r.i = at; r.skip(ex[t]); if (t == 5 && loc == LOCATION_HAND) hand_act++; } }
		uint8_t bp = r.get<uint8_t>();
		if ((val & 0xffff) == 7) {
			a.add("turns ended");
			int mon = count_cards(v.duel, me, LOCATION_MZONE);
			if (cnt[0] + cnt[3] > 0 && mon == 0) a.add("turn ended with an empty field and a monster to summon");
			if (cnt[1] > 0) a.add("turn ended with a Special Summon left");
			if (hand_act > 0) a.add("turn ended with a card in hand to activate");
			if (cnt[4] > 0) a.add("turn ended with a Spell/Trap to set");
			if (bp && v.phase == PHASE_MAIN1) { walls(); int sum = 0; for (auto& m : query_monsters(v.duel, me)) if (m.present && (m.pos & POS_FACEUP_ATTACK)) sum += std::max(0, m.atk);
				if (!any && sum > 0) { a.add("turn ended without battle on an empty field"); if (sum >= v.lp[op]) a.add("turn ended without a possible winning attack"); } }
		}
	}
}

static double g_explore_any = 0, g_explore_extra = 0;
struct Seat { int deck; const Net* net; double temp; std::vector<Decision>* rec; long decided = 0, differs = 0; Audit* audit = nullptr;
	std::function<std::unique_ptr<HeuristicAgent>(uint64_t)> make;   // another kind of player (thinking players in mode "expert")
	std::function<void(const GameView&, uint8_t)>* observe = nullptr; // sees every question (mode "belief")
	const std::vector<uint8_t>* forgot = nullptr;                     // cards it doesn't know in this game (by the network's card number)
};
static uint32_t g_watch_card = 0; static std::atomic<long> g_watched[2]; static std::atomic<double> g_watch_luck{0};
static double g_game_seconds = 20;   // a game that takes longer: the player whose turn it is loses (stalling)

// One game; returns 1 / 0 / 0.5 for player 0 (goes first), -1 on an engine error.
static double play(Seat seat[2], uint64_t seed) {
	const Deck* dk[2] = {&g_decks[seat[0].deck], &g_decks[seat[1].deck]};
	std::unique_ptr<HeuristicAgent> ag[2];
	NetAgent* na[2] = {nullptr, nullptr};
	for (int p = 0; p < 2; p++) {
		uint64_t s = seed * 7919 + (p ? 101 : 13);
		if (seat[p].make) ag[p] = seat[p].make(s);
		else if (seat[p].net) { auto a = std::make_unique<NetAgent>(s, seat[p].net, g_brains[seat[p].deck]); a->temperature = seat[p].temp; a->explore_any = g_explore_any; a->explore_extra = g_explore_extra; a->record = seat[p].rec; a->observe = seat[p].observe; a->forgot = seat[p].forgot; na[p] = a.get(); ag[p] = std::move(a); }
		else ag[p] = std::make_unique<HeuristicAgent>(s, g_brains[seat[p].deck]);
		if (!g_books[seat[p].deck].empty() && (!g_book_only || seat[p].net == g_book_only)) ag[p]->book = &g_books[seat[p].deck];
	}
	OCG_Duel duel = create_duel(dk, seed, g_flags);
	if (!duel) return -1;
	GameView view; view.duel = duel;
	std::set<uint32_t> exd[2]; for (int p = 0; p < 2; p++) exd[p].insert(dk[p]->extra.begin(), dk[p]->extra.end());
	uint8_t act_loc = 0;
	std::vector<uint32_t> dc[2];
	for (int p = 0; p < 2; p++) { dc[p] = dk[p]->main; dc[p].insert(dc[p].end(), dk[p]->extra.begin(), dk[p]->extra.end()); view.deck_cards[p] = &dc[p]; }
	OCG_StartDuel(duel);
	std::vector<uint8_t> req; uint8_t rt = 0; int attempts = 0;
	double result = -2;
	auto began = std::chrono::steady_clock::now();
	for (long iter = 0; iter < 60000 && result == -2; iter++) {
		// a few card combinations loop for minutes: the player whose turn it is loses
		if ((iter & 63) == 0 && std::chrono::duration<double>(std::chrono::steady_clock::now() - began).count() > g_game_seconds) { result = view.turn_player == 0 ? 0 : 1; break; }  // stalling loses
		int st = OCG_DuelProcess(duel);
		uint32_t len = 0;
		const uint8_t* buf = (const uint8_t*)OCG_DuelGetMessage(duel, &len);
		uint32_t pos = 0; uint8_t lt = 0; const uint8_t* lpp = nullptr; size_t ll = 0;
		while (buf && pos + 5 <= len) {
			uint32_t m; std::memcpy(&m, buf + pos, 4);
			if (m == 0 || pos + 4 + m > len) break;
			uint8_t t = buf[pos + 4]; const uint8_t* pl = buf + pos + 5; size_t pln = m - 1;
			Rd r(pl, pln);
			switch (t) {
			case MSG_WIN: { uint8_t w = r.get<uint8_t>(); result = w == 0 ? 1 : w == 1 ? 0 : 0.5; break; }
			case MSG_NEW_TURN: view.turn++; view.turn_player = r.get<uint8_t>() & 1; view.attack_declared = false; ag[0]->on_new_turn(); ag[1]->on_new_turn(); if (view.turn > 60) result = 0.5; break;
			case MSG_NEW_PHASE: view.phase = r.get<uint16_t>(); view.summoned_by = 2; if (!(view.phase & (PHASE_BATTLE_STEP | PHASE_DAMAGE | PHASE_DAMAGE_CAL))) view.attack_declared = false; break;
			case MSG_HINT: { uint8_t ht = r.get<uint8_t>(), hp = r.get<uint8_t>(); uint64_t d = r.get<uint64_t>(); if (ht == HINT_SELECTMSG && hp <= 1) view.hint[hp] = d; break; }
			case MSG_SUMMONING: case MSG_SPSUMMONING: case MSG_FLIPSUMMONING: { uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r); if (r.ok && l.con <= 1) { view.on_summon(l.con, t == MSG_SUMMONING); if (t == MSG_SPSUMMONING && seat[l.con].audit && exd[l.con].count(code)) seat[l.con].audit->extra[code]++; } break; }
			case MSG_CHAINING: { uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r); uint8_t tc = r.get<uint8_t>(); uint8_t w = tc <= 1 ? tc : l.con; view.chain.push_back(w); r.skip(5); view.on_chaining(code, w, r.get<uint64_t>()); view.summoned_by = 2; act_loc = l.loc;
				if (w <= 1 && seat[w].audit) {
					Audit& a = *seat[w].audit;
					if (named(code, "Mystical Space Typhoon")) a.add("Mystical Space Typhoon used");
					if (named(code, "Breakthrough Skill") && l.loc == LOCATION_GRAVE) {
						a.add("Breakthrough Skill used from the GY");
						int mine = 0, op = 0; for (auto& m : query_monsters(duel, w)) mine += m.present; for (auto& m : query_monsters(duel, (uint8_t)(1 - w))) op += m.present;
						if (mine == 0) a.add("... with no monster of ours on the field");
						if (view.phase == PHASE_MAIN2 || view.phase == PHASE_END) a.add("... after our Battle Phase");
					}
				}
				break; }
			case MSG_BECOME_TARGET: {
				uint32_t cnt = r.get<uint32_t>(); auto it = g_targets.find(view.acting_code); uint8_t w = view.acting_player;
				if (g_watch_card && w <= 1) {   // eval --watch-target CODE: how often do the opponents aim at this face-up monster when there is another one?
					auto M = query_monsters(duel, (uint8_t)(1 - w)); int up = 0, all_m = 0; for (auto& m : M) { all_m += m.present; up += m.present && m.code == g_watch_card && (m.pos & 5); }
					if (up && all_m > up) { Rd q = r; for (uint32_t i = 0; i < cnt && q.ok; i++) { Loc l = read_loc(q); if (!q.ok || l.con == w || l.loc != LOCATION_MZONE) continue; g_watched[0]++; g_watched[1] += l.seq < M.size() && M[l.seq].code == g_watch_card; g_watch_luck = g_watch_luck + (double)up / all_m; } }
				}
				if (w > 1 || !seat[w].audit || it == g_targets.end() || it->second.aim <= 0) break;
				for (uint32_t i = 0; i < cnt && r.ok; i++) { Loc l = read_loc(r); if (!r.ok || !(l.loc & LOCATION_ONFIELD)) continue;
					seat[w].audit->add("harmful effects aimed");
					if (l.con == w) { seat[w].audit->add("harmful effects aimed at our own card"); if (named(view.acting_code, "Mystical Space Typhoon")) { seat[w].audit->add("Mystical Space Typhoon on our own card");
						auto z = query_codes(duel, w, LOCATION_SZONE); uint32_t c = l.seq < z.size() ? z[l.seq] : 0; std::string nm = c ? card_name(c) : "?"; if (nm.find("Artifact") == std::string::npos && !g_floats.count(c)) seat[w].audit->add("... and that card gives nothing back"); } }
				}
				break; }
			case MSG_CHAIN_SOLVING: view.on_chain_solving(r.get<uint8_t>()); break;
			case MSG_CHAIN_SOLVED: view.on_chain_solved(); break;
			case MSG_MOVE: { uint32_t code = r.get<uint32_t>(); Loc from = read_loc(r), to = read_loc(r); if (r.ok) view.on_move(code, from, to); break; }
			case MSG_CHAIN_END: view.chain.clear(); view.on_chain_end(); break;
			case MSG_ATTACK: view.attack_declared = true; break;
			case MSG_DAMAGE: case MSG_PAY_LPCOST: { uint8_t p = r.get<uint8_t>() & 1; view.lp[p] -= (int)r.get<uint32_t>(); break; }
			case MSG_RECOVER: { uint8_t p = r.get<uint8_t>() & 1; view.lp[p] += (int)r.get<uint32_t>(); break; }
			case MSG_LPUPDATE: { uint8_t p = r.get<uint8_t>() & 1; view.lp[p] = (int)r.get<uint32_t>(); break; }
			default: break;
			}
			lt = t; lpp = pl; ll = pln; pos += 4 + m;
		}
		if (result != -2) break;
		if (st == OCG_DUEL_STATUS_END) { result = 0.5; break; }
		if (st == OCG_DUEL_STATUS_AWAITING) {
			if (lt == MSG_RETRY) attempts++; else { attempts = 0; rt = lt; req.assign(lpp, lpp + ll); }
			if (attempts > 60) { result = -1; break; }
			uint8_t who = req.empty() ? 0 : (req[0] & 1);
			if (rt == MSG_SELECT_IDLECMD || rt == MSG_SELECT_BATTLECMD) view.summoned_by = 2;
			std::vector<uint8_t> a = ag[who]->respond(rt, req.data(), req.size(), attempts, view);
			if (seat[who].audit && attempts == 0) audit_answer(*seat[who].audit, rt, req, a, view);
			OCG_DuelSetResponse(duel, a.data(), (uint32_t)a.size());
		}
	}
	g_alive++;
	OCG_DestroyDuel(duel);
	for (int p = 0; p < 2; p++) if (na[p]) { seat[p].decided = na[p]->decided; seat[p].differs = na[p]->differs; }
	return result == -2 ? 0.5 : result;
}

template<class F> static void parallel(int threads, F f) { std::vector<std::thread> t; for (int i = 0; i < threads; i++) t.emplace_back(f, i); for (auto& x : t) x.join(); }

static void judge(std::vector<Decision>& d, double won, float lambda) {
	float target = (float)(2 * won - 1), gae = 0, next = target;
	for (size_t i = d.size(); i-- > 0;) {
		float delta = next - d[i].value;               // the last decision looks at the real result, the others at the next expectation
		gae = delta + lambda * gae;
		d[i].adv = gae; d[i].ret = std::max(-1.0f, std::min(1.0f, gae + d[i].value));
		next = d[i].value;
	}
}

struct Adam {
	std::vector<std::vector<float>> m, v; long t = 0;
	template<class M> void step(M& n, std::vector<std::vector<float>>& g, float lr) {
		if (m.empty()) for (auto& q : n.p) { m.emplace_back(q.n, 0.0f); v.emplace_back(q.n, 0.0f); }
		t++;
		double norm = 0; for (auto& q : g) for (float x : q) norm += (double)x * x;
		norm = std::sqrt(norm);
		float clip = norm > 0.5 ? (float)(0.5 / norm) : 1.0f;
		float c1 = 1 - std::pow(0.9f, (float)t), c2 = 1 - std::pow(0.999f, (float)t);
		for (size_t k = 0; k < g.size(); k++) {
			float *w = n.p[k].w.data(), *mm = m[k].data(), *vv = v[k].data(); const float* gg = g[k].data(); size_t N = g[k].size();
			for (size_t i = 0; i < N; i++) { float x = gg[i] * clip; mm[i] = 0.9f * mm[i] + 0.1f * x; vv[i] = 0.999f * vv[i] + 0.001f * x * x; w[i] -= lr * (mm[i] / c1) / (std::sqrt(vv[i] / c2) + 1e-6f); }
		}
	}
};
struct PpoStats { double read = 0; long reads = 0; double kl = 0, ent = 0, vloss = 0, var = 0, clipped = 0; long n = 0; };

// The knowing side teaches the forgetful side (--read W): the same decision once more, as if the cards of one of the two decks had never been
// seen. The network should then choose and judge as it does with full knowledge (its own answer, not a person's and not a rule), so what is
// printed on a card must lead to what was learned about it. Reserved decks (tests/unknown-decks/reserved.txt) are never practised.
struct Reading { bool practice = false; float l2 = 0, drop = 0; int part = 13; bool only = false; float weight = 0, share = 0.5f; std::vector<std::vector<uint16_t>> own, all; std::vector<uint8_t> reserved; double loss = 0; long n = 0; };
static Reading g_read; static double g_agree = 0;
static bool as_unknown(const Net& net, const Decision& d, Decision& o, std::vector<uint8_t>& lost, std::mt19937_64& r) {
	const int deck = d.deck[r() % 10 < 6 ? 0 : 1]; if (deck < 0) return false;
	const uint16_t C = (uint16_t)net.vocab.size(); lost.assign(C, 0);
	const bool whole = r() % 4 != 0; const uint64_t part = 30 + r() % 70; size_t k = 0;
	for (uint16_t i : whole ? g_read.own[(size_t)deck] : g_read.all[(size_t)deck]) if ((whole || r() % 100 < part) && !g_read.reserved[i]) { lost[i] = 1; k++; }
	if (!k) return false;
	o.s = d.s; o.opts = d.opts; bool any = false;
	auto turn = [&](uint16_t& c) { if (c < C && lost[c]) { c = (uint16_t)(c + C); any = true; } };
	for (auto& [z, c] : o.s.cards) turn(c);
	for (auto& e : o.s.ents) turn(e.card);
	for (auto& x : o.opts) turn(x.card);
	return any;
}

static PpoStats ppo(Net& net, Adam& opt, std::vector<Decision>& data, int threads, int epochs, size_t mb, float lr, float ent_c, std::mt19937_64& rng, bool value_only) {
	double mean = 0, sq = 0;
	for (auto& d : data) { mean += d.adv; sq += (double)d.adv * d.adv; }
	mean /= (double)data.size(); float sd = (float)std::sqrt(std::max(1e-6, sq / (double)data.size() - mean * mean));
	std::vector<uint32_t> order(data.size()); std::iota(order.begin(), order.end(), 0u);
	struct W { std::vector<std::vector<float>> g; std::vector<float> ge; PpoStats s; };
	std::vector<W> w((size_t)threads);
	for (auto& x : w) for (auto& q : net.p) x.g.emplace_back(q.n, 0.0f);
	PpoStats out;
	const float drop_before = net.read_drop; if (g_read.weight > 0 && g_read.drop > 0) { net.read_drop = g_read.drop; net.refresh(); }   // only while learning, not while playing
	for (int e = 0; e < epochs; e++) {
		double kl0 = 0; long n0 = 0; for (auto& x : w) { kl0 += x.s.kl; n0 += x.s.n; }
		std::shuffle(order.begin(), order.end(), rng);
		for (size_t at = 0; at + mb / 2 < order.size(); at += mb) {
			size_t end = std::min(order.size(), at + mb);
			float scale = 1.0f / (float)(end - at);
			const uint64_t rng_seed = rng();
			parallel(threads, [&](int th) {
				W& x = w[(size_t)th];
				for (auto& q : x.g) std::fill(q.begin(), q.end(), 0.0f);
				x.ge.assign(net.emb.size(), 0.0f);
				Net::Cache c, c2; std::vector<float> dl, pr; Decision o2; std::vector<uint8_t> lost; std::mt19937_64 r2(rng_seed + at * 31 + (size_t)th);
				for (size_t i = at + (size_t)th; i < end; i += (size_t)threads) {
					Decision& d = data[order[i]];
					net.forward(d.s, d.opts, c);
					size_t n = d.opts.size();
					float best = *std::max_element(c.logit.begin(), c.logit.begin() + (long)n), sum = 0;
					pr.assign(n, 0); for (size_t k = 0; k < n; k++) sum += pr[k] = std::exp(c.logit[k] - best);
					float ent = 0; for (size_t k = 0; k < n; k++) { pr[k] /= sum; if (pr[k] > 1e-8f) ent -= pr[k] * std::log(pr[k]); }
					float lp = (c.logit[(size_t)d.chosen] - best - std::log(sum)), ratio = std::exp(std::min(5.0f, lp - d.logp)), adv = (d.adv - (float)mean) / sd;
					bool clipd = (adv > 0 && ratio > 1.2f) || (adv < 0 && ratio < 0.8f);
					dl.assign(n, 0);
					// A random try that went badly: the option is already (almost) never played, pushing it further down has no end and
					// distorts everything else (this ruined generations 9 and 10).
					bool mute = d.explored && adv < 0 && pr[(size_t)d.chosen] < 0.02f;
					// practice: wins and losses teach the reader as well, in every decision with an unknown card
					bool unknown = false; if (g_read.practice) { const size_t C = net.vocab.size(); for (auto& o : d.opts) unknown |= o.card >= C; for (auto& e : d.s.ents) unknown |= e.card >= C; }
					if (!value_only && !mute && (!g_read.only || unknown)) for (size_t k = 0; k < n; k++) {
						float g = 0;
						if (!clipd) g = -adv * ratio * ((k == (size_t)d.chosen) - pr[k]);
						g += ent_c * pr[k] * (std::log(std::max(pr[k], 1e-9f)) + ent);   // keep trying things
						dl[k] = g * scale;
					}
					float ve = c.v - d.ret;
					if (!g_read.only || unknown) net.backward(d.s, d.opts, c, ve * scale, dl, x.g, x.ge);
					if (g_read.weight > 0 && !value_only && (r2() % 1000) < 1000 * g_read.share && as_unknown(net, d, o2, lost, r2)) {
						net.forward(o2.s, o2.opts, c2);
						float b2 = *std::max_element(c2.logit.begin(), c2.logit.begin() + (long)n), s2 = 0, kl = 0;
						for (size_t k = 0; k < n; k++) s2 += dl[k] = std::exp(c2.logit[k] - b2);
						for (size_t k = 0; k < n; k++) { float q = dl[k] / s2; if (pr[k] > 1e-6f) kl += pr[k] * (std::log(pr[k]) - std::log(std::max(q, 1e-9f))); dl[k] = (q - pr[k]) * scale * g_read.weight; }
						net.backward(o2.s, o2.opts, c2, (c2.v - c.v) * scale * g_read.weight, dl, x.g, x.ge);
						x.s.read += kl; x.s.reads++;
					}
					x.s.n++; x.s.kl += d.logp - lp; x.s.ent += ent; x.s.vloss += ve * ve; x.s.clipped += clipd; 
				}
				// gradient of the card vectors -> learned part and property weights
				net.backward_cards(x.ge, x.g);
			});
			for (int th = 1; th < threads; th++) for (size_t k = 0; k < net.p.size(); k++) for (size_t i = 0; i < w[0].g[k].size(); i++) w[0].g[k][i] += w[(size_t)th].g[k][i];
			// Only the card reader learns from the lessons in reading: they never change how known cards are played
			if (g_read.only) for (int k = 0; k < Net::NP; k++) if (!Net::reads(k)) std::fill(w[0].g[(size_t)k].begin(), w[0].g[(size_t)k].end(), 0.0f);
			if (g_read.only) { if (!(g_read.part & 1)) std::fill(w[0].g[Net::TR].begin(), w[0].g[Net::TR].end(), 0.0f); if (!(g_read.part & 2)) std::fill(w[0].g[Net::U].begin(), w[0].g[Net::U].end(), 0.0f); if (!(g_read.part & 4)) std::fill(w[0].g[Net::WFR].begin(), w[0].g[Net::WFR].end(), 0.0f); if (!(g_read.part & 8)) std::fill(w[0].g[Net::KR].begin(), w[0].g[Net::KR].end(), 0.0f); if (!(g_read.part & 16)) std::fill(w[0].g[Net::WAR].begin(), w[0].g[Net::WAR].end(), 0.0f); if (!(g_read.part & 32)) std::fill(w[0].g[Net::KA].begin(), w[0].g[Net::KA].end(), 0.0f); }
			opt.step(net, w[0].g, lr);
			if (g_read.only && g_read.l2 > 0) for (int k : {(int)Net::WAR, (int)Net::KA, (int)Net::KR, (int)Net::TR, (int)Net::U, (int)Net::WFR, (int)Net::V}) for (float& x : net.p[(size_t)k].w) x *= 1 - lr * g_read.l2;
			if (net.read_drop > 0) net.ghost_seed = rng();
			net.refresh();
		}
		double kl1 = -kl0; long n1 = -n0; for (auto& x : w) { kl1 += x.s.kl; n1 += x.s.n; }
		if (!value_only && kl1 / (double)std::max(1L, n1) > 0.02) break;  // moved far enough from the player that made these games
	}
	if (net.read_drop != drop_before) { net.read_drop = drop_before; net.refresh(); }
	for (auto& x : w) { out.n += x.s.n; out.kl += x.s.kl; out.ent += x.s.ent; out.vloss += x.s.vloss; out.clipped += x.s.clipped; out.read += x.s.read; out.reads += x.s.reads; }
	double rm = 0, rs = 0; for (auto& d : data) { rm += d.ret; rs += (double)d.ret * d.ret; } rm /= (double)data.size(); out.var = rs / (double)data.size() - rm * rm;
	return out;
}

// ---- unknown cards: how well does the network play a deck it knows only from the printed cards?
// Its "own" cards (played by no deck of another family) get back what add_cards() gives a card nobody has seen; staples stay known.
static std::vector<std::string> g_family;                 // per deck: its #family, or its name
static std::string deck_family(const std::string& path, const std::string& name) {
	std::ifstream f(path); std::string l, r = name;
	while (std::getline(f, l)) if (l.rfind("#family ", 0) == 0) { r = l.substr(8); while (!r.empty() && (r.back() == '\r' || r.back() == ' ')) r.pop_back(); break; }
	for (char& c : r) c = (char)std::tolower((unsigned char)c);
	return r;
}
static std::vector<uint32_t> own_cards(size_t deck) {
	std::set<uint32_t> mine, others;
	for (size_t i = 0; i < g_decks.size(); i++) for (auto* v : {&g_decks[i].main, &g_decks[i].extra}) for (uint32_t c : *v) { if (i == deck) mine.insert(Net::canon(c)); if (g_family[i] != g_family[deck]) others.insert(Net::canon(c)); }
	std::vector<uint32_t> r; for (uint32_t c : mine) if (!others.count(c)) r.push_back(c);
	return r;
}
static Net forget(const Net& n, const std::vector<uint32_t>& cards, uint64_t seed) {
	Net r = n; std::mt19937_64 g(seed); std::normal_distribution<float> nd(0, 0.02f);   // as in Net::add_cards
	(void)g; (void)nd; r.ghost_seed = seed; r.refresh();
	for (uint32_t c : cards) if (size_t i = r.known(c)) r.as_read(i);
	r.refresh();
	return r;
}

struct Eval { std::vector<double> win; std::vector<int> n; long decided = 0, differs = 0; };
static Eval* g_eval = nullptr;
// `a` (no exploration) against `b` (nullptr = rule-based player with brains). same = mirror matches, else random deck pairs.
static Eval evaluate(const Net* a, const Net* b, int per_deck, bool same, const std::vector<int>& decks, int threads, uint64_t seed, const std::vector<Net>* per = nullptr) {   // per: player A's network for each deck
	static Eval e; e = Eval(); g_eval = &e; e.win.assign(g_decks.size(), 0); e.n.assign(g_decks.size(), 0);
	std::atomic<int> next{0}; std::mutex mu; int total = per_deck * (int)decks.size();
	parallel(threads, [&](int) {
		for (;;) {
			int i = next++; if (i >= total) return;
			int d = decks[(size_t)(i / per_deck)], k = i % per_deck;
			uint64_t s = seed * 1000003 + (uint64_t)(d * 100000 + k / 2);           // same cards twice, once from each side
			uint64_t x = s; int o = same ? d : (int)(splitmix(x) % g_decks.size());
			Seat st[2]; int me = k & 1; st[me] = {d, per ? &(*per)[(size_t)d] : a, 0, nullptr}; st[1 - me] = {o, b, 0, nullptr};
			double r = play(st, s);
			if (r < 0) continue;
			std::lock_guard<std::mutex> l(mu);
			e.win[(size_t)d] += me == 0 ? r : 1 - r; e.n[(size_t)d]++; e.decided += st[me].decided; e.differs += st[me].differs;
		}
	});
	return e;
}
// ---------------------------------------------------------------- mode "expert": learn from the thinking player
// Games: thinking player (runner/expert.h) on both sides. Every searched decision leaves a lesson; the network learns to give
// the corrected opinion directly (cross-entropy) and to predict the result (half the game's result, half the thinking's estimate).
using Args = std::map<std::string, std::string>;
static std::vector<std::string> split_list(const std::string& s) { std::vector<std::string> o; std::istringstream i(s); std::string x; while (std::getline(i, x, ',')) if (!x.empty()) o.push_back(x); return o; }
using Num = std::function<double(const char*, double)>;
static void fit_lessons(Net& net, Adam& opt, const std::deque<Lesson>& buf, int threads, int steps, size_t mb, float lr, float vw, std::mt19937_64& rng, double& kl, double& vloss, long& n) {
	struct W { std::vector<std::vector<float>> g; std::vector<float> ge; double kl = 0, vl = 0; long n = 0; };
	std::vector<W> w((size_t)threads);
	for (auto& x : w) for (auto& q : net.p) x.g.emplace_back(q.n, 0.0f);
	for (int st = 0; st < steps; st++) {
		std::vector<size_t> pick(mb); for (auto& i : pick) i = (size_t)(rng() % buf.size());
		float scale = 1.0f / (float)mb;
		parallel(threads, [&](int th) {
			W& x = w[(size_t)th];
			for (auto& q : x.g) std::fill(q.begin(), q.end(), 0.0f);
			x.ge.assign(net.emb.size(), 0.0f);
			Net::Cache c; std::vector<float> dl, pr;
			for (size_t k = (size_t)th; k < mb; k += (size_t)threads) {
				const Lesson& L = buf[pick[k]];
				net.forward(L.s, L.opts, c);
				size_t m = L.opts.size();
				float best = *std::max_element(c.logit.begin(), c.logit.begin() + (long)m), sum = 0;
				pr.assign(m, 0); for (size_t i = 0; i < m; i++) sum += pr[i] = std::exp(c.logit[i] - best);
				dl.assign(m, 0);
				for (size_t i = 0; i < m; i++) { pr[i] /= sum; dl[i] = (pr[i] - L.pi[i]) * scale; if (L.pi[i] > 1e-6f) x.kl += L.pi[i] * (std::log(L.pi[i]) - std::log(std::max(pr[i], 1e-9f))); }
				float target = 0.5f * L.z + 0.5f * (2 * L.v_search - 1), ve = c.v - target;
				net.backward(L.s, L.opts, c, vw * ve * scale, dl, x.g, x.ge);
				x.vl += ve * ve; x.n++;
			}
			net.backward_cards(x.ge, x.g);
		});
		for (int th = 1; th < threads; th++) for (size_t k = 0; k < net.p.size(); k++) for (size_t i = 0; i < w[0].g[k].size(); i++) w[0].g[k][i] += w[(size_t)th].g[k][i];
		opt.step(net, w[0].g, lr);
		net.refresh();
	}
	for (auto& x : w) { kl += x.kl; vloss += x.vl; n += x.n; }
}

// Lessons on disk (to train one network on the lessons of many machines): card codes, not indexes, so any network can read them.
static void save_lessons(const std::string& path, const Net& net, const std::deque<Lesson>& v) {
	std::ofstream f(path, std::ios::binary); if (!f) return;
	auto u32 = [&](uint32_t x) { f.write((const char*)&x, 4); }; auto fl = [&](float x) { f.write((const char*)&x, 4); };
	f.write("YGL3", 4); u32((uint32_t)v.size());
	for (const Lesson& L : v) {
		u32((uint32_t)L.s.cards.size()); for (auto& [z, i] : L.s.cards) { f.put((char)z); u32(net.vocab[i]); }
		std::vector<std::pair<uint8_t, float>> gz; for (int k = 0; k < nn::G; k++) if (L.s.g[k]) gz.push_back({(uint8_t)k, L.s.g[k]});
		u32((uint32_t)gz.size()); for (auto& [k, x] : gz) { f.put((char)k); fl(x); }
		auto effect = [&](uint16_t row) { u32(fx::g_fx_where[row].first); f.put((char)fx::g_fx_where[row].second); };   // card and number, not the row
		for (float x : L.s.g2) fl(x);
		effect(L.s.chain_fx); f.put((char)L.s.chain_opp);
		u32((uint32_t)L.s.ents.size());
		for (auto& e : L.s.ents) { u32(net.vocab[e.card]); int m = 0; for (float x : e.f) m += x != 0; f.put((char)m); for (int k = 0; k < nn::F; k++) if (e.f[k]) { f.put((char)k); fl(e.f[k]); } }
		u32((uint32_t)L.opts.size());
		for (size_t o = 0; o < L.opts.size(); o++) {
			u32(net.vocab[L.opts[o].card]); f.put((char)L.opts[o].at); effect(L.opts[o].fx); for (float x : L.opts[o].r) fl(x); fl(L.pi[o]);
			std::vector<std::pair<uint8_t, float>> xz; for (int k = 0; k < nn::X; k++) if (L.opts[o].x[k]) xz.push_back({(uint8_t)k, L.opts[o].x[k]});
			u32((uint32_t)xz.size()); for (auto& [k, x] : xz) { f.put((char)k); fl(x); }
		}
		fl(L.v_search); fl(L.z); f.put((char)L.me);
	}
}
static bool load_lessons(const std::string& path, const Net& net, std::deque<Lesson>& v) {
	std::ifstream f(path, std::ios::binary); if (!f) return false;
	char h[4]; f.read(h, 4); if (!f || std::memcmp(h, "YGL3", 4)) return false;
	auto u32 = [&]() { uint32_t x = 0; f.read((char*)&x, 4); return x; }; auto fl = [&]() { float x = 0; f.read((char*)&x, 4); return x; };
	uint32_t n = u32();
	for (uint32_t i = 0; i < n && f; i++) {
		Lesson L;
		uint32_t c = u32(); for (uint32_t k = 0; k < c && f; k++) { uint8_t z = (uint8_t)f.get(); L.s.cards.push_back({z, net.idx(u32())}); }
		uint32_t g = u32(); for (uint32_t k = 0; k < g && f; k++) { uint8_t j = (uint8_t)f.get(); float x = fl(); if (j < nn::G) L.s.g[j] = x; }
		auto effect = [&]() -> uint16_t { uint32_t c = u32(); int j = f.get(); auto* k = c ? fx::find(c) : nullptr; return k && j >= 0 && j < (int)k->e.size() ? (uint16_t)k->e[(size_t)j].row : (uint16_t)0; };
		for (float& x : L.s.g2) x = fl();
		L.s.chain_fx = effect(); L.s.chain_opp = (uint8_t)f.get();
		uint32_t en = u32(); for (uint32_t k = 0; k < en && f; k++) { nn::Ent e; e.card = net.idx(u32()); int m = f.get(); for (int q = 0; q < m && f; q++) { int j = f.get(); float x = fl(); if (j >= 0 && j < nn::F) e.f[(size_t)j] = x; } L.s.ents.push_back(e); }
		uint32_t o = u32();
		for (uint32_t k = 0; k < o && f; k++) {
			nn::Option op; op.card = net.idx(u32()); op.at = (int8_t)f.get(); if (op.at >= (int)L.s.ents.size()) op.at = -1; op.fx = effect(); for (float& x : op.r) x = fl(); L.pi.push_back(fl());
			uint32_t m = u32(); for (uint32_t q = 0; q < m && f; q++) { uint8_t j = (uint8_t)f.get(); float x = fl(); if (j < nn::X) op.x[j] = x; }
			L.opts.push_back(op);
		}
		L.v_search = fl(); L.z = fl(); L.me = (uint8_t)f.get();
		if (f && L.opts.size() >= 2) v.push_back(std::move(L));
	}
	return true;
}

// mode "fit": train a network on the saved lessons of many machines (the merge step of a generation)
static int fit_mode(Net& net, Args& a, const Num& num, int threads, uint64_t seed) {
	std::deque<Lesson> buf;
	for (auto& f : split_list(a["lessons"])) if (!load_lessons(f, net, buf)) fprintf(stderr, "skipped %s\n", f.c_str());
	if (buf.size() < 256) { printf("only %zu lessons: nothing learned\n", buf.size()); net.save_file(a["out"], false); return 0; }
	size_t mb = (size_t)num("minibatch", 256); int steps = std::max(1, (int)(num("epochs", 4) * (double)buf.size() / (double)mb));
	Adam opt; std::mt19937_64 rng(seed * 991 + 1);
	std::deque<Lesson> held; if (num("held", 0) > 0) { size_t h = (size_t)(num("held", 0) * (double)buf.size()); while (held.size() < h) { held.push_back(std::move(buf.back())); buf.pop_back(); } }   // the last lessons: other duels, never learned from
	for (auto& f : split_list(a["apart"])) if (!load_lessons(f, net, held)) fprintf(stderr, "skipped %s\n", f.c_str());   // --apart FILES: only to test on, never learned from
	auto gap = [&] { double s = 0; Net::Cache c; for (auto& L : held) { net.forward(L.s, L.opts, c); double top = -1e30, z = 0; size_t m = L.opts.size(); for (size_t i = 0; i < m; i++) top = std::max(top, (double)c.logit[i]); for (size_t i = 0; i < m; i++) z += std::exp(c.logit[i] - top); for (size_t i = 0; i < m; i++) if (L.pi[i] > 1e-6f) s += L.pi[i] * (std::log(L.pi[i]) - (c.logit[i] - top - std::log(z))); } return s / (double)std::max<size_t>(1, held.size()); };
	// of the lessons kept apart: how many choices that were wrong before are right now, and how many right ones were broken
	auto tops = [&] { std::vector<char> ok; Net::Cache c; for (auto& L : held) { net.forward(L.s, L.opts, c); size_t m = L.opts.size(); ok.push_back(std::max_element(c.logit.begin(), c.logit.begin() + (long)m) - c.logit.begin() == std::max_element(L.pi.begin(), L.pi.end()) - L.pi.begin()); } return ok; };
	std::vector<char> was = tops();
	if (!held.empty()) printf("lesson gap on %zu lessons kept apart: %.4f before", held.size(), gap());
	double kl = 0, vl = 0; long n = 0;
	fit_lessons(net, opt, buf, threads, steps, mb, (float)num("lr", 3e-4), (float)num("value-weight", 1.0), rng, kl, vl, n);
	if (!held.empty()) printf(", %.4f after\n", gap());
	if (!held.empty()) { auto is = tops(); long wrong = 0, fixed = 0, right = 0, broken = 0; for (size_t k = 0; k < is.size(); k++) { if (was[k]) { right++; broken += !is[k]; } else { wrong++; fixed += is[k]; } }
		printf("kept apart: %ld of %ld wrong choices fixed (%.1f%%), %ld of %ld right ones broken (%.1f%%)\n", fixed, wrong, 100.0 * (double)fixed / (double)std::max(1L, wrong), broken, right, 100.0 * (double)broken / (double)std::max(1L, right)); }
	net.save_file(a["out"], false);
	printf("learned from %zu lessons (%d steps): lesson gap %.4f, value error %.3f\n", buf.size(), steps, kl / (double)std::max(1L, n), vl / (double)std::max(1L, n));
	return 0;
}

static int expert_mode(Net& net, Args& a, const Num& num, const std::vector<uint32_t>& codes, const std::vector<int>& all, int threads, uint64_t seed) {
	double minutes = num("minutes", 10);
	g_expert.sims = (int)num("sims", 32); g_expert.consider = (int)num("consider", 8); g_expert.c_scale = num("cscale", 0.1); g_expert.noise = num("noise", 1) > 0; g_expert.per_option = (int)num("per-option", 0);
	g_search.procs = (int)num("procs", threads); g_search.horizon = (int)num("horizon", g_claude.horizon); g_search.net = &net; g_search.fair = true;
	g_game_seconds = num("game-seconds", 1200);
	bl::Belief belief;
	if (a.count("belief") && belief.load_file(a["belief"])) { belief.add_cards(codes); g_belief = &belief; printf("hidden cards dealt from the guesser %s\n", a["belief"].c_str()); }
	float lr = (float)num("lr", 3e-4), vw = (float)num("value-weight", 1.0);
	int per = (int)num("games", 2); size_t cap = (size_t)num("buffer", 30000), mb = (size_t)num("minibatch", 256);
	double reuse = num("reuse", 3);   // how often each lesson is used for learning, on average
	std::deque<Lesson> buf, all_lessons; Adam opt; std::mt19937_64 rng(seed * 131 + 9);
	auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	g_stuck = [&] { net.save_file(a["out"], false); };
	watchdog((int)num("watchdog", 1500));
	long games = 0, lessons = 0, errors = 0; double kl = 0, vl = 0; long fn = 0;
	if (g_expert.per_option > 0) printf("thinking player: search as the Play page, %d play-outs per plausible option, %d at a time\n", g_expert.per_option, g_search.procs);
	else printf("thinking player: %d play-outs per decision, at most %d options, %d at a time, %d turn(s) ahead\n", g_expert.sims, g_expert.consider, g_search.procs, g_search.horizon);
	fflush(stdout);
	for (int it = 1; secs() < minutes * 60; it++) {
		size_t fresh = 0;
		for (int gi = 0; gi < per && secs() < minutes * 60; gi++) {
			uint64_t x = seed * 1000003 + (uint64_t)it * 7919 + (uint64_t)gi;
			std::vector<Lesson> L[2];
			Seat st[2];
			st[0].deck = all[(size_t)(splitmix(x) % all.size())]; st[1].deck = (int)(splitmix(x) % g_decks.size());
			if (splitmix(x) & 1) std::swap(st[0].deck, st[1].deck);
			for (int pl = 0; pl < 2; pl++) {
				st[pl].net = &net; st[pl].temp = 0; st[pl].rec = nullptr;
				st[pl].make = [&, pl](uint64_t sd) -> std::unique_ptr<HeuristicAgent> {
					auto e = std::make_unique<ExpertAgent>(sd, &net, g_brains[(size_t)st[pl].deck]);
					e->brains[0] = &g_brains[(size_t)st[0].deck]; e->brains[1] = &g_brains[(size_t)st[1].deck];
					e->lessons = &L[pl];
					if (!g_books[(size_t)st[pl].deck].empty()) e->book = &g_books[(size_t)st[pl].deck];
					return e;
				};
			}
			g_watch = true;
			double r = play(st, splitmix(x));
			if (r < 0) { errors++; continue; }
			games++;
			for (int pl = 0; pl < 2; pl++) for (auto& l : L[pl]) { l.z = (float)(2 * (pl == 0 ? r : 1 - r) - 1); if (a.count("save-lessons")) all_lessons.push_back(l); buf.push_back(std::move(l)); fresh++; }
			while (buf.size() > cap) buf.pop_front();
		}
		g_watch = false;
		lessons += (long)fresh;
		if (buf.size() < mb) continue;
		int steps = std::max(1, (int)(reuse * (double)fresh / (double)mb));
		fit_lessons(net, opt, buf, threads, steps, mb, lr, vw, rng, kl, vl, fn);
		if (it % 5 == 1 || secs() >= minutes * 60) {
			long s = g_ex_searched, ag = g_ex_agree;
			printf("%5.1f min  games %ld  lessons %ld  thinking differed from the network in %.1f%% of %ld decisions  play-outs %ld (%ld too long)  lesson gap %.3f  value error %.3f%s\n",
			       secs() / 60, games, lessons, 100.0 * (double)(s - ag) / (double)std::max(1L, s), s, (long)g_ex_rollouts, (long)g_ex_timeouts, kl / (double)std::max(1L, fn), vl / (double)std::max(1L, fn), errors ? " (engine errors)" : "");
			fflush(stdout); kl = vl = 0; fn = 0;
		}
		if (it % 10 == 0) net.save_file(a["out"], false);
	}
	net.save_file(a["out"], false);
	if (a.count("save-lessons")) save_lessons(a["save-lessons"], net, all_lessons);
	printf("done: %ld games, %ld lessons\n", games, lessons);
	if (a.count("json")) { std::ofstream f(a["json"]); f << "{\"games\":" << games << ",\"lessons\":" << lessons << ",\"searched\":" << (long)g_ex_searched << ",\"agree\":" << (long)g_ex_agree << "}\n"; }
	return 0;
}

// ---------------------------------------------------------------- mode "versus": which thinking player is stronger?
// The thinking player of training (runner/expert.h, no noise, hidden cards from the guesser) against the look-ahead player that the
// Play page used before (runner/search.h), same network, random decks, each side playing first half of the time.
struct LiveSearch : SearchAgent {  // the search player reads the life points from the game view, as in the browser
	using SearchAgent::SearchAgent;
	bool guess = false;              // deal the opponent's hidden cards from the guesser in the play-outs
	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		lp[0] = v.lp[0]; lp[1] = v.lp[1];
		if (guess && g_belief && attempt == 0 && net) bl::belief_weights(*g_belief, *net, v, n ? p[0] & 1 : 0, g_belief_codes, g_belief_weights);
		auto r = SearchAgent::respond(type, p, n, attempt, v);
		g_belief_codes.clear(); g_belief_weights.clear();
		return r;
	}
};
static int versus_mode(Net& net, Args& a, const Num& num, const std::vector<uint32_t>& codes, const std::vector<int>& all, uint64_t seed) {
	g_expert.sims = (int)num("sims", 32); g_expert.consider = (int)num("consider", 8); g_expert.c_scale = num("cscale", 0.1); g_expert.noise = false; g_expert.per_option = (int)num("per-option", 0);
	g_search.procs = (int)num("procs", 2); g_search.net = &net; g_search.fair = true; g_search.rollouts = (int)num("rollouts", 20);
	g_game_seconds = num("game-seconds", 1800);
	bl::Belief belief;
	if (a.count("belief") && belief.load_file(a["belief"])) { belief.add_cards(codes); g_belief = &belief; }
	double minutes = num("minutes", 60); int games = (int)num("games", 1000000);
	auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	double won = 0; int n = 0, errors = 0;
	if (!a.count("a")) a["a"] = "expert";
	if (!a.count("b")) a["b"] = "search";   // player B: "search" (Play-page look-ahead) or "net" (the network alone)
	if (a["a"] == "claude" || a["a"] == "claude-plain") {  // Claude's computer: look-ahead with the rules, no network; its own judge of positions
		g_search.net = nullptr; g_search.min_prob = 0; g_search.horizon = (int)num("horizon", g_claude.horizon);
		if (a["a"] == "claude") g_judge_hook = claude_value;
		if (a.count("claude-w")) { g_claude.set(a["claude-w"]); printf("Claude's judge weights: %s\n", a["claude-w"].c_str()); }
		printf("player A: Claude's computer (%s judge, %d play-outs per option, horizon %d)\n", a["a"] == "claude" ? "Claude's" : "plain", g_search.rollouts, g_search.horizon);
		if (a["b"] != "net") { printf("Claude's computer is measured against the network alone (--b net)\n"); a["b"] = "net"; }
	}
	if (a["a"] == "claude-net") {  // Claude's computer, hybrid: the network plays the play-outs and picks the options to try; the score mixes Claude's judge and the network's
		g_judge_hook = claude_value; g_judge_mix = num("mix", 0.5); g_search.horizon = (int)num("horizon", 1);
		if (a.count("min-prob")) g_search.min_prob = num("min-prob", 0.03);   // options the network finds less plausible than this are not tried
		if (a.count("claude-w")) g_claude.set(a["claude-w"]);
		printf("player A: Claude's computer, hybrid (%.0f%% Claude's judge, network play-outs, %d per option, horizon %d)\n", 100 * g_judge_mix, g_search.rollouts, g_search.horizon);
		a["b"] = "net";
	}
	if (a["b"] == "net") printf("player B: the network alone, without thinking\n");
	if (a["a"] == "search-guess") printf("search with the guesser (%s) vs search (%d play-outs per option)\n", g_belief ? "on" : "MISSING", g_search.rollouts);
	else if (g_expert.per_option > 0) printf("expert, search style (%d play-outs per option, guesser %s) vs search (%d play-outs per option)\n", g_expert.per_option, g_belief ? "on" : "off", g_search.rollouts);
	else printf("expert (%d play-outs, %d options, guesser %s) vs search (%d play-outs per option)\n", g_expert.sims, g_expert.consider, g_belief ? "on" : "off", g_search.rollouts);
	fflush(stdout);
	for (int gi = 0; gi < games && secs() < minutes * 60; gi++) {
		uint64_t x = seed * 1000003 + (uint64_t)gi * 7919;
		Seat st[2]; int ex = gi & 1;   // seat of the expert; seat 0 plays first
		st[0].deck = all[(size_t)(splitmix(x) % all.size())]; st[1].deck = all[(size_t)(splitmix(x) % all.size())];
		for (int pl = 0; pl < 2; pl++) {
			st[pl].net = &net; st[pl].temp = 0; st[pl].rec = nullptr;
			if (pl != ex && a["b"] == "net") continue;   // player B: the network alone, no thinking (its best option every time)
			st[pl].make = [&, pl, ex](uint64_t sd) -> std::unique_ptr<HeuristicAgent> {
				const Brain* br[2] = {&g_brains[(size_t)st[0].deck], &g_brains[(size_t)st[1].deck]};
				std::unique_ptr<HeuristicAgent> r;
				if (pl == ex && (a["a"] == "claude" || a["a"] == "claude-plain")) { auto s2 = std::make_unique<LiveSearch>(sd, *br[pl]); s2->net = nullptr; s2->brains[0] = br[0]; s2->brains[1] = br[1]; r = std::move(s2); }
				else if (pl == ex && a["a"] == "claude-net") { auto s2 = std::make_unique<LiveSearch>(sd, *br[pl]); s2->brains[0] = br[0]; s2->brains[1] = br[1]; r = std::move(s2); }
				else if (pl == ex && a["a"] == "search-guess") { auto s2 = std::make_unique<LiveSearch>(sd, *br[pl]); s2->brains[0] = br[0]; s2->brains[1] = br[1]; s2->guess = true; r = std::move(s2); }
				else if (pl == ex) { auto e = std::make_unique<ExpertAgent>(sd, &net, *br[pl]); e->brains[0] = br[0]; e->brains[1] = br[1]; r = std::move(e); }
				else { auto s2 = std::make_unique<LiveSearch>(sd, *br[pl]); s2->brains[0] = br[0]; s2->brains[1] = br[1]; r = std::move(s2); }
				if (!g_books[(size_t)st[pl].deck].empty()) r->book = &g_books[(size_t)st[pl].deck];
				return r;
			};
		}
		double r = play(st, splitmix(x));
		if (r < 0) { errors++; continue; }
		won += ex == 0 ? r : 1 - r; n++;
		printf("game %d: A %s (%.1f%% of %d, %.1f min)\n", gi, (ex == 0 ? r : 1 - r) > 0.5 ? "won" : "lost", 100 * won / n, n, secs() / 60); fflush(stdout);
	}
	printf("TOTAL %s vs %s:", a["a"].c_str(), a["b"] == "net" ? "the network alone" : "search"); printf(" %.1f%% of %d games (+/- %.1f)%s\n", 100 * won / std::max(1, n), n, 98 / std::sqrt((double)std::max(1, n)), errors ? " (engine errors)" : "");
	if (a.count("json")) std::ofstream(a["json"]) << "{\"wins\":" << won << ",\"games\":" << n << "}\n";
	return 0;
}

// ---------------------------------------------------------------- mode "truth": how good are the network's choices really? (truth.h)
static int truth_mode(Net& net, Args& a, const Num& num, const std::vector<int>& all, int threads, uint64_t seed) {
	g_search.net = &net; g_search.fair = true; g_search.horizon = 1000; g_game_seconds = 1e6;
	double minutes = num("minutes", 10); auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	std::vector<pid_t> kids; std::string out = a.count("out") ? a["out"] : "truth";
	for (int k = 0; k < threads; k++) {   // one process per core: the play-outs copy the whole program
		fflush(nullptr); pid_t pid = fork();
		if (pid) { kids.push_back(pid); continue; }
		FILE* f = fopen((out + "." + std::to_string(k)).c_str(), "w"); alarm((unsigned)(minutes * 60 + 60));
		for (uint64_t g = 0; secs() < minutes * 60; g++) {
			uint64_t x = seed * 1000003ULL + (uint64_t)k * 100000007ULL + g * 7919ULL, id = x; Seat st[2];
			for (int p = 0; p < 2; p++) st[p].deck = all[(size_t)(splitmix(x) % all.size())];
			for (int p = 0; p < 2; p++) { st[p].net = &net; st[p].make = [&, p](uint64_t sd) -> std::unique_ptr<HeuristicAgent> {
				auto t = std::make_unique<TruthAgent>(sd, &net, g_brains[(size_t)st[p].deck]); t->temperature = 0;
				t->brains[0] = &g_brains[(size_t)st[0].deck]; t->brains[1] = &g_brains[(size_t)st[1].deck];
				t->share = num("share", 0.03); t->per = (int)num("per", 48); t->max_opts = (int)num("options", 6); t->out = f; t->game = id;
				t->deck = g_decks[(size_t)st[p].deck].name; t->against = g_decks[(size_t)st[1 - p].deck].name; return t; }; }
			play(st, splitmix(x));
		}
		fclose(f); _exit(0);
	}
	for (pid_t p : kids) waitpid(p, nullptr, 0);
	return 0;
}

// ---------------------------------------------------------------- mode "plans": is it worth remembering lines of play? (plans.h)
static int plans_mode(Net& net, Args& a, const Num& num, const std::vector<int>& all, int threads, uint64_t seed) {
	g_plan.share = num("share", 0.2); g_plan.temp = num("temp", 1.0); g_plan.scouts = (int)num("scouts", 32); g_plan.keep = (int)num("keep", 5); g_plan.check = (int)num("check", 16); g_plan.per = (int)num("per", 64);
	g_search.net = &net; g_search.fair = true; g_search.horizon = 1000; g_game_seconds = 1e6;
	double minutes = num("minutes", 10); auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	std::vector<pid_t> kids; std::string out = a.count("out") ? a["out"] : "plans";
	for (int k = 0; k < threads; k++) {   // one process per core: the play-outs copy the whole program
		fflush(nullptr); pid_t pid = fork();
		if (pid) { kids.push_back(pid); continue; }
		FILE* f = fopen((out + "." + std::to_string(k)).c_str(), "w"); alarm((unsigned)(minutes * 60 + 120));
		for (uint64_t g = 0; secs() < minutes * 60; g++) {
			uint64_t x = seed * 1000003ULL + (uint64_t)k * 100000007ULL + g * 7919ULL, id = x; Seat st[2];
			for (int p = 0; p < 2; p++) st[p].deck = all[(size_t)(splitmix(x) % all.size())];
			for (int p = 0; p < 2; p++) { st[p].net = &net; st[p].make = [&, p](uint64_t sd) -> std::unique_ptr<HeuristicAgent> {
				auto t = std::make_unique<PlanTester>(sd, &net, g_brains[(size_t)st[p].deck]); t->temperature = 0;
				t->brains[0] = &g_brains[(size_t)st[0].deck]; t->brains[1] = &g_brains[(size_t)st[1].deck];
				t->out = f; t->game = id;
				t->deck = g_decks[(size_t)st[p].deck].name; t->against = g_decks[(size_t)st[1 - p].deck].name; return t; }; }
			play(st, splitmix(x));
		}
		fclose(f); _exit(0);
	}
	for (pid_t p : kids) waitpid(p, nullptr, 0);
	return 0;
}

// ---------------------------------------------------------------- mode "lines": lessons from whole turns that hold up (runner/plans.h)
static int lines_mode(Net& net, Args& a, const Num& num, const std::vector<uint32_t>& codes, const std::vector<int>& all, int threads, uint64_t seed) {
	g_plan.share = num("share", 0.3); g_plan.temp = num("temp", 1.0); g_plan.scouts = (int)num("scouts", 32); g_plan.keep = (int)num("keep", 5); g_plan.check = (int)num("check", 16);
	g_plan.confirm = (int)num("confirm", 32); g_plan.least = num("least", 0.1); g_plan.control = num("control", 0.25); g_plan.push = num("push", 0.7); g_plan.horizon = (int)num("horizon", 1);
	g_search.net = &net; g_search.fair = true; g_game_seconds = 1e6; g_write_lessons = save_lessons; g_read_lessons = load_lessons;
	bl::Belief belief; if (a.count("belief") && belief.load_file(a["belief"])) belief.add_cards(codes);   // not used yet: every hidden card equally likely, as in the test of 30 Dec
	double minutes = num("minutes", 10); auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	g_plan.until = t0 + std::chrono::milliseconds((long)(minutes * 60000));
	std::string out = a.count("out") ? a["out"] : "lines.les"; std::vector<pid_t> kids;
	for (int k = 0; k < threads; k++) {   // one process per core: the play-outs copy the whole program
		fflush(nullptr); pid_t pid = fork(); if (pid) { kids.push_back(pid); continue; }
		alarm((unsigned)(minutes * 60 + 240)); std::deque<Lesson> L; LineCounts n; long games = 0; std::string part = out + "." + std::to_string(k);
		auto save = [&] { save_lessons(part + ".tmp", net, L); std::rename((part + ".tmp").c_str(), part.c_str()); FILE* f = fopen((part + ".n").c_str(), "w"); if (f) { fprintf(f, "%ld %ld %ld %ld %ld %ld %.4f %.4f\n", games, n.positions, n.promising, n.kept, n.controlled, n.lessons, n.gain, n.promise); fclose(f); } };
		for (uint64_t g = 0; secs() < minutes * 60; g++) {
			uint64_t x = seed * 1000003ULL + (uint64_t)k * 100000007ULL + g * 7919ULL; Seat st[2];
			st[0].deck = all[(size_t)(splitmix(x) % all.size())]; st[1].deck = all[(size_t)(splitmix(x) % all.size())];
			for (int p = 0; p < 2; p++) { st[p].net = &net; st[p].make = [&, p](uint64_t sd) -> std::unique_ptr<HeuristicAgent> {
				auto t = std::make_unique<LineMaker>(sd, &net, g_brains[(size_t)st[p].deck]); t->temperature = 0.3;   // some variety in the duels
				t->brains[0] = &g_brains[(size_t)st[0].deck]; t->brains[1] = &g_brains[(size_t)st[1].deck]; t->n_ = &n; t->lessons = &L; t->tmp = part + ".line"; return t; }; }
			if (play(st, splitmix(x)) >= 0) games++;
			save();
		}
		_exit(0);
	}
	for (pid_t p : kids) waitpid(p, nullptr, 0);
	std::deque<Lesson> every; long t[6] = {0}; double gain = 0, promise = 0;
	for (int k = 0; k < threads; k++) { std::string part = out + "." + std::to_string(k); load_lessons(part, net, every); if (FILE* f = fopen((part + ".n").c_str(), "r")) { long q[6]; double u, w; if (fscanf(f, "%ld %ld %ld %ld %ld %ld %lf %lf", q, q + 1, q + 2, q + 3, q + 4, q + 5, &u, &w) == 8) { for (int i = 0; i < 6; i++) t[i] += q[i]; gain += u; promise += w; } fclose(f); } for (const char* e : {"", ".n", ".tmp", ".line"}) std::remove((part + e).c_str()); }
	save_lessons(out, net, every);
	printf("%5.1f min  games %ld  lessons %ld\n", secs() / 60, t[0], (long)every.size());
	printf("done: %ld games, %ld lessons from %ld lines (%ld turns looked at, %ld promising); measured again %ld lines: %+.1f points (promised %+.1f)\n", t[0], (long)every.size(), t[3], t[1], t[2], t[4], 100 * gain / std::max(1L, t[4]), 100 * promise / std::max(1L, t[3]));
	if (a.count("json")) std::ofstream(a["json"]) << "{\"games\":" << t[0] << ",\"turns\":" << t[1] << ",\"promising\":" << t[2] << ",\"lines\":" << t[3] << ",\"lessons\":" << every.size() << ",\"controlled\":" << t[4] << ",\"gain\":" << gain << ",\"promise\":" << promise << "}\n";
	return 0;
}

// ---------------------------------------------------------------- mode "surprises": lessons from decisions the opponent's answer punished (runner/surprise.h)
static int surprises_mode(Net& net, Args& a, const Num& num, const std::vector<int>& all, int threads, uint64_t seed) {
	auto& c = g_surprise; c.drop = num("drop", c.drop); c.least = num("least", c.least); c.control = num("control", c.control); c.push = num("push", c.push); c.min_prob = num("min-prob", c.min_prob);
	c.options = (int)num("options", c.options); c.first = (int)num("first", c.first); c.second = (int)num("second", c.second); c.confirm = (int)num("confirm", c.confirm); c.back = (int)num("back", c.back);
	g_search.net = &net; g_search.fair = true; g_game_seconds = 1e6; double minutes = num("minutes", 10); auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); }; c.until = t0 + std::chrono::milliseconds((long)(minutes * 60000));
	std::string out = a.count("out") ? a["out"] : "surprises.les"; std::vector<pid_t> kids;
	for (int k = 0; k < threads; k++) {   // one process per core: the play-outs copy the whole program
		fflush(nullptr); pid_t pid = fork(); if (pid) { kids.push_back(pid); continue; }
		alarm((unsigned)(minutes * 60 + 240)); std::deque<Lesson> L; SurpriseCounts n; std::string part = out + "." + std::to_string(k); std::mt19937_64 luck(seed * 31 + (uint64_t)k); double saved = 0;
		auto save = [&] { save_lessons(part + ".tmp", net, L); std::rename((part + ".tmp").c_str(), part.c_str()); FILE* f = fopen((part + ".n").c_str(), "w"); if (f) { fprintf(f, "%ld %ld %ld %ld %ld %ld %ld %ld %.4f %.4f\n", n.games, n.surprises, n.looked, n.promising, n.kept, n.controlled, n.lessons, n.lost_track, n.gain, n.promise); fclose(f); } saved = secs(); };
		for (uint64_t g = 0; secs() < minutes * 60; g++) {
			SurpriseGame G; const uint64_t x0 = seed * 1000003ULL + (uint64_t)k * 100000007ULL + g * 7919ULL;
			for (G.pass = 1; G.pass <= 2; G.pass++) {
				uint64_t x = x0; Seat st[2]; G.at = 0; st[0].deck = all[(size_t)(splitmix(x) % all.size())]; st[1].deck = all[(size_t)(splitmix(x) % all.size())];
				for (int p = 0; p < 2; p++) { st[p].net = &net; st[p].make = [&, p](uint64_t sd) -> std::unique_ptr<HeuristicAgent> {
					auto t = std::make_unique<SurpriseMaker>(sd, &net, g_brains[(size_t)st[p].deck]); t->temperature = 0.3;   // some variety in the duels
					t->brains[0] = &g_brains[(size_t)st[0].deck]; t->brains[1] = &g_brains[(size_t)st[1].deck]; t->game = &G; t->n_ = &n; t->lessons = &L; t->luck = &luck; return t; }; }
				if (play(st, splitmix(x)) < 0) break;
				if (G.pass == 1) { n.games++; n.surprises += (long)G.mark(); if (G.marked.empty()) break; }
			}
			if (secs() - saved > 20) save();
		}
		save(); if (a.count("types")) { std::string q = "question types looked at / corrected:"; for (auto& [k, v] : n.by_type) q += " " + std::to_string(k) + ":" + std::to_string(v) + "/" + std::to_string(n.kept_type[k]); puts(q.c_str()); fflush(stdout); } _exit(0);
	}
	for (pid_t p : kids) waitpid(p, nullptr, 0);
	std::deque<Lesson> every; long t[8] = {0}; double gain = 0, promise = 0;
	for (int k = 0; k < threads; k++) { std::string part = out + "." + std::to_string(k); load_lessons(part, net, every);
		if (FILE* f = fopen((part + ".n").c_str(), "r")) { long q[8]; double u, w; if (fscanf(f, "%ld %ld %ld %ld %ld %ld %ld %ld %lf %lf", q, q + 1, q + 2, q + 3, q + 4, q + 5, q + 6, q + 7, &u, &w) == 10) { for (int i = 0; i < 8; i++) t[i] += q[i]; gain += u; promise += w; } fclose(f); }
		for (const char* e : {"", ".n", ".tmp"}) std::remove((part + e).c_str()); }
	save_lessons(out, net, every);
	printf("%5.1f min  games %ld  lessons %ld\n", secs() / 60, t[0], (long)every.size());
	printf("done: %ld games, %ld lessons, %ld of them corrections (%ld surprises, %ld decisions looked at, %ld promising, %ld duels lost track of); measured again %ld corrections: %+.1f points (promised %+.1f)\n", t[0], (long)every.size(), t[4], t[1], t[2], t[3], t[7], t[5], 100 * gain / std::max(1L, t[5]), 100 * promise / std::max(1L, t[4]));
	if (a.count("json")) std::ofstream(a["json"]) << "{\"games\":" << t[0] << ",\"surprises\":" << t[1] << ",\"looked\":" << t[2] << ",\"promising\":" << t[3] << ",\"kept\":" << t[4] << ",\"controlled\":" << t[5] << ",\"lessons\":" << every.size() << ",\"gain\":" << gain << ",\"promise\":" << promise << "}\n";
	return 0;
}

// ---------------------------------------------------------------- mode "belief": learn to guess the opponent's hidden cards
// Fast games (network on both sides); at some questions the situation is kept with the true hidden cards of the opponent.
static int belief_mode(Net& net, Args& a, const Num& num, const std::vector<uint32_t>& codes, const std::vector<int>& all, int threads, uint64_t seed) {
	bl::Belief b;
	if (a.count("belief") && b.load_file(a["belief"])) { b.add_cards(codes); printf("guesser: %s\n", a["belief"].c_str()); }
	else { b.add_cards(codes); b.init(seed); printf("new guesser\n"); }
	double minutes = num("minutes", 10), keep = num("keep", 0.25); int batch = (int)num("games", 256); size_t mb = (size_t)num("minibatch", 256);
	float lr = (float)num("lr", 1e-3);
	Adam opt; std::mt19937_64 rng(seed * 17 + 3);
	auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	std::string out = a.count("out-belief") ? a["out-belief"] : "belief.bin";
	g_stuck = [&] { b.save_file(out); };
	watchdog(60);
	double loss_sum = 0, prior_sum = 0; long ln = 0; long games = 0;
	std::vector<double> hist_loss, hist_prior;
	for (int it = 1; secs() < minutes * 60; it++) {
		std::vector<bl::Sample> data; std::mutex mu; std::atomic<int> next{0};
		uint64_t base = rng();
		g_alive++; g_watch = true;
		parallel(threads, [&](int) {
			std::mt19937_64 r2(base ^ (uint64_t)std::hash<std::thread::id>{}(std::this_thread::get_id()));
			std::function<void(const GameView&, uint8_t)> obs = [&](const GameView& v, uint8_t me) {
				if (std::uniform_real_distribution<double>(0, 1)(r2) > keep) return;
				bl::Sample x; std::vector<int> copies;
				bl::main_deck_cards(v.deck_cards[1 - me], x.cand, copies);
				if (x.cand.size() < 2 || !bl::hidden_truth(v.duel, (uint8_t)(1 - me), x.cand, x)) return;
				x.s = net_state(net, v, me, MSG_SELECT_IDLECMD);
				std::lock_guard<std::mutex> l(mu); data.push_back(std::move(x));
			};
			for (;;) {
				int i = next++; if (i >= batch) return;
				uint64_t x = base + (uint64_t)i * 1000003;
				Seat st[2];
				st[0] = {all[(size_t)(splitmix(x) % all.size())], &net, 0.3, nullptr}; st[1] = {(int)(splitmix(x) % g_decks.size()), &net, 0.3, nullptr};
				st[0].observe = st[1].observe = &obs;
				if (play(st, splitmix(x)) >= 0) { std::lock_guard<std::mutex> l(mu); games++; }
			}
		});
		g_watch = false;
		if (data.size() < mb) continue;
		// prior: every card as likely as its number of copies (the uniform deal) - the guesser must beat it
		for (auto& x : data) {
			std::map<uint32_t, int> n; for (auto& [z, i] : x.s.cards) if (z == nn::Z_ODECK) n[net.vocab[i]]++;
			double tot = 0; for (uint32_t c : x.cand) tot += std::max(1, n[nn::Net::canon(c)]);
			for (int sl = 0; sl < bl::S; sl++) if (x.has[sl]) for (size_t k = 0; k < x.cand.size(); k++) if (x.target[sl][k] > 0) prior_sum -= x.target[sl][k] * std::log(std::max(1, n[nn::Net::canon(x.cand[k])]) / tot);
		}
		std::vector<size_t> order(data.size()); std::iota(order.begin(), order.end(), 0u); std::shuffle(order.begin(), order.end(), rng);
		struct W { std::vector<std::vector<float>> g; double loss = 0; };
		std::vector<W> w((size_t)threads);
		for (auto& x : w) for (auto& q : b.p) x.g.emplace_back(q.n, 0.0f);
		for (int ep = 0; ep < (int)num("epochs", 2); ep++)
		for (size_t at = 0; at + mb <= order.size(); at += mb) {
			float scale = 1.0f / (float)mb;
			parallel(threads, [&](int th) {
				W& x = w[(size_t)th]; for (auto& q : x.g) std::fill(q.begin(), q.end(), 0.0f);
				bl::Belief::Cache c;
				for (size_t k = at + (size_t)th; k < at + mb; k += (size_t)threads) { const bl::Sample& sm = data[order[k]]; b.forward(net, sm.s, sm.cand, c); float l = b.backward(net, sm, c, scale, x.g); if (ep == 0) x.loss += l; }
			});
			for (int th = 1; th < threads; th++) for (size_t k = 0; k < b.p.size(); k++) for (size_t i = 0; i < w[0].g[k].size(); i++) w[0].g[k][i] += w[(size_t)th].g[k][i];
			opt.step(b, w[0].g, lr);
		}
		for (auto& x : w) loss_sum += x.loss;
		ln += (long)(data.size() / mb * mb);
		// the prior was summed over all samples, the loss only over full minibatches: compare per sample
		double pr = prior_sum / (double)data.size(), lo = loss_sum / (double)std::max(1L, ln);
		hist_loss.push_back(lo); hist_prior.push_back(pr);
		printf("%5.1f min  round %d  games %ld  situations %zu  guess error %.3f (equal chances: %.3f)\n", secs() / 60, it, games, data.size(), lo, pr); fflush(stdout);
		loss_sum = prior_sum = 0; ln = 0;
		if (it % 5 == 0) b.save_file(out);
	}
	b.save_file(out);
	if (a.count("json") && !hist_loss.empty()) {
		size_t k = std::min<size_t>(3, hist_loss.size()); double l = 0, p = 0;
		for (size_t i = hist_loss.size() - k; i < hist_loss.size(); i++) { l += hist_loss[i]; p += hist_prior[i]; }
		std::ofstream(a["json"]) << "{\"guess_error\":" << l / (double)k << ",\"equal_chances_error\":" << p / (double)k << ",\"games\":" << games << "}\n";
	}
	printf("done: %ld games\n", games);
	return 0;
}

static std::vector<std::string> split(const std::string& s) { std::vector<std::string> o; std::istringstream i(s); std::string x; while (std::getline(i, x, ',')) if (!x.empty()) o.push_back(x); return o; }

int main(int argc, char** argv) {
	std::string mode = argc > 1 ? argv[1] : "";
	std::map<std::string, std::string> a; std::vector<std::string> files;
	for (int i = 2; i < argc; i++) { std::string k = argv[i]; if (k.rfind("--", 0) == 0 && i + 1 < argc) a[k.substr(2)] = argv[++i]; else files.push_back(k); }
	auto num = [&](const char* k, double d) { return a.count(k) ? std::atof(a[k].c_str()) : d; };
	if (mode != "train" && mode != "eval" && mode != "average" && mode != "graft" && mode != "audit" && mode != "expert" && mode != "belief" && mode != "fit" && mode != "truth" && mode != "plans" && mode != "lines" && mode != "surprises" && mode != "field" && mode != "readlab" && mode != "versus") { fprintf(stderr, "learn train|eval|average, see the top of runner/learn.cpp\n"); return 2; }
	g_log_limit = 0;
	for (auto& f : fs::directory_iterator(a.count("cdb") ? a["cdb"] : "vendor/cdb")) if (f.path().extension() == ".cdb") load_cards(f.path().string());
	if (mode == "average") {
		std::vector<Net> n;
		for (auto& f : files) { Net x; if (x.load_file(f)) n.push_back(std::move(x)); else fprintf(stderr, "skipped %s\n", f.c_str()); }
		if (n.empty()) return 1;
		for (size_t i = 1; i < n.size(); i++) { if (n[i].vocab != n[0].vocab) { fprintf(stderr, "different cards\n"); return 1; } for (size_t k = 0; k < n[0].p.size(); k++) for (size_t j = 0; j < n[0].p[k].n; j++) n[0].p[k].w[j] += n[i].p[k].w[j]; }
		for (auto& q : n[0].p) for (float& x : q.w) x /= (float)n.size();
		n[0].save_file(a["out"], num("half", 0) > 0);
		printf("average of %zu networks\n", n.size());
		return 0;
	}
	if (mode == "graft") {   // the network of --in with the card reader of --reader: known cards are played exactly as before
		Net n, r; if (!n.load_file(a["in"]) || !r.load_file(a["reader"])) { fprintf(stderr, "cannot read the networks\n"); return 1; }
		for (int k = 0; k < Net::NP; k++) if (Net::reads(k)) n.p[(size_t)k].w = r.p[(size_t)k].w;
		n.refresh(); n.save_file(a["out"], false); return 0;
	}
	index_scripts(a.count("scripts") ? a["scripts"] : "vendor/scripts");
	if (num("draw", 1) > 0) g_flags &= ~(uint64_t)DUEL_1ST_TURN_DRAW, g_flags |= DUEL_1ST_TURN_DRAW;
	std::string dir = a.count("decks") ? a["decks"] : "decks";
	std::vector<std::string> names; std::vector<uint32_t> codes;
	for (auto& f : fs::directory_iterator(dir)) if (f.path().extension() == ".ydk") names.push_back(f.path().stem().string());
	std::sort(names.begin(), names.end());
	for (auto& n : names) {
		g_decks.push_back(read_ydk(dir + "/" + n + ".ydk")); g_family.push_back(deck_family(dir + "/" + n + ".ydk", n));
		codes.insert(codes.end(), g_decks.back().main.begin(), g_decks.back().main.end()); codes.insert(codes.end(), g_decks.back().extra.begin(), g_decks.back().extra.end());
		g_brains.push_back(fs::exists(dir + "/" + n + ".brain.json") ? Brain::load(dir + "/" + n + ".brain.json") : Brain());
		g_books.push_back(fs::exists(dir + "/" + n + ".book.json") ? Book::load(dir + "/" + n + ".book.json") : Book());
	}
	int threads = (int)num("threads", std::max(1u, std::thread::hardware_concurrency()));
	uint64_t seed = (uint64_t)num("seed", 1);
	std::vector<int> all; for (size_t i = 0; i < g_decks.size(); i++) all.push_back((int)i);
	if (a.count("only")) { all.clear(); for (auto& x : split(a["only"])) for (size_t i = 0; i < names.size(); i++) if (names[i] == x) all.push_back((int)i); }
	Net net;
	if (a.count("in") && net.load_file(a["in"])) net.add_cards(codes);
	else if (a.count("in") && fs::exists(fs::path(a["in"]).parent_path() / "published.bin")) { fprintf(stderr, "cannot read %s\n", a["in"].c_str()); return 1; }   // never start over beside a trained one
	else { net.add_cards(codes); net.init(1); printf("new network\n"); }
	size_t np = 0; for (auto& q : net.p) np += q.n;
	if (mode == "eval") {
		g_watch_card = (uint32_t)num("watch-target", 0);
		Net other; const Net* b = nullptr;
		std::string ag = a.count("against") ? a["against"] : "heuristic";
		if (ag != "heuristic") { if (!other.load_file(ag)) { fprintf(stderr, "cannot read %s\n", ag.c_str()); return 1; } other.add_cards(codes); b = &other; }
		std::string js = "{\"decks\":{";
		bool same = num("mirror", 1) > 0;
		if (a.count("book-side") && a["book-side"] == "a") { g_book_only = &net; printf("only player A uses the combo books\n"); }
		auto report = [&](const Eval& e) {
			double w = 0; int n = 0;
			for (int d : all) { w += e.win[(size_t)d]; n += e.n[(size_t)d]; printf("%-26s %5.1f%% of %d\n", names[(size_t)d].c_str(), 100 * e.win[(size_t)d] / std::max(1, e.n[(size_t)d]), e.n[(size_t)d]);
				js += (d == all[0] ? "" : ",") + ("\"" + names[(size_t)d] + "\":[" + std::to_string(e.win[(size_t)d]) + "," + std::to_string(e.n[(size_t)d]) + "]"); }
			printf("TOTAL net vs %s (%s): %.1f%% of %d games (+/- %.1f), goes against the rules in %.1f%% of decisions\n", ag.c_str(), same ? "same deck" : "random decks", 100 * w / std::max(1, n), n, 98 / std::sqrt((double)std::max(1, n)), 100.0 * (double)e.differs / (double)std::max(1L, e.decided));
			if (g_watch_card) { printf("aimed at the watched card %ld of %ld times (by chance %.0f)\n", g_watched[1].load(), g_watched[0].load(), g_watch_luck.load()); js += "},\"watched\":{\"aimed\":" + std::to_string(g_watched[1].load()) + ",\"of\":" + std::to_string(g_watched[0].load()) + ",\"chance\":" + std::to_string(g_watch_luck.load()); }
			if (a.count("json")) { std::ofstream f(a["json"]); f << js << "},\"wins\":" << w << ",\"games\":" << n << "}\n"; }
		};
		g_stuck = [&] { report(*g_eval); fflush(stdout); _exit(0); };  // report the games that did finish
		g_watch = true; watchdog(60);
		std::vector<Net> per;
		if (num("forget", 0) > 0) {   // player A has never seen the own cards of the deck it plays; decks without own cards are left out
			std::vector<int> keep; per.resize(g_decks.size()); size_t most = 0;
			for (int d : all) { auto own = own_cards((size_t)d); most = std::max(most, own.size()); if (own.size() < (size_t)num("forget-least", 5)) continue; keep.push_back(d); per[(size_t)d] = forget(net, own, 77 + (uint64_t)d); }
			all = keep; printf("unknown cards: %zu decks with at least %d own cards (most: %zu)\n", all.size(), (int)num("forget-least", 5), most);
			if (all.empty()) return 1;
		}
		report(evaluate(&net, b, (int)num("games", 40), same, all, threads, seed, per.empty() ? nullptr : &per));
		return 0;
	}
	if (mode == "audit") {   // --only DECKS: who is watched; the opponents are the rule-based player with random decks
		int per = (int)num("games", 40); std::string js = "{"; std::mutex mu;
		for (const char* who : {"net", "rules"}) {
			std::map<std::string, Audit> by; std::map<std::string, std::pair<double, int>> win; Audit tot; std::atomic<int> next{0}; long gn = 0; double ww = 0;
			std::map<std::string, std::map<std::string, std::pair<long, long>>> extra;  // monster -> opponent deck -> (summons, games)
			parallel(threads, [&](int) { for (;;) {
				int i = next++; if (i >= per * (int)all.size()) return;
				int d = all[(size_t)(i / per)]; uint64_t s = seed * 1000003 + (uint64_t)(d * 100000 + i % per), x = s; int o = (int)(splitmix(x) % g_decks.size());
				Audit a; Seat st[2]; int me = i & 1; st[me] = {d, who[0] == 'n' ? &net : nullptr, 0, nullptr}; st[me].audit = &a; st[1 - me] = {o, nullptr, 0, nullptr};
				double r = play(st, s); if (r < 0) continue;
				std::lock_guard<std::mutex> l(mu); tot.merge(a); by[names[(size_t)d]].merge(a); gn++; double q = me == 0 ? r : 1 - r; ww += q; auto& w = win[names[(size_t)d]]; w.first += q; w.second++;
				std::set<uint32_t> own(g_decks[(size_t)d].extra.begin(), g_decks[(size_t)d].extra.end());
				for (uint32_t c : own) { auto& e = extra[card_name(c)][names[(size_t)o]]; e.second++; auto it = a.extra.find(c); if (it != a.extra.end()) e.first += it->second > 0; }
			} });
			printf("\n== %s: %ld games, won %.1f%%\n", who, gn, 100 * ww / (double)std::max(1L, gn));
			for (auto& [k, v] : tot.n) printf("%8ld  %6.3f per game  %s\n", v, (double)v / (double)gn, k.c_str());
			nlohmann::json j; j["games"] = gn; j["won"] = ww; j["total"] = tot.n;
			for (auto& [k, v] : by) { j["decks"][k] = v.n; j["decks"][k]["games"] = win[k].second; }
			for (auto& [m, os] : extra) for (auto& [o, v] : os) j["extra"][m][o] = {v.first, v.second};
			js += std::string(js.size() > 1 ? "," : "") + "\"" + who + "\":" + j.dump();
		}
		if (a.count("json")) std::ofstream(a["json"]) << js << "}\n";
		return 0;
	}
	if (mode == "expert") return expert_mode(net, a, num, codes, all, threads, seed);
	if (mode == "fit") return fit_mode(net, a, num, threads, seed);
	if (mode == "field") {   // every deck against every other, the network alone on both sides (scripts/tiers.py): fast, for the tier list
		std::vector<std::pair<int, int>> pairs; const bool lists = a.count("tests");   // --tests x,y: only these lists, each against every other deck, all with the same luck
		if (lists) { std::vector<int> mine; for (auto& x : split(a["tests"])) for (size_t i = 0; i < names.size(); i++) if (names[i] == x) mine.push_back((int)i);
			for (int i : mine) for (int j : all) if (std::find(mine.begin(), mine.end(), j) == mine.end()) pairs.push_back({i, j}); }
		else for (size_t i = 0; i < all.size(); i++) for (size_t j = i + 1; j < all.size(); j++) pairs.push_back({all[i], all[j]});
		struct Row { std::array<double, 2> win{0, 0}; std::array<int, 2> n{0, 0}; int draws = 0; }; std::vector<Row> rows(pairs.size());   // [0]: a goes first
		const int per = (int)num("games", 40); const double limit = 60 * num("minutes", 1e6); std::atomic<long> next{0}; std::mutex mu; auto t0 = std::chrono::steady_clock::now();
		auto write = [&] {   // in rounds: every matchup gets its first games before any gets more, so stopping early still gives a complete table
			std::ofstream f(a["json"] + ".tmp"); f << "[";
			for (size_t k = 0; k < pairs.size(); k++) { auto& x = rows[k]; f << (k ? "," : "") << "{\"a\":\"" << names[(size_t)pairs[k].first] << "\",\"b\":\"" << names[(size_t)pairs[k].second] << "\",\"first\":[" << x.win[0] << "," << x.n[0] << "],\"second\":[" << x.win[1] << "," << x.n[1] << "],\"draws\":" << x.draws << "}"; }
			f << "]\n"; f.close(); std::rename((a["json"] + ".tmp").c_str(), a["json"].c_str());
		};
		g_stuck = [&] { write(); fflush(stdout); }; g_watch = true; watchdog(120);
		parallel(threads, [&](int) { for (;;) {
			long i = next++; if (i >= (long)pairs.size() * per || std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count() > limit) return;
			size_t k = (size_t)i % pairs.size(); int g = (int)(i / (long)pairs.size()), sec = g & 1;   // the decks take turns going first, with the same luck twice
			uint64_t x = seed * 1000003 + (lists ? (size_t)pairs[k].second : k) * 1009 + (uint64_t)(g / 2) * 7919; Seat st[2]; st[sec] = {pairs[k].first, &net, 0, nullptr}; st[1 - sec] = {pairs[k].second, &net, 0, nullptr};
			double w = play(st, splitmix(x)); if (w < 0) continue; if (sec) w = 1 - w;
			std::lock_guard<std::mutex> l(mu); rows[k].win[(size_t)sec] += w; rows[k].n[(size_t)sec]++; rows[k].draws += w == 0.5;
		} });
		g_watch = false; write(); long n = 0; for (auto& x : rows) n += x.n[0] + x.n[1];
		printf("done: %ld games, %zu matchups, %.1f min\n", n, pairs.size(), std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count() / 60); return 0;
	}
	if (mode == "surprises") return surprises_mode(net, a, num, all, threads, seed);
	if (mode == "lines") return lines_mode(net, a, num, codes, all, threads, seed);
	if (mode == "plans") return plans_mode(net, a, num, all, threads, seed);
	if (mode == "truth") return truth_mode(net, a, num, all, threads, seed);
	if (mode == "versus") return versus_mode(net, a, num, codes, all, seed);
	if (mode == "belief") return belief_mode(net, a, num, codes, all, threads, seed);
	// ---- training
	std::vector<Net> pool;
	for (auto& f : split(a["pool"])) { Net x; if (x.load_file(f)) { x.add_cards(codes); pool.push_back(std::move(x)); } }
	double minutes = num("minutes", 10); int batch = (int)num("games", 512);
	if (mode == "readlab") {   // which reader carries over to cards it never practised? Same games for every variant; gap = how far its choices are from the knowing side
		std::vector<std::vector<uint16_t>> own(g_decks.size()), any(g_decks.size()); std::vector<uint8_t> res(net.vocab.size() + 1, 0), keep(g_decks.size(), 0);
		{ std::map<uint16_t, std::set<std::string>> fam; std::set<std::string> k; std::ifstream f("tests/unknown-decks/reserved.txt"); std::string l; while (std::getline(f, l)) if (!l.empty() && l[0] != '#') k.insert(l);
		  for (size_t d = 0; d < g_decks.size(); d++) { keep[d] = k.count(names[d]) > 0; for (auto* v : {&g_decks[d].main, &g_decks[d].extra}) for (uint32_t c : *v) if (uint16_t i = net.known(c)) fam[i].insert(g_family[d]); }
		  for (size_t d = 0; d < g_decks.size(); d++) { std::set<uint16_t> s; for (auto* v : {&g_decks[d].main, &g_decks[d].extra}) for (uint32_t c : *v) if (uint16_t i = net.known(c)) s.insert(i); for (uint16_t i : s) { any[d].push_back(i); if (fam[i].size() <= 2) { own[d].push_back(i); if (keep[d]) res[i] = 1; } } } }
		std::vector<Decision> data; std::mutex mu; std::atomic<int> next{0};
		parallel(threads, [&](int) { for (;;) { int i = next++; if (i >= batch) return; uint64_t x = seed * 999 + (uint64_t)i * 1000003; std::vector<Decision> rec[2]; Seat st[2]; st[0] = {(int)(splitmix(x) % g_decks.size()), &net, 1, &rec[0]}; st[1] = {(int)(splitmix(x) % g_decks.size()), &net, 1, &rec[1]};
			if (play(st, splitmix(x)) < 0) continue; std::lock_guard<std::mutex> l(mu); for (int p = 0; p < 2; p++) for (size_t k = 0; k < rec[p].size(); k += 2) { auto& d = rec[p][k]; d.deck[0] = (int16_t)st[p].deck; d.deck[1] = (int16_t)st[1 - p].deck; data.push_back(std::move(d)); } } });
		printf("%zu decisions\n", data.size()); fflush(stdout);
		auto gap = [&](Net& n, bool honest) {   // honest: decisions of reserved decks, their own cards unknown
			g_read.own = own; g_read.all = own; g_read.reserved.assign(net.vocab.size() + 1, 0); std::mt19937_64 r(5); double s = 0; long m = 0, ag = 0, kn = 0; Net::Cache c, c2; Decision o; std::vector<uint8_t> lost;
			float keep_drop = n.read_drop; n.read_drop = 0; n.ghost_seed = 9; n.refresh();
			for (size_t i = 0; i < data.size() && m < 12000; i += 3) { Decision d = data[i]; bool h = keep[(size_t)d.deck[0]]; if (h != honest) continue; d.deck[1] = d.deck[0]; if (!as_unknown(n, d, o, lost, r)) continue;
				n.forward(d.s, d.opts, c); n.forward(o.s, o.opts, c2); auto soft = [](std::vector<float> l, size_t k) { l.resize(k); float b = *std::max_element(l.begin(), l.end()), t = 0; for (float& x : l) t += x = std::exp(x - b); for (float& x : l) x /= t; return l; };
				auto p = soft(c.logit, d.opts.size()), q = soft(c2.logit, d.opts.size()); for (size_t k = 0; k < p.size(); k++) if (p[k] > 1e-6f) s += p[k] * std::log(p[k] / std::max(q[k], 1e-9f)); m++; size_t bp = (size_t)(std::max_element(p.begin(), p.end()) - p.begin()), bq = (size_t)(std::max_element(q.begin(), q.end()) - q.begin()); if (p[bp] > 0.6f) { kn++; ag += bp == bq; } }
			g_agree = 100.0 * (double)ag / (double)std::max(1L, kn);
			n.read_drop = keep_drop; return s / (double)std::max(1L, m); };
		{ double g1 = gap(net, false), a1 = g_agree, g2 = gap(net, true); printf("%-34s practised %.3f (same choice %.1f%%)  reserved %.3f (%.1f%%)\n", "before", g1, a1, g2, g_agree); } fflush(stdout);
		for (auto& v : split(a["variants"])) {   // part:lr:l2:drop:epochs
			std::istringstream in(v); std::string t; std::vector<double> q; while (std::getline(in, t, ':')) q.push_back(std::atof(t.c_str()));
			Net n = net; Adam opt; std::mt19937_64 rng(3); g_read.only = true; g_read.weight = 1; g_read.share = 1; g_read.part = (int)q[0]; g_read.l2 = (float)q[2]; g_read.drop = (float)q[3];
			std::set<std::string> fams(g_family.begin(), g_family.end()), few; { std::vector<std::string> l(fams.begin(), fams.end()); std::mt19937_64 fr(11); std::shuffle(l.begin(), l.end(), fr); double part = q.size() > 5 ? q[5] : 1; for (size_t k = 0; k < (size_t)(part * (double)l.size()); k++) few.insert(l[k]); }
			for (int e = 0; e < (int)q[4]; e++) { g_read.own = own; g_read.all = any; g_read.reserved = res; for (size_t d = 0; d < g_decks.size(); d++) for (auto* z : {&g_read.own[d], &g_read.all[d]}) z->erase(std::remove_if(z->begin(), z->end(), [&](uint16_t i) { return res[i] || !few.count(g_family[d]); }), z->end());
				ppo(n, opt, data, threads, 1, 1024, (float)(q[1] * (e + 1 == (int)q[4] ? 0.2 : 1)), 0, rng, false);
				{ double g1 = gap(n, false), a1 = g_agree, g2 = gap(n, true); printf("%-28s ep %d  practised %.3f (%.1f%%)  reserved %.3f (%.1f%%)\n", v.c_str(), e + 1, g1, a1, g2, g_agree); } fflush(stdout); }
		}
		return 0;
	}
	float lr = (float)num("lr", 8e-4), lambda = (float)num("lambda", 0.8), ent = (float)num("entropy", 0.0);
	double p_rules = num("rules-share", 0.25), p_pool = pool.empty() ? 0 : num("pool-share", 0.15);
	// New or changed decks get more practice: in a share of the games the learner plays one of them (--focus names, --focus-share).
	// Off by default; the loop passes the decks changed in the last days (scripts/focus.py, learning.json focus_days / focus_share).
	std::vector<int> focus; const double p_focus = num("focus-share", 0);
	if (a.count("focus")) for (auto& x : split(a["focus"])) for (size_t i = 0; i < names.size(); i++) if (names[i] == x) focus.push_back((int)i);
	if (!focus.empty() && p_focus > 0) printf("focus: %zu new or changed decks in %.0f%% of the games (%s)\n", focus.size(), 100 * p_focus, a["focus"].c_str());
	g_explore_any = num("explore", g_explore_any); g_explore_extra = num("explore-extra", g_explore_extra);
	// Forgetting (--forget 0.25: in that share of the games): one or both players don't know the cards of one of the two decks and must play
	// from what is printed on them. Only what reads cards learns from those cards, their learned vectors stay as they are (net.h, refresh()).
	// Practice (--practice DIR): decks of cards the player doesn't know (scripts/practice_decks.py). It never gets to know them: they are always
	// played from what is printed on them, only the card reader learns, and nothing about these cards is saved.
	const size_t real = g_decks.size(), known_cards = net.vocab.size(); std::vector<uint8_t> strange, strange_too;
	if (a.count("practice")) {
		std::vector<uint32_t> more; std::vector<std::string> pn;
		for (auto& f : fs::directory_iterator(a["practice"])) if (f.path().extension() == ".ydk") pn.push_back(f.path().string());
		std::sort(pn.begin(), pn.end());
		for (auto& f : pn) { g_decks.push_back(read_ydk(f)); g_family.push_back(fs::path(f).stem().string()); names.push_back(g_family.back()); g_brains.push_back(Brain()); g_books.push_back(Book()); for (auto* v : {&g_decks.back().main, &g_decks.back().extra}) more.insert(more.end(), v->begin(), v->end()); }
		net.add_cards(more); for (Net& x : pool) x.add_cards(more);
		strange.assign(net.vocab.size(), 0); for (size_t i = known_cards; i < strange.size(); i++) strange[i] = 1;
		// Cards of the reserved test decks: unknown as well, but only while two practice decks play, so that the real lists are never practised
		strange_too = strange; int extra_cards = 0; { std::ifstream f(a["practice"] + "/reserved-cards.txt"); uint32_t c; while (f >> c) if (uint16_t i = net.known(c)) if (!strange_too[i]) { strange_too[i] = 1; extra_cards++; } }
		g_read.practice = true; printf("practice: %zu decks, %zu cards it doesn't know, %d of the reserved decks\n", pn.size(), net.vocab.size() - known_cards, extra_cards);
	}
	const double p_forget = num("forget", 0); long forgetful = 0;
	std::vector<std::vector<uint16_t>> special(g_decks.size()), deck_cards(g_decks.size());   // cards of at most two deck families; all cards
	{
		std::map<uint16_t, std::set<std::string>> fam;
		for (size_t d = 0; d < real; d++) for (auto* v : {&g_decks[d].main, &g_decks[d].extra}) for (uint32_t c : *v) if (uint16_t i = net.known(c)) fam[i].insert(g_family[d]);
		for (size_t d = 0; d < real; d++) { std::set<uint16_t> s; for (auto* v : {&g_decks[d].main, &g_decks[d].extra}) for (uint32_t c : *v) if (uint16_t i = net.known(c)) s.insert(i); for (uint16_t i : s) { deck_cards[d].push_back(i); if (fam[i].size() <= 2) special[d].push_back(i); } }
	}
	// decks whose own cards are never forgotten in training: their unknown-cards score stays an honest test
	g_read.only = num("read-only", 0) > 0; g_read.drop = (float)num("read-drop", 0.5); g_read.part = (int)num("read-part", 13); g_read.l2 = (float)num("read-l2", 0); g_read.weight = (float)num("read", 0); g_read.share = (float)num("read-share", 0.5); g_read.reserved.assign(net.vocab.size() + 1, 0);
	{
		std::set<std::string> keep; std::ifstream f(a.count("reserved") ? a["reserved"] : "tests/unknown-decks/reserved.txt"); std::string l; while (std::getline(f, l)) if (!l.empty() && l[0] != '#') keep.insert(l);
		int k = 0; for (size_t d = 0; d < real; d++) if (keep.count(names[d])) { k++; for (uint16_t i : special[d]) g_read.reserved[i] = 1; }
		for (auto* v : {&special, &deck_cards}) for (auto& q : *v) q.erase(std::remove_if(q.begin(), q.end(), [&](uint16_t i) { return g_read.reserved[i]; }), q.end());
		g_read.own = special; g_read.all = deck_cards; if (p_forget > 0 || g_read.weight > 0) printf("reading: %d reserved decks, never practised\n", k);
	}
	int warm = (int)num("warmup", 0);     // rounds that only learn to predict the winner
	printf("%zu decks, %zu cards, %zu parameters, %d threads, %zu earlier versions\n", g_decks.size(), net.vocab.size(), np, threads, pool.size()); fflush(stdout);
	Adam opt; std::mt19937_64 rng(seed * 77 + 5);
	auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	// Steady learning: the step size may shrink during the run (--lr-end), and what is saved may be the average of the network over the
	// last part of the run (--average-from 0.5: the last half) instead of its last, accidental position.
	const float lr_end = (float)num("lr-end", lr); const double avg_from = num("average-from", 1);
	std::vector<std::vector<double>> avg; long avg_n = 0;
	auto save = [&] {
		Net m = net; if (!avg_n) { m.strip(known_cards); m.save_file(a["out"], false); return; }
		for (size_t k = 0; k < m.p.size(); k++) for (size_t i = 0; i < m.p[k].w.size(); i++) m.p[k].w[i] = (float)(avg[k][i] / (double)avg_n);
		m.refresh(); m.strip(known_cards); m.save_file(a["out"], false);
	};
	long games = 0, decisions = 0;
	double rw = 0; int rn = 0;            // running score against the rule-based player (with exploration)
	g_stuck = [&] { save(); };  // the network is not being changed while games are played
	watchdog(60);
	for (int it = 1; secs() < minutes * 60; it++) {
		std::atomic<int> next{0}; std::mutex mu; std::vector<Decision> data;
		if (p_forget > 0 || g_read.practice) { net.ghost_seed = rng(); net.refresh(); }     // another "unknown card" every round
		g_alive++; g_watch = true;
		uint64_t base = rng(); double w = 0, len = 0; int wn = 0, err = 0; double tp = secs();
		parallel(threads, [&](int) {
			for (;;) {
				int i = next++; if (i >= batch) return;
				uint64_t x = base + (uint64_t)i * 1000003;
				auto u = [&]() { return (double)(splitmix(x) >> 11) / 9007199254740992.0; };
				std::vector<Decision> rec[2]; Seat st[2]; double kind = u();
				int learner = u() < 0.5 ? 0 : 1; const Net* on = &net;
				if (kind < p_rules) on = nullptr; else if (kind < p_rules + p_pool) on = &pool[(size_t)(u() * (double)pool.size())];
				st[learner] = {all[(size_t)(u() * (double)all.size())], &net, 1, &rec[learner]};
				if (!focus.empty() && p_focus > 0 && u() < p_focus) st[learner].deck = focus[(size_t)(u() * (double)focus.size())];
				st[1 - learner] = {(int)(u() * (double)g_decks.size()), on, on ? 1.0 : 0.0, on == &net ? &rec[1 - learner] : nullptr};
				std::vector<uint8_t> lost;
				if (g_read.practice) {   // a fifth of the games with our own decks (the knowing side teaches), the rest with practice decks, mostly mirrors
					const double k = u(); auto strange_deck = [&] { return (int)(real + (size_t)(u() * (double)(g_decks.size() - real))); };
					if (k > 0.2) { st[learner].deck = strange_deck(); if (k < 0.65) st[1 - learner].deck = st[learner].deck; else if (k < 0.9) st[1 - learner].deck = strange_deck(); else st[1 - learner].deck = (int)(u() * (double)real); }
					else st[1 - learner].deck = (int)(u() * (double)real);
					for (int p = 0; p < 2; p++) if (st[p].net == &net) st[p].forgot = st[0].deck >= (int)real && st[1].deck >= (int)real ? &strange_too : &strange;
				}
				if (u() < p_forget) {
					const size_t d = (size_t)st[u() < 0.6 ? learner : 1 - learner].deck; const double part = u() < 0.75 ? 1 : 0.3 + 0.7 * u();   // mostly a deck's own cards, sometimes any part of it
					lost.assign(net.vocab.size(), 0); for (uint16_t c : part == 1 ? special[d] : deck_cards[d]) if (part == 1 || u() < part) lost[c] = 1;
					const double who = u(); for (int p = 0; p < 2; p++) if (st[p].net == &net && (who < 0.2 || (who < 0.6) == (p == learner))) st[p].forgot = &lost;
				}
				double r = play(st, splitmix(x));
				if (r < 0) { std::lock_guard<std::mutex> l(mu); err++; continue; }
				judge(rec[0], r, lambda); judge(rec[1], 1 - r, lambda);
				std::lock_guard<std::mutex> l(mu); forgetful += !lost.empty();
				for (int p = 0; p < 2; p++) for (auto& d : rec[p]) { d.deck[0] = (int16_t)st[p].deck; d.deck[1] = (int16_t)st[1 - p].deck; }
				for (auto& q : rec) { for (auto& d : q) data.push_back(std::move(d)); }
				len += (double)(rec[0].size() + rec[1].size());
				if (!on) { w += learner == 0 ? r : 1 - r; wn++; }
			}
		});
		g_watch = false;
		double tl = secs();
		if (data.size() < 100) continue;
		const double done = std::min(1.0, secs() / (minutes * 60)); const float now = lr + (lr_end - lr) * (float)done;
		PpoStats s = ppo(net, opt, data, threads, (int)num("epochs", 4), (size_t)num("minibatch", 2048), it <= warm ? 1e-3f : now, ent, rng, it <= warm);
		games += batch; decisions += (long)data.size();
		if (done >= avg_from) {
			if (avg.empty()) for (auto& q : net.p) avg.emplace_back(q.w.size(), 0.0);
			for (size_t k = 0; k < avg.size(); k++) for (size_t i = 0; i < avg[k].size(); i++) avg[k][i] += net.p[k].w[i];
			avg_n++;
		}
		rw = 0.9 * rw + w; rn = (int)(0.9 * rn) + wn;
		if (it % 10 == 1) printf("%5.1f min  round %d  games %ld  decisions %ld  vs rules %.1f%%  value error %.3f of %.3f  entropy %.2f  kl %.4f  reading gap %.3f  play %.0fs learn %.0fs%s\n", secs() / 60, it, games, decisions,
			100 * rw / std::max(1, rn), s.vloss / (double)s.n, s.var, s.ent / (double)s.n, s.kl / (double)s.n, s.read / (double)std::max(1L, s.reads), tl - tp, secs() - tl, err ? " (engine errors)" : ""), fflush(stdout);
		if (it % 20 == 0) save();
	}
	save();
	if (forgetful) printf("games with forgotten cards: %ld\n", forgetful);
	printf("done: %ld games, %ld decisions\n", games, decisions);
	return 0;
}
