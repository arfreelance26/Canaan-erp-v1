"""Maintenance Hub, end to end (2026-12-09): every page's buttons in the order
people press them, as the roles that press them, and what each step hands to
the next page — Assign → Active → Resolved → Maintenance Approvals →
Maintenance History / P&L; and In Trip Maintenance → Approvals / Trip
Reconciliation / Trip Verification. Throwaway trucks and trips only."""
from datetime import timedelta

import models
from activity_tracker import today_ist
from world import add_sheet, complete_and_close, create_driver, create_trip, create_truck, tag


def _category(db, repairs):
    cat = models.MaintenanceCategory(name=f"Pytest Hub Cat {tag()}")
    for r in repairs:
        cat.repairs.append(models.MaintenanceCategoryRepair(name=r))
    db.add(cat)
    db.commit()
    db.refresh(cat)
    return cat


def _cost(api, truck_db_id):
    """What P&L and the running cost read for this truck (Full Status)."""
    return float(api.get(f"/maintenance/trucks/{truck_db_id}/cost-summary")["total"])


def _job(api, job_id, status):
    return next((j for j in api.get(f"/maintenance-jobs?status={status}") if j["id"] == job_id), None)


def test_major_maintenance_from_assign_to_history(api, api_as, db, truck):
    today = today_ist()
    mech, acc, fleet = api_as("Maintenance"), api_as("Accounts"), api_as("Commercial Manager")
    cat = _category(db, ["Brake Pads", "Clutch Plate", "Paint"])
    try:
        cost_before = _cost(api, truck.id)
        body = {"truck_id": truck.id, "odometer": 50_100, "maintenance_type": cat.name,
                "repair_type": "Brake Pads, Clutch Plate, Paint", "remarks": "Brakes squeal", "lines": [
                    {"repair_type": "Brake Pads", "quoted_cost": "4000", "maintenance_location": "Canaan Yard",
                     "maintenance_by_type": "Individual", "maintenance_by": "Ravi"},
                    {"repair_type": "Clutch Plate", "quoted_cost": "9000", "maintenance_location": "Canaan Yard",
                     "maintenance_by_type": "Individual", "maintenance_by": "Ravi"},
                    {"repair_type": "Paint", "quoted_cost": "3000"}]}

        # ── Assign Maintenance ──────────────────────────────────────────────
        for role in (acc, fleet):
            role.post("/maintenance-jobs", json=body, expect=403)            # only Maintenance / Admin assign
        job = mech.post("/maintenance-jobs", json=body, expect=201)
        assert job["status"] == "Assigned" and job["code"].startswith("MNT-") and job["quoted_total"] == 16000
        assert _job(api, job["id"], "Assigned") and not _job(api, job["id"], "Active")
        edited = mech.put(f"/maintenance-jobs/{job['id']}", json={**body, "remarks": "Brakes squeal, clutch slips"})
        assert edited["code"] == job["code"]
        spare = mech.post("/maintenance-jobs", json=body, expect=201)        # assigned by mistake: deleted
        mech.delete(f"/maintenance-jobs/{spare['id']}", expect=204)
        assert not _job(api, spare["id"], "Assigned")
        acc.put(f"/maintenance-jobs/{job['id']}/start", expect=403)
        mech.put(f"/maintenance-jobs/{job['id']}/start")

        # ── Active Maintenance ─────────────────────────────────────────────
        row = _job(api, job["id"], "Active")
        assert row and not _job(api, job["id"], "Assigned") and row["today_note"] is None
        close_url = f"/maintenance-jobs/{job['id']}/close"
        close = {"end_date": today.isoformat(), "end_odometer": 50_180, "closing_remark": "Road tested", "lines": [
            {"repair_type": "Brake Pads"}, {"repair_type": "Clutch Plate"}, {"repair_type": "Paint", "not_done": True}]}
        mech.post(close_url, json=close, expect=409)                         # today's note missing
        mech.post(f"/maintenance-jobs/{job['id']}/logs", json={"log_date": today.isoformat(), "note": "Pads fitted"}, expect=201)
        assert _job(api, job["id"], "Active")["today_note"] == "Pads fitted"
        acc.post(close_url, json=close, expect=403)
        closed = mech.post(close_url, json=close)

        # ── Resolved Maintenance: waiting for the bill, then billed ────────
        assert closed["status"] == "Resolved" and closed["bill_pending"] and closed["actual_total"] is None
        assert not _job(api, job["id"], "Active") and _job(api, job["id"], "Resolved")["bill_pending"]
        base = f"/maintenance-jobs/{job['id']}"
        mech.post(f"{base}/send-for-approval", expect=409)                   # bill first
        bill = {"lines": [
            {"repair_type": "Brake Pads", "actual_cost": "4200", "maintenance_by_type": "Individual", "maintenance_by": "Ravi",
             "invoice_number": "INV-1"},
            {"repair_type": "Clutch Plate", "actual_cost": "11000", "over_reason": "Flywheel skimmed too",
             "maintenance_by_type": "Individual", "maintenance_by": "Ravi", "invoice_number": "INV-1"}]}
        mech.post(f"{base}/bill", json={"lines": [bill["lines"][0], {**bill["lines"][1], "over_reason": ""}]}, expect=422)
        billed = mech.post(f"{base}/bill", json=bill)
        assert not billed["bill_pending"] and billed["actual_total"] == 15200
        assert _cost(api, truck.id) == cost_before                          # nothing counted yet
        mech.post(f"{base}/send-for-approval")
        sent = _job(api, job["id"], "Resolved")
        assert sent["request_status"] == "Pending"

        # ── Maintenance Approvals: rejected ────────────────────────────────
        pending = [r for r in acc.get("/maintenance-requests", params={"status": "Pending"}) if r["id"] == sent["request_id"]]
        assert pending and pending[0]["kind"] != "IN-TRIP REPAIR" and pending[0]["source"] == "Maintenance Hub"
        assert acc.get(f"/maintenance-jobs/by-request/{sent['request_id']}")["code"] == job["code"]   # View Maintenance Record
        mech.put(f"/maintenance-requests/{sent['request_id']}/reject", json={"reason": "x"}, expect=403)
        acc.put(f"/maintenance-requests/{sent['request_id']}/reject", json={"reason": "Clutch bill missing"})
        assert _cost(api, truck.id) == cost_before
        rejected = _job(api, job["id"], "Resolved")
        assert rejected["request_status"] == "Rejected"                     # Resolved → Rejected tab

        # My Requests can't resend it: it's fixed here, on Resolved Maintenance.
        mech.put(f"/maintenance-requests/{sent['request_id']}/resubmit", json={
            "truck_id": truck.id, "date": today.isoformat(), "odometer": 50_100, "maintenance_type": cat.name, "cost": 1},
            expect=409)
        # Reopen → Active again; today's note is already in, so it closes straight away.
        acc.post(f"{base}/reopen", expect=403)
        mech.post(f"{base}/reopen")
        again = _job(api, job["id"], "Active")
        assert again and again["reopened_by"] and again["missing_days"] == []
        reclosed = mech.post(close_url, json={**close, "closing_remark": "Road tested again"})
        assert reclosed["bill_pending"]
        assert {l["repair_type"]: l["actual_cost"] for l in reclosed["lines"]}["Clutch Plate"] == 11000   # bill kept
        mech.post(f"{base}/bill", json=bill)
        resent = mech.post(f"{base}/send-for-approval")
        assert resent["request_id"] != sent["request_id"]

        # ── Approved → Maintenance History and P&L ─────────────────────────
        acc.put(f"/maintenance-requests/{resent['request_id']}/approve", json={})
        done = _job(api, job["id"], "Resolved")
        assert done["request_status"] == "Approved"
        mech.post(f"{base}/reopen", expect=409)                              # approved: locked
        mech.post(f"{base}/bill", json=bill, expect=409)
        assert _cost(api, truck.id) == cost_before + 15200                  # counted once, actual costs
        recs = [r for r in api.get("/maintenance/records", params={"truck_id": truck.id}) if r.get("source") == "Maintenance Hub"]
        assert len(recs) == 1, recs
        rec = recs[0]
        assert float(rec["cost"]) == 15200 and rec["maintenance_end_date"] == today.isoformat()
        assert mech.get(f"/maintenance-jobs/by-record/{rec['id']}")["code"] == job["code"]
        # Maintenance History is read-only except for Admin.
        mech.delete(f"/maintenance/records/{rec['id']}", expect=403)
        acc.delete(f"/maintenance/records/{rec['id']}", expect=403)
    finally:
        db.rollback()
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.query(models.MaintenanceRequest).filter(models.MaintenanceRequest.truck_id == truck.id).delete()
        db.query(models.MaintenanceRecord).filter(models.MaintenanceRecord.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def _road_trip(api, world):
    """A trip on its own truck and driver; returns (trip, truck)."""
    truck, driver = create_truck(api), create_driver(api)
    api.post("/drivers/assignments", json={"driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"]})
    api.post(f"/trucks/{truck['id']}/odometer-correction", json={"odometer": 50_000, "reason": "pytest start"})
    return create_trip(api, world, driver_id=driver["driver_id"], vehicle_id=truck["truck_id"]), truck


