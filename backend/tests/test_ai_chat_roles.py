"""What each login's assistant can reach (ai_chat/role_tools.py): its own role's records and nothing else."""
import json
import re
from datetime import date, timedelta
from pathlib import Path

import pytest

from ai_chat import pages, role_tools
from mcp_helpers import new_admin
from mcp_server.changes import WRITE_TOOLS
from mcp_server.tools import TOOLS
from test_ai_chat import ask, google  # noqa: F401 — a fixture
from world import build_world, create_driver, create_truck, fresh_trip, sheeted_trip

ROLES = ("Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance", "Yard Supervisor", "Trip Sheet Register", "Yard Coordinator", "Auditor")
PERIOD = {"date_from": (date.today() - timedelta(days=300)).isoformat(), "date_to": (date.today() + timedelta(days=60)).isoformat()}
EVERY_NAME = {*TOOLS, *WRITE_TOOLS, *role_tools.LOOK_UPS}


def use(who, name, **arguments):
    return who.post("/ai-chat/tool", json={"name": name, "arguments": arguments})


def found(who, name, **arguments):
    reply = use(who, name, **arguments)
    assert reply["failed"] is False, reply
    return json.loads(reply["text"])


def fields_in(node) -> set[str]:
    """Every field name in an answer, column names included."""
    if isinstance(node, dict):
        return {*node, *(node["columns"] if isinstance(node.get("columns"), list) else []), *(f for v in node.values() for f in fields_in(v))}
    return {f for v in node for f in fields_in(v)} if isinstance(node, list) else set()


def arguments_for(name, world, trip_id):
    return {"find_trips": PERIOD, "trip_totals": PERIOD, "driver_attendance": {"date_from": PERIOD["date_from"], "date_to": date.today().isoformat()},
            "fuel_report": PERIOD, "maintenance_report": PERIOD, "driver_pay": {**PERIOD, "driver_id": world.driver["driver_id"]},
            "get_trip": {"trip_id": trip_id}, "customer_routes": {"customer_id": world.customer["id"]}}.get(name, {})


def test_the_pages_are_the_menus():
    """A page given to or taken from a role in the menu must be here too."""
    menu = (Path(__file__).parents[2] / "frontend/src/lib/nav-config.ts").read_text()
    block = menu[menu.index("export const ROLE_HREFS"):]
    menus = {(a or b): set(re.findall(r'"(/[^"]*)"', hrefs)) for a, b, hrefs in re.findall(r'^  (?:"([^"]+)"|(\w+)): \[(.*?)^  \],', block, re.S | re.M)}
    assert len(menus) == 7
    for page, roles in pages.PAGE_ROLES.items():
        assert set(roles) == {role for role, hrefs in menus.items() if page in hrefs}, page


@pytest.mark.parametrize("role", ROLES)
def test_each_role_reaches_its_own_tools_and_no_other(api_as, google, world, api, role):  # noqa: F811
    who, trip = api_as(role), fresh_trip(api, world)
    ask(who, tools=sorted(EVERY_NAME), connector=True)               # what the browser claims doesn't count
    offered = {t["name"] for t in google.asked[0].get("tools", [])}
    mine = set(role_tools.look_ups_for(role))
    assert offered == set(role_tools.names_for(role))
    for name in mine:
        assert use(who, name, **arguments_for(name, world, trip["trip_id"]))["failed"] is False, name
    for name in EVERY_NAME - mine:
        assert use(who, name) == {"text": "This isn't in this person's role.", "failed": True}, name


MONEY_NOT_THEIRS = {"summary", "invoice", "invoiced", "invoiced_hire", "to_invoice", "to_invoice_hire", "waived", "invoice_no", "is_invoiced",
                    "accounts_price", "accounts_hire_amount", "actual_hire_amount", "profit"}


