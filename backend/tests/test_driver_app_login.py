"""Driver app login (routers/driver_app.py): phone number + password, its own
token kind that never opens the ERP, renewal, logout, and the ways a login
ends. Uses throw-away drivers made here, never real ones."""
import random

import pytest
from jose import jwt

import models
from routers import auth as auth_router
from routers.driver_app import phone_key, phones_on_record, pwd_ctx

PASSWORD = "captain-test-1"
TRUCK_TYPE = "20 FT RIGID"


def _free_phone(db) -> str:
    taken = set()
    for (contact,) in db.query(models.Driver.contact_number).all():
        taken |= phones_on_record(contact)
    while True:
        phone = "9" + "".join(random.choices("0123456789", k=9))
        if phone not in taken:
            return phone


def _make_driver(db, contact: str, password: str | None = PASSWORD) -> models.Driver:
    tag = random.randint(100000, 999999)
    driver = models.Driver(
        driver_id=f"PYT-D{tag}", name=f"Pytest Driver {tag}", contact_number=contact,
        password_hash=pwd_ctx.hash(password) if password else None,
    )
    db.add(driver)
    db.commit()
    db.refresh(driver)
    return driver


@pytest.fixture()
def made(db):
    drivers = []

    def make(contact: str, password: str | None = PASSWORD):
        d = _make_driver(db, contact, password)
        drivers.append(d)
        return d

    yield make
    for d in drivers:
        db.query(models.LeaveRequest).filter(models.LeaveRequest.category == "Driver",
                                             models.LeaveRequest.applicant_id == d.id).delete()
        db.delete(db.merge(d))
    db.commit()
    auth_router._failed_attempts.clear()


def _login(client, phone, password=PASSWORD, expect=200):
    res = client.post("/driver-app/login", json={"phone": phone, "password": password})
    assert res.status_code == expect, res.text
    return res.json()


