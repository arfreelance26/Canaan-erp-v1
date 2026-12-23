"""Relations of every change made through Claude: the records a change names must
exist, not be archived, and belong together; a delete says what hangs on the record.

Many links are plain text or numbers the database doesn't guard (a trip's truck and
driver codes, a truck's branch, an EMI's registration), and the pages prevent wrong
ones with pick-lists. Claude has no pick-list, so they are checked here.

Booking, editing a trip and the trip sheet have their own fuller checks (relations.py).
`test_mcp_links.py` fails if an action gets a link field that isn't dealt with here."""
import re
from dataclasses import dataclass
from typing import Any, Callable

from fastapi import HTTPException
from sqlalchemy import func, inspect
from sqlalchemy.orm import Session, load_only

import models
from mcp_server.relations import Findings


# ── The kinds of record, and how each is named ──────────────────────────────

@dataclass(frozen=True)
class Kind:
    model: Any
    word: str
    names: tuple[str, ...]          # columns to call it by


TRUCK = Kind(models.Truck, "truck", ("truck_id", "registration_number"))
DRIVER = Kind(models.Driver, "driver", ("driver_id", "name"))
STAFF = Kind(models.Staff, "staff member", ("staff_id", "name"))
CUSTOMER = Kind(models.Customer, "customer", ("name",))
VENDOR = Kind(models.Vendor, "vendor", ("name",))
TRIP = Kind(models.Trip, "trip", ("trip_id",))
TYRE = Kind(models.TyreInventory, "tyre", ("tyre_number",))
PLACE = Kind(models.CfsYardEntry, "CFS / Yard entry", ("name",))
BRANCH = Kind(models.Branch, "branch", ("name",))
ROUTE = Kind(models.CustomerDestination, "route", ("destination_name", "destination_state"))
JOB = Kind(models.MaintenanceJob, "maintenance job", ("code_no",))
MOVEMENT = Kind(models.DocumentMovement, "document movement", ("id",))


def _find(db: Session, kind: Kind, column: str, value):
    """The row with only the columns needed here (some tables hold photos), or None."""
    M = kind.model
    wanted = {"id", *kind.names, column, *(c for c in _EXTRA.get(M, ()))} | ({"deleted_at"} if hasattr(M, "deleted_at") else set())
    return db.query(M).options(load_only(*(getattr(M, c) for c in wanted))).filter(getattr(M, column) == value).first()


_EXTRA = {models.Trip: ("vehicle_id", "driver_id", "customer_id", "status", "is_invoiced"), models.CustomerDestination: ("customer_id", "status"),
          models.TyreInventory: ("discarded_at",), models.Truck: ("disposal_type",)}


def _name(kind: Kind, row) -> str:
    return f"{kind.word} " + " ".join(dict.fromkeys(str(v) for c in kind.names if (v := getattr(row, c, None)) not in (None, "")))


def _archived(row) -> bool:
    return getattr(row, "deleted_at", None) is not None


# ── The record in the path ──────────────────────────────────────────────────

# {parameter: (its kind, the first path segments where it means that)}; None = everywhere.
_PATH = {
    "truck_id": (TRUCK, None), "customer_id": (CUSTOMER, None), "vendor_id": (VENDOR, None), "trip_id": (TRIP, None), "tyre_id": (TYRE, None),
    "driver_id": (DRIVER, None), "staff_id": (STAFF, None), "entry_id": (PLACE, {"cfs-yard"}), "job_id": (JOB, None), "movement_id": (MOVEMENT, None),
    "branch_id": (BRANCH, None), "dest_id": (ROUTE, None),
}


def _in_path(db: Session, action: str, path: dict) -> dict[str, tuple[Kind, Any]]:
    segment = action.split("/")[1]
    out = {}
    for name, value in path.items():
        kind, where = _PATH.get(name, (None, None))
        if kind and (where is None or segment in where) and str(value).isdigit():
            row = _find(db, kind, "id", int(value))
            if row is not None:                 # the ERP itself says when there is none
                out[name] = (kind, row)
    return out


# ── Fields that point at another record ─────────────────────────────────────

