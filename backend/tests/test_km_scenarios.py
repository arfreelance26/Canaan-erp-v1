"""The km audit (2026-12-08): every trip type, end to end, the way staff work -
book the trips on Assign Trip, then press Auto Calculate on each sheet in turn
and save it. auto() below follows the Trip Sheet's Auto Calculate button step by
step (TripSheetDialog.autoCalculate) on the same server answers it reads, so a
wrong Start / End KM, a question asked when it shouldn't be (or not asked), or
km counted twice shows up here.

Places and distances are made up and the map is faked: no Geoapify calls.
"""
from datetime import date, timedelta

import pytest

from categories import EXPORT_OUTSTATION, IMPORT_OUTSTATION, legs, takes_return
from world import complete_and_close, create_trip, fresh_trip

D0 = date.today() - timedelta(days=40)
MAP = {frozenset(p): km for p, km in {
    ("COIMBATORE", "TUTICORIN"): 362, ("MADURAI", "TUTICORIN"): 153, ("SALEM", "TUTICORIN"): 369,
    ("COIMBATORE", "TIRUPUR"): 55, ("MADURAI", "VOC PORT"): 150,
}.items()}


@pytest.fixture(autouse=True)
def fake_map(monkeypatch):
    import geo_distance

    def road(oa, os_, da, ds, op=None, dp=None):
        km = MAP.get(frozenset((oa.strip().upper(), da.strip().upper())))
        if km is None:
            raise geo_distance.GeoError(f"no fake distance {oa} -> {da}")
        return {"km": float(km), "minutes": 60, "sure": True, "warnings": []}
    monkeypatch.setattr(geo_distance, "road_distance", road)


def _same(a, b):
    n = lambda s: " ".join((s or "").replace(",", " ").split()).lower()
    return bool(n(a)) and n(a) == n(b)


def auto(api, t, answer=None):
    """Press Auto Calculate on t's (new) sheet. answer: what staff type when it asks
    "Empty run to this pickup?". Returns {start, end, asked, covered, blocked, ...}."""
    t = api.get(f"/trips/{t['id']}")
    day = t["scheduled_date"]
    r = api.post(f"/trips/{t['id']}/sheet/km-check", json={"vehicle_id": t["vehicle_id"], "trip_scheduled_date": day,
                                                           "lookup_distance": True})
    if r.get("missing"):
        return {"blocked": [m["trip_code"] for m in r["missing"]]}
    cat = t["trip_category"]
    linked = api.get(f"/trips/{t['id']}/linked") if takes_return(cat) or cat == "RETURN TRIP" else None
    if cat == "RETURN TRIP" and linked and linked.get("km_on_head"):
        return {"on_head": True}
    plan = linked["planned"] if linked and takes_return(cat) else None
    n = legs(cat)
    own = float(t.get("approx_km") or 0)
    exp = r.get("expected")
    route_km = exp["one_way_km"] * n if exp and not exp.get("pending") and exp.get("legs") == n and exp.get("source") != "map" else 0
    run = (plan or {}).get("km") or own * n or route_km
    if not run > 0:
        return {"no_km": True}
    prev, out = r.get("previous"), {"asked": None, "covered": False}
    if not (prev and prev["end_km"]):
        return {"no_prev": True}
    base, empty = prev["end_km"], 0.0
    la = r.get("linked_after") or {}
    here = t["origin"]
    if cat != "RETURN TRIP" and t.get("return_of_trip_code") and (
            t["return_of_trip_code"] == prev["trip_code"] or (la.get("head_code") and la["head_code"] == prev["trip_code"])):
        out["covered"] = True
    elif cat == "RETURN TRIP" and t.get("return_of_trip_code") == prev["trip_code"]:
        empty = float(t.get("empty_km_before") or 0)
    elif prev["ends_at"] and here and not _same(prev["ends_at"], here):
        out["asked"] = prev["ends_at"]
        empty = float(answer or 0)
    start = base + empty
    end = start + run
    nxt = r.get("next")
    if nxt and nxt["start_km"] > start and end > nxt["start_km"]:
        end, out["capped"] = nxt["start_km"], nxt["trip_code"]
    return {**out, "start": start, "end": end, "run": run}


