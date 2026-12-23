"""Short fingerprint of a deck's main + extra deck (not the side deck, name or image).

Stored with every training and every test, so the site can tell when a list changed afterwards.
site/app.js has the same function (deckSig); keep them identical.
"""
import json
import os


# Version of the computer player's rules (runner/agent.h). Raise it (also PLAYER in site/app.js) when the rules change
# enough that every deck should train again; training continues from what each player already learned.
PLAYER = 3


def deck_names(folder="decks"):
    """The decks in use: every .ydk except the ones put away on the site (archive.json)."""
    path = os.path.join(folder, "archive.json")
    archived = set(json.load(open(path, encoding="utf-8"))["decks"]) if os.path.exists(path) else set()
    return sorted(f[:-4] for f in os.listdir(folder) if f.endswith(".ydk") and f[:-4] not in archived)


def signature(path):
    zones, zone = {"main": [], "extra": [], "side": []}, "main"
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line in ("#main", "#extra", "!side"):
            zone = line[1:]
        elif line.isdigit():
            zones[zone].append(int(line))
    text = ",".join(map(str, sorted(zones["main"]))) + "|" + ",".join(map(str, sorted(zones["extra"])))
    h = 0x811C9DC5  # FNV-1a, 32 bits
    for c in text.encode():
        h = ((h ^ c) * 0x01000193) & 0xFFFFFFFF
    return "%08x" % h
