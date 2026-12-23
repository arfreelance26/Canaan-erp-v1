"""Claude connector: changing the ERP. Nothing is saved before apply_change, what
is saved is what was shown, and it goes through the ERP's own checks."""
import json
import threading
from datetime import date, timedelta

import pytest
from fastapi.routing import APIRoute

import models
from mcp_helpers import Claude, new_admin
from mcp_server import catalogue, grants, shaping
from mcp_server.changes import WRITE_TOOLS
from world import container_no, create_driver, create_truck, fresh_trip, complete_and_close, sheeted_trip, tag

TODAY = date.today().isoformat()


@pytest.fixture(scope="module")
def admin(app):
    from database import SessionLocal
    with SessionLocal() as s:
        return new_admin(s)


@pytest.fixture(scope="module")
def claude(client, admin):
    return Claude(client).connect(admin.username)


def prepare(claude, action, failed=False, **parts):
    return claude.tool("prepare_change", failed, action=action, **parts)


def change(claude, action, **parts):
    """Prepared, agreed to, saved."""
    ready = prepare(claude, action, **parts)
    assert ready["saved"] is False
    done = claude.tool("apply_change", change_id=ready["change_id"])
    assert done["saved"] is True
    return ready, done


def row_of(db, change_id):
    db.rollback()
    return db.query(models.McpChange).filter(models.McpChange.public_id == change_id).one()


# ── Who may change things ───────────────────────────────────────────────────

def test_without_the_switch_a_connection_only_reads(client, admin, monkeypatch):
    monkeypatch.setenv("MCP_WRITE", "0")
    c = Claude(client).register()
    assert client.get("/.well-known/oauth-protected-resource").json()["scopes_supported"] == ["erp.read"]
    assert "It can't change anything" in client.get("/oauth/authorize", params=c.request()).text
    c.keep(c.exchange(c.code(admin.username)))

    def reads_only():
        names = {t["name"] for t in c.rpc("tools/list").json()["result"]["tools"]}
        said = c.rpc("initialize", {"protocolVersion": "2025-11-25"}).json()["result"]["instructions"]
        called = c.rpc("tools/call", {"name": "apply_change", "arguments": {"change_id": "0" * 16}}).json()
        return not names & set(WRITE_TOOLS) and "Nothing can be changed" in said and called["error"]["message"] == "Unknown tool."
    assert reads_only()
    # Switched on later: they agreed to reading only, so they must connect again.
    monkeypatch.setenv("MCP_WRITE", "1")
    assert reads_only()


def test_agreeing_to_changes(client, claude, monkeypatch):
    c = Claude(client).register()
    assert "add, edit and delete records in the live ERP" in client.get("/oauth/authorize", params=c.request()).text
    assert client.get("/.well-known/oauth-authorization-server").json()["scopes_supported"] == ["erp.read", "erp.write"]
    names = {t["name"] for t in claude.rpc("tools/list").json()["result"]["tools"]}
    assert set(WRITE_TOOLS) <= names
    # Switching it off takes it away from everyone at once.
    monkeypatch.setenv("MCP_WRITE", "0")
    assert "error" in claude.rpc("tools/call", {"name": "apply_change", "arguments": {"change_id": "0" * 16}}).json()


# ── The catalogue ───────────────────────────────────────────────────────────

def test_every_changing_endpoint_is_either_open_or_closed_on_purpose(app):
    unknown = {catalogue.segment(r.path) for r in app.routes if isinstance(r, APIRoute) and r.methods - {"GET", "HEAD"}} \
        - catalogue.AREAS - set(catalogue.CLOSED)
    assert not unknown, f"Add to AREAS or CLOSED in mcp_server/catalogue.py: {unknown}"


def test_what_stays_closed(app):
    known = catalogue.actions(app)
    assert not [k for k in known if catalogue.segment(k.split(" ")[1]) in catalogue.CLOSED]
    for key in ("PUT /settings/device-lock", "POST /edit-approvals", "POST /staff/{staff_id}/freeze", "POST /notices/{notice_id}/images"):
        assert key not in known
    for key in ("POST /trips", "PUT /trips/{trip_id}", "DELETE /trips/{trip_id}", "POST /staff", "POST /drivers", "POST /party-halt/{trip_id}/paid"):
        assert key in known
    for key, a in known.items():
        assert not [f for f in catalogue.sendable(*a.body()[:2]) if catalogue.SIGN_IN_FIELDS.search(f)] if a.changes else True


