"""Maintenance Hub → Edit History (2026-12-09): every action on Assign, Active,
Resolved and In Trip Maintenance is logged with who, the record and what
changed (maintenance_hub_history.py); Admin reads it per page; the Activity
Log names the record (MNT-0002 / TRP-…)."""
from datetime import date

import pytest
from sqlalchemy import func

import models
import work_report
from world import build_world, tag


def _category(db, repairs):
    cat = models.MaintenanceCategory(name=f"Pytest Hist Cat {tag()}")
    for r in repairs:
        cat.repairs.append(models.MaintenanceCategoryRepair(name=r))
    db.add(cat)
    db.commit()
    db.refresh(cat)
    return cat


def _history(api, page, code):
    # Only this test's events: other tests hard-delete their records, so a code
    # (MNT-0003) can come round again here, with the old record's history.
    return [e for e in api.get("/maintenance-jobs/edit-history", params={"page": page})
            if e["record"] == code and e["id"] > _START[0]]


_START = [0]


@pytest.fixture(autouse=True)
def _mark_start(db):
    _START[0] = db.query(func.max(models.MaintenanceHubEditEvent.id)).scalar() or 0


def test_a_record_through_every_page(api, api_as, db, truck):
    cat = _category(db, ["Major"])
    mech = api_as("Maintenance")
    body = {"truck_id": truck.id, "odometer": 50_100, "maintenance_type": cat.name, "repair_type": "Major",
            "remarks": "Brakes squeal", "lines": [{"repair_type": "Major", "quoted_cost": "5000"}]}
    try:
        job = mech.post("/maintenance-jobs", json=body, expect=201)
        code, base = job["code"], f"/maintenance-jobs/{job['id']}"
        mech.put(base, json={**body, "odometer": 50_150, "lines": [{"repair_type": "Major", "quoted_cost": "5500"}]})
        mech.put(f"{base}/start")
        today = date.today().isoformat()
        mech.post(f"{base}/logs", json={"log_date": today, "note": "Pads changed"}, expect=201)
        mech.post(f"{base}/close", json={"end_date": today, "end_odometer": 50_200, "lines": [{"repair_type": "Major"}]})
        mech.post(f"{base}/bill", json={"lines": [{"repair_type": "Major", "actual_cost": "5400", "invoice_number": "INV-1"}]})
        mech.post(f"{base}/bill", json={"lines": [{"repair_type": "Major", "actual_cost": "5450", "invoice_number": "INV-1"}]})
        sent = mech.post(f"{base}/send-for-approval")
        api.put(f"/maintenance-requests/{sent['request_id']}/approve")

        assign = _history(api, "assign", code)
        assert [e["event"] for e in assign] == ["Marked as started", "Record edited", "Record created"]   # newest first
        edited = assign[1]["details"]
        assert "Odometer: 50,100 km → 50,150 km" in edited and "Major: quote: ₹5,000 → ₹5,500" in edited
        assert all(e["actor_name"] and e["actor_role"] for e in assign) and assign[0]["truck"] == truck.registration_number
        active = [e["event"] for e in _history(api, "active", code)]
        assert active == ["Maintenance closed", "Daily note written"]
        resolved = _history(api, "resolved", code)
        assert [e["event"] for e in resolved] == ["Approved", "Sent for approval", "Bill edited", "Bill entered"]
        assert "Major: actual cost: ₹5,400 → ₹5,450" in resolved[2]["details"]

        # Admin only; an unknown page is refused.
        mech.get("/maintenance-jobs/edit-history", params={"page": "assign"}, expect=403)
        api.get("/maintenance-jobs/edit-history", params={"page": "nope"}, expect=422)

        # The Activity Log / work report names the record.
        db.rollback()                                   # see what the API saved
        row = {"record": job["id"], "lookup": "mjob"}
        assert work_report.resolve_records(db, [row])[0]["record"] == code
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.query(models.MaintenanceRequest).filter(models.MaintenanceRequest.truck_id == truck.id).delete()
        db.query(models.MaintenanceRecord).filter(models.MaintenanceRecord.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


@pytest.fixture()
def w(api):
    w = build_world(api)
    api.post(f"/trucks/{w.truck['id']}/odometer-correction", json={"odometer": 50_000, "reason": "pytest start"})
    api.patch(f"/trips/{w.trip['id']}/status", json={"status": "Started"})
    return w


def test_in_trip_maintenance_is_logged(api, api_as, w):
    mech = api_as("Maintenance")
    trip = w.trip["id"]
    mech.post("/maintenance-requests", json={"truck_id": w.truck["id"], "date": date.today().isoformat(), "odometer": 49_500,
                                             "maintenance_type": "Brake job", "cost": 4000},
              params={"kind": "IN-TRIP REPAIR", "trip_id": trip})
    mech.put(f"/maintenance-requests/trips/{trip}/in-trip-complete")
    api_as("Accounts").put(f"/maintenance-requests/trips/{trip}/in-trip-return", json={"reason": "Wrong bill"})
    events = _history(api, "in-trip", w.trip["trip_id"])
    assert [e["event"] for e in events] == ["Sent back", "Sent for verification", "In-trip expense added"]
    assert "Brake job (₹4,000)" in events[2]["details"] and events[0]["details"] == "Reason: Wrong bill"
    assert events[0]["actor_role"] == "Accounts"
