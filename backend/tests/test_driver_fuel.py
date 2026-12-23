"""Driver app Fuel tab (2026-12-19): a driver sends a diesel fill for any
company truck - odometer km, litres and three photos (odometer, pump screen,
bill). It waits until the office adds it to Fuel History (from Fuel History, or
the Trip Sheet's "Use these") or sets it aside. Throw-away drivers and trucks only."""
import random
from datetime import date, datetime, timedelta, timezone

import pytest

import models
from test_driver_app_login import JPEG, PASSWORD, _free_phone, _h, _login, _make_driver
from world import complete_and_close, fresh_trip

PHOTOS = {k: (f"{k}.jpg", JPEG, "image/jpeg") for k in ("odometer_photo", "pump_photo", "bill_photo")}


@pytest.fixture()
def setup(db):
    made: dict[str, list] = {"drivers": [], "trucks": []}

    def driver():
        d = _make_driver(db, _free_phone(db))
        made["drivers"].append(d)
        return d

    def truck(**extra):
        tag = random.randint(10**5, 10**6 - 1)
        t = models.Truck(truck_id=f"PYT-T{tag}", registration_number=f"PYT{tag}", manufacturer="Tata",
                         model_name="Signa", truck_type="20 FT RIGID", tyre_layout="10+1", **extra)
        db.add(t)
        db.commit()
        made["trucks"].append(t)
        return t

    yield driver, truck
    for t in made["trucks"]:
        db.query(models.DriverFuelFill).filter(models.DriverFuelFill.truck_id == t.id).delete()
        db.query(models.FuelLogEditEvent).filter(models.FuelLogEditEvent.truck_id == t.id).delete()
        db.query(models.FuelLog).filter(models.FuelLog.truck_id == t.id).delete()
        db.delete(db.merge(t))
    for d in made["drivers"]:
        db.delete(db.merge(d))
    db.commit()


def _send(client, token, truck_id, km="125300", litres="210.5", amount="19471.25", rate="92.50", files=None):
    data = {"truck_id": str(truck_id), "km": km, "litres": litres}
    if rate is not None:
        data["rate"] = rate
    if amount is not None:
        data["amount"] = amount
    return client.post("/driver-app/fuel", headers=_h(token), data=data,
                       files=PHOTOS if files is None else files)