def _h(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def test_phone_numbers_are_read_the_way_people_type_them():
    assert phone_key("98765 43210") == "9876543210"
    assert phone_key("+91 98765-43210") == "9876543210"
    assert phone_key("09876543210") == "9876543210"
    assert phone_key("98765") is None
    assert phones_on_record("9876543210, 04612345678") == {"9876543210", "4612345678"}
    assert phones_on_record("9876543210  12345678") == {"9876543210"}
    assert phones_on_record(None) == set()


def test_login_with_phone_and_password(client, db, made):
    phone = _free_phone(db)
    driver = made(f"{phone[:5]} {phone[5:]}, 04612345")
    body = _login(client, "+91 " + phone)
    assert body["driver"] == {"id": driver.id, "driver_id": driver.driver_id, "name": driver.name, "phone": phone}
    claims = jwt.get_unverified_claims(body["access_token"])
    assert claims["kind"] == "driver" and claims["sub"] == str(driver.id)

    me = client.get("/driver-app/me", headers=_h(body["access_token"]))
    assert me.status_code == 200 and me.json()["driver_id"] == driver.driver_id


def test_a_driver_token_never_opens_the_erp(client, db, made):
    driver = made(_free_phone(db))
    token = _login(client, driver.contact_number)["access_token"]
    for path in ("/branches", "/drivers", "/auth/refresh"):
        call = client.post if path == "/auth/refresh" else client.get
        assert call(path, headers=_h(token)).status_code == 401, path


def test_a_staff_token_never_opens_the_driver_app(client, auth):
    assert client.get("/driver-app/me", headers=auth("Admin")).status_code == 401


def test_wrong_details_all_get_the_same_answer(plain_client, db, made):
    phone = _free_phone(db)
    made(phone)
    no_password = made(_free_phone(db), password=None)
    for p, pw in ((phone, "wrong"), (_free_phone(db), PASSWORD), ("123", PASSWORD), (no_password.contact_number, "")):
        res = plain_client.post("/driver-app/login", json={"phone": p, "password": pw})
        assert res.status_code == 401 and res.json()["detail"] == "Wrong phone number or password"


def test_a_phone_on_two_drivers_cannot_log_in(plain_client, db, made):
    phone = _free_phone(db)
    made(phone)
    made(phone)
    res = plain_client.post("/driver-app/login", json={"phone": phone, "password": PASSWORD})
    assert res.status_code == 401


def test_five_wrong_tries_lock_the_number(plain_client, db, made):
    phone = _free_phone(db)
    made(phone)
    for _ in range(5):
        assert plain_client.post("/driver-app/login", json={"phone": phone, "password": "x"}).status_code == 401
    res = plain_client.post("/driver-app/login", json={"phone": phone, "password": PASSWORD})
    assert res.status_code == 429


def test_renewal_keeps_the_login_and_logout_ends_every_copy(client, db, made):
    driver = made(_free_phone(db))
    old = _login(client, driver.contact_number)["access_token"]
    res = client.post("/driver-app/refresh", headers=_h(old))
    assert res.status_code == 200
    new = res.json()["access_token"]
    a, b = jwt.get_unverified_claims(old), jwt.get_unverified_claims(new)
    assert (a["sid"], a["login_at"], a["sub"]) == (b["sid"], b["login_at"], b["sub"])
    assert client.get("/driver-app/me", headers=_h(old)).status_code == 200

    assert client.post("/driver-app/logout", headers=_h(new)).status_code == 204
    assert client.get("/driver-app/me", headers=_h(new)).status_code == 401
    assert client.get("/driver-app/me", headers=_h(old)).status_code == 401


def test_a_new_password_or_deleting_the_driver_ends_the_login(plain_client, db, made):
    from datetime import datetime, timezone
    driver = made(_free_phone(db))
    token = _login(plain_client, driver.contact_number)["access_token"]
    driver = db.merge(driver)
    driver.password_hash = pwd_ctx.hash("a-new-password")
    db.commit()
    assert plain_client.get("/driver-app/me", headers=_h(token)).status_code == 401

    token = _login(plain_client, driver.contact_number, "a-new-password")["access_token"]
    driver.deleted_at = datetime.now(timezone.utc)
    db.commit()
    assert plain_client.get("/driver-app/me", headers=_h(token)).status_code == 401
    assert plain_client.post("/driver-app/login", json={"phone": driver.contact_number,
                                                        "password": "a-new-password"}).status_code == 401


# ── Current trip ────────────────────────────────────────────────────────────

def _trip(db, driver, status, day, **extra):
    from datetime import date
    tag = random.randint(10**7, 10**8 - 1)
    t = models.Trip(trip_id=f"PYT-TRP-{tag}", booking_reference_no=f"PYT-BK-{tag}",
                    booking_created_date=date.today(), status=status, driver_id=driver.driver_id,
                    scheduled_date=day, **extra)
    db.add(t)
    db.commit()
    return t


@pytest.fixture()
def trips(db):
    made_trips = []

    def make(*a, **kw):
        t = _trip(db, *a, **kw)
        made_trips.append(t)
        return t

    yield make
    for t in made_trips:
        db.query(models.TripDriverReading).filter(models.TripDriverReading.trip_id == t.id).delete()
        db.query(models.TripDriverExpense).filter(models.TripDriverExpense.trip_id == t.id).delete()
        db.delete(db.merge(t))
    db.commit()


def _current(client, token):
    res = client.get("/driver-app/current-trip", headers=_h(token))
    assert res.status_code == 200, res.text
    return res.json()


def test_no_open_trip_means_an_empty_card(client, db, made):
    driver = made(_free_phone(db))
    token = _login(client, driver.contact_number)["access_token"]
    assert _current(client, token) == {"trip": None, "more_open": 0}


def test_the_trip_under_way_comes_before_assigned_ones(client, db, made, trips):
    from datetime import date
    driver = made(_free_phone(db))
    trips(driver, "Assigned", date(2026, 12, 1))
    trips(driver, "Completed", date(2026, 11, 1))
    deleted = trips(driver, "On-Transit", date(2026, 11, 2))
    deleted = db.merge(deleted)
    from datetime import datetime
    deleted.deleted_at = datetime(2026, 12, 1)
    db.commit()
    road = trips(driver, "Loaded", date(2026, 12, 5), origin="TUTICORIN", destination="SALEM",
                 vehicle_id="PYT-NO-TRUCK", container_specification="20 FT CONTAINER",
                 container_number="ECMU1879988", approx_km=320)
    token = _login(client, driver.contact_number)["access_token"]
    body = _current(client, token)
    assert body["more_open"] == 1
    assert body["trip"] == {
        "trip_id": road.trip_id, "status": "Loaded", "category": None,
        "origin": "TUTICORIN", "destination": "SALEM", "truck": "PYT-NO-TRUCK", "cargo": None,
        "container_size": "20 FT CONTAINER", "containers": ["ECMU1879988"],
        "scheduled_date": "2026-12-05", "approx_km": 320.0, "start_from": None, "km_low": None, "km_high": None, "km_short": None,
        "last_km": None, "last_trip": None, "expenses_total": 0, "office_advance": None, "start_advance": None, "start_km": None, "expected_km": 320,
    }


def test_with_only_assigned_trips_the_earliest_is_shown(client, db, made, trips):
    from datetime import date
    driver = made(_free_phone(db))
    trips(driver, "Assigned", date(2026, 12, 20))
    first = trips(driver, "Assigned", date(2026, 12, 18))
    token = _login(client, driver.contact_number)["access_token"]
    body = _current(client, token)
    assert body["trip"]["trip_id"] == first.trip_id and body["more_open"] == 1


def test_another_drivers_trip_is_never_shown(client, db, made, trips):
    from datetime import date
    me, other = made(_free_phone(db)), made(_free_phone(db))
    trips(other, "Started", date(2026, 12, 5))
    token = _login(client, me.contact_number)["access_token"]
    assert _current(client, token)["trip"] is None


# ── My Documents ────────────────────────────────────────────────────────────

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32


def test_my_photo_is_the_drivers_own_photo_or_404(client, db, made):
    driver = made(_free_phone(db))
    token = _login(client, driver.contact_number)["access_token"]
    assert client.get("/driver-app/my-photo", headers=_h(token)).status_code == 404
    d = db.merge(driver)
    d.photo_blob = PNG
    db.commit()
    res = client.get("/driver-app/my-photo", headers=_h(token))
    assert res.status_code == 200, res.text
    assert res.headers["content-type"] == "image/png" and res.content == PNG
    d.photo_blob = b"%PDF-1.4 not a photo"
    db.commit()
    assert client.get("/driver-app/my-photo", headers=_h(token)).status_code == 404
    assert client.get("/driver-app/my-photo").status_code == 401


def test_my_documents_shows_the_drivers_own_details_without_bank(client, db, made):
    from datetime import date
    driver = made(_free_phone(db))
    d = db.merge(driver)
    d.license_number, d.license_expiry_date = "TN69 20180012345", date(2027, 1, 10)
    d.aadhaar_number, d.pan_number, d.esi_number = "1234 5678 9012", "ABCDE1234F", ""
    d.form_11, d.agreement_signed = "Yes", "No"
    d.account_number, d.ifsc_code = "999988887777", "HDFC0001234"
    d.license_blob, d.license_file_name = b"%PDF-1.4 licence", "licence.pdf"
    db.commit()
    token = _login(client, driver.contact_number)["access_token"]
    res = client.get("/driver-app/my-documents", headers=_h(token))
    assert res.status_code == 200, res.text
    assert res.json() == {
        "licence_number": "TN69 20180012345", "licence_expiry": "2027-01-10",
        "licence_file": {"uploaded": True, "file_name": "licence.pdf"},
        "aadhaar_number": "1234 5678 9012", "aadhaar_file": {"uploaded": False, "file_name": None},
        "pan_number": "ABCDE1234F", "esi_number": None, "form_11": "Yes", "agreement_signed": "No",
    }
    assert "999988887777" not in res.text and "HDFC" not in res.text


def test_a_driver_opens_their_own_files(client, plain_client, db, made):
    driver = made(_free_phone(db))
    d = db.merge(driver)
    d.license_blob, d.aadhaar_blob = b"%PDF-1.4 licence", PNG
    db.commit()
    token = _login(client, driver.contact_number)["access_token"]
    pdf = client.get("/driver-app/my-documents/licence", headers=_h(token))
    assert pdf.status_code == 200 and pdf.headers["content-type"] == "application/pdf"
    assert pdf.content == b"%PDF-1.4 licence"
    img = client.get("/driver-app/my-documents/aadhaar", headers=_h(token))
    assert img.status_code == 200 and img.headers["content-type"] == "image/png"
    assert plain_client.get("/driver-app/my-documents/pan", headers=_h(token)).status_code == 404
    assert plain_client.get("/driver-app/my-documents/licence").status_code == 401


def test_missing_or_odd_files_are_refused_politely(plain_client, db, made):
    driver = made(_free_phone(db))
    token = _login(plain_client, driver.contact_number)["access_token"]
    res = plain_client.get("/driver-app/my-documents/licence", headers=_h(token))
    assert res.status_code == 404 and "Ask the office" in res.json()["detail"]
    d = db.merge(driver)
    d.aadhaar_blob = b"<html>not a document</html>"
    db.commit()
    assert plain_client.get("/driver-app/my-documents/aadhaar", headers=_h(token)).status_code == 415


# ── Truck Documents ─────────────────────────────────────────────────────────

@pytest.fixture()
def trucks(db):
    made_trucks = []

    def make(**extra):
        tag = random.randint(10**5, 10**6 - 1)
        t = models.Truck(truck_id=f"PYT-T{tag}", registration_number=f"PYT{tag}", manufacturer="Tata",
                         model_name="Signa", truck_type=TRUCK_TYPE, tyre_layout="10+1", **extra)
        db.add(t)
        db.commit()
        made_trucks.append(t)
        return t

    yield make
    for t in made_trucks:
        db.query(models.DriverAssignment).filter(models.DriverAssignment.vehicle_id == t.truck_id).delete()
        db.delete(db.merge(t))
    db.commit()


def _truck_docs(client, token):
    res = client.get("/driver-app/truck-documents", headers=_h(token))
    assert res.status_code == 200, res.text
    return res.json()


def test_no_trip_and_no_assigned_truck(client, db, made):
    driver = made(_free_phone(db))
    token = _login(client, driver.contact_number)["access_token"]
    assert _truck_docs(client, token) == {"truck": None, "truck_id": None, "source": None, "trip_id": None,
                                          "documents": []}


def test_the_assigned_truck_when_there_is_no_trip(client, db, made, trucks):
    driver = made(_free_phone(db))
    truck = trucks(road_tax_number="RT-1", national_permit_number="NP-9", fc_expiry_date=None,
                   rc_document_blob=b"%PDF-1.4 rc", docs_not_applicable={"local_permit": {"reason": "in state"}},
                   insurance_expenses=12345)
    db.add(models.DriverAssignment(driver_id=driver.driver_id, vehicle_id=truck.truck_id))
    db.commit()
    token = _login(client, driver.contact_number)["access_token"]
    body = _truck_docs(client, token)
    assert (body["truck"], body["source"], body["trip_id"]) == (truck.registration_number, "assigned", None)
    docs = {d["key"]: d for d in body["documents"]}
    assert list(docs) == ["rc", "fc", "road_tax", "insurance", "national_permit", "local_permit", "pollution_cert"]
    assert docs["rc"] == {"key": "rc", "name": "RC", "number": None, "uploaded": True, "not_applicable": False}
    assert docs["road_tax"]["number"] == "RT-1" and docs["national_permit"]["number"] == "NP-9"
    assert docs["local_permit"]["not_applicable"] is True
    assert "12345" not in str(body) and "expiry" not in str(body)

    f = client.get("/driver-app/truck-documents/rc", headers=_h(token))
    assert f.status_code == 200 and f.headers["content-type"] == "application/pdf"
    res = client.get("/driver-app/truck-documents/fc", headers=_h(token))
    assert res.status_code == 404 and "Our Fleet" in res.json()["detail"]


def test_the_current_trips_truck_wins_over_the_assigned_one(client, db, made, trucks, trips):
    from datetime import date
    driver = made(_free_phone(db))
    assigned, on_trip = trucks(), trucks()
    db.add(models.DriverAssignment(driver_id=driver.driver_id, vehicle_id=assigned.truck_id))
    db.commit()
    trip = trips(driver, "Started", date(2026, 12, 5), vehicle_id=on_trip.truck_id)
    token = _login(client, driver.contact_number)["access_token"]
    body = _truck_docs(client, token)
    assert (body["truck"], body["source"], body["trip_id"]) == (on_trip.registration_number, "trip", trip.trip_id)


# ── Attendance month ────────────────────────────────────────────────────────

def test_attendance_month_shows_only_my_marks(client, db, made):
    from datetime import date
    me, other = made(_free_phone(db)), made(_free_phone(db))
    A = models.DriverAttendance
    db.add_all([
        A(driver_id=me.driver_id, date=date(2026, 11, 3), status="On Trip", workshop_advance=500),
        A(driver_id=me.driver_id, date=date(2026, 11, 4), status="On Trip"),
        A(driver_id=me.driver_id, date=date(2026, 11, 5), status="Leave"),
        A(driver_id=me.driver_id, date=date(2026, 11, 6), status="Not Marked"),
        A(driver_id=me.driver_id, date=date(2026, 10, 31), status="On Halt"),
        A(driver_id=other.driver_id, date=date(2026, 11, 3), status="On Workshop"),
    ])
    db.commit()
    try:
        token = _login(client, me.contact_number)["access_token"]
        res = client.get("/driver-app/attendance?month=2026-11", headers=_h(token))
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["month"] == "2026-11"
        assert [(d["date"], d["status"]) for d in body["days"]] == [
            ("2026-11-03", "On Trip"), ("2026-11-04", "On Trip"), ("2026-11-05", "Leave")]
        assert body["counts"] == {"On Trip": 2, "Leave": 1}
        assert "500" not in res.text
        assert client.get("/driver-app/attendance?month=2099-01", headers=_h(token)).status_code == 422
        assert client.get("/driver-app/attendance?month=nov", headers=_h(token)).status_code == 422
        assert client.get("/driver-app/attendance", headers=_h(token)).status_code == 200
    finally:
        db.query(A).filter(A.driver_id.in_([me.driver_id, other.driver_id])).delete(synchronize_session=False)
        db.commit()



# ── Trips tab ───────────────────────────────────────────────────────────────

def test_trips_tab_lists_open_then_past_and_pages(client, db, made, trips, monkeypatch):
    from datetime import date, datetime
    from routers import driver_app
    monkeypatch.setattr(driver_app, "TRIPS_PAGE", 2)
    me, other = made(_free_phone(db)), made(_free_phone(db))
    started = trips(me, "Started", date(2026, 12, 10))
    assigned = trips(me, "Assigned", date(2026, 12, 20))
    old = trips(me, "Completed", date(2026, 10, 1))
    newer = trips(me, "Completed", date(2026, 11, 1))
    cancelled = trips(me, "Cancelled", date(2026, 11, 15))
    gone = trips(me, "Completed", date(2026, 11, 20), deleted_at=datetime(2026, 11, 21))
    theirs = trips(other, "Completed", date(2026, 11, 2))
    token = _login(client, me.contact_number)["access_token"]

    first = client.get("/driver-app/trips", headers=_h(token)).json()
    assert [r["trip_id"] for r in first["open"]] == [started.trip_id, assigned.trip_id]
    assert [r["trip_id"] for r in first["past"]] == [cancelled.trip_id, newer.trip_id]
    assert first["has_more"] is True and first["past"][0]["date"] == "2026-11-15"
    second = client.get("/driver-app/trips?offset=2", headers=_h(token)).json()
    assert second["open"] == [] and [r["trip_id"] for r in second["past"]] == [old.trip_id]
    assert second["has_more"] is False

    detail = client.get(f"/driver-app/trips/{newer.trip_id}", headers=_h(token))
    assert detail.status_code == 200 and "customer" not in detail.json()
    for hidden in (theirs, gone):
        assert client.get(f"/driver-app/trips/{hidden.trip_id}", headers=_h(token)).status_code == 404


JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 60 + b"\xff\xd9"

# ── Mark as Started ─────────────────────────────────────────────────────────

def test_driver_starts_a_trip_from_the_day_before(client, db, made, trips, auth):
    from datetime import timedelta
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    today = today_ist()
    later = trips(driver, "Assigned", today + timedelta(days=2))
    tomorrow = trips(driver, "Assigned", today + timedelta(days=1))
    token = _login(client, driver.contact_number)["access_token"]

    # Shown on the card: the first day it can be started.
    assert _current(client, token)["trip"]["start_from"] == str(today)

    res = client.post(f"/driver-app/trips/{later.trip_id}/start", headers=_h(token))
    assert res.status_code == 409 and "You can start this trip from" in res.json()["detail"]

    # The odometer is needed: no km and no photo, or a silly km, is refused.
    res = client.post(f"/driver-app/trips/{tomorrow.trip_id}/start", headers=_h(token))
    assert res.status_code == 422 and "odometer" in res.json()["detail"]
    for bad in ("0", "abc", "12345678"):
        res = client.post(f"/driver-app/trips/{tomorrow.trip_id}/start", headers=_h(token), data={"km": bad})
        assert res.status_code == 422, bad
    res = client.post(f"/driver-app/trips/{tomorrow.trip_id}/start", headers=_h(token),
                      files={"photo": ("x.jpg", b"not a picture", "image/jpeg")})
    assert res.status_code == 415

    # Received Advance is needed too (0 allowed), whole rupees (user, 2026-12-20).
    odo = {"photo": ("odo.jpg", JPEG, "image/jpeg")}
    for bad in (None, "", "abc", "12.50", "-5", "1000000"):
        data = {"km": "125430"} | ({} if bad is None else {"received_advance": bad})
        res = client.post(f"/driver-app/trips/{tomorrow.trip_id}/start", headers=_h(token), data=data, files=odo)
        assert res.status_code == 422 and "advance" in res.json()["detail"], bad
    # The office's Driver Advance is shown to him under the box.
    tomorrow_row = db.get(models.Trip, tomorrow.id)
    tomorrow_row.driver_advance = 1500
    db.commit()
    assert _current(client, token)["trip"]["office_advance"] == 1500

    res = client.post(f"/driver-app/trips/{tomorrow.trip_id}/start", headers=_h(token),
                      data={"km": "125430", "received_advance": "1200"}, files=odo)
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "Started" and res.json()["start_from"] is None
    assert res.json()["office_advance"] is None          # Start Trip only
    db.commit()
    row = db.get(models.Trip, tomorrow.id)
    db.refresh(row)
    assert row.status == "Started" and row.driver_started_at is not None
    assert row.driver_received_advance == 1200
    ev = db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == row.id).one()
    assert (ev.actor_name, ev.actor_role, ev.remark) == (driver.name, "Driver", "Trip started from the driver app")
    assert {"field": "driver_received_advance", "old": None, "new": 1200} in ev.changes
    # The office sees it on the trip, beside Driver Advance.
    listed = client.get(f"/trips/{row.id}", headers=auth("Admin"))
    assert listed.status_code == 200 and float(listed.json()["driver_received_advance"]) == 1200

    # The office sees the reading and the photo on the Trip Sheet.
    office = auth("Admin")
    seen = client.get(f"/trips/{row.id}/driver-start", headers=office).json()
    assert seen["km"] == 125430 and seen["has_photo"] is True and seen["driver_name"] == driver.name
    pic = client.get(f"/trips/{row.id}/driver-start/photo", headers=office)
    assert pic.status_code == 200 and pic.content == JPEG and pic.headers["content-type"] == "image/jpeg"
    # Not for drivers' tokens.
    assert client.get(f"/trips/{row.id}/driver-start", headers=_h(token)).status_code == 401

    # Twice: already started. Another one while this is under way: refused.
    assert client.post(f"/driver-app/trips/{tomorrow.trip_id}/start", headers=_h(token)).status_code == 409
    row_later = db.get(models.Trip, later.id)
    row_later.scheduled_date = today
    db.commit()
    res = client.post(f"/driver-app/trips/{later.trip_id}/start", headers=_h(token), data={"km": "1"})
    assert res.status_code == 409 and tomorrow.trip_id in res.json()["detail"]
    db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == row.id).delete()
    db.commit()


