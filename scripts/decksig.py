"""Short fingerprint of a deck's main + extra deck (not the side deck, name or image).

Stored with every training and every test, so the site can tell when a list changed afterwards.
site/app.js has the same function (deckSig); keep them identical.
"""


# Version of the computer player's rules (runner/agent.h). Raise it (also PLAYER in site/app.js) when the rules change
# enough that every deck should train again; training continues from what each player already learned.
PLAYER = 3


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
