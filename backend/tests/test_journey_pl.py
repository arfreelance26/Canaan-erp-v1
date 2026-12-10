"""Journey Profitability (journey_pl.py): an Outstation trip and its Return
Trips as one row; any other trip a journey of one; the same money as
Profitability."""
from datetime import date

from world import fresh_trip, create_trip, complete_and_close


def _sheet(api, trip, start=None, end=None, hire=10000):
    body = {"trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
            "start_km": start, "end_km": end, "hire_amount": hire, "vehicle_id": trip["vehicle_id"]}
    return api.post(f"/trips/{trip['id']}/sheet", json=body)


def _period():
    t = date.today()
    return {"start_date": t.replace(day=1).isoformat(), "end_date": t.isoformat(), "mode": "Advanced"}


def _journeys(api, **extra):
    from urllib.parse import urlencode
    return api.get(f"/pl-summary/journeys?{urlencode({**_period(), **extra})}")


def test_a_journey_is_one_row_with_its_return_trips(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="THRISSUR", destination="TUTICORIN", approx_km=405,
                      return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, out, start=1000, end=1830, hire=30000)
    _sheet(api, ret, hire=25000)

    data = _journeys(api, search=out["trip_id"])
    rows = [j for j in data["journeys"] if j["head_trip_db_id"] == out["id"]]
    assert len(rows) == 1
    j = rows[0]
    assert j["is_journey"] and j["trips"] == 2 and [l["trip_code"] for l in j["legs"]] == [out["trip_id"], ret["trip_id"]]
    assert j["hire"] == 55000 and abs(j["km"] - 830) < 0.2          # the whole Outstation sheet
    # Loaded 336 + 405 (the Approx KM); the sheet's other 89 km are its empty running.
    assert j["planned_km"] == 811 and j["empty_km"] == 89 and j["empty_run"]["loaded_km"] == 741
    # The Return Trip isn't a row of its own.
    assert not any(x["head_trip_db_id"] == ret["id"] for x in _journeys(api)["journeys"])

    # Same money as Profitability's two trip rows.
    from urllib.parse import urlencode
    trips = api.get(f"/pl-summary/computed?{urlencode(_period())}")["trips"]
    pl = [t for t in trips if t["trip_id"] in (out["id"], ret["id"])]
    assert round(sum(t["hire_amount"] for t in pl), 2) == j["hire"]
    assert sorted(t["total_km"] for t in pl) == [336, 405]
    finals = [t["money"]["final_profit"] for t in pl]
    if all(f is not None for f in finals) and j["empty_run"]["final_profit"] is not None:
        assert abs(sum(finals) + j["empty_run"]["final_profit"] - j["final_profit"]) < 0.05


def test_a_trip_on_its_own_is_a_journey_of_one(api, world):
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE", approx_km=373)
    complete_and_close(api, t)
    _sheet(api, t, start=2000, end=2746)
    j = [x for x in _journeys(api, search=t["trip_id"])["journeys"] if x["head_trip_db_id"] == t["id"]][0]
    assert not j["is_journey"] and j["trips"] == 1 and j["km"] == 746
    assert j["planned_km"] == 746 and j["closing"]["why"] == "back"


def test_a_return_trip_waits_for_its_outstation_sheet(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      approx_km=405, return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, ret)
    data = _journeys(api)
    assert ret["trip_id"] in data["totals"]["waiting_return_trips"]
    assert not any(x["head_trip_db_id"] in (out["id"], ret["id"]) for x in data["journeys"])


def test_a_trip_alone_shows_the_trip_and_the_empty_return(api, world):
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="NAMAKKAL", approx_km=330)
    complete_and_close(api, t)
    _sheet(api, t, start=5000, end=5710)
    j = [x for x in _journeys(api, search=t["trip_id"])["journeys"] if x["head_trip_db_id"] == t["id"]][0]
    assert j["alone"]["trip_km"] == 330 and j["alone"]["empty_km"] == 380
    assert j["closing"] == {"why": "back", "from": "NAMAKKAL", "to": "TUTICORIN", "km": 380}
    assert j["empty_km"] == 380