# {field: (kind, the column it holds)}, wherever the field is in the body or query.
FIELDS = {
    "truck_id": (TRUCK, "id"), "vehicle_id": (TRUCK, "truck_id"), "truck_registration": (TRUCK, "registration_number"),
    "driver_id": (DRIVER, "driver_id"), "staff_id": (STAFF, "id"), "receiver_id": (STAFF, "id"), "vendor_id": (VENDOR, "id"),
    "tyre_id": (TYRE, "id"), "trip_id": (TRIP, "id"), "from_trip_id": (TRIP, "id"), "trip_number": (TRIP, "trip_id"),
    "customer_destination_id": (ROUTE, "id"), "branch_id": (BRANCH, "id"), "branch_registered_to": (BRANCH, "name"), "branch": (BRANCH, "name"),
    "branch_name": (BRANCH, "name"), "from_id": (PLACE, "id"), "to_id": (PLACE, "id"),
}
# The same field name meaning something else: None = the record's own code.
EXCEPT = {
    ("POST /trucks", "truck_id"): None, ("PUT /trucks/{truck_id}", "truck_id"): None, ("POST /drivers", "driver_id"): None, ("POST /staff", "staff_id"): None,
    ("POST /trucks/{truck_id}/branch-change", "trip_id"): (TRIP, "trip_id"),
}
# Checked in relations.py.
OWN_CHECKS = {"POST /trips", "PUT /trips/{trip_id}", "POST /trips/{trip_id}/sheet"}


def _values(body, prefix: str = ""):
    """(field name, where it is, value) of everything in the body, however deep."""
    if isinstance(body, dict):
        for k, v in body.items():
            at = f"{prefix}.{k}" if prefix else k
            if isinstance(v, (dict, list)):
                yield from _values(v, at)
            else:
                yield k, at, v
    elif isinstance(body, list):
        for i, v in enumerate(body):
            yield from _values(v, f"{prefix}[{i}]")


def _references(db: Session, action: str, sent: dict, present: dict | None, f: Findings) -> dict[str, tuple[Kind, Any]]:
    """Each record the values name. What an edit leaves as it was isn't asked about: it may have been archived since."""
    before = {(k, str(v)) for k, _, v in _values(present or {})}
    found = {}
    for name, at, value in _values(sent):
        target = EXCEPT.get((action, name), FIELDS.get(name))
        if target is None or value in (None, "") or (name, str(value)) in before:
            continue
        kind, column = target
        row = _find(db, kind, column, value)
        if row is None:
            f.problems.append(f"{at}: there is no {kind.word} {value}.")
        elif _archived(row):
            f.problems.append(f"{at}: {_name(kind, row)} is {'sold' if getattr(row, 'disposal_type', None) == 'Sold' else 'in the Archive'}.")
        else:
            found[name] = (kind, row)
            f.related[at] = _name(kind, row)
    return found


# ── What hangs on a record ──────────────────────────────────────────────────

# Links held as text or a number, without a foreign key: {model: [(table, its column, the record's column, word)]}.
_LOOSE = {
    models.Truck: [(models.Trip, "vehicle_id", "truck_id", "trips"), (models.DriverAssignment, "vehicle_id", "truck_id", "driver assignments"),
                   (models.EmiRecord, "truck_registration", "registration_number", "EMI records"), (models.DocumentMovement, "truck_id", "id", "document movements")],
    models.Driver: [(models.Trip, "driver_id", "driver_id", "trips"), (models.CompensationTransaction, "person_id", "id", "salary / advance entries")],
    models.Staff: [(models.CompensationTransaction, "person_id", "id", "salary / advance entries"), (models.DocumentMovement, "receiver_id", "id", "document movements")],
    models.Branch: [(models.Truck, "branch_registered_to", "name", "trucks"), (models.Staff, "branch", "name", "staff")],
    models.VendorCategory: [(models.Vendor, "category", "name", "vendors")],
    models.MaintenanceCategory: [(models.MaintenanceRecord, "maintenance_type", "name", "maintenance records"),
                                 (models.MaintenanceJob, "maintenance_type", "name", "maintenance jobs")],
    models.Trip: [(models.Trip, "return_of_trip_id", "id", "trips linked after it"), (models.CompensationTransaction, "trip_number", "trip_id", "salary / advance entries")],
}
_PERSON = {models.Driver: "driver", models.Staff: "staff"}
_NOT_WORTH_SAYING = re.compile(r"event|history|_seen|reaction|usage|session|chat|note_|^notes$|notices|summon|todos|^events$|freeze|grants")


def dependents(db: Session, row) -> dict[str, tuple[int, str]]:
    """{what: (how many, what a permanent delete does to them: CASCADE, SET NULL or '' for a text link)}."""
    M, out = type(row), {}
    table = inspect(M).local_table
    for other in models.Base.metadata.sorted_tables:
        if _NOT_WORTH_SAYING.search(other.name):
            continue
        for key in other.foreign_keys:
            if key.column.table is table:
                q = db.query(func.count()).select_from(other).filter(key.parent == getattr(row, key.column.name))
                if "deleted_at" in other.c:
                    q = q.filter(other.c.deleted_at.is_(None))
                if n := q.scalar():
                    out[other.name.replace("_", " ")] = (n, key.ondelete or "")
    for T, column, own, word in _LOOSE.get(M, ()):
        value = getattr(row, own)
        if value in (None, ""):
            continue
        q = db.query(func.count()).select_from(T).filter(getattr(T, column) == value)
        if T is models.CompensationTransaction and M in _PERSON:
            q = q.filter(T.person_type == _PERSON[M])
        if hasattr(T, "deleted_at"):
            q = q.filter(T.deleted_at.is_(None))
        if n := q.scalar():
            out[word] = (n, "")
    return out


