"""Profitability on Approx KM (pl_km.py): each trip is charged its own loaded km
(Approx KM, else the route's, else the sheet's) and what its sheet ran beyond
that is Empty running - its own line, taken off the trips' Final Profit. A
truck's km stay its odometer km."""
from datetime import date
from urllib.parse import urlencode

from world import complete_and_close, create_trip, fresh_trip


def _sheet(api, trip, start=None, end=None, hire=20000):
    return api.post(f"/trips/{trip['id']}/sheet", json={
        "trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
        "start_km": start, "end_km": end, "hire_amount": hire, "vehicle_id": trip["vehicle_id"], "km_basis": "two_way"})


def _computed(api, search=""):
    t = date.today()
    return api.get("/pl-summary/computed?" + urlencode({"start_date": t.replace(day=1).isoformat(),
                                                        "end_date": t.isoformat(), "mode": "Advanced", "search": search}))


def _trip(data, t):
    return next(x for x in data["trips"] if x["trip_id"] == t["id"])


def test_a_trip_is_charged_its_approx_km_and_the_rest_is_empty_running(api, world):
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="NAMAKKAL", approx_km=330)
    complete_and_close(api, t)
    _sheet(api, t, start=5000, end=5710)
    data = _computed(api, t["trip_id"])
    row = _trip(data, t)
    assert row["total_km"] == 330 and row["km_source"] == "approx" and row["sheet_km"] == 710
    e = [x for x in data["empties"] if x["trip_id"] == t["id"]]
    assert len(e) == 1 and e[0]["km"] == 380 and e[0]["loaded_km"] == 330 and e[0]["sheet_km"] == 710
    tt = data["trip_totals"]
    assert tt["empty"]["km"] == 380 and tt["empty"]["runs"] == 1
    if tt["final"] is not None and e[0]["money"]["final_profit"] is not None:
        assert abs(tt["final_after_empty"] - (tt["final"] + e[0]["money"]["final_profit"])) < 0.05
        assert e[0]["money"]["final_profit"] < 0              # a cost


def test_a_journey_charges_each_trip_its_own_km(api, world):
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="THRISSUR", destination="TUTICORIN", approx_km=405,
                      return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, out, start=1000, end=1830, hire=30000)
    _sheet(api, ret, hire=25000)
    data = _computed(api)
    assert _trip(data, out)["total_km"] == 336 and _trip(data, ret)["total_km"] == 405
    e = [x for x in data["empties"] if x["trip_id"] == out["id"]][0]
    assert e["km"] == 89 and e["trips"] == [out["trip_id"], ret["trip_id"]]
    # The truck keeps its odometer km.
    truck = next(x for x in data["trucks"] if x["truck_id"] == out["vehicle_id"])
    assert truck["total_km"] == 830


def test_no_approx_km_falls_back_to_the_route_then_the_sheet(api, world):
    import database, models
    t = fresh_trip(api, world, approx_km=None)
    complete_and_close(api, t)
    _sheet(api, t, start=100, end=190)
    db = database.SessionLocal()
    try:
        tr = db.get(models.Trip, t["id"])
        tr.approx_km = None
        route_id = tr.customer_destination_id
        db.commit()
    finally:
        db.close()
    row = _trip(_computed(api, t["trip_id"]), t)
    if route_id:
        assert row["km_source"] == "route" and row["total_km"] == 40          # the world's route: 40 km
    db = database.SessionLocal()
    try:
        db.query(models.Trip).filter(models.Trip.id == t["id"]).update({"customer_destination_id": None})
        db.commit()
    finally:
        db.close()
    data = _computed(api, t["trip_id"])
    row = _trip(data, t)
    assert row["km_source"] == "sheet" and row["total_km"] == 90
    assert not [x for x in data["empties"] if x["trip_id"] == t["id"]]
    assert data["data_health"]["sheet_km_trips"] >= 1


def test_a_sheet_short_of_its_approx_km_has_no_empty_running(api, world):
    """The sheet ran 300 km, the Approx KM says 500: the trip is charged the
    300 km the truck really drove (2026-12-09), the 500 kept as planned_km."""
    t = fresh_trip(api, world, trip_category="OUTSTATION", approx_km=500)
    complete_and_close(api, t)
    _sheet(api, t, start=100, end=400)
    data = _computed(api, t["trip_id"])
    assert _trip(data, t)["total_km"] == 300 and _trip(data, t)["planned_km"] == 500
    assert not [x for x in data["empties"] if x["trip_id"] == t["id"]]
    assert data["data_health"]["short_sheets"] >= 1


