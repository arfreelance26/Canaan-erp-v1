"""Assign Trip, a Return Trip: attached to the truck's last Outstation trip (or
the Return Trip before it, a chain), and the empty run from that trip's drop to
this trip's pickup (GET /trips/return-candidate, POST /trips/empty-run-km)."""
from world import fresh_trip, create_trip


def _outward(api, world, **extra):
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE", **extra)
    api.patch(f"/trips/{t['id']}/status", json={"status": "Completed"})
    return t


def _return(api, world, after, **extra):
    body = {"origin": "TIRUPPUR", "destination": "MADURAI", **extra}
    return create_trip(api, world, trip_category="RETURN TRIP",
                       driver_id=after["driver_id"], vehicle_id=after["vehicle_id"], **body)


def test_the_last_outstation_trip_is_offered(api, world):
    out = _outward(api, world)
    c = api.get(f"/trips/return-candidate?vehicle_id={out['vehicle_id']}")
    assert c["trip_code"] == out["trip_id"] and c["destination"] == "COIMBATORE"


def test_no_offer_when_the_last_trip_is_not_outstation(api, world):
    t = fresh_trip(api, world)                       # LOCAL
    assert api.get(f"/trips/return-candidate?vehicle_id={t['vehicle_id']}") is None


def test_attach_and_chain(api, world):
    out = _outward(api, world)
    r1 = _return(api, world, out, return_of_trip_id=out["id"], empty_km_before=55, empty_km_source="map")
    assert r1["return_of_trip_id"] == out["id"] and r1["return_of_trip_code"] == out["trip_id"]
    assert r1["return_of_destination"] == "COIMBATORE" and float(r1["empty_km_before"]) == 55
    api.patch(f"/trips/{r1['id']}/status", json={"status": "Completed"})
    # The outward trip is taken now: the chain goes on from the Return Trip.
    c = api.get(f"/trips/return-candidate?vehicle_id={out['vehicle_id']}")
    assert c["trip_code"] == r1["trip_id"]
    # A second Return Trip can't attach to the same trip.
    r2 = _return(api, world, out, origin="MADURAI", destination="TUTICORIN")
    res = api.put(f"/trips/{r2['id']}", json={"trip_id": r2["trip_id"], "booking_reference_no": r2["booking_reference_no"],
                                              "return_of_trip_id": out["id"]}, expect=422)
    assert "already has a Return Load" in str(res)
    ok = api.put(f"/trips/{r2['id']}", json={"trip_id": r2["trip_id"], "booking_reference_no": r2["booking_reference_no"],
                                             "return_of_trip_id": r1["id"], "empty_km_before": 0, "empty_km_source": "same"})
    assert ok["return_of_trip_code"] == r1["trip_id"] and float(ok["empty_km_before"]) == 0


def test_only_return_trips_and_the_same_truck(api, world):
    out = _outward(api, world)
    other = fresh_trip(api, world, trip_category="OUTSTATION")
    api.patch(f"/trips/{other['id']}/status", json={"status": "Completed"})
    r = _return(api, world, out)
    res = api.put(f"/trips/{r['id']}", json={"trip_id": r["trip_id"], "booking_reference_no": r["booking_reference_no"],
                                             "return_of_trip_id": other["id"]}, expect=422)
    assert "another truck" in str(res)
    api.patch(f"/trips/{r['id']}/status", json={"status": "Completed"})
    # A Local trip may follow an Outstation trip with no Return Load (2026-12-08):
    # linked, its empty run kept.
    t = create_trip(api, world, trip_category="LOCAL", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                    return_of_trip_id=out["id"], empty_km_before=30, empty_km_source="typed")
    assert t["return_of_trip_id"] == out["id"] and float(t["empty_km_before"]) == 30


def test_typed_empty_run_says_who(api, world):
    out = _outward(api, world)
    r = _return(api, world, out, return_of_trip_id=out["id"], empty_km_before=60,
                empty_km_source="typed", empty_km_by="Someone Else")
    assert r["empty_km_source"] == "typed" and r["empty_km_by"] and r["empty_km_by"] != "Someone Else"


def test_empty_run_is_measured_drop_to_pickup(api_as, api, world, monkeypatch):
    import geo_distance
    out = _outward(api, world)
    seen = {}

    def fake(oa, os_, da, ds, op, dp):
        seen["ends"] = (oa, da)
        return {"km": 54.6, "sure": True, "warnings": []}
    monkeypatch.setattr(geo_distance, "road_distance", fake)
    cm = api_as("Commercial Manager")
    res = cm.post("/trips/empty-run-km", json={"from_trip_id": out["id"], "origin": "TIRUPPUR"})
    assert res["km"] == 54.6 and not res["same"] and seen["ends"] == ("COIMBATORE", "TIRUPPUR")
    # Same place: 0 km, no lookup.
    seen.clear()
    same = cm.post("/trips/empty-run-km", json={"from_trip_id": out["id"], "origin": " coimbatore "})
    assert same["km"] == 0 and same["same"] and not seen
    api_as("Accounts").post("/trips/empty-run-km", json={"from_trip_id": out["id"], "origin": "X"}, expect=403)
