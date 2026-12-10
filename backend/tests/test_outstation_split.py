"""Outstation split into IMPORT TRIP (OUTSTATION) / EXPORT TRIP (OUTSTATION)
(2026-12-07): both save, and both work exactly like OUTSTATION - old trips
keep OUTSTATION."""
from datetime import date, timedelta

import pytest

from categories import EXPORT_OUTSTATION, IMPORT_OUTSTATION, batta_type, is_outstation, legs, takes_return
from world import create_trip, fresh_trip

DAY = date.today() - timedelta(days=20)


def test_helpers():
    for c in ("OUTSTATION", IMPORT_OUTSTATION, EXPORT_OUTSTATION):
        assert is_outstation(c) and batta_type(c) == "OUTSTATION"
    for c in ("LOCAL", "LOCAL CFS", "SHIFTING", "RETURN TRIP", None):
        assert not is_outstation(c) and batta_type(c) == c


@pytest.mark.parametrize("cat", [IMPORT_OUTSTATION, EXPORT_OUTSTATION, "OUTSTATION"])
def test_each_outstation_kind_saves(api, world, cat):
    t = fresh_trip(api, world, trip_category=cat, origin="TUTICORIN", destination="COIMBATORE", approx_km=373)
    assert api.get(f"/trips/{t['id']}")["trip_category"] == cat


def test_return_trip_attaches_to_an_import_trip(api, world):
    """A Return Trip comes back after an Import Trip as after an Outstation trip."""
    out = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     approx_km=373, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{out['id']}/status", json={"status": "Completed"})
    opts = api.get(f"/trips/return-options?vehicle_id={out['vehicle_id']}&scheduled_date={(DAY + timedelta(days=2)).isoformat()}")
    assert any(o["trip_code"] == out["trip_id"] for o in opts)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="TIRUPPUR", destination="TUTICORIN", scheduled_date=(DAY + timedelta(days=2)).isoformat(),
                      return_of_trip_id=out["id"])
    assert ret["return_of_trip_code"] == out["trip_id"]


def test_unknown_category_is_refused(api, world):
    api.post("/trips", json={"trip_category": "OUTSTATION IMPORT"}, expect=422)


def test_import_and_export_run_differently():
    assert takes_return(IMPORT_OUTSTATION) and takes_return("OUTSTATION") and not takes_return(EXPORT_OUTSTATION)
    assert legs(EXPORT_OUTSTATION) == 2 and legs(IMPORT_OUTSTATION) == 1 and legs("OUTSTATION") == 1


def test_an_export_trip_takes_no_return_trip(api, world):
    out = fresh_trip(api, world, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     approx_km=373, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{out['id']}/status", json={"status": "Completed"})
    opts = api.get(f"/trips/return-options?vehicle_id={out['vehicle_id']}&scheduled_date={(DAY + timedelta(days=2)).isoformat()}")
    assert all(o["trip_code"] != out["trip_id"] for o in opts)
    # Attaching one anyway is refused.
    import pytest as _pt
    with _pt.raises(AssertionError, match="422"):
        create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                    origin="TIRUPPUR", destination="TUTICORIN", scheduled_date=(DAY + timedelta(days=2)).isoformat(),
                    return_of_trip_id=out["id"])


def test_export_counts_its_route_there_and_back(db, api, world):
    """Expected sheet km and P&L loaded km: Approx KM (one way) x 2; the sheet's
    round trip leaves no Empty running."""
    import models
    import pl_km
    import trip_km
    t = fresh_trip(api, world, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=300)
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=300)
    trip = db.get(models.Trip, t["id"])
    exp = trip_km.expected_km(db, trip)
    assert exp["km"] == 600 and exp["legs"] == 2
    # Import: one way; its sheet plans the whole journey (here, with no Return Trip, back to base).
    ie = trip_km.expected_km(db, db.get(models.Trip, imp["id"]))
    assert ie["one_way_km"] == 300 and (ie.get("journey") or ie["km"] == 300)

    class Sheet:      # a round-trip sheet: 600 km
        def __init__(self, tid):
            self.trip_id, self.id, self.total_km = tid, -tid, 600
    plan = pl_km.build(db, [Sheet(t["id"]), Sheet(imp["id"])], {t["id"]: trip, imp["id"]: db.get(models.Trip, imp["id"])})
    assert plan.trips[t["id"]]["km"] == 600
    assert plan.trips[imp["id"]]["km"] == 300
    empty = {e["trip_id"]: e["km"] for e in plan.empties}
    assert empty[t["id"]] == 0 and empty[imp["id"]] == 300