def test_trip_breakdown_shows_where_the_km_come_from(api, world):
    t = fresh_trip(api, world, trip_category="OUTSTATION", approx_km=330)
    complete_and_close(api, t)
    _sheet(api, t, start=5000, end=5710)
    km = api.get(f"/pl-summary/trip-breakdown/{t['id']}")["km"]
    assert km == {"start": 5000, "end": 5710, "total": 330, "source": "approx", "planned": None, "sheet": 710}


def test_km_between_sheets_are_flagged(api, world):
    """A sheet starting above the truck's last End KM: those km are on no sheet,
    so Profitability warns about them (gaps of over 20 km only)."""
    a = fresh_trip(api, world, approx_km=40)
    complete_and_close(api, a)
    b = create_trip(api, world, driver_id=a["driver_id"], vehicle_id=a["vehicle_id"], approx_km=40)
    complete_and_close(api, b)
    c = create_trip(api, world, driver_id=a["driver_id"], vehicle_id=a["vehicle_id"], approx_km=40)
    complete_and_close(api, c)
    _sheet(api, a, start=9000, end=9040)
    _sheet(api, b, start=9100, end=9140)     # 60 km gap: flagged
    _sheet(api, c, start=9150, end=9190)     # 10 km gap: a yard move, not flagged
    dh = _computed(api)["data_health"]
    mine = [g for g in dh["sheet_gap_list"] if g["truck_id"] == a["vehicle_id"]]
    assert dh["sheet_gaps"] >= 1 and dh["sheet_gap_km"] >= 60 and dh["sheet_gap_min_km"] == 20
    if mine or dh["sheet_gaps"] <= 5:        # the list holds the 5 largest
        assert [(g["from_trip"], g["to_trip"], g["km"]) for g in mine] == [(a["trip_id"], b["trip_id"], 60)]


def _truck(data, vehicle_id):
    return next(x for x in data["trucks"] if x["truck_id"] == vehicle_id)


def test_an_approx_km_typo_is_not_trusted(api, world):
    """The hire typed into Approx KM (47,400): the trip is charged its sheet's km
    and listed, so one typo can't wipe out the month."""
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COCHIN", approx_km=47400)
    complete_and_close(api, t)
    _sheet(api, t, start=3000, end=3800)
    data = _computed(api, t["trip_id"])
    row = _trip(data, t)
    assert row["total_km"] == 800 and row["km_source"] == "sheet"
    assert row["km_ignored"]["km"] == 47400 and "3,000" in row["km_ignored"]["why"]
    assert data["data_health"]["km_ignored"] >= 1
    assert not [x for x in data["empties"] if x["trip_id"] == t["id"]]       # no empty running from a typo
    # Over 2 x its sheet (a smaller typo) is not trusted either; a sane one is.
    t2 = fresh_trip(api, world, approx_km=1300)
    complete_and_close(api, t2)
    _sheet(api, t2, start=100, end=400)
    assert _trip(_computed(api, t2["trip_id"]), t2)["km_source"] == "sheet"


def test_the_truck_counts_the_km_between_its_sheets(api, world, db):
    """Truck km = its sheets' km + the km between them (on no sheet), costed on the
    reconcile's own line; the truck panel splits its km and checks the fuel bought."""
    a = fresh_trip(api, world, trip_category="SHIFTING", approx_km=40)
    complete_and_close(api, a)
    b = create_trip(api, world, trip_category="SHIFTING", driver_id=a["driver_id"], vehicle_id=a["vehicle_id"], approx_km=30)
    complete_and_close(api, b)
    _sheet(api, a, start=8000, end=8050)      # 40 loaded + 10 empty
    _sheet(api, b, start=8110, end=8140)      # 60 km between the sheets, 30 loaded
    import models
    truck = db.query(models.Truck).filter_by(truck_id=a["vehicle_id"]).one()
    db.add(models.FuelLog(truck_id=truck.id, date=date.today(), odometer=8140, litres=40, price_per_litre=100, total_cost=4000))
    db.commit()
    data = _computed(api)
    e = _truck(data, a["vehicle_id"])
    assert e["sheet_km"] == 80 and e["gap_km"] == 60 and e["total_km"] == 140
    assert [(g["from_trip"], g["to_trip"], g["km"]) for g in e["money"]["gaps"]] == [(a["trip_id"], b["trip_id"], 60)]
    assert e["money"]["km_parts"] == {"loaded": 70, "empty": 10, "between": 60, "total": 140,
                                      "empty_pct": round(70 / 140 * 100, 1)}
    fc = e["money"]["fuel_check"]
    assert fc["bought"] == 4000 and fc["fills"] == 1 and fc["litres"] == 40
    if e["money"]["diesel"]:
        assert fc["diff_pct"] == round((4000 - e["money"]["diesel"]) / e["money"]["diesel"] * 100, 1)
    rc = e["money"]["reconcile"]
    assert rc["between_km"] == 60
    if rc["trips_judged"]:
        assert rc["between_sheets"] < 0
        assert abs(e["money"]["net"] - (rc["trips_final"] + rc["empty_running"] + rc["between_sheets"] + rc["maintenance"]
                                        + rc["emi"] + rc["documents"] + rc["other"])) < 0.05
    # A gap too big to be real (a missing trip / typo) is listed, not counted.
    c = create_trip(api, world, trip_category="SHIFTING", driver_id=a["driver_id"], vehicle_id=a["vehicle_id"], approx_km=30)
    complete_and_close(api, c)
    _sheet(api, c, start=12000, end=12030)
    data = _computed(api)
    e = _truck(data, a["vehicle_id"])
    assert e["gap_km"] == 60 and e["total_km"] == 170
    assert data["data_health"]["sheet_gaps_not_counted"] >= 1


