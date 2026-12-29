// Claude's player: look-ahead without the learned network, judging positions with knowledge written by Claude
// (the second computer, next to the self-play learner; see docs/agents.md "Claude's computer").
//
// The look-ahead is the search player's (runner/search.h): every important option is tried in copies of the game,
// played on by the rule-based player, and the position reached is scored. What differs is the score: instead of the
// network's guess, claude_value() weighs what a strong player looks at.
#pragma once
#include <algorithm>
#include <cmath>
#include <string>
#include <map>
#include <cstdio>
#include "agent.h"

namespace ygosim {

struct ClaudeConfig {
	int horizon = 0;          // look-ahead to the end of its own turn (the rules play the opponent badly; as strong as 1, twice as fast)
	double lp = 1.0;          // life points (square-root scale: the last 2000 matter most)
	double cards = 0.55;      // card advantage, per card of quality 1
	double board = 0.35;      // who rules the field: strongest attacker against the opponent's monsters
	double lethal = 2.5;      // the player whose turn starts can win right away
	double tempo = 0.15;      // having the turn
	double scale = 1.0;       // overall sharpness of the score
	// second version (27 Dec; measured: with horizon 0, 22.1% against the network alone, vs 19.9% for the first version)
	double damage = 1.0;      // damage the player whose turn starts can deal next (per 8000)
	double grave = 0.05;       // cards in the graveyard: a resource for many decks (per card)
	double hand_turn = 0.2;   // cards in hand of the player whose turn starts are worth this much more
	// "lp=1,cards=0.5,..." (learn --claude-w): set weights for measuring
	void set(const std::string& spec) {
		size_t i = 0;
		while (i < spec.size()) {
			size_t e = spec.find(',', i); if (e == std::string::npos) e = spec.size();
			std::string kv = spec.substr(i, e - i); size_t q = kv.find('=');
			if (q != std::string::npos) {
				std::string k = kv.substr(0, q); double v = std::atof(kv.c_str() + q + 1);
				if (k == "lp") lp = v; else if (k == "cards") cards = v; else if (k == "board") board = v; else if (k == "lethal") lethal = v;
				else if (k == "tempo") tempo = v; else if (k == "scale") scale = v; else if (k == "damage") damage = v; else if (k == "grave") grave = v;
				else if (k == "hand_turn") hand_turn = v;
			}
			i = e + 1;
		}
	}
};
inline ClaudeConfig g_claude;

// Claude's game plans (site/claude-plans.json): for the cards of its decks, what a card is worth beyond the usual count, by where
// it is (hand, field, graveyard, banished, set in the Spell & Trap Zone), and whether its options are always tried.
// Example: an Infernoid deck wants Infernoids and Lightsworn in the graveyard (fuel for its summons).
struct PlanCard { double hand = 0, field = 0, grave = 0, banished = 0, set = 0; bool keep = false; };
inline std::map<uint32_t, PlanCard> g_plan;
inline double g_plan_weight = 1.0;   // for measuring: 0 = no plan
inline bool claude_keep(uint32_t code) { auto it = g_plan.find(code); return it != g_plan.end() && it->second.keep; }
// One card per line: "code hand field grave banished set keep"
inline void claude_plan_line(const std::string& line) {
	PlanCard c; unsigned long code = 0; int keep = 0;
	if (std::sscanf(line.c_str(), "%lu %lf %lf %lf %lf %lf %d", &code, &c.hand, &c.field, &c.grave, &c.banished, &c.set, &keep) >= 6) { c.keep = keep != 0; g_plan[(uint32_t)code] = c; }
}
inline double claude_plan_score(OCG_Duel duel, uint8_t p) {
	if (g_plan.empty()) return 0;
	double s = 0;
	auto add = [&](uint32_t loc, double PlanCard::*f) { for (uint32_t c : query_codes(duel, p, loc)) { auto it = g_plan.find(c); if (it != g_plan.end()) s += it->second.*f; } };
	add(LOCATION_HAND, &PlanCard::hand); add(LOCATION_MZONE, &PlanCard::field); add(LOCATION_GRAVE, &PlanCard::grave);
	add(LOCATION_REMOVED, &PlanCard::banished); add(LOCATION_SZONE, &PlanCard::set);
	return s;
}

// What one card is worth where it is. Monsters: by strength and by what they cost to make.
inline double claude_monster_worth(const FieldCard& m) {
	if (!m.present) return 0;
	const Card* c = card_info(m.code);
	if (!(m.pos & POS_FACEUP)) return 0.85;                       // face-down: unknown, often a flip effect or a wall
	double w = 0.45 + std::max(0, m.atk) / 3000.0;                // a 1500 monster ~0.95, a 3000 one ~1.45
	if (c) {
		uint32_t t = c->data.type;
		if (t & (TYPE_XYZ | TYPE_SYNCHRO | TYPE_FUSION | TYPE_RITUAL)) w += 0.3;  // made from several cards, usually strong effects
		if (t & TYPE_EFFECT) w += 0.15;
		if (t & TYPE_NORMAL) w -= 0.1;
	}
	w += 0.15 * std::min(m.mats, 3);                              // Xyz materials: uses of its effect
	if (m.pos & POS_DEFENSE) w = std::max(w - 0.1, 0.5 + std::max(0, m.def) / 4000.0);
	return w;
}

// Score of a position for `me`, between 0 (lost) and 1 (won).
inline double claude_value(OCG_Duel duel, const GameView& view, uint8_t me, const int lp_in[2]) {
	const ClaudeConfig& k = g_claude;
	int lp[2] = {std::max(lp_in[0], 0), std::max(lp_in[1], 0)};
	if (lp[me] <= 0) return 0.0;
	if (lp[1 - me] <= 0) return 1.0;
	double s = 0;
	// life points
	s += k.lp * (std::sqrt((double)lp[me]) - std::sqrt((double)lp[1 - me])) / std::sqrt(8000.0) * 2.0;
	// cards and their quality
	std::vector<FieldCard> mon[2] = {query_monsters(duel, me), query_monsters(duel, (uint8_t)(1 - me))};
	double worth[2] = {0, 0};
	for (int side = 0; side < 2; side++) {
		uint8_t p = side == 0 ? me : (uint8_t)(1 - me);
		for (auto& m : mon[side]) worth[side] += claude_monster_worth(m);
		worth[side] += (1.0 + ((view.turn_player == p) ? k.hand_turn : 0.0)) * count_cards(duel, p, LOCATION_HAND);
		worth[side] += k.grave * count_cards(duel, p, LOCATION_GRAVE);
		worth[side] += 0.8 * count_cards(duel, p, LOCATION_SZONE);   // set traps, continuous cards, field spells
		int deck = count_cards(duel, p, LOCATION_DECK);
		if (deck < 6) worth[side] -= (6 - deck) * 0.6;                // running out of cards
	}
	s += k.cards * (worth[0] - worth[1]);
	s += k.cards * g_plan_weight * claude_plan_score(duel, me);   // its own game plan (the opponent's is unknown)
	// the field: strongest attacker of each side against the other's monsters
	auto best_atk = [](const std::vector<FieldCard>& v) { int b = 0; for (auto& m : v) if (m.present && (m.pos & POS_FACEUP) && (m.pos & POS_ATTACK)) b = std::max(b, m.atk); return b; };
	auto can_beat = [](const std::vector<FieldCard>& v, int atk) {  // monsters an attacker of this ATK runs over
		int n = 0;
		for (auto& m : v) {
			if (!m.present) continue;
			int stat = !(m.pos & POS_FACEUP) ? 1500 : (m.pos & POS_DEFENSE) ? m.def : m.atk;
			if (atk > stat) n++;
		}
		return n;
	};
	int a0 = best_atk(mon[0]), a1 = best_atk(mon[1]);
	s += k.board * ((can_beat(mon[1], a0) - can_beat(mon[0], a1)) * 0.5 + (a0 - a1) / 2500.0);
	// lethal: the player whose turn starts, an empty field opposite and enough attack
	auto attack_total = [](const std::vector<FieldCard>& v) { int t = 0; for (auto& m : v) if (m.present && (m.pos & POS_FACEUP)) t += std::max(0, m.atk); return t; };
	auto empty = [](const std::vector<FieldCard>& v) { for (auto& m : v) if (m.present) return false; return true; };
	bool mine = view.turn_player == me;
	int sw[2] = {count_cards(duel, me, LOCATION_SZONE), count_cards(duel, (uint8_t)(1 - me), LOCATION_SZONE)};
	if (mine && empty(mon[1]) && attack_total(mon[0]) >= lp[1 - me]) s += k.lethal * (sw[1] == 0 ? 1.0 : 0.5);
	if (!mine && empty(mon[0]) && attack_total(mon[1]) >= lp[me]) s -= k.lethal * (sw[0] == 0 ? 1.0 : 0.5);
	// threat: what the player whose turn starts can push through (attackers above the other side's monsters, or everything into an empty field)
	if (k.damage > 0) {
		auto through = [&](const std::vector<FieldCard>& att, const std::vector<FieldCard>& def) {
			std::vector<int> a, d;
			for (auto& m : att) if (m.present && (m.pos & POS_FACEUP)) a.push_back(std::max(0, m.atk));
			for (auto& m : def) if (m.present) d.push_back(!(m.pos & POS_FACEUP) ? 1500 : (m.pos & POS_DEFENSE) ? m.def : m.atk);
			std::sort(a.rbegin(), a.rend()); std::sort(d.begin(), d.end());
			int dmg = 0; size_t j = 0;
			for (int x : a) { if (j < d.size()) { if (x > d[j]) j++; } else dmg += x; }   // the weakest blockers go first; the rest hits directly
			return dmg;
		};
		double dm = mine ? std::min(1.0, through(mon[0], mon[1]) / (double)std::max(1, lp[1 - me])) : -std::min(1.0, through(mon[1], mon[0]) / (double)std::max(1, lp[me]));
		s += k.damage * dm;
	}
	s += mine ? k.tempo : -k.tempo;
	return 1.0 / (1.0 + std::exp(-k.scale * s));
}

} // namespace ygosim
