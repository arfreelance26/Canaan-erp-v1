"""End-to-end walk-through of maintenance: the Update Maintenance Record form →
Maintenance Approvals → the truck's record, scheduled jobs, edits / deletions,
re-verification, and In-Trip Repairs (No In-Trip Repair, Mark as Complete,
Verify / Send Back), trip sheets, and the reports. Each test is one story,
checked step by step with every role that touches it. Test database only."""
from datetime import date

import pytest

import models
from world import add_sheet, build_world, create_trip

TODAY = date.today().isoformat()
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 200
PDF = b"%PDF-1.4\n" + b"0" * 200
IN_TRIP = "IN-TRIP REPAIR"


@pytest.fixture()
def w(api):
    w = build_world(api)
    api.post(f"/trucks/{w.truck['id']}/odometer-correction", json={"odometer": 50_000, "reason": "pytest start"})
    return w


def body(w, **extra):
    return {"truck_id": w.truck["id"], "date": TODAY, "odometer": 49_500,
            "maintenance_type": "Brake job", "cost": 4000, **extra}


def records(api, w):
    return {str(r["id"]): r for r in api.get("/maintenance/records", params={"truck_id": w.truck["id"]})}


def cost_total(api, w):
    return float(api.get(f"/maintenance/trucks/{w.truck['id']}/cost-summary")["total"])


def started(api, w, trip=None):
    trip = trip or w.trip
    api.patch(f"/trips/{trip['id']}/status", json={"status": "Started"})
    return trip


def in_trip(user, w, trip=None, expect=None, **params):
    return user.post("/maintenance-requests", json=body(w), expect=expect,
                     params={"kind": IN_TRIP, "trip_id": (trip or w.trip)["id"], **params})


def status(api, trip):
    return api.get("/maintenance-requests/in-trip-status", params={"trip_ids": str(trip["id"])})[0]


# ── 1. Normal maintenance: submit → approve → on the record ─────────────────

def test_normal_request_life(api, api_as, w):
    mech, accounts, other = api_as("Maintenance"), api_as("Accounts"), api_as("Trip Sheet Register")
    before = cost_total(api, w)

    req = mech.post("/maintenance-requests", json=body(w), params={"kind": "NORMAL MAINTENANCE"})
    assert req["status"] == "Pending" and req["record_id"] is None and req["kind"] == "NORMAL MAINTENANCE"
    mech.post(f"/maintenance-requests/{req['id']}/proofs", files={"file": ("bill.jpg", JPEG, "image/jpeg")})
    mech.post(f"/maintenance-requests/{req['id']}/proofs", files={"file": ("bill.pdf", PDF, "application/pdf")})
    mech.post(f"/maintenance-requests/{req['id']}/proofs", files={"file": ("x.txt", b"hello", "text/plain")}, expect=415)

    # Seen by: approvers (all), the truck's pending list (anyone), the submitter (mine).
    assert req["id"] in [r["id"] for r in accounts.get("/maintenance-requests", params={"status": "Pending"})]
    assert req["id"] in [r["id"] for r in other.get("/maintenance-requests", params={"truck_id": w.truck["id"]})]
    assert req["id"] in [r["id"] for r in mech.get("/maintenance-requests/mine")]
    assert req["id"] not in [r["id"] for r in other.get("/maintenance-requests/mine")]
    # Not counted until approved.
    assert cost_total(api, w) == before
    assert not any(r["maintenance_type"] == "Brake job" for r in records(api, w).values())

    # Only Admin / Accounts decide.
    mech.put(f"/maintenance-requests/{req['id']}/approve", expect=403)
    other.put(f"/maintenance-requests/{req['id']}/approve", expect=403)
    out = accounts.put(f"/maintenance-requests/{req['id']}/approve")
    assert out["status"] == "Approved" and out["record_id"] and out["decided_by_name"]
    accounts.put(f"/maintenance-requests/{req['id']}/approve", expect=409)          # twice
    accounts.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "late"}, expect=409)

    rec = records(api, w)[str(out["record_id"])]
    assert rec["in_trip"] is False and rec["cost"] in (4000, "4000.00", 4000.0)
    assert len(api.get(f"/maintenance/records/{out['record_id']}/proofs")) == 2      # files moved onto it
    assert cost_total(api, w) == before + 4000
    # A decided request takes no more files.
    mech.post(f"/maintenance-requests/{req['id']}/proofs", files={"file": ("b.jpg", JPEG, "image/jpeg")}, expect=409)