def test_export_approx_km_shows_the_round_trip(db, api, world):
    """Approx KM stays saved one way; what people see for an Export trip is the
    round trip (x 2): the km-variance alert and the Trip Overview."""
    import models
    import trip_overview
    from routers.trips import _shown_km
    t = fresh_trip(api, world, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=346)
    i = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE", approx_km=346)
    exp, imp = db.get(models.Trip, t["id"]), db.get(models.Trip, i["id"])
    assert float(exp.approx_km) == 346                       # saved one way, unchanged
    assert _shown_km(exp) == "692 (round trip)" and _shown_km(imp) == "346"
    ke, ki = trip_overview._km(db, exp, with_api=False), trip_overview._km(db, imp, with_api=False)
    assert ke["approx_km"] == 692 and ke["round_trip"] is True
    assert ki["approx_km"] == 346 and ki["round_trip"] is False


def test_last_trip_of_a_truck(api, world):
    """Assign Trip's truck card: the truck's latest trip - from, to, driver, km."""
    a = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="SALEM", approx_km=300)
    last = api.get("/trips/last-trip", params={"vehicle_id": a["vehicle_id"]})
    assert last["trip_code"] == a["trip_id"] and last["origin"] == "TUTICORIN" and last["destination"] == "SALEM"
    assert last["approx_km"] == 300 and last["round_trip"] is False and last["driver_name"]
    assert api.get("/trips/last-trip", params={"vehicle_id": a["vehicle_id"], "trip_id": a["id"]}) in (None, {}) or \
        api.get("/trips/last-trip", params={"vehicle_id": a["vehicle_id"], "trip_id": a["id"]})["trip_code"] != a["trip_id"]
    assert api.get("/trips/last-trip", params={"vehicle_id": "NO-SUCH-TRUCK"}) in (None, {})


def test_export_after_an_import_with_no_return_load(db, api, world):
    """TN69BF6822's case: Import Tuticorin -> Salem, no Return Load, then an Export
    from Tuticorin. The Export links after it ("no Return Load" confirmed), the
    empty run Salem -> Tuticorin is saved on the Export, and the Import's sheet
    plan runs to that pickup (not "back to base" on a guess). Nothing ever links
    after the Export itself."""
    import journey
    import models
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="SALEM",
                     approx_km=367, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{imp['id']}/status", json={"status": "Completed"})
    c = api.get(f"/trips/return-candidate?vehicle_id={imp['vehicle_id']}")
    assert c["trip_code"] == imp["trip_id"]
    exp = create_trip(api, world, trip_category=EXPORT_OUTSTATION, driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
                      origin="TUTICORIN", destination="COIMBATORE", approx_km=346,
                      scheduled_date=(DAY + timedelta(days=2)).isoformat(),
                      return_of_trip_id=imp["id"], empty_km_before=367, empty_km_source="back")
    assert exp["return_of_trip_code"] == imp["trip_id"] and float(exp["empty_km_before"]) == 367
    assert api.get(f"/trips/{imp['id']}")["no_return_confirmed_by"]
    db.expire_all()
    plan = journey.planned(db, db.get(models.Trip, imp["id"]))
    assert plan["km"] == 367 + 367 and plan["legs"][-1]["why"] == "next" and plan["legs"][-1]["code"] == exp["trip_id"]
    # An Export only follows an Import: never another Export.
    import pytest as _pt
    api.patch(f"/trips/{exp['id']}/status", json={"status": "Completed"})
    with _pt.raises(AssertionError, match="422"):
        create_trip(api, world, trip_category=EXPORT_OUTSTATION, driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
                    origin="TUTICORIN", destination="MADURAI", scheduled_date=(DAY + timedelta(days=4)).isoformat(),
                    return_of_trip_id=exp["id"])


