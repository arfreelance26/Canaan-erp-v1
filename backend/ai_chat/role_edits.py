"""What everyone but an Admin can change from the chat, and only that.

One tool, `prepare_edit`. Each edit below names the page it belongs to, so only a
role with that page has it (role_tools.PAGE_ROLES), and the fields it may set;
anything else is refused here, on the server. The rules the page itself keeps
(an approved edit request, only while a trip is Assigned...) are kept here too,
because the ERP's own endpoints leave several of them to the page.

Preparing saves nothing: the person gets a card and saves it with their own press
(mcp_server/changes.py). Role, approval and rules are all checked again then.
Not here on purpose: what the page's form works out from other fields (truck,
route, hire, batta), adding, deleting, and private details."""
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Awaitable, Callable

from pydantic import Field
from starlette.concurrency import run_in_threadpool

import models
from ai_chat.pages import MANAGERS, opens
from database import SessionLocal
from mcp_server.changes import ApplyArgs, PrepareArgs, apply_change, prepare_change
from mcp_server.erp import Erp, ErpError
from mcp_server.shaping import pick, scrub
from mcp_server.tools import Args, Tool
from security import has_role

NAME = "prepare_edit"
NOT_THEIRS = "Changing this isn't in this person's role."


@dataclass(frozen=True)
class Ready:
    """The record found, and what the ERP's endpoint is to be sent."""
    path: dict
    present: dict
    body: dict = field(default_factory=dict)


@dataclass(frozen=True)
class Edit:
    title: str
    action: str                     # the ERP endpoint, "PUT /trips/{trip_id}"
    pages: tuple[str, ...]
    record: str                     # how the AI names the record
    fields: tuple[str, ...]
    shows: str                      # what the card says about the record
    build: Callable[[Erp, str, dict], Awaitable[Ready]]


EDITS: dict[str, Edit] = {}


def _edit(title: str, action: str, *pages: str, record: str, fields: str = "", shows: str):
    def add(fn):
        EDITS[fn.__name__] = Edit(title, action, pages, record, tuple(fields.split()), shows, fn)
        return fn
    return add


def edits_for(role: str) -> dict[str, Edit]:
    return {name: e for name, e in EDITS.items() if opens(role, *e.pages)}


# ── Finding the record ──────────────────────────────────────────────────────

def _plain(value) -> str:
    return re.sub(r"[\s-]", "", str(value or "")).lower()


def _one(rows: list[dict], said: str, names: str, what: str) -> dict:
    """The one row they mean: an exact code or name, else a part only one has. Never a guess."""
    wanted, names = _plain(said), names.split()
    if not wanted:
        raise ErpError(f"Which {what}?")
    exact = [r for r in rows if any(_plain(r.get(n)) == wanted for n in names)]
    found = exact or [r for r in rows if any(wanted in _plain(r.get(n)) for n in names)]
    if len(found) == 1:
        return found[0]
    if not found:
        raise ErpError(f"There is no {what} {said}.")
    raise ErpError(f"Several match {said}: {', '.join(' '.join(str(r.get(n)) for n in names) for r in found[:8])}. Ask which one.")


async def _trip(erp: Erp, code: str) -> dict:
    code = code.strip().upper()
    found = next((t for t in await erp.get("/trips", search=code, limit=100) if str(t["trip_id"]).upper() == code), None)
    if found is None:
        raise ErpError(f"There is no trip {code}.")
    return found


def _approved(kind: str, record_id: int, staff_id: int) -> bool:
    A = models.EditApprovalRequest
    with SessionLocal() as db:
        q = db.query(A.id).filter(A.resource_type == kind, A.resource_id == record_id, A.staff_db_id == staff_id, A.action == "Edit",
                                  A.status == "Approved", A.expires_at > datetime.now(timezone.utc).replace(tzinfo=None))
        if kind == "CfsYardEntry":                      # one save per approval, as routers/cfs_yard.py has it
            q = q.filter(A.used_at.is_(None))
        return q.first() is not None


async def _needs_approval(erp: Erp, kind: str, record_id: int, page: str, *, free: tuple[str, ...] = ()) -> None:
    """The page asks these roles for an approved edit request first."""
    if not (free and has_role(erp.admin.role, free)) and not await run_in_threadpool(_approved, kind, record_id, erp.admin.id):
        raise ErpError(f"Editing this needs an approved edit request first. They send it with Edit on {page}; once approved, it can be changed here.")