def _on_the_road(db: Session, column: str, code) -> str | None:
    from routers.trips import ACTIVE_STATUSES
    T = models.Trip
    row = db.query(T.trip_id, T.status).filter(getattr(T, column) == code, T.status.in_(ACTIVE_STATUSES), T.deleted_at.is_(None)).first()
    return f"{row.trip_id} ({row.status})" if row else None


def _removal(db: Session, kind: Kind, row, *, forever: bool, f: Findings) -> None:
    """Before a delete or sale."""
    M, name = kind.model, _name(kind, row)
    soft = hasattr(M, "deleted_at")
    if forever and soft and not _archived(row):
        f.problems.append(f"The {name} isn't in the Archive. Only an archived record can be deleted for good: delete it the ordinary way first.")
        return
    if M in (models.Truck, models.Driver) and not forever:
        trip = _on_the_road(db, *(("vehicle_id", row.truck_id) if M is models.Truck else ("driver_id", row.driver_id)))
        if trip:
            f.problems.append(f"The {name} is on trip {trip}. Finish or reassign that trip first.")
            return
    if M is models.TyreInventory:
        F = models.TyreFitmentRecord
        reg = db.query(models.Truck.registration_number).join(F, F.truck_id == models.Truck.id).filter(F.tyre_id == row.id, F.removed_odometer.is_(None)).scalar()
        if reg:
            f.problems.append(f"The {name} is fitted on {reg}. Remove it from the truck first.")
            return
    hangs = dependents(db, row)
    if M is models.Branch and (used := [f"{n} {what}" for what, (n, _) in hangs.items() if what in ("trucks", "staff")]):
        f.problems.append(f"{' and '.join(used)} belong to the {name}. Move them to another branch first.")
        return
    if M is models.Customer and forever:
        # Archived trips hold the customer too, and the database refuses.
        trips = db.query(func.count(models.Trip.id)).filter(models.Trip.customer_id == row.id).scalar()
        if trips:
            f.problems.append(f"The {name} has {trips} trips, so it can't be deleted for good. It can stay in the Archive.")
            return
    if not hangs:
        return
    if soft and not forever:
        f.warnings.append(f"The {name} has {_list(hangs)}. They stay, but it can't be picked for new work until it is restored.")
        return
    for how, says in (("CASCADE", "These are deleted with it"), ("SET NULL", "These stay but lose their link to it"), ("", "These stay but still name it")):
        if some := {k: v for k, v in hangs.items() if v[1] == how}:
            f.warnings.append(f"{says}: {_list(some)}.")


def _list(hangs: dict) -> str:
    return ", ".join(f"{n:,} {what}" for what, (n, _) in hangs.items())


# ── Rules of single actions ─────────────────────────────────────────────────

RULES: dict[str, Callable] = {}


def _rule(*actions: str):
    def add(fn):
        RULES.update(dict.fromkeys(actions, fn))
        return fn
    return add


@_rule("POST /drivers/assignments")
def _assignment(db, path, body, found, f):
    truck, driver = found.get("vehicle_id"), found.get("driver_id")
    if not truck or not driver:
        return
    truck, driver, A = truck[1], driver[1], models.DriverAssignment
    other = db.query(models.Driver.name).join(A, A.driver_id == models.Driver.driver_id).filter(
        A.vehicle_id == truck.truck_id, A.driver_id != driver.driver_id).first()
    if other:
        f.problems.append(f"{truck.registration_number} is already assigned to {other.name}. Remove that assignment first (DELETE /drivers/assignments/{{driver_id_str}}).")
    was = db.query(A.vehicle_id).filter(A.driver_id == driver.driver_id).scalar()
    if was and was != truck.truck_id:
        f.warnings.append(f"{driver.name} is moved from truck {was}.")
        if trip := _on_the_road(db, "driver_id", driver.driver_id):
            f.warnings.append(f"{driver.name} is on trip {trip}.")


@_rule("DELETE /drivers/assignments/{driver_id_str}")
def _unassign(db, path, body, found, f):
    if trip := _on_the_road(db, "driver_id", path["driver_id_str"]):
        f.warnings.append(f"This driver is on trip {trip}.")


