"""Filling forms with AI (ai_fill/). Google is never called: each test says what
it would have read, and checks what the ERP makes of it."""
import base64
import io
import json
import urllib.error
from random import randrange

import pytest

import models
from ai_fill import booking, gemini, sheet, words
from world import build_world, complete_and_close, container_no, create_driver, create_trip, create_truck, fresh_trip, tag

JPG = b"\xff\xd8\xff\xe0" + b"0" * 64
COPAG = """Copag 5x20 Export.
Line: Trans liner.
Booking:{no}.
Port: Port Klang.
Stuffing:Kattalangulam.

(1)Truck:{truck}.
Cell:{phone}.
Cont:{cont}.
Seal:TML60025.
Tare:2120.
"""


def iso_container() -> str:
    """A container number with the right check digit."""
    while True:
        ten = container_no()[:10]
        for d in "0123456789":
            if words.check_digit_ok(ten + d):
                return ten + d


def said(**over) -> dict:
    """One booking, as the model gives it."""
    base = dict.fromkeys(("customer", "cargo", "cargo_said", "container_size", "container_size_said", "count", "count_said", "line", "booking_no",
                          "vessel", "weight", "date", "date_said", "hire", "hire_said", "remarks"))
    return {**base, "places": [], "vehicles": [], "unclear": [], **over}


def vehicle(**over) -> dict:
    return {**dict.fromkeys(("truck", "driver", "phone", "container", "container_2", "seal", "tare", "advance")), **over}


@pytest.fixture()
def google(monkeypatch):
    """google.says(...) is the next answer; google.asked is what was sent."""
    class Google:
        asked = []
        answer = None

        def says(self, data, status="completed"):
            self.answer = {"status": status, "steps": [{"type": "thought"}, {"type": "model_output", "content": [{"type": "text", "text": json.dumps(data)}]}],
                           "usage": {"total_input_tokens": 900, "total_output_tokens": 200, "total_thought_tokens": 50}}

        def fails(self, exc):
            self.answer = exc

    g = Google()
    g.asked = []

    def post(body, timeout):
        g.asked.append(body)
        if isinstance(g.answer, Exception):
            raise g.answer
        return g.answer
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(gemini, "_post", post)
    monkeypatch.setattr(gemini, "HOURLY_READS", 10_000)
    monkeypatch.setattr(gemini, "daily_reads", lambda: 10_000)
    monkeypatch.setattr(gemini.time, "sleep", lambda s: None)
    return g


@pytest.fixture()
def manager(api_as):
    return api_as("Commercial Manager")


@pytest.fixture()
def job(api):
    """A customer like Copag: one route, a price, one trip booked before; and a free 20 ft truck with its driver."""
    t = tag()
    j = type("Job", (), {})()
    # Letters only, and unlike any other customer.
    word = "ZQ" + "".join(chr(ord("A") + int(c, 16)) for c in t)
    j.short, j.place = word.title(), f"KATTA{word}"
    j.customer = api.post("/customers", json={"name": f"{word} ABRASIVES & MINERALS PVT LTD", "customer_type": "Shipping"})
    j.route = api.post(f"/customers/{j.customer['id']}/destinations", json={
        "destination_name": j.place, "origin_address": "TUTICORIN", "destination_address": j.place, "origin_state": "Tamil Nadu", "destination_state": "Tamil Nadu",
        "approx_distance_km": 40, "cargo_classification": "EXPORT", "container_type": "20 FEET", "status": "ACTIVE"})
    j.price = api.post(f"/customers/{j.customer['id']}/pricing", json={
        "customer_destination_id": j.route["id"], "customer_destination": j.place, "rate": 8000, "commission_amount": 0, "status": "ACTIVE"})
    j.pairs = [pair(api) for _ in range(3)]
    j.truck, j.driver = j.pairs[0]
    pair_ = pair(api)
    j.earlier = create_trip(api, type("W", (), {"customer": j.customer, "origin_name": "TUTICORIN", "destination": j.route, "driver": pair_[1], "truck": pair_[0]})(), cargo_classification="EXPORT",
                           container_specification="20 FT CONTAINER", customer_destination_id=j.route["id"], destination=j.place, shipping_line=f"TRANS{word}",
                           bill_to="SELF/CGI")
    j.line = f"Trans {word.lower()}"
    return j


def pair(api, **truck):
    t, d = create_truck(api, truck_type="20 FT RIGID", tyre_layout="6+1", **truck), create_driver(api)
    api.post("/drivers/assignments", json={"driver_id": d["driver_id"], "vehicle_id": t["truck_id"]})
    return t, d