def test_driver_sends_a_fill_and_the_office_adds_it_or_sets_it_aside(client, db, setup, auth):
    make_driver, make_truck = setup
    driver, other = make_driver(), make_driver()
    truck = make_truck(odometer=125000)
    token = _login(client, driver.contact_number, PASSWORD)["access_token"]

    # Every company truck to pick from, with its last known km.
    trucks = client.get("/driver-app/fuel/trucks", headers=_h(token)).json()
    mine = next(t for t in trucks["trucks"] if t["id"] == truck.id)
    assert mine == {"id": truck.id, "number": truck.registration_number, "last_km": 125000,
                    "last_fill_km": None, "last_fill_date": None, "avg_kmpl": None, "rate": None, "rate_from": None}

    # All three photos, a whole km and sensible litres are needed.
    res = _send(client, token, truck.id, files={k: v for k, v in PHOTOS.items() if k != "bill_photo"})
    assert res.status_code == 422 and "bill" in res.json()["detail"]
    res = _send(client, token, truck.id, files={**PHOTOS, "pump_photo": ("p.jpg", b"not a picture", "image/jpeg")})
    assert res.status_code == 415 and "diesel pump" in res.json()["detail"]
    assert _send(client, token, truck.id, km="12a").status_code == 422
    assert _send(client, token, truck.id, litres="0").status_code == 422
    assert _send(client, token, truck.id, litres="2000").status_code == 422
    # The diesel rate per litre.
    for bad in (None, "", "0", "abc", "92.555", "900"):
        res = _send(client, token, truck.id, rate=bad)
        assert res.status_code == 422 and "diesel rate" in res.json()["detail"], (bad, res.text)
    # And the rupees on the bill.
    for bad in (None, "", "0", "abc", "12.345", "400000"):
        res = _send(client, token, truck.id, amount=bad)
        assert res.status_code == 422 and "bill amount" in res.json()["detail"], (bad, res.text)
    assert _send(client, token, 0).status_code == 404

    res = _send(client, token, truck.id)
    assert res.status_code == 201, res.text
    first = res.json()
    assert (first["status"], first["odometer"], first["litres"], first["amount"], first["rate"], first["trip"]) == (
        "Sent", 125300, 210.5, 19471.25, 92.5, None)
    # A double tap is refused; a reading below the last one is kept, marked.
    assert _send(client, token, truck.id).status_code == 409
    second = _send(client, token, truck.id, km="124000", litres="50", amount="4625").json()
    db.commit()
    row = db.get(models.DriverFuelFill, second["id"])
    assert (row.km_check, row.ref_km, row.driver_name) == ("low", 125300, driver.name)

    # The truck's last diesel fill now shows under the km box: the highest
    # reading, not the low one sent after it.
    mine = next(t for t in client.get("/driver-app/fuel/trucks", headers=_h(token)).json()["trucks"]
                if t["id"] == truck.id)
    india_today = (datetime.now(timezone.utc) + timedelta(hours=5, minutes=30)).date().isoformat()
    assert (mine["last_fill_km"], mine["last_fill_date"]) == (125300, india_today)

    fills = client.get("/driver-app/fuel", headers=_h(token)).json()["fills"]
    assert [f["id"] for f in fills] == [second["id"], first["id"]]
    pic = client.get(f"/driver-app/fuel/{first['id']}/photo/bill", headers=_h(token))
    assert pic.status_code == 200 and pic.content == JPEG
    other_token = _login(client, other.contact_number, PASSWORD)["access_token"]
    assert client.get(f"/driver-app/fuel/{first['id']}/photo/bill", headers=_h(other_token)).status_code == 404
    assert client.get("/driver-app/fuel", headers=_h(other_token)).json()["fills"] == []

    # The office: the fills to check, with their photos; not for drivers' tokens.
    office = auth("Admin")
    pending = client.get("/maintenance/driver-fuel-fills", headers=office, params={"truck_id": truck.id}).json()
    assert [p["id"] for p in pending] == [second["id"], first["id"]]
    assert pending[1]["driver_name"] == driver.name and pending[1]["status"] == "pending"
    assert (pending[0]["amount"], pending[1]["amount"], pending[1]["rate"]) == (4625.0, 19471.25, 92.5)
    assert client.get(f"/maintenance/driver-fuel-fills/{first['id']}/photo/pump", headers=office).content == JPEG
    assert client.get("/maintenance/driver-fuel-fills", headers=_h(token)).status_code == 401

    # Added with the rate read from the bill: a Fuel History row, once only.
    res = client.post(f"/maintenance/driver-fuel-fills/{first['id']}/add", headers=office,
                      json={"date": date.today().isoformat(), "price_per_litre": "92.50", "fuel_station": "IOCL Tuticorin"})
    assert res.status_code == 201, res.text
    db.commit()
    log = db.get(models.FuelLog, res.json()["id"])
    assert (log.odometer, float(log.litres), float(log.total_cost)) == (125300, 210.5, 19471.25)
    assert log.source == f"Driver App ({driver.name})"
    assert client.post(f"/maintenance/driver-fuel-fills/{first['id']}/add", headers=office,
                       json={"date": date.today().isoformat(), "price_per_litre": "92.50"}).status_code == 409
    # Once in Fuel History, the last fill comes from there (its date), not twice.
    mine = next(t for t in client.get("/driver-app/fuel/trucks", headers=_h(token)).json()["trucks"]
                if t["id"] == truck.id)
    assert (mine["last_fill_km"], mine["last_fill_date"]) == (125300, date.today().isoformat())

    # Set aside, with a reason.
    url = f"/maintenance/driver-fuel-fills/{second['id']}/dismiss"
    assert client.post(url, headers=office, json={"reason": " "}).status_code == 422
    assert client.post(url, headers=office, json={"reason": "Wrong km on the photo"}).status_code == 204
    states = {f["id"]: f["status"] for f in client.get("/driver-app/fuel", headers=_h(token)).json()["fills"]}
    assert states == {first["id"]: "Added", second["id"]: "Not used"}
    assert client.get("/maintenance/driver-fuel-fills", headers=office, params={"truck_id": truck.id}).json() == []
    done = client.get("/maintenance/driver-fuel-fills", headers=office,
                      params={"truck_id": truck.id, "status": "all"}).json()
    assert {f["status"] for f in done} == {"added", "dismissed"}

    # The Fuel History row deleted: the fill is back on the list.
    db.delete(db.get(models.FuelLog, log.id))
    db.commit()
    back = client.get("/maintenance/driver-fuel-fills", headers=office, params={"truck_id": truck.id}).json()
    assert [f["id"] for f in back] == [first["id"]]

    # The km check goes by the last diesel fill (125300, still waiting again),
    # not a higher reading from elsewhere, like the trips' Our Fleet odometer.
    db.get(models.Truck, truck.id).odometer = 130000
    db.commit()
    third = _send(client, token, truck.id, km="126000", litres="40", amount="3700").json()
    db.commit()
    assert db.get(models.DriverFuelFill, third["id"]).km_check is None


