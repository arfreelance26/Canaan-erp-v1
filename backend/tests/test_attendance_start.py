"""Attendance starts on the joining date (else the day added), 2026-12-23:
days before it aren't counted as Not Marked and can't be marked; days already
marked before it are kept."""
import secrets
from datetime import date, datetime, timedelta

import pytest


@pytest.fixture()
def people(db):
    import models
    made = []

    def driver(joined=None, created=None):
        tag = secrets.token_hex(3).upper()
        d = models.Driver(driver_id=f"PYT-AS-{tag}", name=f"PYT AS {tag}", date_of_joining=joined,
                          created_at=created or datetime(2026, 1, 1))
        db.add(d)
        db.commit()
        db.refresh(d)
        made.append(d)
        return d

    def staff(joined):
        tag = secrets.token_hex(3).upper()
        s = models.Staff(staff_id=f"PYT-AS-{tag}", name=f"PYT AS STAFF {tag}", software_designation="Accounts",
                         department="QA", designation="Tester", date_of_joining=joined,
                         username=f"pyt.as.{tag.lower()}", password_hash="!", token_version=0)
        db.add(s)
        db.commit()
        db.refresh(s)
        made.append(s)
        return s

    yield driver, staff
    for p in made:
        if isinstance(p, models.Driver):
            db.query(models.DriverAttendanceEditEvent).filter_by(driver_id=p.driver_id).delete()
            db.query(models.DriverAttendance).filter_by(driver_id=p.driver_id).delete()
        else:
            db.query(models.StaffAttendanceEditEvent).filter_by(staff_id=p.id).delete()
            db.query(models.StaffAttendance).filter_by(staff_id=p.id).delete()
        db.delete(db.merge(p))
    db.commit()


def test_start_rule():
    from attendance_start import attendance_start
    assert attendance_start(date(2026, 12, 2), datetime(2026, 12, 5)) == date(2026, 12, 2)
    # No joining date: the day added, in India time (20:00 UTC on the 22nd = 23rd in India).
    assert attendance_start(None, datetime(2026, 12, 22, 20, 0)) == date(2026, 12, 23)
    assert attendance_start(None, None) is None


def test_driver_out_carries_start(api, people):
    driver, _ = people
    d = driver(joined=date(2026, 12, 2))
    row = next(x for x in api.get("/drivers") if x["driver_id"] == d.driver_id)
    assert row["attendance_from"] == "2026-12-02"


def test_cannot_mark_before_joining(api_as, people):
    driver, _ = people
    from routers.attendance import _today_ist
    today = _today_ist()
    d = driver(joined=today + timedelta(days=1))
    cm = api_as("Commercial Manager")
    r = cm.post("/attendance/drivers", json={"driver_id": d.driver_id, "date": today.isoformat(), "status": "Leave"}, expect=400)
    assert "joined" in r["detail"]


def test_summary_counts_from_joining(api, db, people):
    import models
    driver, _ = people
    d = driver(joined=date(2026, 11, 20))
    rows = api.get("/attendance/summary", params={"category": "driver", "from": "2026-11-01", "to": "2026-11-30"})
    me = next(x for x in rows if x["code"] == d.driver_id)
    assert me["total_days"] == 11 and me["not_marked"] == 11      # 20th–30th only
    assert me["attendance_from"] == "2026-11-20"
    # Joined after the period and nothing marked: not listed at all.
    late = driver(joined=date(2026, 12, 15))
    rows = api.get("/attendance/summary", params={"category": "driver", "from": "2026-11-01", "to": "2026-11-30"})
    assert late.driver_id not in {x["code"] for x in rows}
    # A day already marked before joining is kept and still shown.
    db.add(models.DriverAttendance(driver_id=late.driver_id, date=date(2026, 11, 10), status="Leave"))
    db.commit()
    rows = api.get("/attendance/summary", params={"category": "driver", "from": "2026-11-01", "to": "2026-11-30"})
    me = next(x for x in rows if x["code"] == late.driver_id)
    assert me["leave"] == 1 and me["not_marked"] == 0


def test_report_shows_not_joined(db, people):
    import attendance_report
    driver, _ = people
    d = driver(joined=date(2026, 11, 20))
    rep = attendance_report.collect(db, "driver", date(2026, 11, 1), date(2026, 11, 30), search=d.driver_id)
    me = next(x for x in rep["people"] if x["code"] == d.driver_id)
    statuses = [r["status"] for r in me["rows"]]
    assert statuses[:19] == ["Not joined"] * 19 and statuses[19] == "Not Marked"
    assert me["counts"]["Not Marked"] == 11 and me["days"] == 11


def test_staff_summary_and_mark(api, people):
    _, staff = people
    s = staff(joined=date(2026, 11, 20))
    rows = api.get("/attendance/summary", params={"category": "staff", "from": "2026-11-01", "to": "2026-11-30"})
    me = next(x for x in rows if x["code"] == s.staff_id)
    # 20th–30th Nov 2026: 11 days, Sundays 22nd and 29th off (no holidays assumed in the test DB that week).
    assert me["total_days"] <= 9 and me["not_marked"] == me["total_days"]
    r = api.post("/attendance/staff", json={"staff_id": s.id, "date": "2026-11-10", "status": "Present"}, expect=400)
    assert "joined" in r["detail"]
    api.post("/attendance/staff", json={"staff_id": s.id, "date": "2026-11-24", "status": "Present"})
