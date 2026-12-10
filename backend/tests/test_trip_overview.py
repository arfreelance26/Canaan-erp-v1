"""Trip Overview Report (Reports Center): find a trip, then everything about it —
who booked and edited it (with the fields changed), the API km next to the
Approx KM, sheet hand-over, in-trip repairs, verification, invoice / waiver,
and its P&L."""
from datetime import date

import geo_distance

from world import add_sheet, complete_and_close, create_trip, fresh_trip


def _report(api, trip, **params):
    return api.get("/exports/trip-overview", params={"trip": trip["trip_id"], "api_km": False, **params})


def test_admin_only(api_as, world):
    trip = fresh_trip(api_as("Admin"), world)
    for role in ("Accounts", "Commercial Manager", "Maintenance"):
        api_as(role).get("/exports/trip-overview", params={"trip": trip["trip_id"]}, expect=403)
        api_as(role).get("/exports/trip-overview/search", params={"q": trip["trip_id"]}, expect=403)


def test_search_and_find(api, world):
    trip = fresh_trip(api, world)
    hits = api.get("/exports/trip-overview/search", params={"q": trip["trip_id"]})
    assert hits and hits[0]["id"] == trip["id"]
    number = trip["trip_id"].split("-")[-1]
    # "1490" finds TRP-1490; any case works.
    assert _report(api, {"trip_id": number})["trip"]["id"] == trip["id"]
    assert _report(api, {"trip_id": trip["trip_id"].lower()})["trip"]["id"] == trip["id"]
    api.get("/exports/trip-overview", params={"trip": "TRP-NOPE-999"}, expect=404)


def test_booking_and_field_changes(api, world, spec):
    trip = fresh_trip(api, world)
    fields = spec["components"]["schemas"]["TripBase"]["properties"]
    body = {k: v for k, v in trip.items() if k in fields and k != "edit_context"}
    api.put(f"/trips/{trip['id']}", json={**body, "cha_name": "Overview CHA"})
    rep = _report(api, trip)
    assert rep["booking"]["created_by"] and rep["booking"]["created_at"]
    edits = [e for e in rep["timeline"] if e["what"] in ("Trip Updated", "Booking Edited")]
    assert edits, rep["timeline"]
    change = next(c for e in edits for c in e["changes"] if c["field"] == "cha_name")
    assert change["new"] == "Overview CHA" and change["old"] != "Overview CHA"


def test_unchanged_save_records_no_changes(api, world, spec):
    trip = fresh_trip(api, world)
    fields = spec["components"]["schemas"]["TripBase"]["properties"]
    body = {k: v for k, v in trip.items() if k in fields and k != "edit_context"}
    api.put(f"/trips/{trip['id']}", json=body)
    edits = [e for e in _report(api, trip)["timeline"] if e["what"] in ("Trip Updated", "Booking Edited")]
    assert edits and all(not any(c["field"] == "cha_name" for c in e["changes"]) for e in edits)


def test_api_km_next_to_approx_km(api, world, monkeypatch):
    trip = fresh_trip(api, world, trip_category="SHIFTING")      # one way (Local is a round trip: x 2)
    monkeypatch.setattr(geo_distance, "road_distance", lambda *a, **k: {
        "km": 100.0, "minutes": 120, "sure": True, "warnings": []})
    km = api.get("/exports/trip-overview", params={"trip": trip["trip_id"]})["km"]
    assert km["api_km"] == 100.0 and km["api_sure"] is True
    if km["approx_km"]:
        assert km["difference_km"] == round(km["approx_km"] - 100.0, 1)

    def down(*a, **k):
        raise geo_distance.GeoError("Today's free map limit is used up.")
    monkeypatch.setattr(geo_distance, "road_distance", down)
    km = api.get("/exports/trip-overview", params={"trip": trip["trip_id"]})["km"]
    assert km["api_km"] is None and "limit" in km["api_error"]   # the report still opens