def test_trip_sheet_shows_no_reading_once_the_office_resets_the_trip(client, db, made, trips, auth):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    t = trips(driver, "Assigned", today_ist())
    token = _login(client, driver.contact_number)["access_token"]
    res = client.post(f"/driver-app/trips/{t.trip_id}/start", headers=_h(token), data={"km": "5000", "received_advance": "0"})
    assert res.status_code == 200, res.text
    office = auth("Admin")
    seen = client.get(f"/trips/{t.id}/driver-start", headers=office).json()
    assert seen["km"] == 5000 and seen["has_photo"] is False
    assert client.get(f"/trips/{t.id}/driver-start/photo", headers=office).status_code == 404
    db.commit()
    row = db.get(models.Trip, t.id)
    row.status, row.driver_started_at = "Assigned", None
    db.commit()
    assert client.get(f"/trips/{t.id}/driver-start", headers=office).json() is None
    db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == t.id).delete()
    db.commit()


def test_driver_completes_a_trip_with_odometer_and_trip_sheet_photo(client, db, made, trips, auth):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    assigned = trips(driver, "Assigned", today_ist())
    token = _login(client, driver.contact_number)["access_token"]
    url = f"/driver-app/trips/{assigned.trip_id}/complete"
    sheet = {"sheet": ("sheet.jpg", JPEG, "image/jpeg")}

    # Not started yet: refused.
    res = client.post(url, headers=_h(token), data={"km": "100"}, files=sheet)
    assert res.status_code == 409 and "under way" in res.json()["detail"]
    assert client.post(f"/driver-app/trips/{assigned.trip_id}/start", headers=_h(token),
                       data={"km": "125430", "received_advance": "1500"}).status_code == 200

    # Needs the odometer, a Trip Sheet photo, and an end km not below the start.
    res = client.post(url, headers=_h(token), files=sheet)
    assert res.status_code == 422 and "odometer" in res.json()["detail"]
    res = client.post(url, headers=_h(token), data={"km": "125500"})
    assert res.status_code == 422 and "Trip Sheet" in res.json()["detail"]
    res = client.post(url, headers=_h(token), data={"km": "125500"},
                      files={"sheet": ("x.jpg", b"not a picture", "image/jpeg")})
    assert res.status_code == 415 and "Trip Sheet" in res.json()["detail"]
    res = client.post(url, headers=_h(token), data={"km": "125000"}, files=sheet)
    assert res.status_code == 422 and "less than the start reading" in res.json()["detail"]
    assert "125" not in res.json()["detail"]   # no number for the driver to copy

    # The advance is confirmed again (0 allowed); what he typed at the start is shown.
    assert _current(client, token)["trip"]["start_advance"] == 1500
    odo = {"photo": ("odo.jpg", JPEG, "image/jpeg"), **sheet}
    for bad in (None, "", "abc", "1000000"):
        data = {"km": "125500"} | ({} if bad is None else {"received_advance": bad})
        res = client.post(url, headers=_h(token), data=data, files=odo)
        assert res.status_code == 422 and "advance" in res.json()["detail"], bad

    res = client.post(url, headers=_h(token), data={"km": "125500", "received_advance": "1700"}, files=odo)
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "Completed" and res.json()["start_advance"] is None
    db.commit()
    row = db.get(models.Trip, assigned.id)
    db.refresh(row)
    assert row.status == "Completed" and row.driver_completed_at is not None
    assert (row.driver_received_advance, row.driver_end_advance) == (1500, 1700)
    ev = (db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == row.id)
          .order_by(models.TripEditEvent.id.desc()).first())
    assert ev.remark == "Trip completed from the driver app" and ev.changes[0]["new"] == "Completed"
    assert {"field": "driver_end_advance", "old": None, "new": 1700} in ev.changes
    assert float(client.get(f"/trips/{row.id}", headers=auth("Admin")).json()["driver_end_advance"]) == 1700

    # Twice: refused. Expenses are locked now.
    assert client.post(url, headers=_h(token), data={"km": "125500"}, files=sheet).status_code == 409
    exp = client.post(f"/driver-app/trips/{assigned.trip_id}/expenses", headers=_h(token),
                      json={"kind": "parking", "amount": 50})
    assert exp.status_code == 409

    # The office sees the end km, the odometer photo and the Trip Sheet photo.
    office = auth("Admin")
    seen = client.get(f"/trips/{row.id}/driver-end", headers=office).json()
    assert seen["km"] == 125500 and seen["has_photo"] is True and seen["has_sheet"] is True
    assert seen["driver_name"] == driver.name
    assert client.get(f"/trips/{row.id}/driver-end/photo", headers=office).content == JPEG
    pic = client.get(f"/trips/{row.id}/driver-end/sheet", headers=office)
    assert pic.status_code == 200 and pic.content == JPEG and pic.headers["content-type"] == "image/jpeg"
    assert client.get(f"/trips/{row.id}/driver-end", headers=_h(token)).status_code == 401

    # The office moves it back to Started: the app's end reading no longer shows.
    assert client.patch(f"/trips/{row.id}/status", headers=office, json={"status": "Started"}).status_code == 200
    assert client.get(f"/trips/{row.id}/driver-end", headers=office).json() is None
    assert client.get(f"/trips/{row.id}/driver-end/sheet", headers=office).status_code == 404
    db.commit()
    db.refresh(row)
    assert row.driver_end_advance is None and row.driver_received_advance == 1500