def _state(api, trip):
    return api.get("/maintenance-requests/in-trip-status", params={"trip_ids": trip["id"]})[0]


def _expense(trip, truck, cost):
    return {"truck_id": truck["id"], "date": today_ist().isoformat(), "odometer": 50_050,
            "maintenance_type": "Puncture", "cost": cost}


def _receive_sheet(api, api_as, trip):
    complete_and_close(api, trip)
    add_sheet(api, trip)
    api.post(f"/trips/{trip['id']}/collect-sheet", json={"collected": True})
    api_as("Trip Sheet Register").post(f"/trips/{trip['id']}/receive-sheet")


def test_in_trip_expenses_from_entry_to_verification(api, api_as, world):
    mech, acc = api_as("Maintenance"), api_as("Accounts")
    in_trip = {"kind": "IN-TRIP REPAIR"}

    # ── Trip 1: entered on the road, sent back, fixed, verified ─────────────
    trip, truck = _road_trip(api, world)
    assert _state(api, trip)["status"] == "unchecked"                      # Pending tab (Assigned counts)
    acc.post("/maintenance-requests", json=_expense(trip, truck, 1800),
             params={**in_trip, "trip_id": trip["id"], "complete": True}, expect=403)
    req = mech.post("/maintenance-requests", json=_expense(trip, truck, 1800),
                    params={**in_trip, "trip_id": trip["id"], "complete": True})
    assert req["status"] == "Approved" and req["trip_in_trip_state"] == "complete"     # Sent for Verification
    assert _cost(api, truck["id"]) == 1800                               # on the truck's record straight away
    listed = [r for r in acc.get("/maintenance-requests", params=in_trip) if r["trip_id"] == trip["id"]]
    assert [r["trip_in_trip_state"] for r in listed] == ["complete"]    # Approvals → In-Trip → Pending
    assert trip["id"] in [s["trip_id"] for s in acc.get("/maintenance-requests/in-trip-sets")]
    mech.put(f"/maintenance-requests/trips/{trip['id']}/in-trip-return", json={"reason": "x"}, expect=403)
    acc.put(f"/maintenance-requests/trips/{trip['id']}/in-trip-return", json={"reason": "Bill says 1,500"})
    assert _state(api, trip)["status"] == "returned"                     # In Trip → Rejected tab
    acc.post(f"/maintenance-requests/trips/{trip['id']}/in-trip-fix", json=_expense(trip, truck, 1500), expect=403)
    mech.post(f"/maintenance-requests/trips/{trip['id']}/in-trip-fix", json=_expense(trip, truck, 1500))
    st = _state(api, trip)
    assert st["status"] == "complete" and st["repair_count"] == 1 and st["resent"]
    assert _cost(api, truck["id"]) == 1500                               # replaced, not added
    old = listed[0]["id"]                                                # replaced: can't come back via My Requests
    mech.put(f"/maintenance-requests/{old}/resubmit", json=_expense(trip, truck, 1800), expect=409)
    acc.put(f"/maintenance-requests/trips/{trip['id']}/in-trip-verify")
    assert _state(api, trip)["status"] == "verified"                     # Approved tab
    mech.post(f"/maintenance-requests/trips/{trip['id']}/in-trip-fix", json=_expense(trip, truck, 1), expect=409)
    # Sheet Received after verification changes nothing; Trip Verification isn't held up.
    _receive_sheet(api, api_as, trip)
    assert _state(api, trip)["status"] == "verified"
    api.post(f"/trips/{trip['id']}/verify", json={})

    # ── Trip 2: skipped by Maintenance → sent automatically at Sheet Received ─
    trip2, truck2 = _road_trip(api, world)
    _receive_sheet(api, api_as, trip2)
    st = _state(api, trip2)
    assert st["status"] == "complete" and st["no_expenses"] and st["completed_by"].startswith("Auto")
    sets = {s["trip_id"]: s for s in acc.get("/maintenance-requests/in-trip-sets")}
    assert sets[trip2["id"]]["no_expenses"] and sets[trip2["id"]]["repair_count"] == 0   # Approvals → no-expense card
    api.post(f"/trips/{trip2['id']}/verify", json={}, expect=409)        # the in-trip answer must be ticked
    api.post(f"/trips/{trip2['id']}/verify", json={"in_trip_ok": True})
    assert _state(api, trip2)["status"] == "verified"
    assert _cost(api, truck2["id"]) == 0

    # ── Trip 3: "No In-Trip Expenses", sent back, then entered properly ─────
    trip3, truck3 = _road_trip(api, world)
    none_url = f"/maintenance-requests/trips/{trip3['id']}/no-in-trip-expenses"
    acc.put(none_url, expect=403)
    assert mech.put(none_url)["no_expenses"]
    mech.put(none_url, expect=409)                                       # already sent
    returned = {s["trip_id"] for s in acc.get("/maintenance-requests/in-trip-sets", params={"state": "returned"})}
    assert trip3["id"] not in returned
    acc.put(f"/maintenance-requests/trips/{trip3['id']}/in-trip-return", json={"reason": "Driver paid for a tyre"})
    assert trip3["id"] in {s["trip_id"] for s in acc.get("/maintenance-requests/in-trip-sets", params={"state": "returned"})}
    assert trip3["id"] in {s["trip_id"] for s in mech.get("/maintenance-requests/in-trip-returned")}  # the bell
    mech.post(f"/maintenance-requests/trips/{trip3['id']}/in-trip-fix", json=_expense(trip3, truck3, 6500))
    st = _state(api, trip3)
    assert st["status"] == "complete" and st["repair_count"] == 1 and not st["no_expenses"]
    assert _cost(api, truck3["id"]) == 6500
    acc.put(f"/maintenance-requests/trips/{trip3['id']}/in-trip-verify")
    assert _state(api, trip3)["status"] == "verified"

    # ── Trip 4: sent back after "no expenses", and really there were none ───
    trip4, _ = _road_trip(api, world)
    mech.put(f"/maintenance-requests/trips/{trip4['id']}/no-in-trip-expenses")
    acc.put(f"/maintenance-requests/trips/{trip4['id']}/in-trip-return", json={"reason": "Please check"})
    assert mech.put(f"/maintenance-requests/trips/{trip4['id']}/no-in-trip-expenses")["status"] == "complete"


