"""Overview → Quick Summary (quick_summary.py): every department's last activity,
read live from its own records, with who did it; Admin only."""
from datetime import datetime, timedelta

import pytest
from sqlalchemy import func

import activity_tracker
import models
import quick_summary
from world import fresh_trip


def _build(db):
    activity_tracker._flush_once()   # Staff Work is saved in batches every few seconds
    db.commit()   # a fresh read
    return quick_summary.build(db)


def _dept(summary, key):
    return next(d for d in summary["departments"] if d["key"] == key)


def _row(dept, label):
    return next(r for r in dept["rows"] if r["label"] == label)


def test_every_department_builds(api):
    s = api.get("/quick-summary")
    keys = [d["key"] for d in s["departments"]]
    assert keys == ["trips", "sheets", "accounts", "fuel", "maintenance", "tyres", "people", "approvals",
                    "audit", "documents", "records", "team"]
    assert not any(d.get("error") for d in s["departments"])
    assert {c["key"] for c in s["today_counts"]} >= {"booked", "fuel", "invoices", "work"}
    assert s["built_at"].endswith("Z")


def test_the_last_trip_booked_is_the_newest_with_who_booked_it(api, world, db):
    trip = fresh_trip(api, world)
    s = _build(db)
    row = _row(_dept(s, "trips"), "Last trip booked")
    assert row["record"] == trip["trip_id"] and not row["quiet"] and not row["empty"]
    assert row["by"]    # Staff Work logged the person who booked it
    start = quick_summary._day_start_utc(quick_summary._today())
    booked_today = db.query(func.count(models.Trip.id)).filter(models.Trip.created_at >= start,
                                                                 models.Trip.deleted_at.is_(None)).scalar()
    assert next(c for c in s["today_counts"] if c["key"] == "booked")["today"] == booked_today >= 1
    reg = db.query(models.Truck.registration_number).filter(models.Truck.truck_id == trip["vehicle_id"]).scalar()
    assert reg and reg in row["text"]   # trips keep the truck's code; the line shows its registration


def test_last_fuel_fill_names_the_person(api, db):
    truck = api.get("/trucks")[0]
    api.post("/maintenance/fuel-logs", json={"truck_id": truck["id"], "date": datetime.now().date().isoformat(),
                                             "odometer": 990_000, "litres": 33, "price_per_litre": 95, "total_cost": 3135,
                                             "mileage_reason": "pytest"})
    row = _row(_dept(_build(db), "fuel"), "Last diesel fill")
    assert row["record"] == truck["registration_number"] and row["text"].startswith("33 L") and row["by"]


def test_quiet_skips_sundays():
    now = datetime(2026, 12, 14, 9, 0)             # Monday 14:30 IST
    saturday = datetime(2026, 12, 12, 6, 0)        # Saturday 11:30 IST: 51 hours before
    assert not quick_summary._row("x", saturday, quiet_hours=30, now=now)["quiet"]   # 51 - 24 (Sunday) = 27 h
    assert quick_summary._row("x", saturday - timedelta(hours=5), quiet_hours=30, now=now)["quiet"]
    assert not quick_summary._row("x", None, quiet_hours=1, now=now)["quiet"]          # nothing yet ≠ quiet
    assert quick_summary._row("x", None, now=now)["empty"]


def test_money_uses_indian_grouping():
    assert quick_summary._money(249798) == "₹2,49,798"
    assert quick_summary._money(12345678) == "₹1,23,45,678"
    assert quick_summary._money(950) == "₹950"


@pytest.mark.parametrize("role", ["Accounts", "Commercial Manager", "Maintenance", "Auditor"])
def test_admin_only(api_as, role):
    api_as(role).get("/quick-summary", expect=403)