def test_odometer_sense_check_against_the_truck_then_the_start(client, db, made, trucks, trips, auth):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    truck = trucks(odometer=93049)
    t = trips(driver, "Assigned", today_ist(), vehicle_id=truck.truck_id, approx_km=400)
    token = _login(client, driver.contact_number)["access_token"]

    # Assigned, no trip sheet yet: the truck's Our Fleet odometer, shown under the km box.
    card = _current(client, token)["trip"]
    assert (card["km_low"], card["km_high"]) == (93049, 95049)
    assert (card["last_km"], card["last_trip"]) == (93049, None)

    # A low reading the driver confirmed is kept, marked for the office.
    res = client.post(f"/driver-app/trips/{t.trip_id}/start", headers=_h(token), data={"km": "1", "received_advance": "0"})
    assert res.status_code == 200, res.text
    office = auth("Admin")
    seen = client.get(f"/trips/{t.id}/driver-start", headers=office).json()
    assert (seen["km"], seen["km_check"], seen["ref_km"]) == (1, "low", 93049)

    # Under way: never below the start; the Expected KM (Approx KM 400, one way) ±15%.
    card = _current(client, token)["trip"]
    assert (card["km_low"], card["km_short"], card["km_high"]) == (1, 341, 461)
    assert card["start_km"] == 1                  # shown under the km box on Complete Trip
    assert card["expected_km"] == 400             # with "ends near" start + expected
    res = client.post(f"/driver-app/trips/{t.trip_id}/complete", headers=_h(token), data={"km": "50000", "received_advance": "0"},
                      files={"sheet": ("sheet.jpg", JPEG, "image/jpeg")})
    assert res.status_code == 200, res.text
    # Far from expected is the Trip Sheet's own ±15% check: not noted twice.
    seen = client.get(f"/trips/{t.id}/driver-end", headers=office).json()
    assert (seen["km"], seen["km_check"]) == (50000, None)