def test_empty_runs_say_where_they_were_run(api, world):
    """A journey sheet's empty km are named by their legs (each Return Trip's empty
    run before it, then what's left: back to base), and the km between two sheets
    are an Empty run row of their own, next to the trip they led to."""
    before = fresh_trip(api, world, trip_category="SHIFTING", origin="TUTICORIN", destination="GANGAIKONDAN", approx_km=40)
    complete_and_close(api, before)
    _sheet(api, before, start=900, end=940)
    out = create_trip(api, world, trip_category="OUTSTATION", driver_id=before["driver_id"], vehicle_id=before["vehicle_id"],
                      origin="TUTICORIN", destination="COIMBATORE", approx_km=346)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="TIRUPUR", destination="TUTICORIN", approx_km=330,
                      return_of_trip_id=out["id"], empty_km_before=52, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, out, start=997, end=997 + 346 + 52 + 330 + 10, hire=30000)   # 57 km after `before`; 10 km unexplained
    _sheet(api, ret, hire=20000)

    data = _computed(api)
    mine = [x for x in data["empties"] if x["truck_id"] == out["vehicle_id"]]
    sheet = next(x for x in mine if x["kind"] == "sheet" and x["trip_id"] == out["id"])
    assert sheet["km"] == 62
    assert [(l["from"], l["to"], l["km"]) for l in sheet["legs"]] == [("COIMBATORE", "TIRUPUR", 52), ("TUTICORIN", "", 10)]
    assert "COIMBATORE → TIRUPUR 52 km" in sheet["route_text"]

    gap = next(x for x in mine if x["kind"] == "between")
    assert gap["km"] == 57 and gap["trips"] == [before["trip_id"], out["trip_id"]] and gap["trip_id"] == out["id"]
    assert (gap["from"], gap["to"]) == ("GANGAIKONDAN", "TUTICORIN")
    # Counted in the Trips tab's empty running, once only on the truck.
    assert data["trip_totals"]["empty"]["km"] >= 62 + 57
    truck = next(x for x in data["trucks"] if x["truck_id"] == out["vehicle_id"])
    assert truck["gap_km"] == 57 and truck["total_km"] == 40 + 738 + 57


def test_excel_empty_running_one_line_per_leg(api, world):
    """Excel "Empty Running": a journey sheet's empty run is one line per leg (the
    run to a Return Trip's pickup, then back to base), as the page shows it; the
    lines add up to the run, and the sheet's km sit on its first line only."""
    from io import BytesIO
    from openpyxl import load_workbook
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE", approx_km=346)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="TIRUPUR", destination="TUTICORIN", approx_km=330,
                      return_of_trip_id=out["id"], empty_km_before=52, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, out, start=3000, end=3000 + 346 + 52 + 330 + 20, hire=30000)
    _sheet(api, ret, hire=20000)
    t = date.today()
    res = api.get("/pl-summary/export", params={"start_date": t.replace(day=1).isoformat(), "end_date": t.isoformat(),
                                                "mode": "Advanced", "search": out["trip_id"]})
    ws = load_workbook(BytesIO(res.content))["Empty Running"]
    mine = [[c.value for c in row] for row in ws.iter_rows(min_row=2) if row[0].value == out["trip_id"]]
    assert [r[5] for r in mine] == [f"COIMBATORE → TIRUPUR (to {ret['trip_id']}'s pickup)", "TUTICORIN → back to base / not explained"]
    assert [r[8] for r in mine] == [52, 20]
    assert mine[0][6] == 748 and mine[0][7] == 676 and mine[1][6] is None