def test_a_cancelled_trip_keeps_its_in_trip_expenses(api, api_as, world):
    """The money was spent: a trip cancelled after its in-trip expenses were
    entered still has them verified (tagged "Cancelled trip"). Nothing entered:
    the cancelled trip just drops out."""
    mech, acc = api_as("Maintenance"), api_as("Accounts")
    in_trip = {"kind": "IN-TRIP REPAIR"}
    trip, truck = _road_trip(api, world)
    mech.post("/maintenance-requests", json=_expense(trip, truck, 2200), params={**in_trip, "trip_id": trip["id"]})
    api.patch(f"/trips/{trip['id']}/status", json={"status": "Cancelled"})
    st = _state(api, trip)
    assert st["status"] == "complete" and st["trip_cancelled"] and st["completed_by"] == "Auto · Trip Cancelled"
    assert _cost(api, truck["id"]) == 2200
    row = next(r for r in acc.get("/maintenance-requests", params=in_trip) if r["trip_id"] == trip["id"])
    assert row["trip_cancelled"] and row["trip_in_trip_state"] == "complete"      # Approvals → Pending, tagged
    assert next(s for s in acc.get("/maintenance-requests/in-trip-sets") if s["trip_id"] == trip["id"])["trip_cancelled"]
    acc.put(f"/maintenance-requests/trips/{trip['id']}/in-trip-return", json={"reason": "It was 2,000"})
    mech.post(f"/maintenance-requests/trips/{trip['id']}/in-trip-fix", json=_expense(trip, truck, 2000))
    assert _cost(api, truck["id"]) == 2000
    acc.put(f"/maintenance-requests/trips/{trip['id']}/in-trip-verify")
    assert _state(api, trip)["status"] == "verified"
    mech.post("/maintenance-requests", json=_expense(trip, truck, 1), params={**in_trip, "trip_id": trip["id"]}, expect=400)

    empty, _ = _road_trip(api, world)
    api.patch(f"/trips/{empty['id']}/status", json={"status": "Cancelled"})
    st = _state(api, empty)
    assert st["status"] == "unchecked" and st["trip_cancelled"]
    mech.put(f"/maintenance-requests/trips/{empty['id']}/no-in-trip-expenses", expect=400)


