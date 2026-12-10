"""Trip Profitability's journey rows (pl_journeys.py): an Import trip with its
Return Loads and its sheets' empty km is one row; the per-trip money and totals
don't move. And an old Return Load with no km of its own doesn't lose the
journey sheet's km (pl_km: the rest of the sheet is its empty running)."""
from datetime import date
from urllib.parse import urlencode

from world import complete_and_close, create_trip, fresh_trip

IMPORT = "IMPORT TRIP (OUTSTATION)"


def _sheet(api, trip, start=None, end=None, hire=20000):
    return api.post(f"/trips/{trip['id']}/sheet", json={
        "trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
        "start_km": start, "end_km": end, "hire_amount": hire, "vehicle_id": trip["vehicle_id"]})


def _computed(api, search=""):
    t = date.today()
    return api.get("/pl-summary/computed?" + urlencode({"start_date": t.replace(day=1).isoformat(),
                                                        "end_date": t.isoformat(), "mode": "Advanced", "search": search}))


def _row(data, t):
    return next(x for x in data["trips"] if x["trip_id"] == t["id"])


def _journey(api, world, ret_km=405):
    out = fresh_trip(api, world, trip_category=IMPORT, origin="TUTICORIN", destination="COCHIN", approx_km=336)
    complete_and_close(api, out)
    ret = create_trip(api, world, trip_category="RETURN TRIP", driver_id=out["driver_id"], vehicle_id=out["vehicle_id"],
                      origin="THRISSUR", destination="TUTICORIN", approx_km=ret_km,
                      return_of_trip_id=out["id"], empty_km_before=70, empty_km_source="map")
    complete_and_close(api, ret)
    _sheet(api, out, start=1000, end=1830, hire=30000)
    _sheet(api, ret, hire=25000)
    return out, ret


def test_an_import_trip_and_its_return_load_are_one_row(api, world):
    out, ret = _journey(api, world)
    data = _computed(api, out["vehicle_id"])
    j = next(x for x in data["journeys"] if x["trip_id"] == out["id"])
    assert j["trip_codes"] == [out["trip_id"], ret["trip_id"]] and j["return_loads"] == 1
    assert j["km"] == 830 and j["loaded_km"] == 336 + 405 and j["empty_km"] == 89    # the whole sheet
    assert _row(data, out)["journey_id"] == out["id"] and _row(data, ret)["journey_id"] == out["id"]
    e = next(x for x in data["empties"] if x["trip_id"] == out["id"])
    assert e["journey_id"] == out["id"]                     # the way home is the journey's, not "Empty running"
    rows = [_row(data, out), _row(data, ret)]
    if all(r["money"]["final_profit"] is not None for r in rows) and e["money"]["final_profit"] is not None:
        want = sum(r["money"]["final_profit"] for r in rows) + e["money"]["final_profit"]
        assert abs(j["money"]["final_profit"] - want) < 0.05
    rt = data["row_totals"]
    assert rt["rows"] == 1 and rt["journeys"] == 1 and rt["empty"]["runs"] == 0   # counted once
    tt = data["trip_totals"]
    assert tt["trips"] == 2                                 # the per-trip totals are as before
    if tt["final_after_empty"] is not None and rt["final_after_empty"] is not None:
        assert abs(tt["final_after_empty"] - rt["final_after_empty"]) < 0.05


def test_an_import_trip_alone_carries_its_way_home(api, world):
    t = fresh_trip(api, world, trip_category=IMPORT, origin="TUTICORIN", destination="NAMAKKAL", approx_km=330)
    complete_and_close(api, t)
    _sheet(api, t, start=5000, end=5710)
    data = _computed(api, t["vehicle_id"])
    j = next(x for x in data["journeys"] if x["trip_id"] == t["id"])
    assert j["return_loads"] == 0 and j["km"] == 710 and j["empty_km"] == 380
    assert data["row_totals"]["empty"]["km"] == 0


