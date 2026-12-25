// Learned player ("net"): a small neural network that looks at the whole situation and scores every option of a question.
//
//   situation  the cards in each zone (hand, field, GY, banished, Extra Deck, what is left in our Deck, the opponent's visible
//              cards and decklist, the open chain) + numbers (life points, card counts, ATK, phase, who summoned...)
//   option     the card, what is done with it, where it is, whose it is, its ATK...
//   output     how good each option is, and the chance to win from here (so card advantage, tempo etc. are learned, not hand-written)
//
// It starts as an exact copy of the rule-based player (the option the rules would take has a head start) and learns by
// self-play when to do something else (runner/learn.cpp). It only sees what a player may know: the opponent's hand and
// face-down cards are hidden.
#pragma once
#include <functional>
#include <array>
#include <cmath>
#include "agent.h"

namespace ygosim {

namespace nn {
constexpr int D = 32;      // numbers per card
constexpr int Z = 16;      // zones
constexpr int G = 80;      // numbers about the situation
constexpr int H = 128;     // hidden size, situation
constexpr int X = 80;      // numbers about an option
constexpr int H2 = 64;     // hidden size, option
constexpr int A = 48;      // printed properties of a card
constexpr float ZS[Z] = {1, 1, 1, .5f, .5f, .3f, .2f, 1, 1, .5f, .5f, .2f, 1, 1, 1, 1};  // big piles count less per card
enum Zone { Z_HAND, Z_MON, Z_ST, Z_GRAVE, Z_BANISHED, Z_EXTRA, Z_DECK, Z_OMON, Z_OST, Z_OGRAVE, Z_OBANISHED, Z_ODECK, Z_CHAIN_ME, Z_CHAIN_OPP, Z_ACTING, Z_KNOWN };  // Z_KNOWN: cards known to be in the opponent's hand

struct State {
	std::vector<std::pair<uint8_t, uint16_t>> cards;  // (zone, card index)
	std::array<float, G> g{};
};
struct Option {
	uint16_t card = 0;
	std::array<float, X> x{};
};
struct Decision {
	State s;
	std::vector<Option> opts;
	int chosen = 0;
	float logp = 0, value = 0;
	bool explored = false;    // a random try (training)
	float adv = 0, ret = 0;   // filled when the game is over
};

struct Param { const char* name; size_t n; std::vector<float> w; };

struct Net {
	std::vector<uint32_t> vocab;                      // card index -> code; index 0 = unknown / hidden card
	std::unordered_map<uint32_t, uint16_t> index;
	std::vector<float> attr;                          // [cards][A], read from the card data
	std::vector<Param> p;                             // see layout()
	std::vector<float> emb;                           // [cards][D] = learned card vector + properties, kept ready
	enum { E, T, WZ, WG, B1, W2, B2, WV, BV, WC, WX, WS, B3, WO, WL, K, NP };

	void layout() {
		size_t C = vocab.size();
		p = {{"E", C * D, {}}, {"T", (size_t)A * D, {}}, {"WZ", (size_t)Z * H * D, {}}, {"WG", (size_t)H * G, {}}, {"B1", H, {}}, {"W2", (size_t)H * H, {}},
		     {"B2", H, {}}, {"WV", H, {}}, {"BV", 1, {}}, {"WC", (size_t)H2 * D, {}}, {"WX", (size_t)H2 * X, {}}, {"WS", (size_t)H2 * H, {}}, {"B3", H2, {}},
		     {"WO", H2, {}}, {"WL", X, {}}, {"K", (size_t)D * H, {}}};
		for (auto& q : p) q.w.assign(q.n, 0.0f);
	}
	static uint32_t canon(uint32_t code) {  // alternate artworks share the original's number
		const Card* c = card_info(code);
		if (c && c->data.alias && (c->data.alias > code ? c->data.alias - code : code - c->data.alias) < 20) return c->data.alias;
		return code;
	}
	uint16_t idx(uint32_t code) const {
		if (!code) return 0;
		auto it = index.find(code);
		if (it != index.end()) return it->second;
		it = index.find(canon(code));
		return it == index.end() ? 0 : it->second;
	}
	void fill_attr(size_t i) {
		float* a = &attr[i * A];
		std::fill(a, a + A, 0.0f);
		if (i == 0) { a[0] = 1; return; }
		const Card* c = card_info(vocab[i]);
		if (!c) return;
		uint32_t t = c->data.type;
		int k = 1;
		for (uint32_t bit : {(uint32_t)TYPE_MONSTER, (uint32_t)TYPE_SPELL, (uint32_t)TYPE_TRAP, (uint32_t)TYPE_EFFECT, (uint32_t)TYPE_FUSION, (uint32_t)TYPE_RITUAL, (uint32_t)TYPE_TUNER,
		                     (uint32_t)TYPE_SYNCHRO, (uint32_t)TYPE_XYZ, (uint32_t)TYPE_PENDULUM, (uint32_t)TYPE_QUICKPLAY, (uint32_t)TYPE_CONTINUOUS, (uint32_t)TYPE_EQUIP, (uint32_t)TYPE_FIELD, (uint32_t)TYPE_COUNTER, (uint32_t)TYPE_FLIP})
			a[k++] = (t & bit) ? 1.0f : 0.0f;                                             // 1-16
		if (t & TYPE_MONSTER) {
			a[k] = std::max(0, c->data.attack) / 3000.0f; a[k + 1] = std::max(0, c->data.defense) / 3000.0f;
			int lv = (int)(c->data.level & 0xff);
			a[k + 2] = lv / 8.0f; a[k + 3] = lv == 4; a[k + 4] = lv >= 5; a[k + 5] = lv >= 7; a[k + 6] = lv <= 3;
		}
		k += 7;                                                                          // 17-23
		for (int b = 0; b < 7; b++) a[k++] = (c->data.attribute >> b) & 1 ? 1.0f : 0.0f;    // 24-30
		uint32_t code = vocab[i];
		auto tg = g_targets.find(code);
		if (tg != g_targets.end()) { a[k] = tg->second.aim > 0; a[k + 1] = tg->second.aim < 0; a[k + 2] = tg->second.dual; a[k + 3] = tg->second.zone == 2; a[k + 4] = tg->second.zone == 1; a[k + 5] = tg->second.zone == 4; }
		k += 6;                                                                          // 31-36
		a[k++] = g_searchers.count(code); a[k++] = g_floats.count(code); a[k++] = g_board_wipes.count(code); a[k++] = g_summon_effect.count(code);
		a[k++] = g_locks_special.count(code); a[k++] = g_play_first.count(code); a[k++] = g_trades_own.count(code);
	}
	void add_cards(const std::vector<uint32_t>& codes, uint64_t seed = 1) {  // new cards start from their printed properties
		std::mt19937_64 r(seed);
		std::normal_distribution<float> nd(0, 0.02f);
		if (vocab.empty()) { vocab.push_back(0); }
		for (uint32_t c0 : codes) {
			uint32_t c = canon(c0);
			if (!c || index.count(c)) continue;
			index[c] = (uint16_t)vocab.size();
			vocab.push_back(c);
			if (!p.empty()) { for (int d = 0; d < D; d++) p[E].w.push_back(nd(r)); p[E].n += D; }
		}
		attr.assign(vocab.size() * A, 0.0f);
		for (size_t i = 0; i < vocab.size(); i++) fill_attr(i);
		if (!p.empty()) refresh();
	}
	void init(uint64_t seed) {
		layout();
		std::mt19937_64 r(seed);
		auto fill = [&](int k, float s) { std::normal_distribution<float> nd(0, s); for (float& x : p[k].w) x = nd(r); };
		fill(E, 0.15f); fill(T, 0.1f); fill(WZ, 0.05f); fill(WG, 0.12f); fill(W2, 0.09f);
		fill(WC, 0.12f); fill(WX, 0.12f); fill(WS, 0.09f);
		p[WL].w[0] = 3.5f;  // head start for the option the rules would take
		refresh();
	}
	void refresh() {  // card vectors = learned part + properties x T
		size_t C = vocab.size();
		emb.assign(C * D, 0.0f);
		for (size_t i = 0; i < C; i++) {
			float* e = &emb[i * D];
			for (int d = 0; d < D; d++) e[d] = p[E].w[i * D + d];
			for (int a = 0; a < A; a++) if (float v = attr[i * A + a]) for (int d = 0; d < D; d++) e[d] += v * p[T].w[a * D + d];
		}
	}

