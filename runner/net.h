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
#include "cardfx.h"

namespace ygosim {

namespace nn {
constexpr int D = 32;      // numbers per card
constexpr int Z = 16;      // zones
constexpr int G = 80;      // numbers about the situation
constexpr int H = 256;     // hidden size, situation (until 28 Dec 2026: 128)
constexpr int X = 80;      // numbers about an option
constexpr int H2 = 128;    // hidden size, option (was 64)
constexpr int F0 = 28;     // until YGN4
constexpr int F = 36;      // numbers about one card in play or in hand (its state now, not what is printed)
constexpr int M = 64;      // size of what the network makes of one such card
constexpr int R = 32;      // size of the comparison between an option and those cards ("attention")
constexpr int G2 = 16;     // more numbers about the situation
constexpr int OLD_H = 128, OLD_H2 = 64;   // sizes in files YGN1-YGN3
constexpr float ES = 0.3f; // the cards are added up at this scale
constexpr int A0 = 48;     // printed properties of a card until YGN4 (still the first ones)
constexpr int FX = fx::FX; // what one effect does (runner/cardfx.h)
constexpr int A = A0 + FX + 25 + 10;   // printed properties: + what its effects do together, monster type, how it is Summoned
constexpr int V1 = 64;     // hidden size of the card reader (printed properties -> card vector)
constexpr int RL = 16;     // numbers about an option's place in the deck: cards of its archetype, cards its effect names, cards that name it, copies
constexpr float ZS[Z] = {1, 1, 1, .5f, .5f, .3f, .2f, 1, 1, .5f, .5f, .2f, 1, 1, 1, 1};  // big piles count less per card
enum Zone { Z_HAND, Z_MON, Z_ST, Z_GRAVE, Z_BANISHED, Z_EXTRA, Z_DECK, Z_OMON, Z_OST, Z_OGRAVE, Z_OBANISHED, Z_ODECK, Z_CHAIN_ME, Z_CHAIN_OPP, Z_ACTING, Z_KNOWN };  // Z_KNOWN: cards known to be in the opponent's hand

// One card in play, in our hand or in the chain, with its state: ATK now, face-down, set or summoned this turn, negated...
struct Ent {
	uint16_t card = 0;
	uint8_t con = 0, loc = 0, seq = 0;
	std::array<float, F> f{};
};
struct State {
	std::vector<std::pair<uint8_t, uint16_t>> cards;  // (zone, card index)
	std::array<float, G> g{};
	std::array<float, G2> g2{};
	std::vector<Ent> ents;
	uint16_t chain_fx = 0;    // the effect being answered or resolved, a row of fx::g_fx_rows
	uint8_t chain_opp = 0;    // the opponent's
};
struct Option {
	uint16_t card = 0;
	int16_t at = -1;          // the card of this option in State::ents (-1: not there)
	uint8_t con = 0, loc = 0, seq = 0;
	uint16_t fx = 0;          // the effect it activates, a row of fx::g_fx_rows
	std::array<float, RL> r{};
	std::array<float, X> x{};
};
struct Decision {
	State s;
	std::vector<Option> opts;
	int chosen = 0;
	float logp = 0, value = 0;
	bool explored = false;    // a random try (training)
	int16_t deck[2] = {-1, -1};   // the decks of the duel: own, opponent's (training)
	float adv = 0, ret = 0;   // filled when the game is over
};

struct Param { const char* name; size_t n; std::vector<float> w; };

struct Net {
	std::vector<uint32_t> vocab;                      // card index -> code; index 0 = unknown / hidden card
	std::unordered_map<uint32_t, uint16_t> index;
	std::vector<float> attr;                          // [cards][A], read from the card data
	std::vector<Param> p;                             // see layout()
	std::vector<float> emb;                           // [2 x cards][D], kept ready. First half: the card as learned (E + T x its oldest properties).
	                                                  // Second half: the same card as if never seen, by the card reader (TR, V, U) from what is
	                                                  // printed on it. The reader has its own weights: training it never changes how known cards are played.
	std::vector<float> enc;                           // [cards][V1], hidden layer of the card reader
	float read_drop = 0;                              // training the reader: this share of the printed properties is hidden from it, others each time
	std::vector<float> shown;                         // [cards][A], what the reader sees now
	uint64_t ghost_seed = 1;                          // a new card's learned vector is small random numbers (add_cards)
	// Cards this player has forgotten for the game (training, --forget): they are looked up in the second half
	static inline thread_local const std::vector<uint8_t>* forgotten = nullptr;
	enum { E, T, WZ, WG, B1, W2, B2, WV, BV, WC, WX, WS, B3, WO, WL, K,
	       BE, WEC, WEF, WEP, WG2, WOE, WQC, WQX, WK, WAC,
	       V, U, WFX, WCF, TR, WFR, KR, WAR, KA, NP };