def test_normal_request_checks(api, api_as, w):
    mech = api_as("Maintenance")
    mech.post("/maintenance-requests", json=body(w, cost=None), expect=400)            # cost needed
    mech.post("/maintenance-requests", json=body(w), params={"kind": "SOMETHING"}, expect=400)


def test_blank_maintenance_type_refused(api_as, w):
    mech = api_as("Maintenance")
    mech.post("/maintenance-requests", json=body(w, maintenance_type=""), expect=400)
    mech.post("/maintenance-requests", json=body(w, maintenance_type="   "), expect=400)
    b = body(w, maintenance_type=""); b.pop("cost")
    mech.post("/maintenance-requests", json=b, params={"schedule": True}, expect=400)


# ── 2. Reject → fix → resubmit → approve ────────────────────────────────────

def test_reject_and_resubmit(api, api_as, w):
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    req = mech.post("/maintenance-requests", json=body(w))
    mech.post(f"/maintenance-requests/{req['id']}/proofs", files={"file": ("bill.jpg", JPEG, "image/jpeg")})
    accounts.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": ""}, expect=(400, 422))   # reason needed
    out = accounts.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "Cost doesn't match"})
    assert out["status"] == "Rejected" and out["reject_reason"] == "Cost doesn't match"
    assert api.get(f"/maintenance-requests/{req['id']}/proofs") == []                  # files dropped
    mine = {r["id"]: r for r in mech.get("/maintenance-requests/mine")}
    assert mine[req["id"]]["status"] == "Rejected"

    # Only the sender (or Admin) may fix it.
    accounts.put(f"/maintenance-requests/{req['id']}/resubmit", json=body(w), expect=403)
    api_as("Trip Sheet Register").put(f"/maintenance-requests/{req['id']}/resubmit", json=body(w), expect=403)
    again = mech.put(f"/maintenance-requests/{req['id']}/resubmit", json=body(w, cost=4200))
    assert again["status"] == "Pending" and again["resubmit_count"] == 1
    assert again["previous_reject_reason"] == "Cost doesn't match"
    mech.put(f"/maintenance-requests/{req['id']}/resubmit", json=body(w), expect=409)  # not rejected now

    # Rejected again → Admin fixes it for them.
    accounts.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "Wrong date"})
    by_admin = api.put(f"/maintenance-requests/{req['id']}/resubmit", json=body(w, cost=4300))
    assert by_admin["status"] == "Pending" and by_admin["resubmit_count"] == 2
    assert by_admin["submitted_by_name"] == req["submitted_by_name"]                   # still theirs
    out = api.put(f"/maintenance-requests/{req['id']}/approve")
    assert float(records(api, w)[str(out["record_id"])]["cost"]) == 4300


# ── 3. Scheduled jobs (cost not known yet) ──────────────────────────────────

def test_scheduled_job(api, api_as, w):
    mech, other = api_as("Maintenance"), api_as("Trip Sheet Register")
    b = body(w); b.pop("cost")
    job = mech.post("/maintenance-requests", json=b, params={"schedule": True})
    assert job["status"] == "Scheduled"
    assert job["id"] in [r["id"] for r in api.get("/maintenance-requests/scheduled", params={"truck_id": w.truck["id"]})]
    assert job["id"] not in [r["id"] for r in api.get("/maintenance-requests")]        # not up for approval
    other.put(f"/maintenance-requests/{job['id']}/costs", json=body(w), expect=403)
    mech.put(f"/maintenance-requests/{job['id']}/costs", json=b, expect=400)           # cost still missing
    priced = mech.put(f"/maintenance-requests/{job['id']}/costs", json=body(w))
    assert priced["status"] == "Pending"
    api.put(f"/maintenance-requests/{job['id']}/approve")

    job2 = mech.post("/maintenance-requests", json=b, params={"schedule": True})
    other.delete(f"/maintenance-requests/{job2['id']}/scheduled", expect=403)
    api.delete(f"/maintenance-requests/{job2['id']}/scheduled")
    assert job2["id"] not in [r["id"] for r in api.get("/maintenance-requests/scheduled")]