def test_a_commercial_manager_sees_no_profit_invoice_or_final_price(api_as, api, google, world):  # noqa: F811
    trip = sheeted_trip(api, world)
    for role in pages.MANAGERS:
        who = api_as(role)
        for name in role_tools.look_ups_for(role):
            seen = fields_in(found(who, name, **arguments_for(name, world, trip["trip_id"])))
            assert not seen & MONEY_NOT_THEIRS, (name, seen & MONEY_NOT_THEIRS)
        rows = found(who, "find_trips", search=trip["trip_id"])["rows"]
        assert rows[0]["trip_id"] == trip["trip_id"] and rows[0]["hire"] is not None and rows[0]["expense"] is not None
    accounts = found(api_as("Accounts"), "find_trips", search=trip["trip_id"])
    assert "invoice" in accounts["rows"][0] and "to_invoice_hire" in accounts["totals"] and "summary" not in fields_in(accounts)


def test_the_yard_sees_no_hire(api_as, api, google, world):  # noqa: F811
    trip = sheeted_trip(api, world)
    for role, sees in (("Yard Supervisor", False), ("Yard Coordinator", False), ("Trip Sheet Register", True)):
        who = api_as(role)
        seen = fields_in(found(who, "get_trip", trip_id=trip["trip_id"])) | fields_in(found(who, "get_trips"))
        assert ("transport_hire_amount" in seen) is sees and not seen & MONEY_NOT_THEIRS
    assert set(found(api_as("Yard Supervisor"), "get_pending_work")) == {"pending_sheet_collection"}
    assert set(found(api_as("Accounts"), "get_pending_work")) == {"pending_verification", "pending_invoice"}


def test_the_role_is_the_one_in_the_database_now(client, db, google):  # noqa: F811
    from conftest import headers_for
    person = new_admin(db, role="Commercial Manager")
    headers = headers_for(person)
    call = lambda name: client.post("/ai-chat/tool", headers=headers, json={"name": name}).json()
    assert call("list_drivers")["failed"] is False
    person.software_designation = "Yard Supervisor"                  # the login still says Commercial Manager
    db.commit()
    assert call("list_drivers")["failed"] is True and call("get_trips")["failed"] is False
    client.post("/ai-chat/turn", headers=headers, json={"steps": [{"type": "user_input", "content": "hi"}]})
    assert "role: Yard Supervisor" in google.asked[-1]["system_instruction"]


def test_nobody_but_an_admin_can_change_anything(api_as, google):  # noqa: F811
    for role in ROLES:
        who = api_as(role)
        assert use(who, "prepare_change", action="POST /vendors", body='{"name": "x"}')["failed"] is True
        who.post("/ai-chat/changes/" + "0" * 16 + "/save", expect=409)


def test_what_is_refused_is_written_down(api_as, db, google):  # noqa: F811
    import models
    use(api_as("Yard Supervisor"), "company_snapshot")
    db.rollback()
    row = db.query(models.AuditLog).filter(models.AuditLog.event == "ai_chat.tool").order_by(models.AuditLog.id.desc()).first()
    assert (row.outcome, row.resource, row.actor_role) == ("denied", "company_snapshot", "Yard Supervisor")


def test_free_trucks_and_drivers(api_as, api, google):  # noqa: F811
    who, truck, driver = api_as("Commercial Manager"), create_truck(api), create_driver(api)
    api.post("/drivers/assignments", json={"driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"]})
    [row] = found(who, "free_trucks_and_drivers", search=truck["registration_number"])["rows"]
    assert (row["free"], row["on_trip"], row["driver_id"]) == (True, None, driver["driver_id"])
    busy = build_world(api)                                          # its truck is on a trip
    number = busy.truck["registration_number"]
    assert found(who, "free_trucks_and_drivers", search=number)["rows"] == []
    [row] = found(who, "free_trucks_and_drivers", search=number, only_free=False)["rows"]
    assert (row["free"], row["on_trip"]) == (False, busy.trip["trip_id"])


def test_a_trip_is_found_by_its_trucks_number(api_as, api, google, world):  # noqa: F811
    trip = fresh_trip(api, world)
    number = next(t["registration_number"] for t in api.get("/trucks") if t["truck_id"] == trip["vehicle_id"])
    rows = found(api_as("Yard Supervisor"), "get_trips", search=f"{number[:4]} {number[4:]}")["rows"]
    rows = rows["rows"] if isinstance(rows, dict) else [list(r.values()) for r in rows]
    assert any(trip["trip_id"] in r for r in rows)