def test_every_action_can_be_described(claude, app):
    for key in catalogue.actions(app):
        text = claude.rpc("tools/call", {"name": "describe_action", "arguments": {"action": key}}).json()["result"]
        assert text["isError"] is False, f"{key}: {text}"
        assert json.loads(text["content"][0]["text"])["action"] == key


def test_finding_actions(claude):
    got = claude.tool("find_actions", search="trip delete", kind="change")
    assert "DELETE /trips/{trip_id}" in {r["action"] for r in got["rows"]}
    assert claude.tool("find_actions", area="vendors")["page"]["total_rows"] > 5
    assert "find_actions" in claude.tool("describe_action", True, action="POST /auth/login")


# ── Booking, editing and deleting a trip ────────────────────────────────────

def booking(w, truck, driver, **extra):
    return {"booking_created_date": TODAY, "scheduled_date": TODAY, "trip_category": "LOCAL", "movement_category": "Own Fleet",
            "customer_id": w.customer["id"], "shipper_consignee": "PT SHIPPER", "cargo_classification": "IMPORT",
            "container_specification": "40 FT CONTAINER", "driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"],
            "origin": w.origin_name, "destination": w.destination["destination_name"], "transport_hire_amount": 12000,
            "driver_compensation_type": None, "driver_advance_amount": None, "driver_advance_payment_method": None, **extra}


@pytest.fixture()
def free_pair(api, world):
    truck, driver = create_truck(api), create_driver(api)
    api.post("/drivers/assignments", json={"driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"]})
    return truck, driver


def test_booking_a_trip(claude, api, db, world, free_pair, admin):
    before = db.query(models.Trip).count()
    ready = prepare(claude, "POST /trips", body=booking(world, *free_pair, container_number=container_no()))
    db.rollback()
    assert db.query(models.Trip).count() == before, "preparing must not save"
    assert "driver_advance_amount" in ready["left_empty"] and any("driver app" in w for w in ready["warnings"])

    done = claude.tool("apply_change", change_id=ready["change_id"])
    trip = api.get(f"/trips/{done['record']['id']}")
    assert trip["trip_id"].startswith("TRP-") and trip["booking_reference_no"].startswith("CGI/") and trip["status"] == "Assigned"
    assert trip["driver_id"] == free_pair[1]["driver_id"] and float(trip["transport_hire_amount"]) == 12000
    db.rollback()
    assert db.query(models.Trip).count() == before + 1
    history = db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == trip["id"]).one()
    assert (history.event, history.actor_name) == ("Booking Created", admin.name)


def test_a_booking_must_say_what_the_form_asks(claude, world, free_pair):
    body = booking(world, *free_pair)
    del body["transport_hire_amount"], body["vehicle_id"]
    said = prepare(claude, "POST /trips", True, body=body)
    assert "transport_hire_amount" in said and "vehicle_id" in said


def test_the_erps_own_checks_decide(claude, api, db, world):
    """The truck is already on a trip: refused on saving, with the ERP's reason."""
    ready = prepare(claude, "POST /trips", body=booking(world, world.truck, world.driver))
    before = db.query(models.Trip).count()
    said = claude.tool("apply_change", True, change_id=ready["change_id"])
    assert said.startswith("Not saved.") and len(said) > 20
    db.rollback()
    assert db.query(models.Trip).count() == before and row_of(db, ready["change_id"]).status == "failed"
    assert "Prepare it again" in claude.tool("apply_change", True, change_id=ready["change_id"])


def test_editing_a_trip_changes_only_what_was_asked(claude, api, world):
    trip = fresh_trip(api, world, internal_remarks="keep me")
    ready, _ = change(claude, "PUT /trips/{trip_id}", path={"trip_id": trip["id"]}, body={"cargo_weight": "21"})
    assert ready["record"]["trip_id"] == trip["trip_id"]
    assert ready["changes"] == [{"field": "cargo_weight", "from": trip["cargo_weight"], "to": "21"}]
    after = api.get(f"/trips/{trip['id']}")
    moved = {k for k in after if after[k] != trip.get(k)}
    assert moved <= {"cargo_weight", "updated_at", "version"}, moved
    assert "Nothing to change" in prepare(claude, "PUT /trips/{trip_id}", True, path={"trip_id": trip["id"]}, body={"cargo_weight": "21.0"})


