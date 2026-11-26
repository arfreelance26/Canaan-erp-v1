"""Journey Overview Report (journey_overview.py): a whole journey by any of its
trips, each trip's own overview, and Journey Profitability's money for it."""
from datetime import date

from world import fresh_trip, create_trip, complete_and_close


def _sheet(api, trip, start=None, end=None, hire=10000):
    body = {"trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
            "start_km": start, "end_km": end, "hire_amount": hire, "vehicle_id": trip["vehicle_id"]}
    return api.post(f"/trips/{trip['id']}/sheet", json=body)


def _journey(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="THRISSUR", destination="TUTICORIN", approx_km=405,
                      return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, out, start=1000, end=1830, hire=30000)
    _sheet(api, ret, hire=25000)
    return out, ret


def test_any_trip_opens_the_whole_journey(api, world):
    out, ret = _journey(api, world)
    for q in (out["trip_id"], ret["trip_id"]):
        j = api.get("/exports/journey-overview", params={"trip": q})
        assert j["head"]["trip_id"] == out["trip_id"] and j["head"]["is_journey"]
        assert [t["trip"]["trip_id"] for t in j["trips"]] == [out["trip_id"], ret["trip_id"]]
    # The plan and the money are Journey Profitability's own.
    assert j["plan"]["km"] >= 811
    m = j["money"]
    assert m["hire"] == 55000 and abs(m["km"] - 830) < 0.2 and m["empty_run"]["loaded_km"] == 741
    assert [l["trip_code"] for l in m["legs"]] == [out["trip_id"], ret["trip_id"]]
    assert m["mode"] == "Advanced" and m["day"]


def test_search_lists_one_row_per_journey(api, world):
    out, ret = _journey(api, world)
    hits = api.get("/exports/journey-overview/search", params={"q": ret["trip_id"]})
    mine = [h for h in hits if h["id"] == out["id"]]
    assert len(mine) == 1 and mine[0]["trips"] == [out["trip_id"], ret["trip_id"]]
    assert mine[0]["route"][0] == "TUTICORIN" and "COCHIN" in mine[0]["route"]
    assert not any(h["id"] == ret["id"] for h in hits)


def test_an_outstation_trip_alone_is_a_journey_of_one(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="SALEM", approx_km=300)
    j = api.get("/exports/journey-overview", params={"trip": out["trip_id"]})
    assert not j["head"]["is_journey"] and len(j["trips"]) == 1
    assert j["money"] is None               # no trip sheet yet: nothing to cost


def test_a_local_trip_has_no_journey(api, world):
    t = fresh_trip(api, world, trip_category="LOCAL")
    api.get("/exports/journey-overview", params={"trip": t["trip_id"]}, expect=404)


def test_the_journey_overview_is_admin_only(api_as):
    api_as("Accounts").get("/exports/journey-overview/search", expect=403)
