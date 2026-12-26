"""Claude connector: every change follows the relations between records. A link to a
missing or archived record is refused, whatever the action; deletes say what hangs on them."""
import re
from datetime import date, datetime

import pytest

import models
from mcp_helpers import Claude, new_admin
from mcp_server import links
from mcp_server.catalogue import actions, resolve, sendable
from test_mcp_changes import TODAY, change, prepare, world  # noqa: F401 — world is a fixture
from world import build_world, complete_and_close, create_driver, create_truck, fresh_trip, sheeted_trip, tag

# Look like links but aren't.
NOT_LINKS = {
    "item_id": "a row of the same record", "target_id": "checked by the ERP: a person or a chat group", "person_id": "RULES", "applicant_id": "RULES",
    "resource_id": "only for other roles; an Admin deletes directly", "fitment_id": "checked by the ERP against the truck",
    "fitment_ids": "checked by the ERP against the truck",
}
# Path parameters the ERP looks up itself, in one table, with a 404.
OWN_ROWS = {
    "origin_id", "price_id", "pricing_id", "vendor_category_id", "record_id", "remark_id", "holiday_id", "request_id", "proof_id", "log_id", "manufacturer_id",
    "event_id", "fitment_id", "preset_id", "fill_id", "emi_id", "payment_id", "tx_id", "repair_type_id", "sac_code_id", "req_id", "message_id", "category_id",
    "repair_id", "notice_id", "image_id", "todo_id", "paper_id",
}


@pytest.fixture(scope="module")
def claude(client, app):
    from database import SessionLocal
    with SessionLocal() as s:
        admin = new_admin(s)
    return Claude(client).connect(admin.username)


def fields(app):
    """(action, field name) of every value an action takes, however deep."""
    def walk(schema, defs, depth=0):
        schema = resolve(schema, defs)
        if schema.get("items"):
            yield from walk(schema["items"], defs, depth + 1)
        for name, inner in (schema.get("properties") or {}).items():
            yield name
            if depth < 4:
                yield from walk(inner, defs, depth + 1)
    for a in actions(app).values():
        if not a.changes:
            continue
        schema, defs, _ = a.body()
        names = {q.name for q in a.params()[1]}
        for name, inner in (sendable(schema, defs) if schema else {}).items():
            names |= {name, *walk(inner, defs)}
        for name in names:
            yield a.key, name


def test_every_link_field_is_dealt_with(app):
    """A new field ending in _id (or naming a truck, branch...) must be added to links.py, or to NOT_LINKS with the reason."""
    looks = re.compile(r"_ids?$|registration$|^branch(_name)?$|^trip_number$")
    left = {(a, n) for a, n in fields(app) if looks.search(n) and n not in links.FIELDS and n not in NOT_LINKS and a not in links.OWN_CHECKS
            and (a, n) not in {("POST /trucks", "truck_id")}}
    assert {x for x in left if x[1] not in {"registration", "registration_number"}} == set()
    paths = {p for a in actions(app).values() if a.changes for p in re.findall(r"\{(\w+_id)\}", a.path)}
    assert paths - set(links._PATH) - OWN_ROWS == set()


@pytest.fixture(scope="module")
def archived(api, world):
    """One archived record of each kind."""
    from database import SessionLocal
    db = SessionLocal()
    w = build_world(api)
    tyre = models.TyreInventory(brand="X", tyre_number=f"T-{tag()}")
    db.add(tyre)
    db.commit()
    trip, now = fresh_trip(api, world), datetime.now()
    rows = {links.TRUCK: db.get(models.Truck, w.truck2["id"]), links.DRIVER: db.get(models.Driver, w.driver2["id"]), links.VENDOR: db.get(models.Vendor, w.vendor["id"]),
            links.CUSTOMER: db.get(models.Customer, w.customer["id"]), links.TYRE: tyre, links.TRIP: db.get(models.Trip, trip["id"]),
            links.STAFF: new_admin(db), links.PLACE: models.CfsYardEntry(kind="YARD", name=f"Y-{tag()}")}
    db.add(rows[links.PLACE])
    for row in rows.values():
        row.deleted_at = now
    db.commit()
    yield rows
    db.close()