def test_the_office_edits_a_fill_and_it_shows_who_did(client, db, setup, auth):
    make_driver, make_truck = setup
    driver = make_driver()
    truck = make_truck(odometer=125000)
    token = _login(client, driver.contact_number, PASSWORD)["access_token"]
    fill = _send(client, token, truck.id).json()
    office = auth("Admin")
    url = f"/maintenance/driver-fuel-fills/{fill['id']}"
    good = {"truck_id": truck.id, "odometer": 125310, "litres": "200", "rate": "92.50", "amount": "18500"}

    # Checked like the driver's numbers; not for drivers' tokens; something must change.
    assert client.put(url, headers=_h(token), json=good).status_code == 401
    for bad, word in (({"odometer": 0}, "odometer"), ({"litres": "0"}, "litres"), ({"rate": "900"}, "diesel rate"),
                      ({"amount": "12.345"}, "bill amount"), ({"rate": None}, "diesel rate")):
        res = client.put(url, headers=office, json={**good, **bad})
        assert res.status_code == 422 and word in res.json()["detail"], (bad, res.text)
    same = {"odometer": 125300, "litres": "210.5", "rate": "92.50", "amount": "19471.25"}
    assert client.put(url, headers=office, json=same).json()["detail"] == "Nothing was changed."

    res = client.put(url, headers=office, json=good)
    assert res.status_code == 200, res.text
    row = res.json()
    assert (row["odometer"], row["litres"], row["rate"], row["amount"]) == (125310, 200.0, 92.5, 18500.0)
    assert row["edited_by"] and row["edited_at"]
    assert row["driver_values"] == {"odometer": 125300, "litres": 210.5, "rate": 92.5, "amount": 19471.25}

    # A second edit keeps the driver's first numbers, not the first edit's.
    row = client.put(url, headers=office, json={**good, "litres": "201"}).json()
    assert row["litres"] == 201.0 and row["driver_values"]["litres"] == 210.5

    # The driver's list shows the corrected numbers; adding uses them.
    mine = next(f for f in client.get("/driver-app/fuel", headers=_h(token)).json()["fills"] if f["id"] == fill["id"])
    assert (mine["odometer"], mine["litres"], mine["edited"]) == (125310, 201.0, True)
    res = client.post(f"{url}/add", headers=office, json={"date": date.today().isoformat(), "price_per_litre": "92.50"})
    assert res.status_code == 201, res.text
    db.commit()
    assert (db.get(models.FuelLog, res.json()["id"]).odometer) == 125310
    # Once in Fuel History it is edited there, not here.
    assert client.put(url, headers=office, json=good).status_code == 409


