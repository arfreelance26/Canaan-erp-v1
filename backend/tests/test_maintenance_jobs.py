"""Maintenance Hub → Assign Maintenance: Create Maintenance Record (2026-12-08)."""
import models
from world import tag


def _category(db, repairs):
    cat = models.MaintenanceCategory(name=f"Pytest Job Cat {tag()}")
    for r in repairs:
        cat.repairs.append(models.MaintenanceCategoryRepair(name=r))
    db.add(cat)
    db.commit()
    db.refresh(cat)
    return cat


def _body(truck, cat, lines, **kw):
    return {"truck_id": truck.id, "odometer": 50_100, "maintenance_type": cat.name,
            "repair_type": ", ".join(l["repair_type"] for l in lines), "remarks": "Brakes squeal",
            "lines": lines, **kw}


def test_create_and_list_a_maintenance_record(api, api_as, db, truck):
    cat = _category(db, ["Brake Pads", "Oil Change"])
    place = f"Pytest Garage {tag()}"
    try:
        job = api.post("/maintenance-jobs", json=_body(truck, cat, [
            {"repair_type": "Brake Pads", "quoted_cost": "4500", "maintenance_location": place,
             "maintenance_by_type": "Individual", "maintenance_by": "Ravi"},
            {"repair_type": "Oil Change", "quoted_cost": "", "maintenance_location": place},
        ], remind_at_odometer=60_000, compliant="Noise when braking"), expect=201)
        assert job["code"].startswith("MNT-") and job["status"] == "Assigned" and job["start_date"] is None
        assert job["registration_number"] == truck.registration_number
        assert job["quoted_total"] == 4500 and job["costs_missing"] == 1
        assert job["lines"][0]["maintenance_by"] == "Ravi" and job["lines"][1]["quoted_cost"] is None
        # Listed on Assign Maintenance, for Maintenance too; not for Accounts.
        assert any(j["id"] == job["id"] for j in api_as("Maintenance").get("/maintenance-jobs?status=Assigned"))
        api_as("Accounts").get("/maintenance-jobs", expect=403)
        # The location joins the shared drop-down.
        assert place in [r["value"] for r in api.get("/remembered/maintenance_location")]
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.query(models.RememberedEntry).filter(models.RememberedEntry.value == place).delete()
        db.delete(cat)
        db.commit()


def test_a_maintenance_record_is_checked(api, db, truck):
    cat = _category(db, ["Brake Pads"])
    plain = _category(db, [])
    line = [{"repair_type": "Brake Pads"}]
    try:
        api.post("/maintenance-jobs", json=_body(truck, cat, line, maintenance_type="Nope"), expect=422)
        api.post("/maintenance-jobs", json=_body(truck, cat, [{"repair_type": "Wipers"}]), expect=422)
        api.post("/maintenance-jobs", json=_body(truck, cat, line, remind_at_odometer=50_000), expect=422)   # not ahead
        api.post("/maintenance-jobs", json=_body(truck, cat, [{"repair_type": "Brake Pads", "quoted_cost": "abc"}]), expect=422)
        api.post("/maintenance-jobs", json=_body(truck, cat, line, truck_id=0), expect=404)
        # A type with no repair types: one repair named after it.
        job = api.post("/maintenance-jobs", json={**_body(truck, plain, [{"repair_type": plain.name}]), "repair_type": ""}, expect=201)
        assert job["repair_type"] == "" and job["lines"][0]["repair_type"] == plain.name
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.delete(plain)
        db.commit()


def test_a_drop_down_problem_never_fails_a_saved_record(api, db, truck, monkeypatch):
    """2026-12-08: the location list failed after the record saved, the page said
    "Not saved", and the retries made duplicates."""
    from routers import maintenance_jobs

    def broken(*a, **k):
        raise RuntimeError("list table out of date")
    monkeypatch.setattr(maintenance_jobs, "remember_values", broken)
    cat = _category(db, ["Brake Pads"])
    try:
        job = api.post("/maintenance-jobs", json=_body(truck, cat, [{"repair_type": "Brake Pads", "maintenance_location": "X"}]), expect=201)
        assert job["code"].startswith("MNT-")
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def _make(api, truck, cat):
    return api.post("/maintenance-jobs", json=_body(truck, cat, [{"repair_type": "Brake Pads"}]), expect=201)