# ── Trips ───────────────────────────────────────────────────────────────────

_CONTAINER = re.compile(r"[A-Z]{4}\d{7}")
_TRIP = "trip_id status booking_reference_no scheduled_date origin destination truck_registration driver_name"


@_edit("Edit booking", "PUT /trips/{trip_id}", "/trips/assign", record="trip ID, only while Assigned",
       fields="scheduled_date shipper_consignee container_number container_number_1 container_number_2 cargo_weight cargo_reference "
              "release_order_reference shipping_line vessel_name booking_instructions driver driver_change_remark", shows=_TRIP)
async def booking(erp: Erp, record: str, v: dict) -> Ready:
    trip = await _trip(erp, record)
    if trip["status"] != "Assigned":
        raise ErpError(f"{trip['trip_id']} is {trip['status']}. A booking is changed on Assign Trips only while it is Assigned.")
    two = trip["container_specification"] == "2 X 20 FEET CONTAINERS"
    for name in [n for n in v if n.startswith("container_number")]:
        if trip["container_specification"] == "OPEN LOAD CARGO" or (name == "container_number") is two:
            raise ErpError(f"{trip['trip_id']} is {trip['container_specification']}: "
                           + ("give container_number_1 and container_number_2." if two else "it has no such container number."))
        v[name] = _plain(v[name]).upper()
        if v[name] and not _CONTAINER.fullmatch(v[name]):
            raise ErpError(f"{v[name]} isn't a container number: 4 letters and 7 digits.")
    if "cargo_weight" in v and trip.get("open_load_hire_type") == "Ton Based":
        raise ErpError("This trip's hire is worked out from its weight. Change the weight on Assign Trips.")
    if "driver" in v:
        driver = _one(await erp.get("/drivers"), str(v.pop("driver")), "driver_id name", "driver")
        given = str(v.get("driver_change_remark") or "").strip()
        if driver["driver_id"] not in await run_in_threadpool(_drivers_of, trip["vehicle_id"]) and not given:
            raise ErpError(f"{driver['name']} isn't the driver assigned to this truck. Ask for the reason (driver_change_remark).")
        v["driver_id"] = driver["driver_id"]
    elif "driver_change_remark" in v:
        raise ErpError("driver_change_remark goes with a new driver.")
    return Ready({"trip_id": trip["id"]}, trip, {**v, "edit_context": "BookingSheet"})


def _drivers_of(truck: str | None) -> set[str]:
    A = models.DriverAssignment
    with SessionLocal() as db:
        return {code for (code,) in db.query(A.driver_id).filter(A.vehicle_id == truck)}


def _step(status: str, to: str):
    async def build(erp: Erp, record: str, v: dict) -> Ready:
        trip = await _trip(erp, record)
        if trip["status"] != status:
            raise ErpError(f"{trip['trip_id']} is {trip['status']}, not {status}.")
        return Ready({"trip_id": trip["id"]}, trip, {"status": to})
    return build


EDITS["start_trip"] = Edit("Mark trip as started", "PATCH /trips/{trip_id}/status", ("/trips/assign",), "trip ID", (), _TRIP, _step("Assigned", "Started"))
EDITS["complete_trip"] = Edit("Mark trip as completed", "PATCH /trips/{trip_id}/status", ("/trips/current",), "trip ID", (), _TRIP, _step("Started", "Completed"))


@_edit("Mark trip sheet as delivered", "POST /trips/{trip_id}/collect-sheet", "/trips/sheet-collection", record="trip ID", shows=_TRIP)
async def deliver_sheet(erp: Erp, record: str, v: dict) -> Ready:
    trip = await _trip(erp, record)
    if trip["status"] != "Completed" or not trip["has_closure"]:
        raise ErpError(f"{trip['trip_id']} isn't completed and closed yet.")
    if trip["trip_sheet_collected"]:
        raise ErpError(f"{trip['trip_id']}'s sheet is already marked as delivered.")
    return Ready({"trip_id": trip["id"]}, trip, {"collected": True})


async def _delivered(erp: Erp, record: str) -> dict:
    trip = await _trip(erp, record)
    if not trip["trip_sheet_collected"]:
        raise ErpError(f"{trip['trip_id']}'s sheet isn't marked as delivered yet.")
    if trip["trip_sheet_received"]:
        raise ErpError(f"{trip['trip_id']}'s sheet is already marked as received.")
    return trip