	static std::vector<Param> shapes(size_t C, int version) {   // 3: YGN1-3, 4: YGN4, 5: now
		const size_t h = version < 4 ? OLD_H : H, h2 = version < 4 ? OLD_H2 : H2, a = version < 5 ? A0 : A, f = version < 5 ? F0 : F;
		std::vector<Param> q = {{"E", C * D, {}}, {"T", (size_t)A0 * D, {}}, {"WZ", Z * h * D, {}}, {"WG", h * G, {}}, {"B1", h, {}}, {"W2", h * h, {}},
		     {"B2", h, {}}, {"WV", h, {}}, {"BV", 1, {}}, {"WC", h2 * D, {}}, {"WX", h2 * X, {}}, {"WS", h2 * h, {}}, {"B3", h2, {}},
		     {"WO", h2, {}}, {"WL", X, {}}, {"K", D * h, {}}};
		if (version >= 4) for (auto& x : std::vector<Param>{{"BE", M, {}}, {"WEC", (size_t)D * M, {}}, {"WEF", f * M, {}}, {"WEP", M * h, {}}, {"WG2", G2 * h, {}}, {"WOE", M * h2, {}},
		     {"WQC", (size_t)D * R, {}}, {"WQX", (size_t)X * R, {}}, {"WK", (size_t)M * R, {}}, {"WAC", M * h2, {}}}) q.push_back(x);
		if (version >= 5) for (auto& x : std::vector<Param>{{"V", a * V1, {}}, {"U", (size_t)V1 * D, {}}, {"WFX", (FX + RL) * h2, {}}, {"WCF", 2 * FX * h, {}}, {"TR", a * D, {}}, {"WFR", (FX + RL) * h2, {}}, {"KR", (FX + RL) * h, {}}, {"WAR", (size_t)A * h2, {}}, {"KA", (size_t)A * h, {}}}) q.push_back(x);
		for (auto& x : q) x.w.assign(x.n, 0.0f);
		return q;
	}
	void layout() { p = shapes(vocab.size(), 5); }
	// YGN4 -> now (28 Dec 2026, reading cards): an exact copy again. The new inputs start without any effect; the card reader's first
	// layer is random (the same on every machine) and its output starts at zero.
	void learn_to_read(const std::vector<Param>& o) {
		layout();
		for (size_t k = 0; k < o.size(); k++) std::copy(o[k].w.begin(), o[k].w.end(), p[k].w.begin());   // WEF only got rows at the end
		std::copy(o[T].w.begin(), o[T].w.end(), p[TR].w.begin());                                        // until now a new card was judged by T
		std::mt19937_64 r(20261229); std::normal_distribution<float> nd(0, 0.2f); for (float& x : p[V].w) x = nd(r);
	}
	// The bigger network starts as an exact copy of the smaller one: new neurons look at everything (small random numbers) but nothing
	// listens to them yet, and the old neurons don't listen to the new inputs yet. Same numbers on every machine, so averages make sense.
	std::vector<Param> grow(const std::vector<Param>& o) const {
		std::vector<Param> p = shapes(o[E].n / D, 4);
		std::mt19937_64 r(20261228);
		auto fill = [&](int k, float s) { std::normal_distribution<float> nd(0, s); for (float& x : p[k].w) x = nd(r); };
		fill(WZ, 0.05f); fill(WG, 0.08f); fill(W2, 0.06f); fill(WC, 0.12f); fill(WX, 0.12f); fill(WS, 0.06f);
		fill(WEC, 0.12f); fill(WEF, 0.15f); fill(WEP, 0.05f); fill(WG2, 0.08f); fill(WOE, 0.1f); fill(WQC, 0.1f); fill(WQX, 0.1f); fill(WK, 0.1f); fill(WAC, 0.1f);
		// matrix [in][out]: what the old outputs get from the old inputs is copied, from new inputs nothing
		auto put = [&](int k, size_t in, size_t out, size_t oin, size_t oout, bool old_file) {
			for (size_t i = 0; i < in; i++) for (size_t j = 0; j < oout; j++) p[k].w[i * out + j] = old_file && i < oin ? o[(size_t)k].w[i * oout + j] : 0.0f;
		};
		for (int k : {E, T, BV, WL}) p[k].w = o[(size_t)k].w;
		put(WZ, Z * D, H, Z * D, OLD_H, true); put(WG, G, H, G, OLD_H, true); put(B1, 1, H, 1, OLD_H, true); put(W2, H, H, OLD_H, OLD_H, true); put(B2, 1, H, 1, OLD_H, true);
		put(WV, 1, H, 1, OLD_H, true); put(WC, D, H2, D, OLD_H2, true); put(WX, X, H2, X, OLD_H2, true); put(WS, H, H2, OLD_H, OLD_H2, true); put(B3, 1, H2, 1, OLD_H2, true);
		put(WO, 1, H2, 1, OLD_H2, true);
		for (size_t i = 0; i < (size_t)OLD_H * D; i++) p[K].w[i] = o[K].w[i];
		put(WEP, M, H, 0, OLD_H, false); put(WG2, G2, H, 0, OLD_H, false); put(WOE, M, H2, 0, OLD_H2, false); put(WAC, M, H2, 0, OLD_H2, false);
		return p;
	}
	static uint32_t canon(uint32_t code) {  // alternate artworks share the original's number
		const Card* c = card_info(code);
		if (c && c->data.alias && (c->data.alias > code ? c->data.alias - code : code - c->data.alias) < 20) return c->data.alias;
		return code;
	}
	uint16_t idx(uint32_t code) const {   // the card as this player knows it now
		uint16_t i = known(code);
		return i && forgotten && i < forgotten->size() && (*forgotten)[i] ? (uint16_t)(i + vocab.size()) : i;
	}
	uint16_t known(uint32_t code) const {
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
		// ---- read from the card's script and data (runner/cardfx.h)
		k = A0;
		const fx::CardFx* f = fx::find(code);
		if (f) { for (auto& e : f->e) for (int j = 0; j < FX; j++) a[k + j] = std::max(a[k + j], e.f[(size_t)j]); }
		k += FX;
		for (int b = 0; b < 25; b++) a[k++] = (t & TYPE_MONSTER) && ((c->data.race >> b) & 1) ? 1.0f : 0.0f;
		if (f) for (float y : f->summon) a[k++] = y;
	}
	void add_cards(const std::vector<uint32_t>& codes, uint64_t seed = 1) {  // new cards start from their printed properties
		std::mt19937_64 r(seed);
		std::normal_distribution<float> nd(0, 0.02f);
		std::vector<size_t> fresh;
		if (vocab.empty()) { vocab.push_back(0); }
		for (uint32_t c : codes) if (uint32_t x = canon(c)) fx::load(x);
		fx::relate();
		for (uint32_t c0 : codes) {
			uint32_t c = canon(c0);
			if (!c || index.count(c)) continue;
			index[c] = (uint16_t)vocab.size();
			vocab.push_back(c);
			if (!p.empty()) { for (int d = 0; d < D; d++) p[E].w.push_back(nd(r)); p[E].n += D; fresh.push_back(vocab.size() - 1); }
		}
		attr.assign(vocab.size() * A, 0.0f);
		for (size_t i = 0; i < vocab.size(); i++) fill_attr(i);
		if (!p.empty()) { refresh(); if (!fresh.empty()) { for (size_t i : fresh) as_read(i); refresh(); } }
	}
	void strip(size_t C) {     // only the first C cards (the others were just for practice)
		if (vocab.size() <= C) return;
		for (size_t i = C; i < vocab.size(); i++) index.erase(vocab[i]);
		vocab.resize(C); p[E].n = C * D; p[E].w.resize(C * D);
		attr.assign(C * A, 0.0f); for (size_t i = 0; i < C; i++) fill_attr(i);
		refresh();
	}
	static bool reads(int k) { return k == V || k == U || k == TR || k == WFR || k == KR || k == WAR || k == KA; }   // the card reader's own weights
	void as_read(size_t i) {   // a card nobody has seen starts as the card reader sees it
		for (int d = 0; d < D; d++) p[E].w[i * D + (size_t)d] += emb[(vocab.size() + i) * D + (size_t)d] - emb[i * D + (size_t)d];
	}
	void init(uint64_t seed) {
		layout();
		std::mt19937_64 r(seed);
		auto fill = [&](int k, float s) { std::normal_distribution<float> nd(0, s); for (float& x : p[k].w) x = nd(r); };
		fill(E, 0.15f); fill(T, 0.1f); fill(TR, 0.1f); fill(WZ, 0.05f); fill(WG, 0.12f); fill(W2, 0.09f);
		fill(WC, 0.12f); fill(WX, 0.12f); fill(WS, 0.09f);
		fill(WEC, 0.12f); fill(WEF, 0.15f); fill(WEP, 0.05f); fill(WG2, 0.08f); fill(WOE, 0.1f); fill(WQC, 0.1f); fill(WQX, 0.1f); fill(WK, 0.1f); fill(WAC, 0.1f); fill(V, 0.2f); fill(U, 0.05f); fill(WFX, 0.1f); fill(WCF, 0.05f);
		p[WL].w[0] = 3.5f;  // head start for the option the rules would take
		refresh();
	}
	void refresh() {  
		size_t C = vocab.size();
		emb.assign(2 * C * D, 0.0f); enc.assign(C * V1, 0.0f);
		std::mt19937_64 r(ghost_seed); std::normal_distribution<float> nd(0, 0.02f);
		shown = attr;
		if (read_drop > 0) { std::uniform_real_distribution<float> u(0, 1); for (float& x : shown) if (x != 0) x = u(r) < read_drop ? 0 : x / (1 - read_drop); }
		for (size_t i = 0; i < C; i++) {
			float *e = &emb[i * D], *u = &emb[(C + i) * D], *h = &enc[i * V1], q[D] = {0};
			for (int a = 0; a < A0; a++) if (float v = attr[i * A + a]) { const float* t = &p[T].w[(size_t)a * D]; for (int d = 0; d < D; d++) e[d] += v * t[d]; }
			for (int a = 0; a < A; a++) if (float v = shown[i * A + a]) {
				const float *t = &p[TR].w[(size_t)a * D], *w = &p[V].w[(size_t)a * V1];
				for (int d = 0; d < D; d++) q[d] += v * t[d];
				for (int k = 0; k < V1; k++) h[k] += v * w[k];
			}
			for (int k = 0; k < V1; k++) { if (h[k] <= 0) { h[k] = 0; continue; } const float* w = &p[U].w[(size_t)k * D]; for (int d = 0; d < D; d++) q[d] += h[k] * w[d]; }
			for (int d = 0; d < D; d++) { e[d] += p[E].w[i * D + d]; u[d] = nd(r) + q[d]; }
		}
	}
	// Gradient of the ready card vectors -> of the learned vectors (not of forgotten cards) and of the card reader
	void backward_cards(const std::vector<float>& ge, std::vector<std::vector<float>>& g) const {
		const size_t C = vocab.size();
		for (size_t i = 0; i < C; i++) {
			const float *a = &attr[i * A], *x = &ge[i * D], *y = &ge[(C + i) * D], *h = &enc[i * V1]; float q[D], z[V1]; bool any = false;
			for (int d = 0; d < D; d++) { g[E][i * D + d] += x[d]; q[d] = y[d]; any |= q[d] != 0; }
			for (int b = 0; b < A0; b++) if (float v = a[b]) { float* t = &g[T][(size_t)b * D]; for (int d = 0; d < D; d++) t[d] += v * x[d]; }
			if (!any) continue;
			for (int k = 0; k < V1; k++) { z[k] = 0; if (h[k] <= 0) continue; float* w = &g[U][(size_t)k * D]; const float* pw = &p[U].w[(size_t)k * D]; for (int d = 0; d < D; d++) { w[d] += h[k] * q[d]; z[k] += pw[d] * q[d]; } }
			const float* s = &shown[i * A];
			for (int b = 0; b < A; b++) if (float v = s[b]) {
				float *t = &g[TR][(size_t)b * D], *w = &g[V][(size_t)b * V1];
				for (int d = 0; d < D; d++) t[d] += v * q[d];
				for (int k = 0; k < V1; k++) w[k] += v * z[k];
			}
		}
	}