def test_journey_plan_uses_the_route_km_when_the_trip_has_none(db, api, world):
    """TRP-2879's sheet: no Approx KM of its own (most trips), so the journey plan
    takes the route's km - Auto Calculate filled one way (367) instead of the whole
    journey (367 + the empty run to the next trip's pickup)."""
    import journey
    import models
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="SALEM",
                     scheduled_date=DAY.isoformat())
    trip = db.get(models.Trip, imp["id"])
    trip.approx_km = None
    route = models.CustomerDestination(customer_id=trip.customer_id, approx_distance_km=367) \
        if trip.customer_destination_id is None else db.get(models.CustomerDestination, trip.customer_destination_id)
    if trip.customer_destination_id is None:
        db.add(route); db.flush(); trip.customer_destination_id = route.id
    route.approx_distance_km = 367
    db.commit()
    api.patch(f"/trips/{imp['id']}/status", json={"status": "Completed"})
    create_trip(api, world, trip_category=EXPORT_OUTSTATION, driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
                origin="TUTICORIN", destination="COIMBATORE", scheduled_date=(DAY + timedelta(days=2)).isoformat(),
                return_of_trip_id=imp["id"], empty_km_before=369, empty_km_source="back")
    db.expire_all()
    plan = journey.planned(db, db.get(models.Trip, imp["id"]))
    assert plan["km"] == 367 + 369
    assert api.get(f"/trips/{imp['id']}/linked")["planned"]["km"] == 736


def test_export_sheet_ends_back_where_it_started(db, api, world):
    """TRP-2922 -> TRP-2923: an Export sheet holds the round trip, so its End KM is
    read back at its From place - the next trip from there needs no empty run."""
    import models
    import trip_km
    exp = fresh_trip(api, world, trip_category=EXPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     scheduled_date=DAY.isoformat())
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="SALEM",
                     approx_km=367, scheduled_date=DAY.isoformat())       # its sheet: one way, to its drop
    truck = db.get(models.Trip, exp["id"]).vehicle_id
    db.get(models.Trip, imp["id"]).vehicle_id = truck
    db.add(models.TripSheet(trip_id=exp["id"], vehicle_id=truck, start_km=853791, end_km=854483, total_km=692,
                            from_location="TUTICORIN", to_location="COIMBATORE"))
    db.add(models.TripSheet(trip_id=imp["id"], vehicle_id=truck, start_km=900000, end_km=900367, total_km=367,
                            from_location="TUTICORIN", to_location="SALEM"))
    db.commit()
    rows = {r["trip_db_id"]: r for r in trip_km.truck_sheets(db, truck)}
    assert rows[exp["id"]]["round_trip"] and rows[exp["id"]]["ends_at"] == "TUTICORIN"
    assert not rows[imp["id"]]["round_trip"] and rows[imp["id"]]["ends_at"] == "SALEM"


def _open_journey(api, world):
    """TN69BF6822's case: Import Tuticorin -> Coimbatore, then its Return Load
    Tirupur -> Madurai: the journey ends at Madurai, not back at Tuticorin."""
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     approx_km=346, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{imp['id']}/status", json={"status": "Completed"})
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
                      origin="TIRUPUR", destination="MADURAI", approx_km=176,
                      scheduled_date=(DAY + timedelta(days=1)).isoformat(),
                      return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="typed")
    api.patch(f"/trips/{ret['id']}/status", json={"status": "Completed"})
    return imp, ret


