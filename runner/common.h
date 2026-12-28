// Shared engine plumbing: card database, card scripts, deck files, byte helpers,
// and creating a duel. Used by run.cpp and web/web.cpp.
#pragma once
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#ifndef YGOSIM_WEB
#include <filesystem>
#endif
#include <fstream>
#include <map>
#include <mutex>
#include <random>
#include <set>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>
#ifndef YGOSIM_WEB
#include <sqlite3.h>
#endif
#include "ocgapi.h"
#include "ocgapi_constants.h"

namespace ygosim {

#ifndef YGOSIM_WEB
namespace fs = std::filesystem;
#endif

// ---------------------------------------------------------------- card data
struct Card {
	OCG_CardData data;
	std::vector<uint16_t> setcodes;
	std::string name;
};

inline std::map<uint32_t, Card> g_cards;
// Cards whose text forbids Special Summoning for the rest of the turn (Pot of Duality, ...): play them last.
inline std::set<uint32_t> g_locks_special;
// Cards that destroy every monster on the field (Dark Hole, ...): only worth it when the opponent loses more.
inline std::set<uint32_t> g_board_wipes;
inline std::set<uint32_t> g_searchers;   // "add ... from your Deck": a line using it may need a card not yet in hand
// Targeting effects, read from the card text: which side the card should target and where.
// aim: +1 the opponent's cards (negate, destroy, banish...), -1 your own (gains ATK, revive...), 0 unknown.
// zone: 1 monster, 2 Spell/Trap, 3 any card on the field, 4 graveyard. Same rules as scripts/cardtext.py.
// dual: the text both harms and helps (Forbidden Lance: "loses 800 ATK, but is unaffected..."): the side depends on the moment.
// summon_trigger: "If this card is (Tribute/Normal) Summoned: Target ..." without "you can" (Caius, Zaborg...):
// the summon itself forces the effect.
struct TargetInfo { int8_t aim = 0; uint8_t zone = 3; bool faceup = false; bool first = true; bool dual = false; bool summon_trigger = false; };
inline std::map<uint32_t, TargetInfo> g_targets;
// Effect names of each card (texts.str1..str16, lower case), e.g. "special summon", "destroy target".
inline std::map<uint32_t, std::vector<std::string>> g_effect_strings;
inline std::string (*g_effect_string_fallback)(uint32_t code, uint32_t idx) = nullptr; // browser build
// Name of the effect the engine offers (its description: card code << 20 | index), "" if it has none.
inline std::string effect_string(uint64_t desc) {
	uint32_t code = (uint32_t)(desc >> 20), idx = (uint32_t)(desc & 0xfffff);
	if (!code) return "";
	auto it = g_effect_strings.find(code);
	if (it != g_effect_strings.end()) return idx < it->second.size() ? it->second[idx] : "";
	return g_effect_string_fallback ? g_effect_string_fallback(code, idx) : "";
}
inline bool classify_target(const std::string& d, TargetInfo& t) {
	size_t at = d.find("target");
	if (at == std::string::npos) return false;
	t.first = d.find('.') == std::string::npos || at < d.find('.');  // the card's first sentence targets (its activation)
	{
		size_t sent = d.rfind('.', at);
		std::string lead = d.substr(sent == std::string::npos ? 0 : sent + 1, at - (sent == std::string::npos ? 0 : sent + 1));
		t.summon_trigger = lead.find("summoned") != std::string::npos && lead.find("you can") == std::string::npos;
	}
	size_t end = d.find('.', at);
	std::string clause = d.substr(at, end == std::string::npos ? std::string::npos : end - at);
	size_t semi = clause.find(';');
	std::string who = clause.substr(0, semi), what = semi == std::string::npos ? clause : clause.substr(semi);
	auto has = [](const std::string& s, const char* w) { return s.find(w) != std::string::npos; };
	bool harm = has(what, "negate") || has(what, "destroy") || has(what, "banish") || has(what, "return") || has(what, "shuffle") ||
	            has(what, "cannot attack") || has(what, "change") || has(what, "take control") || has(what, "loses") || has(what, "send");
	bool help = has(what, "gains") || has(what, "cannot be destroyed") || has(what, "unaffected") || has(what, "special summon") || has(what, "add");
	if (has(who, "either")) t.aim = 0;  // "either GY", "either player": both sides are fine
	else if (has(who, "your opponent controls") || has(who, "your opponent's") || has(who, "opponent controls")) t.aim = 1;
	else if (has(who, "you control") || has(who, "your gy") || has(who, "your graveyard") || has(who, "your banished")) t.aim = -1;
	else { t.aim = harm && !help ? 1 : help && !harm ? -1 : 0; t.dual = harm && help; }
	t.zone = (has(who, "gy") || has(who, "graveyard")) ? 4 : has(who, "monster") ? 1 : (has(who, "spell") || has(who, "trap")) ? 2 : 3;
	t.faceup = has(who, "face-up") || has(who, "effect monster");
	return t.aim != 0 || t.dual;
}
// Monsters that do something when Normal Summoned (Tour Guide, ...): summon them, don't set them.
inline std::set<uint32_t> g_summon_effect;
// Monsters that raise their own ATK before attacking and return to defense afterwards (Dante): by how much.
inline std::map<uint32_t, int32_t> g_pump;
// Spells to play before anything else: those that stay on the field and pay us when our monsters are destroyed
// (Scrap Factory, Supply Squad), and Terraforming to find them.
inline std::set<uint32_t> g_play_first;
inline bool is_play_first(const std::string& d, uint32_t type) {
	if (!(type & TYPE_SPELL) || (type & (TYPE_QUICKPLAY | TYPE_EQUIP | TYPE_RITUAL))) return false;
	if (d.find("add 1 field spell") != std::string::npos) return true;
	if (!(type & (TYPE_FIELD | TYPE_CONTINUOUS))) return false;
	size_t a = d.find("destroyed");
	if (a == std::string::npos) return false;
	std::string rest = d.substr(a, 200);
	return rest.find("special summon") != std::string::npos || rest.find("draw 1") != std::string::npos;
}
// Cards that pay us when they (or our monsters) are destroyed, sent to the GY or leave the field: "... destroyed ...: You can
// Special Summon 1 ... from your Deck", "... add ... to your hand", "... draw 1 card" (Yang Zing, Scrap, Shaddoll, Burning Abyss).
// Such an optional effect is a free gain: always take it.
inline std::set<uint32_t> g_floats;
inline bool is_floater(const std::string& d) {
	for (const char* k : {"destroyed", "sent to the gy", "sent from the field to the gy", "sent to your gy", "sent to the graveyard", "sent to your graveyard", "leaves the field"})
		for (size_t a = d.find(k); a != std::string::npos; a = d.find(k, a + 1)) {
			size_t y = d.find("you can ", a), end = d.find('.', a);
			if (y == std::string::npos || y - a > 130 || (end != std::string::npos && end < y)) continue;
			size_t stop = d.find(". you can only", y);
			std::string gain = d.substr(y, std::min<size_t>(stop == std::string::npos ? 220 : stop - y, 220));
			size_t dot = gain.find(". ");
			if (dot != std::string::npos) gain = gain.substr(0, dot);
			if (gain.find("discard") != std::string::npos || gain.find("tribute") != std::string::npos || gain.find("banish this") != std::string::npos || gain.find("pay ") != std::string::npos) continue;
			if (gain.find("special summon") != std::string::npos || gain.find("to your hand") != std::string::npos || gain.find("draw ") != std::string::npos) return true;
		}
	return false;
}
// Monsters that destroy one of our cards together with the opponent's (Scrap Dragon, Scrap Twin Dragon): not with themselves as the price.
inline std::set<uint32_t> g_trades_own;
// Monsters that pay when an effect discards them (Dark World, Fabled); monsters that come back from the GY by themselves (Grapha: never
// banish them as a payment); cards whose effect (not cost) makes us discard (The Gates of Dark World, Dark World Dealings).
inline std::set<uint32_t> g_discard_gain, g_revives, g_discarders;
inline bool is_discard_gain(const std::string& d) {
	return d.find("this card is discarded to the gy") != std::string::npos || d.find("this card is discarded to the graveyard") != std::string::npos;
}
inline bool is_reviver(const std::string& d) {
	return d.find("special summon this card (from your gy)") != std::string::npos || d.find("special summon this card from your gy") != std::string::npos ||
	       d.find("special summon this card (from your graveyard)") != std::string::npos || d.find("special summon this card from your graveyard") != std::string::npos;
}
inline bool is_discarder(const std::string& d) {
	for (const char* k : {"; discard 1 fiend", "then discard 1 card", "then each player discards", "discard 1 fiend monster, and if you do", "discard 1 fiend-type monster, and if you do", "discard up to 3 monster cards", "discard any number of cards, and if you do"})
		if (d.find(k) != std::string::npos) return true;
	return false;
}
// "Tribute up to N monsters from your hand and/or field, and ... draw" (Nekroz of Valkyrus): never with itself as the only price.
inline std::set<uint32_t> g_tribute_draw;
inline bool is_tribute_draw(const std::string& d) {
	size_t a = d.find("tribute up to");
	return a != std::string::npos && d.find("draw", a) != std::string::npos && d.find("draw", a) - a < 120;
}
// Ritual cards, read from their text (same rules as ritual_flags in scripts/cardtext.py):
enum : uint8_t {
	RIT_EXTRA = 1,   // Ritual Spell that also takes a monster from the Extra Deck (Nekroz Kaleidoscope)
	RIT_GRAVE = 2,   // Ritual Spell that also takes monsters from the GY (Nekroz Mirror)
	RIT_EXACT = 4,   // the Levels must match exactly
	RIT_NOSAME = 8,  // Ritual Monster that can't use monsters of its own Level
	RIT_FULL = 16,   // Ritual Monster whose summon needs cards in the opponent's hand, field and GY (Nekroz of Trishula)
};
inline std::map<uint32_t, uint8_t> g_ritual;
inline uint8_t ritual_flags(const std::string& d, uint32_t type) {
	if (!(type & TYPE_RITUAL)) return 0;
	auto has = [&](const char* w) { return d.find(w) != std::string::npos; };
	uint8_t f = 0;
	if (type & TYPE_SPELL) {
		if (has("from your extra deck")) f |= RIT_EXTRA;
		if (has("monsters from your gy, then ritual summon")) f |= RIT_GRAVE;
		if (has("exactly equal")) f |= RIT_EXACT;
	} else {
		if (has("without using any level")) f |= RIT_NOSAME;
		if (has("1 each from their hand, field, and gy")) f |= RIT_FULL;
	}
	return f;
}
// The rules below read the text (lower case); same rules as summon_flags in scripts/cardtext.py.
inline bool has_summon_effect(const std::string& d) {
	for (const char* k : {"when this card is normal summoned", "if this card is normal summoned", "this card is normal or special summoned", "when this card is summoned", "if this card is summoned"})
		if (d.find(k) != std::string::npos) return true;
	return false;
}
inline bool has_pump(const std::string& d) {
	return d.find("choose a number from 1 to 3") != std::string::npos && d.find("gains 500 atk for each card") != std::string::npos;
}
inline std::vector<uint32_t> g_codes; // cards that can be declared (Mind Crush etc.)

#ifndef YGOSIM_WEB
inline void load_cards(const std::string& path) {
	sqlite3* db = nullptr;
	if (sqlite3_open_v2(path.c_str(), &db, SQLITE_OPEN_READONLY, nullptr) != SQLITE_OK) {
		fprintf(stderr, "cannot open %s\n", path.c_str());
		exit(2);
	}
	sqlite3_stmt* st = nullptr;
	sqlite3_prepare_v2(db,
		"select d.id, d.alias, d.setcode, d.type, d.atk, d.def, d.level, d.race, d.attribute, t.name, t.desc, "
		"t.str1, t.str2, t.str3, t.str4, t.str5, t.str6, t.str7, t.str8, t.str9, t.str10, t.str11, t.str12, t.str13, t.str14, t.str15, t.str16 "
		"from datas d left join texts t on t.id = d.id",
		-1, &st, nullptr);
	while (sqlite3_step(st) == SQLITE_ROW) {
		uint32_t id = (uint32_t)sqlite3_column_int64(st, 0);
		Card& c = g_cards[id];
		std::memset(&c.data, 0, sizeof(c.data));
		c.data.code = id;
		c.data.alias = (uint32_t)sqlite3_column_int64(st, 1);
		uint64_t sc = (uint64_t)sqlite3_column_int64(st, 2);
		for (int i = 0; i < 4; i++) {
			uint16_t v = (uint16_t)((sc >> (16 * i)) & 0xffff);
			if (v) c.setcodes.push_back(v);
		}
		c.setcodes.push_back(0);
		c.data.setcodes = c.setcodes.data();
		c.data.type = (uint32_t)sqlite3_column_int64(st, 3);
		c.data.attack = (int32_t)sqlite3_column_int64(st, 4);
		c.data.defense = (int32_t)sqlite3_column_int64(st, 5);
		uint32_t lv = (uint32_t)sqlite3_column_int64(st, 6);
		c.data.level = lv & 0xff;
		c.data.lscale = (lv >> 24) & 0xff;
		c.data.rscale = (lv >> 16) & 0xff;
		c.data.race = (uint64_t)sqlite3_column_int64(st, 7);
		c.data.attribute = (uint32_t)sqlite3_column_int64(st, 8);
		const unsigned char* nm = sqlite3_column_text(st, 9);
		c.name = nm ? (const char*)nm : std::to_string(id);
		if (const unsigned char* ds = sqlite3_column_text(st, 10)) {
			std::string d = (const char*)ds;
			std::transform(d.begin(), d.end(), d.begin(), [](unsigned char ch) { return (char)std::tolower(ch); });
			if (d.find("cannot special summon") != std::string::npos && d.find("the turn you activate this card") != std::string::npos)
				g_locks_special.insert(id);
			if (d.find("destroy all monsters on the field") != std::string::npos && !(c.data.type & TYPE_MONSTER))
				g_board_wipes.insert(id);
			if ((c.data.type & TYPE_MONSTER) && has_summon_effect(d)) g_summon_effect.insert(id);
			if ((c.data.type & TYPE_MONSTER) && has_pump(d)) g_pump[id] = 1500;
			if (is_play_first(d, c.data.type)) g_play_first.insert(id);
			if (is_floater(d)) g_floats.insert(id);
			if ((c.data.type & TYPE_MONSTER) && is_discard_gain(d)) g_discard_gain.insert(id);
			if ((c.data.type & TYPE_MONSTER) && is_reviver(d)) g_revives.insert(id);
			if (is_discarder(d)) g_discarders.insert(id);
			if ((c.data.type & TYPE_MONSTER) && is_tribute_draw(d)) g_tribute_draw.insert(id);
			if (uint8_t rf = ritual_flags(d, c.data.type)) g_ritual[id] = rf;
			if ((c.data.type & TYPE_MONSTER) && (d.find("target 1 card you control and") != std::string::npos || d.find("select 1 card you control and") != std::string::npos)) g_trades_own.insert(id);
			if (d.find("add") != std::string::npos && d.find("from your deck") != std::string::npos) g_searchers.insert(id);
			TargetInfo ti;
			if (classify_target(d, ti)) {
				g_targets[id] = ti;
				std::vector<std::string> strs;
				for (int k = 0; k < 16; k++) {
					const unsigned char* sv = sqlite3_column_text(st, 11 + k);
					std::string x = sv ? (const char*)sv : "";
					std::transform(x.begin(), x.end(), x.begin(), [](unsigned char ch) { return (char)std::tolower(ch); });
					strs.push_back(x);
				}
				while (!strs.empty() && strs.back().empty()) strs.pop_back();
				if (!strs.empty()) g_effect_strings[id] = strs;
			}
		}
		if (c.data.type & TYPE_LINK) {
			c.data.link_marker = (uint32_t)c.data.defense;
			c.data.defense = 0;
		}
		if (!c.data.alias && !(c.data.type & TYPE_TOKEN)) g_codes.push_back(id);
	}
	sqlite3_finalize(st);
	sqlite3_close(db);
}

#endif

// In the browser build, cards are looked up on demand from the page's card list.
inline const Card* (*g_card_fallback)(uint32_t code) = nullptr;

inline const Card* card_info(uint32_t code) {
	auto it = g_cards.find(code);
	if (it != g_cards.end()) return &it->second;
	return g_card_fallback ? g_card_fallback(code) : nullptr;
}

inline std::string card_name(uint32_t code) {
	const Card* c = card_info(code);
	return c ? c->name : std::to_string(code);
}

inline int32_t base_atk(uint32_t code) {
	const Card* c = card_info(code);
	return c ? std::max(0, c->data.attack) : 0;
}

inline bool is_monster(uint32_t code) {
	const Card* c = card_info(code);
	return c && (c->data.type & TYPE_MONSTER);
}

// ---------------------------------------------------------------- card scripts
#ifndef YGOSIM_WEB
inline std::map<std::string, std::string> g_script_paths;
inline std::unordered_map<std::string, std::string> g_script_text;
inline std::mutex g_script_mutex; // games run on several threads

inline void index_scripts(const std::string& root) {
	for (auto& e : fs::directory_iterator(root)) {
		if (e.is_regular_file() && e.path().extension() == ".lua")
			g_script_paths.emplace(e.path().filename().string(), e.path().string());
	}
	for (const char* sub : {"official", "unofficial"}) {
		fs::path dir = fs::path(root) / sub;
		if (!fs::exists(dir)) continue;
		for (auto& e : fs::recursive_directory_iterator(dir)) {
			if (e.is_regular_file() && e.path().extension() == ".lua")
				g_script_paths.emplace(e.path().filename().string(), e.path().string());
		}
	}
}

#endif

inline void card_reader(void*, uint32_t code, OCG_CardData* data) {
	static uint16_t zero = 0;
	const Card* c = card_info(code);
	if (!c) {
		std::memset(data, 0, sizeof(*data));
		data->code = code;
		data->setcodes = &zero;
		return;
	}
	*data = c->data;
}

inline void card_reader_done(void*, OCG_CardData*) {}

#ifndef YGOSIM_WEB
inline bool load_script(OCG_Duel duel, const std::string& base) {
	const std::string* text = nullptr;
	{
		std::lock_guard<std::mutex> lock(g_script_mutex);
		auto cached = g_script_text.find(base);
		if (cached == g_script_text.end()) {
			auto it = g_script_paths.find(base);
			if (it == g_script_paths.end()) return false;
			std::ifstream f(it->second, std::ios::binary);
			std::stringstream ss;
			ss << f.rdbuf();
			cached = g_script_text.emplace(base, ss.str()).first;
		}
		text = &cached->second; // unordered_map never moves its elements
	}
	return OCG_LoadScript(duel, text->data(), (uint32_t)text->size(), base.c_str()) != 0;
}

inline int script_reader(void*, OCG_Duel duel, const char* name) {
	std::string n(name);
	auto p = n.find_last_of("/\\");
	if (p != std::string::npos) n = n.substr(p + 1);
	return load_script(duel, n) ? 1 : 0;
}

#endif

inline std::atomic<int> g_log_count{0};
inline int g_log_limit = 20;
inline void log_handler(void*, const char* s, int type) {
	if (g_log_count++ < g_log_limit) fprintf(stderr, "[core log type %d] %s\n", type, s);
}

// ---------------------------------------------------------------- decks
struct Deck {
	std::string name;
	std::vector<uint32_t> main, extra;
};

inline std::string base_name(const std::string& path) {
	auto s = path.find_last_of('/');
	std::string n = (s == std::string::npos) ? path : path.substr(s + 1);
	auto d = n.rfind('.');
	return d == std::string::npos ? n : n.substr(0, d);
}

inline Deck read_ydk(const std::string& path) {
	Deck d;
	d.name = base_name(path);
	std::ifstream f(path);
	if (!f) {
		fprintf(stderr, "cannot open deck %s\n", path.c_str());
		exit(2);
	}
	std::string line;
	int zone = 0; // 0 main, 1 extra, 2 side
	while (std::getline(f, line)) {
		if (!line.empty() && line.back() == '\r') line.pop_back();
		if (line.empty()) continue;
		if (line == "#main") { zone = 0; continue; }
		if (line == "#extra") { zone = 1; continue; }
		if (line == "!side") { zone = 2; continue; }
		if (line[0] == '#') continue;
		uint32_t code = (uint32_t)std::stoul(line);
		if (zone == 0) d.main.push_back(code);
		else if (zone == 1) d.extra.push_back(code);
	}
	return d;
}

// ---------------------------------------------------------------- byte helpers
struct Rd {
	const uint8_t* p;
	size_t n;
	size_t i = 0;
	bool ok = true;
	Rd(const uint8_t* p_, size_t n_) : p(p_), n(n_) {}
	template<class T> T get() {
		T v{};
		if (i + sizeof(T) > n) { ok = false; i = n; return v; }
		std::memcpy(&v, p + i, sizeof(T));
		i += sizeof(T);
		return v;
	}
	void skip(size_t k) {
		if (i + k > n) { ok = false; i = n; }
		else i += k;
	}
};

// loc_info as written by the engine: controller u8, location u8, sequence u32, position u32
struct Loc {
	uint8_t con = 0, loc = 0;
	uint32_t seq = 0, pos = 0;
};
inline Loc read_loc(Rd& r) {
	Loc l;
	l.con = r.get<uint8_t>();
	l.loc = r.get<uint8_t>();
	l.seq = r.get<uint32_t>();
	l.pos = r.get<uint32_t>();
	return l;
}

inline uint64_t splitmix(uint64_t& x) {
	uint64_t z = (x += 0x9e3779b97f4a7c15ULL);
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
	z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
	return z ^ (z >> 31);
}

#ifndef YGOSIM_WEB
// ---------------------------------------------------------------- creating a duel
// decks[0] goes first. Returns nullptr on failure.
inline OCG_Duel create_duel(const Deck* decks[2], uint64_t seed, uint64_t flags = DUEL_MODE_MR3) {
	uint64_t s = seed;
	OCG_DuelOptions opts;
	std::memset(&opts, 0, sizeof(opts));
	for (int i = 0; i < 4; i++) opts.seed[i] = splitmix(s);
	opts.flags = flags;
	opts.team1 = {8000, 5, 1};
	opts.team2 = {8000, 5, 1};
	opts.cardReader = card_reader;
	opts.scriptReader = script_reader;
	opts.logHandler = log_handler;
	opts.cardReaderDone = card_reader_done;

	OCG_Duel duel = nullptr;
	if (OCG_CreateDuel(&duel, &opts) != OCG_DUEL_CREATION_SUCCESS) return nullptr;
	load_script(duel, "constant.lua");
	load_script(duel, "utility.lua");

	std::mt19937_64 rng(seed);
	for (int p = 0; p < 2; p++) {
		std::vector<uint32_t> mainDeck = decks[p]->main;
		std::shuffle(mainDeck.begin(), mainDeck.end(), rng);
		for (int z = 0; z < 2; z++) {
			const std::vector<uint32_t>& list = (z == 0) ? mainDeck : decks[p]->extra;
			for (uint32_t code : list) {
				OCG_NewCardInfo info = {};
				info.team = (uint8_t)p;
				info.duelist = 0;
				info.code = code;
				info.con = (uint8_t)p;
				info.loc = (z == 0) ? LOCATION_DECK : LOCATION_EXTRA;
				info.seq = 0;
				info.pos = POS_FACEDOWN_DEFENSE;
				OCG_DuelNewCard(duel, &info);
			}
		}
	}
	return duel;
}

#endif

// ---------------------------------------------------------------- board queries
struct FieldCard {
	bool present = false;
	uint32_t code = 0, pos = 0;
	int32_t atk = 0, def = 0;
	int mats = 0;  // Xyz materials
};

// Codes of the cards in one location, in order (0 for an empty zone slot or an unknown card).
inline std::vector<uint32_t> query_codes(OCG_Duel duel, uint8_t player, uint32_t loc) {
	OCG_QueryInfo q = {};
	q.flags = QUERY_CODE;
	q.con = player;
	q.loc = loc;
	uint32_t len = 0;
	const uint8_t* b = (const uint8_t*)OCG_DuelQueryLocation(duel, &len, &q);
	std::vector<uint32_t> out;
	if (!b || len < 4) return out;
	Rd r(b, len);
	r.get<uint32_t>();
	while (r.ok && r.i < r.n) {
		uint16_t sz = r.get<uint16_t>();
		if (sz == 0) { out.push_back(0); continue; }
		uint32_t code = 0;
		for (;;) {
			if (!r.ok) break;
			uint32_t flag = r.get<uint32_t>();
			if (flag == QUERY_END) break;
			size_t body = sz >= 4 ? sz - 4 : 0;
			if (flag == QUERY_CODE && body == 4) code = r.get<uint32_t>(); else r.skip(body);
			sz = r.get<uint16_t>();
		}
		out.push_back(code);
	}
	return out;
}
// One main-phase action, decoded from the question (MSG_SELECT_IDLECMD) and the answer.
// t: 0 normal summon, 1 special summon, 2 change position, 3 set monster, 4 set spell/trap, 5 activate,
//    6 battle phase, 7 end turn, 8 shuffle hand. desc: the activated effect (card << 20 | index).
struct IdleStep { int t = -1; uint32_t code = 0; uint64_t desc = 0; uint8_t loc = 0; };
inline IdleStep idle_step(const uint8_t* p, size_t n, int32_t answer) {
	IdleStep s;
	s.t = answer & 0xffff;
	uint32_t want = (uint32_t)answer >> 16;
	if (s.t > 5) return s;
	Rd r(p, n);
	r.get<uint8_t>();
	static const size_t extra[6] = {6, 6, 3, 6, 6, 15};
	for (int t = 0; t <= 5 && r.ok; t++) {
		uint32_t c = r.get<uint32_t>();
		for (uint32_t i = 0; i < c && r.ok; i++) {
			uint32_t code = r.get<uint32_t>();
			if (t == s.t && i == want) {
				s.code = code;
				r.get<uint8_t>(); s.loc = r.get<uint8_t>();
				if (t == 5) { r.get<uint32_t>(); s.desc = r.get<uint64_t>(); }
				return s;
			}
			r.skip(extra[t]);
		}
	}
	return s;
}

inline bool is_pendulum(uint32_t code) { const Card* c = card_info(code); return c && (c->data.type & TYPE_PENDULUM); }
inline int pend_scale(uint32_t code) { const Card* c = card_info(code); return c ? (int)c->data.lscale : 0; }
inline int card_level(uint32_t code) { const Card* c = card_info(code); return c ? (int)(c->data.level & 0xff) : 0; }

// Current monsters in a player's main monster zones (5 slots, plus extra zones when present).
inline std::vector<FieldCard> query_monsters(OCG_Duel duel, uint8_t player) {
	OCG_QueryInfo q = {};
	q.flags = QUERY_CODE | QUERY_POSITION | QUERY_ATTACK | QUERY_DEFENSE | QUERY_OVERLAY_CARD;
	q.con = player;
	q.loc = LOCATION_MZONE;
	uint32_t len = 0;
	const uint8_t* b = (const uint8_t*)OCG_DuelQueryLocation(duel, &len, &q);
	std::vector<FieldCard> out;
	if (!b || len < 4) return out;
	Rd r(b, len);
	r.get<uint32_t>(); // total size
	while (r.ok && r.i < r.n) {
		FieldCard fc;
		uint16_t sz = r.get<uint16_t>();
		if (sz == 0) { out.push_back(fc); continue; } // empty slot
		fc.present = true;
		for (;;) {
			if (!r.ok) break;
			uint32_t flag = r.get<uint32_t>();
			size_t body = sz >= 4 ? sz - 4 : 0;
			if (flag == QUERY_END) break;
			if (body == 4) {
				uint32_t v = r.get<uint32_t>();
				if (flag == QUERY_CODE) fc.code = v;
				else if (flag == QUERY_POSITION) fc.pos = v;
				else if (flag == QUERY_ATTACK) fc.atk = (int32_t)v;
				else if (flag == QUERY_DEFENSE) fc.def = (int32_t)v;
				else if (flag == QUERY_OVERLAY_CARD) fc.mats = (int)v;
			} else if (flag == QUERY_OVERLAY_CARD && body > 4) {
				fc.mats = (int)r.get<uint32_t>();
				r.skip(body - 4);
			} else {
				r.skip(body);
			}
			sz = r.get<uint16_t>();
		}
		out.push_back(fc);
	}
	return out;
}

// A card in a zone with its state now (the network's card-by-card view).
struct CardNow : FieldCard { uint32_t status = 0; int level = 0, rank = 0, base_atk = 0, counters = 0; };
inline std::vector<CardNow> query_now(OCG_Duel duel, uint8_t player, uint32_t loc) {
	OCG_QueryInfo q = {};
	q.flags = QUERY_CODE | QUERY_POSITION | QUERY_OVERLAY_CARD | QUERY_COUNTERS | QUERY_STATUS;
	if (loc == LOCATION_MZONE) q.flags |= QUERY_ATTACK | QUERY_DEFENSE | QUERY_LEVEL | QUERY_RANK | QUERY_BASE_ATTACK;
	q.con = player; q.loc = loc;
	uint32_t len = 0;
	const uint8_t* b = (const uint8_t*)OCG_DuelQueryLocation(duel, &len, &q);
	std::vector<CardNow> out;
	if (!b || len < 4) return out;
	Rd r(b, len); r.get<uint32_t>();
	while (r.ok && r.i < r.n) {
		CardNow c; uint16_t sz = r.get<uint16_t>();
		if (sz == 0) { out.push_back(c); continue; }
		c.present = true;
		for (;;) {
			if (!r.ok) break;
			uint32_t f = r.get<uint32_t>(); size_t body = sz >= 4 ? sz - 4u : 0;
			if (f == QUERY_END) break;
			if (f == QUERY_OVERLAY_CARD && body >= 4) { c.mats = (int)r.get<uint32_t>(); r.skip(body - 4); }
			else if (f == QUERY_COUNTERS && body >= 4) { uint32_t k = r.get<uint32_t>(); for (uint32_t i = 0; i < k && r.ok; i++) c.counters += (int)(r.get<uint32_t>() >> 16); r.skip(body - 4 - 4 * (size_t)k); }
			else if (body == 4) {
				uint32_t v = r.get<uint32_t>();
				if (f == QUERY_CODE) c.code = v; else if (f == QUERY_POSITION) c.pos = v; else if (f == QUERY_ATTACK) c.atk = (int32_t)v; else if (f == QUERY_DEFENSE) c.def = (int32_t)v;
				else if (f == QUERY_STATUS) c.status = v; else if (f == QUERY_LEVEL) c.level = (int)v; else if (f == QUERY_RANK) c.rank = (int)v; else if (f == QUERY_BASE_ATTACK) c.base_atk = (int32_t)v;
			} else r.skip(body);
			sz = r.get<uint16_t>();
		}
		out.push_back(c);
	}
	return out;
}

// Number of cards a player has in a location (e.g. LOCATION_SZONE).
// Cards in one or more locations (the engine counts one location at a time, and 0 for combined ones).
inline int count_cards(OCG_Duel duel, uint8_t player, uint32_t loc) {
	int n = 0;
	for (uint32_t bit = 1; bit && bit <= loc; bit <<= 1)
		if (loc & bit) n += (int)OCG_DuelQueryCount(duel, player, bit);
	return n;
}

} // namespace ygosim