def test_no_action_takes_a_missing_or_archived_record(app, db, archived):
    """Every change action x every field that points at a record."""
    tried = 0
    for action, name in fields(app):
        target = links.EXCEPT.get((action, name), links.FIELDS.get(name))
        if target is None or action in links.OWN_CHECKS:
            continue
        kind, column = target
        path = {p: 0 for p in re.findall(r"\{(\w+)\}", action)}
        missing = "NO-SUCH" if column not in ("id",) else 99999999
        assert any("there is no" in p for p in links.check(db, action, path, {}, {name: missing}, None).problems), (action, name)
        nested = links.check(db, action, path, {}, {"items": [{name: missing}]}, None).problems
        assert any("items[0]" in p for p in nested), (action, name)
        if kind in archived:
            value = getattr(archived[kind], column)
            assert any("Archive" in p for p in links.check(db, action, path, {}, {name: value}, None).problems), (action, name)
            # An edit that leaves an old link as it was still goes through.
            kept = links.check(db, action, path, {}, {name: value}, {name: value})
            assert not any(p.startswith(f"{name}:") and "Archive" in p for p in kept.problems), (action, name)
        tried += 1
    assert tried > 30


def test_nothing_is_changed_on_an_archived_record(app, db, archived):
    tried = 0
    for a in actions(app).values():
        for name in re.findall(r"\{(\w+)\}", a.path) if a.changes else ():
            kind, where = links._PATH.get(name, (None, None))
            if kind not in archived or (where and a.path.split("/")[1] not in where) or a.path.endswith(("/restore", "/permanent")):
                continue
            path = {**{p: 0 for p in re.findall(r"\{(\w+)\}", a.path)}, name: archived[kind].id}
            assert any("Archive" in p for p in links.check(db, a.key, path, {}, {}, None).problems), a.key
            tried += 1
    assert tried > 50


def test_only_an_archived_record_is_deleted_for_good(claude, db, api, world):
    for action, name, row in (("DELETE /customers/{customer_id}/permanent", "customer_id", world.customer), ("DELETE /trucks/{truck_id}/permanent", "truck_id", world.truck),
                              ("DELETE /drivers/{driver_id}/permanent", "driver_id", world.driver), ("DELETE /vendors/{vendor_id}/permanent", "vendor_id", world.vendor),
                              ("DELETE /trips/{trip_id}/permanent", "trip_id", world.trip)):
        assert "isn't in the Archive" in prepare(claude, action, True, path={name: row["id"]})


def test_deleting_says_what_hangs_on_it(claude, api, world, db):
    trip = sheeted_trip(api, world)
    ready = prepare(claude, "DELETE /customers/{customer_id}", path={"customer_id": world.customer["id"]})
    assert any("trips" in w and "They stay" in w for w in ready["warnings"])
    api.delete(f"/trips/{trip['id']}", json={"reason": "x"})
    ready = prepare(claude, "DELETE /trips/{trip_id}/permanent", path={"trip_id": trip["id"]})
    assert any("deleted with it" in w and "trip sheets" in w for w in ready["warnings"])


def test_a_customer_with_trips_stays_in_the_archive(claude, api):
    w = build_world(api)
    api.delete(f"/customers/{w.customer['id']}")
    assert "can't be deleted for good" in prepare(claude, "DELETE /customers/{customer_id}/permanent", True, path={"customer_id": w.customer["id"]})


def test_a_truck_or_driver_on_the_road_stays(claude, api, world):
    trip = fresh_trip(api, world)
    truck = next(t for t in api.get("/trucks") if t["truck_id"] == trip["vehicle_id"])
    driver = next(d for d in api.get("/drivers") if d["driver_id"] == trip["driver_id"])
    assert trip["trip_id"] in prepare(claude, "DELETE /trucks/{truck_id}", True, path={"truck_id": truck["id"]})
    assert trip["trip_id"] in prepare(claude, "DELETE /drivers/{driver_id}", True, path={"driver_id": driver["id"]})
    said = prepare(claude, "PUT /trucks/{truck_id}", True, path={"truck_id": truck["id"]}, body={"truck_id": "CGI-NEW"})
    assert "code can't be changed" in said


def test_a_branch_in_use_stays(claude, api, world):
    create_truck(api, branch_registered_to=world.branch["name"])
    assert "Move them to another branch" in prepare(claude, "DELETE /branches/{branch_id}", True, path={"branch_id": world.branch["id"]})