def test_an_open_journey_blocks_the_next_trip_until_it_is_closed(db, api, world):
    """The truck's last Return Load ended away from base: its next trip (any
    category) must link after it, with the empty run back - which goes on the
    Import trip's journey."""
    import journey
    import models
    imp, ret = _open_journey(api, world)
    c = api.get(f"/trips/return-candidate?vehicle_id={imp['vehicle_id']}")
    assert c["trip_code"] == ret["trip_id"] and c["journey_open"] and c["journey_head"] == imp["trip_id"]
    assert c["journey_base"] == "TUTICORIN"
    nxt = dict(trip_category=EXPORT_OUTSTATION, driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
               origin="TUTICORIN", destination="COIMBATORE", scheduled_date=(DAY + timedelta(days=3)).isoformat())
    with pytest.raises(AssertionError, match="still open"):
        create_trip(api, world, **nxt)
    with pytest.raises(AssertionError, match="Say how many km"):
        create_trip(api, world, **nxt, return_of_trip_id=ret["id"])
    exp = create_trip(api, world, **nxt, return_of_trip_id=ret["id"], empty_km_before=150, empty_km_source="back")
    assert exp["return_of_trip_code"] == ret["trip_id"]
    db.expire_all()
    plan = journey.planned(db, db.get(models.Trip, imp["id"]))
    assert plan["km"] == 346 + 55 + 176 + 150
    assert plan["home"]["why"] == "next" and plan["home"]["code"] == exp["trip_id"]
    # Closed: the truck's following trips aren't asked again.
    assert not (api.get(f"/trips/return-candidate?vehicle_id={imp['vehicle_id']}") or {}).get("journey_open")


def test_a_local_trip_can_close_an_open_journey(db, api, world):
    imp, ret = _open_journey(api, world)
    loc = dict(trip_category="LOCAL", driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
               origin="TUTICORIN", destination="VOC PORT", scheduled_date=(DAY + timedelta(days=3)).isoformat())
    with pytest.raises(AssertionError, match="still open"):
        create_trip(api, world, **loc)
    t = create_trip(api, world, **loc, return_of_trip_id=ret["id"], empty_km_before=150, empty_km_source="back")
    assert t["return_of_trip_code"] == ret["trip_id"]


def test_a_journey_back_at_base_is_not_open(api, world):
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     approx_km=346, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{imp['id']}/status", json={"status": "Completed"})
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
                      origin="TIRUPUR", destination="TUTICORIN", scheduled_date=(DAY + timedelta(days=1)).isoformat(),
                      return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="typed")
    api.patch(f"/trips/{ret['id']}/status", json={"status": "Completed"})
    assert not api.get(f"/trips/return-candidate?vehicle_id={imp['vehicle_id']}")["journey_open"]
    create_trip(api, world, trip_category=EXPORT_OUTSTATION, driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
                origin="TUTICORIN", destination="MADURAI", scheduled_date=(DAY + timedelta(days=3)).isoformat())


def test_a_return_load_booked_after_the_sheet_flags_the_journey(db, api, world):
    """TRP-2925's case: the Import sheet was saved assuming the truck came straight
    back (724 km); a Return Load booked afterwards makes the journey longer - the
    sheet's "Journey changed" warning shows, with the new planned km."""
    import models
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     approx_km=362, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{imp['id']}/status", json={"status": "Completed"})
    db.add(models.TripSheet(trip_id=imp["id"], vehicle_id=imp["vehicle_id"], start_km=855205, end_km=855929, total_km=724,
                            from_location="TUTICORIN", to_location="COIMBATORE"))
    db.commit()
    assert api.get(f"/trips/{imp['id']}/linked")["journey_changed"] is None
    create_trip(api, world, trip_category="RETURN TRIP", driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
                origin="TIRUPUR", destination="TUTICORIN", approx_km=330,
                scheduled_date=(DAY + timedelta(days=1)).isoformat(),
                return_of_trip_id=imp["id"], empty_km_before=55, empty_km_source="typed")
    changed = api.get(f"/trips/{imp['id']}/linked")["journey_changed"]
    assert changed == {"saved_km": 724, "planned_km": 362 + 55 + 330}