def copag(j, **over) -> tuple[str, dict]:
    """The message the Commercial Manager really sends, and a faithful reading of it."""
    v = {"truck": j.truck["registration_number"], "phone": j.driver["contact_number"], "container": iso_container(), "seal": "TML60025", "tare": "2120"}
    no = f"TRL{tag()}"
    text = COPAG.format(no=no, truck=v["truck"], phone=v["phone"], cont=v["container"]).replace("Copag", j.short).replace("Kattalangulam", j.place.title()).replace("Trans liner", j.line)
    return text, said(**{**dict(customer=j.short, cargo="EXPORT", cargo_said="Export", container_size="20", container_size_said="5x20", count=5, count_said="5x20", line=j.line,
                                booking_no=no, places=[{"role": "overseas", "said": "Port Klang"}, {"role": "stuffing", "said": j.place.title()}],
                                vehicles=[vehicle(**v)]), **over})


def paste(manager, google, text, *bookings, **kw):
    google.says({"bookings": list(bookings)})
    return manager.post("/ai-fill/bookings", data={"text": text}, **kw)


def line(b, key) -> dict:
    return next(x for x in b["lines"] if x["key"] == key)


def trip_body(b, api, **over) -> dict:
    """What the Assign Trip form saves from the filled values."""
    from datetime import date
    t, today = tag(), date.today().isoformat()
    return {"trip_id": f"PT-{t}", "booking_reference_no": f"BK-PT-{t}", "status": "Assigned", "assigned_date": today, "booking_created_date": today, "scheduled_date": today,
            "movement_category": "Own Fleet", **{k: v for k, v in b["values"].items()}, **over}


# ── Words ───────────────────────────────────────────────────────────────────

def test_words():
    assert words.check_digit_ok("NLLU2014365") and not words.check_digit_ok("NLLU2014366")
    assert words.container("nllu 201436-5") == "NLLU2014365" and words.container("NLLU20143") is None
    assert words.firm("M/s Copag Abrasives & Minerals Pvt. Ltd.") == words.firm("COPAG ABRASIVES AND MINERALS")
    assert words.phone("+91 93631 30622") == "9363130622" and words.phone("12345") == ""
    assert words.written_in("Trans liner", "Line: TRANS-LINER.") and not words.written_in("Maersk", "Line: Trans liner")
    assert words.digits("4,500.00") == "4500"


# ── The booking message ─────────────────────────────────────────────────────

def test_the_message_is_matched_to_our_records(manager, google, job):
    text, reading = copag(job)
    out = paste(manager, google, text, reading)
    b = out["bookings"][0]
    assert out["seen_before"] is None and b["ready"], b
    v = b["values"]
    assert v["customer_id"] == job.customer["id"] and v["customer_destination_id"] == job.route["id"]
    assert v["vehicle_id"] == job.truck["truck_id"] and v["driver_id"] == job.driver["driver_id"]
    assert v["container_specification"] == "20 FT CONTAINER" and v["cargo_classification"] == "EXPORT" and v["trip_category"] == "LOCAL"
    assert v["shipping_line"] == f"TRANS{job.short.upper()}"            # our spelling, not theirs
    assert float(v["transport_hire_amount"]) == 8000 and v["bill_to"] == "SELF/CGI"
    assert v["release_order_reference"] == reading["booking_no"] and "Port Klang" in v["booking_instructions"]
    # "Copag" is short for the saved name: certain only because this customer has the route.
    assert line(b, "customer")["status"] == line(b, "route")["status"] == line(b, "vehicle_id")["status"] == line(b, "container_number")["status"] == "ok"
    assert line(b, "seal")["shows"] == "TML60025" and line(b, "scheduled_date")["status"] == "check"
    assert (b["total"], b["left"], b["n"], b["problems"]) == (5, 5, 0, [])
    sent = google.asked[0]
    assert sent["store"] is False and text.strip() in sent["input"][0]["text"] and job.customer["name"] not in json.dumps(sent)


def test_what_is_not_in_the_message_is_thrown_away(manager, google, job):
    text, reading = copag(job)
    reading |= {"vessel": "EVER GIVEN", "hire": 12345, "hire_said": "12345", "date": "2026-01-05", "date_said": "tomorrow", "remarks": "Call before loading"}
    reading["vehicles"][0] |= {"advance": 7000, "driver": "Someone"}
    reading["vehicles"].append(vehicle(truck="TN01ZZ9999", container="MSCU1234565"))
    b = paste(manager, google, text, reading)["bookings"][0]
    assert not {"vessel_name", "scheduled_date", "driver_advance"} & set(b["values"])
    assert float(b["values"]["transport_hire_amount"]) == 8000 and b["total"] == 5
    assert "EVER" not in json.dumps(b) and "9999" not in json.dumps(b["lines"][0:1])


