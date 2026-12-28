// Hidden-card guesser ("belief"): from what a player may see, how likely each card of the opponent's decklist is
//   - in the opponent's hand, - face-down in their Spell/Trap Zone, - face-down in their Monster Zone.
//
// Why: the thinking player imagines the rest of the game many times. In each imagined game the opponent's hidden cards are dealt
// again. Dealt uniformly at random, the player can't learn things like "they set two cards and didn't answer my big summon:
// probably no Solemn Warning". Dealt from these guesses, it can. Nothing about cards is written by hand: the guesser learns
// from finished training games, where the hidden cards are known afterwards (runner/learn.cpp, mode "belief").
//
// Input: the same situation the learned player sees (net_state in runner/net.h, which includes the opponent's decklist and the
// cards known to be in their hand). Output: one score per card of the opponent's Main Deck and place; softmax over the cards.
// File "YGB1": number of cards, codes, number of parameters, parameters (float).
#pragma once
#include "net.h"

namespace ygosim {
namespace bl {
constexpr int D = 24;   // numbers per card
constexpr int H = 96;   // hidden size
constexpr int S = 3;    // places: hand, face-down Spell/Trap, face-down monster
constexpr int Z = nn::Z, G = nn::G, A = nn::A0;   // the first A0 properties of the policy network's table

struct Sample {
	nn::State s;                                 // the situation (card indexes of the policy network `net`)
	std::vector<uint32_t> cand;                  // codes of the opponent's Main Deck (each once)
	std::array<std::vector<float>, S> target;    // true share of each candidate among the hidden cards of each place
	std::array<bool, S> has{};                   // is there a hidden card in that place?
};

struct Belief {
	std::vector<uint32_t> vocab;                 // index -> code (0 = unknown)
	std::unordered_map<uint32_t, uint32_t> index;
	std::vector<nn::Param> p;
	enum { E, T, WZ, WG, B1, W2, B2, Q, U, NP };
	void layout() {
		size_t C = vocab.size();
		p = {{"E", C * D, {}}, {"T", (size_t)A * D, {}}, {"WZ", (size_t)Z * D * H, {}}, {"WG", (size_t)G * H, {}}, {"B1", H, {}},
		     {"W2", (size_t)H * H, {}}, {"B2", H, {}}, {"Q", (size_t)S * H * D, {}}, {"U", (size_t)S * D, {}}};
		for (auto& q : p) q.w.assign(q.n, 0.0f);
	}
	uint32_t idx(uint32_t code) const { auto it = index.find(code); return it == index.end() ? 0 : it->second; }
	void add_cards(const std::vector<uint32_t>& codes, uint64_t seed = 3) {
		std::mt19937_64 r(seed); std::normal_distribution<float> nd(0, 0.05f);
		if (vocab.empty()) vocab.push_back(0);
		for (uint32_t c0 : codes) {
			uint32_t c = nn::Net::canon(c0);
			if (!c || index.count(c)) continue;
			index[c] = (uint32_t)vocab.size(); vocab.push_back(c);
			if (!p.empty()) { for (int d = 0; d < D; d++) p[E].w.push_back(nd(r)); p[E].n += D; }
		}
	}
	void init(uint64_t seed) {
		layout();
		std::mt19937_64 r(seed);
		auto fill = [&](int k, float s) { std::normal_distribution<float> nd(0, s); for (float& x : p[k].w) x = nd(r); };
		fill(E, 0.05f); fill(T, 0.1f); fill(WZ, 0.05f); fill(WG, 0.1f); fill(W2, 0.1f); fill(Q, 0.05f);
	}
	// card vector: learned part + printed properties (taken from the policy network's table) x T
	void emb(const nn::Net& net, uint32_t code, float* e) const {
		uint32_t i = idx(nn::Net::canon(code));
		for (int d = 0; d < D; d++) e[d] = p[E].w[(size_t)i * D + d];
		uint16_t ni = net.idx(code);
		const float* a = &net.attr[(size_t)ni * nn::A];
		for (int b = 0; b < A; b++) if (a[b]) for (int d = 0; d < D; d++) e[d] += a[b] * p[T].w[(size_t)b * D + d];
	}