def test_a_fill_on_a_trip_comes_in_through_the_trip_sheet(client, api, world, db, auth):
    trip = fresh_trip(api, world)
    truck = db.query(models.Truck).filter(models.Truck.truck_id == trip["vehicle_id"]).one()
    fill = models.DriverFuelFill(truck_id=truck.id, trip_id=trip["id"], odometer=5000, litres=100,
                                 odometer_photo=JPEG, pump_photo=JPEG, bill_photo=JPEG, driver_name="Pytest")
    db.add(fill)
    db.commit()
    try:
        office = auth("Admin")
        on_trip = client.get("/maintenance/driver-fuel-fills", headers=office, params={"trip_id": trip["id"]}).json()
        assert [f["id"] for f in on_trip] == [fill.id]

        complete_and_close(api, trip)
        entry = {"date": date.today().isoformat(), "odometer": "5000", "litres": "100", "costPerLitre": "90",
                 "totalCost": "9000", "fuelStation": "", "driverFillId": fill.id}
        body = {"trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": date.today().isoformat(),
                "vehicle_id": trip["vehicle_id"], "diesel_entries": [entry]}
        api.post(f"/trips/{trip['id']}/sheet", json=body)
        db.commit()
        linked = db.get(models.DriverFuelFill, fill.id)
        log_id = linked.fuel_log_id
        assert log_id and db.get(models.FuelLog, log_id).source == f"Trip Sheet-{trip['trip_id']}"
        assert client.get("/maintenance/driver-fuel-fills", headers=office, params={"trip_id": trip["id"]}).json() == []

        # Taken off the sheet (another fill in its place): back on the list.
        api.post(f"/trips/{trip['id']}/sheet", json={**body, "diesel_entries": [{**entry, "driverFillId": None, "odometer": "5100"}]})
        db.commit()
        assert db.get(models.DriverFuelFill, fill.id).fuel_log_id is None
        # ...and the changed odometer reached Fuel History (it used to fail silently on a re-save).
        assert db.get(models.FuelLog, log_id).odometer == 5100
    finally:
        db.query(models.DriverFuelFill).filter(models.DriverFuelFill.id == fill.id).delete()
        db.commit()


def _send_adblue(client, token, truck_id, km="125300", litres="20", amount="1800", rate="90", files=None):
    return client.post("/driver-app/adblue", headers=_h(token),
                       data={"truck_id": str(truck_id), "km": km, "litres": litres, "amount": amount, "rate": rate},
                       files=PHOTOS if files is None else files)