def test_measure_splits_a_trip_without_route_km(api, world, monkeypatch):
    import geo_distance, trip_km
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="NAMAKKAL")
    complete_and_close(api, t)
    _sheet(api, t, start=5000, end=5710)
    j = [x for x in _journeys(api, search=t["trip_id"])["journeys"] if x["head_trip_db_id"] == t["id"]][0]
    trip_km._GEO_CACHE.clear()
    monkeypatch.setattr(geo_distance, "road_distance", lambda *a: {"km": 331.6, "sure": True, "warnings": []})
    r = api.post(f"/pl-summary/journeys/{t['id']}/measure")["alone"]
    assert r["trip_km"] + r["empty_km"] == 710
    if j["alone"] is None:              # no route km on record: measured on the map
        assert r["trip_km"] == 332 and r["empty_km"] == 378


def test_each_trip_carries_its_running_cost_per_km(api, world):
    t = fresh_trip(api, world, trip_category="OUTSTATION", approx_km=330)
    complete_and_close(api, t)
    _sheet(api, t, start=5000, end=5710)
    for mode in ("Manual", "Basic", "Advanced"):
        j = [x for x in _journeys(api, search=t["trip_id"], mode=mode)["journeys"] if x["head_trip_db_id"] == t["id"]][0]
        leg = j["legs"][0]
        assert {"cost_per_km", "diesel_rate", "split_rates", "costs_include_diesel"} <= set(leg)
        if leg["cost_per_km"] is not None and leg["final_profit"] is not None:
            assert abs((leg["hire"] - leg["trip_expenses"] - leg["final_profit"]) - leg["km"] * leg["cost_per_km"]) < 1


def test_a_trip_lists_its_sheet_expenses(api, world):
    t = fresh_trip(api, world, trip_category="OUTSTATION", approx_km=330)
    complete_and_close(api, t)
    body = {"trip_sheet_no": f"TS-{t['trip_id']}", "trip_sheet_date": date.today().isoformat(), "vehicle_id": t["vehicle_id"],
            "start_km": 5000, "end_km": 5710, "hire_amount": 30000, "toll_charges": 1200, "parking_expense": 300}
    api.post(f"/trips/{t['id']}/sheet", json=body)
    leg = [x for x in _journeys(api, search=t["trip_id"])["journeys"] if x["head_trip_db_id"] == t["id"]][0]["legs"][0]
    lines = {i["label"]: i["amount"] for i in leg["expense_lines"]}
    assert lines.get("Toll Charges") == 1200 and lines.get("Parking") == 300
    assert round(sum(lines.values()), 2) == leg["trip_expenses"] and leg["hire_gross"] == 30000


def test_the_km_between_sheets_go_to_the_journey_after_them(api, world, db):
    """Tuticorin -> Coimbatore, then the truck's next trip starts 55 km on, at
    Tiruppur: those 55 km (on no sheet) are the run to the next journey's pickup,
    charged to it - as Profitability does (decided 2026-11-28); the totals tie."""
    a = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE", approx_km=373)
    complete_and_close(api, a)
    # Old data, booked before the "no Return Load?" rule (2026-12-08): not linked.
    b = fresh_trip(api, world, trip_category="OUTSTATION", origin="TIRUPPUR", destination="MADURAI", approx_km=172)
    import models
    tb = db.get(models.Trip, b["id"])
    tb.vehicle_id, tb.driver_id = a["vehicle_id"], a["driver_id"]
    db.commit()
    b = {**b, "vehicle_id": a["vehicle_id"], "driver_id": a["driver_id"]}
    complete_and_close(api, b)
    _sheet(api, a, start=10000, end=10373)
    _sheet(api, b, start=10428, end=10600)
    data = _journeys(api)
    ja = next(j for j in data["journeys"] if j["head_trip_db_id"] == a["id"])
    jb = next(j for j in data["journeys"] if j["head_trip_db_id"] == b["id"])
    assert ja["gap_km"] == 0 and ja["km"] == 373
    assert jb["gap_km"] == 55 and jb["km"] == 227 and jb["empty_km"] == 55
    (g,) = jb["gaps"]
    assert (g["from_trip"], g["to_trip"], g["km"], g["inside"]) == (a["trip_id"], b["trip_id"], 55, False)
    assert (g["from"], g["to"]) == ("COIMBATORE", "TIRUPPUR")
    if g["final_profit"] is not None and jb["final_profit"] is not None:
        leg = jb["legs"][0]
        assert abs(jb["final_profit"] - (leg["final_profit"] + g["final_profit"])) < 0.05
    rc = data["totals"]["reconcile"]
    if rc:
        assert abs(rc["profitability"] + rc["between_sheets"] + rc["returns_elsewhere"] + rc["returns_from_outside"]
                   + rc["other"] - rc["journeys"]) < 0.05
        assert abs(rc["other"]) < 0.05 and abs(rc["between_sheets"]) < 0.05
    # Truck / Trip Profitability: the same 55 km on the same trip (b), the same money.
    from urllib.parse import urlencode
    computed = api.get(f"/pl-summary/computed?{urlencode(_period())}")
    truck = next(x for x in computed["trucks"] if x["truck_id"] == a["vehicle_id"])
    assert [(x["trip_id"], x["km"]) for x in truck["money"]["gaps"]] == [(b["id"], 55)]
    row = next(x for x in computed["empties"] if x["kind"] == "between" and x["truck_id"] == a["vehicle_id"])
    assert (row["from"], row["to"], row["km"]) == ("COIMBATORE", "TIRUPPUR", 55)