@_rule("PUT /trucks/{truck_id}")
def _truck_edit(db, path, body, found, f):
    row = path["_rows"].get("truck_id", (None, None))[1]
    if row is None:
        return
    # Trips, assignments and EMIs hold these as text; nothing carries a change over.
    if body.get("truck_id") not in (None, "", row.truck_id):
        f.problems.append(f"A truck's code can't be changed: its trips and driver are tied to {row.truck_id}.")
    if body.get("registration_number") not in (None, "", row.registration_number):
        n = db.query(func.count(models.EmiRecord.id)).filter(models.EmiRecord.truck_registration == row.registration_number).scalar()
        if n:
            f.warnings.append(f"{n} EMI records still name {row.registration_number}. Change them too.")


@_rule("POST /trucks/{truck_id}/branch-change")
def _branch_for_a_trip(db, path, body, found, f):
    row, trip = path["_rows"].get("truck_id", (None, None))[1], found.get("trip_id")
    if row is not None and trip and trip[1].vehicle_id != row.truck_id:
        f.problems.append(f"{trip[1].trip_id} isn't a trip of {row.registration_number}.")


@_rule("POST /trips/{trip_id}/close")
def _close(db, path, body, found, f):
    trip = path["_rows"].get("trip_id", (None, None))[1]
    closed = trip is not None and db.query(models.TripClosure.id).filter(models.TripClosure.trip_id == trip.id).first()
    for name in ("vehicle_id", "driver_id"):
        own = getattr(trip, name, None)
        if trip is not None and body.get(name) not in (None, "", own):
            f.problems.append(f"{name}: {trip.trip_id} was booked with {own or 'none'}, not {body[name]}. Change the booking first if that is wrong.")
        elif own and name not in body and not closed:
            f.filled[name] = own


@_rule("PATCH /trips/{trip_id}/status")
def _status(db, path, body, found, f):
    from routers.trips import ACTIVE_STATUSES, _check_driver_truck_conflict
    trip = path["_rows"].get("trip_id", (None, None))[1]
    if trip is None or body.get("status") not in ACTIVE_STATUSES:
        return
    if trip.status not in ACTIVE_STATUSES:          # back on the road: its truck and driver may have moved on
        try:
            _check_driver_truck_conflict(db, trip.driver_id, trip.vehicle_id, trip.id)
        except HTTPException as exc:
            f.problems.append(str(exc.detail))
        for part, T in (("closure", models.TripClosure), ("trip sheet", models.TripSheet)):
            if db.query(T.id).filter(T.trip_id == trip.id).first():
                f.warnings.append(f"This trip already has a {part}.")


@_rule("POST /trips/{trip_id}/restore")
def _restore_trip(db, path, body, found, f):
    trip = path["_rows"].get("trip_id", (None, None))[1]
    if trip is None:
        return
    for kind, column, value in ((CUSTOMER, "id", trip.customer_id), (TRUCK, "truck_id", trip.vehicle_id), (DRIVER, "driver_id", trip.driver_id)):
        row = _find(db, kind, column, value) if value else None
        if row is not None and _archived(row):
            f.warnings.append(f"Its {_name(kind, row)} is in the Archive.")


@_rule("POST /finance/compensation/drivers", "POST /finance/compensation/staff")
def _compensation(db, path, body, found, f):
    kind = DRIVER if body.get("person_type") == "driver" else STAFF
    row = _find(db, kind, "id", body.get("person_id"))
    if row is None or _archived(row):
        f.problems.append(f"person_id: there is no {kind.word} with id {body.get('person_id')}" + (" (in the Archive)." if row is not None else "."))
        return
    f.related["person_id"] = _name(kind, row)
    trip = found.get("trip_number")
    if trip and kind is DRIVER and trip[1].driver_id != row.driver_id:
        f.problems.append(f"{trip[1].trip_id} wasn't driven by {row.name}.")


@_rule("POST /attendance/leave-requests")
def _leave(db, path, body, found, f):
    kind = DRIVER if body.get("category") == "Driver" else STAFF
    row = _find(db, kind, "id", body.get("applicant_id"))
    if row is None or _archived(row):
        f.problems.append(f"applicant_id: there is no {kind.word} with id {body.get('applicant_id')}.")
        return
    f.related["applicant_id"] = _name(kind, row)
    code = row.driver_id if kind is DRIVER else row.staff_id
    words = lambda text: set(re.findall(r"\w{2,}", str(text).lower()))
    # People are often written by one of their names: one in common is enough.
    if not words(body.get("applicant_name")) & words(row.name) or body.get("applicant_code") not in (None, "", code):
        f.problems.append(f"Id {row.id} is {row.name} ({code}), not {body.get('applicant_name')} ({body.get('applicant_code') or 'no code'}).")


