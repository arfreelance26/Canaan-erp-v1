"""The designed reports added 2026-12-09 (more_reports.py): each builds its
preview and its Excel, only for the roles that open its page."""
from datetime import date

import pytest

import models
from world import tag

KINDS = {
    "hub_assign": ("Maintenance", "Accounts"),
    "hub_active": ("Maintenance", "Accounts"),
    "hub_resolved": ("Maintenance", "Accounts"),
    "hub_intrip": ("Accounts", "Auditor"),
    "leave_requests": ("Auditor", None),
    "proof_documents": ("Accounts", "Maintenance"),
    "security_log": (None, "Accounts"),
    "usage": (None, "Accounts"),
    "facilities": ("Assistant Commercial Manager", "Accounts"),
}


@pytest.mark.parametrize("kind", list(KINDS))
def test_each_report_builds_for_its_roles(api, api_as, kind):
    allowed, refused = KINDS[kind]
    params = {"kind": kind, "from_date": "2020-01-01", "to_date": date.today().isoformat()}
    out = api.get("/exports/resource-report/preview", params=params)
    rep = out["report"]
    assert rep["kpis"] and rep["tables"] and out["sheets"]
    assert api.client.get("/exports/resource-report", params=params, headers=api.headers).status_code == 200
    if allowed:
        api_as(allowed).get("/exports/resource-report/preview", params=params)
    if refused:
        api_as(refused).get("/exports/resource-report/preview", params=params, expect=403)


def test_hub_reports_list_the_records(api, api_as, db, truck):
    cat = models.MaintenanceCategory(name=f"Pytest Rep Cat {tag()}")
    cat.repairs.append(models.MaintenanceCategoryRepair(name="Major"))
    db.add(cat)
    db.commit()
    mech = api_as("Maintenance")
    body = {"truck_id": truck.id, "odometer": 50_100, "maintenance_type": cat.name, "repair_type": "Major",
            "remarks": "Brakes", "lines": [{"repair_type": "Major", "quoted_cost": "5000"}]}
    try:
        job = mech.post("/maintenance-jobs", json=body, expect=201)

        def rows(kind):
            rep = api.get("/exports/resource-report/preview", params={"kind": kind, "search": job["code"]})["report"]
            return rep["tables"][0]["rows"]

        assert [r[0] for r in rows("hub_assign")] == [job["code"]]
        mech.put(f"/maintenance-jobs/{job['id']}/start")
        today = date.today().isoformat()
        mech.post(f"/maintenance-jobs/{job['id']}/logs", json={"log_date": today, "note": "Pads"}, expect=201)
        active = rows("hub_active")
        assert active[0][0]["v"] == job["code"] and active[0][7] == 1 and active[0][9]["v"] == "Yes"
        mech.post(f"/maintenance-jobs/{job['id']}/close", json={"end_date": today, "end_odometer": 50_200, "lines": [{"repair_type": "Major"}]})
        assert rows("hub_resolved")[0][8]["v"] == "Bill to enter"
        mech.post(f"/maintenance-jobs/{job['id']}/bill", json={"lines": [{"repair_type": "Major", "actual_cost": "5400"}]})
        r = rows("hub_resolved")[0]
        assert r[8]["v"] == "Ready to send" and r[6] == 5400 and r[7] == 400
    finally:
        db.rollback()
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(db.get(models.MaintenanceCategory, cat.id))
        db.commit()
