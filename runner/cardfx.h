// Reading cards: what every effect of a card does, taken automatically from the card's own script (vendor/scripts, the same text the
// engine runs), so that the network can play cards it has never seen. No card is described by hand. The browser runs this same code
// on the same scripts, so both see the same.
//
//   card_fx(code)    the card's effects, each as FX numbers: what it does (search, destroy, Special Summon...), its kind (ignition, trigger,
//                    quick, continuous...), when, from where, how often, its cost, which places it takes cards from; plus the cards it
//                    names (archetype, type, attribute, level...), as a filter that can be counted in the deck, hand or GY
//   fx_row(...)      which effect an option or a chain link is, as a row of g_fx_rows (0 = none / unknown)
#pragma once
#include "common.h"
#include <array>

namespace ygosim {
namespace fx {
constexpr int FX = 80;
// what it does 0-22 | kind 23-30 | when 31-40 | lasting effect 41-48 | from where 49-54 | how often 55-57 | cost 58-65 | takes cards from 66-71 |
// the opponent's cards 72-74 | targets, damage step, names cards, names an archetype, usable in the opponent's turn 75-79
static const char* const CAT[23] = {"SEARCH", "TOHAND", "DESTROY", "SPECIAL_SUMMON", "REMOVE", "DRAW", "NEGATE", "DISABLE", "TOGRAVE", "DECKDES", "TODECK", "ATKCHANGE", "POSITION", "SET",
	"DAMAGE", "RECOVER", "CONTROL", "EQUIP", "TOKEN", "HANDES", "COUNTER", "LVCHANGE", "FUSION_SUMMON"};

struct Filter {            // cards an effect names
	std::vector<uint32_t> sets, codes; uint64_t race = 0; uint32_t attribute = 0, type = 0; int lv_min = 0, lv_max = 99, atk_max = 1 << 30; uint32_t not_code = 0;
	bool operator==(const Filter& o) const { return sets == o.sets && codes == o.codes && race == o.race && attribute == o.attribute && type == o.type && lv_min == o.lv_min && lv_max == o.lv_max && atk_max == o.atk_max && not_code == o.not_code; }
	bool any() const { return !sets.empty() || !codes.empty() || race || attribute || lv_min > 0 || lv_max < 99 || atk_max < (1 << 30); }
};
struct Fx { std::array<float, FX> f{}; int desc = -1; uint32_t range = 0; bool activate = false, proc = false, event = false; std::vector<Filter> names; int row = 0; };
struct CardFx {
	uint32_t id = 0;                     // number in the tables of relate()
	std::vector<Fx> e;
	std::array<float, 10> summon{};      // summoning: needs its own procedure, can't be revived, Xyz level and count, needs a Tuner, materials named, ritual, pendulum scales...
	std::vector<Filter> names;           // everything its effects and materials name
};
inline std::string (*g_script_source)(const std::string& name) = nullptr;   // the text of a script ("c123.lua"), "" if there is none
inline std::unordered_map<uint32_t, CardFx> g_cards_fx;
inline std::vector<std::array<float, FX>> g_fx_rows{std::array<float, FX>{}};
inline std::vector<std::pair<uint32_t, uint8_t>> g_fx_where{{0, 0}};         // row -> (card, number of the effect)

inline std::vector<uint32_t> g_ids{0};                                       // number -> card
#ifndef YGOSIM_WEB
inline std::string native_script(const std::string& name) {
	auto it = g_script_paths.find(name); if (it == g_script_paths.end()) return "";
	std::ifstream f(it->second, std::ios::binary); std::stringstream s; s << f.rdbuf(); return s.str();
}
inline const bool native_ready = (g_script_source = native_script, true);
#endif
inline bool word(char c) { return std::isalnum((unsigned char)c) || c == '_'; }
// ---- constants of the engine (LOCATION_DECK, RACE_DRAGON, SET_NEKROZ...), from its own files
inline const std::unordered_map<std::string, uint64_t>& constants() {
	static const std::unordered_map<std::string, uint64_t> all = [] {
		std::unordered_map<std::string, uint64_t> m;
		for (const char* file : {"constant.lua", "archetype_setcode_constants.lua"}) {
			std::istringstream in(g_script_source ? g_script_source(file) : ""); std::string l;
			while (std::getline(in, l)) {
				size_t i = 0; while (i < l.size() && word(l[i])) i++;
				if (!i) continue;
				std::string k = l.substr(0, i); while (i < l.size() && (l[i] == ' ' || l[i] == '\t')) i++;
				if (i >= l.size() || l[i] != '=') continue;
				i++; while (i < l.size() && (l[i] == ' ' || l[i] == '\t')) i++;
				if (i < l.size() && std::isdigit((unsigned char)l[i])) { m[k] = std::strtoull(l.c_str() + i, nullptr, 0); continue; }
				uint64_t v = 0; bool ok = false;                          // NAME = OTHER|ANOTHER
				while (i < l.size() && l[i] != '-') { if (!word(l[i])) { i++; continue; } size_t j = i; while (j < l.size() && word(l[j])) j++; auto it = m.find(l.substr(i, j - i)); if (it != m.end()) { v |= it->second; ok = true; } i = j; }
				if (ok) m[k] = v;
			}
		}
		return m;
	}();
	return all;
}
// value of "LOCATION_HAND|LOCATION_GRAVE", "RACE_DRAGON+RACE_WYRM", "0x10", ...: all known names together
inline uint64_t value(const std::string& s) {
	uint64_t v = 0; size_t i = 0;
	while (i < s.size()) {
		if (!word(s[i])) { i++; continue; }
		size_t j = i; while (j < s.size() && word(s[j])) j++;
		std::string w = s.substr(i, j - i); i = j;
		if (std::isdigit((unsigned char)w[0])) v |= std::strtoull(w.c_str(), nullptr, 0);
		else { auto it = constants().find(w); if (it != constants().end()) v |= it->second; }
	}
	return v;
}
inline bool has(const std::string& s, const std::string& w) {   // the whole word
	for (size_t a = s.find(w); a != std::string::npos; a = s.find(w, a + 1))
		if ((a == 0 || !word(s[a - 1])) && (a + w.size() >= s.size() || !word(s[a + w.size()]))) return true;
	return false;
}
// the arguments of the call whose "(" is at `open`, split at the top level
inline std::vector<std::string> args_at(const std::string& s, size_t open, size_t* after = nullptr) {
	std::vector<std::string> out; std::string cur; int depth = 0; char quote = 0; size_t i = open;
	for (; i < s.size(); i++) {
		char c = s[i];
		if (quote) { cur += c; if (c == quote) quote = 0; continue; }
		if (c == '"' || c == '\'') { quote = c; cur += c; continue; }
		if (c == '(' || c == '{' || c == '[') { if (depth++ > 0) cur += c; continue; }
		if (c == ')' || c == '}' || c == ']') { if (--depth == 0) break; cur += c; continue; }
		if (c == ',' && depth == 1) { out.push_back(cur); cur.clear(); continue; }
		cur += c;
	}
	if (after) *after = i;
	if (!cur.empty() || !out.empty()) out.push_back(cur);
	for (auto& a : out) { size_t b = a.find_first_not_of(" \t\n\r"), e = a.find_last_not_of(" \t\n\r"); a = b == std::string::npos ? "" : a.substr(b, e - b + 1); }
	return out;
}
template<class T> void calls(const std::string& s, const std::string& name, T&& fn) {   // fn(arguments, position)
	for (size_t a = s.find(name); a != std::string::npos; a = s.find(name, a + 1)) {
		size_t o = a + name.size(); if ((a && word(s[a - 1])) || o >= s.size() || s[o] != '(') continue;
		fn(args_at(s, o), a);
	}
}
struct Source {
	std::map<std::string, std::string> fn;      // "s.name" -> its text
	std::string all;
	explicit Source(const std::string& raw) {
		all.reserve(raw.size());
		for (size_t i = 0; i < raw.size(); i++) {   // without comments
			if (raw[i] == '-' && i + 1 < raw.size() && raw[i + 1] == '-') {
				if (raw.compare(i + 2, 2, "[[") == 0) { size_t e = raw.find("]]", i); if (e == std::string::npos) break; i = e + 1; continue; }
				while (i < raw.size() && raw[i] != '\n') i++;
			}
			if (i < raw.size() && raw[i] != '\r') all += raw[i];
		}
		std::istringstream in(all); std::string l, name, body;
		while (std::getline(in, l)) {
			if (name.empty()) {
				size_t a = l.rfind("function ", 0) == 0 ? 9 : l.rfind("local function ", 0) == 0 ? 15 : std::string::npos;
				if (a == std::string::npos) continue;
				size_t b = l.find('(', a); if (b == std::string::npos) continue;
				name = l.substr(a, b - a); body = l + "\n";
				if (l.size() > 4 && l.compare(l.size() - 4, 4, " end") == 0) { fn[name] = body; name.clear(); }
			} else { body += l + "\n"; if (l == "end") { fn[name] = body; name.clear(); } }
		}
	}
	// `text` with the functions it mentions (and those they mention), each once
	std::string with(const std::string& text, int depth = 3) const {
		std::string out = text; std::set<std::string> seen; size_t from = 0;
		for (int d = 0; d < depth; d++) {
			std::string add;
			for (size_t a = out.find("s.", from); a != std::string::npos; a = out.find("s.", a + 1)) {
				if (a && word(out[a - 1])) continue;
				size_t b = a + 2; while (b < out.size() && word(out[b])) b++;
				std::string n = out.substr(a, b - a); auto it = fn.find(n);
				if (it != fn.end() && n != "s.initial_effect" && seen.insert(n).second) add += "\n" + it->second;
			}
			from = out.size(); if (add.empty()) break;
			out += add;
		}
		return out;
	}
};
inline void read_filter(const std::string& t, uint32_t self, Filter& f) {
	auto no = [&](size_t at) { size_t b = t.rfind("not ", at); return b != std::string::npos && at - b < 7; };   // "not c:IsRace(..)"
	auto each = [&](const char* is, auto&& fn) {
		std::string m = is;
		for (size_t a = t.find(m); a != std::string::npos; a = t.find(m, a + 1)) {
			size_t o = a + m.size(); if ((a && word(t[a - 1])) || (o < t.size() && word(t[o]))) continue;
			if (o < t.size() && t[o] == '(') { auto v = args_at(t, o); if (!v.empty()) fn(v[0], no(a)); }
			else if (o < t.size() && t[o] == ',') { size_t e = o + 1; int d = 0; while (e < t.size() && (d > 0 || (t[e] != ',' && t[e] != ')' && t[e] != '\n'))) { d += t[e] == '{' || t[e] == '('; d -= t[e] == '}' || t[e] == ')'; e++; } fn(t.substr(o + 1, e - o - 1), false); }   // Card.IsRace,RACE_DRAGON
		}
	};
	auto sets = [&](const std::string& v, bool n) { if (n) return; size_t i = 0; while (i < v.size()) { if (!word(v[i])) { i++; continue; } size_t j = i; while (j < v.size() && word(v[j])) j++; uint64_t x = value(v.substr(i, j - i)); if (x) f.sets.push_back((uint32_t)x); i = j; } };
	each("IsSetCard", sets); each("IsOriginalSetCard", sets); each("IsFusionSetCard", sets);
	each("IsRace", [&](const std::string& v, bool n) { if (!n) f.race |= value(v); });
	each("IsAttribute", [&](const std::string& v, bool n) { if (!n) f.attribute |= (uint32_t)value(v); });
	each("IsCode", [&](const std::string& v, bool n) { if (n) { if (v == "id") f.not_code = self; return; } uint64_t x = v == "id" ? self : value(v); if (x > 100) f.codes.push_back((uint32_t)x); });
	each("IsLevel", [&](const std::string& v, bool n) { int x = std::atoi(v.c_str()); if (!n && x > 0) f.lv_min = f.lv_max = x; });
	each("IsLevelBelow", [&](const std::string& v, bool n) { int x = std::atoi(v.c_str()); if (!n && x > 0) f.lv_max = x; });
	each("IsLevelAbove", [&](const std::string& v, bool n) { int x = std::atoi(v.c_str()); if (!n && x > 0) f.lv_min = x; });
	each("IsAttackBelow", [&](const std::string& v, bool n) { int x = std::atoi(v.c_str()); if (!n && x > 0) f.atk_max = x; });
	each("IsType", [&](const std::string& v, bool n) { if (!n) f.type |= (uint32_t)value(v); });
	if (has(t, "IsMonster")) f.type |= TYPE_MONSTER;
	if (has(t, "IsSpell")) f.type |= TYPE_SPELL;
	if (has(t, "IsTrap")) f.type |= TYPE_TRAP;
	if (has(t, "IsSpellTrap")) f.type |= TYPE_SPELL | TYPE_TRAP;
}
inline bool same_set(uint16_t card, uint32_t wanted) { return (card & 0xfff) == (wanted & 0xfff) && (card & wanted & 0xf000) == (wanted & 0xf000); }
inline bool matches(const Filter& f, uint32_t code) {
	const Card* c = card_info(code); if (!c || code == f.not_code) return false;
	if (!f.codes.empty() && std::find(f.codes.begin(), f.codes.end(), code) != f.codes.end()) return true;
	if (!f.codes.empty() && f.sets.empty() && !f.race && !f.attribute) return false;
	if (!f.sets.empty()) { bool ok = false; for (uint16_t s : c->setcodes) if (s) for (uint32_t w : f.sets) ok |= same_set(s, w); if (!ok) return false; }
	if (f.race && !(c->data.race & f.race)) return false;
	if (f.attribute && !(c->data.attribute & f.attribute)) return false;
	if (f.type && !(c->data.type & f.type)) return false;
	if (f.lv_min > 0 || f.lv_max < 99) { int l = (int)(c->data.level & 0xff); if (!(c->data.type & TYPE_MONSTER) || (c->data.type & TYPE_XYZ) || l < f.lv_min || l > f.lv_max) return false; }
	if (f.atk_max < (1 << 30) && (!(c->data.type & TYPE_MONSTER) || c->data.attack > f.atk_max)) return false;
	return true;
}
inline bool matches(const std::vector<Filter>& v, uint32_t code) { for (auto& f : v) if (matches(f, code)) return true; return false; }
inline bool same_archetype(const Card* a, const Card* b) {
	if (!a || !b) return false;
	for (uint16_t x : a->setcodes) if (x) for (uint16_t y : b->setcodes) if (y && (x & 0xfff) == (y & 0xfff)) return true;
	return false;
}

inline CardFx read_card(uint32_t code, const std::string& raw) {
	CardFx out; if (raw.empty()) return out;
	Source src(raw);
	auto it = src.fn.find("s.initial_effect"); if (it == src.fn.end()) return out;
	const std::string& init = it->second;
	struct Raw { std::map<std::string, std::string> set; bool registered = false; };
	std::map<std::string, Raw> var; std::vector<Raw> done;
	// ---- the effects, line by line: local e1=Effect.CreateEffect(c), e1:SetType(...), local e2=e1:Clone(), c:RegisterEffect(e1)
	for (size_t i = 0; i < init.size(); i++) {
		if (!word(init[i]) || (i && word(init[i - 1]))) continue;
		size_t j = i; while (j < init.size() && word(init[j])) j++;
		std::string w = init.substr(i, j - i);
		if (j < init.size() && init[j] == '=' && init[j + 1] != '=') {
			size_t e = init.find('\n', j); std::string rhs = init.substr(j + 1, e - j - 1);
			if (rhs.rfind("Effect.CreateEffect", 0) == 0) var[w] = Raw();
			else if (rhs.find(":Clone()") != std::string::npos) { std::string o = rhs.substr(0, rhs.find(":Clone()")); if (var.count(o)) { var[w] = var[o]; } }
			else if (rhs.rfind("Fusion.CreateSummonEff", 0) == 0 || rhs.rfind("Ritual.CreateProc", 0) == 0) { var[w] = Raw(); var[w].set["Category"] = "CATEGORY_SPECIAL_SUMMON+CATEGORY_FUSION_SUMMON"; var[w].set["Type"] = "EFFECT_TYPE_ACTIVATE"; var[w].set["Target"] = rhs; }
			i = j; continue;
		}
		if (j < init.size() && init[j] == ':' && var.count(w) && init.compare(j + 1, 3, "Set") == 0) {
			size_t k = j + 4; while (k < init.size() && word(init[k])) k++;
			if (k < init.size() && init[k] == '(') { size_t end = k; auto a = args_at(init, k, &end); std::string v; for (auto& x : a) v += (v.empty() ? "" : ",") + x; var[w].set[init.substr(j + 4, k - j - 4)] = v; i = end; continue; }
		}
		if (w == "RegisterEffect" && j < init.size() && init[j] == '(') { auto a = args_at(init, j); if (!a.empty() && var.count(a[0])) done.push_back(var[a[0]]); }
		i = j - 1;
	}
	calls(init, "Fusion.RegisterSummonEff", [&](const std::vector<std::string>& a, size_t) { Raw r; r.set["Category"] = "CATEGORY_SPECIAL_SUMMON+CATEGORY_FUSION_SUMMON"; r.set["Type"] = "EFFECT_TYPE_ACTIVATE"; for (auto& x : a) r.set["Target"] += x + ","; done.push_back(r); });
	for (const char* p : {"Ritual.AddProcGreater", "Ritual.AddProcEqual", "Ritual.AddProcGreaterCode", "Ritual.AddProcEqualCode", "Ritual.AddWholeLevelTribute"})
		calls(init, p, [&](const std::vector<std::string>& a, size_t) { Raw r; r.set["Category"] = "CATEGORY_SPECIAL_SUMMON+CATEGORY_FUSION_SUMMON"; r.set["Type"] = "EFFECT_TYPE_ACTIVATE"; for (auto& x : a) r.set["Target"] += x + ","; done.push_back(r); });
	auto add_name = [&](std::vector<Filter>& v, const std::string& text) { Filter f; read_filter(text, code, f); if (f.any() && std::find(v.begin(), v.end(), f) == v.end()) v.push_back(f); };
	for (auto& r : done) {
		auto g = [&](const char* k) -> std::string { auto q = r.set.find(k); return q == r.set.end() ? "" : q->second; };
		Fx e; auto& f = e.f;
		const std::string type = g("Type"), cat = g("Category"), when = g("Code"), range = g("Range"), prop = g("Property"), lim = g("CountLimit");
		const std::string does = src.with(g("Target") + "\n" + g("Operation")), cost = src.with(g("Cost"), 1);
		const bool event = when.rfind("EVENT", 0) == 0 || type.find("ACTIVATE") != std::string::npos || type.find("IGNITION") != std::string::npos;
		e.activate = has(type, "EFFECT_TYPE_ACTIVATE"); e.event = event; e.proc = has(when, "EFFECT_SPSUMMON_PROC") || has(when, "EFFECT_SUMMON_PROC");
		std::string cats = cat;
		calls(does, "Duel.SetOperationInfo", [&](const std::vector<std::string>& a, size_t) { if (a.size() > 1) cats += "+" + a[1]; });
		for (int k = 0; k < 23; k++) f[k] = has(cats, std::string("CATEGORY_") + CAT[k]);
		if (event) {   // what it does, also when the script doesn't say it in its category
			static const std::pair<const char*, int> DO[] = {{"Duel.Destroy", 2}, {"Duel.SpecialSummon", 3}, {"Duel.SpecialSummonStep", 3}, {"Duel.Remove", 4}, {"Duel.Draw", 5}, {"Duel.NegateActivation", 6}, {"Duel.NegateSummon", 6}, {"Duel.NegateEffect", 7},
				{"Duel.SendtoHand", 1}, {"Duel.SendtoGrave", 8}, {"Duel.DiscardDeck", 9}, {"Duel.SendtoDeck", 10}, {"Duel.ChangePosition", 12}, {"Duel.SSet", 13}, {"Duel.Damage", 14}, {"Duel.Recover", 15}, {"Duel.GetControl", 16}, {"Duel.Equip", 17}, {"Duel.CreateToken", 18}, {"Duel.DiscardHand", 19}};
			for (auto& [n, k] : DO) if (does.find(std::string(n) + "(") != std::string::npos) f[(size_t)k] = 1;
			if (has(cats, "CATEGORY_DEFCHANGE") || has(does, "EFFECT_UPDATE_ATTACK") || has(does, "EFFECT_SET_ATTACK_FINAL")) f[11] = 1;
			if (has(cats, "CATEGORY_DISABLE_SUMMON")) f[6] = 1;
			if (has(does, "EFFECT_DISABLE")) f[7] = 1;
		}
		f[23] = e.activate; f[24] = has(type, "EFFECT_TYPE_IGNITION"); f[25] = has(type, "EFFECT_TYPE_TRIGGER_O"); f[26] = has(type, "EFFECT_TYPE_TRIGGER_F");
		f[27] = has(type, "EFFECT_TYPE_QUICK_O") || has(type, "EFFECT_TYPE_QUICK_F"); f[28] = has(type, "EFFECT_TYPE_CONTINUOUS"); f[29] = !event; f[30] = has(type, "EFFECT_TYPE_FLIP");
		f[31] = has(when, "EVENT_SUMMON_SUCCESS") || has(when, "EVENT_FLIP_SUMMON_SUCCESS"); f[32] = has(when, "EVENT_SPSUMMON_SUCCESS"); f[33] = has(when, "EVENT_TO_GRAVE") || has(when, "EVENT_DISCARD"); f[34] = has(when, "EVENT_DESTROYED") || has(when, "EVENT_BATTLE_DESTROYED");
		f[35] = has(when, "EVENT_CHAINING"); f[36] = has(when, "EVENT_ATTACK_ANNOUNCE") || has(when, "EVENT_BE_BATTLE_TARGET") || has(when, "EVENT_BATTLE_START") || has(when, "EVENT_PRE_DAMAGE_CALCULATE"); f[37] = has(when, "PHASE_END"); f[38] = has(when, "PHASE_STANDBY");
		f[39] = has(when, "EVENT_LEAVE_FIELD") || has(when, "EVENT_REMOVE") || has(when, "EVENT_RELEASE") || has(when, "EVENT_BE_MATERIAL"); f[40] = has(when, "EVENT_BATTLE_DESTROYING") || has(when, "EVENT_BATTLE_DAMAGE") || has(when, "EVENT_BATTLED");
		// the lasting effect itself, or the ones it starts when it resolves (Abyss Dweller: no effects in the GY this turn)
		auto pre = [&](const char* p) { return when.rfind(p, 0) == 0 || (event && !has(type, "EFFECT_TYPE_CONTINUOUS") && does.find(std::string("SetCode(") + p) != std::string::npos); };
		f[41] = pre("EFFECT_UPDATE_ATTACK") || pre("EFFECT_SET_ATTACK") || pre("EFFECT_SET_BASE_ATTACK") || pre("EFFECT_UPDATE_DEFENSE"); f[42] = pre("EFFECT_CANNOT_ATTACK") || pre("EFFECT_CANNOT_BP") || pre("EFFECT_MUST_ATTACK"); f[43] = pre("EFFECT_DISABLE") || pre("EFFECT_CANNOT_ACTIVATE") || pre("EFFECT_CANNOT_TRIGGER");
		f[44] = pre("EFFECT_CANNOT_SPECIAL_SUMMON") || pre("EFFECT_CANNOT_SUMMON"); f[45] = pre("EFFECT_IMMUNE") || pre("EFFECT_INDESTRUCTABLE") || pre("EFFECT_DESTROY_REPLACE") || pre("EFFECT_CANNOT_BE_EFFECT_TARGET"); f[46] = e.proc; f[47] = pre("EFFECT_SELF_DESTROY") || pre("EFFECT_SPSUMMON_COST"); f[48] = pre("EFFECT_EXTRA") || pre("EFFECT_PIERCE") || pre("EFFECT_DIRECT_ATTACK");
		e.range = (uint32_t)value(range); if (e.activate) e.range |= LOCATION_HAND | LOCATION_SZONE;
		f[49] = !!(e.range & LOCATION_HAND); f[50] = !!(e.range & LOCATION_MZONE); f[51] = !!(e.range & LOCATION_SZONE) || has(range, "LOCATION_FZONE"); f[52] = !!(e.range & LOCATION_GRAVE); f[53] = !!(e.range & LOCATION_REMOVED); f[54] = has(range, "LOCATION_PZONE");
		if (has(range, "LOCATION_FZONE") || has(range, "LOCATION_PZONE")) e.range |= LOCATION_SZONE;
		f[55] = !lim.empty(); f[56] = has(lim, "id"); f[57] = lim.find("OATH") != std::string::npos;
		auto pay = [&](std::initializer_list<const char*> w) { for (const char* x : w) if (cost.find(x) != std::string::npos) return 1.0f; return 0.0f; };
		f[58] = pay({"SelfTribute", "Release(e:GetHandler()", "Release(c,"}); f[59] = f[58] ? 0 : pay({"ReleaseGroup", "Duel.Release", "Cost.Tribute"}); f[60] = pay({"SelfDiscard"}); f[61] = f[60] ? 0 : pay({"DiscardHand", "REASON_DISCARD", "Cost.Discard"});
		f[62] = pay({"SelfBanish", "Duel.Remove("}); f[63] = pay({"PayLP"}); f[64] = pay({"DetachFromSelf", "RemoveOverlayCard"}); f[65] = pay({"SelfToGrave", "SendtoGrave", "DiscardDeck", "SendtoDeck", "SendtoHand"});
		uint64_t own = 0, opp = 0; bool mons_opp = false;
		auto place = [&](const char* call, size_t at) { calls(does, call, [&](const std::vector<std::string>& a, size_t) {
			if (a.size() < at + 2) return;
			own |= value(a[at]); opp |= value(a[at + 1]); mons_opp |= !!(value(a[at + 1]) & LOCATION_MZONE);
			std::string flt = a[at - (at >= 3 ? 2 : 2)]; std::string text = flt.rfind("s.", 0) == 0 ? src.with(flt, 2) : flt;
			if (flt.rfind("Card.Is", 0) == 0 || flt.rfind("aux.", 0) == 0) { text = flt; if (a.back() != flt) text += "," + a.back(); }
			add_name(e.names, text); }); };
		place("Duel.SelectMatchingCard", 3); place("Duel.SelectTarget", 3); place("Duel.IsExistingMatchingCard", 2); place("Duel.IsExistingTarget", 2); place("Duel.GetMatchingGroup", 2);
		calls(does, "Duel.SetOperationInfo", [&](const std::vector<std::string>& a, size_t) { if (a.size() > 5) { uint64_t v = value(a[5]); if (a[4] == "1-tp") opp |= v; else own |= v; } });
		if (g("Target").find("Ritual.") != std::string::npos || !r.set.count("Operation")) { std::string t = src.with(g("Target"), 1); if (event) add_name(e.names, t); own |= value(t) & (LOCATION_EXTRA | LOCATION_GRAVE | LOCATION_DECK); }
		f[66] = !!(own & LOCATION_DECK); f[67] = !!(own & LOCATION_HAND); f[68] = !!(own & LOCATION_GRAVE); f[69] = !!(own & LOCATION_REMOVED); f[70] = !!(own & LOCATION_ONFIELD); f[71] = !!(own & LOCATION_EXTRA);
		f[72] = mons_opp; f[73] = !!(opp & LOCATION_SZONE); f[74] = !!(opp & (LOCATION_HAND | LOCATION_GRAVE | LOCATION_DECK));
		if (e.names.size() > 4) e.names.resize(4);
		f[75] = has(prop, "EFFECT_FLAG_CARD_TARGET"); f[76] = has(prop, "EFFECT_FLAG_DAMAGE_STEP") || has(prop, "EFFECT_FLAG_DAMAGE_CAL"); f[77] = !e.names.empty(); for (auto& n : e.names) if (!n.sets.empty()) f[78] = 1;
		f[79] = f[27] || (e.activate && has(when, "EVENT_FREE_CHAIN") && [&] { const Card* c = card_info(code); return c && (c->data.type & (TYPE_TRAP | TYPE_QUICKPLAY)); }());
		size_t d = g("Description").find("aux.Stringid(id,"); if (d != std::string::npos) e.desc = std::atoi(g("Description").c_str() + d + 16);
		if (when.rfind("EFFECT_SPSUMMON_CONDITION", 0) == 0) { out.summon[0] = 1; continue; }     // not an effect: can only be Summoned its own way
		for (auto& n : e.names) if (std::find(out.names.begin(), out.names.end(), n) == out.names.end()) out.names.push_back(n);
		out.e.push_back(std::move(e));
		if (out.e.size() >= 16) break;
	}
	// ---- summoning
	auto& s = out.summon;
	s[1] = init.find("EnableReviveLimit") != std::string::npos;
	calls(init, "Xyz.AddProcedure", [&](const std::vector<std::string>& a, size_t) { if (a.size() > 3) { s[2] = (float)std::atoi(a[2].c_str()) / 8.0f; s[3] = (float)std::atoi(a[3].c_str()) / 3.0f; std::string t = src.with(a[1], 1); size_t k = out.names.size(); add_name(out.names, t); s[5] = out.names.size() > k; } });
	calls(init, "Synchro.AddProcedure", [&](const std::vector<std::string>& a, size_t) { s[4] = 1; std::string t; for (size_t i = 1; i < a.size(); i++) t += src.with(a[i], 1) + "\n"; size_t k = out.names.size(); add_name(out.names, t); s[5] = out.names.size() > k; });
	for (const char* p : {"Fusion.AddProcMix", "Fusion.AddProcMixN", "Fusion.AddProcMixRep", "Fusion.AddProcCode2", "Fusion.AddProcCodeFun", "Fusion.AddProcFun2"})
		calls(init, p, [&](const std::vector<std::string>& a, size_t) { s[6] = 1; for (size_t i = 1; i < a.size(); i++) { uint64_t v = value(a[i]); if (v > 1000 && a[i].find_first_not_of("0123456789") == std::string::npos) { Filter f; f.codes.push_back((uint32_t)v); out.names.push_back(f); s[5] = 1; } else { size_t k = out.names.size(); add_name(out.names, src.with(a[i], 1)); if (out.names.size() > k) s[5] = 1; } } });
	s[7] = init.find("Pendulum.AddProcedure") != std::string::npos;
	for (auto& e : out.e) if (e.proc) s[8] = 1;
	s[9] = std::min<size_t>(out.e.size(), 5) / 5.0f;
	if (out.names.size() > 8) out.names.resize(8);
	return out;
}
// Reads a card's script once (load time: not thread safe). Alternate artworks have no script of their own: `code` is the original.
inline const CardFx& load(uint32_t code) {
	auto it = g_cards_fx.find(code); if (it != g_cards_fx.end()) return it->second;
	CardFx c = read_card(code, g_script_source ? g_script_source("c" + std::to_string(code) + ".lua") : "");
	c.id = (uint32_t)g_ids.size(); g_ids.push_back(code);
	for (size_t i = 0; i < c.e.size(); i++) { c.e[i].row = (int)g_fx_rows.size(); g_fx_rows.push_back(c.e[i].f); g_fx_where.push_back({code, (uint8_t)i}); }
	return g_cards_fx.emplace(code, std::move(c)).first->second;
}
inline const CardFx* find(uint32_t code) { auto it = g_cards_fx.find(code); return it == g_cards_fx.end() ? nullptr : &it->second; }
inline uint32_t id(uint32_t code) { auto* c = find(code); return c ? c->id : 0; }
// Which cards belong together, for all cards read so far: same archetype; named by the card; named by the effect (row). Made after loading.
inline std::vector<uint8_t> g_same, g_names, g_row_names; inline size_t g_n = 0, g_n_rows = 0;
inline void relate() {
	const size_t N = g_ids.size(); if (N == g_n && g_fx_rows.size() == g_n_rows) return;
	std::vector<const Card*> info(N); for (size_t i = 1; i < N; i++) info[i] = card_info(g_ids[i]);
	g_same.assign(N * N, 0); g_names.assign(N * N, 0); g_row_names.assign(g_fx_rows.size() * N, 0);
	for (size_t i = 1; i < N; i++) {
		const CardFx* c = find(g_ids[i]);
		for (size_t j = 1; j < N; j++) g_same[i * N + j] = same_archetype(info[i], info[j]);
		for (auto& f : c->names) for (size_t j = 1; j < N; j++) if (!g_names[i * N + j]) g_names[i * N + j] = matches(f, g_ids[j]);
		for (auto& e : c->e) for (auto& f : e.names) for (size_t j = 1; j < N; j++) if (matches(f, g_ids[j])) g_row_names[(size_t)e.row * N + j] = 1;
	}
	g_n = N; g_n_rows = g_fx_rows.size();
}
inline bool same(uint32_t i, uint32_t j) { return i < g_n && j < g_n && g_same[i * g_n + j]; }
inline bool names(uint32_t i, uint32_t j) { return i < g_n && j < g_n && g_names[i * g_n + j]; }
inline bool effect_names(uint32_t row, uint32_t j) { return row < g_n_rows && j < g_n && g_row_names[row * g_n + j]; }
// Which effect is meant: the engine gives the effect's own text (card << 20 | number) when it has one; else the first that fits the place.
inline const Fx* which(uint32_t code, uint64_t desc, uint32_t loc, bool main_phase, bool summon) {
	const CardFx* c = find(code); if (!c) return nullptr;
	if (summon) { for (auto& e : c->e) if (e.proc) return &e; return nullptr; }
	if ((desc >> 20) == code) { int k = (int)(desc & 0xfffff); const Fx* any = nullptr; for (auto& e : c->e) if (e.desc == k && e.event) { if (!any) any = &e; if (!loc || !e.range || (e.range & loc)) return &e; } if (any) return any; }
	const Fx* any = nullptr;
	for (auto& e : c->e) {
		if (!e.event || e.f[28]) continue;                                   // lasting and engine-side effects are never chosen
		if (loc && e.range && !(e.range & loc)) continue;
		if (main_phase ? (e.f[24] || e.activate || e.f[27]) : (e.f[24] == 0)) return &e;
		if (!any) any = &e;
	}
	return any;
}
} // namespace fx
} // namespace ygosim