def test_only_journeys_with_return_trips(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="THRISSUR", destination="TUTICORIN", approx_km=405,
                      return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    complete_and_close(api, ret)
    alone = fresh_trip(api, world, trip_category="OUTSTATION", approx_km=200)
    complete_and_close(api, alone)
    _sheet(api, out, start=20000, end=20830)
    _sheet(api, ret)
    _sheet(api, alone, start=1000, end=1400)
    data = _journeys(api, only_journeys="true")
    assert data["journeys"] and all(j["is_journey"] for j in data["journeys"])
    assert any(j["head_trip_db_id"] == out["id"] for j in data["journeys"])
    assert data["totals"]["journeys"] == len(data["journeys"]) and data["totals"]["reconcile"] is None


def test_a_typo_approx_km_does_not_split_a_journey(api, world):
    """Approx KM 47,400 on an 800 km sheet: the trip gets its sheet's km and the
    journey shows the typo instead of a made-up split."""
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=47400)
    complete_and_close(api, t)
    _sheet(api, t, start=30000, end=30800)
    j = next(x for x in _journeys(api, search=t["trip_id"])["journeys"] if x["head_trip_db_id"] == t["id"])
    leg = j["legs"][0]
    assert leg["km"] == 800 and leg["km_source"] == "sheet" and leg["planned_km"] is None
    assert leg["km_ignored"]["km"] == 47400 and j["alone"] is None
    assert any("47,400 ignored" in f for f in j["flags"])


def test_the_journey_excel_matches_the_page(api, world):
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE", approx_km=373)
    complete_and_close(api, t)
    _sheet(api, t, start=40000, end=40746, hire=40000)
    p = _period()
    page = _journeys(api)
    rep = api.get("/exports/resource-report/preview", params={"kind": "journeyprofit", "resource_type": "Advanced",
                                                               "from_date": p["start_date"], "to_date": p["end_date"]})["report"]
    assert int(rep["kpis"][0]["value"]) == page["totals"]["journeys"]
    assert abs(float(rep["kpis"][1]["value"].replace("₹", "").replace(",", "")) - page["totals"]["hire"]) < 0.01
    assert any(t["trip_id"] in str(row) for item in rep["items"] for tb in item["tables"] for row in tb["rows"])
    x = api.get("/exports/resource-report", params={"kind": "journeyprofit", "resource_type": "Advanced"})
    assert x.status_code == 200 and x.content[:2] == b"PK"
    # The Summary's comparison and truck tables add up to the page's journeys.
    tb = {x["title"]: x for x in rep["tables"]}
    types = tb["WITH RETURN LOADS AGAINST WITHOUT"]["rows"]
    counted = [j for j in page["journeys"] if not j["excluded_from_totals"]]
    assert sum(r[1] for r in types) == len(counted)
    assert sum(r[2] for r in tb["BY TRUCK"]["rows"]) == len(counted)
    assert any(r[1] == t["vehicle_id"] for r in tb["BY TRUCK"]["rows"])


def test_the_journey_excel_is_admin_only(api_as):
    api_as("Accounts").get("/exports/resource-report/preview", params={"kind": "journeyprofit"}, expect=403)
