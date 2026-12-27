// Claude's player: look-ahead without the learned network, judging positions with knowledge written by Claude
// (the second computer, next to the self-play learner; see docs/agents.md "Claude's computer").
//
// The look-ahead is the search player's (runner/search.h): every important option is tried in copies of the game,
// played on by the rule-based player, and the position reached is scored. What differs is the score: instead of the
// network's guess, claude_value() weighs what a strong player looks at.
#pragma once
#include <cmath>
#include "agent.h"

namespace ygosim {

struct ClaudeConfig {
	double lp = 1.0;          // life points (square-root scale: the last 2000 matter most)
	double cards = 0.55;      // card advantage, per card of quality 1
	double board = 0.35;      // who rules the field: strongest attacker against the opponent's monsters
	double lethal = 2.5;      // the player whose turn starts can win right away
	double tempo = 0.15;      // having the turn
	double scale = 1.0;       // overall sharpness of the score
};
inline ClaudeConfig g_claude;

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
		worth[side] += 1.0 * count_cards(duel, p, LOCATION_HAND);
		worth[side] += 0.8 * count_cards(duel, p, LOCATION_SZONE);   // set traps, continuous cards, field spells
		int deck = count_cards(duel, p, LOCATION_DECK);
		if (deck < 6) worth[side] -= (6 - deck) * 0.6;                // running out of cards
	}
	s += k.cards * (worth[0] - worth[1]);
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
	s += mine ? k.tempo : -k.tempo;
	return 1.0 / (1.0 + std::exp(-k.scale * s));
}

} // namespace ygosim