def test_a_local_trip_ends_back_at_base(db, api, world):
    """Tuticorin -> Swaminatham (Local), then an Import from Tuticorin: the Local
    sheet holds the way back (its End KM is read back in Tuticorin), so the Import
    starts there - no empty run charged to it. Shifting stays one way."""
    import models
    import trip_km
    from categories import legs as legs_of
    assert legs_of("LOCAL") == 2 and legs_of("LOCAL CFS") == 2 and legs_of("SHIFTING") == 1
    loc = fresh_trip(api, world, trip_category="LOCAL", origin="TUTICORIN", destination="SWAMINATHAM",
                     approx_km=32, scheduled_date=DAY.isoformat())
    truck = loc["vehicle_id"]
    db.add(models.TripSheet(trip_id=loc["id"], vehicle_id=truck, start_km=1000, end_km=1064, total_km=64,
                            from_location="TUTICORIN", to_location="SWAMINATHAM"))
    db.commit()
    row = next(r for r in trip_km.truck_sheets(db, truck) if r["trip_db_id"] == loc["id"])
    assert row["round_trip"] and row["ends_at"] == "TUTICORIN"
    exp = trip_km.expected_km(db, db.get(models.Trip, loc["id"]))
    assert exp["km"] == 64 and exp["legs"] == 2


def test_a_local_trip_after_an_import_with_no_return_load(db, api, world):
    """TRP-2925 (Import Tuticorin -> Coimbatore, nothing after it), then a Local trip
    on the same truck: blocked until it says the truck came back empty - linked
    after the Import, "no Return Load" confirmed, the way back on the Import's journey."""
    import journey
    import models
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     approx_km=362, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{imp['id']}/status", json={"status": "Completed"})
    loc = dict(trip_category="LOCAL", driver_id=imp["driver_id"], vehicle_id=imp["vehicle_id"],
               origin="TUTICORIN", destination="SWAMINATHAM", scheduled_date=(DAY + timedelta(days=2)).isoformat())
    with pytest.raises(AssertionError, match="has no Return Load"):
        create_trip(api, world, **loc)
    t = create_trip(api, world, **loc, return_of_trip_id=imp["id"], empty_km_before=362, empty_km_source="back")
    assert t["return_of_trip_code"] == imp["trip_id"]
    assert api.get(f"/trips/{imp['id']}")["no_return_confirmed_by"]
    db.expire_all()
    plan = journey.planned(db, db.get(models.Trip, imp["id"]))
    assert plan["km"] == 724 and plan["legs"][-1]["why"] == "next" and plan["legs"][-1]["code"] == t["trip_id"]


def test_moving_a_trip_onto_a_truck_with_an_open_journey(api, world):
    """Editing a trip to another truck checks that truck like a new booking; edits
    that keep the truck aren't checked."""
    imp = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, origin="TUTICORIN", destination="COIMBATORE",
                     approx_km=362, scheduled_date=DAY.isoformat())
    api.patch(f"/trips/{imp['id']}/status", json={"status": "Completed"})
    other = fresh_trip(api, world, trip_category="LOCAL", origin="TUTICORIN", destination="SWAMINATHAM",
                       scheduled_date=(DAY + timedelta(days=2)).isoformat())
    base = {"trip_id": other["trip_id"], "booking_reference_no": other["booking_reference_no"]}
    api.put(f"/trips/{other['id']}", json={**base, "remarks": "no truck change"})          # not checked
    move = {**base, "vehicle_id": imp["vehicle_id"], "driver_id": imp["driver_id"]}
    with pytest.raises(AssertionError, match="has no Return Load"):
        api.put(f"/trips/{other['id']}", json=move)
    t = api.put(f"/trips/{other['id']}", json={**move, "return_of_trip_id": imp["id"], "empty_km_before": 362,
                                                "empty_km_source": "back"})
    assert t["vehicle_id"] == imp["vehicle_id"] and t["return_of_trip_code"] == imp["trip_id"]