def test_record_ids_after_deletions(api, db, truck):
    """Record IDs continue from the highest in use: deleting the newest frees its
    number, deleting an older one leaves a gap, nothing is renumbered."""
    cat = _category(db, ["Brake Pads"])
    num = lambda j: int(j["code"].split("-")[1])
    try:
        a, b, c = (_make(api, truck, cat) for _ in range(3))
        assert num(b) == num(a) + 1 and num(c) == num(b) + 1
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.id == c["id"]).delete()
        db.commit()
        d = _make(api, truck, cat)
        assert num(d) == num(c)                                    # the newest's number is free again
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.id == a["id"]).delete()
        db.commit()
        e = _make(api, truck, cat)
        assert num(e) == num(d) + 1                                # an older one: a gap, not reused
        listed = [j["code"] for j in api.get("/maintenance-jobs?status=Assigned") if j["truck_id"] == truck.id]
        assert listed == [e["code"], d["code"], b["code"]]         # newest first, kept their numbers
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def test_two_saves_at_once_never_share_a_record_id(api, db, truck, monkeypatch):
    """Worst case: another save took the number between reading it and saving."""
    from routers import maintenance_jobs
    cat = _category(db, ["Brake Pads"])
    try:
        first = _make(api, truck, cat)
        real, calls = maintenance_jobs._next_no, []

        def stale(session):
            calls.append(1)
            return int(first["code"].split("-")[1]) if len(calls) == 1 else real(session)
        monkeypatch.setattr(maintenance_jobs, "_next_no", stale)
        second = _make(api, truck, cat)
        assert len(calls) == 2 and second["code"] != first["code"]
        assert maintenance_jobs.code(10000) == "MNT-10000"
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def test_edit_and_delete_a_maintenance_record(api, api_as, db, truck):
    cat = _category(db, ["Brake Pads", "Oil Change"])
    try:
        job = _make(api, truck, cat)
        body = _body(truck, cat, [{"repair_type": "Oil Change", "quoted_cost": "1200", "maintenance_location": "Yard"}],
                     odometer=50_500, remarks="Changed")
        mech = api_as("Maintenance")
        edited = mech.put(f"/maintenance-jobs/{job['id']}", json=body)
        assert edited["code"] == job["code"] and edited["record_date"] == job["record_date"]     # stay
        assert edited["repair_type"] == "Oil Change" and edited["quoted_total"] == 1200 and len(edited["lines"]) == 1
        assert edited["odometer"] == 50_500 and edited["updated_by"]
        # An old repair type removed from Maintenance Management can stay on an edit.
        db.query(models.MaintenanceCategoryRepair).filter(models.MaintenanceCategoryRepair.category_id == cat.id,
                                                          models.MaintenanceCategoryRepair.name == "Oil Change").delete()
        db.commit()
        assert mech.put(f"/maintenance-jobs/{job['id']}", json=body)["repair_type"] == "Oil Change"
        api_as("Accounts").put(f"/maintenance-jobs/{job['id']}", json=body, expect=403)
        api_as("Accounts").delete(f"/maintenance-jobs/{job['id']}", expect=403)
        # Delete: gone from the list, kept in the database, its number never reused.
        mech.delete(f"/maintenance-jobs/{job['id']}", expect=204)
        assert job["id"] not in [j["id"] for j in api.get("/maintenance-jobs")]
        assert db.get(models.MaintenanceJob, job["id"]).deleted_by
        mech.delete(f"/maintenance-jobs/{job['id']}", expect=404)
        mech.put(f"/maintenance-jobs/{job['id']}", json=body, expect=404)
        again = api.post("/maintenance-jobs", json=_body(truck, cat, [{"repair_type": "Brake Pads"}]), expect=201)
        assert int(again["code"].split("-")[1]) == int(job["code"].split("-")[1]) + 1
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def test_the_record_date_can_be_picked(api, api_as, db, truck):
    """2026-12-10: Maintenance Record Date unlocked. Today by default, any day can be picked."""
    from datetime import timedelta
    from activity_tracker import today_ist
    cat = _category(db, ["Brake Pads"])
    line = [{"repair_type": "Brake Pads"}]
    today = today_ist()
    try:
        assert _make(api, truck, cat)["record_date"] == today.isoformat()             # left out: today
        back = (today - timedelta(days=5)).isoformat()
        job = api.post("/maintenance-jobs", json=_body(truck, cat, line, record_date=back), expect=201)
        assert job["record_date"] == back
        ahead = (today + timedelta(days=7)).isoformat()
        assert api.post("/maintenance-jobs", json=_body(truck, cat, line, record_date=ahead), expect=201)["record_date"] == ahead
        api.post("/maintenance-jobs", json=_body(truck, cat, line, record_date="1999-12-31"), expect=422)
        # An edit can move it, and Edit History says so; leaving it out keeps it.
        mech = api_as("Maintenance")
        moved = (today - timedelta(days=3)).isoformat()
        assert mech.put(f"/maintenance-jobs/{job['id']}", json=_body(truck, cat, line, record_date=moved))["record_date"] == moved
        assert mech.put(f"/maintenance-jobs/{job['id']}", json=_body(truck, cat, line))["record_date"] == moved
        E = models.MaintenanceHubEditEvent
        db.commit()
        assert db.query(E).filter(E.event == "Record edited", E.details.like("%Record Date:%")).count() >= 1
        # An Active record (started 2 days ago) can take any date too.
        act = _active(api, db, truck, cat, days_ago=2)
        api.put(f"/maintenance-jobs/{act['id']}", json=_body(truck, cat, line, record_date=ahead))
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def test_mark_as_started_moves_it_to_active(api, api_as, db, truck):
    from activity_tracker import today_ist
    cat = _category(db, ["Brake Pads"])
    try:
        job = _make(api, truck, cat)
        api_as("Accounts").put(f"/maintenance-jobs/{job['id']}/start", expect=403)
        started = api_as("Maintenance").put(f"/maintenance-jobs/{job['id']}/start")
        assert started["status"] == "Active" and started["start_date"] == today_ist().isoformat() and started["started_by"]
        assert started["code"] == job["code"]
        assert job["id"] not in [j["id"] for j in api.get("/maintenance-jobs?status=Assigned")]
        assert job["id"] in [j["id"] for j in api.get("/maintenance-jobs?status=Active")]
        api.put(f"/maintenance-jobs/{job['id']}/start", expect=409)                # already started
        api.delete(f"/maintenance-jobs/{job['id']}", expect=204)
        api.put(f"/maintenance-jobs/{job['id']}/start", expect=404)
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def _active(api, db, truck, cat, days_ago=2):
    """An Active record that started `days_ago` days ago."""
    from datetime import timedelta
    from activity_tracker import today_ist
    job = _make(api, truck, cat)
    api.put(f"/maintenance-jobs/{job['id']}/start")
    db.commit()                                     # a fresh read: the API saved it in its own session
    row = db.get(models.MaintenanceJob, job["id"])
    row.start_date = today_ist() - timedelta(days=days_ago)
    db.commit()
    return job