def test_a_small_edit_doesnt_reset_the_billing_switch(claude, api, world):
    """Without its category, the schema would turn billing back on for a Shifting trip."""
    trip = fresh_trip(api, world, trip_category="SHIFTING", is_billing_applicable=False, bill_to=None, payment_type=None)
    assert trip["is_billing_applicable"] is False
    change(claude, "PUT /trips/{trip_id}", path={"trip_id": trip["id"]}, body={"internal_remarks": "x"})
    after = api.get(f"/trips/{trip['id']}")
    assert after["is_billing_applicable"] is False and after["trip_category"] == "SHIFTING"


def test_deleting_and_restoring_a_trip(claude, api, world):
    trip = fresh_trip(api, world)
    where = {"path": {"trip_id": trip["id"]}}
    assert "reason" in prepare(claude, "DELETE /trips/{trip_id}", True, **where)
    ready, _ = change(claude, "DELETE /trips/{trip_id}", body={"reason": "booked twice"}, **where)
    assert ready["record"]["trip_id"] == trip["trip_id"]
    assert trip["id"] in api.get("/trips/deleted-ids")
    change(claude, "POST /trips/{trip_id}/restore", **where)
    assert trip["id"] not in api.get("/trips/deleted-ids")


def test_forever_is_said(claude, api, world):
    trip = fresh_trip(api, world)
    api.delete(f"/trips/{trip['id']}", json={"reason": "x"})
    assert any("no restore" in w for w in prepare(claude, "DELETE /trips/{trip_id}/permanent", path={"trip_id": trip["id"]})["warnings"])


# ── Saves that replace the whole record ─────────────────────────────────────

def test_editing_a_lorry_receipt_keeps_the_rest(claude, api, world):
    trip = fresh_trip(api, world)
    api.patch(f"/trips/{trip['id']}/lr", json={"lr_consignor": "ACME", "lr_consignee": "ZED", "lr_value": "900"})
    ready, _ = change(claude, "PATCH /trips/{trip_id}/lr", path={"trip_id": trip["id"]}, body={"lr_consignee": "NEW"})
    assert [c["field"] for c in ready["changes"]] == ["lr_consignee"]
    after = api.get(f"/trips/{trip['id']}")
    assert (after["lr_consignor"], after["lr_consignee"], after["lr_value"]) == ("ACME", "NEW", "900")


def test_editing_a_trip_sheet_keeps_the_rest(claude, api, world):
    trip = sheeted_trip(api, world)
    before = api.get(f"/trips/{trip['id']}/sheet")
    change(claude, "POST /trips/{trip_id}/sheet", path={"trip_id": trip["id"]}, body={"other_expenses": 75})
    after = api.get(f"/trips/{trip['id']}/sheet")
    assert float(after["other_expenses"]) == 75
    for f in ("trip_sheet_no", "trip_sheet_date", "start_km", "end_km", "hire_amount"):
        assert after[f] == before[f], f


def test_a_first_trip_sheet_takes_nothing_from_the_trip_unseen(claude, api, world):
    trip = fresh_trip(api, world)
    complete_and_close(api, trip)
    ready = prepare(claude, "POST /trips/{trip_id}/sheet", path={"trip_id": trip["id"]}, body={"trip_sheet_date": TODAY, "start_km": 1000, "end_km": 1040})
    assert {c["field"] for c in ready["changes"]} == {"trip_sheet_date", "start_km", "end_km"} and "hire_amount" in ready["left_empty"]


# ── Other records ───────────────────────────────────────────────────────────

def test_a_vendor_from_start_to_finish(claude, api):
    name = f"Claude Vendor {tag()}"
    _, made = change(claude, "POST /vendors", body={"name": name, "contact_number": "9876501234"})
    vendor = {"vendor_id": made["record"]["id"]}
    seen = claude.tool("read_record", action="GET /vendors/{vendor_id}", path=vendor)["record"]
    assert seen["name"] == name and "contact_number" not in seen
    ready, _ = change(claude, "PUT /vendors/{vendor_id}", path=vendor, body={"name": name + " B", "contact_number": "9876509999"})
    assert {"field": "contact_number", "from": shaping.HIDDEN, "to": "9876509999"} in ready["changes"]
    after = api.get(f"/vendors/{vendor['vendor_id']}")
    assert after["name"] == name + " B" and after["contact_number"] == "9876509999"
    change(claude, "DELETE /vendors/{vendor_id}", path=vendor)
    assert vendor["vendor_id"] in api.get("/vendors/deleted-ids")


