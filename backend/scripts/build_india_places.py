"""Builds backend/data/india_places.csv.gz - the place list behind the Assign
Trip form's Origin / Destination search (places.py) - from the India Post "All
India Pincode Directory" (data.gov.in, Open Government Data licence; the CSV
republished at github.com/dropdevrahul/pincodes-india).

    python scripts/build_india_places.py path/to/pincode.csv

One row per place name per district per state: post-office names cleaned of
their "B.O" / "S.O" / "H.O" endings, every district itself (a "district" row,
pinned at its head office or the middle of its offices), and the everyday
names people type for a few places (COCHIN -> Ernakulam, an "alias" row).
Columns: name, district, state, pincode, lat, lon, kind. Re-run it when India
Post publishes a newer file; nothing else changes."""
import csv
import gzip
import os
import re
import sys
from collections import defaultdict

OUT = os.path.join(os.path.dirname(__file__), "..", "data", "india_places.csv.gz")

SUFFIX = re.compile(r"[\s.]+(G\.?\s?P\.?\s?O|B\.?\s?O|S\.?\s?O|H\.?\s?O|P\.?\s?O|E\.?\s?D\.?\s?O)\.?$", re.I)
SKIP = re.compile(r"\b(NODAL|NDC|DIVISION|RMS|SORTING|MAIL|DELIVERY CENT|SPEED POST|HUB|PARCEL|ICH|CPC|PSD|SO\s*\(?MDG)\b", re.I)

# The names people type -> (the place's name in the list, its state). Each becomes
# its own row at that place, so COCHIN finds a pin without anyone knowing "ERNAKULAM".
ALIASES = {
    "COCHIN": ("ERNAKULAM", "KERALA"), "KOCHI": ("ERNAKULAM", "KERALA"),
    "THOOTHUKUDI": ("TUTICORIN", "TAMIL NADU"), "TOOTHUKUDI": ("TUTICORIN", "TAMIL NADU"),
    "TRICHY": ("TIRUCHIRAPPALLI", "TAMIL NADU"), "TIRUCHI": ("TIRUCHIRAPPALLI", "TAMIL NADU"),
    "TIRUCHIRAPALLI": ("TIRUCHIRAPPALLI", "TAMIL NADU"),
    "MADRAS": ("CHENNAI", "TAMIL NADU"), "TRIVANDRUM": ("THIRUVANANTHAPURAM", "KERALA"),
    "CALICUT": ("KOZHIKODE", "KERALA"), "TRICHUR": ("THRISSUR", "KERALA"), "QUILON": ("KOLLAM", "KERALA"),
    "ALLEPPEY": ("ALAPPUZHA", "KERALA"), "PALGHAT": ("PALAKKAD", "KERALA"), "CANNANORE": ("KANNUR", "KERALA"),
    "BANGALORE": ("BENGALURU", "KARNATAKA"), "MANGALORE": ("DAKSHINA KANNADA", "KARNATAKA"),
    "MANGALURU": ("DAKSHINA KANNADA", "KARNATAKA"), "MYSORE": ("MYSURU", "KARNATAKA"),
    "BELGAUM": ("BELAGAVI", "KARNATAKA"), "HUBLI": ("DHARWAD", "KARNATAKA"),
    "VIZAG": ("VISAKHAPATNAM", "ANDHRA PRADESH"), "VISAKAPATNAM": ("VISAKHAPATNAM", "ANDHRA PRADESH"),
    "BOMBAY": ("MUMBAI", "MAHARASHTRA"), "CALCUTTA": ("KOLKATA", "WEST BENGAL"),
    "PUDUCHERRY": ("PONDICHERRY", "PUDUCHERRY"), "PONDY": ("PONDICHERRY", "PUDUCHERRY"),
    "TANJORE": ("THANJAVUR", "TAMIL NADU"), "TINNEVELLY": ("TIRUNELVELI", "TAMIL NADU"),
    "TIRUPUR": ("TIRUPPUR", "TAMIL NADU"), "COVAI": ("COIMBATORE", "TAMIL NADU"),
    "OOTY": ("THE NILGIRIS", "TAMIL NADU"), "NILGIRIS": ("THE NILGIRIS", "TAMIL NADU"),
    "KANYAKUMARI": ("KANNIYAKUMARI", "TAMIL NADU"),
}