def save(api, t, km, day=None):
    t = api.get(f"/trips/{t['id']}")
    body = {"trip_sheet_no": f"TS-{t['trip_id']}", "trip_sheet_date": t["scheduled_date"],
            "trip_scheduled_date": t["scheduled_date"], "hire_amount": 10000, "vehicle_id": t["vehicle_id"],
            "start_km": km.get("start"), "end_km": km.get("end"), "km_basis": None,
            **({"skip_reason": km["skip_reason"]} if km.get("skip_reason") else {})}
    return api.post(f"/trips/{t['id']}/sheet", json=body)


def book(api, world, after=None, day=0, close=True, **kw):
    """A trip on the truck of `after` (or a fresh truck), dated D0 + day, closed
    (Close Trip done, so its sheet can go in) unless close=False."""
    kw.setdefault("scheduled_date", (D0 + timedelta(days=day)).isoformat())
    if after is None:
        t = fresh_trip(api, world, **kw)
    else:
        t = create_trip(api, world, driver_id=after["driver_id"], vehicle_id=after["vehicle_id"], **kw)
    if close:
        complete_and_close(api, t)
    else:
        api.patch(f"/trips/{t['id']}/status", json={"status": "Completed"})
    return t


def seed(api, world):
    """The truck's first sheet, typed off the odometer: an Export (back at Tuticorin at 10,000)."""
    s = book(api, world, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="KOVILPATTI", approx_km=5)
    save(api, s, {"start": 9990, "end": 10000})
    return s


# ── Import trips (one way; the sheet holds the whole journey) ──────────────────