def test_closure_and_sheet_edits_are_listed(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    closure = api.get(f"/trips/{trip['id']}/closure")
    api.post(f"/trips/{trip['id']}/close", json={
        "payment_type": "Credit", "closure_remarks": "Changed by overview test",
        "client_version": closure.get("version")})
    add_sheet(api, trip)
    sheet = api.get(f"/trips/{trip['id']}/sheet")
    api.post(f"/trips/{trip['id']}/sheet", json={
        "trip_sheet_no": sheet["trip_sheet_no"], "trip_sheet_date": sheet["trip_sheet_date"],
        "start_km": 1000, "end_km": 1055, "hire_amount": 12000, "km_basis": "two_way",
        "client_version": sheet.get("version")})
    rep = _report(api, trip)
    closed = [e for e in rep["timeline"] if e["what"] == "Trip Closed"]
    assert any(c["field"] == "closure_remarks" and c["new"] == "Changed by overview test"
               for e in closed for c in e["changes"])
    saved = [e for e in rep["timeline"] if e["what"] == "Trip Sheet Saved"]
    assert any(c["field"] == "end_km" and c["new"] == "1055" for e in saved for c in e["changes"])


def test_handover_verification_and_waiver(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    add_sheet(api, trip)
    api.post(f"/trips/{trip['id']}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{trip['id']}/receive-sheet")
    api.post(f"/trips/{trip['id']}/reject-verification", json={"reason": "Diesel bill missing"})
    api.post(f"/trips/{trip['id']}/verify", json={"in_trip_ok": True})   # sheet received: in-trip "no expenses" sent, ticked here
    api.post(f"/trips/{trip['id']}/waive-invoice", json={"reason": "Free trip for the customer"})
    rep = _report(api, trip)

    h = rep["sheet_handover"]
    assert h["collected"] and h["collected_by"] and h["collected_at"]
    assert h["received"] and h["received_by"] and h["received_at"]

    v = rep["verification"]
    assert v["status"] == "verified" and v["decided_by"]
    assert [d["what"] for d in v["decisions"]] == ["Verification Rejected", "Verification Confirmed"]
    assert v["rejections"][0]["then"]["what"] == "Verified"

    inv = rep["invoice"]
    assert inv["state"] == "waived"
    assert inv["waived_reason"] == "Free trip for the customer" and inv["waived_by"] and inv["waived_at"]


def test_undo_delivery_clears_names(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    add_sheet(api, trip)
    api.post(f"/trips/{trip['id']}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{trip['id']}/collect-sheet", json={"collected": False})
    h = _report(api, trip)["sheet_handover"]
    assert not h["collected"] and h["collected_by"] is None and h["received_by"] is None


def test_waive_needs_a_reason(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    add_sheet(api, trip)
    api.post(f"/trips/{trip['id']}/verify", json={})
    api.post(f"/trips/{trip['id']}/waive-invoice", expect=422)
    api.post(f"/trips/{trip['id']}/waive-invoice", json={"reason": "  "}, expect=422)


def test_no_repairs_and_pl(api, world):
    trip = fresh_trip(api, world)
    rep = _report(api, trip)
    assert rep["in_trip"]["status"] == "unchecked" and rep["in_trip"]["repairs"] == []
    assert rep["pl"] is None                 # no trip sheet yet
    complete_and_close(api, trip)
    api.post(f"/trips/{trip['id']}/sheet", json={   # with its truck, as every real sheet has
        "trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
        "vehicle_id": trip["vehicle_id"], "start_km": 1000, "end_km": 1040, "hire_amount": 12000,
        "km_basis": "two_way"})
    rep = _report(api, trip)
    pl = rep["pl"]
    assert pl is not None and pl["hire"] == 12000
    if pl["final_profit"] is not None:
        assert pl["result"] in ("Profit", "Loss", "Break-even")
    assert rep["invoice"]["state"] in ("pending", "not_required")


def _sheet(api, trip, start, end, hire):
    complete_and_close(api, trip)
    api.post(f"/trips/{trip['id']}/sheet", json={
        "trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
        "vehicle_id": trip["vehicle_id"], "start_km": start, "end_km": end, "hire_amount": hire})


def test_truck_neighbours_and_same_route(api, world):
    """The truck's sheets just before / after by odometer, the same-route averages and the truck."""
    first = fresh_trip(api, world)
    _sheet(api, first, 1000, 1040, 12000)
    second = create_trip(api, world, driver_id=first["driver_id"], vehicle_id=first["vehicle_id"])
    _sheet(api, second, 1100, 1150, 10000)

    rep = _report(api, second)
    before = rep["neighbours"]["before"]
    assert before["trip_id"] == first["trip_id"] and before["gap_km"] == 60
    assert rep["neighbours"]["after"] is None
    after = _report(api, first)["neighbours"]["after"]
    assert after["trip_id"] == second["trip_id"] and after["gap_km"] == 60

    b = rep["benchmark"]   # the first trip ran the same route and category
    assert b["count"] >= 1 and b["hire"] and b["km"]
    assert rep["truck"]["registration"]


def test_no_sheet_no_neighbours(api, world):
    rep = _report(api, fresh_trip(api, world))
    assert rep["neighbours"] == {"before": None, "after": None}