def test_a_new_driver_has_no_login(claude, api, db):
    code = claude.tool("read_record", action="GET /drivers/next-id")["record"]["driver_id"]
    ready, made = change(claude, "POST /drivers", body={"driver_id": code, "name": f"Claude Driver {tag()}"})
    assert "password" not in json.dumps(ready)
    row = db.get(models.Driver, made["record"]["id"])
    assert row.password_hash and row.username is None
    assert "password" not in row_of(db, ready["change_id"]).request


def test_an_endpoint_that_takes_a_form(claude, api, world):
    trip = sheeted_trip(api, world)
    said = prepare(claude, "POST /party-halt/{trip_id}/paid", True, path={"trip_id": trip["id"]}, body={"amount": "10"})
    assert "received_on" in said
    ready = prepare(claude, "POST /party-halt/{trip_id}/paid", path={"trip_id": trip["id"]}, body={"received_on": TODAY, "amount": "10"})
    assert "proof" not in json.dumps(ready["changes"])
    said = claude.tool("apply_change", True, change_id=ready["change_id"])      # reaches the ERP, which has no halt charge on this trip
    assert said.startswith("Not saved.") and "received_on" not in said


# ── What it refuses ─────────────────────────────────────────────────────────

@pytest.mark.parametrize("body", [{"password": "Hunter2-long"}, {"username": "boss"}, {"software_designation": "Admin"}])
def test_sign_in_details_cant_be_changed(claude, admin, db, body):
    said = prepare(claude, "PUT /staff/{staff_id}", True, path={"staff_id": admin.id}, body=body)
    assert "only changed in the ERP" in said


@pytest.mark.parametrize("parts, says", [
    ({"action": "PUT /vendors/{vendor_id}", "path": {"vendor_id": 1}, "body": {"nmae": "x"}}, "no such field"),
    ({"action": "PUT /vendors/{vendor_id}", "path": {"vendor_id": "abc"}, "body": {"name": "x"}}, "path.vendor_id"),
    ({"action": "PUT /vendors/{vendor_id}", "body": {"name": "x"}}, "vendor_id is needed"),
    ({"action": "PUT /vendors/{vendor_id}", "path": {"vendor_id": 1, "x": 2}, "body": {"name": "x"}}, "unknown x"),
    ({"action": "DELETE /tyre-range-config/{tyre_type}", "path": {"tyre_type": "../trips/1"}}, "can't be used"),
    ({"action": "DELETE /tyre-range-config/{tyre_type}", "path": {"tyre_type": "a?b=1"}}, "can't be used"),
    ({"action": "POST /vendors", "body": {}}, "name"),
    ({"action": "POST /vendors", "body": {"name": "Pay (hidden) Ltd"}}, "hidden from you"),
    ({"action": "GET /vendors"}, "only reads"),
    ({"action": "POST /auth/login", "body": {}}, "no such action"),
])
def test_mistakes_are_explained(claude, parts, says):
    assert says in claude.tool("prepare_change", True, **parts)


def test_reading_cannot_change(claude):
    assert "prepare_change" in claude.tool("read_record", True, action="DELETE /vendors/{vendor_id}", path={"vendor_id": 1})


# ── Saved once, by the same person, while still true ────────────────────────