def test_view_reports_show_km_source_split_and_journey_order(api, world):
    """Profitability → View: Trips says where each trip's km came from; Trucks
    has the km split (loaded / empty on the sheets / between sheets) as columns.
    Journey Profitability → View: each journey's parts in the order they were
    run - the run from the last trip, a trip, the empty run to the Return Trip's
    pickup, the Return Trip, back to base."""
    from io import BytesIO
    from openpyxl import load_workbook
    before = fresh_trip(api, world, trip_category="SHIFTING", origin="TUTICORIN", destination="GANGAIKONDAN", approx_km=40)
    complete_and_close(api, before)
    _sheet(api, before, start=7000, end=7040)
    out = create_trip(api, world, trip_category="OUTSTATION", driver_id=before["driver_id"], vehicle_id=before["vehicle_id"],
                      origin="TUTICORIN", destination="COIMBATORE", approx_km=346)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="TIRUPUR", destination="TUTICORIN", approx_km=330,
                      return_of_trip_id=out["id"], empty_km_before=52, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, out, start=7097, end=7097 + 346 + 52 + 330 + 10, hire=30000)   # 57 km gap; 10 km back to base
    _sheet(api, ret, hire=20000)
    t = date.today()
    q = {"start_date": t.replace(day=1).isoformat(), "end_date": t.isoformat(), "mode": "Advanced"}
    wb = load_workbook(BytesIO(api.get("/pl-summary/export", params=q).content))

    trips = wb["Trips"]
    head = [c.value for c in trips[2]]
    col = head.index("KM from")
    row = next(r for r in trips.iter_rows(min_row=3, values_only=True) if r[0] == out["trip_id"])
    assert row[col] == "Approx KM"

    trucks = wb["Trucks"]
    head = [c.value for c in trucks[2]]
    row = next(r for r in trucks.iter_rows(min_row=3, values_only=True) if r[0] == out["vehicle_id"])
    got = {h: row[head.index(h)] for h in ("Loaded KM (trips' own)", "Empty KM on the sheets", "KM between sheets")}
    assert got == {"Loaded KM (trips' own)": 40 + 346 + 330, "Empty KM on the sheets": 62, "KM between sheets": 57}

    res = api.get("/exports/resource-report", params={"kind": "journeyprofit", "resource_type": "Advanced",
                                                       "from_date": q["start_date"], "to_date": q["end_date"],
                                                       "search": out["trip_id"]})
    book = load_workbook(BytesIO(res.content))
    parts = [r[1] for ws in book.worksheets for r in ws.iter_rows(values_only=True) if r and r[0] == out["trip_id"] and r[1]]
    assert parts[-5:] == ["Run from the truck's last trip", "Trip", "Empty run (on its sheet)", "Return Load",
                          "Empty running (on its sheet)"], parts


def test_a_blank_sheet_is_not_charged_route_or_approx_km(api, world):
    """Found on a copy of the real data (2026-11-29): TRP-2334's sheet has no
    readings and the truck's odometer runs on with no gap around it - once its
    route got a distance it was charged 348 km the truck never drove. A blank
    sheet stays "no km" (can't be judged), as before."""
    t = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="ERODE", approx_km=348)
    complete_and_close(api, t)
    _sheet(api, t)
    data = _computed(api, t["trip_id"])
    row = _trip(data, t)
    assert row["total_km"] == 0 and row["km_source"] == "sheet"
    assert row["money"]["final_profit"] is None
    assert not [x for x in data["empties"] if x["trip_id"] == t["id"]]


def test_an_export_trip_with_a_round_trip_approx_km_is_charged_its_sheet(api, world):
    """An Export trip's Approx KM typed as the round trip (800) is doubled to
    1,600 - but its sheet ran 805: it's charged 805, not 795 km never driven."""
    t = fresh_trip(api, world, trip_category="EXPORT TRIP (OUTSTATION)", approx_km=800)
    complete_and_close(api, t)
    _sheet(api, t, start=20000, end=20805)
    row = _trip(_computed(api, t["trip_id"]), t)
    assert row["total_km"] == 805 and row["planned_km"] == 1600 and row["km_source"] == "approx"