# ── 4. Editing / deleting a record ──────────────────────────────────────────

def test_edit_and_delete_record(api, api_as, w):
    mech = api_as("Maintenance")
    req = mech.post("/maintenance-requests", json=body(w))
    rid = api.put(f"/maintenance-requests/{req['id']}/approve")["record_id"]

    mech.put(f"/maintenance/records/{rid}", json={"odometer": 49_000}, expect=403)     # non-admin → request
    edit = mech.post("/edit-approvals", json={
        "resource_type": "MaintenanceRecord", "resource_id": rid, "resource_name": "pytest",
        "action": "Edit", "reason": "typo", "proposed_changes": {"odometer": 49_100}})
    api.patch(f"/edit-approvals/{edit['id']}/approve")
    assert records(api, w)[str(rid)]["odometer"] == 49_100
    assert api.put(f"/maintenance/records/{rid}", json={"odometer": 49_200})["odometer"] == 49_200   # Admin direct

    mech.delete(f"/maintenance/records/{rid}", expect=403)
    dele = mech.post("/deletion-approvals", json={
        "resource_type": "MaintenanceRecord", "resource_id": rid, "resource_name": "pytest", "reason": "Duplicate"})
    api.put(f"/deletion-approvals/{dele['id']}/approve", json={})
    assert str(rid) not in records(api, w)


# ── 5. In-trip repair: straight onto the record ─────────────────────────────

def test_in_trip_repair_recorded_straight_away(api, api_as, w):
    mech = api_as("Maintenance")
    started(api, w)
    before = cost_total(api, w)
    assert status(api, w.trip)["status"] == "unchecked"

    req = in_trip(mech, w)
    assert req["status"] == "Approved" and req["record_id"] and req["kind"] == IN_TRIP
    assert req["decided_by_name"] == "Auto-approved · In-Trip Repair"
    mech.post(f"/maintenance-requests/{req['id']}/proofs", files={"file": ("bill.jpg", JPEG, "image/jpeg")})
    assert len(api.get(f"/maintenance/records/{req['record_id']}/proofs")) == 1        # onto the record
    rec = records(api, w)[str(req["record_id"])]
    assert rec["in_trip"] is True and rec["trip_id_str"] == w.trip["trip_id"]
    assert rec["trip_origin"] and rec["trip_destination"] and rec["trip_status"] == "Started"
    assert cost_total(api, w) == before + 4000                                          # counts now
    st = status(api, w.trip)
    assert st["status"] == "repairs" and st["repair_count"] == 1
    # Not a pending approval; no single notice until the trip is marked complete.
    assert req["id"] not in [r["id"] for r in api.get("/maintenance-requests", params={"status": "Pending"})]
    assert not [s for s in api.get("/maintenance-requests/in-trip-sets") if s["trip_id"] == w.trip["id"]]


def test_in_trip_trip_checks(api, api_as, w, db):
    mech = api_as("Maintenance")
    in_trip(mech, w, expect=400)                                                        # trip still Assigned
    mech.post("/maintenance-requests", json=body(w), params={"kind": IN_TRIP}, expect=400)   # no trip
    other = create_trip(api, w, vehicle_id=w.truck2["truck_id"], driver_id=w.driver2["driver_id"])
    started(api, w, other)
    in_trip(mech, w, other, expect=400)                                                 # another truck's
    started(api, w)
    db.rollback()
    t = db.get(models.Trip, w.trip["id"]); t.verification_status = "verified"; db.commit()
    in_trip(mech, w, expect=400)                                                        # verified
    t = db.get(models.Trip, w.trip["id"]); t.verification_status = "pending"; db.commit()
    in_trip(mech, w)                                                                    # fine again
    mech.post("/maintenance-requests", json=body(w), params={"kind": IN_TRIP, "trip_id": 999_999_999}, expect=404)


def test_in_trip_completed_trip_is_allowed(api, api_as, w):
    started(api, w)
    api.patch(f"/trips/{w.trip['id']}/status", json={"status": "Completed"})
    assert in_trip(api_as("Maintenance"), w)["status"] == "Approved"