def test_start_trip_shows_the_last_trips_end_km(client, db, made, trucks, trips):
    from datetime import timedelta
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    truck = trucks(odometer=93049)
    today = today_ist()
    old = trips(driver, "Completed", today - timedelta(days=5), vehicle_id=truck.truck_id)
    last = trips(driver, "Completed", today - timedelta(days=2), vehicle_id=truck.truck_id)
    nxt = trips(driver, "Assigned", today, vehicle_id=truck.truck_id)
    db.add(models.TripSheet(trip_id=old.id, start_km=120000, end_km=125000, trip_scheduled_date=old.scheduled_date))
    db.add(models.TripSheet(trip_id=last.id, start_km=125000, end_km=125430, trip_scheduled_date=last.scheduled_date))
    db.commit()
    token = _login(client, driver.contact_number)["access_token"]
    card = _current(client, token)["trip"]
    assert card["trip_id"] == nxt.trip_id
    assert (card["last_km"], card["last_trip"]) == (125430, last.trip_id)
    assert card["km_low"] == 125430   # the check uses the same number
    db.query(models.TripSheet).filter(models.TripSheet.trip_id.in_([old.id, last.id])).delete()
    db.commit()


def test_a_driver_cannot_start_someone_elses_trip(client, db, made, trips):
    from activity_tracker import today_ist
    me, other = made(_free_phone(db)), made(_free_phone(db))
    theirs = trips(other, "Assigned", today_ist())
    token = _login(client, me.contact_number)["access_token"]
    assert client.post(f"/driver-app/trips/{theirs.trip_id}/start", headers=_h(token)).status_code == 404
    db.commit()
    assert db.get(models.Trip, theirs.id).status == "Assigned"