	struct Cache {  // everything the backward pass needs
		float u[Z][D]; bool used[Z];
		float h1[H], h2[H], ks[D], ws[H2], v;
		std::vector<std::array<float, H2>> h3;
		std::vector<float> logit;
		std::vector<std::array<float, M>> m, ctx;     // what it makes of each card in play; what each option sees of them
		std::vector<std::array<float, R>> key, qry;
		std::vector<float> att; float pool[M];         // att[option * cards + card]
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
		const size_t ne = s.ents.size();
		c.m.resize(ne);
		std::memset(c.pool, 0, sizeof c.pool);
		for (size_t j = 0; j < ne; j++) {
			float* m = c.m[j].data(); std::memcpy(m, p[BE].w.data(), M * sizeof(float));
			const float* e = &emb[(size_t)s.ents[j].card * D];
			for (int d = 0; d < D; d++) { const float* w = &p[WEC].w[(size_t)d * M]; float x = e[d]; for (int k = 0; k < M; k++) m[k] += x * w[k]; }
			for (int f = 0; f < F; f++) if (float x = s.ents[j].f[f]) { const float* w = &p[WEF].w[(size_t)f * M]; for (int k = 0; k < M; k++) m[k] += x * w[k]; }
			for (int k = 0; k < M; k++) { m[k] = m[k] > 0 ? m[k] : 0; c.pool[k] += ES * m[k]; }
		}
		for (int k = 0; k < M; k++) if (float x = c.pool[k]) { const float* w = &p[WEP].w[(size_t)k * H]; for (int h = 0; h < H; h++) a[h] += x * w[h]; }
		for (int g = 0; g < G2; g++) if (float x = s.g2[g]) { const float* w = &p[WG2].w[(size_t)g * H]; for (int h = 0; h < H; h++) a[h] += x * w[h]; }
		if (s.chain_fx) { const float* f = fx::g_fx_rows[s.chain_fx].data(); for (int k = 0; k < FX; k++) if (float x = f[k]) { const float* w = &p[WCF].w[(size_t)(k + (s.chain_opp ? FX : 0)) * H]; for (int h = 0; h < H; h++) a[h] += x * w[h]; } }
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
		c.key.resize(ne); c.qry.resize(o.size()); c.ctx.resize(o.size()); c.att.assign(o.size() * ne, 0.0f);
		for (size_t j = 0; j < ne; j++) { float* q = c.key[j].data(); std::memset(q, 0, R * sizeof(float)); for (int k = 0; k < M; k++) if (float x = c.m[j][k]) { const float* w = &p[WK].w[(size_t)k * R]; for (int r = 0; r < R; r++) q[r] += x * w[r]; } }
		for (size_t i = 0; i < o.size(); i++) {
			float b[H2];
			std::memcpy(b, c.ws, sizeof b);
			const float* e = &emb[(size_t)o[i].card * D];
			for (int d = 0; d < D; d++) { const float* w = &p[WC].w[(size_t)d * H2]; for (int h = 0; h < H2; h++) b[h] += e[d] * w[h]; }
			if (o[i].fx) { const float* f = fx::g_fx_rows[o[i].fx].data(); for (int k = 0; k < FX; k++) if (float x = f[k]) { const float* w = &p[WFX].w[(size_t)k * H2]; for (int h = 0; h < H2; h++) b[h] += x * w[h]; } }
			for (int k = 0; k < RL; k++) if (float x = o[i].r[k]) { const float* w = &p[WFX].w[(size_t)(FX + k) * H2]; for (int h = 0; h < H2; h++) b[h] += x * w[h]; }
			float read = 0;                    // an unknown card's effect, weighed by the situation
			if (o[i].card >= vocab.size()) {
				const float* f = fx::g_fx_rows[o[i].fx].data();
				const float* sh = &shown[(size_t)(o[i].card - vocab.size()) * A];
				for (int k = 0; k < A; k++) if (float x = sh[k]) { const float* w = &p[KA].w[(size_t)k * H]; float t = 0; for (int h = 0; h < H; h++) t += w[h] * c.h2[h]; read += x * t; const float* v = &p[WAR].w[(size_t)k * H2]; for (int h = 0; h < H2; h++) b[h] += x * v[h]; }
				for (int k = 0; k < FX + RL; k++) if (float x = k < FX ? f[k] : o[i].r[(size_t)(k - FX)]) { const float* w = &p[KR].w[(size_t)k * H]; float t = 0; for (int h = 0; h < H; h++) t += w[h] * c.h2[h]; read += x * t; }
			}
			if (o[i].card >= vocab.size()) {   // an unknown card: what this very effect does, with the reader's own weights
				const float* f = fx::g_fx_rows[o[i].fx].data(); for (int k = 0; k < FX; k++) if (float x = f[k]) { const float* w = &p[WFR].w[(size_t)k * H2]; for (int h = 0; h < H2; h++) b[h] += x * w[h]; }
				for (int k = 0; k < RL; k++) if (float x = o[i].r[k]) { const float* w = &p[WFR].w[(size_t)(FX + k) * H2]; for (int h = 0; h < H2; h++) b[h] += x * w[h]; }
			}
			if (o[i].at >= 0) for (int k = 0; k < M; k++) if (float x = c.m[(size_t)o[i].at][k]) { const float* w = &p[WOE].w[(size_t)k * H2]; for (int h = 0; h < H2; h++) b[h] += x * w[h]; }
			if (ne) {   // which cards in play matter for this option
				float* q = c.qry[i].data(); std::memset(q, 0, R * sizeof(float));
				for (int d = 0; d < D; d++) { const float* w = &p[WQC].w[(size_t)d * R]; float x = e[d]; for (int r = 0; r < R; r++) q[r] += x * w[r]; }
				for (int x = 0; x < X; x++) if (float y = o[i].x[x]) { const float* w = &p[WQX].w[(size_t)x * R]; for (int r = 0; r < R; r++) q[r] += y * w[r]; }
				float* t = &c.att[i * ne]; float top = -1e30f, sum = 0;
				for (size_t j = 0; j < ne; j++) { float y = 0; for (int r = 0; r < R; r++) y += q[r] * c.key[j][r]; t[j] = y; top = std::max(top, y); }
				for (size_t j = 0; j < ne; j++) sum += t[j] = std::exp(t[j] - top);
				float* x = c.ctx[i].data(); std::memset(x, 0, M * sizeof(float));
				for (size_t j = 0; j < ne; j++) { t[j] /= sum; for (int k = 0; k < M; k++) x[k] += t[j] * c.m[j][k]; }
				for (int k = 0; k < M; k++) if (float y = x[k]) { const float* w = &p[WAC].w[(size_t)k * H2]; for (int h = 0; h < H2; h++) b[h] += y * w[h]; }
			}
			float l = read;
			for (int x = 0; x < X; x++) if (float y = o[i].x[x]) { const float* w = &p[WX].w[(size_t)x * H2]; for (int h = 0; h < H2; h++) b[h] += y * w[h]; l += y * p[WL].w[x]; }
			for (int h = 0; h < H2; h++) { float y = b[h] > 0 ? b[h] : 0; c.h3[i][h] = y; l += y * p[WO].w[h]; }
			for (int d = 0; d < D; d++) l += c.ks[d] * e[d];
			c.logit[i] = l;
		}
	}
	// Gradient of (dv * v + sum dl[i] * logit[i]) into g (same layout as p); ge = gradient of the ready card vectors.
	void backward(const State& s, const std::vector<Option>& o, const Cache& c, float dv, const std::vector<float>& dl, std::vector<std::vector<float>>& g, std::vector<float>& ge) const {
		float d2[H] = {0};
		const size_t ne = s.ents.size();
		std::vector<std::array<float, M>> dm(ne); std::vector<std::array<float, R>> dk(ne);
		for (auto& x : dm) x.fill(0); for (auto& x : dk) x.fill(0);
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
				if (o[i].fx) { const float* f = fx::g_fx_rows[o[i].fx].data(); for (int k = 0; k < FX; k++) if (float x = f[k]) { float* w = &g[WFX][(size_t)k * H2]; for (int h = 0; h < H2; h++) w[h] += x * db[h]; } }
				for (int k = 0; k < RL; k++) if (float x = o[i].r[k]) { float* w = &g[WFX][(size_t)(FX + k) * H2]; for (int h = 0; h < H2; h++) w[h] += x * db[h]; }
				if (o[i].card >= vocab.size()) {
					const float* fr = fx::g_fx_rows[o[i].fx].data(); const float* sh = &shown[(size_t)(o[i].card - vocab.size()) * A];
					for (int k = 0; k < A; k++) if (float x = sh[k]) { float* w = &g[KA][(size_t)k * H]; const float* pw = &p[KA].w[(size_t)k * H]; for (int h = 0; h < H; h++) { w[h] += q * x * c.h2[h]; d2[h] += q * x * pw[h]; } float* v = &g[WAR][(size_t)k * H2]; for (int h = 0; h < H2; h++) v[h] += x * db[h]; }
					for (int k = 0; k < FX + RL; k++) if (float x = k < FX ? fr[k] : o[i].r[(size_t)(k - FX)]) { float* w = &g[KR][(size_t)k * H]; const float* pw = &p[KR].w[(size_t)k * H]; for (int h = 0; h < H; h++) { w[h] += q * x * c.h2[h]; d2[h] += q * x * pw[h]; } }
					const float* f = fx::g_fx_rows[o[i].fx].data(); for (int k = 0; k < FX; k++) if (float x = f[k]) { float* w = &g[WFR][(size_t)k * H2]; for (int h = 0; h < H2; h++) w[h] += x * db[h]; }
					for (int k = 0; k < RL; k++) if (float x = o[i].r[k]) { float* w = &g[WFR][(size_t)(FX + k) * H2]; for (int h = 0; h < H2; h++) w[h] += x * db[h]; }
				}
				if (o[i].at >= 0) { size_t j = (size_t)o[i].at; for (int k = 0; k < M; k++) if (float x = c.m[j][k]) { float* w = &g[WOE][(size_t)k * H2]; const float* pw = &p[WOE].w[(size_t)k * H2]; float t = 0; for (int h = 0; h < H2; h++) { w[h] += x * db[h]; t += pw[h] * db[h]; } dm[j][k] += t; } }
				if (ne) {
					float dx[M];
					for (int k = 0; k < M; k++) { float* w = &g[WAC][(size_t)k * H2]; const float* pw = &p[WAC].w[(size_t)k * H2]; float t = 0, x = c.ctx[i][k]; for (int h = 0; h < H2; h++) { w[h] += x * db[h]; t += pw[h] * db[h]; } dx[k] = t; }
					const float* t = &c.att[i * ne]; float mean = 0; std::vector<float> y(ne);
					for (size_t j = 0; j < ne; j++) { float v = 0; for (int k = 0; k < M; k++) { v += dx[k] * c.m[j][k]; dm[j][k] += t[j] * dx[k]; } y[j] = v; mean += t[j] * v; }
					float dq[R] = {0};
					for (size_t j = 0; j < ne; j++) { float v = t[j] * (y[j] - mean); for (int r = 0; r < R; r++) { dq[r] += v * c.key[j][r]; dk[j][r] += v * c.qry[i][r]; } }
					for (int d = 0; d < D; d++) { float* w = &g[WQC][(size_t)d * R]; const float* pw = &p[WQC].w[(size_t)d * R]; float v = 0; for (int r = 0; r < R; r++) { w[r] += e[d] * dq[r]; v += pw[r] * dq[r]; } eg[d] += v; }
					for (int x = 0; x < X; x++) if (float v = o[i].x[x]) { float* w = &g[WQX][(size_t)x * R]; for (int r = 0; r < R; r++) w[r] += v * dq[r]; }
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
		if (s.chain_fx) { const float* f = fx::g_fx_rows[s.chain_fx].data(); for (int k = 0; k < FX; k++) if (float x = f[k]) { float* w = &g[WCF][(size_t)(k + (s.chain_opp ? FX : 0)) * H]; for (int h = 0; h < H; h++) w[h] += x * d1[h]; } }
		for (int k = 0; k < G2; k++) if (float x = s.g2[k]) { float* w = &g[WG2][(size_t)k * H]; for (int h = 0; h < H; h++) w[h] += x * d1[h]; }
		if (ne) {
			float dp[M] = {0};
			for (int k = 0; k < M; k++) { float* w = &g[WEP][(size_t)k * H]; const float* pw = &p[WEP].w[(size_t)k * H]; float t = 0, x = c.pool[k]; for (int h = 0; h < H; h++) { w[h] += x * d1[h]; t += pw[h] * d1[h]; } dp[k] = ES * t; }
			for (size_t j = 0; j < ne; j++) {
				float q[M];
				for (int k = 0; k < M; k++) {
					float x = c.m[j][k];
					if (x <= 0) { q[k] = 0; continue; }
					float* w = &g[WK][(size_t)k * R]; const float* pw = &p[WK].w[(size_t)k * R]; float t = 0;
					for (int r = 0; r < R; r++) { w[r] += x * dk[j][r]; t += pw[r] * dk[j][r]; }
					q[k] = dm[j][k] + dp[k] + t; g[BE][k] += q[k];
				}
				const float* e = &emb[(size_t)s.ents[j].card * D]; float* eg = &ge[(size_t)s.ents[j].card * D];
				for (int d = 0; d < D; d++) { float* w = &g[WEC][(size_t)d * M]; const float* pw = &p[WEC].w[(size_t)d * M]; float t = 0; for (int k = 0; k < M; k++) { w[k] += e[d] * q[k]; t += pw[k] * q[k]; } eg[d] += t; }
				for (int f = 0; f < F; f++) if (float x = s.ents[j].f[f]) { float* w = &g[WEF][(size_t)f * M]; for (int k = 0; k < M; k++) w[k] += x * q[k]; }
			}
		}
		float du[Z][D];
		for (int z = 0; z < Z; z++) if (c.used[z]) for (int d = 0; d < D; d++) {
			float* w = &g[WZ][((size_t)z * D + (size_t)d) * H]; const float* pw = &p[WZ].w[((size_t)z * D + (size_t)d) * H]; float t = 0, x = c.u[z][d];
			for (int h = 0; h < H; h++) { w[h] += x * d1[h]; t += pw[h] * d1[h]; }
			du[z][d] = t;
		}
		for (auto& [z, i] : s.cards) { float* eg = &ge[(size_t)i * D]; for (int d = 0; d < D; d++) eg[d] += ZS[z] * du[z][d]; }
	}

	// File: "YGN5" (4: before it read cards, see learn_to_read(); 1-3: the smaller network until 28 Dec 2026, see grow(); 1 and 2: some inputs weren't used yet), number of cards, codes, number of parameters, then the parameters in half precision (fp16) or full.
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
		std::string o("YGN5");
		auto u32 = [&](uint32_t v) { o.append((const char*)&v, 4); };
		u32(half ? 1 : 0); u32((uint32_t)vocab.size());
		for (uint32_t c : vocab) u32(c);
		uint32_t n = 0; for (auto& q : p) n += (uint32_t)q.n;
		u32(n);
		for (auto& q : p) for (float f : q.w) { if (half) { uint16_t h = to16(f); o.append((const char*)&h, 2); } else o.append((const char*)&f, 4); }
		return o;
	}
	bool load(const char* b, size_t len) {
		if (len < 16 || (std::memcmp(b, "YGN1", 4) && std::memcmp(b, "YGN2", 4) && std::memcmp(b, "YGN3", 4) && std::memcmp(b, "YGN4", 4) && std::memcmp(b, "YGN5", 4))) return false;
		size_t i = 4;
		auto u32 = [&]() { uint32_t v = 0; if (i + 4 <= len) std::memcpy(&v, b + i, 4); i += 4; return v; };
		bool half = u32() == 1;
		uint32_t C = u32();
		if (C == 0 || C > 60000 || i + 4ull * C > len) return false;
		vocab.clear(); index.clear();
		for (uint32_t k = 0; k < C; k++) { vocab.push_back(u32()); if (vocab.back()) index[vocab.back()] = (uint16_t)k; }
		uint32_t n = u32();
		const bool old = b[3] < '4';
		std::vector<Param> q0 = shapes(C, old ? 3 : b[3] - '0');
		size_t want = 0; for (auto& q : q0) want += q.n;
		if (want != n || i + (size_t)n * (half ? 2 : 4) != len) return false;
		for (auto& q : q0) for (float& f : q.w) { if (half) { uint16_t h; std::memcpy(&h, b + i, 2); i += 2; f = from16(h); } else { std::memcpy(&f, b + i, 4); i += 4; } }
		// inputs that are new since the file was written start without any effect
		auto fresh = [&](int from, int to) { for (int x = from; x < to; x++) { q0[WL].w[x] = 0; for (int h = 0; h < OLD_H2; h++) q0[WX].w[(size_t)x * OLD_H2 + h] = 0; } };
		if (b[3] < '2') fresh(78, 80);
		if (b[3] < '3') {
			fresh(25, 28);
			std::fill(q0[WG].w.begin() + 76 * OLD_H, q0[WG].w.begin() + 80 * OLD_H, 0.0f);
			std::fill(q0[WZ].w.begin() + (size_t)Z_KNOWN * OLD_H * D, q0[WZ].w.begin() + (size_t)(Z_KNOWN + 1) * OLD_H * D, 0.0f);
		}
		if (old) q0 = grow(q0);
		if (b[3] < '5') learn_to_read(q0); else p = std::move(q0);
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
	std::vector<uint32_t> code;      // the option's card (0: hidden)
	std::vector<uint32_t> atk;       // current ATK of the option's card (attacks)
	bool multi = false;              // several cards are chosen from the list
};
// Our own cards by place, as numbers of runner/cardfx.h's tables: to count "how many cards of this archetype are left in my deck"
struct Seen { std::vector<uint32_t> deck, hand, field, grave; };

inline nn::State net_state(const nn::Net& net, const GameView& v, uint8_t me, uint8_t type, Seen* seen = nullptr) {
	using namespace nn;
	State s;
	auto& g = s.g;
	uint8_t op = (uint8_t)(1 - me);
	auto add = [&](int z, uint32_t code) { s.cards.push_back({(uint8_t)z, net.idx(code)}); };
	auto zone = [&](int z, uint8_t pl, uint32_t loc) { int n = 0; for (uint32_t c : query_codes(v.duel, pl, loc)) if (c) { add(z, c); n++; } return n; };
	// the cards one by one, with their state now; `up` = false: a hidden card of the opponent
	auto ent = [&](int z, uint8_t con, uint32_t loc, size_t seq, uint32_t code) -> std::array<float, F>& { Ent e; e.card = net.idx(code); e.con = con; e.loc = (uint8_t)loc; e.seq = (uint8_t)seq; e.f[z] = 1; s.ents.push_back(e); return s.ents.back().f; };
	int hand = zone(Z_HAND, me, LOCATION_HAND), grave = zone(Z_GRAVE, me, LOCATION_GRAVE), deck = zone(Z_DECK, me, LOCATION_DECK);
	zone(Z_EXTRA, me, LOCATION_EXTRA); zone(Z_BANISHED, me, LOCATION_REMOVED);
	int ograve = zone(Z_OGRAVE, op, LOCATION_GRAVE); zone(Z_OBANISHED, op, LOCATION_REMOVED);
	int st = zone(Z_ST, me, LOCATION_SZONE);
	int ohand = count_cards(v.duel, op, LOCATION_HAND), odeck = count_cards(v.duel, op, LOCATION_DECK);
	if (v.deck_cards[op]) for (uint32_t c : *v.deck_cards[op]) add(Z_ODECK, c);
	std::vector<CardNow> mmon = query_now(v.duel, me, LOCATION_MZONE), omonv = query_now(v.duel, op, LOCATION_MZONE), mst = query_now(v.duel, me, LOCATION_SZONE), ostv = query_now(v.duel, op, LOCATION_SZONE);
	// opponent's Spells/Traps: face-up ones by name, the others only counted
	int ost = 0, ost_down = 0;
	for (auto& m : ostv) if (m.present) { ost++; if (m.pos & POS_FACEUP) add(Z_OST, m.code); else { ost_down++; add(Z_OST, 0); } }
	int mats = 0, omats = 0;
	int mon = 0, omon = 0, omon_down = 0, atk_sum = 0, atk_max = 0, oatk_sum = 0, oatk_max = 0, owall_min = 9999, owall_max = 0, wall_max = 0, attackers = 0;
	for (auto& m : mmon) if (m.present) {
		mon++; mats += m.mats; add(Z_MON, m.code);
		if (m.pos & POS_ATTACK) { attackers++; atk_sum += std::max(0, m.atk); atk_max = std::max(atk_max, m.atk); wall_max = std::max(wall_max, m.atk); } else wall_max = std::max(wall_max, m.def);
	}
	for (auto& m : omonv) if (m.present) {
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
	Seen mine; Seen& sn = seen ? *seen : mine;
	auto ids = [&](std::vector<uint32_t>& to, const std::vector<uint32_t>& codes) { for (uint32_t c : codes) if (c) if (uint32_t i = fx::id(nn::Net::canon(c))) to.push_back(i); };
	ids(sn.deck, query_codes(v.duel, me, LOCATION_DECK)); ids(sn.hand, query_codes(v.duel, me, LOCATION_HAND)); ids(sn.grave, query_codes(v.duel, me, LOCATION_GRAVE));
	for (auto* z : {&mmon, &mst}) for (auto& m : *z) if (m.present) if (uint32_t i = fx::id(nn::Net::canon(m.code))) sn.field.push_back(i);
	// how this card fits the rest of our deck: others of its archetype, and cards that its effects name, by place
	auto fits = [&](std::array<float, F>& f, uint32_t code, int at) {   // at: 0 hand, 1 field (where the card itself is counted too)
		uint32_t i = fx::id(nn::Net::canon(code)); if (!i) return;
		auto n = [&](const std::vector<uint32_t>& l, bool name) { int k = 0; for (uint32_t j : l) k += name ? fx::names(i, j) : fx::same(i, j); return k; };
		bool own = fx::same(i, i);
		f[28] = std::min(n(sn.deck, false), 15) / 10.0f; f[29] = std::min(n(sn.hand, false) - (own && at == 0), 5) / 3.0f; f[30] = std::min(n(sn.field, false) - (own && at == 1), 5) / 3.0f; f[31] = std::min(n(sn.grave, false), 10) / 5.0f;
		f[32] = std::min(n(sn.deck, true), 15) / 10.0f; f[33] = std::min(n(sn.hand, true), 5) / 3.0f; f[34] = std::min(n(sn.grave, true), 10) / 5.0f; f[35] = std::min(n(sn.field, true), 5) / 3.0f;
	};
	// ---- card by card
	std::map<uint32_t, int> copies;
	auto used = [&](uint8_t pl, uint32_t code) { if (v.uses_turn != (int)v.turn) return 0; auto it = v.uses_this_turn[pl].find(code); return it == v.uses_this_turn[pl].end() ? 0 : it->second; };
	int down = 0, down_new = 0, odown_new = 0, set_mon = 0, oset_mon = 0, fresh = 0;
	auto now = [&](const CardNow& m, int z, uint8_t con, uint32_t loc, size_t seq) {
		const bool up = m.pos & POS_FACEUP, know = up || con == me, monster = loc == LOCATION_MZONE;
		auto& f = ent(z, con, loc, seq, know ? m.code : 0);
		f[8] = !up; f[9] = monster && (m.pos & POS_ATTACK);
		if (m.status & STATUS_SET_TURN) { f[16] = 1; if (monster) (con == me ? set_mon : oset_mon)++; else if (!up) (con == me ? down_new : odown_new)++; }
		if (!monster && !up && con == me) down++;
		if (m.status & (STATUS_SUMMON_TURN | STATUS_SPSUMMON_TURN | STATUS_FLIP_SUMMON_TURN)) { f[17] = 1; if (con == me) fresh++; }
		f[18] = (m.status & STATUS_SPSUMMON_TURN) != 0; f[19] = (m.status & STATUS_FORM_CHANGED) != 0;
		if (!know) return;
		f[15] = up && (m.status & STATUS_DISABLED); f[20] = std::min(m.counters, 10) / 5.0f; f[14] = m.mats / 3.0f;
		int u = used(con, m.code); f[24] = std::min(u, 3) / 3.0f;
		if (con == me) { f[25] = copies[m.code] / 2.0f; copies[m.code]++; fits(f, m.code, 1); }
		if (!monster) return;
		f[10] = m.atk / 3000.0f; f[11] = m.def / 3000.0f; f[12] = (float)(m.level ? m.level : m.rank) / 8.0f; f[13] = (m.atk - m.base_atk) / 3000.0f;
		int w = (m.pos & POS_ATTACK) ? m.atk : m.def;
		if (con == me) { f[21] = m.atk >= atk_max; f[22] = omon > 0 && m.atk > owall_max; f[23] = oatk_max > w; f[26] = omon > 0 && m.atk > owall_min; }
		else { f[21] = up && (m.pos & POS_ATTACK) && m.atk >= oatk_max; f[22] = w > atk_max; f[23] = atk_max > w; f[26] = wall_max < m.atk; }
	};
	for (size_t i = 0; i < mmon.size(); i++) if (mmon[i].present) now(mmon[i], 0, me, LOCATION_MZONE, i);
	for (size_t i = 0; i < mst.size(); i++) if (mst[i].present) now(mst[i], 1, me, LOCATION_SZONE, i);
	{ auto h = query_codes(v.duel, me, LOCATION_HAND); for (size_t i = 0; i < h.size() && i < 12; i++) if (h[i]) { auto& f = ent(2, me, LOCATION_HAND, i, h[i]); f[24] = std::min(used(me, h[i]), 3) / 3.0f; f[25] = copies[h[i]] / 2.0f; copies[h[i]]++; fits(f, h[i], 0);
		const Card* c = card_info(h[i]); if (c && (c->data.type & TYPE_MONSTER)) { f[10] = std::max(0, c->data.attack) / 3000.0f; f[11] = std::max(0, c->data.defense) / 3000.0f; f[12] = (float)(c->data.level & 0xff) / 8.0f; f[22] = c->data.attack > owall_max; } } }
	for (size_t i = 0; i < omonv.size(); i++) if (omonv[i].present) now(omonv[i], 3, op, LOCATION_MZONE, i);
	for (size_t i = 0; i < ostv.size(); i++) if (ostv[i].present) now(ostv[i], 4, op, LOCATION_SZONE, i);
	for (size_t i = 0; i < v.chain_codes.size() && i < v.chain.size() && i < 8; i++) { auto& f = ent(v.chain[i] == me ? 5 : 6, v.chain[i], 0, 0, v.chain_codes[i]); f[27] = (float)(v.chain.size() - i) / 3.0f; f[21] = i + 1 == v.chain.size(); }
	if (v.acting_code) ent(7, v.acting_player, 0, 0, v.acting_code);
	{   // the effect being answered (last chain link) or resolved
		uint32_t c = v.acting_code ? v.acting_code : v.chain_codes.empty() ? 0 : v.chain_codes.back(); uint64_t d = v.acting_code ? v.acting_desc : v.chain_descs.empty() ? 0 : v.chain_descs.back();
		if (c && (!v.chain.empty() || v.acting_code)) if (const fx::Fx* e = fx::which(nn::Net::canon(c), d, 0, false, false)) { s.chain_fx = (uint16_t)e->row; s.chain_opp = (v.acting_code ? v.acting_player : v.chain.back()) != me; }
	}
	const bool same_turn = v.summons_turn == (int)v.turn;
	auto uses = [&](uint8_t pl) { int n = 0; if (v.uses_turn == (int)v.turn) for (auto& [c, k] : v.uses_this_turn[pl]) n += k; return n; };
	auto& e = s.g2;
	e[0] = (same_turn && v.normal_summons[me]) || set_mon; e[1] = (same_turn && v.normal_summons[op]) || oset_mon;
	e[2] = same_turn ? std::min(v.summons[me], 8) / 4.0f : 0; e[3] = same_turn ? std::min(v.summons[op], 8) / 4.0f : 0;
	e[4] = std::min(uses(me), 10) / 5.0f; e[5] = std::min(uses(op), 10) / 5.0f;
	e[6] = down / 3.0f; e[7] = down_new / 3.0f; e[8] = odown_new / 3.0f; e[9] = (ost_down - odown_new) / 3.0f; e[10] = fresh / 3.0f;
	e[11] = omon == 0 && v.turn > 1 && v.turn_player == me ? std::min(atk_sum, 8000) / 8000.0f : 0; e[12] = std::max(0, v.lp[op] - atk_sum) / 8000.0f; e[13] = std::max(0, v.lp[me] - oatk_sum) / 8000.0f;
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
		if (code) {
			uint32_t c = nn::Net::canon(code); bool act = kind == 5 || kind == 8 || kind == 13 || kind == 14 || kind == 15 || kind == 16 || kind == 17 || kind == 18;
			if (act || kind == 1) if (const fx::Fx* e = fx::which(c, desc, loc, kind == 5 || kind == 8, kind == 1)) o.fx = (uint16_t)e->row;
			q.code.push_back(c);
		} else q.code.push_back(0);
		o.card = net.idx(code); o.con = (uint8_t)con; o.loc = loc; o.seq = (uint8_t)std::min<uint32_t>(seq, 255);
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
	Seen sn; q.s = net_state(net, v, me, type, &sn);
	for (size_t k = 0; k < q.opts.size(); k++) if (uint32_t i = q.code[k] ? fx::id(q.code[k]) : 0) {
		auto& r = q.opts[k].r; const uint32_t row = q.opts[k].fx; const std::vector<uint32_t>* L[4] = {&sn.deck, &sn.hand, &sn.field, &sn.grave}; static const float most[4] = {15, 5, 5, 10}, per[4] = {10, 3, 3, 5};
		for (int z = 0; z < 4; z++) { int a = 0, n = 0; for (uint32_t j : *L[z]) { a += fx::same(i, j); if (row) n += fx::effect_names(row, j); } r[(size_t)z] = std::min((float)a, most[z]) / per[z]; r[(size_t)(4 + z)] = std::min((float)n, most[z]) / per[z]; }
		if (row) { r[8] = fx::g_fx_rows[row][77]; r[9] = fx::effect_names(row, i); }
		int in_hand = 0, in_field = 0, c[4] = {0};          // our cards whose effects name this card; copies of it in the deck, hand, field, GY
		for (uint32_t j : sn.hand) in_hand += j != i && fx::names(j, i);
		for (uint32_t j : sn.field) in_field += j != i && fx::names(j, i);
		for (int z = 0; z < 4; z++) for (uint32_t j : *L[z]) c[z] += j == i;
		r[10] = std::min(in_hand, 4) / 2.0f; r[11] = std::min(in_field, 4) / 2.0f; for (int z = 0; z < 4; z++) r[(size_t)(12 + z)] = c[z] / 3.0f;
	}
	for (auto& o : q.opts) if (o.loc) for (size_t j = 0; j < q.s.ents.size(); j++) { auto& e = q.s.ents[j]; if (e.loc && e.loc == o.loc && e.con == o.con && e.seq == o.seq) { o.at = (int16_t)j; break; } }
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

	const NetQuestion* asked = nullptr;        // the question choose_option is about
	virtual size_t choose_option(const std::vector<float>& logit, const std::vector<char>& out, float& logp) {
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
	const std::vector<uint8_t>* forgot = nullptr;   // cards this player doesn't know in this game (training with forgotten cards)
	std::vector<uint8_t> respond(uint8_t type, const uint8_t* p, size_t n, int attempt, const GameView& v) override {
		struct Mind { const std::vector<uint8_t>* before = nn::Net::forgotten; explicit Mind(const std::vector<uint8_t>* f) { nn::Net::forgotten = f; } ~Mind() { nn::Net::forgotten = before; } } mind(forgot);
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
		net->forward(q.s, q.opts, cache); asked = &q;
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
