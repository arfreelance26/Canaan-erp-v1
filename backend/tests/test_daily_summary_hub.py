"""Recap Report (2026-12-09): the Maintenance Hub section, documents in the
client's windows with driving licences, and Document Movement."""
from datetime import date, timedelta

import daily_summary
import models
from world import tag

YESTERDAY = daily_summary.now_ist().date() - timedelta(days=1)
TODAY = YESTERDAY + timedelta(days=1)


def _build(db):
    db.commit()
    return daily_summary.build(db, YESTERDAY)


def _texts(summary, key=None):
    lines = [l["text"] for s in summary["sections"] if key is None or s["key"] == key for l in s["lines"]]
    return lines + [a["text"] for a in summary["attention"]]


def test_hub_section_counts_and_calls_out(api, api_as, db, truck):
    cat = models.MaintenanceCategory(name=f"Pytest Recap Cat {tag()}")
    cat.repairs.append(models.MaintenanceCategoryRepair(name="Major"))
    db.add(cat)
    db.commit()
    mech = api_as("Maintenance")
    body = {"truck_id": truck.id, "odometer": 50_100, "maintenance_type": cat.name, "repair_type": "Major",
            "remarks": "Brakes", "lines": [{"repair_type": "Major", "quoted_cost": "5000"}]}
    try:
        job = mech.post("/maintenance-jobs", json=body, expect=201)
        mech.put(f"/maintenance-jobs/{job['id']}/start")
        # Started two days ago, no note yesterday.
        db.rollback()                                   # see what the API saved
        row = db.get(models.MaintenanceJob, job["id"])
        row.start_date = row.record_date = YESTERDAY - timedelta(days=1)
        row.notes_from = None
        db.commit()
        s = _build(db)
        assert s["metrics"]["Hub records active"] >= 1
        assert any(job["code"] in t and "no daily note yesterday" in t for t in _texts(s))
        assert any(sec["key"] == "hub" and sec["title"] == "Maintenance Hub" for sec in s["sections"])
    finally:
        db.rollback()
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(db.get(models.MaintenanceCategory, cat.id))
        db.commit()


def test_documents_use_the_client_windows(db, truck):
    t = db.get(models.Truck, truck.id)
    saved = (t.local_permit_date, t.pollution_certificate_date)
    try:
        before = _build(db)["metrics"]["Documents expiring soon"]
        t.local_permit_date = TODAY + timedelta(days=45)            # inside Local Permit's 60 days
        t.pollution_certificate_date = TODAY + timedelta(days=9)    # outside PUC's 7 days
        db.commit()
        assert _build(db)["metrics"]["Documents expiring soon"] == before + 1
    finally:
        t.local_permit_date, t.pollution_certificate_date = saved
        db.commit()


def test_late_document_movement_is_called_out(api_as, staff, db):
    acm, yc = api_as("Assistant Commercial Manager"), api_as("Yard Coordinator")
    m = acm.post("/document-movements", json={
        "items": [{"name": "RC", "doc_number": "X1"}], "reason": "RTO", "receiver_id": staff["Yard Coordinator"].id,
        "sent_date": TODAY.isoformat(), "needs_return": True, "expected_return": TODAY.isoformat()}, expect=201)
    yc.put(f"/document-movements/{m['id']}/receive")
    db.rollback()
    row = db.get(models.DocumentMovement, m["id"])
    row.sent_date, row.expected_return = TODAY - timedelta(days=5), TODAY - timedelta(days=2)
    db.commit()
    s = _build(db)
    assert s["metrics"]["Documents late going back"] >= 1
    assert any(m["code"] in t and "2 days late" in t for t in _texts(s))