	struct Cache {  // everything the backward pass needs
		float u[Z][D]; bool used[Z];
		float h1[H], h2[H], ks[D], ws[H2], v;
		std::vector<std::array<float, H2>> h3;
		std::vector<float> logit;
	};
	void forward(const State& s, const std::vector<Option>& o, Cache& c) const {
		std::memset(c.u, 0, sizeof c.u);
		std::memset(c.used, 0, sizeof c.used);
		for (auto& [z, i] : s.cards) { const float* e = &emb[(size_t)i * D]; c.used[z] = true; for (int d = 0; d < D; d++) c.u[z][d] += ZS[z] * e[d]; }
		float a[H];
		std::memcpy(a, p[B1].w.data(), sizeof a);
		for (int z = 0; z < Z; z++) if (c.used[z]) {
			const float* w = &p[WZ].w[(size_t)z * H * D];
			for (int d = 0; d < D; d++) { float x = c.u[z][d]; const float* wd = w + (size_t)d * H; for (int h = 0; h < H; h++) a[h] += x * wd[h]; }
		}
		for (int g = 0; g < G; g++) if (float x = s.g[g]) { const float* w = &p[WG].w[(size_t)g * H]; for (int h = 0; h < H; h++) a[h] += x * w[h]; }
		for (int h = 0; h < H; h++) c.h1[h] = a[h] > 0 ? a[h] : 0;
		std::memcpy(a, p[B2].w.data(), sizeof a);
		for (int k = 0; k < H; k++) if (float x = c.h1[k]) { const float* w = &p[W2].w[(size_t)k * H]; for (int h = 0; h < H; h++) a[h] += x * w[h]; }
		for (int h = 0; h < H; h++) c.h2[h] = a[h] > 0 ? a[h] : 0;
		float v = p[BV].w[0];
		for (int h = 0; h < H; h++) v += p[WV].w[h] * c.h2[h];
		c.v = std::tanh(v);
		if (o.empty()) return;
		std::memcpy(c.ws, p[B3].w.data(), sizeof c.ws);
		std::memset(c.ks, 0, sizeof c.ks);
		for (int k = 0; k < H; k++) if (float x = c.h2[k]) {
			const float* w = &p[WS].w[(size_t)k * H2]; for (int h = 0; h < H2; h++) c.ws[h] += x * w[h];
			const float* q = &p[K].w[(size_t)k * D]; for (int d = 0; d < D; d++) c.ks[d] += x * q[d];
		}
		c.h3.resize(o.size()); c.logit.resize(o.size());
		for (size_t i = 0; i < o.size(); i++) {
			float b[H2];
			std::memcpy(b, c.ws, sizeof b);
			const float* e = &emb[(size_t)o[i].card * D];
			for (int d = 0; d < D; d++) { const float* w = &p[WC].w[(size_t)d * H2]; for (int h = 0; h < H2; h++) b[h] += e[d] * w[h]; }
			float l = 0;
			for (int x = 0; x < X; x++) if (float y = o[i].x[x]) { const float* w = &p[WX].w[(size_t)x * H2]; for (int h = 0; h < H2; h++) b[h] += y * w[h]; l += y * p[WL].w[x]; }
			for (int h = 0; h < H2; h++) { float y = b[h] > 0 ? b[h] : 0; c.h3[i][h] = y; l += y * p[WO].w[h]; }
			for (int d = 0; d < D; d++) l += c.ks[d] * e[d];
			c.logit[i] = l;
		}
	}
	// Gradient of (dv * v + sum dl[i] * logit[i]) into g (same layout as p); ge = gradient of the ready card vectors.
	void backward(const State& s, const std::vector<Option>& o, const Cache& c, float dv, const std::vector<float>& dl, std::vector<std::vector<float>>& g, std::vector<float>& ge) const {
		float d2[H] = {0};
		float raw = dv * (1 - c.v * c.v);
		g[BV][0] += raw;
		for (int h = 0; h < H; h++) { g[WV][h] += raw * c.h2[h]; d2[h] += raw * p[WV].w[h]; }
		if (!o.empty()) {
			float dws[H2] = {0}, dks[D] = {0};
			for (size_t i = 0; i < o.size(); i++) {
				float q = dl[i];
				if (q == 0) continue;
				const float* e = &emb[(size_t)o[i].card * D];
				float* eg = &ge[(size_t)o[i].card * D];
				float db[H2];
				for (int h = 0; h < H2; h++) { g[WO][h] += q * c.h3[i][h]; db[h] = c.h3[i][h] > 0 ? q * p[WO].w[h] : 0; dws[h] += db[h]; }
				for (int x = 0; x < X; x++) if (float y = o[i].x[x]) { float* w = &g[WX][(size_t)x * H2]; for (int h = 0; h < H2; h++) w[h] += y * db[h]; g[WL][x] += q * y; }
				for (int d = 0; d < D; d++) {
					float* w = &g[WC][(size_t)d * H2]; const float* pw = &p[WC].w[(size_t)d * H2]; float t = 0;
					for (int h = 0; h < H2; h++) { w[h] += e[d] * db[h]; t += pw[h] * db[h]; }
					eg[d] += t + q * c.ks[d]; dks[d] += q * e[d];
				}
			}
			for (int h = 0; h < H2; h++) g[B3][h] += dws[h];
			for (int k = 0; k < H; k++) if (float x = c.h2[k]) {
				float t = 0;
				float* w = &g[WS][(size_t)k * H2]; const float* pw = &p[WS].w[(size_t)k * H2];
				for (int h = 0; h < H2; h++) { w[h] += x * dws[h]; t += pw[h] * dws[h]; }
				float* q = &g[K][(size_t)k * D]; const float* pq = &p[K].w[(size_t)k * D];
				for (int d = 0; d < D; d++) { q[d] += x * dks[d]; t += pq[d] * dks[d]; }
				d2[k] += t;
			}
		}
		for (int h = 0; h < H; h++) { if (c.h2[h] <= 0) d2[h] = 0; g[B2][h] += d2[h]; }
		float d1[H] = {0};
		for (int k = 0; k < H; k++) if (float x = c.h1[k]) {
			float t = 0;
			float* w = &g[W2][(size_t)k * H]; const float* pw = &p[W2].w[(size_t)k * H];
			for (int h = 0; h < H; h++) { w[h] += x * d2[h]; t += pw[h] * d2[h]; }
			d1[k] = t;
		}
		for (int h = 0; h < H; h++) g[B1][h] += d1[h];
		for (int k = 0; k < G; k++) if (float x = s.g[k]) { float* w = &g[WG][(size_t)k * H]; for (int h = 0; h < H; h++) w[h] += x * d1[h]; }
		float du[Z][D];
		for (int z = 0; z < Z; z++) if (c.used[z]) for (int d = 0; d < D; d++) {
			float* w = &g[WZ][((size_t)z * D + (size_t)d) * H]; const float* pw = &p[WZ].w[((size_t)z * D + (size_t)d) * H]; float t = 0, x = c.u[z][d];
			for (int h = 0; h < H; h++) { w[h] += x * d1[h]; t += pw[h] * d1[h]; }
			du[z][d] = t;
		}
		for (auto& [z, i] : s.cards) { float* eg = &ge[(size_t)i * D]; for (int d = 0; d < D; d++) eg[d] += ZS[z] * du[z][d]; }
	}