	struct Cache {
		float u[Z][D]; bool used[Z];
		float a1[H], h1[H], a2[H], h2[H], q[S][D];
		std::vector<std::array<float, D>> ce;    // candidate vectors
		std::array<std::vector<float>, S> prob;
		std::vector<std::array<float, D>> se;    // vectors of the situation's cards
	};
	void forward(const nn::Net& net, const nn::State& s, const std::vector<uint32_t>& cand, Cache& c) const {
		std::memset(c.u, 0, sizeof c.u); std::memset(c.used, 0, sizeof c.used);
		c.se.resize(s.cards.size());
		for (size_t k = 0; k < s.cards.size(); k++) {
			auto [z, i] = s.cards[k];
			emb(net, net.vocab[i], c.se[k].data());
			c.used[z] = true;
			for (int d = 0; d < D; d++) c.u[z][d] += nn::ZS[z] * c.se[k][d];
		}
		std::memcpy(c.a1, p[B1].w.data(), sizeof c.a1);
		for (int z = 0; z < Z; z++) if (c.used[z]) for (int d = 0; d < D; d++) { float x = c.u[z][d]; if (!x) continue; const float* w = &p[WZ].w[((size_t)z * D + d) * H]; for (int h = 0; h < H; h++) c.a1[h] += x * w[h]; }
		for (int g = 0; g < G; g++) if (float x = s.g[g]) { const float* w = &p[WG].w[(size_t)g * H]; for (int h = 0; h < H; h++) c.a1[h] += x * w[h]; }
		for (int h = 0; h < H; h++) c.h1[h] = c.a1[h] > 0 ? c.a1[h] : 0;
		std::memcpy(c.a2, p[B2].w.data(), sizeof c.a2);
		for (int k = 0; k < H; k++) if (float x = c.h1[k]) { const float* w = &p[W2].w[(size_t)k * H]; for (int h = 0; h < H; h++) c.a2[h] += x * w[h]; }
		for (int h = 0; h < H; h++) c.h2[h] = c.a2[h] > 0 ? c.a2[h] : 0;
		for (int sl = 0; sl < S; sl++) for (int d = 0; d < D; d++) {
			float q = p[U].w[(size_t)sl * D + d];
			for (int h = 0; h < H; h++) if (c.h2[h]) q += c.h2[h] * p[Q].w[((size_t)sl * H + h) * D + d];
			c.q[sl][d] = q;
		}
		c.ce.resize(cand.size());
		for (size_t k = 0; k < cand.size(); k++) emb(net, cand[k], c.ce[k].data());
		for (int sl = 0; sl < S; sl++) {
			auto& pr = c.prob[sl]; pr.assign(cand.size(), 0);
			float best = -1e30f;
			for (size_t k = 0; k < cand.size(); k++) { float l = 0; for (int d = 0; d < D; d++) l += c.q[sl][d] * c.ce[k][d]; pr[k] = l; best = std::max(best, l); }
			float sum = 0; for (float& x : pr) { x = std::exp(x - best); sum += x; }
			for (float& x : pr) x /= sum;
		}
	}
	// gradient of the loss (cross-entropy against the true shares) into g; returns the loss
	float backward(const nn::Net& net, const Sample& x, const Cache& c, float scale, std::vector<std::vector<float>>& g) const {
		float loss = 0;
		std::vector<std::array<float, D>> dce(x.cand.size());
		for (auto& a : dce) a.fill(0);
		float dq[S][D] = {{0}};
		for (int sl = 0; sl < S; sl++) {
			if (!x.has[sl]) continue;
			for (size_t k = 0; k < x.cand.size(); k++) {
				float t = x.target[sl][k], pr = c.prob[sl][k];
				if (t > 0) loss -= t * std::log(std::max(pr, 1e-9f));
				float dl = (pr - t) * scale;
				if (dl == 0) continue;
				for (int d = 0; d < D; d++) { dq[sl][d] += dl * c.ce[k][d]; dce[k][d] += dl * c.q[sl][d]; }
			}
		}
		float dh2[H] = {0};
		for (int sl = 0; sl < S; sl++) for (int d = 0; d < D; d++) {
			float v = dq[sl][d]; if (!v) continue;
			g[U][(size_t)sl * D + d] += v;
			for (int h = 0; h < H; h++) if (c.h2[h]) { g[Q][((size_t)sl * H + h) * D + d] += c.h2[h] * v; dh2[h] += p[Q].w[((size_t)sl * H + h) * D + d] * v; }
		}
		float da2[H];
		for (int h = 0; h < H; h++) { da2[h] = c.a2[h] > 0 ? dh2[h] : 0; g[B2][h] += da2[h]; }
		float dh1[H] = {0};
		for (int k = 0; k < H; k++) if (float x1 = c.h1[k]) { float t = 0; float* w = &g[W2][(size_t)k * H]; const float* pw = &p[W2].w[(size_t)k * H]; for (int h = 0; h < H; h++) { w[h] += x1 * da2[h]; t += pw[h] * da2[h]; } dh1[k] = t; }
		float da1[H];
		for (int h = 0; h < H; h++) { da1[h] = c.a1[h] > 0 ? dh1[h] : 0; g[B1][h] += da1[h]; }
		for (int k = 0; k < G; k++) if (float x1 = x.s.g[k]) { float* w = &g[WG][(size_t)k * H]; for (int h = 0; h < H; h++) w[h] += x1 * da1[h]; }
		float du[Z][D];
		for (int z = 0; z < Z; z++) if (c.used[z]) for (int d = 0; d < D; d++) {
			float* w = &g[WZ][((size_t)z * D + d) * H]; const float* pw = &p[WZ].w[((size_t)z * D + d) * H]; float t = 0, xu = c.u[z][d];
			for (int h = 0; h < H; h++) { w[h] += xu * da1[h]; t += pw[h] * da1[h]; }
			du[z][d] = t;
		}
		auto put_emb = [&](uint32_t code, const float* de) {
			uint32_t i = idx(nn::Net::canon(code));
			for (int d = 0; d < D; d++) g[E][(size_t)i * D + d] += de[d];
			const float* a = &net.attr[(size_t)net.idx(code) * nn::A];
			for (int b = 0; b < A; b++) if (a[b]) for (int d = 0; d < D; d++) g[T][(size_t)b * D + d] += a[b] * de[d];
		};
		for (size_t k = 0; k < x.cand.size(); k++) put_emb(x.cand[k], dce[k].data());
		for (size_t k = 0; k < x.s.cards.size(); k++) {
			auto [z, i] = x.s.cards[k];
			float de[D]; for (int d = 0; d < D; d++) de[d] = nn::ZS[z] * du[z][d];
			put_emb(net.vocab[i], de);
		}
		return loss;
	}

