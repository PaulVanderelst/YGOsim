// Combo book: what a deck remembers from strong play (decks/<deck>.book.json, built by scripts/book.py).
//   lines  sequences of main-phase actions taken from the look-ahead player's best turns; the fast player
//          follows a line step by step when its first action is available
//   order  "play A before B" rules, from many games where both orders happened and one did clearly better
#pragma once
#include <map>
#include <sstream>
#include <string>
#include <vector>
#ifndef YGOSIM_WEB
#include <fstream>
#include <nlohmann/json.hpp>
#endif

namespace ygosim {

struct Book {
	struct Step { int t = -1; uint32_t code = 0; uint64_t desc = 0; uint8_t loc = 0; };  // loc: where the card was (0 = unknown)
	struct Line { std::vector<Step> steps; double score = 0; };
	std::vector<Line> lines;
	std::map<std::pair<uint32_t, uint32_t>, double> before;  // (a, b) -> how much better "a before b" did

	bool empty() const { return lines.empty() && before.empty(); }

	// Compact text form for the browser build: "L <score> <t> <code> <desc> <loc> ..." and "O <a> <b> <margin>" lines.
	static Book parse_kv(const std::string& text) {
		Book b;
		std::istringstream in(text);
		std::string line;
		while (std::getline(in, line)) {
			std::istringstream ls(line);
			std::string kind;
			ls >> kind;
			if (kind == "L") {
				Line l; ls >> l.score;
				Step s;
				int loc;
				while (ls >> s.t >> s.code >> s.desc >> loc) { s.loc = (uint8_t)loc; l.steps.push_back(s); }
				if (!l.steps.empty()) b.lines.push_back(l);
			} else if (kind == "O") {
				uint32_t a, c; double m;
				if (ls >> a >> c >> m) b.before[{a, c}] = m;
			}
		}
		return b;
	}
#ifndef YGOSIM_WEB
	static Book load(const std::string& path) {
		Book b;
		std::ifstream f(path);
		if (!f) { fprintf(stderr, "cannot open book %s\n", path.c_str()); exit(2); }
		nlohmann::json j;
		try { f >> j; } catch (std::exception& e) { fprintf(stderr, "bad book %s: %s\n", path.c_str(), e.what()); exit(2); }
		nlohmann::json lines = j.value("lines", nlohmann::json::array());
		for (auto& l : lines) {
			Line x;
			x.score = l.value("score", 0.0);
			nlohmann::json steps = l.value("steps", nlohmann::json::array());
			for (auto& s : steps)
				if (s.is_array() && s.size() >= 3)
					x.steps.push_back({s[0].get<int>(), s[1].get<uint32_t>(), s[2].get<uint64_t>(), (uint8_t)(s.size() >= 4 ? s[3].get<int>() : 0)});
			if (!x.steps.empty()) b.lines.push_back(x);
		}
		nlohmann::json order = j.value("order", nlohmann::json::array());
		for (auto& o : order)
			if (o.is_array() && o.size() >= 3) b.before[{o[0].get<uint32_t>(), o[1].get<uint32_t>()}] = o[2].get<double>();
		return b;
	}
#endif
};

} // namespace ygosim