def test_a_new_customer_then_a_new_route_then_a_price(api, manager, google, job):
    text, reading = copag(job)
    name = f"Xylo{tag()} Impex"
    text, reading["customer"] = text.replace(job.short, name), name
    b = paste(manager, google, text, reading)["bookings"][0]
    assert not b["ready"] and line(b, "customer")["status"] == "pick" and b["new_customer"] == {"name": name.upper()} and b["new_route"] is None
    made = manager.post("/customers", json={**b["new_customer"], "customer_type": "Shipping"})
    b = manager.post(f"/ai-fill/bookings/{b['id']}/match", json={"customer_id": made["id"]})
    r = b["new_route"]
    assert line(b, "customer")["status"] == "ok" and line(b, "route")["status"] == "pick" and b["new_customer"] is None
    assert (r["customer_id"], r["destination_address"], r["cargo_classification"], r["container_type"], r["origin_address"]) == \
        (made["id"], job.place, "EXPORT", "20 FEET", "")
    route = manager.post(f"/customers/{made['id']}/destinations", json={
        "destination_name": job.place, "origin_address": "TUTICORIN", "destination_address": job.place, "origin_state": "Tamil Nadu", "destination_state": "Tamil Nadu",
        "approx_distance_km": 40, "cargo_classification": "EXPORT", "container_type": "20 FEET", "status": "ACTIVE"})
    b = manager.post(f"/ai-fill/bookings/{b['id']}/match", json={})
    assert b["values"]["customer_destination_id"] == route["id"] and line(b, "transport_hire_amount")["add_price"] and not b["ready"]
    # A route not used before: the category is asked, never guessed.
    assert line(b, "trip_category")["status"] == "missing"
    api.post(f"/customers/{made['id']}/pricing", json={"customer_destination_id": route["id"], "customer_destination": job.place, "rate": 9100, "commission_amount": 0, "status": "ACTIVE"})
    b = manager.post(f"/ai-fill/bookings/{b['id']}/match", json={"trip_category": "LOCAL"})
    assert b["ready"] and float(b["values"]["transport_hire_amount"]) == 9100


def test_a_new_route_starts_where_the_customers_routes_start(manager, google, job):
    text, reading = copag(job)
    new = f"SIVA{tag()}"
    text = text.replace(job.place.title(), new)
    reading["places"][1]["said"] = new
    b = paste(manager, google, text, reading)["bookings"][0]
    assert line(b, "route")["status"] == "pick" and [o["value"] for o in line(b, "route")["options"]] == [job.route["id"]]
    assert b["new_route"]["origin_address"] == "TUTICORIN" and b["new_route"]["destination_address"] == new
    # No route agrees, so the short name isn't taken for granted either.
    assert line(b, "customer")["status"] == "check"


def test_two_customers_that_fit_are_asked(api, manager, google, job):
    api.post("/customers", json={"name": f"{job.short.upper()} LOGISTICS", "customer_type": "Shipping"})
    b = paste(manager, google, *copag(job))["bookings"][0]
    assert line(b, "customer")["status"] == "pick" and len(line(b, "customer")["options"]) == 2 and "customer_id" not in b["values"]


def test_truck_and_phone_that_disagree_are_asked(manager, google, job):
    text, reading = copag(job)
    other = job.pairs[1][1]["contact_number"]
    text = text.replace(job.driver["contact_number"], other)
    reading["vehicles"][0]["phone"] = other
    b = paste(manager, google, text, reading)["bookings"][0]
    t = line(b, "vehicle_id")
    assert t["status"] == "pick" and "don't agree" in t["note"] and "vehicle_id" not in b["values"]
    assert {o["value"] for o in t["options"][:2]} == {job.truck["truck_id"], job.pairs[1][0]["truck_id"]}
    b = manager.post(f"/ai-fill/bookings/{b['id']}/match", json={"vehicle_id": job.pairs[1][0]["truck_id"]})
    assert b["ready"] and b["values"]["driver_id"] == job.pairs[1][1]["driver_id"]


def test_a_truck_on_a_trip_isnt_offered(api, manager, google, job):
    text, reading = copag(job)
    first = paste(manager, google, text, reading)["bookings"][0]
    trip = api.post("/trips", json=trip_body(first, api))
    b = manager.post(f"/ai-fill/bookings/{first['id']}/match", json={})
    t = line(b, "vehicle_id")
    assert t["status"] == "pick" and trip["trip_id"] in t["note"] and job.truck["truck_id"] not in {o["value"] for o in t["options"]}
    # Same booking number and container: said, in case it is the same job sent twice.
    assert any("booked already" in x and trip["trip_id"] in x for x in b["warnings"])


def test_truck_found_by_its_last_digits_or_the_phone(db, job):
    everyone = booking.pairs(db)
    one = [{**everyone[0], "truck": "TN69AB7123", "vehicle_id": "A", "phone": "9000000001", "driver": "RAVI K"},
           {**everyone[0], "truck": "TN69CD7999", "vehicle_id": "B", "phone": "9000000002", "driver": "MANI"}]
    find = lambda **v: booking.find_pair(db, vehicle(**v), one)
    assert find(truck="7123")[0]["vehicle_id"] == "A" and find(truck="7123")[1] == "check"
    assert find(phone="90000 00002")[0]["vehicle_id"] == "B" and find(phone="90000 00002")[1] == "check"
    assert find(truck="TN69AB7124")[:2] == (None, "pick") and "isn't in Our Fleet" in find(truck="TN69AB7124")[2]
    assert find(truck="TN69AB7123", driver="Mani")[1] == "check" and find(truck="TN69AB7123", phone="9111111111")[1] == "check"
    assert find(driver="Ravi")[1] == "pick" and find()[1] == "missing"