	std::string save() const {
		std::string o("YGB1");
		auto u32 = [&](uint32_t v) { o.append((const char*)&v, 4); };
		u32((uint32_t)vocab.size()); for (uint32_t c : vocab) u32(c);
		uint32_t n = 0; for (auto& q : p) n += (uint32_t)q.n; u32(n);
		for (auto& q : p) o.append((const char*)q.w.data(), q.w.size() * 4);
		return o;
	}
	bool load(const char* b, size_t len) {
		if (len < 12 || std::memcmp(b, "YGB1", 4)) return false;
		size_t i = 4;
		auto u32 = [&]() { uint32_t v = 0; if (i + 4 <= len) std::memcpy(&v, b + i, 4); i += 4; return v; };
		uint32_t C = u32(); if (C == 0 || C > 60000) return false;
		vocab.clear(); index.clear();
		for (uint32_t k = 0; k < C; k++) { vocab.push_back(u32()); if (vocab.back()) index[vocab.back()] = k; }
		uint32_t n = u32(); layout();
		size_t want = 0; for (auto& q : p) want += q.n;
		if (want != n || i + (size_t)n * 4 != len) return false;
		for (auto& q : p) { std::memcpy(q.w.data(), b + i, q.n * 4); i += q.n * 4; }
		return true;
	}
#ifndef YGOSIM_WEB
	bool load_file(const std::string& path) { std::ifstream f(path, std::ios::binary); if (!f) return false; std::string s((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>()); return load(s.data(), s.size()); }
	void save_file(const std::string& path) const { std::ofstream f(path, std::ios::binary); std::string s = save(); f.write(s.data(), (std::streamsize)s.size()); }
#endif
};

// The opponent's Main Deck cards (each once) and how many copies of each.
inline void main_deck_cards(const std::vector<uint32_t>* deck, std::vector<uint32_t>& cand, std::vector<int>& copies) {
	cand.clear(); copies.clear();
	if (!deck) return;
	std::map<uint32_t, int> n;
	for (uint32_t c : *deck) { const Card* ci = card_info(c); if (ci && (ci->data.type & (TYPE_FUSION | TYPE_SYNCHRO | TYPE_XYZ | TYPE_LINK))) continue; n[c]++; }
	for (auto& [c, k] : n) { cand.push_back(c); copies.push_back(k); }
}

// The true hidden cards of `op` (engine view), as shares over `cand`, for training.
inline bool hidden_truth(OCG_Duel duel, uint8_t op, const std::vector<uint32_t>& cand, Sample& x) {
	std::unordered_map<uint32_t, size_t> at; for (size_t k = 0; k < cand.size(); k++) at[cand[k]] = k;
	for (auto& t : x.target) t.assign(cand.size(), 0.0f);
	auto put = [&](int sl, uint32_t code) { auto it = at.find(code); if (it == at.end()) it = at.find(nn::Net::canon(code)); if (it != at.end()) { x.target[sl][it->second] += 1; x.has[sl] = true; } };
	for (uint32_t c : query_codes(duel, op, LOCATION_HAND)) if (c) put(0, c);
	for (int sl = 1; sl <= 2; sl++) {
		OCG_QueryInfo q = {}; q.flags = QUERY_CODE | QUERY_POSITION; q.con = op; q.loc = sl == 1 ? LOCATION_SZONE : LOCATION_MZONE;
		uint32_t len = 0; const uint8_t* b = (const uint8_t*)OCG_DuelQueryLocation(duel, &len, &q);
		if (!b || len < 4) continue;
		Rd r(b, len); r.get<uint32_t>();
		int slot = 0;
		while (r.ok && r.i < r.n) {
			uint16_t sz = r.get<uint16_t>(); if (sz == 0) { slot++; continue; }
			uint32_t code = 0, pos = 0;
			for (;;) { if (!r.ok) break; uint32_t f = r.get<uint32_t>(); if (f == QUERY_END) break; size_t body = sz >= 4 ? sz - 4 : 0; if (body == 4) { uint32_t v = r.get<uint32_t>(); if (f == QUERY_CODE) code = v; else if (f == QUERY_POSITION) pos = v; } else r.skip(body); sz = r.get<uint16_t>(); }
			if (code && !(pos & POS_FACEUP) && (sl == 2 || slot < 5)) put(sl, code);
			slot++;
		}
	}
	for (int sl = 0; sl < S; sl++) if (x.has[sl]) { float sum = 0; for (float v : x.target[sl]) sum += v; for (float& v : x.target[sl]) v /= sum; }
	return x.has[0] || x.has[1] || x.has[2];
}

// Weights for the engine's weighted re-deal (OCG_DuelResampleHiddenWeighted): per card copy, relative to "every card equally likely" (= 1).
// A fifth of the weight stays uniform so that a confident wrong guess can't rule a card out.
inline void belief_weights(const Belief& b, const nn::Net& net, const GameView& v, uint8_t me, std::vector<uint32_t>& codes, std::vector<float>& w) {
	codes.clear(); w.clear();
	uint8_t op = (uint8_t)(1 - me);
	std::vector<int> copies;
	main_deck_cards(v.deck_cards[op], codes, copies);
	if (codes.empty()) return;
	Belief::Cache c;
	b.forward(net, net_state(net, v, me, MSG_SELECT_IDLECMD), codes, c);
	float total = 0; for (int k : copies) total += (float)k;
	w.assign(codes.size() * 3, 1.0f);
	for (size_t k = 0; k < codes.size(); k++)
		for (int sl = 0; sl < S; sl++) w[k * 3 + (size_t)sl] = 0.8f * c.prob[sl][k] * total / (float)copies[k] + 0.2f;
}
} // namespace bl
} // namespace ygosim
