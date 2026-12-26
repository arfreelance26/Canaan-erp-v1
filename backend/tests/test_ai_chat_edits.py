"""What each login's assistant can change (ai_chat/role_edits.py): its own pages' edits and fields, on the person's own Save, and nothing else."""
import json
import re
from datetime import datetime, timedelta, timezone

import pytest

import models
from ai_chat import role_edits
from conftest import headers_for
from mcp_helpers import new_admin
from mcp_server.catalogue import actions, resolve
from mcp_server.shaping import private
from test_ai_chat import ask, google  # noqa: F401 — a fixture
from test_ai_chat_roles import ROLES
from world import build_world, complete_and_close, create_driver, create_truck, fresh_trip

pytestmark = pytest.mark.usefixtures("google")

HAS = {
    "Commercial Manager": {"booking", "start_trip", "complete_trip", "customer", "route", "price", "driver", "assign_truck", "truck", "facility", "batta"},
    "Accounts": {"customer", "route", "price", "final_price"},
    "Yard Supervisor": {"deliver_sheet"},
    "Trip Sheet Register": {"receive_sheet", "reject_sheet"},
    "Maintenance": {"vendor"},
    "Auditor": set(),
}
HAS |= {"Assistant Commercial Manager": HAS["Commercial Manager"], "Yard Coordinator": HAS["Yard Supervisor"] | HAS["Maintenance"]}


def prepare(who, what, record, /, **values):
    return who.post("/ai-chat/tool", json={"name": "prepare_edit", "arguments": {"what": what, "record": str(record), "values": json.dumps(values, default=str)}})


def card(who, what, record, /, **values):
    reply = prepare(who, what, record, **values)
    assert reply["failed"] is False, reply
    return reply["change"]


def refused(who, what, record, /, **values) -> str:
    reply = prepare(who, what, record, **values)
    assert reply["failed"] is True and "change" not in reply, reply
    return reply["text"]


def save(who, change, **kw):
    return who.post(f"/ai-chat/changes/{change['change_id']}/save", **kw)


def approve(db, kind, record_id, person, hours=8):
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(models.EditApprovalRequest(staff_db_id=person.id, staff_name=person.name, resource_type=kind, resource_id=record_id, resource_name="x",
                                      action="Edit", reason="x", status="Approved", approved_at=now, expires_at=now + timedelta(hours=hours)))
    db.commit()


def test_every_edit_names_fields_the_erp_has_and_none_is_private(app):
    typed = {"driver", "truck"}                                      # given as a name or number, sent as the record's code
    for name, edit in role_edits.EDITS.items():
        action = actions(app)[edit.action]
        schema, defs, _ = action.body()
        known = set(resolve(schema, defs).get("properties", {})) if schema else set()
        assert set(edit.fields) - typed <= known, name
        assert not [f for f in edit.fields if private(f)], name


@pytest.mark.parametrize("role", ROLES)
def test_each_role_has_its_own_edits_and_no_other(api_as, google, role):  # noqa: F811
    assert set(role_edits.edits_for(role)) == HAS[role]
    who = api_as(role)
    ask(who)
    told = next((t["description"] for t in google.asked[-1].get("tools", []) if t["name"] == "prepare_edit"), "")
    assert set(re.findall(r"(\w+) \(record:", told)) == HAS[role]
    for name in set(role_edits.EDITS) - HAS[role]:
        reply = prepare(who, name, "1", x=1)
        assert reply["failed"] is True and "role" in reply["text"], name


def test_a_booking_is_edited_only_after_save_and_only_while_assigned(api_as, api, world):
    who, trip = api_as("Commercial Manager"), fresh_trip(api, world)
    now = lambda: api.get(f"/trips/{trip['id']}")
    change = card(who, "booking", trip["trip_id"], shipping_line="PYTEST LINE", booking_instructions="Call first")
    assert {c["field"] for c in change["changes"]} == {"shipping_line", "booking_instructions"}
    assert change["record"]["trip_id"] == trip["trip_id"] and now()["shipping_line"] != "PYTEST LINE"
    before = now()
    assert save(who, change)["saved"] is True
    moved = {k for k, v in now().items() if v != before[k]}
    assert moved == {"shipping_line", "booking_instructions"} or moved == {"shipping_line", "booking_instructions", "updated_at"}
    save(who, change, expect=409)                                    # once only
    assert save(who, card(who, "start_trip", trip["trip_id"]))["saved"] is True and now()["status"] == "Started"
    assert "only while it is Assigned" in refused(who, "booking", trip["trip_id"], shipping_line="X")
    assert "not Assigned" in refused(who, "start_trip", trip["trip_id"])


