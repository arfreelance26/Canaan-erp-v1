"""Claude connector: a booking is checked against the records it names, and a trip
sheet read from a photo against its trip, before anything can be saved."""
import base64
import io
from datetime import date, timedelta

import pytest

import models
from mcp_helpers import Claude, new_admin
from mcp_server.relations import FROM_PAPER
from test_mcp_changes import SHEET, TODAY, booking, free_pair, prepare, world  # noqa: F401 — free_pair and world are fixtures
from world import complete_and_close, container_no, create_driver, create_truck, fresh_trip, sheeted_trip

BOOK = "POST /trips"
EDIT = "PUT /trips/{trip_id}"


@pytest.fixture(scope="module")
def claude(client, app):
    from database import SessionLocal
    with SessionLocal() as s:
        admin = new_admin(s)
    return Claude(client).connect(admin.username)


@pytest.fixture()
def closed(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    return trip


# ── Booking ─────────────────────────────────────────────────────────────────

def test_the_route_is_found_and_linked(claude, world, free_pair):
    ready = prepare(claude, BOOK, body=booking(world, *free_pair))
    sent = {c["field"]: c["to"] for c in ready["changes"]}
    assert sent["customer_destination_id"] == world.destination["id"] and "customer_destination_id" in ready["filled_from_records"]
    assert ready["related"]["customer"] == world.customer["name"] and free_pair[0]["registration_number"] in ready["related"]["truck"]


def test_a_price_and_places_come_from_the_route(claude, api, world, free_pair, db):
    price = models.CustomerPricing(customer_id=world.customer["id"], customer_destination_id=world.destination["id"], rate=15500)
    db.add(price)
    db.commit()
    try:
        ready = prepare(claude, BOOK, body=booking(world, *free_pair, transport_hire_amount=None, origin=None,
                                                   customer_destination_id=world.destination["id"]))
        sent = {c["field"]: c["to"] for c in ready["changes"]}
        assert float(sent["transport_hire_amount"]) == 15500 and "transport_hire_amount" not in ready["left_empty"]
        said = prepare(claude, BOOK, body=booking(world, *free_pair))["warnings"]
        assert any("₹15,500.00, not ₹12,000.00" in w for w in said)
    finally:
        db.delete(price)
        db.commit()


@pytest.mark.parametrize("wrong, says", [
    ({"vehicle_id": "CGI-NONE"}, "no truck CGI-NONE"), ({"driver_id": "DRV-NONE"}, "no driver DRV-NONE"),
    ({"customer_id": 99999999}, "Pick the customer"), ({"customer_destination_id": 99999999}, "isn't an active route"),
    ({"destination": "NOWHERE AT ALL"}, "no saved route"), ({"container_specification": None}, "Container Specification"),
    ({"trip_category": "RETURN TRIP", "origin": None}, "origin and the destination"),
])
def test_what_doesnt_belong_together_is_refused(claude, world, free_pair, wrong, says):
    said = prepare(claude, BOOK, True, body=booking(world, *free_pair, **wrong))
    assert says in said and said.startswith("Not ready to save")


def test_another_driver_needs_a_reason(claude, api, world, free_pair):
    other = create_driver(api)
    said = prepare(claude, BOOK, True, body=booking(world, free_pair[0], other))
    assert free_pair[1]["name"] in said and "driver_change_remark" in said
    ready = prepare(claude, BOOK, body=booking(world, free_pair[0], other, driver_change_remark="on leave"))
    assert any(other["name"] in w for w in ready["warnings"])
    assert "No driver is assigned" in prepare(claude, BOOK, True, body=booking(world, create_truck(api), other))


def test_a_container_on_another_trip_is_said(claude, api, world, free_pair):
    number = container_no()
    trip = fresh_trip(api, world, container_number=number)
    ready = prepare(claude, BOOK, body=booking(world, *free_pair, container_number=number))
    assert any(number in w and trip["trip_id"] in w for w in ready["warnings"])


def test_checking_leaves_nothing_behind(claude, db, world, free_pair):
    count = lambda: (db.rollback(), db.query(models.Trip).count())[1]
    before = count()
    prepare(claude, BOOK, body=booking(world, *free_pair))
    assert count() == before


def test_moving_a_trip_to_a_busy_or_unknown_truck(claude, api, world):
    trip, busy = fresh_trip(api, world), fresh_trip(api, world)
    where = {"path": {"trip_id": trip["id"]}}
    assert busy["trip_id"] in prepare(claude, EDIT, True, body={"vehicle_id": busy["vehicle_id"]}, **where)
    assert "no truck X-1" in prepare(claude, EDIT, True, body={"vehicle_id": "X-1"}, **where)
    ready = prepare(claude, EDIT, body={"destination": "SOMEWHERE ELSE"}, **where)
    assert ready["warnings"] and [c["field"] for c in ready["changes"]] == ["destination"]


# ── Trip sheet ──────────────────────────────────────────────────────────────

def paper(**read):
    return {**dict.fromkeys(FROM_PAPER), "start_km": 1000, "end_km": 1080, **read}


def test_a_sheet_from_a_photo(claude, api, closed):
    start = claude.tool("start_trip_sheet", trip=closed["trip_id"].lower())
    assert start["trip"]["id"] == closed["id"] and start["action"] == SHEET and "Toll" in start["boxes"]["toll_charges"]
    where = {"path": {"trip_id": start["trip"]["id"]}}
    read = paper(toll_charges=450, mamol_expense=300, diesel_entries=[{"date": TODAY, "odometer": 1020, "litres": 50, "costPerLitre": 90}])
    ready = prepare(claude, SHEET, body=read, **where)
    sent = {c["field"]: c["to"] for c in ready["changes"]}
    assert (sent["vehicle_id"], sent["driver_id"], sent["from_location"]) == (closed["vehicle_id"], closed["driver_id"], closed["origin"])
    assert sent["trip_sheet_date"] == TODAY and sent["diesel_entries"][0]["totalCost"] == "4500.00"
    assert "parking_expense" in ready["left_empty"] and "vehicle_id" in ready["filled_from_records"] and "toll_charges" not in ready["filled_from_records"]
    assert api.get(f"/trips/{closed['id']}/sheet") is None

    claude.tool("apply_change", change_id=ready["change_id"])
    sheet = api.get(f"/trips/{closed['id']}/sheet")
    assert (float(sheet["toll_charges"]), float(sheet["mamol_expense"]), float(sheet["total_km"])) == (450, 300, 80)
    assert float(sheet["hire_amount"]) == float(closed["transport_hire_amount"] or 0) and sheet["vehicle_id"] == closed["vehicle_id"]
    again = claude.tool("start_trip_sheet", trip=str(closed["booking_reference_no"]))
    assert float(again["already_saved"]["toll_charges"]) == 450


def _sheet_state(api, trip):
    t = next(t for t in api.get("/trips") if t["id"] == trip["id"])
    return t["trip_sheet_collected"], t["trip_sheet_received"]


def test_the_paper_is_received_before_the_figures_are_saved(claude, api, closed):
    where = {"path": {"trip_id": closed["id"]}}
    assert claude.tool("start_trip_sheet", trip=closed["trip_id"])["receiving"] == {"delivered": False, "received": False}
    ready = prepare(claude, SHEET, body=paper(), **where)
    assert ready["done_first"] == ["Mark the trip sheet as delivered", "Mark the trip sheet as received"]
    assert any("really in hand" in w for w in ready["warnings"]) and any("In-trip expenses" in w for w in ready["warnings"])
    assert _sheet_state(api, closed) == (False, False), "preparing must not receive"
    assert claude.tool("apply_change", change_id=ready["change_id"])["done_first"] == ready["done_first"]
    assert _sheet_state(api, closed) == (True, True) and api.get(f"/trips/{closed['id']}/sheet")
    # A correction of a saved sheet receives nothing.
    assert "done_first" not in prepare(claude, SHEET, body={"toll_charges": 80}, **where)


def test_only_the_steps_still_open_are_done(claude, api, closed):
    where = {"path": {"trip_id": closed["id"]}, "body": paper()}
    api.post(f"/trips/{closed['id']}/collect-sheet", json={"collected": True})
    ready = prepare(claude, SHEET, **where)
    assert ready["done_first"] == ["Mark the trip sheet as received"]
    api.post(f"/trips/{closed['id']}/receive-sheet")            # someone else, meanwhile
    assert "done_first" not in claude.tool("apply_change", change_id=ready["change_id"])


def test_a_delivery_undone_meanwhile_stops_the_save(claude, api, closed):
    api.post(f"/trips/{closed['id']}/collect-sheet", json={"collected": True})
    ready = prepare(claude, SHEET, path={"trip_id": closed["id"]}, body=paper())
    api.post(f"/trips/{closed['id']}/reject-sheet", json={"reason": "torn page"})
    assert "Prepare it again" in claude.tool("apply_change", True, change_id=ready["change_id"])
    assert _sheet_state(api, closed) == (False, False) and api.get(f"/trips/{closed['id']}/sheet") is None
    assert any("torn page" in w for w in prepare(claude, SHEET, path={"trip_id": closed["id"]}, body=paper())["warnings"])


def test_refused_figures_say_the_sheet_stays_received(claude, api, closed, monkeypatch):
    from mcp_server.erp import Erp, ErpError
    send = Erp.send

    async def refuse(self, method, path, *a, **k):
        if path.endswith("/sheet"):
            raise ErpError("No.")
        return await send(self, method, path, *a, **k)
    ready = prepare(claude, SHEET, path={"trip_id": closed["id"]}, body=paper())
    monkeypatch.setattr(Erp, "send", refuse)
    said = claude.tool("apply_change", True, change_id=ready["change_id"])
    assert said.startswith("Not saved. No.") and "this was done and stays" in said and _sheet_state(api, closed) == (True, True)


def test_every_box_must_be_said(claude, closed):
    said = prepare(claude, SHEET, True, path={"trip_id": closed["id"]}, body={"start_km": 1000, "end_km": 1040})
    assert "toll_charges" in said and "can't be read" in said


@pytest.mark.parametrize("read, says", [
    ({"vehicle_id": "CGI-OTHER"}, "Is this the right trip?"), ({"container_number": "ABCD1234567"}, "Is this the right trip?"),
    ({"end_km": 900}, "must be more than Start KM"), ({"parking_expense": -5}, "negative"),
    ({"diesel_entries": [{"odometer": 5}]}, "no litres"), ({"diesel_entries": [{"liters": 5}]}, "use only"),
])
def test_a_reading_that_cant_be_right_is_refused(claude, closed, read, says):
    assert says in prepare(claude, SHEET, True, path={"trip_id": closed["id"]}, body=paper(**read))


def test_a_trip_that_isnt_closed_has_no_sheet_yet(claude, api, world):
    trip = fresh_trip(api, world)
    assert "not closed" in claude.tool("start_trip_sheet", trip=trip["trip_id"])["not_yet"]
    assert "Close Trip" in prepare(claude, SHEET, True, path={"trip_id": trip["id"]}, body=paper())
    assert "no trip TRP-0" in claude.tool("start_trip_sheet", True, trip="TRP-0")


def test_the_drivers_own_figures_and_photo(claude, db, closed):
    from PIL import Image
    picture = io.BytesIO()
    Image.new("RGB", (3000, 2000), "white").save(picture, "JPEG", dpi=(300, 300))
    assert "no trip sheet photo" in claude.tool("start_trip_sheet", True, trip=closed["trip_id"], driver_photo=True)
    trip = db.get(models.Trip, closed["id"])
    trip.driver_started_at = trip.driver_completed_at = models.datetime.now()
    R = models.TripDriverReading
    db.add_all([R(trip_id=trip.id, kind="end", km=1055), R(trip_id=trip.id, kind="sheet", photo=picture.getvalue(), photo_size=len(picture.getvalue()))])
    db.commit()

    plain = claude.tool("start_trip_sheet", trip=closed["trip_id"])
    assert plain["driver_app"]["end_km"] == 1055 and plain["driver_app"]["pictures_sent"] == ["sheet"] and "_image" not in plain
    res = claude.rpc("tools/call", {"name": "start_trip_sheet", "arguments": {"trip": closed["trip_id"], "driver_photo": True}}).json()["result"]
    text, image = res["content"]
    assert (image["type"], image["mimeType"]) == ("image", "image/jpeg") and "_image" not in text["text"]
    assert Image.open(io.BytesIO(base64.b64decode(image["data"]))).size == (1600, 1067)

    ready = prepare(claude, SHEET, path={"trip_id": closed["id"]}, body=paper())
    assert any("driver's app says 1055, this says 1080" in w for w in ready["warnings"])


def test_a_small_correction_asks_only_about_itself(claude, api, world):
    trip = sheeted_trip(api, world)
    ready = prepare(claude, SHEET, path={"trip_id": trip["id"]}, body={"toll_charges": 80})
    assert {c["field"] for c in ready["changes"]} == {"toll_charges"}
    assert any("hire_amount is 12000.00, the booking says" in w for w in ready["warnings"])
    far = {"path": {"trip_id": trip["id"]}, "body": {"end_km": 9999}}
    assert "km_variance_remark" in prepare(claude, SHEET, True, **far)
    far["body"]["km_variance_remark"] = "went by the coast road"
    assert any("not hundreds" in w for w in prepare(claude, SHEET, **far)["warnings"])