def test_a_wrong_check_digit_and_a_broken_number(manager, google, job):
    text, reading = copag(job)
    good = reading["vehicles"][0]["container"]
    bad = good[:10] + str((int(good[10]) + 1) % 10)
    reading["vehicles"][0]["container"] = bad
    b = paste(manager, google, text.replace(good, bad), reading)["bookings"][0]
    assert line(b, "container_number")["status"] == "check" and "check digit is wrong" in line(b, "container_number")["note"] and b["values"]["container_number"] == bad
    reading["vehicles"][0]["container"] = good[:9]
    b = paste(manager, google, text.replace(good, good[:9]), reading)["bookings"][0]
    assert "container_number" not in b["values"] and line(b, "container_number")["status"] == "check"


def test_two_by_twenty_is_asked(manager, google, job):
    text, reading = copag(job)
    reading |= {"container_size_said": "2x20", "count": 2, "count_said": "2x20"}
    b = paste(manager, google, text.replace("5x20", "2x20"), reading)["bookings"][0]
    assert line(b, "container_specification")["status"] == "pick" and not b["ready"]
    b = manager.post(f"/ai-fill/bookings/{b['id']}/match", json={"container_specification": "20 FT CONTAINER"})
    assert b["ready"] and b["total"] == 2
    b = manager.post(f"/ai-fill/bookings/{b['id']}/match", json={"container_specification": "2 X 20 FEET CONTAINERS"})
    assert b["total"] == 1                                              # both on one truck: one trip


def test_a_hire_that_differs_is_shown_beside_our_price(manager, google, job):
    text, reading = copag(job, hire=6500, hire_said="Rate 6500")
    b = paste(manager, google, text + "\nRate 6500", reading)["bookings"][0]
    h = line(b, "transport_hire_amount")
    assert h["status"] == "check" and "6,500" in h["note"] and "8,000" in h["note"] and float(b["values"]["transport_hire_amount"]) == 8000


def test_several_bookings_in_one_message(manager, google, job):
    text, one = copag(job)
    two = said(customer="Nobody Known", container_size="40", container_size_said="1x40", count=1, count_said="1x40")
    out = paste(manager, google, text + "\n\nNobody Known 1x40", one, two)
    assert [b["total"] for b in out["bookings"]] == [5, 1] and out["bookings"][0]["id"] != out["bookings"][1]["id"]
    assert "read before" in paste(manager, google, text + "\n\nNobody Known 1x40", one, two)["seen_before"]


def test_a_photo_is_never_quite_sure(manager, google, job, client, auth):
    _, reading = copag(job)
    google.says({"bookings": [reading]})
    b = manager.post("/ai-fill/bookings", data={"text": ""}, files=[("files", ("wa.jpg", JPG, "image/jpeg"))])["bookings"][0]
    assert line(b, "release_order_reference")["status"] == line(b, "cargo_classification")["status"] == "check"
    assert line(b, "vehicle_id")["status"] == "ok"                     # the truck and the phone agree
    got = client.get(f"/ai-fill/files/{b['files'][0]}", headers=auth("Commercial Manager"))
    assert got.status_code == 200 and got.content == JPG and got.headers["content-type"] == "image/jpeg"
    assert client.get(f"/ai-fill/files/{b['files'][0]}", headers=auth("Admin")).status_code == 200
    assert client.get(f"/ai-fill/files/{b['files'][0]}", headers=auth("Trip Sheet Register")).status_code == 404


def test_an_old_price_without_its_route_is_found_by_name(manager, google, job, db):
    db.query(models.CustomerPricing).filter(models.CustomerPricing.id == job.price["id"]).update({"customer_destination_id": None})
    db.commit()
    b = paste(manager, google, *copag(job))["bookings"][0]
    assert b["ready"] and float(b["values"]["transport_hire_amount"]) == 8000


# ── 5 x 20: one booked, four to go ──────────────────────────────────────────