@pytest.mark.parametrize("field", ["transport_hire_amount", "driver_advance_amount", "vehicle_id", "driver_id", "status", "is_invoiced", "customer_id", "edit_context", "nonsense"])
def test_a_field_that_isnt_listed_is_refused(api_as, api, world, field):
    trip = fresh_trip(api, world)
    assert "can't be changed here" in refused(api_as("Commercial Manager"), "booking", trip["trip_id"], shipping_line="X", **{field: "1"})


def test_another_driver_needs_a_reason(api_as, api):
    who, w = api_as("Commercial Manager"), build_world(api)
    other = create_driver(api)
    assert "reason" in refused(who, "booking", w.trip["trip_id"], driver=other["driver_id"])
    change = card(who, "booking", w.trip["trip_id"], driver=other["driver_id"], driver_change_remark="Usual driver is ill")
    save(who, change)
    after = api.get(f"/trips/{w.trip['id']}")
    assert (after["driver_id"], after["driver_change_remark"]) == (other["driver_id"], "Usual driver is ill")


def test_container_numbers_are_checked(api_as, api, world):
    who, trip = api_as("Commercial Manager"), fresh_trip(api, world)
    assert "4 letters" in refused(who, "booking", trip["trip_id"], container_number="ABC123")
    assert "no such container" in refused(who, "booking", trip["trip_id"], container_number_1="ABCD1234567")


def test_records_that_need_an_approved_request(api_as, api, db, staff, world):
    who, person = api_as("Commercial Manager"), staff["Commercial Manager"]
    c = api.post("/customers", json={"name": f"Pytest Gate {datetime.now().timestamp()}", "customer_type": "Shipping"})
    edit = lambda: prepare(who, "customer", c["name"], is_gta="Yes")
    assert "approved edit request" in edit()["text"]
    approve(db, "Customer", c["id"], person, hours=-1)               # ran out
    approve(db, "Customer", c["id"], staff["Accounts"])              # someone else's
    assert "approved edit request" in edit()["text"]
    approve(db, "Customer", c["id"], person)
    change = edit()["change"]
    db.query(models.EditApprovalRequest).filter_by(resource_type="Customer", resource_id=c["id"], staff_db_id=person.id).delete()
    db.commit()
    save(who, change, expect=409)                                    # it ended before Save
    assert api.get(f"/customers/{c['id']}")["is_gta"] != "Yes"
    approve(db, "Customer", c["id"], person)
    save(who, edit()["change"])
    assert api.get(f"/customers/{c['id']}")["is_gta"] == "Yes"


def test_drivers_and_trucks_follow_their_pages(api_as, api):
    truck, driver = create_truck(api), create_driver(api)
    manager, assistant = api_as("Commercial Manager"), api_as("Assistant Commercial Manager")
    save(manager, card(manager, "driver", driver["driver_id"], license_expiry_date="2031-01-01"))
    assert api.get(f"/drivers/{driver['id']}")["license_expiry_date"] == "2031-01-01"
    assert "approved edit request" in refused(assistant, "driver", driver["driver_id"], license_expiry_date="2032-01-01")
    save(assistant, card(assistant, "truck", truck["registration_number"], model_name="PYTEST 9"))
    assert api.get(f"/trucks/{truck['id']}")["model_name"] == "PYTEST 9"
    save(manager, card(manager, "assign_truck", driver["driver_id"], truck=truck["registration_number"]))
    assert "assigned to another driver" in refused(manager, "assign_truck", create_driver(api)["driver_id"], truck=truck["registration_number"])


def test_prices(api_as, api):
    w, who, accounts = build_world(api), api_as("Commercial Manager"), api_as("Accounts")
    base, dest = f"/customers/{w.customer['id']}", w.destination["id"]
    assert "no price yet" in refused(who, "price", dest, rate=100)
    api.post(f"{base}/pricing", json={"customer_destination_id": dest, "rate": 1000})
    api.post(f"{base}/final-pricing", json={"customer_destination_id": dest, "customer_destination": w.destination["destination_name"], "actual_hire_amount": 1000, "accounts_hire_amount": 900})
    save(who, card(who, "price", dest, rate=1500))
    assert float(api.get(f"{base}/pricing")[0]["rate"]) == 1500
    assert "rupees" in refused(who, "price", dest, rate=-1)
    save(who, card(who, "route", dest, approx_distance_km=55))
    save(accounts, card(accounts, "final_price", dest, accounts_hire_amount=950))
    assert float(api.get(f"{base}/final-pricing")[0]["accounts_hire_amount"]) == 950
    assert "can't be changed" in refused(accounts, "final_price", dest, actual_hire_amount=1)


