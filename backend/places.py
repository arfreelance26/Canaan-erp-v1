"""The place list behind the Assign Trip form's Origin / Destination search.

India Post's places (data/india_places.csv.gz, built by
scripts/build_india_places.py) - every post office name, every district and a
few everyday names (COCHIN -> Ernakulam) for all 36 states and union
territories - plus our own: places Admin added (the `places` table), our
Facilities (CFS / yards, Tamil Nadu) and pinned customer-route ends.

Each state is read from the file the first time it is searched (about half a
second) and kept in memory. search() ranks: the exact name, then names that
start with what was typed - by spelling or by sound alike ("tirupur" ->
TIRUPPUR) - then a word inside the name, then close spellings ("tuticorn")."""
import csv
import gzip
import os
import re
import threading
from difflib import SequenceMatcher

DATA = os.path.join(os.path.dirname(__file__), "data", "india_places.csv.gz")

STATES = [
    "ANDAMAN AND NICOBAR ISLANDS", "ANDHRA PRADESH", "ARUNACHAL PRADESH", "ASSAM", "BIHAR", "CHANDIGARH",
    "CHHATTISGARH", "DELHI", "GOA", "GUJARAT", "HARYANA", "HIMACHAL PRADESH", "JAMMU AND KASHMIR",
    "JHARKHAND", "KARNATAKA", "KERALA", "LADAKH", "LAKSHADWEEP", "MADHYA PRADESH", "MAHARASHTRA", "MANIPUR",
    "MEGHALAYA", "MIZORAM", "NAGALAND", "ODISHA", "PUDUCHERRY", "PUNJAB", "RAJASTHAN", "SIKKIM", "TAMIL NADU",
    "TELANGANA", "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU", "TRIPURA", "UTTAR PRADESH", "UTTARAKHAND",
    "WEST BENGAL",
]
# Names people use for a state -> the list's name.
STATE_ALIASES = {"TAMILNADU": "TAMIL NADU", "TN": "TAMIL NADU", "KL": "KERALA", "KA": "KARNATAKA",
                 "AP": "ANDHRA PRADESH", "TS": "TELANGANA", "PONDICHERRY": "PUDUCHERRY", "ORISSA": "ODISHA",
                 "NEW DELHI": "DELHI", "DADRA AND NAGAR HAVELI": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
                 "DAMAN AND DIU": "THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU"}

# Ours first, then a district (a town people mean), an everyday name, then post offices.
KIND_RANK = {"added": 0, "facility": 0, "route": 1, "district": 2, "alias": 2, "office": 3}

_lock = threading.Lock()
_by_state: dict[str, list[dict]] = {}


def state_name(s: str | None) -> str | None:
    """The list's name for a state (any case, or a common short name), else None."""
    u = re.sub(r"\s+", " ", (s or "").replace("&", "AND").strip().upper())
    if not u:
        return None
    u = STATE_ALIASES.get(u, u)
    return u if u in STATES else None


