"""Edit History covers every step people take on a record, with who did it:
the trip sheet's hand-over steps (Sheet Collection / Reconciliation) and an
Admin closing or resuming someone else's shift. And every save in the Activity
Log has a plain name."""
from world import add_sheet, complete_and_close, fresh_trip

import work_report


def _trip_events(api, trip):
    rows = [e for e in api.get("/trips/edit-events") if e["trip_id"] == trip["id"]]
    return [(e["event"], e.get("remark")) for e in sorted(rows, key=lambda e: e["id"])]


def test_sheet_steps_are_in_trip_edit_history(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    tid = trip["id"]
    api.post(f"/trips/{tid}/verify-advance", json={"verified": False, "remark": "Driver says 4000", "corrected_amount": 4000})
    api.post(f"/trips/{tid}/verify-advance", json={"verified": True})
    api.post(f"/trips/{tid}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{tid}/collect-sheet", json={"collected": True})        # repeat: no change, no row
    api.post(f"/trips/{tid}/collect-sheet", json={"collected": False})
    api.post(f"/trips/{tid}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{tid}/reject-sheet", json={"reason": "Diesel bill missing"})
    api.post(f"/trips/{tid}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{tid}/unmark-sheet")
    api.post(f"/trips/{tid}/flag-sheet-missing")
    api.post(f"/trips/{tid}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{tid}/receive-sheet")
    api.patch(f"/trips/{tid}/lr", json={"lr_consignor": "ABC Exports"})

    steps = [e for e in _trip_events(api, trip) if e[0] not in ("Booking Created", "Trip Updated", "Trip Closed")]
    assert steps == [
        ("Advance Checked", "Mismatch — right amount ₹4,000: Driver says 4000"),
        ("Advance Checked", "Correct"),
        ("Sheet Delivered", None),
        ("Sheet Delivery Undone", None),
        ("Sheet Delivered", None),
        ("Sheet Rejected", "Diesel bill missing"),
        ("Sheet Delivered", None),
        ("Sheet Not Received", None),
        ("Sheet Reported Missing", None),
        ("Sheet Delivered", None),
        ("Sheet Received", None),
        ("LR Saved", None),
    ], steps
    # Who did it comes from the login.
    rows = [e for e in api.get("/trips/edit-events") if e["trip_id"] == tid and e["event"] == "Sheet Received"]
    assert rows[0]["actor_name"]


def test_resubmit_is_in_trip_edit_history(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    add_sheet(api, trip)
    api.post(f"/trips/{trip['id']}/reject-verification", json={"reason": "Diesel bill missing"})
    api.post(f"/trips/{trip['id']}/resubmit-verification")
    events = [e for e, _ in _trip_events(api, trip)]
    assert events[-2:] == ["Verification Rejected", "Resubmitted for Verification"]


def test_trip_overview_shows_each_sheet_step_once(api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    api.post(f"/trips/{trip['id']}/collect-sheet", json={"collected": True})
    api.post(f"/trips/{trip['id']}/receive-sheet")
    api.post(f"/trips/{trip['id']}/verify-advance", json={"verified": True})
    timeline = api.get("/exports/trip-overview", params={"trip": trip["trip_id"], "api_km": False})["timeline"]
    whats = [e["what"] for e in timeline]
    assert whats.count("Sheet Delivered") == 1 and "Trip sheet collected" not in whats
    assert whats.count("Sheet Received") == 1 and "Trip sheet received" not in whats
    assert whats.count("Advance Checked") == 1 and "Advance verified" not in whats


def test_admin_closing_someone_elses_shift_is_logged(api, client):
    from conftest import Api, headers_for
    import models
    from database import SessionLocal
    from world import create_staff
    person = create_staff(api)
    s = SessionLocal()
    me = Api(client, headers_for(s.get(models.Staff, person["id"])))
    s.close()

    me.post("/attendance/staff/self-mark", json={"staff_id": person["id"], "status": "Present"})
    api.post("/attendance/staff/close-shift", params={"staff_id": person["id"]})
    api.post("/attendance/staff/resume-shift", params={"staff_id": person["id"]})
    me.post("/attendance/staff/close-shift", params={"staff_id": person["id"]})     # their own close: not an edit
    mine = [e["event"] for e in api.get("/attendance/staff/edit-events") if e["staff_id"] == person["id"]]
    assert sorted(mine) == ["Shift Closed", "Shift Resumed"], mine


def test_every_logged_save_has_a_name(app):
    missing = []
    for route in app.routes:
        for method in getattr(route, "methods", None) or []:
            key = f"{method} {route.path}"
            if method in ("POST", "PUT", "PATCH", "DELETE") and key not in work_report.NEVER_LOGGED:
                if key not in work_report.WORK and key not in work_report.NOT_WORK_NAMES:
                    missing.append(key)
    assert not missing, f"Give these a name in NOT_WORK_NAMES (work_report.py): {missing}"
    assert not set(work_report.NOT_WORK_NAMES) - work_report.NOT_WORK


def test_names_match_the_logged_route():
    import activity_tracker
    assert work_report.action_name("POST", activity_tracker.route_template("/drivers")) == "Driver added"
    assert work_report.action_name("POST", activity_tracker.route_template("/notifications/55/read")) == "Notification opened"
    assert work_report.action_name("POST", activity_tracker.route_template("/files/staff/12/aadhar")) == "Document uploaded"
    assert work_report.action_name(
        "POST", activity_tracker.route_template("/compliance-records/truck/7/insurance/undo-renewal")) == "Document renewal undone"
    assert work_report.action_name("GET", "/drivers") is None