	// File: "YGN3" (1 and 2: older, some inputs weren't used yet), number of cards, codes, number of parameters, then the parameters in half precision (fp16) or full.
	static uint16_t to16(float f) {
		uint32_t x; std::memcpy(&x, &f, 4);
		uint32_t s = (x >> 16) & 0x8000, m = x & 0x7fffff; int e = (int)((x >> 23) & 0xff) - 112;
		if (e <= 0) { if (e < -10) return (uint16_t)s; m |= 0x800000; return (uint16_t)(s | (m >> (14 - e))); }
		if (e >= 31) return (uint16_t)(s | 0x7bff);
		uint32_t r = s | ((uint32_t)e << 10) | (m >> 13);
		return (uint16_t)(r + ((m >> 12) & 1));
	}
	static float from16(uint16_t h) {
		uint32_t s = (uint32_t)(h & 0x8000) << 16, e = (h >> 10) & 31, m = h & 0x3ff;
		if (e == 0) { float f = (float)m / 16777216.0f; return s ? -f : f; }
		uint32_t x = s | ((e + 112) << 23) | (m << 13);
		float f; std::memcpy(&f, &x, 4); return f;
	}
	std::string save(bool half) const {
		std::string o("YGN3");
		auto u32 = [&](uint32_t v) { o.append((const char*)&v, 4); };
		u32(half ? 1 : 0); u32((uint32_t)vocab.size());
		for (uint32_t c : vocab) u32(c);
		uint32_t n = 0; for (auto& q : p) n += (uint32_t)q.n;
		u32(n);
		for (auto& q : p) for (float f : q.w) { if (half) { uint16_t h = to16(f); o.append((const char*)&h, 2); } else o.append((const char*)&f, 4); }
		return o;
	}
	bool load(const char* b, size_t len) {
		if (len < 16 || (std::memcmp(b, "YGN1", 4) && std::memcmp(b, "YGN2", 4) && std::memcmp(b, "YGN3", 4))) return false;
		size_t i = 4;
		auto u32 = [&]() { uint32_t v = 0; if (i + 4 <= len) std::memcpy(&v, b + i, 4); i += 4; return v; };
		bool half = u32() == 1;
		uint32_t C = u32();
		if (C == 0 || C > 60000 || i + 4ull * C > len) return false;
		vocab.clear(); index.clear();
		for (uint32_t k = 0; k < C; k++) { vocab.push_back(u32()); if (vocab.back()) index[vocab.back()] = (uint16_t)k; }
		uint32_t n = u32();
		layout();
		size_t want = 0; for (auto& q : p) want += q.n;
		if (want != n || i + (size_t)n * (half ? 2 : 4) != len) return false;
		for (auto& q : p) for (float& f : q.w) { if (half) { uint16_t h; std::memcpy(&h, b + i, 2); i += 2; f = from16(h); } else { std::memcpy(&f, b + i, 4); i += 4; } }
		// inputs that are new since the file was written start without any effect
		auto fresh = [&](int from, int to) { for (int x = from; x < to; x++) { p[WL].w[x] = 0; for (int h = 0; h < H2; h++) p[WX].w[(size_t)x * H2 + h] = 0; } };
		if (b[3] < '2') fresh(78, 80);
		if (b[3] < '3') {
			fresh(25, 28);
			std::fill(p[WG].w.begin() + 76 * H, p[WG].w.begin() + 80 * H, 0.0f);
			std::fill(p[WZ].w.begin() + (size_t)Z_KNOWN * H * D, p[WZ].w.begin() + (size_t)(Z_KNOWN + 1) * H * D, 0.0f);
		}
		attr.assign(vocab.size() * A, 0.0f);
		for (size_t k = 0; k < vocab.size(); k++) fill_attr(k);
		refresh();
		return true;
	}
#ifndef YGOSIM_WEB
	bool load_file(const std::string& path) {
		std::ifstream f(path, std::ios::binary);
		if (!f) return false;
		std::string s((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
		return load(s.data(), s.size());
	}
	void save_file(const std::string& path, bool half) const { std::ofstream f(path, std::ios::binary); std::string s = save(half); f.write(s.data(), (std::streamsize)s.size()); }
#endif
};
} // namespace nn

// ---------------------------------------------------------------- what the network sees
// One question, split into options. `resp` is the ready answer of each option (for multi-card choices: the card's position).
struct NetQuestion {
	nn::State s;
	std::vector<nn::Option> opts;
	std::vector<std::vector<uint8_t>> resp;
	std::vector<uint32_t> atk;       // current ATK of the option's card (attacks)
	bool multi = false;              // several cards are chosen from the list
};

inline nn::State net_state(const nn::Net& net, const GameView& v, uint8_t me, uint8_t type) {
	using namespace nn;
	State s;
	auto& g = s.g;
	uint8_t op = (uint8_t)(1 - me);
	auto add = [&](int z, uint32_t code) { s.cards.push_back({(uint8_t)z, net.idx(code)}); };
	auto zone = [&](int z, uint8_t pl, uint32_t loc) { int n = 0; for (uint32_t c : query_codes(v.duel, pl, loc)) if (c) { add(z, c); n++; } return n; };
	int hand = zone(Z_HAND, me, LOCATION_HAND), grave = zone(Z_GRAVE, me, LOCATION_GRAVE), deck = zone(Z_DECK, me, LOCATION_DECK);
	zone(Z_EXTRA, me, LOCATION_EXTRA); zone(Z_BANISHED, me, LOCATION_REMOVED);
	int ograve = zone(Z_OGRAVE, op, LOCATION_GRAVE); zone(Z_OBANISHED, op, LOCATION_REMOVED);
	int st = zone(Z_ST, me, LOCATION_SZONE);
	int ohand = count_cards(v.duel, op, LOCATION_HAND), odeck = count_cards(v.duel, op, LOCATION_DECK);
	if (v.deck_cards[op]) for (uint32_t c : *v.deck_cards[op]) add(Z_ODECK, c);
	// opponent's Spells/Traps: face-up ones by name, the others only counted
	int ost = 0, ost_down = 0;
	{
		OCG_QueryInfo q = {}; q.flags = QUERY_CODE | QUERY_POSITION; q.con = op; q.loc = LOCATION_SZONE;
		uint32_t len = 0; const uint8_t* b = (const uint8_t*)OCG_DuelQueryLocation(v.duel, &len, &q);
		if (b && len >= 4) {
			Rd r(b, len); r.get<uint32_t>();
			while (r.ok && r.i < r.n) {
				uint16_t sz = r.get<uint16_t>(); if (sz == 0) continue;
				uint32_t code = 0, pos = 0;
				for (;;) { if (!r.ok) break; uint32_t f = r.get<uint32_t>(); if (f == QUERY_END) break; size_t body = sz >= 4 ? sz - 4 : 0; if (body == 4) { uint32_t x = r.get<uint32_t>(); if (f == QUERY_CODE) code = x; else if (f == QUERY_POSITION) pos = x; } else r.skip(body); sz = r.get<uint16_t>(); }
				ost++;
				if (pos & POS_FACEUP) add(Z_OST, code); else { ost_down++; add(Z_OST, 0); }
			}
		}
	}
	int mats = 0, omats = 0;
	int mon = 0, omon = 0, omon_down = 0, atk_sum = 0, atk_max = 0, oatk_sum = 0, oatk_max = 0, owall_min = 9999, owall_max = 0, wall_max = 0, attackers = 0;
	for (auto& m : query_monsters(v.duel, me)) if (m.present) {
		mon++; mats += m.mats; add(Z_MON, m.code);
		if (m.pos & POS_ATTACK) { attackers++; atk_sum += std::max(0, m.atk); atk_max = std::max(atk_max, m.atk); wall_max = std::max(wall_max, m.atk); } else wall_max = std::max(wall_max, m.def);
	}
	for (auto& m : query_monsters(v.duel, op)) if (m.present) {
		omon++; omats += m.mats;
		if (m.pos & POS_FACEUP) add(Z_OMON, m.code); else { omon_down++; add(Z_OMON, 0); }
		int w = !(m.pos & POS_FACEUP) ? 1500 : (m.pos & POS_ATTACK) ? m.atk : m.def;
		owall_min = std::min(owall_min, w); owall_max = std::max(owall_max, w);
		if ((m.pos & POS_ATTACK) && (m.pos & POS_FACEUP)) { oatk_sum += std::max(0, m.atk); oatk_max = std::max(oatk_max, m.atk); }
	}
	for (size_t i = 0; i < v.chain_codes.size() && i < v.chain.size(); i++) add(v.chain[i] == me ? Z_CHAIN_ME : Z_CHAIN_OPP, v.chain_codes[i]);
	if (v.acting_code) add(Z_ACTING, v.acting_code);
	for (uint32_t c : v.known_hand[op]) add(Z_KNOWN, c);
	int k = 0;
	auto put = [&](double x) { g[k++] = (float)x; };
	put(v.lp[me] / 8000.0); put(v.lp[op] / 8000.0); put((v.lp[me] - v.lp[op]) / 8000.0); put(v.lp[me] <= 2000); put(v.lp[op] <= 2000);
	put(hand / 6.0); put(ohand / 6.0); put(hand == 0); put(ohand == 0); put((hand + mon + st - ohand - omon - ost) / 6.0);
	put(deck / 40.0); put(odeck / 40.0); put(deck <= 3); put(grave / 15.0); put(ograve / 15.0);
	put(mon / 5.0); put(omon / 5.0); put(omon == 0); put(omon_down / 3.0); put(st / 5.0); put(ost / 5.0); put(ost_down / 5.0); put(ost_down == 0);
	put(atk_sum / 6000.0); put(atk_max / 3000.0); put(oatk_sum / 6000.0); put(oatk_max / 3000.0); put(owall_min == 9999 ? 0 : owall_min / 3000.0); put(owall_max / 3000.0);
	put(atk_max > oatk_max); put(oatk_sum >= v.lp[me]); put(omon == 0 && atk_sum >= v.lp[op]); put(atk_sum >= v.lp[op]); put(wall_max >= oatk_max); put(attackers / 5.0);
	put(v.turn == 1); put(v.turn == 2); put(std::min(v.turn, 20) / 20.0); put(v.turn_player == me);
	put(v.phase == PHASE_DRAW || v.phase == PHASE_STANDBY); put(v.phase == PHASE_MAIN1); put(v.phase >= PHASE_BATTLE_START && v.phase <= PHASE_BATTLE); put(v.phase == PHASE_MAIN2); put(v.phase == PHASE_END);
	put(v.chain.size() / 3.0); put(!v.chain.empty() && v.chain.back() != me); put(!v.chain.empty() && v.chain.back() == me); put(v.attack_declared); put(v.summoned_by == op); put(v.summoned_by == me);
	put(v.acting_player == me); put(v.acting_player == op);
	int t = type == MSG_SELECT_IDLECMD ? 0 : type == MSG_SELECT_BATTLECMD ? 1 : type == MSG_SELECT_CHAIN ? 2 : (type == MSG_SELECT_EFFECTYN || type == MSG_SELECT_YESNO) ? 3 : type == MSG_SELECT_CARD ? 4 : type == MSG_SELECT_UNSELECT_CARD ? 5 : type == MSG_SELECT_OPTION ? 6 : 7;
	g[k + t] = 1; k += 8;
	if (type == MSG_SELECT_CARD || type == MSG_SELECT_UNSELECT_CARD) {  // what the cards are chosen for
		uint64_t h = v.hint[me];
		int b = h == H_DESTROY ? 0 : h == H_REMOVE ? 1 : h == H_TOGRAVE ? 2 : h == H_RTOHAND ? 3 : h == H_ATOHAND ? 4 : h == H_TODECK ? 5 : h == H_SPSUMMON || h == H_SUMMON ? 6 : h == H_DISCARD ? 7 : h == H_RELEASE || h == H_TRIBUTE ? 8
			: h == H_XMATERIAL ? 9 : h == H_SMATERIAL || h == H_FMATERIAL || h == H_LMATERIAL ? 10 : h == H_REMOVEXYZ || h == H_DEATTACHFROM ? 11 : h == H_ATTACKTARGET ? 12 : h == H_SET || h == H_TOFIELD ? 13 : h == H_FACEUP || h == H_FACEDOWN || h == H_POSCHANGE ? 14 : 15;
		g[k + b] = 1;
	}
	g[76] = (float)(mats / 4.0); g[77] = (float)(omats / 4.0); g[78] = (float)(v.known_hand[op].size() / 3.0);
	return s;
}

// The options of a question. `rule` = the rule-based player's answer (its option is marked). Empty: leave it to the rules.
inline bool net_question(const nn::Net& net, uint8_t type, const uint8_t* p, size_t n, const GameView& v, const std::vector<uint8_t>& rule, int attacker_atk, NetQuestion& q) {
	using namespace nn;
	Rd r(p, n);
	uint8_t me = r.get<uint8_t>() & 1;
	struct Info { uint32_t code; uint8_t con, loc; uint32_t seq, pos; };
	std::vector<FieldCard> mine, theirs;
	auto field = [&](uint8_t con, uint32_t seq) -> const FieldCard* {
		auto& f = con == me ? mine : theirs;
		if (f.empty()) f = query_monsters(v.duel, con);
		return seq < f.size() && f[seq].present ? &f[seq] : nullptr;
	};
	std::set<uint32_t> rule_cards;
	if ((type == MSG_SELECT_CARD || type == MSG_SELECT_TRIBUTE) && rule.size() >= 8) { uint32_t k; std::memcpy(&k, &rule[4], 4); for (uint32_t j = 0; j < k && 10 + 2 * j <= rule.size(); j++) { uint16_t x; std::memcpy(&x, &rule[8 + 2 * j], 2); rule_cards.insert(x); } }
	int32_t rule_v = 0;
	if (rule.size() >= 4) std::memcpy(&rule_v, rule.data(), 4);
	// kind: 0-31, see below
	auto add = [&](int kind, uint32_t code, int con, uint8_t loc, uint32_t seq, uint64_t desc, bool is_rule, std::vector<uint8_t> resp) -> Option& {
		Option o;
		auto& x = o.x;
		x[0] = is_rule; x[1 + kind] = 1;                                       // 1-32
		if (loc) {
			int l = loc & LOCATION_HAND ? 0 : loc & LOCATION_MZONE ? 1 : loc & LOCATION_SZONE ? 2 : loc & LOCATION_GRAVE ? 3 : loc & LOCATION_REMOVED ? 4 : loc & LOCATION_DECK ? 5 : 6;
			x[33 + l] = 1;                                                      // 33-39
			if (con != me) x[40 + l] = 1;                                       // 40-46: the opponent's
			x[47] = con == me; x[48] = con != me;
		}
		if (desc) x[49 + std::min<uint64_t>(desc & 0xfffff, 5)] = 1;               // 49-54: which effect of the card
		uint32_t a = 0;
		if (loc == LOCATION_MZONE) if (const FieldCard* f = field((uint8_t)con, seq)) {
			bool up = f->pos & POS_FACEUP;
			a = (uint32_t)std::max(0, f->atk);
			if (up || con == me) { x[55] = f->atk / 3000.0f; x[56] = f->def / 3000.0f; }
			const Card* ci = card_info(f->code);
			if (ci && (ci->data.type & TYPE_XYZ) && (up || con == me)) { x[26] = f->mats / 3.0f; x[27] = f->mats == 0; }
			x[57] = !up; x[58] = (f->pos & POS_ATTACK) ? 1 : 0;
			if (kind == 20 && con != me) {                                       // whom to attack
				int w = !up ? 1500 : (f->pos & POS_ATTACK) ? f->atk : f->def;
				x[59] = (attacker_atk - w) / 3000.0f; x[60] = attacker_atk > w; x[61] = attacker_atk < w;
			}
		}
		o.card = net.idx(code);
		q.opts.push_back(o); q.resp.push_back(std::move(resp)); q.atk.push_back(a);
		return q.opts.back();
	};
	switch (type) {
	case MSG_SELECT_IDLECMD: {
		static const size_t extra[6] = {6, 6, 3, 6, 6, 15};
		for (int t = 0; t < 6; t++) {
			uint32_t c = r.get<uint32_t>();
			for (uint32_t i = 0; i < c && r.ok; i++) {
				uint32_t code = r.get<uint32_t>(); size_t at = r.i;
				uint8_t con = r.get<uint8_t>(), loc = r.get<uint8_t>(); uint32_t seq = t == 2 ? r.get<uint8_t>() : r.get<uint32_t>(); uint64_t desc = t == 5 ? r.get<uint64_t>() : 0;
				r.i = at; r.skip(extra[t]);
				int32_t val = (int32_t)((i << 16) | (uint32_t)t);
				add(t, code, con, loc, seq, desc, val == rule_v, i32(val));
			}
		}
		uint8_t bp = r.get<uint8_t>(), ep = r.get<uint8_t>();
		if (bp) add(6, 0, me, 0, 0, 0, rule_v == 6, i32(6));
		if (ep) add(7, 0, me, 0, 0, 0, rule_v == 7, i32(7));
		break;
	}
	case MSG_SELECT_BATTLECMD: {
		uint32_t c = r.get<uint32_t>();
		for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t code = r.get<uint32_t>(); uint8_t con = r.get<uint8_t>(), loc = r.get<uint8_t>(); uint32_t seq = r.get<uint32_t>(); uint64_t d = r.get<uint64_t>(); r.skip(1); int32_t val = (int32_t)(i << 16); add(8, code, con, loc, seq, d, val == rule_v, i32(val)); }
		uint32_t a = r.get<uint32_t>();
		int wmin = 99999, wmax = 0;
		for (auto& m : query_monsters(v.duel, (uint8_t)(1 - me))) if (m.present) { int w = !(m.pos & POS_FACEUP) ? 1500 : (m.pos & POS_ATTACK) ? m.atk : m.def; wmin = std::min(wmin, w); wmax = std::max(wmax, w); }
		for (uint32_t i = 0; i < a && r.ok; i++) {
			uint32_t code = r.get<uint32_t>(); uint8_t con = r.get<uint8_t>(), loc = r.get<uint8_t>(), seq = r.get<uint8_t>(), direct = r.get<uint8_t>();
			int32_t val = (int32_t)((i << 16) | 1u);
			Option& o = add(9, code, con, loc, seq, 0, val == rule_v, i32(val));
			int at = (int)q.atk.back();
			o.x[62] = direct; o.x[63] = wmin == 99999; o.x[64] = wmin != 99999 ? (at - wmin) / 3000.0f : 0; o.x[65] = at > wmin; o.x[66] = at > wmax; o.x[67] = (direct || wmin == 99999) && at >= v.lp[1 - me];
		}
		uint8_t m2 = r.get<uint8_t>(), ep = r.get<uint8_t>();
		if (m2) add(10, 0, me, 0, 0, 0, rule_v == 2, i32(2));
		if (ep) add(11, 0, me, 0, 0, 0, rule_v == 3, i32(3));
		break;
	}
	case MSG_SELECT_CHAIN: {
		r.skip(1);
		uint8_t forced = r.get<uint8_t>();
		r.skip(8);
		uint32_t c = r.get<uint32_t>();
		if (!r.ok || c == 0) return false;
		if (!forced) add(12, 0, me, 0, 0, 0, rule_v < 0, i32(-1));
		for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r); uint64_t d = r.get<uint64_t>(); r.skip(1); add(13, code, l.con, l.loc, l.seq, d, rule_v == (int32_t)i, i32((int32_t)i)); }
		break;
	}
	case MSG_SELECT_EFFECTYN: {
		uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r); uint64_t d = r.get<uint64_t>();
		add(14, code, l.con, l.loc, l.seq, d, rule_v == 1, i32(1)); add(15, code, l.con, l.loc, l.seq, d, rule_v == 0, i32(0));
		break;
	}
	case MSG_SELECT_YESNO: {
		uint64_t d = r.get<uint64_t>(); uint32_t code = (uint32_t)(d >> 20); if (!code) code = v.acting_code;
		add(16, code, me, 0, 0, d, rule_v == 1, i32(1)); add(17, code, me, 0, 0, d, rule_v == 0, i32(0));
		break;
	}
	case MSG_SELECT_OPTION: {
		uint8_t c = r.get<uint8_t>();
		for (uint8_t i = 0; i < c && r.ok; i++) { uint64_t d = r.get<uint64_t>(); uint32_t code = (uint32_t)(d >> 20); if (!code) code = v.acting_code; Option& o = add(18, code, me, 0, 0, d, rule_v == i, i32(i)); o.x[68 + std::min<int>(i, 3)] = 1; }
		break;
	}
	case MSG_SELECT_POSITION: {
		uint32_t code = r.get<uint32_t>(); uint8_t pos = r.get<uint8_t>();
		int k = 0;
		for (uint8_t f : {POS_FACEUP_ATTACK, POS_FACEDOWN_ATTACK, POS_FACEUP_DEFENSE, POS_FACEDOWN_DEFENSE}) { if (pos & f) { Option& o = add(19, code, me, 0, 0, 0, rule_v == f, i32(f)); o.x[72 + k] = 1; } k++; }
		break;
	}
	case MSG_SELECT_CARD: {
		r.skip(1);
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), c = r.get<uint32_t>();
		if (!r.ok || c > 80 || rule_cards.empty() || rule_cards.size() > 5) return false;
		(void)mn; (void)mx;
		bool attack = v.hint[me] == H_ATTACKTARGET;
		for (uint32_t i = 0; i < c && r.ok; i++) {
			uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r);
			bool hidden = l.con != me && ((l.loc & LOCATION_HAND) || ((l.loc & LOCATION_ONFIELD) && !(l.pos & POS_FACEUP)));
			Option& o = add(attack ? 20 : 21, hidden ? 0 : code, l.con, l.loc, l.seq, 0, rule_cards.count(i) > 0, cards_resp({i}));
			if (hidden) o.x[76] = 1;
			o.x[77] = v.acting_code && code == v.acting_code && l.con == me;       // the acting card itself
		}
		q.multi = rule_cards.size() > 1;
		break;
	}
	case MSG_SELECT_TRIBUTE: {   // which monsters to tribute
		r.skip(1);
		uint32_t mn = r.get<uint32_t>(), mx = r.get<uint32_t>(), c = r.get<uint32_t>();
		if (!r.ok || c > 20 || rule_cards.empty() || rule_cards.size() != mn || mx < mn) return false;
		for (uint32_t i = 0; i < c && r.ok; i++) {
			uint32_t code = r.get<uint32_t>(); uint8_t con = r.get<uint8_t>(), loc = r.get<uint8_t>(); uint32_t seq = r.get<uint32_t>();
			if (r.get<uint8_t>() != 1) return false;                              // monsters that count as two tributes: leave it to the rules
			add(24, code, con, loc, seq, 0, rule_cards.count(i) > 0, cards_resp({i}));
		}
		q.multi = rule_cards.size() > 1;
		break;
	}
	case MSG_SELECT_UNSELECT_CARD: {
		uint8_t fin = r.get<uint8_t>(), canc = r.get<uint8_t>(); r.skip(8);
		uint32_t c = r.get<uint32_t>();
		if (!r.ok || c > 80) return false;
		for (uint32_t i = 0; i < c && r.ok; i++) {
			uint32_t code = r.get<uint32_t>(); Loc l = read_loc(r);
			std::vector<uint8_t> b(8); int32_t one = 1, idx = (int32_t)i; std::memcpy(&b[0], &one, 4); std::memcpy(&b[4], &idx, 4);
			bool same = b == rule;
			add(22, code, l.con, l.loc, l.seq, 0, same, b);
		}
		if (fin) add(23, 0, me, 0, 0, 0, rule_v == -1, i32(-1));
		(void)canc;
		break;
	}
	default: return false;
	}
	if (!r.ok || q.opts.size() < 2) return false;
	// two copies of the same card in the same place are the same option for us: harmless, they share the score
	q.s = net_state(net, v, me, type);
	return true;
}