# ── Update Expenses ─────────────────────────────────────────────────────────

def test_other_expenses_food_stay_personal_are_kept_and_added_up(client, db, made, trips, auth):
    from activity_tracker import today_ist
    me = made(_free_phone(db))
    started = trips(me, "Started", today_ist())
    token = _login(client, me.contact_number)["access_token"]
    url = f"/driver-app/trips/{started.trip_id}/expenses"
    for kind, amount in (("other_food", 150), ("other_food", 90), ("other_stay", 600), ("other_personal", 40)):
        assert client.post(url, headers=_h(token), json={"kind": kind, "amount": amount}).status_code == 200
    body = client.post(url, headers=_h(token), json={"kind": "parking", "amount": 50}).json()
    assert (body["totals"]["other_food"], body["counts"]["other_food"]) == (240, 2)
    assert (body["totals"]["other_stay"], body["totals"]["other_personal"], body["total"]) == (600, 40, 930)
    assert client.post(url, headers=_h(token), json={"kind": "other_fun", "amount": 5}).status_code == 422
    seen = client.get(f"/trips/{started.id}/driver-expenses", headers=auth("Admin")).json()
    assert seen["totals"] == {"other_food": 240, "other_stay": 600, "other_personal": 40, "parking": 50}
    assert seen["total"] == 930