def test_daily_notes_on_active_maintenance(api, api_as, db, truck):
    from datetime import timedelta
    from activity_tracker import today_ist
    today = today_ist()
    cat = _category(db, ["Brake Pads"])
    try:
        job = _active(api, db, truck, cat, days_ago=2)
        url = f"/maintenance-jobs/{job['id']}/logs"
        row = next(j for j in api.get("/maintenance-jobs?status=Active") if j["id"] == job["id"])
        assert row["today_note"] is None and len(row["missing_days"]) == 2            # 2 earlier days (today separate)
        mech = api_as("Maintenance")
        n = mech.post(url, json={"log_date": today.isoformat(), "note": "Bumper removed"}, expect=201)
        assert n["late"] is False
        mech.post(url, json={"log_date": today.isoformat(), "note": "Again"}, expect=409)              # one per day
        late = mech.post(url, json={"log_date": (today - timedelta(days=1)).isoformat(), "note": "Panel beaten"}, expect=201)
        assert late["late"] is True
        mech.post(url, json={"log_date": (today + timedelta(days=1)).isoformat(), "note": "x"}, expect=422)  # future
        mech.post(url, json={"log_date": (today - timedelta(days=3)).isoformat(), "note": "x"}, expect=422)  # before start
        mech.post(url, json={"log_date": today.isoformat(), "note": "   "}, expect=422)
        api_as("Accounts").post(url, json={"log_date": today.isoformat(), "note": "x"}, expect=403)
        row = next(j for j in api.get("/maintenance-jobs?status=Active") if j["id"] == job["id"])
        assert row["today_note"] == "Bumper removed" and row["missing_days"] == [(today - timedelta(days=2)).isoformat()]
        # Edits: the writer on the same day, or Admin; nobody else.
        assert mech.put(f"{url}/{n['id']}", json={"note": "Bumper removed, ordered new"})["edited_by"]
        api_as("Yard Coordinator").put(f"{url}/{n['id']}", json={"note": "x"}, expect=403)
        assert api.put(f"{url}/{n['id']}", json={"note": "Admin fix"})["note"] == "Admin fix"
        logs = api.get(url)
        assert [l["log_date"] for l in logs["logs"]] == [today.isoformat(), (today - timedelta(days=1)).isoformat()]
        assert logs["missing_days"] == [(today - timedelta(days=2)).isoformat()]
        # Not Active: no notes.
        other = _make(api, truck, cat)
        api.post(f"/maintenance-jobs/{other['id']}/logs", json={"log_date": today.isoformat(), "note": "x"}, expect=409)
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def test_the_6_pm_reminder(api, db, truck):
    from datetime import datetime, time
    import maintenance_log_reminder as r
    from activity_tracker import _IST, today_ist
    cat = _category(db, ["Brake Pads"])
    day = today_ist()
    at = lambda h, m=0: datetime.combine(day, time(h, m), tzinfo=_IST)
    clear = lambda: (db.query(models.Notification).filter(models.Notification.event_type == r.EVENT).delete(), db.commit())
    try:
        clear()
        job = _active(api, db, truck, cat, days_ago=0)
        assert r.check(db, at(17, 59)) == 0                                    # not yet
        assert r.check(db, at(18, 0)) >= 1                                     # 6 PM: sent
        note = db.query(models.Notification).filter(models.Notification.event_type == r.EVENT).one()
        assert job["code"] in note.message and "Maintenance" in note.target_roles
        assert r.check(db, at(19, 0)) == 0                                     # once a day
        clear()
        api.post(f"/maintenance-jobs/{job['id']}/logs", json={"log_date": day.isoformat(), "note": "Done"}, expect=201)
        still = [j for j in db.query(models.MaintenanceJob).filter(models.MaintenanceJob.status == "Active",
                                                                   models.MaintenanceJob.deleted_at.is_(None)).all()
                 if j.id != job["id"]]
        if not still:
            assert r.check(db, at(18, 5)) == 0                                 # every note written: nothing sent
    finally:
        clear()
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.delete(cat)
        db.commit()