// ---------------------------------------------------------------- the player
struct NetAgent : HeuristicAgent {
	const nn::Net* net;
	double explore_any = 0, explore_extra = 0; // training: chance to try any option / one of the Extra Deck monsters, however unlikely it seems
	static constexpr int MAX_REPEAT = 8;       // uses of one card's effects in one turn; more is an endless loop
	double temperature = 0;                    // 0 = always the best option; > 0 = try others (training)
	std::vector<nn::Decision>* record = nullptr;
	long decided = 0, differs = 0;             // decisions, and how many went against the rules
	nn::Net::Cache cache;
	explicit NetAgent(uint64_t s, const nn::Net* n, Brain b = Brain()) : HeuristicAgent(s, std::move(b)), net(n) {}
	const char* name() const override { return "net"; }

	size_t choose_option(const std::vector<float>& logit, const std::vector<char>& out, float& logp) {
		double best = -1e30;
		for (size_t i = 0; i < logit.size(); i++) if (!out[i]) best = std::max(best, (double)logit[i]);
		double sum = 0;
		for (size_t i = 0; i < logit.size(); i++) if (!out[i]) sum += std::exp(logit[i] - best);
		size_t pick = 0;
		if (temperature <= 0) { for (size_t i = 0; i < logit.size(); i++) if (!out[i] && logit[i] >= best) { pick = i; break; } }
		else {
			double x = std::uniform_real_distribution<double>(0, sum)(rng);
			for (size_t i = 0; i < logit.size(); i++) if (!out[i]) { pick = i; x -= std::exp(logit[i] - best); if (x <= 0) break; }
		}
		logp = (float)(logit[pick] - best - std::log(sum));
		return pick;
	}

