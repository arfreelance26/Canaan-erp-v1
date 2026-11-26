"""Trips booked ahead on one truck (out1, out2, out3, each marked "no Return
Trip" when the next was booked), and their Return Trips booked later, out of
order: each slots in after its trip by date, replacing the "no" (GET
/trips/return-candidate, GET /trips/return-options)."""
from datetime import date, timedelta

from world import add_sheet, create_trip, fresh_trip

BASE = date.today() - timedelta(days=40)


def _day(n):
    return (BASE + timedelta(days=n)).isoformat()


def _done(api, t):
    api.patch(f"/trips/{t['id']}/status", json={"status": "Completed"})
    return t


def _three(api, world):
    out1 = _done(api, fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE",
                                 approx_km=373, scheduled_date=_day(1)))
    same = {"driver_id": out1["driver_id"], "vehicle_id": out1["vehicle_id"], "trip_category": "OUTSTATION",
            "origin": "TUTICORIN"}
    out2 = _done(api, create_trip(api, world, destination="CHENNAI", scheduled_date=_day(5),
                                  return_of_trip_id=out1["id"], empty_km_before=373, empty_km_source="back", **same))
    out3 = _done(api, create_trip(api, world, destination="MADURAI", scheduled_date=_day(10),
                                  return_of_trip_id=out2["id"], empty_km_before=600, empty_km_source="back", **same))
    return out1, out2, out3


def _ret(api, world, after, day, **extra):
    return _done(api, create_trip(api, world, trip_category="RETURN TRIP", driver_id=after["driver_id"],
                                  vehicle_id=after["vehicle_id"], origin="X", destination="TUTICORIN",
                                  scheduled_date=_day(day), **extra))


def _cand(api, out, day):
    return api.get(f"/trips/return-candidate?vehicle_id={out['vehicle_id']}&scheduled_date={_day(day)}")


def test_return_trips_booked_out_of_order_slot_in(api, world):
    out1, out2, out3 = _three(api, world)
    # out2's Return Trip, dated between out2 and out3: offered out2, replacing its "no".
    c = _cand(api, out1, 7)
    assert c["trip_code"] == out2["trip_id"] and c["replaces"]["trip_code"] == out3["trip_id"]
    assert c["admin_only"] is False and c["warning"] is None
    r2 = _ret(api, world, out1, 7, return_of_trip_id=out2["id"])
    assert r2["return_of_trip_code"] == out2["trip_id"]
    o3 = api.get(f"/trips/{out3['id']}")
    assert o3["return_of_trip_id"] is None and o3["empty_km_before"] is None
    assert api.get(f"/trips/{out2['id']}")["no_return_confirmed_by"] is None
    # out3's Return Trip after it; then out1's, dated between out1 and out2.
    assert _cand(api, out1, 12)["trip_code"] == out3["trip_id"]
    _ret(api, world, out1, 12, return_of_trip_id=out3["id"])
    c = _cand(api, out1, 3)
    assert c["trip_code"] == out1["trip_id"] and c["replaces"]["trip_code"] == out2["trip_id"]
    _ret(api, world, out1, 3, return_of_trip_id=out1["id"])
    # Three journeys, each an Outstation trip and its own Return Trip.
    for o in (out1, out2, out3):
        after = api.get(f"/trips/{o['id']}/linked")["after"]
        assert len(after) == 1 and after[0]["category"] == "RETURN TRIP"
    # Every Outstation trip has its Return Trip now: only the Return Trips (a chain) are offered.
    opts = api.get(f"/trips/return-options?vehicle_id={out1['vehicle_id']}&scheduled_date={_day(20)}")
    assert opts and all(o["category"] == "RETURN TRIP" for o in opts)


def test_options_list_the_trucks_trips_with_date_warnings(api, world):
    out1, out2, out3 = _three(api, world)
    opts = api.get(f"/trips/return-options?vehicle_id={out1['vehicle_id']}&scheduled_date={_day(7)}")
    by = {o["trip_code"]: o for o in opts}
    assert [o["trip_code"] for o in opts][:3] == [out3["trip_id"], out2["trip_id"], out1["trip_id"]]
    assert by[out2["trip_id"]]["suggested"] and not by[out1["trip_id"]]["suggested"]
    assert "dated before" in by[out3["trip_id"]]["warning"]
    assert out2["trip_id"] in by[out1["trip_id"]]["warning"]          # out2 runs between
    assert by[out2["trip_id"]]["warning"] is None


def test_after_the_sheet_is_in_only_admin_and_the_sheet_is_flagged(api, api_as, world):
    out1, out2, _ = _three(api, world)
    api.post(f"/trips/{out1['id']}/close", json={"trip_completed_date": _day(2), "hire_amount": 12000,
                                                 "billing_amount": 12000, "payment_type": "Credit",
                                                 "closure_remarks": "pytest"})
    add_sheet(api, out1)
    c = _cand(api, out1, 3)
    assert c["trip_code"] == out1["trip_id"] and c["sheet_in"] and c["admin_only"]
    r = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out1["driver_id"], vehicle_id=out1["vehicle_id"],
                    origin="X", destination="TUTICORIN", scheduled_date=_day(3))
    body = {"trip_id": r["trip_id"], "booking_reference_no": r["booking_reference_no"], "return_of_trip_id": out1["id"]}
    res = api_as("Commercial Manager").put(f"/trips/{r['id']}", json=body, expect=403)
    assert "Only an Admin" in str(res)
    assert api.get(f"/trips/{out2['id']}")["return_of_trip_id"] == out1["id"]     # nothing changed
    api.put(f"/trips/{r['id']}", json=body)
    assert api.get(f"/trips/{out2['id']}")["return_of_trip_id"] is None
    import journey
    from database import SessionLocal
    import models
    db = SessionLocal()
    try:
        head = db.get(models.Trip, out1["id"])
        assert journey.changed_after_sheet(db, head)
    finally:
        db.close()


def test_an_outstation_trip_cant_take_anothers_place(api, world):
    out1, out2, _ = _three(api, world)
    o = create_trip(api, world, trip_category="OUTSTATION", driver_id=out1["driver_id"], vehicle_id=out1["vehicle_id"],
                    origin="TUTICORIN", destination="SALEM", scheduled_date=_day(3))
    res = api.put(f"/trips/{o['id']}", json={"trip_id": o["trip_id"], "booking_reference_no": o["booking_reference_no"],
                                             "return_of_trip_id": out1["id"]}, expect=422)
    assert "confirmed as having no Return Trip" in str(res)