def test_close_maintenance(api, api_as, db, truck):
    """Close: Not done, extra repairs, end date + odometer → Resolved, waiting for
    the bill. Enter Bill: actual cost per repair (quote kept), "why more?" over
    10%. Then a Maintenance Approvals request whose approval puts the actual
    costs on the truck."""
    from datetime import timedelta
    from activity_tracker import today_ist
    today = today_ist()
    cat = _category(db, ["Major", "Minor", "Paint"])
    elec = _category(db, ["Wiring", "Battery"])     # a repair found during the work, under another type
    try:
        job = api.post("/maintenance-jobs", json=_body(truck, cat, [
            {"repair_type": "Major", "quoted_cost": "5000", "maintenance_location": "Canaan Yard",
             "maintenance_by_type": "Individual", "maintenance_by": "Ravi"},
            {"repair_type": "Minor", "quoted_cost": "5000"},
            {"repair_type": "Paint", "quoted_cost": "2000"},
        ]), expect=201)
        url = f"/maintenance-jobs/{job['id']}/close"
        # Close (2026-12-09 split): what was done, no costs.
        good = {"end_date": today.isoformat(), "end_odometer": 50_150, "closing_remark": "All good", "lines": [
            {"repair_type": "Major"},
            {"repair_type": "Minor"},
            {"repair_type": "Paint", "not_done": True},
            {"repair_type": "Wiring", "added_at_close": True, "maintenance_type": elec.name, "quoted_cost": "650",
             "maintenance_location": "Canaan Yard", "maintenance_by_type": "Individual", "maintenance_by": "Mani"},
        ]}
        api.post(url, json=good, expect=409)                                   # still Assigned
        _ = api.put(f"/maintenance-jobs/{job['id']}/start")
        db.commit()
        row = db.get(models.MaintenanceJob, job["id"])
        row.start_date = today - timedelta(days=1)
        db.commit()
        api.post(url, json=good, expect=409)                                   # no notes for 2 days: blocked
        for d in (today - timedelta(days=1), today):
            api.post(f"/maintenance-jobs/{job['id']}/logs", json={"log_date": d.isoformat(), "note": "Work"}, expect=201)
        bad = lambda **kw: {**good, **kw}
        lines = good["lines"]
        api.post(url, json=bad(lines=lines[1:]), expect=422)                                          # Major unanswered
        api.post(url, json=bad(lines=[*lines[:3], {**lines[3], "added_at_close": False}]), expect=422)  # unknown repair
        api.post(url, json=bad(lines=[*lines[:3], {**lines[3], "maintenance_type": None}]), expect=422)  # no type
        api.post(url, json=bad(lines=[*lines[:3], {**lines[3], "maintenance_type": cat.name}]), expect=422)  # not under it
        api.post(url, json=bad(end_date="1999-12-31"), expect=422)            # any date but a typo year (2026-12-12)
        api.post(url, json=bad(end_odometer=100), expect=422)
        api.post(url, json=bad(lines=[{"repair_type": n, "not_done": True} for n in ("Major", "Minor", "Paint")]), expect=422)
        api_as("Accounts").post(url, json=good, expect=403)

        closed = api_as("Maintenance").post(url, json=good)
        assert closed["status"] == "Resolved" and closed["end_odometer"] == 50_150 and closed["closed_by"]
        assert closed["bill_pending"] and closed["actual_total"] is None       # Waiting for Bill
        wiring = next(l for l in closed["lines"] if l["repair_type"] == "Wiring")
        assert wiring["quoted_cost"] == 650 and wiring["maintenance_by"] == "Mani" and wiring["maintenance_location"] == "Canaan Yard"
        base = f"/maintenance-jobs/{job['id']}"
        api.post(f"{base}/send-for-approval", expect=409)                     # no bill yet
        api.post(url, json=good, expect=409)                                   # closed once

        # Enter Bill Details: actual cost per done repair, quote kept, "why more?" over 10%.
        bill_url = f"{base}/bill"
        bill = {"lines": [
            {"repair_type": "Major", "actual_cost": "6200", "over_reason": "Bracket was cracked too",
             "maintenance_by_type": "Individual", "maintenance_by": "Ravi", "invoice_number": "INV-9"},
            {"repair_type": "Minor", "actual_cost": "4800"},
            {"repair_type": "Wiring", "actual_cost": "700", "quoted_cost": "650"},
        ]}
        bl = bill["lines"]
        api.post(bill_url, json={"lines": [{**bl[0], "over_reason": ""}, *bl[1:]]}, expect=422)     # why more?
        api.post(bill_url, json={"lines": bl[1:]}, expect=422)                                       # Major missing
        api.post(bill_url, json={"lines": [{**bl[0], "actual_cost": ""}, *bl[1:]]}, expect=422)     # no actual
        api.post(bill_url, json={"lines": [*bl, {"repair_type": "Paint", "actual_cost": "1"}]}, expect=422)  # not done
        # Bill Received Date: not in the future, not before the invoice.
        api.post(bill_url, json={"lines": [{**bl[0], "bill_received_date": (today + timedelta(days=1)).isoformat()}, *bl[1:]]}, expect=422)
        api.post(bill_url, json={"lines": [{**bl[0], "invoice_date": today.isoformat(),
                                            "bill_received_date": (today - timedelta(days=1)).isoformat()}, *bl[1:]]}, expect=422)
        bl[0] = {**bl[0], "invoice_date": (today - timedelta(days=1)).isoformat(), "bill_received_date": today.isoformat()}
        api_as("Accounts").post(bill_url, json=bill, expect=403)
        closed = api_as("Maintenance").post(bill_url, json=bill)
        assert not closed["bill_pending"] and closed["bill_by"]
        assert closed["actual_total"] == 6200 + 4800 + 700
        by = {l["repair_type"]: l for l in closed["lines"]}
        assert by["Paint"]["not_done"] and by["Wiring"]["added_at_close"] and by["Major"]["over_reason"]
        assert by["Wiring"]["quoted_cost"] == 650 and closed["quoted_total"] == 12650
        assert by["Wiring"]["maintenance_type"] == elec.name and by["Major"]["maintenance_type"] == cat.name
        assert by["Major"]["quoted_cost"] == 5000 and by["Major"]["actual_cost"] == 6200     # quote kept
        assert by["Major"]["bill_received_date"] == today.isoformat() and by["Minor"]["bill_received_date"] is None
        assert closed["request_id"] is None and closed["request_status"] is None   # not sent yet
        assert job["id"] in [j["id"] for j in api.get("/maintenance-jobs?status=Resolved")]
        api.post(bill_url, json=bill)                                          # can be corrected before sending
        api.put(f"/maintenance-jobs/{job['id']}", json=_body(truck, cat, [{"repair_type": "Major"}]), expect=409)
        api.delete(f"/maintenance-jobs/{job['id']}", expect=409)

        # Proof of Payment stays on the record until it's sent.
        pdf = b"%PDF-1.4" + b"0" * 200
        api.post(f"{base}/proofs", files={"file": ("note.txt", b"hello", "text/plain")}, expect=415)
        kept = api.post(f"{base}/proofs", files={"file": ("bill.pdf", pdf, "application/pdf")}, expect=201)
        gone = api.post(f"{base}/proofs", files={"file": ("old.pdf", pdf, "application/pdf")}, expect=201)
        api.delete(f"{base}/proofs/{gone['id']}")
        api.delete(f"{base}/proofs/{gone['id']}", expect=404)
        assert [p["file_name"] for p in api.get(f"{base}/proofs")] == ["bill.pdf"]
        assert api.client.get(f"{base}/proofs/{kept['id']}", headers=api.headers).content == pdf

        # Send for Approval: → Maintenance Approvals, with the proof copied onto the request.
        api_as("Accounts").post(f"{base}/send-for-approval", expect=403)
        sent = api.post(f"{base}/send-for-approval")
        assert sent["request_status"] == "Pending" and sent["sent_by"]
        api.post(f"{base}/send-for-approval", expect=409)                     # sent once
        api.post(f"{base}/proofs", files={"file": ("late.pdf", pdf, "application/pdf")}, expect=409)
        api.post(bill_url, json=bill, expect=409)                              # bill locked once sent
        db.commit()
        assert [p.file_name for p in db.query(models.MaintenanceRequestProof)
                .filter(models.MaintenanceRequestProof.request_id == sent["request_id"])] == ["bill.pdf"]

        # Rejected → can be sent again; approving puts the actual costs on the truck's record.
        # Maintenance Approvals → View Maintenance Record (Accounts can read it).
        acc = api_as("Accounts")
        assert acc.get(f"/maintenance-jobs/by-request/{sent['request_id']}")["code"] == job["code"]
        assert acc.get(f"{base}/proofs")[0]["file_name"] == "bill.pdf"
        acc.get(f"{base}/logs")
        acc.post(f"{base}/send-for-approval", expect=403)
        api.get("/maintenance-jobs/by-request/999999", expect=404)
        api.put(f"/maintenance-requests/{sent['request_id']}/reject", json={"reason": "Bill unclear"})
        api.post(bill_url, json=bill)                                          # rejected: the bill can be fixed
        # Reopen: back to Active; the work part can be fixed and closed again, the bill kept to start from.
        api_as("Accounts").post(f"{base}/reopen", expect=403)
        reopened = api_as("Maintenance").post(f"{base}/reopen")
        assert reopened["status"] == "Active" and reopened["reopened_by"] and reopened["missing_days"] == []
        api.post(f"{base}/reopen", expect=409)                                 # not rejected-and-resolved any more
        api.post(f"{base}/send-for-approval", expect=409)                     # Active: can't be sent
        again_closed = api.post(url, json={**good, "end_odometer": 50_200, "lines": [
            *good["lines"][:3], {**good["lines"][3], "quoted_cost": "680"}]})
        assert again_closed["status"] == "Resolved" and again_closed["end_odometer"] == 50_200 and again_closed["bill_pending"]
        by = {l["repair_type"]: l for l in again_closed["lines"]}
        assert by["Major"]["actual_cost"] == 6200 and by["Wiring"]["quoted_cost"] == 680   # bill kept, quote fixed
        assert len(again_closed["lines"]) == 4                                 # Wiring not duplicated
        api.post(f"{base}/send-for-approval", expect=409)                     # bill first
        api.post(bill_url, json={"lines": [*bl[:2], {**bl[2], "quoted_cost": "680"}]})
        again = api.post(f"{base}/send-for-approval")
        assert again["request_id"] != sent["request_id"] and again["request_status"] == "Pending"
        # The first (rejected) request still finds its record.
        assert api.get(f"/maintenance-jobs/by-request/{sent['request_id']}")["code"] == job["code"]
        closed = again
        api.put(f"/maintenance-requests/{closed['request_id']}/approve")
        db.commit()
        req = db.get(models.MaintenanceRequest, closed["request_id"])
        rec = db.get(models.MaintenanceRecord, req.record_id)
        assert api.get(f"/maintenance-jobs/by-record/{rec.id}")["code"] == job["code"]          # Maintenance History
        api.get("/maintenance-jobs/by-record/999999", expect=404)
        assert float(rec.cost) == 11700 and rec.maintenance_end_date == today
        assert sorted(i.repair_type for i in rec.items) == ["Major", "Minor", "Wiring"]
        assert {i.repair_type: i.maintenance_type for i in rec.items} == {"Major": None, "Minor": None, "Wiring": elec.name}
        assert rec.maintenance_type == cat.name
        received = {i.repair_type: i.bill_received_date for i in rec.items}       # carried to the truck's history
        assert received == {"Major": today, "Minor": None, "Wiring": None}
        assert next(j for j in api.get("/maintenance-jobs?status=Resolved") if j["id"] == job["id"])["request_status"] == "Approved"
    finally:
        db.query(models.MaintenanceJob).filter(models.MaintenanceJob.truck_id == truck.id).delete()
        db.query(models.MaintenanceRequest).filter(models.MaintenanceRequest.truck_id == truck.id).delete()
        db.query(models.MaintenanceRecord).filter(models.MaintenanceRecord.truck_id == truck.id).delete()
        db.delete(cat)
        db.delete(elec)
        db.commit()


