"""Update Maintenance Record → "IN-TRIP REPAIR": recorded on the truck straight
away (marked approved), shown in Maintenance Approvals as a notice Admin /
Accounts can check or reject (routers/maintenance_requests)."""
from datetime import date

import pytest

import models
from world import build_world, create_trip

TODAY = date.today().isoformat()
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 200
IN_TRIP = {"kind": "IN-TRIP REPAIR"}


@pytest.fixture()
def w(api):
    w = build_world(api)
    api.post(f"/trucks/{w.truck['id']}/odometer-correction", json={"odometer": 50_000, "reason": "pytest start"})
    api.patch(f"/trips/{w.trip['id']}/status", json={"status": "Started"})
    return w


def _body(w, **extra):
    return {"truck_id": w.truck["id"], "date": TODAY, "odometer": 49_500,
            "maintenance_type": "Brake job", "cost": 4000, **extra}


def _records(api, w):
    return api.get("/maintenance/records", params={"truck_id": w.truck["id"]})


def _submit(mech, w, expect=None, **params):
    return mech.post("/maintenance-requests", json=_body(w), params={**IN_TRIP, "trip_id": w.trip["id"], **params},
                     expect=expect)


def test_in_trip_repair_is_recorded_straight_away(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    assert req["status"] == "Approved" and req["record_id"]
    assert req["kind"] == "IN-TRIP REPAIR" and req["trip_id"] == w.trip["id"]
    assert req["decided_by_name"] == "Auto-approved · In-Trip Repair"
    assert req["seen_at"] is None
    assert any(str(r["id"]) == str(req["record_id"]) for r in _records(api, w))
    # It's a notice for Admin / Accounts, not a pending request.
    assert req["id"] not in [r["id"] for r in api.get("/maintenance-requests", params={"status": "Pending"})]
    assert req["id"] in [r["id"] for r in api.get("/maintenance-requests", params={"unseen_in_trip": True})]


def test_record_list_marks_in_trip_repairs(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    normal = mech.post("/maintenance-requests", json=_body(w))
    api.put(f"/maintenance-requests/{normal['id']}/approve", json={})
    rows = {str(r["id"]): r for r in _records(api, w)}
    assert rows[str(req["record_id"])]["in_trip"] is True
    assert rows[str(req["record_id"])]["trip_id_str"] == w.trip["trip_id"]
    assert sum(1 for r in rows.values() if not r["in_trip"]) == 1


def test_files_go_onto_the_record(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    mech.post(f"/maintenance-requests/{req['id']}/proofs", files={"file": ("bill.jpg", JPEG, "image/jpeg")})
    proofs = api.get(f"/maintenance/records/{req['record_id']}/proofs")
    assert len(proofs) == 1


def test_trip_must_fit(api, api_as, w):
    mech = api_as("Maintenance")
    mech.post("/maintenance-requests", json=_body(w), params=IN_TRIP, expect=400)                 # no trip
    other = create_trip(api, w, vehicle_id=w.truck2["truck_id"], driver_id=w.driver2["driver_id"])
    api.patch(f"/trips/{other['id']}/status", json={"status": "Started"})
    _submit(mech, w, trip_id=other["id"], expect=400)                                              # another truck's
    api.patch(f"/trips/{w.trip['id']}/status", json={"status": "Cancelled"})
    _submit(mech, w, expect=400)                                                                   # not started / cancelled


def test_assigned_trip_accepted(api, api_as):
    """In Trip Maintenance (2026-12-09) lists a trip from Assigned: its repairs can go in then."""
    w = build_world(api)
    api.post(f"/trucks/{w.truck['id']}/odometer-correction", json={"odometer": 50_000, "reason": "pytest start"})
    assert _submit(api_as("Maintenance"), w)["status"] == "Approved"                                # still Assigned


def test_reject_removes_the_record_and_it_is_not_resent_from_my_requests(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    out = api_as("Accounts").put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "Wrong truck"})
    assert out["status"] == "Rejected" and out["record_id"] is None
    assert not any(str(r["id"]) == str(req["record_id"]) for r in _records(api, w))
    # Not resent from My Requests any more (2026-12-09): In Trip Maintenance → Fix In-Trip Expenses.
    mech.put(f"/maintenance-requests/{req['id']}/resubmit", json=_body(w, cost=4500), expect=409)


def test_mark_seen_clears_the_notice(api, api_as, w):
    req = _submit(api_as("Maintenance"), w)
    api_as("Maintenance").put(f"/maintenance-requests/{req['id']}/seen", expect=403)
    out = api.put(f"/maintenance-requests/{req['id']}/seen")
    assert out["seen_at"] and out["status"] == "Approved" and out["record_id"]
    assert req["id"] not in [r["id"] for r in api.get("/maintenance-requests", params={"unseen_in_trip": True})]


def test_scheduled_in_trip_repair_is_recorded_once_priced(api, api_as, w):
    mech = api_as("Maintenance")
    body = _body(w); body.pop("cost")
    req = mech.post("/maintenance-requests", json=body,
                    params={**IN_TRIP, "trip_id": w.trip["id"], "schedule": True})
    assert req["status"] == "Scheduled" and req["record_id"] is None
    out = mech.put(f"/maintenance-requests/{req['id']}/costs", json=_body(w))
    assert out["status"] == "Approved" and out["record_id"]


def test_normal_maintenance_still_waits_for_approval(api, api_as, w):
    req = api_as("Maintenance").post("/maintenance-requests", json=_body(w), params={"kind": "NORMAL MAINTENANCE"})
    assert req["status"] == "Pending" and req["record_id"] is None and req["kind"] == "NORMAL MAINTENANCE"
    api.put(f"/maintenance-requests/{req['id']}/seen", expect=409)


# ── "No In-Trip Repair" on a trip ───────────────────────────────────────────

def _status(api, w):
    rows = api.get("/maintenance-requests/in-trip-status", params={"trip_ids": str(w.trip["id"])})
    return rows[0]


def test_trip_status_unchecked_none_and_repairs(api, api_as, w):
    assert _status(api, w)["status"] == "unchecked"
    mech = api_as("Maintenance")
    out = mech.put(f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-repair")
    assert out["status"] == "none" and out["marked_by"]
    assert _status(api, w)["status"] == "none"
    # Adding a repair later clears the mark.
    _submit(mech, w)
    st = _status(api, w)
    assert st["status"] == "repairs" and st["repair_count"] == 1
    # A trip with a repair can't be marked "No repairs".
    mech.put(f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-repair", expect=409)


def test_undo_and_rejected_repair_goes_back_to_unchecked(api, api_as, w):
    mech = api_as("Maintenance")
    mech.put(f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-repair")
    mech.delete(f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-repair")
    assert _status(api, w)["status"] == "unchecked"
    req = _submit(mech, w)
    api.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "Typo"})
    assert _status(api, w)["status"] == "unchecked"


def test_only_admin_and_maintenance_can_mark(api, api_as, w):
    api_as("Accounts").put(f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-repair", expect=403)
    api.put(f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-repair")


# ── Mark as Complete → verified as one set ──────────────────────────────────

def _complete(mech, w, **kw):
    return mech.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete", **kw)


def test_mark_complete_needs_a_repair_and_blocks_new_ones(api, api_as, w):
    mech = api_as("Maintenance")
    _complete(mech, w, expect=400)                                   # nothing to complete
    _submit(mech, w)
    _submit(mech, w)
    out = _complete(mech, w)
    assert out["status"] == "complete" and out["repair_count"] == 2 and out["completed_by"]
    _submit(mech, w, expect=409)                                     # closed for new repairs
    api_as("Accounts").put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete", expect=403)
    sets = [s for s in api.get("/maintenance-requests/in-trip-sets") if s["trip_id"] == w.trip["id"]]
    assert sets and len(sets[0]["repairs"]) == 2 and sets[0]["total_cost"] == 8000


def test_undo_complete(api, api_as, w):
    mech = api_as("Maintenance")
    _submit(mech, w)
    _complete(mech, w)
    out = mech.delete(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete")
    assert out["status"] == "repairs"
    _submit(mech, w)                                                 # open again


def test_verify_the_set(api, api_as, w):
    mech = api_as("Maintenance")
    _submit(mech, w)
    _complete(mech, w)
    mech.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-verify", expect=403)
    out = api_as("Accounts").put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-verify")
    assert out["status"] == "verified" and out["decided_by"]
    assert not [s for s in api.get("/maintenance-requests/in-trip-sets") if s["trip_id"] == w.trip["id"]]
    mech.delete(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-complete", expect=409)   # no undo once verified
    _submit(mech, w, expect=409)


def test_send_back_then_fix_and_complete_again(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    _complete(mech, w)
    out = api.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-return", json={"reason": "Bill missing"})
    assert out["status"] == "returned" and out["return_reason"] == "Bill missing"
    # The repairs stay on the record; more can be added; it can be completed again.
    assert any(str(r["id"]) == str(req["record_id"]) for r in _records(api, w))
    _submit(mech, w)
    assert _complete(mech, w)["status"] == "complete"


def test_rejecting_the_only_repair_of_a_set_opens_the_trip(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    _complete(mech, w)
    api.put(f"/maintenance-requests/{req['id']}/reject", json={"reason": "Wrong truck"})
    assert _status(api, w)["status"] == "unchecked"


def test_view_report_follows_the_tab(api, api_as, w):
    mech = api_as("Maintenance")
    _submit(mech, w)
    normal = mech.post("/maintenance-requests", json=_body(w))
    api.put(f"/maintenance-requests/{normal['id']}/approve", json={})

    def rep(kind):
        return api.get("/exports/maintenance-report/preview", params={"truck_id": w.truck["id"], "kind": kind})

    trip_rep, maint_rep = rep("in-trip"), rep("maintenance")
    assert trip_rep["report"]["totals"]["records"] == 1 and maint_rep["report"]["totals"]["records"] == 1
    assert trip_rep["filename"].startswith("In_Trip_Repairs") and maint_rep["filename"].startswith("Maintenance_Record")
    rows = trip_rep["report"]["trucks"][0]["rows"]
    assert rows and rows[0]["source"] == w.trip["trip_id"]
    api.get("/exports/maintenance-report", params={"truck_id": w.truck["id"], "kind": "in-trip"})
    api.get("/exports/maintenance-report/preview", params={"kind": "bogus"}, expect=422)


def test_records_carry_trip_details_and_one_trip_report(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    row = next(r for r in _records(api, w) if str(r["id"]) == str(req["record_id"]))
    assert row["trip_id"] == w.trip["id"] and row["trip_origin"] and row["trip_destination"]
    assert row["trip_status"] == "Started" and row["trip_driver"]
    out = api.get("/exports/maintenance-report/preview",
                  params={"truck_id": w.truck["id"], "kind": "in-trip", "trip_id": w.trip["id"]})
    assert out["report"]["totals"]["records"] == 1 and out["report"]["trip"] == w.trip["trip_id"]
    assert w.trip["trip_id"] in out["filename"]
    other = api.get("/exports/maintenance-report/preview",
                    params={"truck_id": w.truck["id"], "kind": "in-trip", "trip_id": w.trip["id"] + 99999})
    assert other["report"]["totals"]["records"] == 0


# ── Reports Center ──────────────────────────────────────────────────────────

def test_truck_report_by_trip_no(api, api_as, w):
    _submit(api_as("Maintenance"), w)
    out = api.get("/exports/maintenance-report/preview",
                  params={"kind": "in-trip", "trip_no": w.trip["trip_id"], "search": w.truck["registration_number"]})
    assert out["report"]["totals"]["records"] == 1 and out["report"]["trip"] == w.trip["trip_id"]
    api.get("/exports/maintenance-report/preview", params={"kind": "in-trip", "trip_no": "TRP-NOPE-0"}, expect=404)


def test_approvals_report_in_trip_source_and_sets(api, api_as, w):
    mech = api_as("Maintenance")
    _submit(mech, w)
    _complete(mech, w)
    rep = api.get("/exports/approvals-report/preview",
                  params={"kind": "maintenance", "search": w.truck["registration_number"]})["report"]
    groups = {g["key"]: g for g in rep["groups"]}
    approved = groups["Approved"]["rows"]
    assert approved[0]["source"].startswith(f"In-Trip Repair · {w.trip['trip_id']} · Waiting for verification")
    sets = groups["In-Trip Repair Sets"]["rows"]
    assert len(sets) == 1 and sets[0]["status"] == "Waiting for verification" and sets[0]["cost"] == 4000
    assert any(k["label"] == "In-trip sets to verify" and k["value"] >= 1 for k in rep["kpis"])
    api.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-verify")
    rep = api.get("/exports/approvals-report/preview",
                  params={"kind": "maintenance", "search": w.truck["registration_number"], "tab": "Approved"})["report"]
    sets = next(g for g in rep["groups"] if g["key"] == "In-Trip Repair Sets")["rows"]
    assert sets[0]["status"] == "Verified" and sets[0]["decided_by"]
    api.get("/exports/approvals-report", params={"kind": "maintenance"})


# ── "Add & Mark as Complete": the repair and the mark in one go ────────────────

def test_add_and_mark_complete_together(api, api_as, w):
    mech = api_as("Maintenance")
    _submit(mech, w)
    req = _submit(mech, w, complete=True)
    assert req["status"] == "Approved" and req["record_id"]
    st = _status(api, w)
    assert st["status"] == "complete" and st["repair_count"] == 2 and st["completed_by"]
    _submit(mech, w, expect=409)                                     # closed for new repairs
    sets = [s for s in api.get("/maintenance-requests/in-trip-sets") if s["trip_id"] == w.trip["id"]]
    assert sets and len(sets[0]["repairs"]) == 2


def test_add_and_mark_complete_is_all_or_nothing(api, api_as, w):
    mech = api_as("Maintenance")
    body = _body(w); body.pop("cost")
    mech.post("/maintenance-requests", json=body, params={**IN_TRIP, "trip_id": w.trip["id"], "schedule": True})
    assert _status(api, w)["scheduled_count"] == 1
    before = len(_records(api, w))
    _submit(mech, w, complete=True, expect=400)                      # a repair still waits for its cost
    assert len(_records(api, w)) == before                           # ... so this one isn't saved either
    st = _status(api, w)
    assert st["status"] == "repairs" and st["repair_count"] == 1


def test_add_and_mark_complete_rules(api, api_as, w):
    _submit(api_as("Accounts"), w, complete=True, expect=403)        # only Admin / Maintenance mark complete
    mech = api_as("Maintenance")
    body = _body(w); body.pop("cost")
    mech.post("/maintenance-requests", json=body, params={**IN_TRIP, "trip_id": w.trip["id"], "schedule": True, "complete": True},
              expect=400)                                            # not with Scheduled Records
    mech.post("/maintenance-requests", json=_body(w), params={"kind": "NORMAL MAINTENANCE", "complete": True}, expect=400)
    assert _status(api, w)["repair_count"] == 0


def test_the_form_lists_the_trips_repairs_so_far(api, api_as, w):
    mech = api_as("Maintenance")
    url = f"/maintenance-requests/trips/{w.trip['id']}/in-trip-repairs"
    assert mech.get(url) == []
    first = _submit(mech, w)
    body = _body(w, maintenance_type="Tyre puncture"); body.pop("cost")
    mech.post("/maintenance-requests", json=body, params={**IN_TRIP, "trip_id": w.trip["id"], "schedule": True})
    third = _submit(mech, w)
    api.put(f"/maintenance-requests/{third['id']}/reject", json={"reason": "Entered twice"})
    rows = mech.get(url)
    assert [r["status"] for r in rows] == ["Approved", "Scheduled", "Rejected"]
    assert rows[0]["id"] == first["id"] and rows[0]["cost"] == 4000 and rows[0]["entered_by"]
    assert rows[1]["cost"] is None and rows[1]["maintenance_type"] == "Tyre puncture"
    assert rows[2]["reject_reason"] == "Entered twice"


# ── Sent back: a reminder, and Maintenance fixes the repairs straight away ──

def test_sent_back_sets_are_listed_and_fixed_on_in_trip_maintenance(api, api_as, w):
    mech = api_as("Maintenance")
    req = _submit(mech, w)
    rec_url = f"/maintenance/records/{req['record_id']}"
    mech.put(rec_url, json={"description": "Too early"}, expect=403)          # open set: an Edit Request, as before
    _complete(mech, w)
    assert not any(s["trip_id"] == w.trip["id"] for s in mech.get("/maintenance-requests/in-trip-returned"))
    api.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-return", json={"reason": "Bill amount wrong"})
    rows = [s for s in mech.get("/maintenance-requests/in-trip-returned") if s["trip_id"] == w.trip["id"]]
    assert rows and rows[0]["reason"] == "Bill amount wrong" and rows[0]["repair_count"] == 1
    assert rows[0]["truck_db_id"] == w.truck["id"] and rows[0]["trip_code"] == w.trip["trip_id"]
    # No direct edit any more (2026-12-09): Fix In-Trip Expenses replaces the set instead.
    mech.put(rec_url, json={"description": "Fixed the bill"}, expect=403)
    api_as("Accounts").put(rec_url, json={"description": "Not mine"}, expect=403)
    mech.post(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-fix", json=_body(w, cost=3500))
    assert not any(s["trip_id"] == w.trip["id"] for s in mech.get("/maintenance-requests/in-trip-returned"))


def test_verify_trip_settles_the_in_trip_repairs(api, api_as, w):
    """Verify Trip checks the in-trip repairs: open or sent back → can't confirm;
    marked complete → must be ticked, and is verified with the trip. A set sent
    again shows the earlier send-back and is listed for the verifiers."""
    from world import add_sheet, complete_and_close
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    tid = w.trip["id"]
    _submit(mech, w)
    complete_and_close(api, w.trip)
    add_sheet(api, w.trip)
    accounts.post(f"/trips/{tid}/verify", json={}, expect=409)                  # still being entered
    _complete(mech, w)
    accounts.post(f"/trips/{tid}/verify", json={}, expect=409)                  # not ticked
    accounts.put(f"/maintenance-requests/trips/{tid}/in-trip-return", json={"reason": "Clutch cost is wrong"})
    accounts.post(f"/trips/{tid}/verify", json={"in_trip_ok": True}, expect=409)  # sent back: wait
    assert not any(r["trip_id"] == tid for r in accounts.get("/maintenance-requests/in-trip-resent"))

    _complete(mech, w)                                                          # sent again
    status = accounts.get("/maintenance-requests/in-trip-status", params={"trip_ids": str(tid)})[0]
    assert status["status"] == "complete" and status["resent"] is True
    assert status["last_return_reason"] == "Clutch cost is wrong"
    assert status["last_returned_by"] == "Pytest Accounts"
    resent = [r for r in accounts.get("/maintenance-requests/in-trip-resent") if r["trip_id"] == tid]
    assert resent and resent[0]["sent_by"] == "Pytest Maintenance"
    mech.get("/maintenance-requests/in-trip-resent", expect=403)

    out = accounts.post(f"/trips/{tid}/verify", json={"in_trip_ok": True})
    assert out["verification_status"] == "verified"
    status = accounts.get("/maintenance-requests/in-trip-status", params={"trip_ids": str(tid)})[0]
    assert status["status"] == "verified" and status["decided_by"] == "Pytest Accounts" and status["resent"] is False
    assert not any(r["trip_id"] == tid for r in accounts.get("/maintenance-requests/in-trip-resent"))


def test_verify_trip_without_in_trip_repairs_is_not_held_up(api, w):
    """Soft rule: a trip Maintenance never checked can still be verified."""
    from world import add_sheet, complete_and_close
    complete_and_close(api, w.trip)
    add_sheet(api, w.trip)
    assert api.post(f"/trips/{w.trip['id']}/verify", json={})["verification_status"] == "verified"


def test_saving_the_trip_sheet_keeps_the_in_trip_repairs(api, api_as, w):
    """Saving a trip sheet syncs its Major Repairs; that must never remove the
    trip's in-trip repairs (they carry the trip, but aren't on the sheet)."""
    from world import add_sheet, complete_and_close
    req = _submit(api_as("Maintenance"), w)
    complete_and_close(api, w.trip)
    sheet = add_sheet(api, w.trip)
    api.post(f"/trips/{w.trip['id']}/sheet", json={**{k: sheet[k] for k in (
        "trip_sheet_no", "trip_sheet_date", "start_km", "end_km", "hire_amount")}, "km_basis": "two_way",
        "driver_pay": 2500})                                                    # saved again (e.g. batta corrected)
    assert any(str(r["id"]) == str(req["record_id"]) for r in _records(api, w))
    repairs = api.get(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-repairs")
    assert [r["status"] for r in repairs] == ["Approved"]


def test_approvals_in_trip_filter_shows_the_trip_state(api, api_as, w):
    """Approvals → In-Trip Expenses: ?kind lists only in-trip repairs, each with its trip's set state."""
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    req = _submit(mech, w, complete="true")
    rows = accounts.get("/maintenance-requests", params={"kind": "IN-TRIP REPAIR"})
    assert rows and all(r["kind"] == "IN-TRIP REPAIR" for r in rows)
    mine = next(r for r in rows if r["id"] == req["id"])
    assert mine["trip_in_trip_state"] == "complete"                       # Pending on Approvals
    accounts.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-verify")
    mine = next(r for r in accounts.get("/maintenance-requests", params={"kind": "IN-TRIP REPAIR"}) if r["id"] == req["id"])
    assert mine["trip_in_trip_state"] == "verified"                       # Approved


def test_fix_in_trip_expenses_replaces_not_adds(api, api_as, w, db):
    """In Trip Maintenance → Rejected → Fix In-Trip Expenses: the sent-back set is
    replaced (old records off the truck, proofs carried over), sent again."""
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    first = _submit(mech, w, complete="true")
    pdf = b"%PDF-1.4" + b"0" * 200
    mech.post(f"/maintenance-requests/{first['id']}/proofs", files={"file": ("bill.pdf", pdf, "application/pdf")}, expect=201)
    url = f"/maintenance-requests/trips/{w.trip['id']}/in-trip-fix"
    mech.post(url, json=_body(w, cost=3000), expect=409)                      # not sent back
    accounts.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-return", json={"reason": "Wrong amount"})
    accounts.post(url, json=_body(w, cost=3000), expect=403)
    fixed = mech.post(url, json=_body(w, cost=3000))
    assert fixed["status"] == "Approved" and fixed["record_id"] and fixed["trip_in_trip_state"] == "complete"
    rows = accounts.get("/maintenance-requests", params={"kind": "IN-TRIP REPAIR"})
    old = next(r for r in rows if r["id"] == first["id"])
    assert old["status"] == "Rejected" and old["record_id"] is None and old["reject_reason"].startswith("Replaced")
    db.rollback()
    assert db.get(models.MaintenanceRecord, int(first["record_id"])) is None                  # off the record
    assert [r for r in _records(api, w) if str(r["id"]) == str(fixed["record_id"])]            # the fixed one on it
    files = db.query(models.MaintenanceProof).filter(models.MaintenanceProof.record_id == fixed["record_id"]).all()
    assert [f.file_name for f in files] == ["bill.pdf"]                                       # carried over
    mech.post(url, json=_body(w, cost=3000), expect=409)                      # sent again: not sent back any more


def _status_of(api, w):
    return api.get("/maintenance-requests/in-trip-status", params={"trip_ids": str(w.trip["id"])})[0]


def test_sheet_received_sends_an_unanswered_trip_for_verification(api, api_as, w, db):
    """Trip Reconciliation → Sheet Received: a trip with nothing entered goes for
    verification as "no expenses"; Accounts can send it back, then it's entered."""
    t = db.get(models.Trip, w.trip["id"]); t.trip_sheet_collected = True; db.commit()
    api_as("Trip Sheet Register").post(f"/trips/{w.trip['id']}/receive-sheet")
    st = _status_of(api, w)
    assert st["status"] == "complete" and st["no_expenses"] and st["completed_by"].startswith("Auto")
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    mech.put(f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-expenses", expect=409)   # already sent
    accounts.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-return", json={"reason": "Tyre was changed"})
    assert _status_of(api, w)["status"] == "returned"
    fixed = mech.post(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-fix", json=_body(w, cost=2500))
    assert fixed["status"] == "Approved" and fixed["trip_in_trip_state"] == "complete"
    st = _status_of(api, w)
    assert st["status"] == "complete" and st["repair_count"] == 1 and not st["no_expenses"]


def test_no_in_trip_expenses_button(api, api_as, w, db):
    mech, accounts = api_as("Maintenance"), api_as("Accounts")
    url = f"/maintenance-requests/trips/{w.trip['id']}/no-in-trip-expenses"
    accounts.put(url, expect=403)
    assert mech.put(url)["status"] == "complete"
    accounts.put(f"/maintenance-requests/trips/{w.trip['id']}/in-trip-verify")
    st = _status_of(api, w)
    assert st["status"] == "verified" and st["no_expenses"]
    # Sheet Received later changes nothing.
    t = db.get(models.Trip, w.trip["id"]); t.trip_sheet_collected = True; db.commit()
    api_as("Trip Sheet Register").post(f"/trips/{w.trip['id']}/receive-sheet")
    assert _status_of(api, w)["status"] == "verified"


def test_entered_but_not_sent_goes_on_sheet_received(api, api_as, w, db):
    _submit(api_as("Maintenance"), w)                                  # entered, not marked complete
    t = db.get(models.Trip, w.trip["id"]); t.trip_sheet_collected = True; db.commit()
    api_as("Trip Sheet Register").post(f"/trips/{w.trip['id']}/receive-sheet")
    st = _status_of(api, w)
    assert st["status"] == "complete" and st["repair_count"] == 1 and not st["no_expenses"]