# ── 6. No In-Trip Repair ────────────────────────────────────────────────────

def test_no_in_trip_repair_mark(api, api_as, w):
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    started(api, w)
    url = f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-repair"
    accounts.put(url, expect=403)
    api_as("Trip Sheet Register").put(url, expect=403)
    out = mech.put(url)
    assert out["status"] == "none" and out["marked_by"]
    mech.delete(url)
    assert status(api, w.trip)["status"] == "unchecked"
    api.put(url)                                                                        # Admin too
    in_trip(mech, w)                                                                    # a repair clears it
    st = status(api, w.trip)
    assert st["status"] == "repairs" and st["marked_by"] is None
    mech.put(url, expect=409)


# ── 7. Mark as Complete → Verify / Send Back ────────────────────────────────

def test_set_send_back_then_verify(api, api_as, w):
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    started(api, w)
    complete = f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete"
    mech.put(complete, expect=400)                                                      # no repairs yet
    r1, r2 = in_trip(mech, w), in_trip(mech, w)
    accounts.put(complete, expect=403)
    assert mech.put(complete)["status"] == "complete"
    in_trip(mech, w, expect=409)                                                        # closed for new ones
    mech.delete(complete)                                                               # undo
    in_trip(mech, w)                                                                    # open again → 3
    mech.put(complete)

    sets = {s["trip_id"]: s for s in accounts.get("/maintenance-requests/in-trip-sets")}
    s = sets[w.trip["id"]]
    assert s["repair_count"] == 3 and s["total_cost"] == 12000 and len(s["repairs"]) == 3
    mech.get("/maintenance-requests/in-trip-sets", expect=403)

    # Send back with a reason; repairs stay recorded; more can be added.
    accounts.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-return", json={"reason": ""}, expect=(400, 422))
    back = accounts.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-return", json={"reason": "Bill missing"})
    assert back["status"] == "returned" and back["return_reason"] == "Bill missing"
    assert str(r1["record_id"]) in records(api, w)
    in_trip(mech, w)

    # Reject one repair of the set → off the record; the set carries on.
    out = accounts.put(f"/maintenance-requests/{r2['id']}/reject", json={"reason": "Duplicate"})
    assert out["status"] == "Rejected" and out["record_id"] is None
    assert str(r2["record_id"]) not in records(api, w)
    mech.put(complete)
    assert status(api, w.trip)["repair_count"] == 3

    api.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-verify")
    st = status(api, w.trip)
    assert st["status"] == "verified" and st["decided_by"]
    api.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-verify", expect=409)
    mech.delete(complete, expect=409)
    in_trip(mech, w, expect=409)
    assert w.trip["id"] not in [s["trip_id"] for s in api.get("/maintenance-requests/in-trip-sets")]


def test_set_blocked_while_a_repair_waits_for_cost(api, api_as, w):
    mech = api_as("Maintenance")
    started(api, w)
    b = body(w); b.pop("cost")
    job = mech.post("/maintenance-requests", json=b, params={"kind": IN_TRIP, "trip_id": w.trip["id"], "schedule": True})
    assert job["status"] == "Scheduled" and status(api, w.trip)["repair_count"] == 1
    mech.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete", expect=400)
    priced = mech.put(f"/maintenance-requests/{job['id']}/costs", json=body(w))
    assert priced["status"] == "Approved" and priced["record_id"]                       # recorded once priced
    assert mech.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete")["status"] == "complete"


def test_in_trip_reject_and_resubmit(api, api_as, w):
    mech = api_as("Maintenance")
    started(api, w)
    req = in_trip(mech, w)
    api.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "Wrong amount"})
    assert status(api, w.trip)["status"] == "unchecked"
    again = mech.put(f"/maintenance-requests/{req['id']}/resubmit", json=body(w, cost=3500))
    assert again["status"] == "Approved" and again["record_id"]                         # recorded again
    assert float(records(api, w)[str(again["record_id"])]["cost"]) == 3500
    # Resubmitting into a trip already marked complete is refused.
    api.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "Again"})
    in_trip(mech, w)
    mech.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete")
    mech.put(f"/maintenance-requests/{req['id']}/resubmit", json=body(w), expect=409)