def test_the_other_four(api, manager, google, job, db):
    text, reading = copag(job)
    b = paste(manager, google, text, reading)["bookings"][0]
    url = f"/ai-fill/bookings/{b['id']}"
    manager.get(f"{url}/rest", expect=409)
    first = manager.post("/trips", json=trip_body(b, api))
    done = manager.post(f"{url}/booked", json={"trip_id": first["id"], "n": b["n"]})
    assert (done["left"], done["status"], done["like"]["code"]) == (4, "open", first["trip_id"])
    assert manager.post(f"{url}/booked", json={"trip_id": first["id"], "n": 0})["left"] == 4          # said twice, counted once
    lr = db.get(models.Trip, first["id"])
    assert (lr.lr_seal_no_packages, lr.lr_tare) == ("TML60025", "2120")
    assert b["id"] in {x["id"] for x in manager.get("/ai-fill/bookings")}

    rest = manager.get(f"{url}/rest")
    free = {t["value"] for t in rest["trucks"]}
    assert len(rest["rows"]) == 4 and job.truck["truck_id"] not in free and job.pairs[1][0]["truck_id"] in free
    boxes = [iso_container(), iso_container()]
    rows = [{"vehicle_id": job.pairs[1][0]["truck_id"], "container_number": boxes[0]}, {"vehicle_id": job.pairs[2][0]["truck_id"], "container_number": boxes[1]}]
    before = db.query(models.Trip.id).count()
    looked = manager.post(f"{url}/rest/check", json={"rows": rows})["results"]
    db.rollback()
    assert not any(r["problems"] for r in looked) and db.query(models.Trip.id).count() == before

    # A truck that is on a trip is refused with the reason, and stays pending.
    assert manager.post(f"{url}/rest", json={**rows[1], "vehicle_id": job.truck["truck_id"]}, expect=409)["detail"]
    saved = manager.post(f"{url}/rest", json=rows[0])
    assert saved["trip_id"] and saved["left"] == 3
    db.rollback()
    second = db.query(models.Trip).filter(models.Trip.trip_id == saved["trip_id"]).one()
    a = db.get(models.Trip, first["id"])
    assert second.container_number == boxes[0] and second.vehicle_id == rows[0]["vehicle_id"] and second.driver_id == job.pairs[1][1]["driver_id"]
    for k in ("customer_id", "customer_destination_id", "release_order_reference", "shipping_line", "transport_hire_amount", "bill_to", "origin", "destination", "trip_category"):
        assert getattr(second, k) == getattr(a, k), k
    assert second.booking_reference_no != a.booking_reference_no and second.lr_seal_no_packages is None

    twice = manager.post(f"{url}/rest/check", json={"rows": [{**rows[1], "container_number": boxes[0]}, {**rows[1], "container_number": "ABC"}]})["results"]
    assert twice[0]["problems"] and any("isn't a container" in p for p in twice[1]["problems"]) and any("picked twice" in p for p in twice[1]["problems"])
    manager.post(f"{url}/rest/check", json={"rows": [rows[1]] * 4}, expect=409)
    dropped = manager.post(f"{url}/drop")
    assert dropped["status"] == "dropped" and b["id"] not in {x["id"] for x in manager.get("/ai-fill/bookings")}


def test_a_deleted_trip_can_be_booked_again(manager, google, job, db, api):
    b = paste(manager, google, *copag(job))["bookings"][0]
    first = manager.post("/trips", json=trip_body(b, api))
    manager.post(f"/ai-fill/bookings/{b['id']}/booked", json={"trip_id": first["id"], "n": 0})
    db.query(models.Trip).filter(models.Trip.id == first["id"]).update({"status": "Cancelled"})
    db.commit()
    again = manager.post(f"/ai-fill/bookings/{b['id']}/match", json={})
    assert again["left"] == 5 and again["n"] == 0


# ── The trip sheet ──────────────────────────────────────────────────────────

def paper(**over) -> dict:
    blank = {"value": None, "said": None, "sure": False}
    return {**dict.fromkeys(("truck", "driver", "date", "place_from", "place_to", "paper_total", "remarks")), "containers": [], "diesel": [], "other_lines": [], "unclear": [], "bills": [], "documents": [],
            "start_km": blank, "end_km": blank, **{k: blank for k in sheet.EXPENSES}, **over}


def fig(value, sure=True):
    return {"value": value, "said": str(value), "sure": sure}


@pytest.fixture()
def closed(api):
    from datetime import date
    world = build_world(api)
    trip = fresh_trip(api, world, trip_id=f"TRP-{randrange(10**6, 10**7)}")        # as live trips are named
    complete_and_close(api, trip)
    truck = next(t for t in api.get("/trucks") if t["truck_id"] == trip["vehicle_id"])
    return trip, truck["registration_number"], date.today().isoformat()


def upload(who, google, trip, reading, **kw):
    google.says(reading)
    return who.post(f"/ai-fill/sheets/{trip['id']}", files=[("files", ("a.jpg", JPG, "image/jpeg")), ("files", ("b.jpg", JPG, "image/jpeg"))], **kw)


def test_a_trip_sheet_is_read(api_as, google, closed, db):
    trip, plate, day = closed
    out = upload(api_as("Trip Sheet Register"), google, trip, paper(
        truck=plate, date=day, containers=[trip["container_number"]], start_km=fig(1000), end_km=fig(1084.5), toll_charges=fig(450), parking_expense=fig(50, sure=False),
        diesel=[{"date": day, "odometer": 1010, "litres": 40, "rate": 92.5, "amount": 3700, "station": "IOC", "sure": True}],
        other_lines=[{"label": "Batta", "amount": 1000}], paper_total=500))
    f = {x["key"]: x for x in out["fields"]}
    assert out["pictures"] == 2 and not out["wrong_trip"] and not out["not_sure_of_trip"] and out["total"] == {"paper": "500", "read": "500", "agrees": True}
    assert (f["start_km"]["value"], f["end_km"]["value"], f["toll_charges"]["value"]) == ("1000", "1084.5", "450")
    assert f["toll_charges"]["sure"] and not f["parking_expense"]["sure"] and "crane_operator_expense" not in f
    d = out["diesel"][0]
    assert (d["litres"], d["costPerLitre"], d["totalCost"], d["sure"], d["driverFillId"]) == ("40", "92.5", "3700", True, None)
    assert out["other_lines"] == [{"label": "Batta", "amount": "1000"}]
    assert db.query(models.TripSheet).filter(models.TripSheet.trip_id == trip["id"]).count() == 0                # nothing saved