def test_a_trip_on_our_truck_is_own_fleet(api, world):
    t = fresh_trip(api, world, movement_category="Third-Party Transporter")
    assert t["movement_category"] == "Own Fleet"
    t = api.put(f"/trips/{t['id']}", json={"trip_id": t["trip_id"], "booking_reference_no": t["booking_reference_no"],
                                         "movement_category": "Third-Party Transporter"})
    assert t["movement_category"] == "Own Fleet"


def test_a_20ft_truck_carries_20ft_or_open_load(api, world):
    from world import create_driver, create_truck, create_trip
    truck, driver = create_truck(api, truck_type="20 FT RIGID"), create_driver(api)
    api.post("/drivers/assignments", json={"driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"]})
    kw = dict(driver_id=driver["driver_id"], vehicle_id=truck["truck_id"])
    for spec in ("40 FT CONTAINER", "2 X 20 FEET CONTAINERS"):
        with pytest.raises(AssertionError, match="is a 20 FT RIGID truck"):
            create_trip(api, world, container_specification=spec, **kw)
    t = create_trip(api, world, container_specification="20 FT CONTAINER", **kw)
    base = {"trip_id": t["trip_id"], "booking_reference_no": t["booking_reference_no"]}
    with pytest.raises(AssertionError, match="is a 20 FT RIGID truck"):
        api.put(f"/trips/{t['id']}", json={**base, "container_specification": "40 FT CONTAINER"})
    big = fresh_trip(api, world, container_specification="40 FT CONTAINER")     # a 40 FT truck: fine
    assert big["container_specification"] == "40 FT CONTAINER"


def test_an_import_trip_carries_import_or_open_load_only(api, world):
    """2026-12-09: an Import trip's cargo is IMPORT or OPEN LOAD - the server
    refuses anything else, on a new trip and when an edit changes it."""
    from world import create_driver, create_truck, tag
    truck, driver = create_truck(api), create_driver(api)
    t = tag()
    bad = api.post("/trips", expect=422, json={
        "trip_id": f"PT-{t}", "booking_reference_no": f"BK-PT-{t}", "status": "Assigned",
        "assigned_date": date.today().isoformat(), "booking_created_date": date.today().isoformat(),
        "scheduled_date": date.today().isoformat(), "trip_category": IMPORT_OUTSTATION, "movement_category": "Own Fleet",
        "customer_id": world.customer["id"], "cargo_classification": "EXPORT",
        "container_specification": "40 FT CONTAINER", "origin": world.origin_name,
        "destination": world.destination["destination_name"], "driver_id": driver["driver_id"],
        "vehicle_id": truck["truck_id"], "bill_to": "CUSTOMER", "payment_type": "Credit", "approx_km": 40})
    assert "Open Load" in str(bad)
    ok = fresh_trip(api, world, trip_category=IMPORT_OUTSTATION, cargo_classification="OPEN LOAD")
    ids = lambda x: {"trip_id": x["trip_id"], "booking_reference_no": x["booking_reference_no"]}
    assert "Open Load" in str(api.put(f"/trips/{ok['id']}", json={**ids(ok), "cargo_classification": "EXPORT"}, expect=422))
    assert api.put(f"/trips/{ok['id']}", json={**ids(ok), "cargo_classification": "IMPORT"})["cargo_classification"] == "IMPORT"
    e = fresh_trip(api, world, trip_category=EXPORT_OUTSTATION, cargo_classification="EXPORT")
    assert "Open Load" in str(api.put(f"/trips/{e['id']}", json={**ids(e), "trip_category": IMPORT_OUTSTATION}, expect=422))