@_edit("Mark trip sheet as received", "POST /trips/{trip_id}/receive-sheet", "/trips/reconciliation", record="trip ID", shows=_TRIP)
async def receive_sheet(erp: Erp, record: str, v: dict) -> Ready:
    trip = await _delivered(erp, record)
    return Ready({"trip_id": trip["id"]}, trip)


@_edit("Reject trip sheet", "POST /trips/{trip_id}/reject-sheet", "/trips/reconciliation", record="trip ID", fields="reason", shows=_TRIP)
async def reject_sheet(erp: Erp, record: str, v: dict) -> Ready:
    trip = await _delivered(erp, record)
    if not str(v.get("reason") or "").strip():
        raise ErpError("Ask why the sheet is rejected.")
    return Ready({"trip_id": trip["id"]}, trip, v)


# ── Customers ───────────────────────────────────────────────────────────────

@_edit("Edit customer", "PUT /customers/{customer_id}", "/resources/customers", record="customer name",
       fields="name customer_type is_gta applicable_for_e_invoice", shows="name customer_type")
async def customer(erp: Erp, record: str, v: dict) -> Ready:
    row = _one(await erp.get("/customers"), record, "name", "customer")
    await _needs_approval(erp, "Customer", row["id"], "Our Customers")
    return Ready({"customer_id": row["id"]}, row, v)


async def _route(erp: Erp, record: str) -> tuple[int, dict]:
    """(the customer's id, the route), by the route_id customer_routes gives."""
    def owner() -> int | None:
        D = models.CustomerDestination
        with SessionLocal() as db:
            return db.query(D.customer_id).filter(D.id == int(record)).scalar()

    customer_id = await run_in_threadpool(owner) if re.fullmatch(r"\d{1,9}", record.strip()) else None
    if customer_id is None:
        raise ErpError("Look the route up with customer_routes and give its route_id.")
    row = next((r for r in await erp.get(f"/customers/{customer_id}/destinations") if r["id"] == int(record)), None)
    if row is None:
        raise ErpError("There is no such route.")
    return customer_id, {**row, "name": f"{row['origin_address'] or row['origin_state'] or '—'} → {row['destination_name'] or row['destination_address'] or '—'}"}


@_edit("Edit customer route", "PUT /customers/{customer_id}/destinations/{dest_id}", "/resources/customers", record="route_id",
       fields="approx_distance_km weight_in_tons status", shows="name")
async def route(erp: Erp, record: str, v: dict) -> Ready:
    customer_id, row = await _route(erp, record)
    return Ready({"customer_id": customer_id, "dest_id": row["id"]}, row, {**v, **({"distance_source": "typed"} if "approx_distance_km" in v else {})})


async def _priced(erp: Erp, record: str, kind: str) -> tuple[int, dict]:
    customer_id, row = await _route(erp, record)
    prices = [p for p in await erp.get(f"/customers/{customer_id}/{kind}") if p["customer_destination_id"] == row["id"]]
    if len(prices) != 1:
        raise ErpError(f"This route has {'no price yet' if not prices else 'several prices'}. That is done on Our Customers.")
    return customer_id, {**prices[0], "name": row["name"]}


def _amounts(v: dict, *names: str) -> None:
    for name in names:
        try:
            wrong = name in v and not 0 <= float(v[name]) < 100_000_000
        except (TypeError, ValueError):
            wrong = True
        if wrong:
            raise ErpError(f"{name}: give the amount in rupees.")


@_edit("Edit customer price", "PUT /customers/{customer_id}/pricing/{price_id}", "/resources/customers", record="route_id",
       fields="rate commission_amount remarks status", shows="name")
async def price(erp: Erp, record: str, v: dict) -> Ready:
    customer_id, row = await _priced(erp, record, "pricing")
    _amounts(v, "rate", "commission_amount")
    return Ready({"customer_id": customer_id, "price_id": row["id"]}, row, v)


@_edit("Edit final customer price", "PUT /customers/{customer_id}/final-pricing/{pricing_id}", "/trips/verification", record="route_id",
       fields="accounts_hire_amount", shows="name")