def test_adblue_fills_take_the_same_road_into_adblue_history(client, db, setup, auth):
    """The app's AdBlue tab (2026-12-20): the same flow as diesel, kept apart from it."""
    make_driver, make_truck = setup
    driver = make_driver()
    truck = make_truck(odometer=125000)
    token = _login(client, driver.contact_number, PASSWORD)["access_token"]
    diesel = _send(client, token, truck.id).json()

    res = _send_adblue(client, token, truck.id, files={k: v for k, v in PHOTOS.items() if k != "pump_photo"})
    assert res.status_code == 422 and "AdBlue pump or cans" in res.json()["detail"]
    res = _send_adblue(client, token, truck.id, rate="0")
    assert res.status_code == 422 and "AdBlue rate" in res.json()["detail"]
    # Not a double of the diesel fill at the same km a moment ago.
    res = _send_adblue(client, token, truck.id)
    assert res.status_code == 201, res.text
    blue = res.json()
    assert _send_adblue(client, token, truck.id).status_code == 409

    # Each tab lists its own; the last AdBlue fill shows under the km box, no expected litres.
    assert [f["id"] for f in client.get("/driver-app/adblue", headers=_h(token)).json()["fills"]] == [blue["id"]]
    assert [f["id"] for f in client.get("/driver-app/fuel", headers=_h(token)).json()["fills"]] == [diesel["id"]]
    mine = next(t for t in client.get("/driver-app/adblue/trucks", headers=_h(token)).json()["trucks"] if t["id"] == truck.id)
    assert (mine["last_fill_km"], mine["avg_kmpl"]) == (125300, None)
    # The rate starts at the truck's manufacturer's AdBlue rate, as in the ERP's form.
    truck.manufacturer = "PYT Blue Maker"
    maker = models.AdBlueManufacturer(name=" pyt blue maker", default_price_per_litre=81.5)
    db.add(maker)
    db.commit()
    mine = next(t for t in client.get("/driver-app/adblue/trucks", headers=_h(token)).json()["trucks"] if t["id"] == truck.id)
    assert (mine["rate"], mine["rate_from"]) == (81.5, "maker:pyt blue maker")
    db.delete(maker)
    db.commit()
    assert all(t["rate"] is None for t in client.get("/driver-app/fuel/trucks", headers=_h(token)).json()["trucks"])
    assert client.get(f"/driver-app/adblue/{blue['id']}/photo/pump", headers=_h(token)).content == JPEG

    office = auth("Admin")
    rows = client.get("/maintenance/driver-adblue-fills", headers=office, params={"truck_id": truck.id}).json()
    assert [r["id"] for r in rows] == [blue["id"]]
    assert [r["id"] for r in client.get("/maintenance/driver-fuel-fills", headers=office,
                                        params={"truck_id": truck.id}).json()] == [diesel["id"]]
    # The diesel routes don't take an AdBlue fill, nor the other way round.
    assert client.post(f"/maintenance/driver-fuel-fills/{blue['id']}/dismiss", headers=office,
                       json={"reason": "x"}).status_code == 404
    assert client.put(f"/maintenance/driver-adblue-fills/{diesel['id']}", headers=office,
                      json={"odometer": 1, "litres": "1"}).status_code == 404

    url = f"/maintenance/driver-adblue-fills/{blue['id']}"
    row = client.put(url, headers=office, json={"truck_id": truck.id, "odometer": 125300, "litres": "21",
                                                "rate": "90", "amount": "1890"}).json()
    assert row["litres"] == 21.0 and row["edited_by"] and row["driver_values"]["litres"] == 20.0

    res = client.post(f"{url}/add", headers=office, json={"date": date.today().isoformat(), "price_per_litre": "90",
                                                         "total_cost": "1890", "supplier": "IOCL Tuticorin"})
    assert res.status_code == 201, res.text
    db.commit()
    log = db.get(models.AdBlueLog, res.json()["id"])
    assert (log.odometer, float(log.litres), float(log.total_cost), log.supplier) == (125300, 21.0, 1890.0, "IOCL Tuticorin")
    assert log.remarks == f"From the driver app ({driver.name})"
    states = {f["id"]: f["status"] for f in client.get("/driver-app/adblue", headers=_h(token)).json()["fills"]}
    assert states == {blue["id"]: "Added"}
    assert client.post(f"{url}/add", headers=office, json={"date": date.today().isoformat(),
                                                          "price_per_litre": "90"}).status_code == 409
    # The diesel fill is still waiting: the AdBlue log's id says nothing about it.
    assert client.get("/maintenance/driver-fuel-fills", headers=office,
                      params={"truck_id": truck.id}).json()[0]["status"] == "pending"
    # No manufacturer rate: the truck's last AdBlue History price.
    mine = next(t for t in client.get("/driver-app/adblue/trucks", headers=_h(token)).json()["trucks"] if t["id"] == truck.id)
    assert (mine["rate"], mine["rate_from"]) == (90.0, "last")
    db.query(models.AdBlueLog).filter(models.AdBlueLog.truck_id == truck.id).delete()
    db.commit()


def test_the_office_looks_at_and_dismisses_an_adblue_fill(client, db, setup, auth):
    make_driver, make_truck = setup
    driver, truck = make_driver(), make_truck(odometer=125000)
    token = _login(client, driver.contact_number, PASSWORD)["access_token"]
    fill = _send_adblue(client, token, truck.id).json()
    office, url = auth("Admin"), f"/maintenance/driver-adblue-fills/{fill['id']}"

    for which in ("odometer", "pump", "bill"):
        assert client.get(f"{url}/photo/{which}", headers=office).content == JPEG
    assert client.get(f"{url}/photo/pump", headers=_h(token)).status_code == 401

    assert client.post(f"{url}/dismiss", headers=office, json={"reason": " "}).status_code == 422
    assert client.post(f"{url}/dismiss", headers=office, json={"reason": "sent twice"}).status_code == 204
    db.commit()
    row = db.get(models.DriverFuelFill, fill["id"])
    assert row.dismissed_at and row.dismiss_reason == "sent twice" and row.fuel_log_id is None
    assert client.get("/maintenance/driver-adblue-fills", headers=office, params={"truck_id": truck.id}).json() == []