def test_driver_adds_payments_one_at_a_time_and_the_app_adds_them_up(client, db, made, trips, auth):
    from activity_tracker import today_ist
    me, other = made(_free_phone(db)), made(_free_phone(db))
    assigned = trips(me, "Assigned", today_ist())
    started = trips(me, "Started", today_ist())
    theirs = trips(other, "Started", today_ist())
    token = _login(client, me.contact_number)["access_token"]
    url = f"/driver-app/trips/{started.trip_id}/expenses"

    blank = client.get(url, headers=_h(token)).json()
    assert blank["total"] == 0 and blank["entries"] == [] and blank["can_add"] is True

    assert client.post(url, headers=_h(token), json={"kind": "parking", "amount": 60}).status_code == 200
    res = client.post(url, headers=_h(token), json={"kind": "parking", "amount": 200})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["totals"]["parking"] == 260 and body["counts"]["parking"] == 2 and body["total"] == 260
    assert [e["amount"] for e in body["entries"]] == [200, 60] and body["entries"][0]["can_remove"] is True

    # Change the older one (any time while Started): the old amount is kept.
    old_id = body["entries"][1]["id"]
    db.commit()
    two_days = db.get(models.TripDriverExpense, old_id)
    from datetime import datetime as _dt, timedelta as _td
    two_days.created_at = _dt.now() - _td(days=2)
    db.commit()
    res = client.put(f"{url}/{old_id}", headers=_h(token), json={"amount": 75})
    assert res.status_code == 200, res.text
    assert res.json()["totals"]["parking"] == 275
    assert [e["edited"] for e in res.json()["entries"]] == [False, True]
    db.commit()
    row = db.get(models.TripDriverExpense, old_id)
    db.refresh(row)
    assert row.amount == 75 and row.edits[0]["old"] == 60 and row.edits[0]["new"] == 75
    assert client.put(f"{url}/{old_id}", headers=_h(token), json={"amount": 0}).status_code == 422

    # Remove the newest: the total goes back.
    res = client.delete(f"{url}/{body['entries'][0]['id']}", headers=_h(token))
    assert res.status_code == 200 and res.json()["totals"]["parking"] == 75
    assert client.delete(f"{url}/{body['entries'][0]['id']}", headers=_h(token)).status_code == 404

    # The office's Trip Sheet sees the totals per expense (removed ones left out).
    office = auth("Admin")
    seen = client.get(f"/trips/{started.id}/driver-expenses", headers=office).json()
    assert seen == {"totals": {"parking": 75}, "counts": {"parking": 1}, "total": 75}
    assert client.get(f"/trips/{started.id}/driver-expenses", headers=_h(token)).status_code == 401

    # Once the trip is no longer Started, payments are locked.
    db.commit()
    trip_row = db.get(models.Trip, started.id)
    trip_row.status = "Completed"
    db.commit()
    locked = client.get(url, headers=_h(token)).json()
    assert locked["can_add"] is False and locked["entries"][0]["can_remove"] is False
    assert client.put(f"{url}/{old_id}", headers=_h(token), json={"amount": 80}).status_code == 409
    assert client.delete(f"{url}/{old_id}", headers=_h(token)).status_code == 409
    trip_row.status = "Started"
    db.commit()

    # Refused: not started yet, someone else's trip, bad amounts, unknown expense.
    bad = [(f"/driver-app/trips/{assigned.trip_id}/expenses", {"kind": "parking", "amount": 5}, 409),
           (f"/driver-app/trips/{theirs.trip_id}/expenses", {"kind": "parking", "amount": 5}, 404),
           (url, {"kind": "parking", "amount": 0}, 422),
           (url, {"kind": "parking", "amount": 100_001}, 422),
           (url, {"kind": "diesel", "amount": 5}, 422)]
    for u, body, code in bad:
        assert client.post(u, headers=_h(token), json=body).status_code == code, (u, body)

    # The Trips tab shows each trip's total (removed payments left out).
    rows = client.get("/driver-app/trips", headers=_h(token)).json()["open"]
    by_id = {r["trip_id"]: r["expenses_total"] for r in rows}
    assert by_id[started.trip_id] == 75 and by_id[assigned.trip_id] == 0


# ── Attendance today (Dashboard card) ───────────────────────────────────────

def test_marking_today_lands_on_driver_attendance(client, db, made):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    token = _login(client, driver.contact_number)["access_token"]
    try:
        assert client.get("/driver-app/attendance/today", headers=_h(token)).json()["status"] == "Not Marked"
        bad = client.post("/driver-app/attendance/today", headers=_h(token), data={"status": "On Halt"})
        assert bad.status_code == 422                                        # no trip under way
        assert client.get("/driver-app/attendance/today", headers=_h(token)).json()["trip_under_way"] is False
        res = client.post("/driver-app/attendance/today", headers=_h(token), data={"status": "On Trip"})
        assert res.status_code == 201, res.text
        assert res.json()["status"] == "On Trip" and res.json()["check_in_time"]

        db.commit()
        row = db.query(models.DriverAttendance).filter_by(driver_id=driver.driver_id, date=today_ist()).one()
        assert (row.status, row.workshop_advance) == ("On Trip", None) and row.marked_at is not None
        ev = db.query(models.DriverAttendanceEditEvent).filter_by(driver_id=driver.driver_id).one()
        assert (ev.event, ev.actor_name, ev.actor_role) == ("Attendance Marked", driver.name, "Driver (app)")

        # Marked once: the office changes it, not the app.
        again = client.post("/driver-app/attendance/today", headers=_h(token), data={"status": "Leave"})
        assert again.status_code == 409
        assert client.get("/driver-app/attendance/today", headers=_h(token)).json()["status"] == "On Trip"
    finally:
        db.query(models.DriverAttendanceEditEvent).filter_by(driver_id=driver.driver_id).delete()
        db.commit()