def norm(s: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", (s or "").upper())


def sound(s: str) -> str:
    """A spelling-blind key: TIRUPPUR / TIRUPUR / THIRUPUR all give TIRUPUR."""
    k = norm(s)
    for a, b in (("TH", "T"), ("DH", "D"), ("BH", "B"), ("KH", "K"), ("GH", "G"), ("PH", "F"), ("SH", "S"),
                 ("ZH", "L"), ("CH", "C"), ("OO", "U"), ("EE", "I"), ("AA", "A"), ("W", "V"), ("Y", "I"), ("Z", "S")):
        k = k.replace(a, b)
    return re.sub(r"(.)\1+", r"\1", k)


def _entry(name, district, state, pincode, lat, lon, kind) -> dict:
    return {"name": name, "district": district, "state": state, "pincode": pincode or None,
            "lat": float(lat) if lat not in (None, "") else None, "lon": float(lon) if lon not in (None, "") else None,
            "kind": kind, "_n": norm(name), "_s": sound(name)}


def _load(state: str) -> list[dict]:
    with _lock:
        if state not in _by_state:
            rows = []
            if os.path.exists(DATA):
                with gzip.open(DATA, "rt", encoding="utf-8", newline="") as f:
                    for r in csv.DictReader(f):
                        if r["state"] == state:
                            rows.append(_entry(r["name"], r["district"], state, r["pincode"], r["lat"], r["lon"], r["kind"]))
            _by_state[state] = rows
        return _by_state[state]


def _ours(db, state: str) -> list[dict]:
    """Places Admin added, our Facilities (Tamil Nadu) and pinned customer-route ends."""
    import models
    out = [_entry(p.name, p.district or "", state, p.pincode, p.lat, p.lon, "added")
           for p in db.query(models.Place).filter(models.Place.state == state).all()]
    if state == "TAMIL NADU":
        # Not fuel stations: those are for fuel logs, never a trip's place.
        for f in db.query(models.CfsYardEntry).filter(models.CfsYardEntry.deleted_at.is_(None),
                                                      models.CfsYardEntry.kind != "FUEL").all():
            out.append(_entry(f.name.upper(), f"{f.kind} · our facility", state, f.pincode, f.lat, f.lon, "facility"))
    seen = set()
    for d in db.query(models.CustomerDestination).all():
        for addr, st, lat, lon in ((d.origin_address, d.origin_state, d.origin_lat, d.origin_lon),
                                   (d.destination_address, d.destination_state, d.destination_lat, d.destination_lon)):
            name = (addr or "").strip().upper()
            if name and lat is not None and lon is not None and state_name(st) == state and norm(name) not in seen:
                seen.add(norm(name))
                out.append(_entry(name, "our customer route", state, None, lat, lon, "route"))
    return out


_pins: dict[str, set] | None = None


def _pin_states() -> dict[str, set]:
    """PIN code -> the state(s) it is in, from the same file (read once)."""
    global _pins
    with _lock:
        if _pins is None:
            idx: dict[str, set] = {}
            if os.path.exists(DATA):
                with gzip.open(DATA, "rt", encoding="utf-8", newline="") as f:
                    for r in csv.DictReader(f):
                        if r["pincode"]:
                            idx.setdefault(r["pincode"], set()).add(r["state"])
            _pins = idx
        return _pins


def search_pin(db, state: str | None, q: str, limit: int = 10) -> list[dict]:
    """Places by PIN code (2026-12-08): a full 6-digit PIN anywhere in India (its
    state comes with it), or the start of one (3-5 digits) in the picked state -
    or, with no state picked, wherever such PINs are."""
    pins = _pin_states()
    st = state_name(state) if state else None
    if len(q) == 6:
        states = sorted(pins.get(q, ()))
        if st in states:
            states = [st]
    elif st:
        states = [st]
    else:
        states = sorted({x for p, ss in pins.items() if p.startswith(q) for x in ss})[:3]
    out = []
    for s_ in states:
        pool = (_ours(db, s_) if db is not None else []) + _load(s_)
        # India Post's list has a "TEST OFFICE" at 999999: not a place.
        out += [e for e in pool if (e["pincode"] or "").startswith(q) and "TEST OFFICE" not in e["name"]]
    out.sort(key=lambda e: (e["state"] != st, e["pincode"] or "", KIND_RANK.get(e["kind"], 3), e["name"]))
    return [{k: v for k, v in e.items() if not k.startswith("_")} for e in out[:max(limit, 20 if len(q) == 6 else limit)]]


def search(db, state: str, q: str, limit: int = 10) -> list[dict]:
    if q.strip().isdigit() and len(q.strip()) >= 3:
        return search_pin(db, state, q.strip(), limit)
    st = state_name(state)
    qn, qs = norm(q), sound(q)
    if not st or not qn:
        return []
    pool = _ours(db, st) + _load(st)
    tiers: list[tuple] = []
    seen: set = set()

    def add(tier, e, score=0.0):
        key = (e["_n"], e["district"])
        if key in seen:
            return
        seen.add(key)
        tiers.append((tier, -score, KIND_RANK.get(e["kind"], 3), len(e["_n"]), e["name"], e))

    words = q.strip().upper().split()
    for e in pool:
        n = e["_n"]
        if n == qn or e["_s"] == qs:
            add(0, e)
        elif n.startswith(qn) or e["_s"].startswith(qs):
            add(1, e)
        elif words and any(w.startswith(words[0]) for w in e["name"].split()[1:]):
            add(3, e)
        elif len(qn) >= 4 and qn in n:
            add(4, e)
    if len(tiers) < limit and len(qs) >= 4:
        for e in pool:
            s = e["_s"]
            if not s or s[0] != qs[0] or abs(len(s) - len(qs)) > 3:
                continue
            m = SequenceMatcher(None, qs, s)
            if m.real_quick_ratio() < 0.75 or m.quick_ratio() < 0.75:
                continue
            r = m.ratio()
            if r >= 0.75:
                add(5, e, r)
    tiers.sort(key=lambda t: t[:5])
    return [{k: v for k, v in t[5].items() if not k.startswith("_")} for t in tiers[:limit]]