async def final_price(erp: Erp, record: str, v: dict) -> Ready:
    customer_id, row = await _priced(erp, record, "final-pricing")
    _amounts(v, "accounts_hire_amount")
    return Ready({"customer_id": customer_id, "pricing_id": row["id"]}, row, v)


# ── Drivers, trucks, facilities, vendors, batta ─────────────────────────────

@_edit("Edit driver", "PUT /drivers/{driver_id}", "/resources/drivers", record="driver name or ID",
       fields="name date_of_joining license_expiry_date", shows="driver_id name")
async def driver(erp: Erp, record: str, v: dict) -> Ready:
    row = _one(await erp.get("/drivers"), record, "driver_id name", "driver")
    await _needs_approval(erp, "Driver", row["id"], "Our Drivers", free=("Commercial Manager",))
    return Ready({"driver_id": row["id"]}, row, v)


@_edit("Assign truck to driver", "POST /drivers/assignments", "/trips/assign-drivers", record="driver name or ID", fields="truck", shows="driver_id name")
async def assign_truck(erp: Erp, record: str, v: dict) -> Ready:
    who = _one(await erp.get("/drivers"), record, "driver_id name", "driver")
    truck = _one([t for t in await erp.get("/trucks") if not t["disposal_type"]], str(v.get("truck") or ""), "registration_number truck_id", "truck")
    holders = await run_in_threadpool(_drivers_of, truck["truck_id"])
    if holders == {who["driver_id"]}:
        raise ErpError(f"{truck['registration_number']} is already assigned to {who['name']}.")
    if holders:
        raise ErpError(f"{truck['registration_number']} is assigned to another driver ({', '.join(sorted(holders))}). Unassign it on Assign Drivers first.")
    return Ready({}, who, {"driver_id": who["driver_id"], "vehicle_id": truck["truck_id"]})


@_edit("Edit truck", "PUT /trucks/{truck_id}", "/resources/fleet", record="truck number",
       fields="manufacturer model_name year_of_manufacture truck_type fuel_capacity branch_registered_to branch_change_note", shows="truck_id registration_number")
async def truck(erp: Erp, record: str, v: dict) -> Ready:
    row = _one(await erp.get("/trucks"), record, "registration_number truck_id", "truck")
    await _needs_approval(erp, "Truck", row["id"], "Our Fleet", free=MANAGERS)
    if "branch_registered_to" in v:
        v["branch_registered_to"] = _one(await erp.get("/branches"), str(v["branch_registered_to"]), "name", "branch")["name"]
        if not str(v.get("branch_change_note") or "").strip():
            raise ErpError("Ask why the branch changes (branch_change_note).")
    elif "branch_change_note" in v:
        raise ErpError("branch_change_note goes with a new branch.")
    return Ready({"truck_id": row["id"]}, row, v)


@_edit("Edit facility", "PUT /cfs-yard/{entry_id}", "/resources/facilities", record="facility name", fields="name pincode", shows="name kind")
async def facility(erp: Erp, record: str, v: dict) -> Ready:
    row = _one(await erp.get("/cfs-yard"), record, "name", "facility")
    await _needs_approval(erp, "CfsYardEntry", row["id"], "Our Facilities")
    return Ready({"entry_id": row["id"]}, row, v)


@_edit("Edit vendor", "PUT /vendors/{vendor_id}", "/resources/vendors", record="vendor name", fields="name category", shows="name category")
async def vendor(erp: Erp, record: str, v: dict) -> Ready:
    row = _one(await erp.get("/vendors"), record, "name", "vendor")
    await _needs_approval(erp, "Vendor", row["id"], "Our Vendors")
    return Ready({"vendor_id": row["id"]}, row, v)


@_edit("Edit default batta", "PUT /default-batta-rates", "/admin/default-batta", record="branch name",
       fields="trip_type cargo_type amount", shows="name")
async def batta(erp: Erp, record: str, v: dict) -> Ready:
    from routers.default_batta import DEFAULT_BATTA_CARGO_TYPES, DEFAULT_BATTA_TRIP_TYPES
    branch = _one(await erp.get("/branches"), record, "name", "branch")
    for name, known in (("trip_type", DEFAULT_BATTA_TRIP_TYPES), ("cargo_type", DEFAULT_BATTA_CARGO_TYPES)):
        if v.get(name) not in known:
            raise ErpError(f"{name} is one of: {', '.join(known)}.")
    if "amount" not in v:
        raise ErpError("Ask for the amount.")
    _amounts(v, "amount")
    return Ready({}, branch, {**v, "branch_id": branch["id"]})


