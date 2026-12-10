"""Daily Documents Expiring pop-up (2026-12-09): the client's windows per
document, shown once a day to the people who handle renewals."""
from datetime import date, timedelta

import models
from routers import notifications


def _mine(items, truck):
    return {i["kind"]: i for i in items if i["entity"] == truck.registration_number}


def _clear_seen(db):
    db.query(models.BellHidden).filter(models.BellHidden.key == notifications._expiry_key()).delete()
    db.commit()


def test_the_client_windows_and_once_a_day(api, api_as, db, truck):
    today = date.today()
    truck.insurance_expiry_date = today + timedelta(days=9)        # insurance: 10 days → shown
    truck.fc_expiry_date = today + timedelta(days=11)              # FC: 10 days → not yet
    truck.local_permit_date = today + timedelta(days=55)           # local permit: 60 days → shown
    truck.pollution_certificate_date = today + timedelta(days=8)   # PUC: 7 days → not yet
    truck.national_permit_date = today - timedelta(days=3)         # expired → shown
    truck.rc_validity_date = today + timedelta(days=25)            # RC: 30 days (not given) → shown
    db.commit()
    _clear_seen(db)
    try:
        got = api_as("Accounts").get("/notifications/document-expiry")
        assert got["show"]
        mine = _mine(got["items"], truck)
        assert set(mine) == {"insurance", "local_permit", "national_permit", "rc"}
        assert mine["national_permit"]["days_left"] == -3 and mine["local_permit"]["window_days"] == 60
        assert mine["insurance"]["group"] == "truck" and truck.registration_number in mine["insurance"]["href"]
        days = [i["days_left"] for i in got["items"]]
        assert days == sorted(days)                                 # most urgent first

        # Only for roles that can open Compliance & Renewals (2026-12-10).
        for role in ("Maintenance", "Commercial Manager", "Assistant Commercial Manager", "Yard Coordinator"):
            assert api_as(role).get("/notifications/document-expiry") == {"show": False, "items": []}, role

        # The bell uses the same windows.
        bell = {r["kind"] for r in api.get("/notifications/reminders") if r["entity"] == truck.registration_number}
        assert bell == {"insurance", "local_permit", "national_permit", "rc"}

        # Closed: not again today for that person, still for others.
        api_as("Accounts").post("/notifications/document-expiry/seen")
        assert not api_as("Accounts").get("/notifications/document-expiry")["show"]
        assert api.get("/notifications/document-expiry")["show"]

        # A sold / deleted truck drops out.
        from datetime import datetime
        truck.deleted_at = datetime.now()
        db.commit()
        assert not _mine(api.get("/notifications/document-expiry")["items"], truck)
    finally:
        _clear_seen(db)


def test_bell_renewals_only_go_to_people_who_can_open_the_page(api, api_as, db, truck):
    """2026-12-10: truck renewals link to Compliance & Renewals (Admin, Accounts);
    licence renewals link to Drivers (Admin, Commercial Manager, Assistant)."""
    from datetime import datetime
    from world import create_driver
    d = create_driver(api)
    db.commit()   # new snapshot: the driver was made through the API
    row = db.get(models.Driver, d["id"])
    row.license_expiry_date = date.today() + timedelta(days=5)
    truck.insurance_expiry_date = date.today() + timedelta(days=5)
    db.commit()
    try:
        def got(role):
            items = api.get("/notifications/reminders") if role == "Admin" else api_as(role).get("/notifications/reminders")
            return {
                "truck": any(r["entity"] == truck.registration_number for r in items),
                "licence": any(r["kind"] == "license" and r["entity"] == row.name for r in items),
            }
        assert got("Admin") == {"truck": True, "licence": True}
        assert got("Accounts") == {"truck": True, "licence": False}
        for role in ("Commercial Manager", "Assistant Commercial Manager"):
            assert got(role) == {"truck": False, "licence": True}, role
        for role in ("Maintenance", "Yard Coordinator", "Yard Supervisor", "Auditor"):
            assert got(role) == {"truck": False, "licence": False}, role
    finally:
        row.deleted_at = datetime.now()
        db.commit()