	// Ending the turn with a Trap in hand and nothing set: a person sees an open field and attacks with everything
	// (Geargia against Naturia, 24 Dec 2026: Mirror Force stayed in hand). Returns the action that sets the Trap, or -1.
	static int32_t trap_to_set(const uint8_t* p, size_t n, const GameView& v) {
		uint8_t me = p[0] & 1;
		for (uint32_t i = 0; i < 5; i++) {
			OCG_QueryInfo q = {};
			q.flags = QUERY_POSITION; q.con = me; q.loc = LOCATION_SZONE; q.seq = i;
			uint32_t len = 0, pos = 0;
			const uint8_t* b = (const uint8_t*)OCG_DuelQuery(v.duel, &len, &q);
			if (b && len >= 10) { std::memcpy(&pos, b + 6, 4); if (pos & POS_FACEDOWN) return -1; }
		}
		static const size_t extra[5] = {6, 6, 3, 6, 6};
		Rd r(p, n);
		r.get<uint8_t>();
		for (int t = 0; t < 5; t++) {
			uint32_t c = r.get<uint32_t>();
			for (uint32_t i = 0; i < c && r.ok; i++) {
				const Card* k = card_info(r.get<uint32_t>());
				r.skip(extra[t]);
				if (t == 4 && k && (k->data.type & TYPE_TRAP)) return (int32_t)((i << 16) | 4);
			}
		}
		return -1;
	}

