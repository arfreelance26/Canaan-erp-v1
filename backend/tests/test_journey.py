"""A journey: an Outstation trip and its attached Return Trips. The Outstation
sheet holds the whole journey's km (or, with no Return Trip, there and back);
its Return Trips' sheets carry none; P&L splits the journey's km across its
trips by planned share (journey.py)."""
from datetime import date

from world import fresh_trip, create_trip, complete_and_close


def _sheet(api, trip, start=None, end=None, expect=None):
    body = {"trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
            "start_km": start, "end_km": end, "hire_amount": 10000}
    return api.post(f"/trips/{trip['id']}/sheet", json=body, **({"expect": expect} if expect else {}))


def _journey(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="THRISSUR", destination="TUTICORIN", approx_km=405,
                      return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    complete_and_close(api, ret)
    return out, ret


def _expected(api, trip):
    return api.post(f"/trips/{trip['id']}/sheet/km-check", json={"vehicle_id": trip["vehicle_id"]})["expected"]


def test_the_outstation_sheet_expects_the_whole_journey(api, world):
    out, ret = _journey(api, world)
    exp = _expected(api, out)
    assert exp["km"] == 811 and f"336 + 70 empty + 405 ({ret['trip_id']})" in exp["detail"]
    linked = api.get(f"/trips/{out['id']}/linked")
    assert linked["planned"]["km"] == 811
    # The Return Trip has no km of its own: no check, and the sheet knows where they are.
    assert _expected(api, ret) is None
    r = api.get(f"/trips/{ret['id']}/linked")
    assert r["km_on_head"] is True and r["journey_head"]["trip_code"] == out["trip_id"]


def test_a_return_trip_sheet_saves_without_km(api, world):
    out, ret = _journey(api, world)
    # Entered before the Outstation sheet: no "skipped trip" block, and no km kept.
    s = _sheet(api, ret, start=5000, end=5400)
    assert not float(s["start_km"] or 0) and not float(s["end_km"] or 0) and not float(s["total_km"] or 0)
    _sheet(api, out, start=1000, end=1830)


def test_pnl_charges_each_trip_its_approx_km(api, world):
    out, ret = _journey(api, world)
    _sheet(api, out, start=1000, end=1830)          # 830 km for the whole journey
    _sheet(api, ret)
    import pl_km
    km = _plan(out, ret)
    assert km.trips[out["id"]] == {"km": 336, "source": "approx", "sheet_km": 830}
    assert km.trips[ret["id"]]["km"] == 405 and km.trips[ret["id"]]["source"] == "approx"
    e = [x for x in km.empties if x["trip_id"] == out["id"]][0]
    assert e["km"] == 830 - 741 and e["trips"] == [out["trip_id"], ret["trip_id"]] and not e["short"]


def _plan(*trips):
    import database, models, pl_km
    db = database.SessionLocal()
    try:
        ids = [t["id"] for t in trips]
        sheets = db.query(models.TripSheet).filter(models.TripSheet.trip_id.in_(ids)).all()
        metas = {t.id: t for t in db.query(models.Trip).filter(models.Trip.id.in_(ids)).all()}
        return pl_km.build(db, sheets, metas)
    finally:
        db.close()


def test_an_outstation_sheet_saved_to_the_drop_keeps_the_return_trips_km(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", approx_km=336)
    complete_and_close(api, out)
    _sheet(api, out, start=1000, end=1336)          # saved before the Return Trip was attached
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      approx_km=405, return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    assert api.get(f"/trips/{ret['id']}/linked")["km_on_head"] is False
    complete_and_close(api, ret)
    s = _sheet(api, ret, start=1406, end=1811)
    assert float(s["total_km"]) == 405


def test_no_return_trip_runs_to_the_next_pickup(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE", approx_km=373)
    assert _expected(api, out)["km"] == 746          # nothing after it yet: back to base
    api.patch(f"/trips/{out['id']}/status", json={"status": "Completed"})
    nxt = create_trip(api, world, trip_category="OUTSTATION", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="CHENNAI", destination="MADURAI", return_of_trip_id=out["id"],
                      empty_km_before=505, empty_km_source="direct")
    assert _expected(api, out)["km"] == 878           # 373 + the 505 km empty run to the next pickup
    assert nxt["empty_km_before"]


def test_breaking_a_journey_is_warned_and_logged(api, world):
    out, ret = _journey(api, world)
    _sheet(api, out, start=1000, end=1811)           # the whole journey on the Outstation sheet
    assert "TRP" in (api.get(f"/trips/{ret['id']}/journey-impact")["message"] or "") or \
        out["trip_id"] in api.get(f"/trips/{ret['id']}/journey-impact")["message"]
    assert api.get(f"/trips/{out['id']}/journey-impact")["message"]
    assert api.get(f"/trips/{out['id']}/linked")["journey_changed"] is None
    # Detach the Return Trip on the Assign Trip form.
    api.put(f"/trips/{ret['id']}", json={"trip_id": ret["trip_id"], "booking_reference_no": ret["booking_reference_no"],
                                         "return_of_trip_id": None})
    changed = api.get(f"/trips/{out['id']}/linked")["journey_changed"]
    assert changed == {"saved_km": 811, "planned_km": 672}     # now just there and back: 336 × 2
    import database, models
    db = database.SessionLocal()
    try:
        ev = db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == out["id"],
                                                   models.TripEditEvent.remark.like("Journey changed:%")).all()
    finally:
        db.close()
    assert ev and ret["trip_id"] in ev[0].remark


def test_nothing_to_warn_without_a_journey_sheet(api, world):
    out, ret = _journey(api, world)
    assert api.get(f"/trips/{ret['id']}/journey-impact")["message"] is None   # no Outstation sheet yet


def _to_madurai(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="THRISSUR", destination="MADURAI", approx_km=260,
                      return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    return out, ret


def test_the_journey_closes_back_at_base(api, world, monkeypatch):
    import geo_distance
    out, ret = _to_madurai(api, world)
    calls = []

    def fake(oa, os_, da, ds, op, dp):
        calls.append((oa, da))
        return {"km": 150.4, "sure": True, "warnings": []}
    monkeypatch.setattr(geo_distance, "road_distance", fake)
    plan = api.get(f"/trips/{out['id']}/linked")["planned"]
    assert plan["km"] == 336 + 70 + 260 + 150 and plan["home"]["why"] == "home"
    assert calls == [("MADURAI", "TUTICORIN")] and "150 empty back to base" in plan["text"]
    api.get(f"/trips/{out['id']}/linked")              # measured once, kept
    assert len(calls) == 1
    # P&L: each trip its Approx KM; the empty runs (70 + 150) are the sheet's empty running.
    complete_and_close(api, ret)
    _sheet(api, out, start=1000, end=1816)          # 816 km, back at Tuticorin
    _sheet(api, ret)
    km = _plan(out, ret)
    assert km.trips[out["id"]]["km"] == 336 and km.trips[ret["id"]]["km"] == 260
    assert [x["km"] for x in km.empties if x["trip_id"] == out["id"]] == [816 - 596]


def test_the_journey_ends_at_the_next_outstation_pickup(api, world, monkeypatch):
    import geo_distance
    out, ret = _to_madurai(api, world)
    api.patch(f"/trips/{ret['id']}/status", json={"status": "Completed"})
    create_trip(api, world, trip_category="OUTSTATION", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                origin="MADURAI", destination="CHENNAI")
    monkeypatch.setattr(geo_distance, "road_distance", lambda *a: (_ for _ in ()).throw(AssertionError("no lookup")))
    plan = api.get(f"/trips/{out['id']}/linked")["planned"]
    assert plan["km"] == 336 + 70 + 260 and plan["home"]["km"] == 0 and plan["home"]["why"] == "next"


def test_a_return_trip_sees_its_own_km(api, world):
    out, ret = _journey(api, world)
    own = api.get(f"/trips/{ret['id']}/linked")["own_km"]
    assert own == {"empty_km": 70, "trip_km": 405, "home_km": 0, "planned_km": 475, "share_km": None, "journey_km": None}
    _sheet(api, out, start=1000, end=1830)
    own = api.get(f"/trips/{ret['id']}/linked")["own_km"]
    assert own["share_km"] == 405 and own["journey_km"] == 830          # P&L: its Approx KM