def test_import_alone_then_a_local_trip(api, world):
    s = seed(api, world)
    imp = book(api, world, after=s, day=1, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    a = auto(api, imp)
    assert a["asked"] is None and a["start"] == 10000 and a["end"] == 10000 + 724     # there + back to base (assumed)
    save(api, imp, a)
    loc = book(api, world, after=s, day=3, trip_category="LOCAL", origin="TUTICORIN", destination="SWAMINATHAM",
               approx_km=30, return_of_trip_id=imp["id"], empty_km_before=362, empty_km_source="back")
    b = auto(api, loc)
    assert b["covered"] and b["asked"] is None and b["start"] == 10724 and b["end"] == 10724 + 60   # Local: x 2


def test_import_with_a_return_load_back_to_base_then_an_export(api, world):
    """The journey ends at base on the Return Load: the next trip must start at the
    Import sheet's End KM with no question (its sheet holds the whole journey)."""
    s = seed(api, world)
    imp = book(api, world, after=s, day=1, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    ret = book(api, world, after=s, day=2, trip_category="RETURN TRIP", origin="TIRUPUR", destination="TUTICORIN",
               approx_km=330, return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="map")
    a = auto(api, imp)
    assert a["start"] == 10000 and a["end"] == 10000 + 362 + 55 + 330
    save(api, imp, a)
    assert auto(api, ret) == {"on_head": True}
    save(api, ret, {})                                   # its sheet carries no km
    exp = book(api, world, after=s, day=4, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="MADURAI", approx_km=153)
    b = auto(api, exp)
    assert b["asked"] is None, f"asked for an empty run from {b['asked']} - the Import sheet already ends back at base"
    assert b["start"] == 10747


def test_open_journey_closed_by_an_export(api, world):
    s = seed(api, world)
    imp = book(api, world, after=s, day=1, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    ret = book(api, world, after=s, day=2, trip_category="RETURN TRIP", origin="TIRUPUR", destination="MADURAI",
               approx_km=176, return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="map")
    exp = book(api, world, after=s, day=4, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
               approx_km=362, return_of_trip_id=ret["id"], empty_km_before=153, empty_km_source="back")
    a = auto(api, imp)
    assert a["end"] == 10000 + 362 + 55 + 176 + 153
    save(api, imp, a)
    save(api, ret, {})
    b = auto(api, exp)
    assert b["covered"] and b["asked"] is None and b["start"] == a["end"] and b["end"] == a["end"] + 724


def test_import_sheet_saved_before_its_return_load_is_booked(api, world):
    s = seed(api, world)
    imp = book(api, world, after=s, day=1, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    save(api, imp, auto(api, imp))                       # 724: back to base, assumed
    book(api, world, after=s, day=2, trip_category="RETURN TRIP", origin="TIRUPUR", destination="MADURAI",
         approx_km=176, return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="map")
    ch = api.get(f"/trips/{imp['id']}/linked")["journey_changed"]
    assert ch and ch["saved_km"] == 724 and ch["planned_km"] == 362 + 55 + 176 + 153


# ── Round trips (Export, Local, Local CFS) and one-way Shifting ────────────────

def test_local_then_import_asks_nothing(api, world):
    s = seed(api, world)
    loc = book(api, world, after=s, day=1, trip_category="LOCAL", origin="TUTICORIN", destination="SWAMINATHAM", approx_km=30)
    a = auto(api, loc)
    assert a["asked"] is None and a["end"] == 10060
    save(api, loc, a)
    imp = book(api, world, after=s, day=2, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    b = auto(api, imp)
    assert b["asked"] is None and b["start"] == 10060


def test_shifting_chain_asks_for_the_run_between(api, world):
    s = seed(api, world)
    sh1 = book(api, world, after=s, day=1, trip_category="SHIFTING", origin="TUTICORIN", destination="VOC PORT", approx_km=8)
    a = auto(api, sh1)
    assert a["asked"] is None and a["end"] == 10008
    save(api, sh1, a)
    sh2 = book(api, world, after=s, day=2, trip_category="SHIFTING", origin="SANS CFS", destination="VOC PORT", approx_km=21)
    b = auto(api, sh2, answer=6)
    assert b["asked"] == "VOC PORT" and b["start"] == 10014 and b["end"] == 10035   # one way; 6 km empty before it


def test_local_cfs_then_shifting_from_a_cfs(api, world):
    s = seed(api, world)
    lc = book(api, world, after=s, day=1, trip_category="LOCAL CFS", origin="TUTICORIN", destination="AS CFS", approx_km=16)
    a = auto(api, lc)
    assert a["end"] == 10032
    save(api, lc, a)
    sh = book(api, world, after=s, day=2, trip_category="SHIFTING", origin="AS CFS", destination="VOC PORT", approx_km=16)
    b = auto(api, sh, answer=16)
    assert b["asked"] == "TUTICORIN"                      # back at base after the Local CFS trip


# ── Order, gaps and the worst cases ──────────────────────────────────────────

def test_a_completed_trip_with_no_sheet_blocks_the_next(api, world):
    s = seed(api, world)
    first = book(api, world, after=s, day=1, trip_category="LOCAL", origin="TUTICORIN", destination="SWAMINATHAM", approx_km=30)
    second = book(api, world, after=s, day=2, trip_category="LOCAL", origin="TUTICORIN", destination="ALLIKULAM", approx_km=25)
    assert auto(api, second) == {"blocked": [first["trip_id"]]}


def test_an_earlier_sheet_entered_late_is_capped_by_the_next(api, world):
    s = seed(api, world)
    first = book(api, world, after=s, day=1, trip_category="LOCAL", origin="TUTICORIN", destination="SWAMINATHAM", approx_km=30)
    second = book(api, world, after=s, day=2, trip_category="LOCAL", origin="TUTICORIN", destination="ALLIKULAM", approx_km=25)
    # Out of order is blocked; Admin may save it anyway, with a reason.
    with pytest.raises(AssertionError, match="Enter the trip sheet for"):
        save(api, second, {"start": 10050, "end": 10100})
    save(api, second, {"start": 10050, "end": 10100, "skip_reason": "pytest: sheet came in late"})
    a = auto(api, first)
    assert a["start"] == 10000 and a["end"] == 10050 and a["capped"] == second["trip_id"]


def test_cancelling_the_trip_after_an_import_reopens_its_journey(api, world):
    s = seed(api, world)
    imp = book(api, world, after=s, day=1, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    exp = book(api, world, after=s, day=3, close=False, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="MADURAI",
               approx_km=153, return_of_trip_id=imp["id"], empty_km_before=362, empty_km_source="back")
    api.patch(f"/trips/{exp['id']}/status", json={"status": "Cancelled"})
    c = api.get(f"/trips/return-candidate?vehicle_id={imp['vehicle_id']}")
    assert c and c["trip_code"] == imp["trip_id"]          # asked again on the next booking


def test_a_typo_in_a_local_routes_km_is_caught(api, world):
    """Allikulam's route says 344 km (a typo: ~25). A Local trip's Auto Calculate
    must not fill 688 km without a word."""
    s = seed(api, world)
    loc = book(api, world, after=s, day=1, trip_category="LOCAL", origin="TUTICORIN", destination="ALLIKULAM", approx_km=344)
    a = auto(api, loc)
    r = api.post(f"/trips/{loc['id']}/sheet/km-check", json={"vehicle_id": loc["vehicle_id"], "start_km": a["start"], "end_km": a["end"]})
    assert r["warnings"], f"Auto Calculate filled {a['end'] - a['start']:.0f} km for a Local trip with no warning"


def test_return_load_after_an_import_sheet_that_ended_at_its_drop(api, world):
    """An old-style Import sheet saved one way (ending at Coimbatore), then a Return
    Load: the Return Load carries its own km - its sheet starts at the Import's
    End KM + the empty run to its pickup."""
    s = seed(api, world)
    imp = book(api, world, after=s, day=1, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    save(api, imp, {"start": 10000, "end": 10362})        # typed: one way
    ret = book(api, world, after=s, day=2, trip_category="RETURN TRIP", origin="TIRUPUR", destination="TUTICORIN",
               approx_km=330, return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="map")
    a = auto(api, ret)
    assert a.get("on_head") is None and a["start"] == 10362 + 55 and a["end"] == 10362 + 55 + 330


def test_an_old_outstation_both_ways_sheet_ends_back_at_base(api, world):
    s = seed(api, world)
    old = book(api, world, after=s, day=1, trip_category="OUTSTATION", origin="TUTICORIN", destination="MADURAI", approx_km=153)
    t = api.get(f"/trips/{old['id']}")
    api.post(f"/trips/{old['id']}/sheet", json={"trip_sheet_no": f"TS-{t['trip_id']}", "trip_sheet_date": t["scheduled_date"],
                                                "trip_scheduled_date": t["scheduled_date"], "hire_amount": 10000,
                                                "vehicle_id": t["vehicle_id"], "start_km": 10000, "end_km": 10306, "km_basis": "two_way"})
    nxt = book(api, world, after=s, day=3, trip_category="LOCAL", origin="TUTICORIN", destination="SWAMINATHAM", approx_km=30,
               return_of_trip_id=old["id"], empty_km_before=0, empty_km_source="same")
    b = auto(api, nxt)
    assert b["asked"] is None and b["start"] == 10306


def test_export_then_shifting_from_the_port(api, world):
    s = seed(api, world)
    sh = book(api, world, after=s, day=1, trip_category="SHIFTING", origin="VOC PORT", destination="SANS CFS", approx_km=21)
    b = auto(api, sh, answer=5)
    assert b["asked"] == "TUTICORIN" and b["start"] == 10005 and b["end"] == 10026   # the 5 km is Shifting's own empty run


def test_journey_closed_away_from_base_then_the_next_trip(api, world):
    """Import -> Return Load to Madurai -> a Shifting job closes the journey from VOC
    Port (150 km on the Import's journey). The Shifting sheet starts right where the
    Import sheet ended - no question; the next trip after it is asked from its drop."""
    s = seed(api, world)
    imp = book(api, world, after=s, day=1, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=362)
    ret = book(api, world, after=s, day=2, trip_category="RETURN TRIP", origin="TIRUPUR", destination="MADURAI",
               approx_km=176, return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="map")
    sh = book(api, world, after=s, day=4, trip_category="SHIFTING", origin="VOC PORT", destination="SANS CFS",
              approx_km=21, return_of_trip_id=ret["id"], empty_km_before=150, empty_km_source="direct")
    a = auto(api, imp)
    assert a["end"] == 10000 + 362 + 55 + 176 + 150
    save(api, imp, a)
    save(api, ret, {})
    b = auto(api, sh)
    assert b["covered"] and b["start"] == a["end"] and b["end"] == a["end"] + 21