def test_default_batta(api_as, api):
    w, who = build_world(api), api_as("Commercial Manager")
    change = card(who, "batta", w.branch["name"], trip_type="LOCAL", cargo_type="20FT CONTAINER", amount=700)
    assert {c["field"] for c in change["changes"]} == {"trip_type", "cargo_type", "amount"}
    save(who, change)
    assert [r["amount"] for r in api.get("/default-batta-rates") if r["branch_id"] == w.branch["id"]] == [700]
    assert "one of" in refused(who, "batta", w.branch["name"], trip_type="MOON", cargo_type="20FT CONTAINER", amount=1)


def test_the_paper_sheet_moves_through_its_own_roles(api_as, api, world):
    trip, yard, register = fresh_trip(api, world), api_as("Yard Supervisor"), api_as("Trip Sheet Register")
    assert "completed" in refused(yard, "deliver_sheet", trip["trip_id"])
    complete_and_close(api, trip)
    assert "delivered" in refused(register, "receive_sheet", trip["trip_id"])
    save(yard, card(yard, "deliver_sheet", trip["trip_id"]))
    save(register, card(register, "reject_sheet", trip["trip_id"], reason="Torn"))
    save(yard, card(yard, "deliver_sheet", trip["trip_id"]))
    save(register, card(register, "receive_sheet", trip["trip_id"]))
    assert api.get(f"/trips/{trip['id']}")["trip_sheet_received"] is True


def test_a_vendor_and_a_facility_need_approval(api_as, api, db, staff, world):
    maintenance, manager = api_as("Maintenance"), api_as("Commercial Manager")
    assert "approved edit request" in refused(maintenance, "vendor", world.vendor["name"], category="Tyres")
    approve(db, "Vendor", world.vendor["id"], staff["Maintenance"])
    save(maintenance, card(maintenance, "vendor", world.vendor["name"], category="Tyres"))
    place = api.post("/cfs-yard", json={"kind": "CFS", "name": f"PYTEST CFS {datetime.now().timestamp()}"})
    assert "approved edit request" in refused(manager, "facility", place["name"], pincode="628001")
    approve(db, "CfsYardEntry", place["id"], staff["Commercial Manager"])
    save(manager, card(manager, "facility", place["name"], pincode="628001"))
    assert "approved edit request" in refused(manager, "facility", place["name"], pincode="628002")      # one save per approval


def test_a_card_is_saved_only_by_its_own_person_in_the_same_role(client, api_as, api, db, world):
    trip, person = fresh_trip(api, world), new_admin(db, role="Commercial Manager")
    headers = headers_for(person)
    post = lambda path, **body: client.post(path, headers=headers, json=body)
    change = post("/ai-chat/tool", name="prepare_edit", arguments={"what": "booking", "record": trip["trip_id"], "values": '{"vessel_name": "PYTEST"}'}).json()["change"]
    save(api_as("Commercial Manager"), change, expect=409)           # someone else, same role
    save(api, change, expect=409)
    person.software_designation = "Accounts"
    db.commit()
    assert post(f"/ai-chat/changes/{change['change_id']}/save").status_code == 409
    assert api.get(f"/trips/{trip['id']}")["vessel_name"] != "PYTEST"


def test_what_an_admin_prepared_isnt_saved_once_no_longer_one(client, api, db, world):
    trip, person = fresh_trip(api, world), new_admin(db)
    headers = headers_for(person)
    change = client.post("/ai-chat/tool", headers=headers, json={"name": "prepare_change", "arguments": {
        "action": "PUT /trips/{trip_id}", "path": json.dumps({"trip_id": trip["id"]}), "body": '{"vessel_name": "PYTEST"}'}}).json()["change"]
    person.software_designation = "Commercial Manager"
    db.commit()
    assert client.post(f"/ai-chat/changes/{change['change_id']}/save", headers=headers).status_code == 409
    assert api.get(f"/trips/{trip['id']}")["vessel_name"] != "PYTEST"