def clean(name: str) -> str:
    n = (name or "").strip()
    for _ in range(2):
        n = SUFFIX.sub("", n).strip()
    n = re.sub(r"\s*\(.*?\)\s*", " ", n)          # "(Tuticorin)" and the like
    n = re.sub(r"[^A-Za-z0-9 .&'-]", " ", n)
    return re.sub(r"\s+", " ", n).strip(" .-").upper()


FAR_KM = 60


def _median(pins):
    if not pins:
        return None
    la, lo = sorted(p[0] for p in pins), sorted(p[1] for p in pins)
    return (round(la[len(la) // 2], 6), round(lo[len(lo) // 2], 6))


def _km(a, b):
    """Rough km between two pins (enough to spot one that's far off)."""
    import math
    dy = (a[0] - b[0]) * 111.0
    dx = (a[1] - b[1]) * 111.0 * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot(dx, dy)


def pin(r):
    try:
        lat, lon = float(r["Latitude"]), float(r["Longitude"])
    except (TypeError, ValueError):
        return None
    return (round(lat, 6), round(lon, 6)) if 6 <= lat <= 37.5 and 68 <= lon <= 97.5 else None


def main(src: str):
    places: dict[tuple, dict] = {}
    by_district = defaultdict(list)          # (district, state) -> [(name, office type, pin)]
    for r in csv.DictReader(open(src, encoding="utf-8", errors="replace")):
        state = (r["StateName"] or "").strip().upper()
        district = re.sub(r"\s+", " ", (r["District"] or "").strip().upper())
        if not state or not district:
            continue
        raw = r["OfficeName"] or ""
        if SKIP.search(raw):
            continue
        name = clean(raw)
        if len(name) < 2:
            continue
        p = pin(r)
        by_district[(district, state)].append((name, (r["OfficeType"] or "").upper(), p))
        key = (name, district, state)
        cur = places.get(key)
        if cur is None or (cur["lat"] is None and p):
            places[key] = {"name": name, "district": district, "state": state, "pincode": (r["Pincode"] or "").strip(),
                           "lat": p[0] if p else None, "lon": p[1] if p else None, "kind": "office"}

    # India Post pins are sometimes far off (out at sea, another district). A pin
    # more than FAR_KM from the middle of its district's pins is dropped.
    for (district, state), offices in by_district.items():
        mid = _median([p for _, _, p in offices if p])
        if mid is None:
            continue
        for key in [(n, district, state) for n, _, _ in offices]:
            v = places.get(key)
            if v and v["lat"] is not None and _km((v["lat"], v["lon"]), mid) > FAR_KM:
                v["lat"] = v["lon"] = None

    # Every district is a place too: pinned at the middle of its town's offices
    # (TUTICORIN, TUTICORIN COURTS, ...) - steadier than one office's pin - else
    # the middle of all its offices.
    for (district, state), offices in by_district.items():
        pins = [p for _, _, p in offices if p]
        mid = _median(pins)
        town = [p for n, t, p in offices if p and (n == district or n.startswith(district + " "))
                and mid and _km(p, mid) <= FAR_KM]
        at = _median(town) if len(town) >= 2 else mid
        key = (district, district, state)
        prev = places.get(key)
        places[key] = {"name": district, "district": district, "state": state,
                       "pincode": prev["pincode"] if prev else "",
                       "lat": at[0] if at else None, "lon": at[1] if at else None, "kind": "district"}

    # Everyday names -> the place's own row (its district row first, else any office of that name).
    for alias, (target, state) in ALIASES.items():
        hit = places.get((target, target, state)) or next(
            (v for (n, d, s), v in places.items() if n == target and s == state), None) or next(
            (v for (n, d, s), v in places.items() if d.startswith(target) and s == state and v["kind"] == "district"), None)
        if hit is None:
            print("alias target not found:", alias, "->", target, state)
            continue
        places[(alias, hit["district"], state)] = {**hit, "name": alias, "kind": "alias"}

    rows = sorted(places.values(), key=lambda v: (v["state"], v["district"], v["name"]))
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with gzip.open(OUT, "wt", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["name", "district", "state", "pincode", "lat", "lon", "kind"])
        for v in rows:
            w.writerow([v["name"], v["district"], v["state"], v["pincode"],
                        "" if v["lat"] is None else v["lat"], "" if v["lon"] is None else v["lon"], v["kind"]])
    states = defaultdict(int)
    for v in rows:
        states[v["state"]] += 1
    print(len(rows), "places in", len(states), "states/UTs ->", os.path.abspath(OUT))


if __name__ == "__main__":
    main(sys.argv[1])
