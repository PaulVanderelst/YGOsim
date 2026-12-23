// Self-play learning for the "net" player (runner/net.h).
//
//   learn train --decks DIR --cdb DIR --scripts DIR --in NET --out NET --minutes M [--threads T] [--seed S] [--pool FILE,FILE] [--games N]
//   learn eval  --decks DIR ... --in NET --games N [--against heuristic|NETFILE] [--only deck,deck] [--json FILE]
//   learn average --out NET NET NET ...      mean of networks trained in parallel from the same start
//
// Every decision of every game is kept with what the network expected at that moment. When the game is over, each decision
// is judged by how the chance to win developed afterwards (generalized advantage estimation), and the network makes the
// decisions that turned out better than expected more likely, the others less likely, in small safe steps (PPO).
// Opponents: itself, the rule-based player with its trained brains, and earlier versions of itself.
#include <chrono>
#include <functional>
#include <thread>
#include "net.h"
#include "search.h"
using namespace ygosim;
using nn::Net; using nn::Decision;

static std::vector<Deck> g_decks;
static std::vector<Brain> g_brains;
static std::vector<Book> g_books;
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

struct Seat { int deck; const Net* net; double temp; std::vector<Decision>* rec; long decided = 0, differs = 0; };

// One game; returns 1 / 0 / 0.5 for player 0 (goes first), -1 on an engine error.
static double play(Seat seat[2], uint64_t seed) {
	const Deck* dk[2] = {&g_decks[seat[0].deck], &g_decks[seat[1].deck]};
	std::unique_ptr<HeuristicAgent> ag[2];
	NetAgent* na[2] = {nullptr, nullptr};
	for (int p = 0; p < 2; p++) {
		uint64_t s = seed * 7919 + (p ? 101 : 13);
		if (seat[p].net) { auto a = std::make_unique<NetAgent>(s, seat[p].net, g_brains[seat[p].deck]); a->temperature = seat[p].temp; a->record = seat[p].rec; na[p] = a.get(); ag[p] = std::move(a); }
		else ag[p] = std::make_unique<HeuristicAgent>(s, g_brains[seat[p].deck]);
		if (!g_books[seat[p].deck].empty()) ag[p]->book = &g_books[seat[p].deck];
	}
	OCG_Duel duel = create_duel(dk, seed, g_flags);
	if (!duel) return -1;
	GameView view; view.duel = duel;
	std::vector<uint32_t> dc[2];
	for (int p = 0; p < 2; p++) { dc[p] = dk[p]->main; dc[p].insert(dc[p].end(), dk[p]->extra.begin(), dk[p]->extra.end()); view.deck_cards[p] = &dc[p]; }
	OCG_StartDuel(duel);
	std::vector<uint8_t> req; uint8_t rt = 0; int attempts = 0;
	double result = -2;
	auto began = std::chrono::steady_clock::now();
	for (long iter = 0; iter < 60000 && result == -2; iter++) {
		// a few card combinations loop for minutes: call it a draw
		if ((iter & 63) == 0 && std::chrono::duration<double>(std::chrono::steady_clock::now() - began).count() > 20) { result = 0.5; break; }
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
			case MSG_SUMMONING: case MSG_SPSUMMONING: case MSG_FLIPSUMMONING: { r.get<uint32_t>(); Loc l = read_loc(r); if (r.ok && l.con <= 1) view.summoned_by = l.con; break; }
			case MSG_CHAINING: { uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r); uint8_t tc = r.get<uint8_t>(); uint8_t w = tc <= 1 ? tc : l.con; view.chain.push_back(w); view.on_chaining(code, w); view.summoned_by = 2; break; }
			case MSG_CHAIN_SOLVING: view.on_chain_solving(r.get<uint8_t>()); break;
			case MSG_CHAIN_SOLVED: view.on_chain_solved(); break;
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
	void step(Net& n, std::vector<std::vector<float>>& g, float lr) {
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
struct PpoStats { double kl = 0, ent = 0, vloss = 0, var = 0, clipped = 0; long n = 0; };

static PpoStats ppo(Net& net, Adam& opt, std::vector<Decision>& data, int threads, int epochs, size_t mb, float lr, float ent_c, std::mt19937_64& rng, bool value_only) {
	double mean = 0, sq = 0;
	for (auto& d : data) { mean += d.adv; sq += (double)d.adv * d.adv; }
	mean /= (double)data.size(); float sd = (float)std::sqrt(std::max(1e-6, sq / (double)data.size() - mean * mean));
	std::vector<uint32_t> order(data.size()); std::iota(order.begin(), order.end(), 0u);
	struct W { std::vector<std::vector<float>> g; std::vector<float> ge; PpoStats s; };
	std::vector<W> w((size_t)threads);
	for (auto& x : w) for (auto& q : net.p) x.g.emplace_back(q.n, 0.0f);
	PpoStats out;
	for (int e = 0; e < epochs; e++) {
		double kl0 = 0; long n0 = 0; for (auto& x : w) { kl0 += x.s.kl; n0 += x.s.n; }
		std::shuffle(order.begin(), order.end(), rng);
		for (size_t at = 0; at + mb / 2 < order.size(); at += mb) {
			size_t end = std::min(order.size(), at + mb);
			float scale = 1.0f / (float)(end - at);
			parallel(threads, [&](int th) {
				W& x = w[(size_t)th];
				for (auto& q : x.g) std::fill(q.begin(), q.end(), 0.0f);
				x.ge.assign(net.emb.size(), 0.0f);
				Net::Cache c; std::vector<float> dl, pr;
				for (size_t i = at + (size_t)th; i < end; i += (size_t)threads) {
					Decision& d = data[order[i]];
					net.forward(d.s, d.opts, c);
					size_t n = d.opts.size();
					float best = *std::max_element(c.logit.begin(), c.logit.begin() + (long)n), sum = 0;
					pr.assign(n, 0); for (size_t k = 0; k < n; k++) sum += pr[k] = std::exp(c.logit[k] - best);
					float ent = 0; for (size_t k = 0; k < n; k++) { pr[k] /= sum; if (pr[k] > 1e-8f) ent -= pr[k] * std::log(pr[k]); }
					float lp = std::log(std::max(pr[(size_t)d.chosen], 1e-9f)), ratio = std::exp(std::min(5.0f, lp - d.logp)), adv = (d.adv - (float)mean) / sd;
					bool clipd = (adv > 0 && ratio > 1.2f) || (adv < 0 && ratio < 0.8f);
					dl.assign(n, 0);
					if (!value_only) for (size_t k = 0; k < n; k++) {
						float g = 0;
						if (!clipd) g = -adv * ratio * ((k == (size_t)d.chosen) - pr[k]);
						g += ent_c * pr[k] * (std::log(std::max(pr[k], 1e-9f)) + ent);   // keep trying things
						dl[k] = g * scale;
					}
					float ve = c.v - d.ret;
					net.backward(d.s, d.opts, c, ve * scale, dl, x.g, x.ge);
					x.s.n++; x.s.kl += d.logp - lp; x.s.ent += ent; x.s.vloss += ve * ve; x.s.clipped += clipd; 
				}
				// gradient of the card vectors -> learned part and property weights
				for (size_t i = 0; i < net.vocab.size(); i++) { const float* g = &x.ge[i * nn::D]; float* e = &x.g[Net::E][i * nn::D]; const float* a = &net.attr[i * nn::A];
					for (int k = 0; k < nn::D; k++) e[k] += g[k];
					for (int b = 0; b < nn::A; b++) if (a[b]) for (int k = 0; k < nn::D; k++) x.g[Net::T][(size_t)(b * nn::D + k)] += a[b] * g[k]; }
			});
			for (int th = 1; th < threads; th++) for (size_t k = 0; k < net.p.size(); k++) for (size_t i = 0; i < w[0].g[k].size(); i++) w[0].g[k][i] += w[(size_t)th].g[k][i];
			opt.step(net, w[0].g, lr);
			net.refresh();
		}
		double kl1 = -kl0; long n1 = -n0; for (auto& x : w) { kl1 += x.s.kl; n1 += x.s.n; }
		if (!value_only && kl1 / (double)std::max(1L, n1) > 0.02) break;  // moved far enough from the player that made these games
	}
	for (auto& x : w) { out.n += x.s.n; out.kl += x.s.kl; out.ent += x.s.ent; out.vloss += x.s.vloss; out.clipped += x.s.clipped; }
	double rm = 0, rs = 0; for (auto& d : data) { rm += d.ret; rs += (double)d.ret * d.ret; } rm /= (double)data.size(); out.var = rs / (double)data.size() - rm * rm;
	return out;
}

struct Eval { std::vector<double> win; std::vector<int> n; long decided = 0, differs = 0; };
static Eval* g_eval = nullptr;
// `a` (no exploration) against `b` (nullptr = rule-based player with brains). same = mirror matches, else random deck pairs.
static Eval evaluate(const Net* a, const Net* b, int per_deck, bool same, const std::vector<int>& decks, int threads, uint64_t seed) {
	static Eval e; e = Eval(); g_eval = &e; e.win.assign(g_decks.size(), 0); e.n.assign(g_decks.size(), 0);
	std::atomic<int> next{0}; std::mutex mu; int total = per_deck * (int)decks.size();
	parallel(threads, [&](int) {
		for (;;) {
			int i = next++; if (i >= total) return;
			int d = decks[(size_t)(i / per_deck)], k = i % per_deck;
			uint64_t s = seed * 1000003 + (uint64_t)(d * 100000 + k / 2);           // same cards twice, once from each side
			uint64_t x = s; int o = same ? d : (int)(splitmix(x) % g_decks.size());
			Seat st[2]; int me = k & 1; st[me] = {d, a, 0, nullptr}; st[1 - me] = {o, b, 0, nullptr};
			double r = play(st, s);
			if (r < 0) continue;
			std::lock_guard<std::mutex> l(mu);
			e.win[(size_t)d] += me == 0 ? r : 1 - r; e.n[(size_t)d]++; e.decided += st[me].decided; e.differs += st[me].differs;
		}
	});
	return e;
}
static std::vector<std::string> split(const std::string& s) { std::vector<std::string> o; std::istringstream i(s); std::string x; while (std::getline(i, x, ',')) if (!x.empty()) o.push_back(x); return o; }

int main(int argc, char** argv) {
	std::string mode = argc > 1 ? argv[1] : "";
	std::map<std::string, std::string> a; std::vector<std::string> files;
	for (int i = 2; i < argc; i++) { std::string k = argv[i]; if (k.rfind("--", 0) == 0 && i + 1 < argc) a[k.substr(2)] = argv[++i]; else files.push_back(k); }
	auto num = [&](const char* k, double d) { return a.count(k) ? std::atof(a[k].c_str()) : d; };
	if (mode != "train" && mode != "eval" && mode != "average") { fprintf(stderr, "learn train|eval|average, see the top of runner/learn.cpp\n"); return 2; }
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
	index_scripts(a.count("scripts") ? a["scripts"] : "vendor/scripts");
	if (num("draw", 1) > 0) g_flags &= ~(uint64_t)DUEL_1ST_TURN_DRAW, g_flags |= DUEL_1ST_TURN_DRAW;
	std::string dir = a.count("decks") ? a["decks"] : "decks";
	std::vector<std::string> names; std::vector<uint32_t> codes;
	for (auto& f : fs::directory_iterator(dir)) if (f.path().extension() == ".ydk") names.push_back(f.path().stem().string());
	std::sort(names.begin(), names.end());
	for (auto& n : names) {
		g_decks.push_back(read_ydk(dir + "/" + n + ".ydk"));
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
	else { net.add_cards(codes); net.init(1); printf("new network\n"); }
	size_t np = 0; for (auto& q : net.p) np += q.n;
	if (mode == "eval") {
		Net other; const Net* b = nullptr;
		std::string ag = a.count("against") ? a["against"] : "heuristic";
		if (ag != "heuristic") { if (!other.load_file(ag)) { fprintf(stderr, "cannot read %s\n", ag.c_str()); return 1; } other.add_cards(codes); b = &other; }
		std::string js = "{\"decks\":{";
		bool same = num("mirror", 1) > 0;
		auto report = [&](const Eval& e) {
			double w = 0; int n = 0;
			for (int d : all) { w += e.win[(size_t)d]; n += e.n[(size_t)d]; printf("%-26s %5.1f%% of %d\n", names[(size_t)d].c_str(), 100 * e.win[(size_t)d] / std::max(1, e.n[(size_t)d]), e.n[(size_t)d]);
				js += (d == all[0] ? "" : ",") + ("\"" + names[(size_t)d] + "\":[" + std::to_string(e.win[(size_t)d]) + "," + std::to_string(e.n[(size_t)d]) + "]"); }
			printf("TOTAL net vs %s (%s): %.1f%% of %d games (+/- %.1f), goes against the rules in %.1f%% of decisions\n", ag.c_str(), same ? "same deck" : "random decks", 100 * w / std::max(1, n), n, 98 / std::sqrt((double)std::max(1, n)), 100.0 * (double)e.differs / (double)std::max(1L, e.decided));
			if (a.count("json")) { std::ofstream f(a["json"]); f << js << "},\"wins\":" << w << ",\"games\":" << n << "}\n"; }
		};
		g_stuck = [&] { report(*g_eval); fflush(stdout); _exit(0); };  // report the games that did finish
		g_watch = true; watchdog(60);
		report(evaluate(&net, b, (int)num("games", 40), same, all, threads, seed));
		return 0;
	}
	// ---- training
	std::vector<Net> pool;
	for (auto& f : split(a["pool"])) { Net x; if (x.load_file(f)) { x.add_cards(codes); pool.push_back(std::move(x)); } }
	double minutes = num("minutes", 10); int batch = (int)num("games", 512);
	float lr = (float)num("lr", 8e-4), lambda = (float)num("lambda", 0.8), ent = (float)num("entropy", 0.0);
	double p_rules = num("rules-share", 0.25), p_pool = pool.empty() ? 0 : num("pool-share", 0.15);
	int warm = (int)num("warmup", 0);     // rounds that only learn to predict the winner
	printf("%zu decks, %zu cards, %zu parameters, %d threads, %zu earlier versions\n", g_decks.size(), net.vocab.size(), np, threads, pool.size()); fflush(stdout);
	Adam opt; std::mt19937_64 rng(seed * 77 + 5);
	auto t0 = std::chrono::steady_clock::now();
	auto secs = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };
	long games = 0, decisions = 0;
	double rw = 0; int rn = 0;            // running score against the rule-based player (with exploration)
	g_stuck = [&] { net.save_file(a["out"], false); };  // the network is not being changed while games are played
	watchdog(60);
	for (int it = 1; secs() < minutes * 60; it++) {
		std::atomic<int> next{0}; std::mutex mu; std::vector<Decision> data;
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
				st[1 - learner] = {(int)(u() * (double)g_decks.size()), on, on ? 1.0 : 0.0, on == &net ? &rec[1 - learner] : nullptr};
				double r = play(st, splitmix(x));
				if (r < 0) { std::lock_guard<std::mutex> l(mu); err++; continue; }
				judge(rec[0], r, lambda); judge(rec[1], 1 - r, lambda);
				std::lock_guard<std::mutex> l(mu);
				for (auto& q : rec) { for (auto& d : q) data.push_back(std::move(d)); }
				len += (double)(rec[0].size() + rec[1].size());
				if (!on) { w += learner == 0 ? r : 1 - r; wn++; }
			}
		});
		g_watch = false;
		double tl = secs();
		if (data.size() < 100) continue;
		PpoStats s = ppo(net, opt, data, threads, (int)num("epochs", 4), (size_t)num("minibatch", 2048), it <= warm ? 1e-3f : lr, ent, rng, it <= warm);
		games += batch; decisions += (long)data.size();
		rw = 0.9 * rw + w; rn = (int)(0.9 * rn) + wn;
		if (it % 10 == 1) printf("%5.1f min  round %d  games %ld  decisions %ld  vs rules %.1f%%  value error %.3f of %.3f  entropy %.2f  kl %.4f  play %.0fs learn %.0fs%s\n", secs() / 60, it, games, decisions,
			100 * rw / std::max(1, rn), s.vloss / (double)s.n, s.var, s.ent / (double)s.n, s.kl / (double)s.n, tl - tp, secs() - tl, err ? " (engine errors)" : ""), fflush(stdout);
		if (it % 20 == 0) net.save_file(a["out"], false);
	}
	net.save_file(a["out"], false);
	printf("done: %ld games, %ld decisions\n", games, decisions);
	return 0;
}