def test_a_repair_missed_at_close_is_added_with_the_bill(api, api_as, db, truck):
    """Enter Bill Details: the bill shows a repair nobody listed at close — it's
    added there (any Maintenance Type, with its cost), no Reopen needed."""
    today = today_ist()
    mech = api_as("Maintenance")
    cat, elec = _category(db, ["Brake Pads", "Paint"]), _category(db, ["Wiring", "Battery"])
    try:
        job = mech.post("/maintenance-jobs", json={
            "truck_id": truck.id, "odometer": 50_100, "maintenance_type": cat.name, "repair_type": "Brake Pads, Paint",
            "remarks": "x", "lines": [{"repair_type": "Brake Pads", "quoted_cost": "4000"}, {"repair_type": "Paint"}]}, expect=201)
        base = f"/maintenance-jobs/{job['id']}"
        mech.put(f"{base}/start")
        mech.post(f"{base}/logs", json={"log_date": today.isoformat(), "note": "x"}, expect=201)
        mech.post(f"{base}/close", json={"end_date": today.isoformat(), "end_odometer": 50_150, "lines": [
            {"repair_type": "Brake Pads"}, {"repair_type": "Paint", "not_done": True}]})
        pads = {"repair_type": "Brake Pads", "actual_cost": "4100"}
        wiring = {"repair_type": "Wiring", "added_at_bill": True, "maintenance_type": elec.name, "actual_cost": "850",
                  "maintenance_by_type": "Individual", "maintenance_by": "Mani", "invoice_number": "INV-7"}
        bill = lambda *lines: {"lines": [pads, *lines]}
        mech.post(f"{base}/bill", json=bill({**wiring, "maintenance_type": None}), expect=422)           # its type
        mech.post(f"{base}/bill", json=bill({**wiring, "maintenance_type": cat.name}), expect=422)       # not under it
        mech.post(f"{base}/bill", json=bill({**wiring, "repair_type": "Paint", "maintenance_type": cat.name}), expect=422)  # not done
        mech.post(f"{base}/bill", json=bill({**wiring, "repair_type": "Brake Pads", "maintenance_type": cat.name}), expect=422)
        mech.post(f"{base}/bill", json=bill({**wiring, "actual_cost": ""}), expect=422)                  # its cost
        out = mech.post(f"{base}/bill", json=bill(wiring))
        line = next(l for l in out["lines"] if l["repair_type"] == "Wiring")
        assert line["added_at_bill"] and line["added_at_close"] and line["maintenance_type"] == elec.name
        assert line["actual_cost"] == 850 and line["maintenance_by"] == "Mani" and out["actual_total"] == 4950
        # Entered again without it: it goes; and back again.
        assert [l["repair_type"] for l in mech.post(f"{base}/bill", json=bill())["lines"]] == ["Brake Pads", "Paint"]
        mech.post(f"{base}/bill", json=bill(wiring))
        sent = mech.post(f"{base}/send-for-approval")
        api.put(f"/maintenance-requests/{sent['request_id']}/approve", json={})
        db.commit()
        rec = db.get(models.MaintenanceRecord, db.get(models.MaintenanceRequest, sent["request_id"]).record_id)
        assert float(rec.cost) == 4950
        assert {i.repair_type: i.maintenance_type for i in rec.items} == {"Brake Pads": None, "Wiring": elec.name}
    finally:
        db.rollback()
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.query(models.MaintenanceRequest).filter(models.MaintenanceRequest.truck_id == truck.id).delete()
        db.query(models.MaintenanceRecord).filter(models.MaintenanceRecord.truck_id == truck.id).delete()
        db.delete(cat)
        db.delete(elec)
        db.commit()