def test_assigning_drivers(claude, api):
    act = "POST /drivers/assignments"
    truck, one, two = create_truck(api), create_driver(api), create_driver(api)
    change(claude, act, body={"driver_id": one["driver_id"], "vehicle_id": truck["truck_id"]})
    assert "already assigned" in prepare(claude, act, True, body={"driver_id": two["driver_id"], "vehicle_id": truck["truck_id"]})
    assert "no truck" in prepare(claude, act, True, body={"driver_id": two["driver_id"], "vehicle_id": "CGI-NO"})
    ready = prepare(claude, act, body={"driver_id": one["driver_id"], "vehicle_id": create_truck(api)["truck_id"]})
    assert any("moved from truck" in w for w in ready["warnings"]) and one["name"] in ready["related"]["driver_id"]


def test_a_closure_keeps_the_trips_truck_and_driver(claude, api, world):
    trip = fresh_trip(api, world)
    api.patch(f"/trips/{trip['id']}/status", json={"status": "Completed"})
    act, where = "POST /trips/{trip_id}/close", {"path": {"trip_id": trip["id"]}}
    body = {"trip_completed_date": TODAY, "hire_amount": 12000, "payment_type": "Credit"}
    assert "was booked with" in prepare(claude, act, True, body={**body, "vehicle_id": world.truck["truck_id"]}, **where)
    ready = prepare(claude, act, body=body, **where)
    assert {c["field"]: c["to"] for c in ready["changes"]}["vehicle_id"] == trip["vehicle_id"]


def test_a_trip_cant_go_back_on_the_road_with_a_busy_truck(claude, api, world):
    from world import create_trip
    trip = fresh_trip(api, world)
    api.patch(f"/trips/{trip['id']}/status", json={"status": "Cancelled"})
    act, where = "PATCH /trips/{trip_id}/status", {"path": {"trip_id": trip["id"]}, "body": {"status": "Assigned"}}
    prepare(claude, act, **where)
    other = create_trip(api, world, driver_id=trip["driver_id"], vehicle_id=trip["vehicle_id"])
    assert other["trip_id"] in prepare(claude, act, True, **where)


def test_people_and_their_trips(claude, api, world):
    trip = fresh_trip(api, world)
    driver = next(d for d in api.get("/drivers") if d["driver_id"] == trip["driver_id"])
    pay = {"person_type": "driver", "person_id": driver["id"], "type": "Advance", "amount": 500, "date": TODAY, "trip_number": trip["trip_id"]}
    act = "POST /finance/compensation/drivers"
    assert driver["name"] in prepare(claude, act, body=pay)["related"]["person_id"]
    assert "wasn't driven by" in prepare(claude, act, True, body={**pay, "person_id": world.driver["id"]})
    assert "no driver with id" in prepare(claude, act, True, body={**pay, "person_id": 99999999})
    leave = {"category": "Driver", "applicant_id": driver["id"], "applicant_name": driver["name"], "from_date": TODAY, "to_date": TODAY}
    prepare(claude, "POST /attendance/leave-requests", body=leave)
    prepare(claude, "POST /attendance/leave-requests", body={**leave, "applicant_name": driver["name"].split()[-1]})
    assert "not Somebody Else" in prepare(claude, "POST /attendance/leave-requests", True, body={**leave, "applicant_name": "Somebody Else"})


def test_a_route_of_another_customer(claude, api, world):
    w, act = build_world(api), "POST /customers/{customer_id}/pricing"
    said = prepare(claude, act, True, path={"customer_id": world.customer["id"]}, body={"customer_destination_id": w.destination["id"], "rate": 5})
    assert "isn't a route of" in said


def test_checked_again_when_saving(claude, api, db):
    truck, driver = create_truck(api), create_driver(api)
    ready = prepare(claude, "POST /drivers/assignments", body={"driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"]})
    api.delete(f"/trucks/{truck['id']}")
    said = claude.tool("apply_change", True, change_id=ready["change_id"])
    assert said.startswith("Not saved.") and "Archive" in said
    db.rollback()
    assert not db.query(models.DriverAssignment).filter_by(vehicle_id=truck["truck_id"]).count()
