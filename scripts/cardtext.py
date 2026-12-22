"""Reading card texts the way the player does (same rules as classify_target in runner/common.h).

target_info(desc) -> (aim, zone, faceup) or None   (aim 0 = "two-sided": the side depends on the moment)
  aim  +1: the effect harms what it targets (negate, destroy, banish...): aim at the opponent's cards
       -1: it helps (gains ATK, revive, protect) or targets "you control": aim at your own cards
  zone  1 monster, 2 Spell/Trap, 3 any card on the field, 4 graveyard
"""


def target_info(desc):
    d = (desc or "").lower()
    at = d.find("target")
    if at < 0:
        return None
    end = d.find(".", at)
    clause = d[at:] if end < 0 else d[at:end]
    semi = clause.find(";")
    who = clause if semi < 0 else clause[:semi]
    what = clause if semi < 0 else clause[semi:]
    harm = any(w in what for w in ("negate", "destroy", "banish", "return", "shuffle", "cannot attack", "change",
                                    "take control", "loses", "send"))
    helps = any(w in what for w in ("gains", "cannot be destroyed", "unaffected", "special summon", "add"))
    if "either" in who:  # "either GY", "either player": both sides are fine
        aim = 0
    elif any(w in who for w in ("your opponent controls", "your opponent's", "opponent controls")):
        aim = 1
    elif any(w in who for w in ("you control", "your gy", "your graveyard", "your banished")):
        aim = -1
    else:
        aim = 1 if harm and not helps else -1 if helps and not harm else 0
    dual = aim == 0 and harm and helps and "either" not in who  # e.g. Forbidden Lance: side depends on the moment
    if aim == 0 and not dual:
        return None
    zone = 4 if ("gy" in who or "graveyard" in who) else 1 if "monster" in who else 2 if ("spell" in who or "trap" in who) else 3
    return aim, zone, "face-up" in who or "effect monster" in who


def target_flags(desc):
    """Bits for the browser engine: 4 aim at opponent, 8 aim at own, 256 two-sided, zone << 4, 128 face-up."""
    t = target_info(desc)
    if not t:
        return 0
    aim, zone, faceup = t
    return (4 if aim > 0 else 8 if aim < 0 else 256) | (zone << 4) | (128 if faceup else 0)


def summon_flags(desc, monster):
    """512 = does something when Normal Summoned, 1024 = raises its own ATK before attacking (Dante).
    Same rules as has_summon_effect / has_pump in runner/common.h."""
    d = (desc or "").lower()
    if not monster:
        return 0
    keys = ("when this card is normal summoned", "if this card is normal summoned", "this card is normal or special summoned",
            "when this card is summoned", "if this card is summoned")
    return (512 if any(k in d for k in keys) else 0) | (
        1024 if "choose a number from 1 to 3" in d and "gains 500 atk for each card" in d else 0)


def play_first_flag(desc, type_):
    """4096 = a Spell to play before anything else (Scrap Factory, Supply Squad, Terraforming).
    Same rules as is_play_first in runner/common.h."""
    d = (desc or "").lower()
    if not type_ & 2 or type_ & (0x10000 | 0x40000 | 0x80):  # not a Spell, or Quick-Play / Equip / Ritual
        return 0
    if "add 1 field spell" in d:
        return 4096
    if not type_ & (0x80000 | 0x20000) or "destroyed" not in d:  # Field / Continuous
        return 0
    rest = d[d.find("destroyed"):][:200]
    return 4096 if "special summon" in rest or "draw 1" in rest else 0