def test_saved_only_once_even_if_asked_twice_at_the_same_time(claude, api):
    name = f"Once {tag()}"
    ready = prepare(claude, "POST /vendors", body={"name": name})
    replies = []

    def go():
        replies.append(claude.rpc("tools/call", {"name": "apply_change", "arguments": {"change_id": ready["change_id"]}}).json()["result"]["isError"])
    threads = [threading.Thread(target=go) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(replies) == [False, True, True, True]
    assert len([v for v in api.get("/vendors") if v["name"] == name]) == 1
    assert "already saved" in claude.tool("apply_change", True, change_id=ready["change_id"])


def test_a_prepared_change_expires(claude, api, monkeypatch):
    ready = prepare(claude, "POST /vendors", body={"name": f"Late {tag()}"})
    from mcp_server import changes
    real = grants.now
    monkeypatch.setattr(changes, "now", lambda: real() + timedelta(minutes=16))
    assert "too long ago" in claude.tool("apply_change", True, change_id=ready["change_id"])


def test_another_connection_cant_use_it(claude, client, db):
    ready = prepare(claude, "POST /vendors", body={"name": f"Mine {tag()}"})
    other = Claude(client).connect(new_admin(db).username)
    assert "no such prepared change" in other.tool("apply_change", True, change_id=ready["change_id"])
    assert "isError" in json.dumps(claude.rpc("tools/call", {"name": "apply_change", "arguments": {"change_id": "x"}}).json())


def test_refused_if_someone_else_changed_it_meanwhile(claude, api, world):
    trip = fresh_trip(api, world, internal_remarks="one")
    ready = prepare(claude, "PUT /trips/{trip_id}", path={"trip_id": trip["id"]}, body={"internal_remarks": "claude"})
    api.put(f"/trips/{trip['id']}", json={**trip, "internal_remarks": "a person"})
    assert "Someone changed internal_remarks" in claude.tool("apply_change", True, change_id=ready["change_id"])
    assert api.get(f"/trips/{trip['id']}")["internal_remarks"] == "a person"


def test_losing_admin_rights_stops_a_prepared_change(client, api, db):
    person = new_admin(db)
    c = Claude(client).connect(person.username)
    ready = prepare(c, "POST /vendors", body={"name": f"Gone {tag()}"})
    person.software_designation = "Accounts"
    db.commit()
    assert c.rpc("tools/call", {"name": "apply_change", "arguments": {"change_id": ready["change_id"]}}).status_code == 401


def test_a_crash_while_saving_is_not_called_a_refusal(claude, db, monkeypatch):
    from mcp_server.erp import Erp, ErpBroke
    ready = prepare(claude, "POST /vendors", body={"name": f"Crash {tag()}"})

    async def broken(*a, **k):
        raise ErpBroke("x")
    monkeypatch.setattr(Erp, "send", broken)
    assert "may or may not have been saved" in claude.tool("apply_change", True, change_id=ready["change_id"])
    assert row_of(db, ready["change_id"]).status == "unsure"


# ── What is kept about it ───────────────────────────────────────────────────

def test_changes_are_recorded_as_the_admins_work(claude, db, admin, monkeypatch):
    import activity_tracker
    import main
    logged, sent = [], []
    monkeypatch.setattr(activity_tracker, "record_request", lambda method, path, *a, **k: logged.append((method, path)))
    monkeypatch.setattr(main.ws_manager, "emit_soon", lambda *a, **k: sent.append(a))
    phone = "9812345670"
    ready, done = change(claude, "POST /vendors", body={"name": f"Logged {tag()}", "contact_number": phone})
    assert logged == [("POST", "/vendors")]                       # only the save, not Claude's reading
    assert ("data_changed", {"resource": "vendors", "path": "/vendors"}) in sent        # open pages refresh
    kept = row_of(db, ready["change_id"])
    assert kept.status == "saved" and kept.staff_id == admin.id and kept.action == "POST /vendors" and phone not in kept.request
    details = [d for (d,) in db.query(models.AuditLog.detail).filter(models.AuditLog.actor_id == admin.id)]
    assert any("Logged" in d for d in details) and not any(phone in d for d in details)


def test_numbers_inside_text_are_hidden():
    hide = shaping.without_numbers
    for text in ("Phone: 9876543210 -> 98765 43211", "PAN ABCDE1234F", "GST 33ABCDE1234F1Z5", "a/c 123456789012", "Aadhaar 1234 5678 9012", "SBIN0001234"):
        assert not any(ch.isdigit() for ch in hide(text)), hide(text)
    for text in ("TRP-3051", "CGI/231226/001/26-27", "MSCU1234567", "TN09AB1234", "2026-12-23T10:20:30.123456", "125000.50", "8765432109.25", "TN 01 AB 1234"):
        assert hide(text) == text
    assert shaping.private("accountNumber") and shaping.private("gst_number") and not shaping.private("discount_amount")