def test_a_return_load_with_no_km_keeps_the_sheet_km(api, world):
    """An old Return Load: no Approx KM, no route, 0 km sheet. The journey's sheet
    km aren't lost: the Import trip gets its own km, the rest is the sheet's
    empty running, and the journey judges the Return Load on its hire."""
    import database, models
    out, ret = _journey(api, world)
    db = database.SessionLocal()
    try:
        r = db.get(models.Trip, ret["id"])
        r.approx_km = r.approx_trip_distance = r.customer_destination_id = None
        r.empty_km_before = None
        db.commit()
    finally:
        db.close()
    data = _computed(api, out["vehicle_id"])
    assert _row(data, out)["total_km"] == 336 and _row(data, ret)["total_km"] == 0
    e = next(x for x in data["empties"] if x["trip_id"] == out["id"])
    assert e["km"] == 830 - 336                            # nothing lost
    j = next(x for x in data["journeys"] if x["trip_id"] == out["id"])
    assert j["km"] == 830 and j["zero_km"] == [ret["trip_id"]]
    if _row(data, out)["money"]["final_profit"] is not None:
        assert j["money"]["final_profit"] is not None      # judged: the Return Load counts its hire


def test_a_return_load_under_review_leaves_the_rest_of_the_journey_counted(api, world):
    """Only the trip under review is left out; the Import trip still counts."""
    import database, models
    out, ret = _journey(api, world)
    db = database.SessionLocal()
    try:
        db.get(models.Trip, ret["id"]).flagged_for_recheck = True
        db.commit()
    finally:
        db.close()
    data = _computed(api, out["vehicle_id"])
    j = next(x for x in data["journeys"] if x["trip_id"] == out["id"])
    assert not j["excluded_from_totals"] and j["under_review"] == [ret["trip_id"]]
    assert j["hire"] == _row(data, out)["hire_amount"]     # the Return Load's hire is left out


def test_the_trucks_tab_names_the_return_loads_money(api, world):
    """A 0-km Return Load's hire less expenses is its own reconcile line on the
    Trucks tab ("unjudged"), not unexplained "other"."""
    import database, models
    out, ret = _journey(api, world)
    db = database.SessionLocal()
    try:
        r = db.get(models.Trip, ret["id"])
        r.approx_km = r.approx_trip_distance = r.customer_destination_id = None
        db.commit()
    finally:
        db.close()
    data = _computed(api, out["vehicle_id"])
    rl = _row(data, ret)
    if rl["money"]["final_profit"] is None:
        truck = next(x for x in data["trucks"] if x["truck_id"] == rl["truck_id"])
        rc = truck["money"]["reconcile"]
        assert rc["unjudged_return_loads"] >= 1 and rc["unjudged"] >= rl["money"]["trip_profit"] - 1
        assert abs(rc["other"]) < abs(rc["unjudged"])       # named, not left in "other"


def test_the_excel_has_a_journeys_sheet(api, world):
    """Profitability's Excel: a Journeys sheet, one line per journey, its money
    the Trips sheet's lines with that Journey + its Empty Running lines."""
    from io import BytesIO
    from openpyxl import load_workbook
    out, ret = _journey(api, world)
    t = date.today()
    q = {"start_date": t.replace(day=1).isoformat(), "end_date": t.isoformat(), "mode": "Advanced", "search": out["vehicle_id"]}
    j = next(x for x in _computed(api, out["vehicle_id"])["journeys"] if x["trip_id"] == out["id"])
    sheets = {s["name"]: s["rows"] for s in api.get("/pl-summary/export-preview", params=q)["sheets"]}
    rows = sheets["Journeys"]
    assert rows[0][0] == "Journey"
    line = next(r for r in rows[1:] if r[0] == out["trip_id"])
    assert line[4] == f"{out['trip_id']}, {ret['trip_id']}"
    money = lambda v: float(str(v).replace(",", "")) if v not in ("", None) else None
    assert abs(money(line[9]) - j["hire"]) < 0.01
    if j["money"]["final_profit"] is not None:
        assert abs(money(line[13]) - j["money"]["final_profit"]) < 0.01
    trips = sheets["Trips"]
    head = trips[0]
    col = head.index("Journey")
    assert {r[0] for r in trips[1:] if r[col] == out["trip_id"]} == {out["trip_id"], ret["trip_id"]}
    wb = load_workbook(BytesIO(api.get("/pl-summary/export", params=q).content))
    ws = wb["Journeys"]
    r = next(c.row for c in ws["A"] if c.value == out["trip_id"])
    assert str(ws.cell(row=r, column=10).value).startswith("=SUMIF(Trips!")     # hire from the Trips sheet
    if j["money"]["final_profit"] is not None:
        assert ws.cell(row=r, column=14).value == f"=J{r}-K{r}-L{r}-M{r}"