# ── The tool ────────────────────────────────────────────────────────────────

class EditArgs(Args):
    what: str = Field(max_length=40, description="One of the edits listed.")
    record: str = Field(min_length=1, max_length=120, description="Which one, as listed.")
    values: dict = Field(default_factory=dict)


async def _check(erp: Erp, what: str, record: str, values: dict) -> tuple[Edit, Ready]:
    """Everything that decides whether this person may do this now. Run when preparing and again when saving."""
    edit = edits_for(erp.admin.role).get(what)
    if edit is None:
        raise ErpError(NOT_THEIRS)
    if extra := [f for f in values if f not in edit.fields]:
        raise ErpError(f"{', '.join(map(str, extra))} can't be changed here. This takes: {', '.join(edit.fields) or 'no values'}.")
    if edit.fields and not values:
        raise ErpError("Ask what to change it to.")
    return edit, await edit.build(erp, record, dict(values))


async def _prepare(erp: Erp, args: EditArgs) -> dict:
    edit, ready = await _check(erp, args.what, args.record, args.values)
    found = await prepare_change(erp, PrepareArgs(action=edit.action, path=ready.path, body=ready.body))
    # Nothing beyond what was allowed above may be on the change, whatever the ERP added to it.
    if extra := [c["field"] for c in found["changes"] if c["field"] not in ready.body]:
        raise ErpError(f"This would also change {', '.join(extra)}. Do it on the page.")
    await run_in_threadpool(_mark, found["change_id"], erp.admin.id, args)
    return {"change_id": found["change_id"], "action": edit.action, "title": edit.title, "record": pick(ready.present, edit.shows),
            "changes": [c for c in found["changes"] if c["field"] not in ("edit_context", "distance_source", "branch_id")],
            "warnings": found["warnings"], "next": ""}


def _mark(change_id: str, staff_id: int, args: EditArgs) -> None:
    """Keeps what was asked with the change, to be checked again when it is saved."""
    C = models.McpChange
    with SessionLocal() as db:
        row = db.query(C).filter(C.public_id == change_id, C.staff_id == staff_id).one()
        row.request = json.dumps({**json.loads(row.request), "edit": args.model_dump()}, ensure_ascii=False, default=str)
        db.commit()


def _asked(change_id: str, staff_id: int) -> tuple[dict | None, dict]:
    C = models.McpChange
    with SessionLocal() as db:
        row = db.query(C.request, C.status).filter(C.public_id == change_id, C.grant_id == 0, C.staff_id == staff_id).first()
    if row is None:
        raise ErpError("There is no such prepared change.")
    request = json.loads(row.request)
    return (request.get("edit") if row.status == "prepared" else None), request


async def save(erp: Erp, change_id: str) -> dict:
    """Saves what this person was shown, on their own press, if they may still do it. ErpError says why not."""
    asked, request = await run_in_threadpool(_asked, change_id, erp.admin.id)
    if asked:
        edit, ready = await _check(erp, asked["what"], asked["record"], asked["values"])
        if ready.path != request["values"]:
            raise ErpError("The record changed after this was prepared. Nothing was saved. Ask again.")
        shows = edit.shows
    elif request.get("edit") is None and "values" in request:       # prepared some other way, e.g. while they were an Admin
        raise ErpError(NOT_THEIRS)
    else:
        shows = ""
    done = await apply_change(erp, ApplyArgs(change_id=change_id))   # says so if it was saved, or tried, before
    return scrub({"saved": True, "action": done["action"], "title": edit.title if asked else done["title"], "record": pick(done.get("record") or {}, shows) or None})


def tool_for(role: str) -> Tool | None:
    """This role's edits, listed in the tool's own description."""
    mine = edits_for(role)
    if not mine:
        return None
    lines = "; ".join(f"{name} (record: {e.record}{'; values: ' + ', '.join(e.fields) if e.fields else ''})" for name, e in mine.items())
    return Tool(NAME, "Prepare an edit", f"Checks one change and shows it to the person with a Save button. Saves nothing itself. `what` is one of: {lines}.",
                EditArgs, _prepare, False)