def test_the_selfie_is_the_days_proof_on_driver_attendance(client, db, made, auth):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    token = _login(client, driver.contact_number)["access_token"]
    day = today_ist().isoformat()
    try:
        res = client.post("/driver-app/attendance/today", headers=_h(token),
                          data={"status": "On Workshop", "latitude": "13.0827", "longitude": "80.2707",
                                "accuracy": "12.5"},
                          files={"photo": ("me.jpg", JPEG, "image/jpeg")})
        assert res.status_code == 201, res.text
        office = auth("Admin")
        listed = client.get("/attendance/drivers", headers=office, params={"date": day, "driver_id": driver.driver_id})
        (row,) = listed.json()
        proof = row["proof"]
        assert (proof["latitude"], proof["longitude"], proof["accuracy_m"]) == (13.0827, 80.2707, 12)
        assert proof["taken_at"]
        pic = client.get(f"/attendance/drivers/{row['id']}/photo", headers=office)
        assert pic.status_code == 200 and pic.content == JPEG and pic.headers["content-type"] == "image/jpeg"
        assert client.get(f"/attendance/drivers/{row['id']}/photo", headers=_h(token)).status_code == 401

        # The app sees its own selfie and where he was, and nothing "changed" yet.
        today = client.get("/driver-app/attendance/today", headers=_h(token)).json()
        assert (today["has_photo"], today["latitude"], today["changed_by_office"]) == (True, 13.0827, False)
        mine = client.get("/driver-app/attendance/today/photo", headers=_h(token))
        assert mine.status_code == 200 and mine.content == JPEG
        assert client.get("/driver-app/attendance/today/photo", headers=office).status_code == 401

        # The office changes the day: the app is told, and the selfie stays.
        cm = auth("Commercial Manager")
        put = client.put(f"/attendance/drivers/{row['id']}", headers=cm, json={"status": "Leave"})
        assert put.status_code == 200, put.text
        assert put.json()["proof"] is not None
        today = client.get("/driver-app/attendance/today", headers=_h(token)).json()
        assert (today["status"], today["changed_by_office"], today["has_photo"]) == ("Leave", True, True)
    finally:
        db.query(models.DriverAttendancePhoto).filter_by(driver_id=driver.driver_id).delete()
        db.query(models.DriverAttendanceEditEvent).filter_by(driver_id=driver.driver_id).delete()
        db.commit()


def test_no_selfie_means_not_uploaded(client, db, made, auth):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    token = _login(client, driver.contact_number)["access_token"]
    try:
        bad = client.post("/driver-app/attendance/today", headers=_h(token), data={"status": "On Trip"},
                          files={"photo": ("me.txt", b"not a picture at all", "text/plain")})
        assert bad.status_code == 415                                         # nothing saved
        assert client.post("/driver-app/attendance/today", headers=_h(token),
                           data={"status": "Leave"}).status_code == 201
        office = auth("Admin")
        (row,) = client.get("/attendance/drivers", headers=office,
                            params={"date": today_ist().isoformat(), "driver_id": driver.driver_id}).json()
        assert row["proof"] is None
        assert client.get(f"/attendance/drivers/{row['id']}/photo", headers=office).status_code == 404
    finally:
        db.query(models.DriverAttendanceEditEvent).filter_by(driver_id=driver.driver_id).delete()
        db.commit()


def test_a_day_the_office_marked_stays_the_offices(client, db, made):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    db.add(models.DriverAttendance(driver_id=driver.driver_id, date=today_ist(), status="On Workshop"))
    db.commit()
    token = _login(client, driver.contact_number)["access_token"]
    today = client.get("/driver-app/attendance/today", headers=_h(token)).json()
    assert (today["status"], today["changed_by_office"], today["has_photo"]) == ("On Workshop", False, False)
    assert client.get("/driver-app/attendance/today/photo", headers=_h(token)).status_code == 404
    assert client.post("/driver-app/attendance/today", headers=_h(token), data={"status": "Leave"}).status_code == 409


def test_on_halt_needs_a_trip_under_way_and_counts_on_it(client, db, made, trips):
    from activity_tracker import today_ist
    driver = made(_free_phone(db))
    trip = trips(driver, "Started", today_ist())
    token = _login(client, driver.contact_number)["access_token"]
    try:
        assert client.get("/driver-app/attendance/today", headers=_h(token)).json()["trip_under_way"] is True
        res = client.post("/driver-app/attendance/today", headers=_h(token), data={"status": "On Halt"})
        assert res.status_code == 201, res.text
        db.commit()
        db.refresh(trip)
        assert trip.driver_halt_days == 1
        row = db.query(models.DriverAttendance).filter_by(driver_id=driver.driver_id, date=today_ist()).one()
        assert row.status == "On Halt"
        # The next day's halt adds one more (today's row moved back a day).
        from datetime import timedelta
        row.date = today_ist() - timedelta(days=1)
        db.commit()
        assert client.post("/driver-app/attendance/today", headers=_h(token),
                           data={"status": "On Halt"}).status_code == 201
        db.commit()
        db.refresh(trip)
        assert trip.driver_halt_days == 2
    finally:
        db.query(models.DriverAttendanceEditEvent).filter_by(driver_id=driver.driver_id).delete()
        db.commit()
