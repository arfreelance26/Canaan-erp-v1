"""scripts/restore_lost_in_trip_repairs.py: an in-trip repair whose record was
removed (the old trip-sheet sync bug) is rebuilt from its request."""
import os
import sys
from datetime import date

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
import restore_lost_in_trip_repairs as R  # noqa: E402
from world import build_world  # noqa: E402


def test_check_then_apply(api, api_as, db):
    import models
    w = build_world(api)
    api.post(f"/trucks/{w.truck['id']}/odometer-correction", json={"odometer": 50_000, "reason": "pytest start"})
    api.patch(f"/trips/{w.trip['id']}/status", json={"status": "Started"})
    req = api_as("Maintenance").post("/maintenance-requests", params={"kind": "IN-TRIP REPAIR", "trip_id": w.trip["id"]},
                                     json={"truck_id": w.truck["id"], "date": date.today().isoformat(), "odometer": 49_500,
                                           "maintenance_type": "Brake job", "cost": 4000})
    # What the old bug did: the record went, the request stayed "Approved" with no record.
    rec = db.get(models.MaintenanceRecord, req["record_id"])
    db.delete(rec)
    db.commit()
    assert db.get(models.MaintenanceRequest, req["id"]).record_id is None

    rows = R.restore(db, apply=False)
    mine = [r for r in rows if r["request"] == req["id"]]
    assert mine and mine[0]["record"] is None and mine[0]["trip"] == w.trip["trip_id"]
    db.rollback()
    assert db.get(models.MaintenanceRequest, req["id"]).record_id is None          # check only: nothing saved

    mine = [r for r in R.restore(db, apply=True) if r["request"] == req["id"]]
    db.expire_all()
    new = db.get(models.MaintenanceRecord, mine[0]["record"])
    assert new.trip_id == w.trip["id"] and float(new.cost) == 4000 and new.maintenance_type == "Brake job"
    assert db.get(models.MaintenanceRequest, req["id"]).record_id == new.id
    assert not any(r["request"] == req["id"] for r in R.restore(db, apply=False))  # nothing more to do
