"""Comparing what someone wrote with how it is saved in the ERP."""
from __future__ import annotations

import re
from difflib import SequenceMatcher

_CONTAINER = re.compile(r"^[A-Z]{4}\d{7}$")
# Said in one place and left out in another: they don't tell two firms apart.
_FIRM = {"PVT", "PRIVATE", "LTD", "LIMITED", "LLP", "CO", "COMPANY", "INC", "AND", "THE", "MS"}
_LETTERS = {}
_n = 10
for _c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":      # ISO 6346: 11, 22 and 33 are left out
    _n += _n % 11 == 0
    _LETTERS[_c] = _n
    _n += 1


def tight(text) -> str:
    """Letters and digits only, in capitals: "Trans liner." and "TRANSLINER" are the same."""
    return re.sub(r"[^A-Z0-9]", "", str(text or "").upper())


def words(name) -> list[str]:
    return [w for w in re.findall(r"[A-Z0-9]+", str(name or "").upper().replace("M/S", " ")) if w not in _FIRM]


def alike(a, b) -> float:
    """0 to 1, spacing and punctuation left out."""
    a, b = tight(a), tight(b)
    return SequenceMatcher(None, a, b).ratio() if a and b else 0.0


def firm(name) -> str:
    return "".join(words(name))


def container(text) -> str | None:
    """4 letters and 7 digits, or None when it isn't a container number."""
    number = tight(text)
    return number if _CONTAINER.match(number) else None


def check_digit_ok(number: str) -> bool:
    """The last digit is worked out from the other ten, so most misread numbers fail this."""
    total = sum((_LETTERS[c] if c.isalpha() else int(c)) * 2 ** i for i, c in enumerate(number[:10]))
    return total % 11 % 10 == int(number[10])


def phone(text) -> str:
    """The last ten digits, or "" when there aren't ten."""
    digits = re.sub(r"\D", "", str(text or ""))
    return digits[-10:] if len(digits) >= 10 else ""


def digits(value) -> str:
    """A figure as it would be looked for in a text: 4,500.00 -> 4500."""
    return re.sub(r"\D", "", re.sub(r"\.0+$", "", str(value or "").replace(",", "")))


def written_in(said, text: str) -> bool:
    """Is this really in the message? What isn't there was made up, so it's thrown away."""
    return bool(tight(said)) and tight(said) in tight(text)