@_rule("POST /tyre-fitment")
def _fit(db, path, body, found, f):
    if (tyre := found.get("tyre_id")) and tyre[1].discarded_at is not None:
        f.problems.append(f"The {_name(*tyre)} was discarded.")


@_rule("POST /vendors", "PUT /vendors/{vendor_id}")
def _vendor(db, path, body, found, f):
    name = body.get("category")
    if name and not db.query(models.VendorCategory.id).filter(models.VendorCategory.name == name).first():
        known = ", ".join(n for (n,) in db.query(models.VendorCategory.name).order_by(models.VendorCategory.name))
        f.warnings.append(f"\"{name}\" isn't one of the vendor categories ({known}).")


@_rule("PUT /running-cost/cost-per-km")
def _cost_per_km(db, path, body, found, f):
    codes = set(body.get("values") or {}) | set(body.get("parts") or {})
    known = {c for (c,) in db.query(models.Truck.truck_id).filter(models.Truck.truck_id.in_(codes))} if codes else set()
    if codes - known:
        f.problems.append(f"There is no truck {', '.join(sorted(codes - known))}.")


@_rule("PUT /deletion-approvals/{req_id}/approve")
def _approve_deletion(db, path, body, found, f):
    kinds = {"Truck": TRUCK, "Driver": DRIVER, "Staff": STAFF, "Customer": CUSTOMER, "Vendor": VENDOR, "Trip": TRIP, "TyreInventory": TYRE, "CfsYardEntry": PLACE}
    D = models.DeletionApprovalRequest
    req = db.query(D.resource_type, D.resource_id).filter(D.id == path.get("req_id")).first()
    kind = kinds.get(req.resource_type) if req else None
    row = _find(db, kind, "id", req.resource_id) if kind else None
    if row is not None and not _archived(row):
        _removal(db, kind, row, forever=False, f=f)


_ALSO_REMOVED = {"vendor_category_id": Kind(models.VendorCategory, "vendor category", ("name",)),
                 "category_id": Kind(models.MaintenanceCategory, "maintenance category", ("name",))}


# ── All together ────────────────────────────────────────────────────────────

def check(db: Session, action: str, path: dict, query: dict, sent: dict, present: dict | None) -> Findings:
    """`sent`: only what Claude gave; `present`: the record an edit is about."""
    f = Findings()
    method, template = action.split(" ", 1)
    rows = _in_path(db, action, path)
    restoring, forever = template.endswith("/restore"), template.endswith("/permanent")
    last = re.findall(r"\{(\w+)\}", template)[-1:] or [""]
    removing = template.endswith(("/{" + last[0] + "}", "/permanent")) and method == "DELETE" or template == "/trucks/{truck_id}/sell"

    for name, (kind, row) in rows.items():
        if _archived(row) and not restoring and not forever:
            f.problems.append(f"The {_name(kind, row)} is {'sold' if getattr(row, 'disposal_type', None) == 'Sold' else 'in the Archive'}. Nothing can be changed on it"
                              + ("." if getattr(row, "disposal_type", None) == "Sold" else " until it is restored."))
    if f.problems:
        return f
    # A child must belong to the parent it is reached through.
    if "dest_id" in rows and "customer_id" in rows and rows["dest_id"][1].customer_id != rows["customer_id"][1].id:
        f.problems.append(f"Route {rows['dest_id'][1].id} isn't a route of {rows['customer_id'][1].name}.")

    found = {} if action in OWN_CHECKS else _references(db, action, {**(query or {}), **sent}, present, f)
    if "customer_destination_id" in found and "customer_id" in rows:
        route = found["customer_destination_id"][1]
        if route.customer_id != rows["customer_id"][1].id:
            f.problems.append(f"Route {route.id} isn't a route of {rows['customer_id'][1].name}.")
        elif route.status != "ACTIVE":
            f.warnings.append(f"Route {route.id} is {route.status}.")

    if removing:
        kind, row = rows.get(last[0], (None, None))
        if last[0] in _ALSO_REMOVED and template.count("{") == 1 and str(path.get(last[0])).isdigit():
            kind = _ALSO_REMOVED[last[0]]
            row = _find(db, kind, "id", int(path[last[0]]))
        if row is not None:
            _removal(db, kind, row, forever=forever, f=f)
    if rule := RULES.get(action):
        rule(db, {**path, "_rows": rows}, sent, found, f)
    return f