	// Hooks for learning from the thinking player (runner/expert.h): keep the last question as the network saw it, and let a
	// watcher look at every question (to learn to guess hidden cards). Off by default: they cost time.
	bool keep_last = false, last_ok = false;
	NetQuestion last_q; std::vector<float> last_logit; std::vector<char> last_out; float last_value = 0;
	std::function<void(const GameView&, uint8_t)>* observe = nullptr;
	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		std::vector<uint8_t> a = decide(type, p, n, attempt, v);
		if (type == MSG_SELECT_IDLECMD && attempt == 0 && !record && a.size() == 4 && (a[0] | a[1] << 8) == 7) {
			int32_t set = trap_to_set(p, n, v);
			if (set >= 0) return i32(set);
		}
		return a;
	}

	std::vector<uint8_t> decide(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) {
		plausible.clear();
		last_ok = false;
		if (observe && attempt == 0 && n) (*observe)(v, (uint8_t)(p[0] & 1));
		std::map<uint32_t, int> before = activations;
		sure = false;
		std::vector<uint8_t> rule = HeuristicAgent::respond(type, p, n, attempt, v);
		if (attempt > 0 || !net || sure) return rule;
		NetQuestion q;
		if (!net_question(*net, type, p, n, v, rule, attacker_now, q)) return rule;
		if (type == MSG_SELECT_BATTLECMD) { attacker_of.clear(); for (size_t i = 0; i < q.resp.size(); i++) { int32_t val; std::memcpy(&val, q.resp[i].data(), 4); attacker_of[val] = (int)q.atk[i]; } }
		std::vector<char> out(q.opts.size(), 0);
		if (type == MSG_SELECT_IDLECMD || type == MSG_SELECT_BATTLECMD) {  // how often was this card's effect used this turn?
			size_t left = q.opts.size();
			for (size_t i = 0; i < q.opts.size(); i++) {
				int32_t val; std::memcpy(&val, q.resp[i].data(), 4);
				if ((val & 0xffff) != (type == MSG_SELECT_IDLECMD ? 5 : 0)) continue;
				int used = before[option_code(type, p, n, val)];
				q.opts[i].x[78] = std::min(used, 5) / 5.0f; q.opts[i].x[79] = used > 0;
				if (used >= MAX_REPEAT && left > 1) { out[i] = 1; left--; }
			}
		}
		if (type == MSG_SELECT_CHAIN && v.uses_turn == (int)v.turn) {      // same limit for answers in a chain
			Rd r(p, n); uint8_t me = r.get<uint8_t>() & 1; r.skip(1); bool forced = r.get<uint8_t>(); r.skip(8); uint32_t c = r.get<uint32_t>();
			if (!forced) for (uint32_t i = 0; i < c && r.ok && i + 1 < q.opts.size(); i++) {
				uint32_t code = r.get<uint32_t>(); read_loc(r); r.skip(9);
				auto it = v.uses_this_turn[me].find(code);
				if (it != v.uses_this_turn[me].end() && it->second >= MAX_REPEAT) out[i + 1] = 1;
			}
		}
		net->forward(q.s, q.opts, cache);
		if (keep_last) { last_q = q; last_logit = cache.logit; last_out = out; last_value = cache.v; last_ok = true; }
		size_t k = 1;
		if (q.multi) { uint32_t c; std::memcpy(&c, &rule[4], 4); k = c; }
		std::vector<uint32_t> picked;
		float value = cache.v;
		std::vector<float> logit = cache.logit;
		if (!q.multi) {
			double best = -1e30, sum = 0;
			for (float l : logit) best = std::max(best, (double)l);
			for (float l : logit) sum += std::exp(l - best);
			for (size_t i = 0; i < logit.size(); i++) plausible[q.resp[i]] += out[i] ? 0 : std::exp(logit[i] - best) / sum;
		}
		for (size_t j = 0; j < k; j++) {
			float lp = 0;
			bool explored = false;
			size_t o = choose_option(logit, out, lp);
			if (record && temperature > 0) {
				// Something it would hardly ever play is tried now and then, otherwise it could never learn when it is good
				// (Abyss Dweller against graveyard decks). lp stays the player's own opinion of the option.
				std::vector<size_t> tries;
				if (chance(explore_extra)) { std::set<uint16_t> seen; for (size_t i = 0; i < q.opts.size(); i++) if (!out[i] && q.opts[i].x[39] > 0 && q.opts[i].x[47] > 0 && seen.insert(q.opts[i].card).second) tries.push_back(i); }
				if (tries.empty() && chance(explore_any)) for (size_t i = 0; i < q.opts.size(); i++) if (!out[i]) tries.push_back(i);
				if (!tries.empty()) {
					explored = true;
					o = tries[rnd((uint32_t)tries.size())];
					double best = -1e30, sum = 0;
					for (size_t i = 0; i < logit.size(); i++) if (!out[i]) best = std::max(best, (double)logit[i]);
					for (size_t i = 0; i < logit.size(); i++) if (!out[i]) sum += std::exp(logit[i] - best);
					lp = (float)(logit[o] - best - std::log(sum));
				}
			}
			decided++;
			if (q.opts[o].x[0] == 0) differs++;
			if (record) {
				nn::Decision d;
				d.s = q.s; d.logp = lp; d.value = value; d.explored = explored;
				for (size_t i = 0; i < q.opts.size(); i++) if (!out[i]) { if (i == o) d.chosen = (int)d.opts.size(); d.opts.push_back(q.opts[i]); }
				if (d.opts.size() > 1) record->push_back(std::move(d));
			}
			out[o] = 1;
			picked.push_back((uint32_t)o);
		}
		if (type == MSG_SELECT_CARD || type == MSG_SELECT_TRIBUTE) return picked.size() == 1 ? q.resp[picked[0]] : cards_resp(picked);
		size_t o = picked[0];
		if (type == MSG_SELECT_BATTLECMD) attacker_now = (int)q.atk[o];
		if (q.resp[o] != rule) {  // the rules' own notes must follow what is really played
			if (type == MSG_SELECT_IDLECMD || type == MSG_SELECT_BATTLECMD) {
				activations = before;
				int32_t val; std::memcpy(&val, q.resp[o].data(), 4);
				if ((val & 0xffff) == (type == MSG_SELECT_IDLECMD ? 5 : 0)) activations[option_code(type, p, n, val)]++;
				naturia_tribute = type == MSG_SELECT_IDLECMD && (val & 0xffff) == 0 && option_code(type, p, n, val) == kBambooShoot;
			}
			if (type == MSG_SELECT_BATTLECMD) { int32_t val; std::memcpy(&val, q.resp[o].data(), 4); choosing_attack_target = (val & 0xffff) == 1; attacker_atk = attacker_now; }
		}
		return q.resp[o];
	}
	std::map<std::vector<uint8_t>, double> plausible;  // last question: how likely the network finds each answer
	int attacker_now = 0;
	std::map<int32_t, int> attacker_of;        // battle answers -> ATK of the attacking monster
	void played(uint8_t type, const std::vector<uint8_t>& resp) {  // another choice was made for us (look-ahead)
		if (type != MSG_SELECT_BATTLECMD || resp.size() < 4) return;
		int32_t val; std::memcpy(&val, resp.data(), 4);
		choosing_attack_target = (val & 0xffff) == 1;
		auto it = attacker_of.find(val);
		if (choosing_attack_target && it != attacker_of.end()) attacker_atk = attacker_now = it->second;
	}
	static uint32_t option_code(uint8_t type, const uint8_t* p, size_t n, int32_t val) {
		if (type == MSG_SELECT_IDLECMD) return idle_step(p, n, val).code;
		Rd r(p, n); r.get<uint8_t>(); uint32_t c = r.get<uint32_t>(), idx = (uint32_t)val >> 16;
		for (uint32_t i = 0; i < c && r.ok; i++) { uint32_t k = r.get<uint32_t>(); r.skip(15); if (i == idx) return k; }
		return 0;
	}
};

inline nn::Net g_net;            // the network used by "net" players
inline bool g_net_ready = false;

} // namespace ygosim