# ── 8. Trip sheet: old "Major Repairs" stay put on re-save ──────────────────

def test_trip_sheet_resave_keeps_repairs(api, api_as, w, db):
    trip = w.trip
    api.patch(f"/trips/{trip['id']}/status", json={"status": "Completed"})
    api.post(f"/trips/{trip['id']}/close", json={
        "trip_completed_date": TODAY, "hire_amount": 12000, "billing_amount": 12000,
        "payment_type": "Credit", "closure_remarks": "pytest"})
    sheet_body = {"trip_sheet_no": f"TS-{trip['trip_id']}", "trip_sheet_date": TODAY, "start_km": 1000,
                  "end_km": 1040, "hire_amount": 12000, "km_basis": "two_way",
                  "major_repairs": [{"name": "Clutch plate", "cost": 2500, "date": TODAY, "odometer": 1040}]}
    api.post(f"/trips/{trip['id']}/sheet", json=sheet_body)
    reqs = [r for r in api.get("/maintenance-requests") if r["trip_id"] == trip["id"]]
    assert len(reqs) == 1 and reqs[0]["source"] == "Trip Sheet"
    api.put(f"/maintenance-requests/{reqs[0]['id']}/approve")
    # The sheet dialog now sends the loaded repairs back unchanged.
    api.post(f"/trips/{trip['id']}/sheet", json=sheet_body)
    reqs = [r for r in api.get("/maintenance-requests") if r["trip_id"] == trip["id"]]
    assert len(reqs) == 1 and reqs[0]["status"] == "Approved" and str(reqs[0]["record_id"]) in records(api, w)
    # A new sheet with none touches nothing.
    st = status(api, trip)
    assert st["status"] == "unchecked"          # trip-sheet repairs aren't in-trip repairs


# ── 9. Reports ──────────────────────────────────────────────────────────────

def test_reports(api, api_as, w):
    mech = api_as("Maintenance")
    normal = mech.post("/maintenance-requests", json=body(w))
    api.put(f"/maintenance-requests/{normal['id']}/approve")
    started(api, w)
    in_trip(mech, w)
    mech.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete")
    pending = mech.post("/maintenance-requests", json=body(w, maintenance_type="Oil change"))

    def maint(**p):
        return api.get("/exports/maintenance-report/preview", params={"truck_id": w.truck["id"], **p})

    assert maint()["report"]["totals"]["records"] == 2
    assert maint(kind="maintenance")["report"]["totals"]["records"] == 1
    assert maint(kind="in-trip")["report"]["totals"]["records"] == 1
    assert maint(kind="in-trip", trip_id=w.trip["id"])["report"]["totals"]["records"] == 1
    assert maint(kind="in-trip", trip_no=w.trip["trip_id"])["report"]["totals"]["records"] == 1
    assert maint(kind="maintenance")["report"]["totals"]["pending"] == 1                # the waiting one
    assert maint(kind="in-trip")["report"]["totals"]["pending"] == 0
    for p in ({}, {"kind": "maintenance"}, {"kind": "in-trip", "trip_id": w.trip["id"]}):
        res = api.get("/exports/maintenance-report", params={"truck_id": w.truck["id"], **p})
        assert res.headers["content-type"].startswith("application/vnd.openxmlformats")

    rep = api.get("/exports/approvals-report/preview",
                  params={"kind": "maintenance", "search": w.truck["registration_number"]})["report"]
    groups = {g["key"]: g for g in rep["groups"]}
    assert {"Pending", "Approved", "In-Trip Repair Sets"} <= set(groups)
    assert any(r["source"].startswith("In-Trip Repair ·") for r in groups["Approved"]["rows"])
    assert any(r["source"] == "Maintenance form" for r in groups["Approved"]["rows"])
    assert groups["In-Trip Repair Sets"]["rows"][0]["status"] == "Waiting for verification"
    assert pending["id"]
    res = api.get("/exports/approvals-report", params={"kind": "maintenance"})
    assert res.headers["content-type"].startswith("application/vnd.openxmlformats")