def test_close_on_an_earlier_end_date_needs_notes_only_until_then(api, db, truck):
    """2026-12-21: any end date from the start date on; daily notes are needed
    only up to the end date (the truck that left on the start day needs no
    notes for the days after)."""
    from datetime import timedelta
    from activity_tracker import today_ist
    today = today_ist()
    cat = _category(db, ["Major"])
    job = api.post("/maintenance-jobs", json=_body(truck, cat, [{"repair_type": "Major", "quoted_cost": "5000"}]), expect=201)
    api.put(f"/maintenance-jobs/{job['id']}/start")
    db.commit()
    start = today - timedelta(days=3)
    db.get(models.MaintenanceJob, job["id"]).start_date = start
    db.commit()
    api.post(f"/maintenance-jobs/{job['id']}/logs", json={"log_date": start.isoformat(), "note": "Work"}, expect=201)
    url = f"/maintenance-jobs/{job['id']}/close"
    body = lambda end: {"end_date": end.isoformat(), "end_odometer": 50_150, "lines": [{"repair_type": "Major"}]}
    api.post(url, json=body(today), expect=409)                          # notes missing up to today
    api.post(url, json=body(start - timedelta(days=1)), expect=422)      # before it started
    closed = api.post(url, json=body(start))                             # left on the start day: its note is enough
    assert closed["status"] != "Active"