def test_another_trips_sheet_is_noticed(api_as, google, closed):
    trip, plate, day = closed
    register = api_as("Trip Sheet Register")
    out = upload(register, google, trip, paper(truck="KA01AB1234", containers=["MSCU9999999"], end_km=fig(900), start_km=fig(1000)))
    assert out["wrong_trip"] and {s["key"]: s["status"] for s in out["same_trip"]}["truck"] == "differs"
    assert all(not f["sure"] and "misread" in f["note"] for f in out["fields"])
    out = upload(register, google, trip, paper(start_km=fig(1000)))
    assert not out["wrong_trip"] and out["not_sure_of_trip"]                                # nothing on it to tell by


def test_sheet_totals_and_diesel_that_dont_add_up(api_as, google, closed):
    trip, plate, _ = closed
    out = upload(api_as("Admin"), google, trip, paper(truck=plate, toll_charges=fig(450), paper_total=900, diesel=[
        {"date": None, "odometer": None, "litres": 40, "rate": 90, "amount": 3700, "station": None, "sure": True},
        {"date": None, "odometer": None, "litres": None, "rate": None, "amount": 500, "station": None, "sure": True}]))
    assert out["total"]["agrees"] is False and "isn't" in out["diesel"][0]["note"] and out["diesel"][1]["sure"] is False


def test_sheet_needs_a_closed_trip_and_pictures(api, api_as, google):
    world = build_world(api)
    register = api_as("Trip Sheet Register")
    assert "isn't closed" in upload(register, google, world.trip, paper(), expect=409)["detail"]
    complete_and_close(api, world.trip)
    register.post(f"/ai-fill/sheets/{world.trip['id']}", expect=422)
    register.post("/ai-fill/sheets/99999999", files=[("files", ("a.jpg", JPG, "image/jpeg"))], expect=404)
    register.post(f"/ai-fill/sheets/{world.trip['id']}", files=[("files", ("a.exe", b"MZ" + b"0" * 40, "image/jpeg"))], expect=415)
    register.post(f"/ai-fill/sheets/{world.trip['id']}", files=[("files", ("a.pdf", b"%PDF-1.4 broken", "application/pdf"))], expect=415)
    register.post(f"/ai-fill/sheets/{world.trip['id']}", files=[("files", (f"{i}.jpg", JPG, "image/jpeg")) for i in range(9)], expect=413)
    assert google.asked == []


def test_a_pdf_is_read_as_pictures(api_as, google, closed):
    import fitz
    doc = fitz.open()
    doc.new_page().insert_text((72, 72), "Start KM 1000")
    doc.new_page()
    google.says(paper(start_km=fig(1000)))
    out = api_as("Trip Sheet Register").post(f"/ai-fill/sheets/{closed[0]['id']}", files=[("files", ("s.pdf", doc.tobytes(), "application/pdf"))])
    assert out["pictures"] == 2 and [i["type"] for i in google.asked[0]["input"]] == ["text", "image", "image"]
    assert google.asked[0]["generation_config"]["thinking_level"] == "medium"


def test_the_trips_own_papers_are_read(api_as, google, closed, db, tmp_path, monkeypatch):
    """Snap To Fill photos: already saved with the trip, so nothing is given again or copied."""
    from routers import ai_fill
    monkeypatch.setenv("TRIP_PAPERS_DIR", str(tmp_path))
    trip, plate, day = closed
    register = api_as("Trip Sheet Register")
    url = f"/ai-fill/sheets/{trip['id']}"
    register.post(url, data={"trip_papers": "true"}, expect=422)                  # none taken yet
    ids = {}
    for kind in ("other", "diesel", "sheet"):
        ids[kind] = register.post(f"/trips/{trip['id']}/papers", files={"file": ("p.jpg", JPG + kind.encode(), "image/jpeg")}, data={"kind": kind})["id"]
    google.says(paper(truck=plate, date=day, start_km=fig(1000)))
    out = register.post(url, data={"trip_papers": "true"})
    assert out["pictures"] == 3 and out["papers_left"] == 0
    text, *pictures = google.asked[-1]["input"]
    assert "1 Actual Trip Sheet; 2 Diesel bill; 3 Other bill" in text["text"]
    assert [base64.b64decode(p["data"])[len(JPG):] for p in pictures] == [b"sheet", b"diesel", b"other"]
    row = db.get(models.AiRead, out["id"])
    assert row.picked == {"papers": [ids["sheet"], ids["diesel"], ids["other"]]}
    assert db.query(models.AiReadFile).filter(models.AiReadFile.read_id == row.id).count() == 0

    google.says(paper(truck=plate))
    both = register.post(url, data={"trip_papers": "true"}, files=[("files", ("a.jpg", JPG, "image/jpeg"))])
    db.rollback()
    assert both["pictures"] == 4 and db.query(models.AiReadFile).filter(models.AiReadFile.read_id == both["id"]).count() == 1
    assert register.post(url, files=[("files", ("a.jpg", JPG, "image/jpeg"))])["pictures"] == 1       # not asked for

    monkeypatch.setattr(ai_fill, "MAX_PAPERS", 2)
    less = register.post(url, data={"trip_papers": "true"})
    assert less["pictures"] == 2 and less["papers_left"] == 1


