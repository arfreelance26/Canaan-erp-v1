"""Assign Trip, an Outstation trip after an Outstation trip with no Return
Trip: the old trip is confirmed as "no Return Trip", and the empty run before
the new one - back to base (the old trip's own km), or, starting elsewhere,
straight from the drop vs back to base and on (POST /trips/after-outstation-km)."""
from world import fresh_trip, create_trip


def _first(api, world, **extra):
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE",
                   approx_km=373, **extra)
    api.patch(f"/trips/{t['id']}/status", json={"status": "Completed"})
    return t


def _next(api, world, after, **extra):
    body = {"origin": "TUTICORIN", "destination": "CHENNAI", **extra}
    return create_trip(api, world, trip_category="OUTSTATION", driver_id=after["driver_id"],
                       vehicle_id=after["vehicle_id"], **body)


def test_booking_after_it_confirms_no_return_trip(api, world):
    t1 = _first(api, world)
    c = api.get(f"/trips/return-candidate?vehicle_id={t1['vehicle_id']}")
    assert c["trip_code"] == t1["trip_id"] and c["category"] == "OUTSTATION" and c["approx_km"] == 373
    t2 = _next(api, world, t1, return_of_trip_id=t1["id"], empty_km_before=373, empty_km_source="back")
    assert t2["return_of_trip_code"] == t1["trip_id"] and t2["return_of_category"] == "OUTSTATION"
    assert float(t2["empty_km_before"]) == 373 and t2["empty_km_source"] == "back"
    old = api.get(f"/trips/{t1['id']}")
    assert old["no_return_confirmed_by"] and old["no_return_confirmed_at"]


def test_a_return_trip_booked_later_replaces_the_no(api, world):
    t1 = _first(api, world)
    t2 = _next(api, world, t1, return_of_trip_id=t1["id"])
    api.patch(f"/trips/{t2['id']}/status", json={"status": "Completed"})
    r = create_trip(api, world, trip_category="RETURN TRIP", driver_id=t1["driver_id"], vehicle_id=t1["vehicle_id"],
                    origin="TIRUPPUR", destination="MADURAI")
    ok = api.put(f"/trips/{r['id']}", json={"trip_id": r["trip_id"], "booking_reference_no": r["booking_reference_no"],
                                            "return_of_trip_id": t1["id"]})
    assert ok["return_of_trip_code"] == t1["trip_id"]
    assert api.get(f"/trips/{t2['id']}")["return_of_trip_id"] is None
    assert api.get(f"/trips/{t1['id']}")["no_return_confirmed_by"] is None


def test_outstation_only_after_outstation(api, world):
    t1 = fresh_trip(api, world, trip_category="RETURN TRIP")
    api.patch(f"/trips/{t1['id']}/status", json={"status": "Completed"})
    t2 = _next(api, world, t1)
    res = api.put(f"/trips/{t2['id']}", json={"trip_id": t2["trip_id"], "booking_reference_no": t2["booking_reference_no"],
                                              "return_of_trip_id": t1["id"]}, expect=422)
    assert "not an Outstation trip" in str(res)


def test_back_to_base_is_the_old_trips_own_km(api, api_as, world, monkeypatch):
    import geo_distance
    t1 = _first(api, world)
    monkeypatch.setattr(geo_distance, "road_distance", lambda *a: (_ for _ in ()).throw(AssertionError("no lookup")))
    res = api_as("Commercial Manager").post("/trips/after-outstation-km",
                                            json={"from_trip_id": t1["id"], "origin": " tuticorin "})
    assert res["case"] == "back" and res["km"] == 373


def test_elsewhere_gives_both_ways(api, api_as, world, monkeypatch):
    import geo_distance
    t1 = _first(api, world)
    km = {("COIMBATORE", "CHENNAI"): 505.0, ("TUTICORIN", "CHENNAI"): 600.2}
    monkeypatch.setattr(geo_distance, "road_distance",
                        lambda oa, os_, da, ds, op, dp: {"km": km[(oa, da)], "sure": True, "warnings": []})
    res = api_as("Commercial Manager").post("/trips/after-outstation-km",
                                            json={"from_trip_id": t1["id"], "origin": "CHENNAI"})
    assert res["case"] == "choose" and res["direct_km"] == 505.0
    assert res["back_km"] == 373 and res["onward_km"] == 600.2 and res["via_km"] == 973.2
    api_as("Accounts").post("/trips/after-outstation-km", json={"from_trip_id": t1["id"], "origin": "X"}, expect=403)


def test_the_outstation_sheet_sees_what_comes_after(api, world):
    t1 = _first(api, world)
    assert api.get(f"/trips/{t1['id']}/linked")["after"] == []
    r1 = create_trip(api, world, trip_category="RETURN TRIP", driver_id=t1["driver_id"], vehicle_id=t1["vehicle_id"],
                     origin="TIRUPPUR", destination="MADURAI", return_of_trip_id=t1["id"],
                     empty_km_before=55, empty_km_source="map")
    api.patch(f"/trips/{r1['id']}/status", json={"status": "Completed"})
    r2 = create_trip(api, world, trip_category="RETURN TRIP", driver_id=t1["driver_id"], vehicle_id=t1["vehicle_id"],
                     origin="MADURAI", destination="TUTICORIN", return_of_trip_id=r1["id"])
    got = api.get(f"/trips/{t1['id']}/linked")
    assert [a["trip_code"] for a in got["after"]] == [r1["trip_id"], r2["trip_id"]]
    assert got["after"][0]["empty_km_before"] == 55 and got["after"][0]["has_sheet"] is False
    assert got["after"][0]["approx_km"] == 40
    assert got["no_return_confirmed_by"] is None
    api.get("/trips/999999999/linked", expect=404)


def test_the_outstation_sheet_sees_no_return_trip(api, world):
    t1 = _first(api, world)
    t2 = _next(api, world, t1, return_of_trip_id=t1["id"], empty_km_before=373, empty_km_source="back")
    got = api.get(f"/trips/{t1['id']}/linked")
    assert got["after"][0]["trip_code"] == t2["trip_id"] and got["after"][0]["category"] == "OUTSTATION"
    assert got["no_return_confirmed_by"]
