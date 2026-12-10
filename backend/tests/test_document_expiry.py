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
        got = api_as("Maintenance").get("/notifications/document-expiry")
        assert got["show"]
        mine = _mine(got["items"], truck)
        assert set(mine) == {"insurance", "local_permit", "national_permit", "rc"}
        assert mine["national_permit"]["days_left"] == -3 and mine["local_permit"]["window_days"] == 60
        assert mine["insurance"]["group"] == "truck" and truck.registration_number in mine["insurance"]["href"]
        days = [i["days_left"] for i in got["items"]]
        assert days == sorted(days)                                 # most urgent first

        # Not for everyone: Accounts doesn't handle renewals.
        assert api_as("Accounts").get("/notifications/document-expiry") == {"show": False, "items": []}

        # The bell uses the same windows.
        bell = {r["kind"] for r in api.get("/notifications/reminders") if r["entity"] == truck.registration_number}
        assert bell == {"insurance", "local_permit", "national_permit", "rc"}

        # Closed: not again today for that person, still for others.
        api_as("Maintenance").post("/notifications/document-expiry/seen")
        assert not api_as("Maintenance").get("/notifications/document-expiry")["show"]
        assert api_as("Commercial Manager").get("/notifications/document-expiry")["show"]

        # A sold / deleted truck drops out.
        from datetime import datetime
        truck.deleted_at = datetime.now()
        db.commit()
        assert not _mine(api_as("Commercial Manager").get("/notifications/document-expiry")["items"], truck)
    finally:
        _clear_seen(db)