# ── A sheet with its bills, from the chat ───────────────────────────────────

def bill(line, amount, **over):
    return {"line": line, "amount": amount, "date": None, "number": None, "truck": None, "sure": True, **over}


def papers(who, google, reading, words="", **kw):
    google.says(reading)
    return who.post("/ai-fill/sheets", data={"words": words}, files=[("files", ("a.jpg", JPG, "image/jpeg")), ("files", ("b.jpg", JPG, "image/jpeg"))], **kw)


@pytest.fixture()
def received(api, closed):
    trip = closed[0]
    api.post(f"/trips/{trip['id']}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{trip['id']}/receive-sheet")
    return closed


def test_bills_fill_what_the_sheet_leaves_out(api_as, google, closed):
    trip, plate, day = closed
    out = upload(api_as("Trip Sheet Register"), google, trip, paper(
        truck=plate, toll_charges=fig(450), parking_expense=fig(50), weight_sheet_expense={"value": None, "said": "Weight 1?0", "sure": False},
        bills=[bill("toll_charges", 200, number="T1"), bill("toll_charges", 250, number="T2"),                       # the sheet's own payments
               bill("parking_expense", 80),                                                                     # more than the sheet says
               bill("port_pass_expense", 100, number="P1"), bill("port_pass_expense", 100, number="p-1"), bill("port_pass_expense", 60),      # P1 is there twice
               bill("weight_sheet_expense", 130), bill("lift_on_off_expense", 900, truck="KA01AB1234"),
               bill("crane_operator_expense", 300, date="2020-01-01"), bill("not_a_line", 5), "nonsense"],
        documents=[{"picture": 1, "what": "Trip sheet", "used": True}, {"picture": 2, "what": "LR copy", "used": False}], paper_total=500))
    f = {x["key"]: x for x in out["fields"]}
    assert f["toll_charges"]["value"] == "450" and f["toll_charges"]["sure"]                                    # not counted twice
    assert f["parking_expense"]["value"] == "50" and not f["parking_expense"]["sure"] and "₹80" in f["parking_expense"]["note"]
    assert f["port_pass_expense"]["value"] == "160" and f["port_pass_expense"]["sure"] and f["port_pass_expense"]["said"] == "₹100 + ₹60"
    assert f["weight_sheet_expense"]["value"] == "130" and not f["weight_sheet_expense"]["sure"]
    assert "lift_on_off_expense" not in f and any("KA01AB1234" in u for u in out["unclear"])
    assert not f["crane_operator_expense"]["sure"] and any("2020-01-01" in u for u in out["unclear"])
    assert out["total"]["agrees"] is True and [d["what"] for d in out["documents"]] == ["Trip sheet", "LR copy"]      # the paper's total is of its own lines


def test_a_diesel_bill_of_another_truck(api_as, google, closed):
    trip, plate, _ = closed
    fill = {"date": None, "odometer": None, "litres": 40, "rate": 90, "amount": 3600, "station": None, "sure": True}
    out = upload(api_as("Trip Sheet Register"), google, trip, paper(truck=plate, diesel=[{**fill, "truck": "KA01AB1234"}, {**fill, "litres": 50, "amount": 4500, "truck": plate}]))
    assert [d["sure"] for d in out["diesel"]] == [False, True] and out["diesel"][1]["note"] is None
    assert "KA01AB1234" in out["diesel"][0]["note"]


def test_papers_find_their_own_trip(api_as, google, received, db):
    trip, plate, day = received
    register = api_as("Trip Sheet Register")
    out = papers(register, google, paper(truck=plate[-4:], containers=[trip["container_number"]], start_km=fig(1000)))
    assert out["trip_id"] == trip["id"] and not out["sheet"]["wrong_trip"] and out["sheet"]["fields"][0]["value"] == "1000"
    out = papers(register, google, paper(truck=plate, date=trip["scheduled_date"], start_km=fig(1000)))
    assert out["trip_id"] == trip["id"]                                                                          # by truck and date
    out = papers(register, google, paper(truck=plate, containers=[iso_container()], start_km=fig(1000)))
    assert out["trip_id"] is None and trip["trip_id"] in [m["trip_id"] for m in out["maybe"]]                     # another container: asked, not assumed
    assert "sheet" not in out
    assert db.query(models.TripSheet).filter(models.TripSheet.trip_id == trip["id"]).count() == 0


def test_the_trip_can_be_named_with_the_papers_or_after(api_as, api, google, received):
    trip, plate, _ = received
    register = api_as("Trip Sheet Register")
    out = papers(register, google, paper(start_km=fig(1000)), words=f"fill {trip['trip_id'].lower()}, toll 450")
    assert out["trip_id"] == trip["id"] and out["sheet"]["not_sure_of_trip"] and "toll 450" in google.asked[-1]["input"][0]["text"]
    out = papers(register, google, paper(start_km=fig(1000), toll_charges=fig(75)))
    assert (out["trip_id"], out["maybe"]) == (None, [])
    asked = len(google.asked)
    later = register.post(f"/ai-fill/sheets/reads/{out['id']}/match", json={"trip": trip["trip_id"]})
    assert later["trip_id"] == trip["id"] and later["pictures"] == 2 and len(google.asked) == asked               # not read or paid for again
    register.post(f"/ai-fill/sheets/reads/{out['id']}/match", json={"trip": "that one"}, expect=422)
    api.post(f"/ai-fill/sheets/reads/{out['id']}/match", json={"trip": trip["trip_id"]}, expect=404)              # someone else's photos


def test_papers_of_a_trip_that_isnt_ready(api_as, google, closed):
    trip, plate, _ = closed
    register = api_as("Trip Sheet Register")
    assert "delivered" in papers(register, google, paper(), words=trip["trip_id"], expect=409)["detail"]
    papers(register, google, paper(), words="TRP-1", expect=404)
    register.post("/ai-fill/sheets", expect=422)
    assert google.asked == []                                                                                    # nothing paid for
    out = papers(register, google, paper(containers=[trip["container_number"]]))
    assert out["trip_id"] is None and "delivered" in out["why"]
    for role in ("Accounts", "Commercial Manager", "Yard Supervisor", "Auditor"):
        api_as(role).post("/ai-fill/sheets", expect=403)
        api_as(role).post(f"/ai-fill/sheets/reads/{out['id']}/match", json={"trip": trip["trip_id"]}, expect=403)


# ── Who, limits, and Google not answering ───────────────────────────────────

def test_who_may(api_as, google, job):
    for role in ("Accounts", "Maintenance", "Trip Sheet Register", "Auditor"):
        api_as(role).post("/ai-fill/bookings", data={"text": "x"}, expect=403)
    for role in ("Accounts", "Commercial Manager"):
        api_as(role).post("/ai-fill/sheets/1", expect=403)
    b = paste(api_as("Assistant Commercial Manager"), google, *copag(job))["bookings"][0]
    assert b["ready"]


def test_switched_off(monkeypatch, manager):
    assert manager.get("/ai-fill/status") == {"enabled": False}
    assert "isn't switched on" in manager.post("/ai-fill/bookings", data={"text": "Copag"}, expect=503)["detail"]
    monkeypatch.setenv("GEMINI_API_KEY", "k")
    assert manager.get("/ai-fill/status") == {"enabled": True}
    monkeypatch.setenv("GEMINI_ENABLED", "0")
    assert manager.get("/ai-fill/status") == {"enabled": False}


def test_limits(monkeypatch, manager, google, job):
    monkeypatch.setattr(gemini, "daily_reads", lambda: 0)
    assert "Today's limit" in manager.post("/ai-fill/bookings", data={"text": "Copag"}, expect=429)["detail"]
    monkeypatch.setattr(gemini, "HOURLY_READS", 0)
    assert "last hour" in manager.post("/ai-fill/bookings", data={"text": "Copag"}, expect=429)["detail"]
    manager.post("/ai-fill/bookings", data={"text": "  "}, expect=422)
    assert google.asked == []


@pytest.mark.parametrize("code, tries, words_", [(429, 2, "busy"), (503, 2, "busy"), (401, 1, "available"), (400, 1, "couldn't take")])
def test_google_refuses(manager, google, code, tries, words_, db):
    google.fails(urllib.error.HTTPError(gemini.URL, code, "x", {}, io.BytesIO(b'{"error":{"message":"secret detail"}}')))
    said_ = manager.post("/ai-fill/bookings", data={"text": "Copag"}, expect=502)["detail"]
    assert words_ in said_ and "secret" not in said_ and len(google.asked) == tries
    row = db.query(models.AiRead).order_by(models.AiRead.id.desc()).first()
    assert row.status == "failed" and row.problem == said_


def test_google_answers_something_unusable(manager, google):
    google.fails(TimeoutError())
    assert "didn't answer" in manager.post("/ai-fill/bookings", data={"text": "Copag"}, expect=502)["detail"]
    google.says({}, status="incomplete")
    assert "couldn't finish" in manager.post("/ai-fill/bookings", data={"text": "Copag"}, expect=502)["detail"]
    google.says(["a list"])
    manager.post("/ai-fill/bookings", data={"text": "Copag"}, expect=502)
    google.says({"bookings": [said()]})
    assert "No booking details" in manager.post("/ai-fill/bookings", data={"text": "good morning"}, expect=422)["detail"]
