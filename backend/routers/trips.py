import re
import json
from decimal import Decimal
from datetime import date as date_type, datetime, timezone
from typing import Optional
from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Query, UploadFile
from pydantic import BaseModel
from sqlalchemy import func, text, or_, inspect as sa_inspect
from sqlalchemy.orm import Session, joinedload, selectinload
from database import get_db
from security import PENDING_AUDIT_ROLES, require_roles, get_current_user, TokenUser
import models, schemas
import maintenance_reminders
import odometer
import trip_km
import trip_record
from duplicate_checks import check_trip_duplicates
from websocket_manager import emit
from routers.deletion_approvals import auto_reject_stale_requests
from read_memo import whole_call
import categories
from categories import JOURNEY_CATS, is_outstation, legs, takes_return

router = APIRouter(prefix="/trips", tags=["Trips"])

# All roles that should receive trip-event notifications
_ALL_ROLES = "Admin,Commercial Manager,Assistant Commercial Manager,Accounts,Trip Sheet Register,Yard Supervisor,Maintenance"


def _mark_edit_approval_used(db: Session, resource_types: list[str], resource_id: int, staff_db_id: Optional[int]):
    """Marks the calling staff member's active (Approved, unused) edit
    approval for this resource as used the moment they actually save an
    edit under it — powers the Trip Reconciliation Completed/Pending split.
    A no-op for Admin/users without a staff_db_id (they edit freely, with no
    covering approval to mark) or when no matching approval exists.
    """
    if staff_db_id is None:
        return
    approval = (
        db.query(models.EditApprovalRequest)
        .filter(
            models.EditApprovalRequest.resource_type.in_(resource_types),
            models.EditApprovalRequest.resource_id == resource_id,
            models.EditApprovalRequest.staff_db_id == staff_db_id,
            models.EditApprovalRequest.status == "Approved",
            models.EditApprovalRequest.used_at.is_(None),
        )
        .order_by(models.EditApprovalRequest.approved_at.desc())
        .first()
    )
    if approval:
        approval.used_at = datetime.now(timezone.utc)


def _check_custom_customer(trip: "models.Trip"):
    """Customer Information → Use Custom Input: a typed customer is never also
    linked to an Our Customers record (and vice versa)."""
    if trip.use_custom_customer:
        trip.customer_id = None
        trip.custom_customer_name = (trip.custom_customer_name or "").strip() or None
        if not trip.custom_customer_name:
            raise HTTPException(400, "Enter the customer name, or turn off Use Custom Input.")
    else:
        trip.custom_customer_name = None


def _check_route_link(db: Session, trip: "models.Trip"):
    """Keep trip.customer_destination_id honest: it must be one of this trip's
    customer's routes, and is cleared for custom routes / return trips (no
    route card is used there). Cleared rather than rejected, so a stale link
    never blocks a save — the origin/destination text is still saved."""
    if trip.customer_destination_id is None:
        return
    if trip.use_custom_route or trip.trip_category == "RETURN TRIP" or not trip.customer_id:
        trip.customer_destination_id = None
        return
    ok = db.query(models.CustomerDestination.id).filter(
        models.CustomerDestination.id == trip.customer_destination_id,
        models.CustomerDestination.customer_id == trip.customer_id,
    ).first()
    if not ok:
        trip.customer_destination_id = None


RETURN_AFTER = (*JOURNEY_CATS, "RETURN TRIP")   # an Export trip comes back on its own: never
# Nothing is ever linked AFTER an Export trip (it comes back on its own). But an
# Export trip, like an Import one, is linked after the truck's last Import trip
# when that had no Return Load: its pickup is where that trip's empty run ends.


def _live_trips(db: Session):
    return db.query(models.Trip).filter(models.Trip.deleted_at.is_(None), models.Trip.status != "Cancelled")


def _check_places(trip: "models.Trip"):
    """Typed places: the state is the list's name for it (or none), and an end's
    pin is kept only as a lat/lon pair."""
    import places
    for end in ("origin", "destination"):
        st = getattr(trip, f"{end}_state")
        if st is not None:
            setattr(trip, f"{end}_state", places.state_name(st))
        if (getattr(trip, f"{end}_lat") is None) != (getattr(trip, f"{end}_lon") is None):
            setattr(trip, f"{end}_lat", None)
            setattr(trip, f"{end}_lon", None)


# A 20 FT truck carries one 20 FT container or open load - not a 40 FT container
# or two 20 FT ones (they need a 40 FT bed). Decided 2026-12-08.
TOO_BIG_FOR_20FT = ("40 FT CONTAINER", "2 X 20 FEET CONTAINERS")


def _check_truck_fits(db: Session, trip: "models.Trip") -> None:
    """The container must fit the truck (its Truck Type in Our Fleet). Checked on a
    new trip, and on an edit that changes the truck or the container."""
    if trip.container_specification not in TOO_BIG_FOR_20FT or not trip.vehicle_id:
        return
    truck = db.query(models.Truck).filter(models.Truck.truck_id == trip.vehicle_id).first()
    if truck and (truck.truck_type or "").strip().upper().startswith("20"):
        raise HTTPException(422, f"{truck.registration_number or trip.vehicle_id} is a {truck.truck_type} truck: it carries a "
                                 f"20 FT container or open load, not {trip.container_specification.title().replace('Ft', 'FT')}. "
                                 f"Pick a 40 FT truck - or, if this truck really is 40 FT, fix its Truck Type on Our Fleet.")


def _check_cargo(trip: "models.Trip") -> None:
    """An Import trip's cargo is IMPORT or OPEN LOAD (2026-12-09). Checked on a new
    trip, and on an edit that changes the category or the cargo."""
    if not categories.cargo_allowed(trip.trip_category, trip.cargo_classification):
        allowed = " or ".join(x.title() for x in categories.CARGO_ONLY[(trip.trip_category or "").upper()])
        raise HTTPException(422, f"An {categories.LABELS.get(trip.trip_category, trip.trip_category)} carries {allowed} cargo, "
                                 f"not {(trip.cargo_classification or 'none').title()}. Pick {allowed} as the Cargo Classification.")


def _check_container_spec(trip: "models.Trip") -> None:
    """Every trip has a Container Specification (2026-12-21: TRP-2928 was saved
    without one after a 20 FT truck cleared a 40 FT pick; its container number
    was hidden on Trip History and its default batta couldn't be found).
    Checked on a new trip, and on an edit that would clear it."""
    if not (trip.container_specification or "").strip():
        raise HTTPException(422, "Pick the Container Specification (20 FT, 40 FT, 2 x 20 FT or Open Load).")


def _own_fleet(db: Session, trip: "models.Trip") -> None:
    """A trip on one of our trucks (Our Fleet) is an Own Fleet trip - set, not asked
    (2026-12-08: two were marked Third-Party Transporter on our own trucks)."""
    if trip.vehicle_id and db.query(models.Truck.id).filter(models.Truck.truck_id == trip.vehicle_id).first():
        trip.movement_category = "Own Fleet"


def _check_return_link(db: Session, trip: "models.Trip", user: Optional[TokenUser] = None):
    """The trip this one comes after (same truck), and the empty run between:
    a Return Load after the last Outstation trip (or the Return Load before it,
    a chain); an Outstation trip after an Outstation trip with no Return Load -
    saving it records that "no Return Load" was confirmed on the old trip. Each
    trip has at most one trip linked after it. Any other trip may link after the
    Return Load that left a journey open (open_journey): it closes the journey -
    its empty run (that drop -> this pickup) goes on the journey's km."""
    prev = _live_trips(db).filter(models.Trip.id == trip.return_of_trip_id).first() if trip.return_of_trip_id else None
    import journey
    closing = (trip.trip_category != "RETURN TRIP" and prev is not None and prev.trip_category == "RETURN TRIP"
               and journey.root(db, prev) is not None)
    # Any trip (Local / Local CFS / Shifting too, 2026-12-08) may follow an Import
    # trip with no Return Load: "no Return Load" is confirmed, as for an Outstation one.
    after_import = trip.trip_category != "RETURN TRIP" and prev is not None and takes_return(prev.trip_category)
    if trip.trip_category != "RETURN TRIP" and not is_outstation(trip.trip_category) and not closing and not after_import:
        trip.return_of_trip_id = None
    if not trip.return_of_trip_id:
        trip.return_of_trip_id = None
        trip.empty_km_before = trip.empty_km_source = trip.empty_km_by = None
        return
    if prev is None or prev.id == trip.id:
        raise HTTPException(422, "The trip this Return Load comes back after wasn't found. Attach it again.")
    if (prev.vehicle_id or "") != (trip.vehicle_id or ""):
        raise HTTPException(422, f"{prev.trip_id} was run by another truck. A Return Load attaches to its own truck's trip.")
    if closing and trip.empty_km_before is None and not _same_place(prev.destination, trip.origin):
        raise HTTPException(422, f"Say how many km the truck ran empty from {prev.destination or prev.trip_id} to this "
                                 f"trip's pickup (Route Information) - it closes {prev.trip_id}'s journey.")
    allowed = RETURN_AFTER if trip.trip_category == "RETURN TRIP" else ("RETURN TRIP",) if closing else JOURNEY_CATS
    if (prev.trip_category or "") not in allowed:
        raise HTTPException(422, f"{prev.trip_id} is not an Outstation trip that a trip can follow (an Import trip)."
                            if trip.trip_category != "RETURN TRIP" else f"{prev.trip_id} is not an Outstation or Return Load.")
    taken = _live_trips(db).filter(models.Trip.return_of_trip_id == prev.id)
    if trip.id is not None:
        taken = taken.filter(models.Trip.id != trip.id)
    other = taken.first()
    if other is not None and trip.trip_category == "RETURN TRIP" and other.trip_category != "RETURN TRIP":
        # A Return Trip booked late: it replaces the "no Return Trip" answer given
        # when the next Outstation trip was booked (often a guess, booked ahead).
        _replace_no_return(db, trip, prev, other, user)
    elif other is not None:
        if other.trip_category == "RETURN TRIP":
            raise HTTPException(422, f"{prev.trip_id} already has a Return Load ({other.trip_id}).")
        raise HTTPException(422, f"{prev.trip_id} was confirmed as having no Return Load when {other.trip_id} was booked "
                                 f"(by {prev.no_return_confirmed_by or 'someone'}).")
    if trip.trip_category != "RETURN TRIP" and not closing and not prev.no_return_confirmed_by:
        prev.no_return_confirmed_by = ((user.name if user else None) or "someone")[:120]
        prev.no_return_confirmed_at = datetime.now(timezone.utc).replace(tzinfo=None)


def _last_trip(db: Session, vehicle_id: str, scheduled_date=None, exclude_id: Optional[int] = None):
    """The truck's latest trip (up to the date), by trip_km.trip_day, or None."""
    rows = _live_trips(db).filter(models.Trip.vehicle_id == (vehicle_id or "").strip())
    if exclude_id is not None:
        rows = rows.filter(models.Trip.id != exclude_id)
    dated = [(d, t.id, t) for t in rows.all()
             if (d := trip_km.trip_day(t)) is not None and not (scheduled_date and d > scheduled_date)]
    return max(dated, key=lambda x: (x[0], x[1]))[2] if dated else None


def _at_base(place: Optional[str], base: Optional[str]) -> bool:
    """Back where the journey started: the same place, or a place in that town
    ("TUTICORIN HARBOUR ESTATE" is back at "TUTICORIN")."""
    norm = lambda s: " ".join((s or "").replace(",", " ").split()).lower()
    a, b = norm(place), norm(base)
    return bool(a) and bool(b) and (a == b or f" {b} " in f" {a} " or f" {a} " in f" {b} ")


def open_journey(db: Session, vehicle_id: str, scheduled_date=None, exclude_id: Optional[int] = None) -> Optional[dict]:
    """A journey left hanging (2026-12-07): the truck's last trip is a Return Load
    that ended away from where its journey started, with nothing linked after it.
    The truck's next trip must close it (link after that Return Load). None if closed."""
    import journey
    last = _last_trip(db, vehicle_id, scheduled_date, exclude_id)
    if last is None or (last.trip_category != "RETURN TRIP" and not takes_return(last.trip_category)):
        return None
    nxt = _live_trips(db).filter(models.Trip.return_of_trip_id == last.id)
    if exclude_id is not None:
        nxt = nxt.filter(models.Trip.id != exclude_id)
    if nxt.first() is not None:
        return None
    if takes_return(last.trip_category):
        # An Import trip with nothing after it (2026-12-08): no Return Load booked
        # and the way back not confirmed - the next trip must say so.
        if not (last.destination or "").strip() or _at_base(last.destination, last.origin):
            return None
        return {"last": last, "head": last, "no_return": True}
    head = journey.root(db, last)
    if head is None or not (head.origin or "").strip() or _at_base(last.destination, head.origin):
        return None
    return {"last": last, "head": head, "no_return": False}


def _check_open_journey(db: Session, trip: "models.Trip") -> None:
    """A new trip on a truck whose journey is still open must close it - and so
    must a trip moved onto that truck (2026-12-08; other edits aren't checked)."""
    if trip.trip_category == "RETURN TRIP" or not trip.vehicle_id:
        return
    with db.no_autoflush:          # an edited trip isn't its new truck's "last trip"
        oj = open_journey(db, trip.vehicle_id, trip_km.trip_day(trip), exclude_id=trip.id)
    # Picking up right where that Return Load dropped: no run to account for.
    if oj and trip.return_of_trip_id != oj["last"].id and not _same_place(oj["last"].destination, trip.origin):
        last, head = oj["last"], oj["head"]
        if oj["no_return"]:
            raise HTTPException(422, f"{last.trip_id} (this truck's last trip) has no Return Load. Book its Return Load "
                                     f"first, or confirm the truck came back empty: link this trip after {last.trip_id}.")
        raise HTTPException(422, f"{head.trip_id}'s journey is still open: its Return Load {last.trip_id} ended at "
                                 f"{last.destination or '?'}, not back at {head.origin}. Close it on this trip: "
                                 f"link it after {last.trip_id} and say how the truck got to this pickup.")


def _note_journey_grew(db: Session, trip: "models.Trip", old_link: Optional[int], user: Optional[TokenUser]) -> None:
    """A trip newly linked into a journey (a Return Load, or the trip closing it)
    after the journey's Outstation sheet was saved: that sheet's km were worked
    out without it - its "Journey changed" warning offers to update End KM."""
    import journey
    new = trip.return_of_trip_id
    if not new or new == old_link:
        return
    prev = db.get(models.Trip, new)
    if prev is None:
        return
    head = prev if takes_return(prev.trip_category) else journey.root(db, prev)
    if head is None or head.id == trip.id or not _sheet_in(head):
        return
    db.add(models.TripEditEvent(
        trip_id=head.id, event="Trip Updated",
        actor_name=((user.name if user else None) or "someone")[:100], actor_role=user.role if user else None,
        remark=f"{journey.CHANGED} {trip.trip_id or 'a trip'} was linked after {prev.trip_id} after this sheet was saved. "
               f"Check {head.trip_id}'s End KM."[:300]))


def _sheet_in(trip: "models.Trip") -> bool:
    """The trip's sheet is in with its km."""
    s = trip.sheet
    try:
        return s is not None and float(s.total_km or 0) > 0
    except (TypeError, ValueError):
        return False


def _replace_no_return(db: Session, trip: "models.Trip", prev: "models.Trip", nxt: "models.Trip",
                       user: Optional[TokenUser]) -> None:
    """A Return Load attached to prev, which was marked "no Return Load" when nxt
    (an Outstation trip) was booked after it: nxt is unhooked (it simply becomes
    the truck's next trip; the journey's run to its pickup is measured from the
    Return Load's drop) and the "no" is cleared. Once prev's sheet is in (saved
    as "no Return Load"), only Admin may, and its End KM is flagged to check."""
    import journey
    sheet_in = _sheet_in(prev)
    if sheet_in and (user is None or user.role != "Admin"):
        raise HTTPException(403, f"{prev.trip_id} was marked as having no Return Load when {nxt.trip_id} was booked, "
                                 f"and its trip sheet is already in. Only an Admin can attach a Return Load to it now.")
    nxt.return_of_trip_id = None
    nxt.empty_km_before = nxt.empty_km_source = nxt.empty_km_by = None
    prev.no_return_confirmed_by = prev.no_return_confirmed_at = None
    who = ((user.name if user else None) or "someone")[:100]
    role = user.role if user else None
    code = trip.trip_id or "a Return Load"
    db.add(models.TripEditEvent(
        trip_id=nxt.id, event="Trip Updated", actor_name=who, actor_role=role,
        remark=f"No longer straight after {prev.trip_id}: its Return Load {code} was booked."[:300]))
    if sheet_in:
        db.add(models.TripEditEvent(
            trip_id=prev.id, event="Trip Updated", actor_name=who, actor_role=role,
            remark=(f"{journey.CHANGED} Return Load {code} was attached (it was marked 'no Return Load'). "
                    f"Check {prev.trip_id}'s End KM.")[:300]))
    else:
        db.add(models.TripEditEvent(
            trip_id=prev.id, event="Trip Updated", actor_name=who, actor_role=role,
            remark=f"Return Load {code} attached; the 'no Return Load' answer was replaced."[:300]))


def _plain(v):
    """A saved value as text, for the change list (Trip Overview Report)."""
    if v is None:
        return ""
    if isinstance(v, bool):
        return "Yes" if v else "No"
    if isinstance(v, (date_type, datetime)):
        return v.isoformat()
    if isinstance(v, Decimal):
        v = float(v)
    if isinstance(v, float):
        return f"{v:.2f}".rstrip("0").rstrip(".")
    if isinstance(v, (list, dict)):
        return json.dumps(v, default=str, sort_keys=True)
    return str(v).strip()


def _changes(obj, data: dict) -> list[dict] | None:
    """[{field, old, new}] for each value in data that differs from obj's — taken
    before the save, so the report can say who changed which field."""
    out = []
    for field, value in data.items():
        if field in ("version", "client_version") or not hasattr(obj, field):
            continue
        old, new = _plain(getattr(obj, field)), _plain(value)
        if old != new:
            out.append({"field": field, "old": old[:300], "new": new[:300]})
    return out or None


def _stamp_empty_km(trip, before, user: TokenUser) -> None:
    """Who typed the empty run comes from the login (like the Approx KM)."""
    trip.empty_km_by = None
    if trip.empty_km_before is None:
        trip.empty_km_source = None
        return
    if before is not None:
        km, src, by = before
        if km is not None and float(km) == float(trip.empty_km_before) and src == trip.empty_km_source:
            trip.empty_km_by = by
            return
    if trip.empty_km_source == "typed":
        trip.empty_km_by = (user.name or "")[:120] or None


def _remember_customer_origin(db: Session, customer_id, origin: Optional[str]):
    """Persist a customer's typed origin so it can be auto-fetched next time the same customer is selected."""
    if not customer_id or not origin or not origin.strip():
        return
    origin = origin.strip()
    exists = db.query(models.CustomerOrigin).filter(
        models.CustomerOrigin.customer_id == customer_id,
        func.lower(models.CustomerOrigin.origin_name) == origin.lower(),
    ).first()
    if not exists:
        db.add(models.CustomerOrigin(customer_id=customer_id, origin_name=origin))
        db.commit()

def _revert_temp_branch_if_needed(db: Session, trip: "models.Trip"):
    """Snap a truck back to its pre-trip branch once a trip's cycle completes.

    Only fires for a truck currently in a "This Trip Only" arrangement tied to
    *this* trip (temp_branch_trip_id == trip.trip_id) — a permanent reassignment
    or a temp assignment for some other trip is left untouched. Caller commits;
    this only adds to the session.
    """
    if not trip.vehicle_id:
        return
    truck = (
        db.query(models.Truck)
        .filter(
            models.Truck.truck_id == trip.vehicle_id,
            models.Truck.temp_branch_trip_id == trip.trip_id,
        )
        .with_for_update()
        .first()
    )
    if not truck:
        return
    old_branch = truck.branch_registered_to
    truck.branch_registered_to = truck.temp_branch_original
    truck.temp_branch_original = None
    truck.temp_branch_trip_id = None
    db.add(models.TruckBranchHistory(
        truck_id=truck.id,
        from_branch=old_branch,
        to_branch=truck.branch_registered_to,
        note=f"Reassigned back after Trip {trip.trip_id} by system",
        changed_by=None,
        changed_by_name="System",
        changed_at=datetime.now(timezone.utc),
    ))
    emit("truck_updated", {"id": truck.id})


ACTIVE_STATUSES = {"Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded"}


def _check_driver_truck_conflict(db: Session, driver_id, vehicle_id, exclude_trip_id=None):
    """Raise 400 if the driver or truck is already on an active trip."""
    q = db.query(models.Trip).filter(
        models.Trip.status.in_(ACTIVE_STATUSES),
        models.Trip.deleted_at.is_(None),
    )
    if exclude_trip_id is not None:
        q = q.filter(models.Trip.id != exclude_trip_id)
    if driver_id:
        conflict = q.filter(models.Trip.driver_id == driver_id).first()
        if conflict:
            raise HTTPException(
                400,
                f"Driver {driver_id} is already active on trip {conflict.trip_id}. "
                "Close that trip before assigning a new one."
            )
    if vehicle_id:
        conflict = q.filter(models.Trip.vehicle_id == vehicle_id).first()
        if conflict:
            raise HTTPException(
                400,
                f"Truck {vehicle_id} is already active on trip {conflict.trip_id}. "
                "Close that trip before assigning a new one."
            )


def _combined_invoice_trip_ids(db: Session) -> set:
    """Trip ids belonging to a real combined invoice (TripInvoice.is_combined),
    computed once per list call rather than once per row. Deliberately NOT
    inferred from shared invoice_no — some legacy trips happen to share an
    old-format invoice_no by accident and must never read as "combined".
    """
    rows = db.query(models.TripInvoice.trip_id).filter(models.TripInvoice.is_combined == True).all()  # noqa: E712
    return {tid for (tid,) in rows}


def _enrich(trip: models.Trip, driver_names: dict = {}, truck_regs: dict = {}, combined_trip_ids: set = frozenset(),
            *, closure_ids: set | None = None, sheet_info: dict | None = None, return_of: dict | None = None,
            invoice_nos: dict | None = None) -> dict:
    """Return a dict matching TripOut, including computed has_closure / has_sheet.

    The list endpoint passes closure_ids / sheet_info / return_of, fetched once
    for every trip (a few narrow queries), so no trip loads its whole closure
    and sheet rows or runs a query of its own. Single-trip callers pass none
    and read them from the trip, as before. Same output either way.
    """
    data = {c.name: getattr(trip, c.name) for c in trip.__table__.columns}
    if closure_ids is not None and sheet_info is not None:
        data["has_closure"] = trip.id in closure_ids
        sheet = sheet_info.get(trip.id)  # (trip_sheet_date, hire_amount)
        data["has_sheet"] = sheet is not None
        data["trip_sheet_date"] = sheet[0] if sheet else None
        data["sheet_hire_amount"] = float(sheet[1]) if sheet and sheet[1] is not None else None
    else:
        data["has_closure"] = trip.closure is not None
        data["has_sheet"] = trip.sheet is not None
        data["trip_sheet_date"] = trip.sheet.trip_sheet_date if trip.sheet else None
        data["sheet_hire_amount"] = float(trip.sheet.hire_amount) if trip.sheet and trip.sheet.hire_amount is not None else None
    data["is_combined_invoice"] = trip.id in combined_trip_ids

    driver_name = driver_names.get(trip.driver_id)
    truck_reg = truck_regs.get(trip.vehicle_id)
    # Single-trip callers (mutation endpoints) don't pass the lookup maps. Resolve the
    # names from the trip's own session so the returned row keeps its driver/truck values —
    # otherwise the frontend's optimistic update blanks them and search-filtered rows vanish
    # until the next full refetch.
    if driver_name is None or truck_reg is None:
        session = sa_inspect(trip).session
        if session is not None:
            if driver_name is None and trip.driver_id:
                driver_name = session.query(models.Driver.name).filter(
                    models.Driver.driver_id == trip.driver_id
                ).scalar()
            if truck_reg is None and trip.vehicle_id:
                truck_reg = session.query(models.Truck.registration_number).filter(
                    models.Truck.truck_id == trip.vehicle_id
                ).scalar()
    data["driver_name"] = driver_name
    data["truck_registration"] = truck_reg
    # Invoice number (searchable on the trip pages): the list passes every
    # trip's at once; a single trip looks up its own.
    if invoice_nos is not None:
        data["invoice_no"] = invoice_nos.get(trip.id)
    elif trip.is_invoiced:
        session = sa_inspect(trip).session
        data["invoice_no"] = session.query(models.TripInvoice.invoice_no).filter(
            models.TripInvoice.trip_id == trip.id).scalar() if session is not None else None
    data["return_of_trip_code"] = data["return_of_destination"] = None
    data["return_of_origin"] = data["return_of_category"] = None
    if trip.return_of_trip_id and return_of is not None:
        row = return_of.get(trip.return_of_trip_id)
        if row:
            (data["return_of_trip_code"], data["return_of_destination"],
             data["return_of_origin"], data["return_of_category"]) = row
    elif trip.return_of_trip_id:
        session = sa_inspect(trip).session
        row = session.query(models.Trip.trip_id, models.Trip.destination, models.Trip.origin, models.Trip.trip_category).filter(
            models.Trip.id == trip.return_of_trip_id).first() if session is not None else None
        if row:
            (data["return_of_trip_code"], data["return_of_destination"],
             data["return_of_origin"], data["return_of_category"]) = row
    return data


SHEET_COLLECTOR_ROLES = ("Yard Supervisor",)


# ---------------------------------------------------------------------------
# Trips CRUD
# ---------------------------------------------------------------------------

@router.get("", response_model=list[schemas.TripOut])
def list_trips(
    status: Optional[str] = Query(None, description="Filter by trip status"),
    search: Optional[str] = Query(None, description="Search trip ID, container, truck, origin, destination"),
    limit: Optional[int] = Query(None, le=100, description="Max rows to return (AI use); omit for full list"),
    offset: int = Query(0, ge=0),
    has_closure: Optional[bool] = Query(None, description="Only trips that have (true) / lack (false) a closure"),
    db: Session = Depends(get_db),
):
    # The trips alone: what the list needs from each closure and sheet comes
    # from narrow queries below, not by loading those wide rows whole.
    q = db.query(models.Trip).filter(models.Trip.deleted_at.is_(None))
    if status:
        q = q.filter(models.Trip.status == status)
    if has_closure is not None:
        # Filtered in SQL so Sheet Collection doesn't pull every Completed trip
        # (with its sheet) on each refresh just to discard the unclosed ones.
        q = q.filter(models.Trip.closure.has() if has_closure else ~models.Trip.closure.has())
    if search:
        s = f"%{search.strip()}%"
        q = q.filter(or_(
            models.Trip.trip_id.ilike(s),
            models.Trip.container_number.ilike(s),
            models.Trip.container_number_1.ilike(s),
            models.Trip.container_number_2.ilike(s),
            models.Trip.vehicle_id.ilike(s),
            models.Trip.origin.ilike(s),
            models.Trip.destination.ilike(s),
        ))
    q = q.order_by(models.Trip.booking_created_date.desc())
    if limit is not None:
        q = q.offset(offset).limit(limit)
    trips = q.all()

    driver_names = {d.driver_id: d.name for d in db.query(models.Driver.driver_id, models.Driver.name).all()}
    truck_regs = {t.truck_id: t.registration_number for t in db.query(models.Truck.truck_id, models.Truck.registration_number).all()}
    combined_trip_ids = _combined_invoice_trip_ids(db)
    invoice_nos = {tid: no for tid, no in db.query(models.TripInvoice.trip_id, models.TripInvoice.invoice_no)
                   .filter(models.TripInvoice.invoice_no.isnot(None))}
    cq = db.query(models.TripClosure.trip_id)
    sq = db.query(models.TripSheet.trip_id, models.TripSheet.trip_sheet_date, models.TripSheet.hire_amount)
    if len(trips) <= 500:  # a short (filtered) list: only its own trips' rows
        ids = [t.id for t in trips]
        cq, sq = cq.filter(models.TripClosure.trip_id.in_(ids)), sq.filter(models.TripSheet.trip_id.in_(ids))
    closure_ids = {tid for (tid,) in cq} if trips else set()
    sheet_info = {tid: (d, h) for tid, d, h in sq} if trips else {}
    parent_ids = {t.return_of_trip_id for t in trips if t.return_of_trip_id}
    return_of = {r[0]: tuple(r[1:]) for r in db.query(
        models.Trip.id, models.Trip.trip_id, models.Trip.destination, models.Trip.origin, models.Trip.trip_category,
    ).filter(models.Trip.id.in_(parent_ids))} if parent_ids else {}

    return [_enrich(t, driver_names, truck_regs, combined_trip_ids,
                    closure_ids=closure_ids, sheet_info=sheet_info, return_of=return_of,
                    invoice_nos=invoice_nos) for t in trips]


CPA_MODES = ("Basic", "Advanced", "Manual")


@router.get("/customer-profitability", response_model=list[schemas.CustomerProfitabilityOut], tags=["Trips"], dependencies=[Depends(require_roles())])  # profit figures — Admin only
@whole_call      # read-only: the per-km rates worked out once for all modes
def get_customer_profitability(
    date_from: Optional[date_type] = Query(None, description="Trips completed on/after this date"),
    date_to: Optional[date_type] = Query(None, description="Trips completed on/before this date"),
    db: Session = Depends(get_db),
):
    """
    Per-customer profitability from completed trips that have a trip sheet.
    Revenue = trip_sheet.hire_amount − trip.transport_commission_amount (as on
    Profitability), Expense = trip_sheet.total_expense, so
        Trip Profit  = Revenue − Expense                      (total_profit)
        Gross Profit = Trip Profit − km × diesel ₹/km          (− diesel[mode])
        Final Profit = Trip Profit − km × Cost/KM              (− truck_cost[mode])
    with diesel ₹/km and Cost/KM per mode exactly as Profitability uses them.
    Customers typed in by name on a trip are included under that name
    (is_custom). Optional date range on the trip's completed date.
    Returns customers ranked by Trip Profit (the page re-ranks by the level
    picked), with route breakdown and the last 20 trips each.
    """
    from collections import defaultdict
    from routers.running_cost import get_cost_per_km, get_mileage_cost_per_km

    cpk = get_cost_per_km(db)               # {mode: {truck_id: ₹/km incl. diesel}}
    diesel_pk = get_mileage_cost_per_km(db)  # {mode: {truck_id: diesel ₹/km}}
    import pl_km
    journey_km = pl_km.km_map(db)      # each trip's P&L km: its Approx KM / route km (pl_km.py)

    q = (
        db.query(
            models.Trip.id.label("trip_db_id"),
            models.Trip.customer_id,
            models.Customer.name.label("customer_name"),
            models.Customer.deleted_at.label("customer_deleted_at"),
            models.Trip.use_custom_customer,
            models.Trip.custom_customer_name,
            models.TripSheet.hire_amount,
            models.Trip.transport_commission_amount,
            models.TripSheet.total_expense,
            models.TripSheet.total_km,
            models.TripSheet.from_location,
            models.TripSheet.to_location,
            models.TripSheet.trip_completed_date,
            models.TripSheet.vehicle_id.label("sheet_vehicle_id"),
            models.Trip.vehicle_id,
            models.Trip.trip_id,
            models.Trip.flagged_for_recheck,
            models.Trip.flagged_remark,
            models.Trip.customer_destination_id,
        )
        .join(models.TripSheet, models.TripSheet.trip_id == models.Trip.id)
        .outerjoin(models.Customer, models.Customer.id == models.Trip.customer_id)
        .filter(models.Trip.status == "Completed", models.Trip.deleted_at.is_(None))
    )
    if date_from:
        q = q.filter(models.TripSheet.trip_completed_date >= date_from)
    if date_to:
        q = q.filter(models.TripSheet.trip_completed_date <= date_to)
    rows = [r for r in q.order_by(models.TripSheet.trip_completed_date.desc()).all()
            if r.customer_deleted_at is None]  # an archived customer's trips stay out, as before

    customer_map: dict = {}
    customer_trips: dict = defaultdict(list)

    # Trips linked to a customer route group by that route's id and show its
    # CURRENT name — a renamed route stays one row, and two routes sharing a
    # name stay separate (told apart by container type). Unlinked (older /
    # custom-route) trips fall back to the trip sheet's From → To text.
    route_info = {}
    linked_ids = {r.customer_destination_id for r in rows if r.customer_destination_id}
    if linked_ids:
        for dest in db.query(models.CustomerDestination).filter(models.CustomerDestination.id.in_(linked_ids)):
            dest_label = dest.destination_name if dest.destination_name is not None else dest.destination_address
            route_info[dest.id] = (
                f"{(dest.origin_address or dest.origin_state or '').strip() or '—'} → "
                f"{((dest_label or dest.destination_state) or '').strip() or '—'}",
                dest.container_type,
            )

    def new_costs():
        return {"diesel": {m: 0.0 for m in CPA_MODES}, "diesel_missing": {m: 0 for m in CPA_MODES},
                "truck_cost": {m: 0.0 for m in CPA_MODES}, "cost_missing": {m: 0 for m in CPA_MODES}}

    def add_costs(target: dict, diesel: dict, cost: dict, km: float):
        for m in CPA_MODES:
            if diesel[m] is not None:
                target["diesel"][m] += diesel[m]
            elif km > 0:
                target["diesel_missing"][m] += 1
            if cost[m] is not None:
                target["truck_cost"][m] += cost[m]
            elif km > 0:
                target["cost_missing"][m] += 1

    # A trip an Auditor has flagged for rechecking (Booking Sheet / Trip Sheet
    # data suspected incorrect) is left out of every revenue/expense/km total
    # below — same exclusion already applied on the Profitability page — but
    # still appears in the customer's recent-trips list, marked, so nothing
    # looks like it silently vanished. Nothing here is stored, so a resolved
    # trip flows straight back into every total on the next fetch.
    for row in rows:
        custom_name = (row.custom_customer_name or "").strip()
        if (row.use_custom_customer or row.customer_id is None) and custom_name:
            cid, name, is_custom = f"custom:{custom_name.upper()}", custom_name, True
        elif row.customer_id is not None:
            cid, name, is_custom = str(row.customer_id), row.customer_name or "—", False
        else:  # e.g. a return load with no customer on it
            cid, name, is_custom = "none", "No customer recorded", True
        is_flagged = bool(row.flagged_for_recheck)
        hire = float(row.hire_amount or 0) - float(row.transport_commission_amount or 0)
        expense = float(row.total_expense or 0)
        km = journey_km.get(row.trip_db_id, float(row.total_km or 0))
        truck_id = (row.sheet_vehicle_id or row.vehicle_id or "").strip()
        diesel = {m: (km * diesel_pk[m][truck_id] if km > 0 and truck_id in diesel_pk[m] else (0.0 if km <= 0 else None)) for m in CPA_MODES}
        cost = {m: (km * cpk[m][truck_id] if km > 0 and cpk[m].get(truck_id) is not None else (0.0 if km <= 0 else None)) for m in CPA_MODES}

        if cid not in customer_map:
            customer_map[cid] = {
                "customer_id": cid,
                "customer_name": name,
                "is_custom": is_custom,
                "trip_count": 0,
                "flagged_trip_count": 0,
                "total_revenue": 0.0,
                "total_expense": 0.0,
                "total_km": 0.0,
                **new_costs(),
                "routes": defaultdict(lambda: {"trip_count": 0, "counted_trip_count": 0, "revenue": 0.0, "expense": 0.0, "km": 0.0, **new_costs()}),
            }

        d = customer_map[cid]
        d["trip_count"] += 1
        if row.customer_destination_id in route_info:
            route_key = ("route", row.customer_destination_id)
            route_label = route_info[row.customer_destination_id][0]
        else:
            route_label = f"{(row.from_location or '').strip() or '—'} → {(row.to_location or '').strip() or '—'}"
            route_key = ("text", route_label)
        r = d["routes"][route_key]
        r["label"] = route_label
        r["trip_count"] += 1

        if is_flagged:
            d["flagged_trip_count"] += 1
        else:
            r["counted_trip_count"] += 1
            d["total_revenue"] += hire
            d["total_expense"] += expense
            d["total_km"] += km
            r["revenue"] += hire
            r["expense"] += expense
            r["km"] += km
            add_costs(d, diesel, cost, km)
            add_costs(r, diesel, cost, km)

        if len(customer_trips[cid]) < 20:
            trip_profit = hire - expense
            customer_trips[cid].append({
                "trip_id": row.trip_id,
                "date": row.trip_completed_date.isoformat() if row.trip_completed_date else None,
                "route": route_label,
                "revenue": round(hire, 2),
                "expense": round(expense, 2),
                "profit": round(trip_profit, 2),
                "margin_pct": round((trip_profit / hire * 100) if hire > 0 else 0.0, 2),
                "km": round(km, 2),
                "flagged_for_recheck": is_flagged,
                "flagged_remark": row.flagged_remark if is_flagged else None,
                "excluded_from_totals": is_flagged,
                "diesel": {m: (round(v, 2) if v is not None else None) for m, v in diesel.items()},
                "truck_cost": {m: (round(v, 2) if v is not None else None) for m, v in cost.items()},
            })

    def rounded(costs: dict) -> dict:
        return {
            "diesel": {m: round(v, 2) for m, v in costs["diesel"].items()},
            "diesel_missing": dict(costs["diesel_missing"]),
            "truck_cost": {m: round(v, 2) for m, v in costs["truck_cost"].items()},
            "cost_missing": dict(costs["cost_missing"]),
        }

    result = []
    for cid, d in customer_map.items():
        revenue = d["total_revenue"]
        expense = d["total_expense"]
        profit = revenue - expense
        margin = round((profit / revenue * 100) if revenue > 0 else 0.0, 2)

        # Two different routes with the same name: add the container type so
        # the rows can be told apart.
        label_counts: dict = defaultdict(int)
        for r in d["routes"].values():
            label_counts[r["label"]] += 1
        routes = []
        for route_key, r in d["routes"].items():
            route_name = r["label"]
            if label_counts[route_name] > 1 and route_key[0] == "route" and route_info[route_key[1]][1]:
                route_name = f"{route_name} ({route_info[route_key[1]][1]})"

            r_profit = r["revenue"] - r["expense"]
            r_margin = round((r_profit / r["revenue"] * 100) if r["revenue"] > 0 else 0.0, 2)
            routes.append({
                "route": route_name,
                "trip_count": r["trip_count"],
                "counted_trip_count": r["counted_trip_count"],
                "revenue": round(r["revenue"], 2),
                "expense": round(r["expense"], 2),
                "profit": round(r_profit, 2),
                "margin_pct": r_margin,
                "avg_km": round(r["km"] / r["counted_trip_count"] if r["counted_trip_count"] > 0 else 0, 2),
                **rounded(r),
            })
        routes.sort(key=lambda x: x["profit"], reverse=True)

        result.append({
            "customer_id": cid,
            "customer_name": d["customer_name"],
            "is_custom": d["is_custom"],
            "trip_count": d["trip_count"],
            "flagged_trip_count": d["flagged_trip_count"],
            "total_revenue": round(revenue, 2),
            "total_expense": round(expense, 2),
            "total_profit": round(profit, 2),
            "profit_margin_pct": margin,
            "total_km": round(d["total_km"], 2),
            **rounded(d),
            "routes": routes,
            "recent_trips": customer_trips[cid],
        })

    result.sort(key=lambda x: x["total_profit"], reverse=True)
    return result


# Trip Summary: hire (after commission) and the trip sheet's expense, per trip.
_PNL_HIRE = func.coalesce(models.TripSheet.hire_amount, 0) - func.coalesce(models.Trip.transport_commission_amount, 0)
_PNL_EXPENSE = func.coalesce(models.TripSheet.total_expense, 0)


def _pnl_base(db: Session, search: Optional[str], date_from: Optional[str], date_to: Optional[str]):
    """Trips with a trip sheet, filtered — shared by the page and its export."""
    base = (
        db.query(models.Trip, models.TripSheet)
        .join(models.TripSheet, models.TripSheet.trip_id == models.Trip.id)
        .filter(models.Trip.deleted_at.is_(None))
    )
    if date_from:
        base = base.filter(models.Trip.scheduled_date >= date_from)
    if date_to:
        base = base.filter(models.Trip.scheduled_date <= date_to)
    if search:
        s = f"%{search.strip()}%"
        base = base.filter(or_(
            models.Trip.trip_id.ilike(s),
            models.Trip.vehicle_id.ilike(s),
            models.Trip.origin.ilike(s),
            models.Trip.destination.ilike(s),
        ))
    return base


@router.get("/pnl-summary", response_model=schemas.TripPnlSummaryOut, tags=["Trips"], dependencies=[Depends(require_roles())])  # profit figures — Admin only
def get_pnl_summary(
    search: Optional[str] = Query(None, description="Matches Trip ID, vehicle, origin, or destination"),
    date_from: Optional[str] = Query(None, description="Filter by Trip.scheduled_date >="),
    date_to: Optional[str] = Query(None, description="Filter by Trip.scheduled_date <="),
    limit: int = Query(10, ge=1, le=100),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
):
    """Backs the "Trip Summary" page. Computes Total Hire/Expense/Net P&L across
    EVERY trip matching the filters in SQL (not just the returned page), then
    returns only one page of rows — the frontend no longer needs to fetch every
    trip's sheet up front just to show accurate page-wide totals.
    """
    hire_expr, expense_expr = _PNL_HIRE, _PNL_EXPENSE
    base = _pnl_base(db, search, date_from, date_to)

    totals = base.with_entities(
        func.count(models.Trip.id),
        func.coalesce(func.sum(hire_expr), 0),
        func.coalesce(func.sum(expense_expr), 0),
    ).one()
    total_count, total_hire, total_expense = int(totals[0]), float(totals[1]), float(totals[2])

    # Latest-scheduled first, then highest P&L — same order the page showed
    # when it sorted everything client-side. A NULL scheduled_date sorts last
    # within its own date group, same as the old `|| ""` fallback did.
    page = (
        base.order_by(
            func.coalesce(models.Trip.scheduled_date, date_type(1, 1, 1)).desc(),
            (hire_expr - expense_expr).desc(),
        )
        .offset(offset)
        .limit(limit)
        .all()
    )

    driver_ids = {t.driver_id for t, _ in page if t.driver_id}
    vehicle_ids = {t.vehicle_id for t, _ in page if t.vehicle_id}
    driver_names = {
        d.driver_id: d.name for d in db.query(models.Driver.driver_id, models.Driver.name).filter(models.Driver.driver_id.in_(driver_ids))
    } if driver_ids else {}
    truck_regs = {
        t.truck_id: t.registration_number for t in db.query(models.Truck.truck_id, models.Truck.registration_number).filter(models.Truck.truck_id.in_(vehicle_ids))
    } if vehicle_ids else {}

    import pl_km
    # Each trip's P&L km (its Approx KM / route km, pl_km.py) - just this page's
    # trips: the same figures as working out every trip (checked trip by trip).
    journey_km = pl_km.km_map(db, [trip.id for trip, _ in page])
    rows = []
    for trip, sheet in page:
        hire = float(sheet.hire_amount or 0) - float(trip.transport_commission_amount or 0)
        expense = float(sheet.total_expense or 0)
        rows.append({
            "id": str(trip.id),
            "trip_id": trip.trip_id,
            "scheduled_date": trip.scheduled_date.isoformat() if trip.scheduled_date else None,
            "driver_name": driver_names.get(trip.driver_id),
            "truck_registration": truck_regs.get(trip.vehicle_id),
            "origin": trip.origin,
            "destination": trip.destination,
            "hire": round(hire, 2),
            "expense": round(expense, 2),
            "pnl": round(hire - expense, 2),
            "km": journey_km.get(trip.id, float(sheet.total_km or 0)),
        })

    return {
        "total_count": total_count,
        "total_hire": round(total_hire, 2),
        "total_expense": round(total_expense, 2),
        "total_pnl": round(total_hire - total_expense, 2),
        "rows": rows,
    }


_BULK_MAX_IDS = 500


def _parse_bulk_ids(ids: str) -> list[int]:
    try:
        parsed = sorted({int(x) for x in ids.split(",") if x.strip()})
    except ValueError:
        raise HTTPException(400, "ids must be a comma-separated list of integers")
    if len(parsed) > _BULK_MAX_IDS:
        raise HTTPException(400, f"At most {_BULK_MAX_IDS} ids per request")
    return parsed


@router.get("/bulk/sheets", response_model=list[schemas.TripSheetOut])
def get_trip_sheets_bulk(ids: str = Query(..., description="Comma-separated trip ids"), db: Session = Depends(get_db)):
    """Trip sheets for many trips in one query — replaces one GET /{trip_id}/sheet
    per row. Trips without a sheet are simply absent from the result."""
    trip_ids = _parse_bulk_ids(ids)
    if not trip_ids:
        return []
    # Closures loaded alongside, for each sheet's read-only party_halt_pay.
    return (
        db.query(models.TripSheet)
        .options(selectinload(models.TripSheet.trip).selectinload(models.Trip.closure))
        .filter(models.TripSheet.trip_id.in_(trip_ids))
        .all()
    )


@router.get("/bulk/closures", response_model=list[schemas.TripClosureOut])
def get_trip_closures_bulk(ids: str = Query(..., description="Comma-separated trip ids"), db: Session = Depends(get_db)):
    """Trip closures for many trips in one query — replaces one GET
    /{trip_id}/closure per row. Trips without a closure are simply absent."""
    trip_ids = _parse_bulk_ids(ids)
    if not trip_ids:
        return []
    return db.query(models.TripClosure).filter(models.TripClosure.trip_id.in_(trip_ids)).all()


@router.get("/bulk/invoices", response_model=list[schemas.TripInvoiceOut])
def get_trip_invoices_bulk(ids: str = Query(..., description="Comma-separated trip ids"), db: Session = Depends(get_db)):
    """Trip invoices for many trips in one query — replaces one GET
    /{trip_id}/invoice per row. Trips without an invoice are simply absent."""
    trip_ids = _parse_bulk_ids(ids)
    if not trip_ids:
        return []
    return db.query(models.TripInvoice).filter(models.TripInvoice.trip_id.in_(trip_ids)).all()


@router.get("/customer-profitability/top-trips", tags=["Trips"], dependencies=[Depends(require_roles())])  # profit figures — Admin only
def get_customer_top_profitable_trips(
    customer_id: int = Query(...),
    route: Optional[str] = Query(None, description="Trip.destination label — trips on this route are listed first; other routes fill any remaining slots"),
    route_id: Optional[int] = Query(None, description="Customer route (destination) id — preferred over `route`: trips linked to this route count as on-route; unlinked older trips fall back to the label"),
    limit: int = Query(10, le=500),
    db: Session = Depends(get_db),
):
    """
    This customer's completed trips ranked by profit (highest first), each
    naming the driver and truck that achieved it — powers the "most
    profitable trips" panel shown in the Assign Trip dialog once a customer
    and route are picked. Same revenue/expense formula as
    GET /customer-profitability, but scoped to one customer(+route) and
    sorted by profit instead of date, with driver/truck attribution.
    """
    q = (
        db.query(models.Trip)
        .join(models.TripSheet, models.TripSheet.trip_id == models.Trip.id)
        .filter(
            models.Trip.customer_id == customer_id,
            models.Trip.status == "Completed",
            models.Trip.deleted_at.is_(None),
            # A trip an Auditor has flagged for rechecking (Booking Sheet /
            # Trip Sheet data suspected incorrect) is left out entirely here,
            # not just marked — unlike the profitability reports, this feed
            # exists purely to recommend a driver/truck combo, and a disputed
            # profit figure has no business being recommended as a "top
            # performer" while it's still under review.
            models.Trip.flagged_for_recheck.is_(False),
        )
    )
    trips = q.all()
    if not trips:
        return []

    driver_names = {d.driver_id: d.name for d in db.query(models.Driver.driver_id, models.Driver.name).all()}
    truck_regs = {t.truck_id: t.registration_number for t in db.query(models.Truck.truck_id, models.Truck.registration_number).all()}

    def _on_route(trip) -> bool:
        if route_id is not None:
            if trip.customer_destination_id is not None:
                return trip.customer_destination_id == route_id
            return bool(route) and trip.destination == route  # older, unlinked trip
        return (not route) or trip.destination == route

    results = []
    import pl_km
    journey_km = pl_km.km_map(db)      # each trip's P&L km: its Approx KM / route km (pl_km.py)
    for trip in trips:
        sheet = trip.sheet
        if not sheet:
            continue
        revenue = float(sheet.hire_amount or 0) - float(trip.transport_commission_amount or 0)
        expense = float(sheet.total_expense or 0)
        km = journey_km.get(trip.id, float(sheet.total_km or 0))
        profit = revenue - expense
        results.append({
            "trip_id": trip.id,
            "trip_id_str": trip.trip_id,
            "date": sheet.trip_completed_date.isoformat() if sheet.trip_completed_date else None,
            "route": trip.destination or "",
            "driver_id": trip.driver_id,
            "driver_name": driver_names.get(trip.driver_id, trip.driver_id or "—"),
            "vehicle_id": trip.vehicle_id,
            "truck_registration": truck_regs.get(trip.vehicle_id, trip.vehicle_id or "—"),
            "revenue": round(revenue, 2),
            "expense": round(expense, 2),
            "profit": round(profit, 2),
            "margin_pct": round((profit / revenue * 100) if revenue > 0 else 0.0, 2),
            "km": round(km, 2),
            "on_route": _on_route(trip),
        })

    # Trips on the picked route come first (by profit); if there are fewer than
    # `limit` of them, the list is filled with this customer's other routes so
    # the panel still has a useful top list. Each row says which it is.
    results.sort(key=lambda t: (not t["on_route"], -t["profit"]))
    return results[:limit]


def _lane_key(origin: Optional[str], destination: Optional[str]) -> tuple[str, str]:
    """A route as a road, independent of customer: normalised origin → destination."""
    return ((origin or "").strip().upper(), (destination or "").strip().upper())


def profit_level(profit: Optional[float], margin_pct: Optional[float]) -> Optional[str]:
    """Customer Insights shows a colour, not the money (only Admin sees ₹).
    Profits are green, shaded by margin; ₹0 is blue; losses by how much:

        top     margin ≥ 40%          small_loss  loss < ₹500
        strong  25% ≤ margin < 40%    mid_loss    ₹500 ≤ loss ≤ ₹2,500
        good    10% ≤ margin < 25%    big_loss    loss > ₹2,500
        thin    margin < 10%          zero        ₹0 (to the rupee)
    """
    if profit is None:
        return None
    if round(profit) == 0:
        return "zero"
    if profit > 0:
        m = margin_pct if margin_pct is not None else 0
        return "top" if m >= 40 else "strong" if m >= 25 else "good" if m >= 10 else "thin"
    loss = -profit
    return "small_loss" if loss < 500 else "mid_loss" if loss <= 2500 else "big_loss"


# Money that only Admin may see in Customer Insights — everyone else gets the
# levels above (and the order, which is still by real profit).
_INSIGHT_TRIP_MONEY = ("revenue", "trip_expense", "cost_per_km", "truck_cost", "final_profit", "margin_pct")
_INSIGHT_RANK_MONEY = ("total_profit", "avg_profit", "avg_margin_pct")
_INSIGHT_COST_MONEY = ("cost_per_km", "est_cost", "est_profit")


@router.get("/route-insights", tags=["Trips"])
def get_route_insights(
    customer_id: int = Query(...),
    route_id: Optional[int] = Query(None, description="The customer route (customer_destinations.id) picked"),
    route: Optional[str] = Query(None, description="The route's destination label (Trip.destination) — for older trips not linked by id"),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Customer Insights (Assign Trip form + Insights → Trip Planner) for one
    customer route. Every profit here is FINAL PROFIT in the Running Cost
    Calculator's Advanced mode, the same as Profitability's last column:

        Final Profit = Hire (less commission) − Trip Expenses − KM × Cost/KM

    Trips are split so nothing is mixed silently:
      this_route       — this customer's trips on this route (shown first)
      other_customers  — other customers' trips on the same road (origin →
                         destination), for when this customer has little or no history
      other_routes     — this customer's trips on its other routes (Trips tab only)
    Trucks / drivers are ranked by average Final Profit over ALL their trips in
    each group (not just the top few). cost_trucks ranks the fleet by Cost/KM
    with an estimate for this route and each truck's availability.
    """
    from routers.running_cost import _compute_basic_advanced_cost_per_km

    # Advanced Cost/KM per truck — only where its diesel part is known. A
    # Cost/KM with no diesel (no fuel logs yet) is far too low, and would make
    # that truck look like the cheapest / most profitable.
    parts = _compute_basic_advanced_cost_per_km(db, "Advanced", with_parts=True, include_removed=True)
    cpk = {tid: d["total"] for tid, d in parts.items() if d.get("total") is not None and d.get("fuel") is not None}
    dest = db.get(models.CustomerDestination, route_id) if route_id else None
    if dest and dest.customer_id != customer_id:
        dest = None
    route_label = route or ((dest.destination_name or dest.destination_address or "") or dest.destination_state if dest else "")
    route_origin = ((dest.origin_address or dest.origin_state) if dest else "") or ""

    trucks = {t.truck_id: t for t in db.query(models.Truck).all()}
    drivers = {d.driver_id: d for d in db.query(models.Driver).all()}
    customers = {c.id: c.name for c in db.query(models.Customer.id, models.Customer.name).all()}

    rows_q = (
        db.query(models.Trip)
        .join(models.TripSheet, models.TripSheet.trip_id == models.Trip.id)
        .filter(
            models.Trip.status == "Completed",
            models.Trip.deleted_at.is_(None),
            # A disputed figure has no business being recommended.
            models.Trip.flagged_for_recheck.is_(False),
        )
    )

    # The road this route runs on — from the route itself, else from this
    # customer's past trips on it.
    def on_this_route(trip) -> bool:
        if route_id is not None and trip.customer_destination_id is not None:
            return trip.customer_destination_id == route_id
        return bool(route_label) and trip.destination == route_label

    customer_trips = rows_q.filter(models.Trip.customer_id == customer_id).all()
    lane = _lane_key(route_origin, route_label) if route_origin else None
    if lane is None:
        mine = [t for t in customer_trips if on_this_route(t)]
        if mine:
            lane = _lane_key(mine[0].origin, mine[0].destination)

    import pl_km
    journey_km = pl_km.km_map(db)      # each trip's P&L km: its Approx KM / route km (pl_km.py)

    def row(trip) -> dict:
        sheet = trip.sheet
        truck = trucks.get(trip.vehicle_id)
        driver = drivers.get(trip.driver_id)
        revenue = float(sheet.hire_amount or 0) - float(trip.transport_commission_amount or 0)
        expense = float(sheet.total_expense or 0)
        km = journey_km.get(trip.id, float(sheet.total_km or 0))
        rate = cpk.get(trip.vehicle_id)
        truck_cost = km * rate if rate is not None and km > 0 else None
        final = revenue - expense - truck_cost if truck_cost is not None else None
        return {
            "trip_id": trip.id,
            "trip_id_str": trip.trip_id,
            "date": sheet.trip_completed_date.isoformat() if sheet.trip_completed_date else None,
            "customer_name": (trip.custom_customer_name if trip.use_custom_customer else customers.get(trip.customer_id)) or "",
            "origin": trip.origin or "",
            "destination": trip.destination or "",
            "container": trip.container_specification or "",
            "driver_id": trip.driver_id,
            "driver_name": driver.name if driver else (trip.driver_id or "—"),
            "driver_left": bool(driver is None or driver.deleted_at is not None),
            "vehicle_id": trip.vehicle_id,
            "truck_registration": truck.registration_number if truck else (trip.vehicle_id or "—"),
            "truck_removed": (truck.disposal_type or "Deleted") if truck and truck.deleted_at is not None else None,
            "revenue": round(revenue, 2),
            "trip_expense": round(expense, 2),
            "km": round(km, 2),
            "cost_per_km": round(rate, 4) if rate is not None else None,
            "truck_cost": round(truck_cost, 2) if truck_cost is not None else None,
            "final_profit": round(final, 2) if final is not None else None,
            "margin_pct": round(final / revenue * 100, 1) if final is not None and revenue > 0 else None,
            "profit_level": profit_level(final, final / revenue * 100 if final is not None and revenue > 0 else None),
        }

    by_profit = lambda r: (r["final_profit"] is None, -(r["final_profit"] or 0))
    this_route = sorted((row(t) for t in customer_trips if t.sheet and on_this_route(t)), key=by_profit)
    other_routes = sorted((row(t) for t in customer_trips if t.sheet and not on_this_route(t)), key=by_profit)
    other_customers = []
    if lane and lane[0] and lane[1]:
        other_customers = sorted(
            (row(t) for t in rows_q.filter(models.Trip.customer_id != customer_id).all()
             if t.sheet and _lane_key(t.origin, t.destination) == lane),
            key=by_profit,
        )

    def ranked(rows: list[dict], key: str) -> list[dict]:
        """Average Final Profit per trip over every trip in `rows` (with a
        profit), grouped by truck or driver. Removed trucks / drivers who left
        aren't recommended."""
        groups: dict[str, list[dict]] = {}
        for r in rows:
            if r["final_profit"] is None:
                continue
            if key == "truck" and r["truck_removed"]:
                continue
            if key == "driver" and r["driver_left"]:
                continue
            gid = r["vehicle_id"] if key == "truck" else r["driver_id"]
            if gid:
                groups.setdefault(gid, []).append(r)
        out = []
        for gid, rs in groups.items():
            total = sum(r["final_profit"] for r in rs)
            margins = [r["margin_pct"] for r in rs if r["margin_pct"] is not None]
            avg_margin = sum(margins) / len(margins) if margins else None
            out.append({
                "id": gid,
                "name": rs[0]["truck_registration"] if key == "truck" else rs[0]["driver_name"],
                "trip_count": len(rs),
                "total_profit": round(total, 2),
                "avg_profit": round(total / len(rs), 2),
                "avg_margin_pct": round(sum(margins) / len(margins), 1) if margins else None,
                "loss_trips": sum(1 for r in rs if r["final_profit"] < 0),
                "profit_trips": sum(1 for r in rs if r["final_profit"] > 0),
                "profit_level": profit_level(total / len(rs), avg_margin),
            })
        return sorted(out, key=lambda x: -x["avg_profit"])

    # Estimates for planning this route.
    lane_rows = this_route + other_customers
    km_hist = [r["km"] for r in lane_rows if r["km"] > 0]
    if dest and dest.approx_distance_km and float(dest.approx_distance_km) > 0:
        est_km, km_source = float(dest.approx_distance_km), "Route's approx distance"
    elif km_hist:
        est_km, km_source = sum(km_hist) / len(km_hist), f"Average of {len(km_hist)} past trip(s) on this route"
    else:
        est_km, km_source = None, None
    pricing = None
    if route_id:
        pricing = db.query(models.CustomerPricing).filter_by(customer_id=customer_id, customer_destination_id=route_id).first()
    if pricing is None and route_label:
        pricing = db.query(models.CustomerPricing).filter_by(customer_id=customer_id, customer_destination=route_label).first()
    if pricing and pricing.rate:
        est_hire = float(pricing.rate or 0) - float(pricing.commission_amount or 0)
        hire_source = "Customer pricing for this route (less commission)"
    elif this_route:
        est_hire = sum(r["revenue"] for r in this_route) / len(this_route)
        hire_source = f"Average hire of {len(this_route)} past trip(s)"
    else:
        est_hire, hire_source = None, None
    exp_rows = this_route or other_customers
    if exp_rows:
        est_expense = sum(r["trip_expense"] for r in exp_rows) / len(exp_rows)
        expense_source = f"Average trip expenses of {len(exp_rows)} past trip(s){'' if this_route else ' (other customers)'}"
    else:
        est_expense, expense_source = None, None

    busy = {
        t.vehicle_id for t in db.query(models.Trip.vehicle_id).filter(
            models.Trip.deleted_at.is_(None),
            models.Trip.status.notin_(("Completed", "Cancelled")),
            models.Trip.vehicle_id.isnot(None),
        )
    }
    assigned = {a.vehicle_id: a.driver_id for a in db.query(models.DriverAssignment).all()}
    cost_trucks = []
    for t in trucks.values():
        if t.deleted_at is not None:
            continue
        rate = cpk.get(t.truck_id)
        if rate is None:
            continue
        status = "On a trip" if t.truck_id in busy else ("Available" if t.truck_id in assigned else "No driver")
        est_cost = est_km * rate if est_km else None
        est_profit = (est_hire - (est_expense or 0) - est_cost) if est_hire is not None and est_cost is not None else None
        d = drivers.get(assigned.get(t.truck_id))
        cost_trucks.append({
            "truck_id": t.truck_id,
            "registration_number": t.registration_number,
            "manufacturer": t.manufacturer or "",
            "cost_per_km": round(rate, 4),
            "est_cost": round(est_cost, 2) if est_cost is not None else None,
            "est_profit": round(est_profit, 2) if est_profit is not None else None,
            "profit_level": profit_level(
                est_profit, est_profit / est_hire * 100 if est_profit is not None and est_hire else None),
            "status": status,
            "driver_name": d.name if d else None,
        })
    cost_trucks.sort(key=lambda x: x["cost_per_km"])
    # Cheapest / middle / costliest third of the fleet to run — shown instead
    # of ₹/km to everyone but Admin.
    for i, c in enumerate(cost_trucks):
        c["cost_band"] = ("low", "mid", "high")[min(2, i * 3 // len(cost_trucks))]
    without_cost = sum(1 for t in trucks.values() if t.deleted_at is None and cpk.get(t.truck_id) is None)

    trucks_rank = {"this_route": ranked(this_route, "truck"), "other_customers": ranked(other_customers, "truck")}
    drivers_rank = {"this_route": ranked(this_route, "driver"), "other_customers": ranked(other_customers, "driver")}
    show_money = current_user.role == "Admin"
    if not show_money:
        for group in (this_route, other_customers, other_routes):
            for r in group:
                for k in _INSIGHT_TRIP_MONEY:
                    r.pop(k, None)
        for group in (*trucks_rank.values(), *drivers_rank.values()):
            for r in group:
                for k in _INSIGHT_RANK_MONEY:
                    r.pop(k, None)
        for c in cost_trucks:
            for k in _INSIGHT_COST_MONEY:
                c.pop(k, None)

    return {
        "mode": "Advanced",
        "show_money": show_money,
        "route": {
            "label": route_label,
            "origin": lane[0] if lane else route_origin,
            "destination": lane[1] if lane else route_label,
            "est_km": round(est_km, 1) if est_km else None,
            "km_source": km_source,
            "est_hire": round(est_hire, 2) if est_hire is not None else None,
            "hire_source": hire_source,
            "est_expense": round(est_expense, 2) if est_expense is not None else None,
            "expense_source": expense_source,
        },
        "trips": {"this_route": this_route, "other_customers": other_customers, "other_routes": other_routes},
        "trucks": trucks_rank,
        "drivers": drivers_rank,
        "cost_trucks": cost_trucks,
        "trucks_without_cost": without_cost,
    }


def _stamp_km_source(trip, before, user: TokenUser) -> None:
    """Who typed the Approx KM comes from the login, never the client. An edit
    that leaves the km and its source as they were keeps the original name."""
    trip.approx_km_by = None
    if trip.approx_km is None:
        trip.approx_km_source = None
        return
    if before is not None:
        km, src, by = before
        same_km = km is not None and float(km) == float(trip.approx_km)
        if same_km and src == trip.approx_km_source:
            trip.approx_km_by = by
            return
    if trip.approx_km_source == "typed":
        trip.approx_km_by = (user.name or "")[:120] or None


_BOOKING_REF = re.compile(r"^CGI/(\d{6})/(\d{3,})/\d{2}-\d{2}$")


def next_booking_reference(db: Session, booking_date) -> str:
    """CGI/<ddmmyy>/<next number>/<financial year> for that booking date
    (2026-12-12). The number follows the HIGHEST already used for that date —
    deleted trips and trips whose date was edited later included — never a
    count, so a moved or deleted trip can't make it hand out a taken number."""
    ddmmyy = booking_date.strftime("%d%m%y")
    used = [ref for (ref,) in db.query(models.Trip.booking_reference_no)
            .filter(models.Trip.booking_reference_no.like(f"CGI/{ddmmyy}/%"))]
    top = max((int(m.group(2)) for m in map(_BOOKING_REF.match, used) if m and m.group(1) == ddmmyy), default=0)
    fy = booking_date.year if booking_date.month >= 4 else booking_date.year - 1
    return f"CGI/{ddmmyy}/{top + 1:03d}/{str(fy)[2:]}-{str(fy + 1)[2:]}"


@router.get("/next-booking-ref")
def get_next_booking_reference(date_: date_type = Query(..., alias="date"), db: Session = Depends(get_db)):
    """The Booking Reference No a new trip on this booking date will get. A
    preview: the number is settled when the trip is saved (create_trip)."""
    return {"booking_reference_no": next_booking_reference(db, date_)}


@router.post("", response_model=schemas.TripOut, status_code=201)
def create_trip(
    payload: schemas.TripCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    # The reference is made by the app, so a taken one (someone booked the same
    # date a moment ago, or an older trip kept the number after its date was
    # edited) just moves on to the next free number for that date (2026-12-12).
    ref = payload.booking_reference_no or ""
    taken = db.query(models.Trip.id).filter(models.Trip.booking_reference_no == ref).first() is not None
    m = _BOOKING_REF.match(ref)
    wrong_day = bool(m) and payload.booking_created_date is not None \
        and m.group(1) != payload.booking_created_date.strftime("%d%m%y")
    # Only the app's own CGI/… numbers move; any other taken reference is
    # refused just below (check_trip_duplicates).
    if m and (taken or wrong_day) and payload.booking_created_date is not None:
        payload.booking_reference_no = next_booking_reference(db, payload.booking_created_date)
    check_trip_duplicates(db, payload)
    if db.query(models.Trip).filter(models.Trip.trip_id == payload.trip_id).first():
        raise HTTPException(400, f"Trip ID {payload.trip_id} already exists")
    _check_driver_truck_conflict(db, payload.driver_id, payload.vehicle_id)
    trip = models.Trip(**payload.model_dump(exclude={"edit_context"}))
    _stamp_km_source(trip, None, current_user)
    _check_custom_customer(trip)
    _check_route_link(db, trip)
    _check_places(trip)
    _own_fleet(db, trip)
    _check_container_spec(trip)
    _check_truck_fits(db, trip)
    _check_cargo(trip)
    _check_return_link(db, trip, current_user)
    _note_journey_grew(db, trip, None, current_user)
    _check_open_journey(db, trip)
    _stamp_empty_km(trip, None, current_user)
    db.add(trip)
    db.commit()
    db.refresh(trip)
    _remember_customer_origin(db, trip.customer_id, trip.origin)
    emit("trip_created", {"trip_id": trip.trip_id})
    emit("trip_assigned", {
        "trip_id": trip.trip_id,
        "origin": trip.origin or "",
        "destination": trip.destination or "",
        "assigned_by": current_user.name,
    })
    # Persist so users who were offline still see it on reconnect
    db.add(models.Notification(
        event_type="trip_assigned",
        title=f"Trip {trip.trip_id} assigned",
        message=json.dumps({"origin": trip.origin or "", "destination": trip.destination or "", "by": current_user.name}),
        trip_id_str=trip.trip_id,
        booking_reference_no=trip.booking_reference_no,
        target_roles=_ALL_ROLES,
        created_by=current_user.name,
        created_by_role=current_user.role,
    ))
    db.add(models.TripEditEvent(
        trip_id=trip.id, event="Booking Created",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    return _enrich(trip)


@router.get("/autocomplete-values")
def get_autocomplete_values(db: Session = Depends(get_db)):
    origins = (
        db.query(models.Trip.origin)
        .filter(models.Trip.origin.isnot(None), models.Trip.origin != "")
        .distinct()
        .all()
    )
    destinations = (
        db.query(models.Trip.destination)
        .filter(models.Trip.destination.isnot(None), models.Trip.destination != "")
        .distinct()
        .all()
    )
    return {
        "origins": sorted({r[0] for r in origins}),
        "destinations": sorted({r[0] for r in destinations}),
    }


@router.get("/cargo-references", response_model=list[str])
def list_cargo_references(db: Session = Depends(get_db)):
    rows = (
        db.query(models.Trip.cargo_reference)
        .filter(models.Trip.cargo_reference.isnot(None), models.Trip.cargo_reference != "")
        .distinct()
        .all()
    )
    return sorted({r[0].strip() for r in rows if r[0] and r[0].strip()})


@router.get("/shipping-lines", response_model=list[str])
def list_shipping_lines(db: Session = Depends(get_db)):
    rows = (
        db.query(models.Trip.shipping_line)
        .filter(models.Trip.shipping_line.isnot(None), models.Trip.shipping_line != "")
        .distinct()
        .all()
    )
    return sorted({r[0].strip() for r in rows if r[0] and r[0].strip()})


def _current_fy() -> str:
    today = date_type.today()
    start_year = today.year if today.month >= 4 else today.year - 1
    return f"{str(start_year)[2:]}{str(start_year+1)[2:]}"


# Each invoice series (its prefix + the invoice types that share the counter).
# Bill of Supply and Tax Invoice deliberately share the "T" series so their
# numbers form one continuous, non-overlapping sequence.
def _series_for(invoice_type: str):
    if invoice_type == "Transport Memo":
        return "TM", ["Transport Memo"]
    return "T", ["Bill of Supply", "Tax Invoice"]


def _next_invoice_no(db: Session, invoice_type: str, fy: str) -> str:
    """Next number in the series, computed as MAX(existing suffix) + 1.

    Using the max existing suffix (not COUNT) guarantees the new number is
    strictly greater than every number already issued in this series for the FY,
    so it can never collide with an existing 'T####' or 'BS####' — even if rows
    were ever removed. Existing invoices are never modified.
    """
    prefix, types = _series_for(invoice_type)
    # Also search the old hyphenated FY format (e.g. CGI26-27/...) so the
    # counter stays continuous when invoices were created before this format change.
    fy_old = f"{fy[:2]}-{fy[2:]}"
    rows = db.query(models.TripInvoice.invoice_no).filter(
        models.TripInvoice.invoice_type.in_(types),
        or_(
            models.TripInvoice.invoice_no.like(f"CGI{fy}/%"),
            models.TripInvoice.invoice_no.like(f"CGI{fy_old}/%"),
        ),
    ).all()
    max_seq = 0
    for (no,) in rows:
        if not no:
            continue
        m = re.search(r"(\d+)$", no)  # trailing digits, ignores the letter prefix
        if m:
            max_seq = max(max_seq, int(m.group(1)))
    return f"CGI{fy}/{prefix}{max_seq + 1}"


@router.get("/ai-counts")
def get_ai_counts(db: Session = Depends(get_db)):
    """Pure SQL counts for the AI assistant — no row loading, fast at any scale."""
    _ACTIVE = {"Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded"}

    def _count(*filters):
        return db.query(func.count(models.Trip.id)).filter(*filters).scalar() or 0

    return {
        "total_trips": _count(),
        "active": _count(models.Trip.status.in_(_ACTIVE)),
        "pending_sheet_collection": _count(
            models.Trip.trip_sheet_collected == False,
            # A sheet entered directly (no "Collected" tick) isn't waiting for the yard.
            ~models.Trip.sheet.has(),
            models.Trip.status.in_(_ACTIVE | {"Completed"}),
        ),
        "pending_reconciliation": _count(
            models.Trip.trip_sheet_collected == True,
            models.Trip.trip_sheet_received == False,
        ),
        "pending_verification": _count(
            models.Trip.trip_sheet_received == True,
            models.Trip.verification_status == "pending",
        ),
        "pending_invoice": _count(
            models.Trip.verification_status == "verified",
            models.Trip.is_invoiced == False,
            models.Trip.invoice_required == True,
        ),
        "invoiced": _count(models.Trip.is_invoiced == True),
    }


@router.get("/invoices/next-seq")
def get_next_invoice_seq(invoice_type: str, db: Session = Depends(get_db)):
    # Preview only — the authoritative number is assigned atomically at save time
    # (see generate_invoice), so this may differ if others save in between.
    return {"invoice_no": _next_invoice_no(db, invoice_type, _current_fy())}


@router.get("/invoice-group")
def get_invoice_group(invoice_no: str, db: Session = Depends(get_db)):
    """Trip ids of a real combined invoice's sibling trips (2+ means combined).
    Filters on is_combined, NOT just invoice_no equality — some legacy trips
    share an old-format invoice_no by accident and must never read as
    combined. Returns [] for a normal, non-combined invoice.
    """
    rows = db.query(models.TripInvoice.trip_id).filter(
        models.TripInvoice.invoice_no == invoice_no,
        models.TripInvoice.is_combined == True,  # noqa: E712
    ).all()
    return [i for (i,) in rows]


@router.post("/invoice-combined", response_model=list[schemas.TripOut])
def generate_combined_invoice(payload: schemas.CombinedInvoiceCreate, db: Session = Depends(get_db)):
    """Generate ONE invoice number shared across several Verified, not-yet-invoiced
    trips for the same customer. Each trip still gets its own TripInvoice row
    (keeping every single-trip feature — Edit Invoice, Preview, LR/DAB/CAB — working
    unmodified), but all rows share invoice_no, so grouping by invoice_no reads them
    back as one combined document. See get_invoice_group().
    """
    if len(payload.trips) < 2:
        raise HTTPException(400, "A combined invoice needs at least 2 trips")

    trip_ids = [t.trip_id for t in payload.trips]
    if len(set(trip_ids)) != len(trip_ids):
        raise HTTPException(400, "Duplicate trip in combined invoice request")

    # SELECT FOR UPDATE — serialises concurrent invoice generation on these trips
    trips = (
        db.query(models.Trip)
        .with_for_update()
        .options(joinedload(models.Trip.closure), joinedload(models.Trip.sheet))
        .filter(models.Trip.id.in_(trip_ids))
        .all()
    )
    trips_by_id = {t.id: t for t in trips}
    missing = [tid for tid in trip_ids if tid not in trips_by_id]
    if missing:
        raise HTTPException(404, f"Trip(s) not found: {missing}")

    customer_ids = {t.customer_id for t in trips}
    if len(customer_ids) != 1:
        raise HTTPException(400, "All trips in a combined invoice must belong to the same customer")

    for t in trips:
        if not t.sheet:
            raise HTTPException(400, f"Trip {t.trip_id} has no trip sheet")
        if t.verification_status != "verified":
            raise HTTPException(400, f"Trip {t.trip_id} is not Verified")
        if t.is_invoiced:
            raise HTTPException(400, f"Trip {t.trip_id} is already invoiced")

    shared = payload.model_dump(exclude={"trips"}, exclude_unset=True)
    inv_type = shared.get("invoice_type") or "Tax Invoice"

    got_lock = db.execute(text("SELECT GET_LOCK('cgi_invoice_no', 10)")).scalar()
    try:
        invoice_no = _next_invoice_no(db, inv_type, _current_fy())
        for line in payload.trips:
            trip = trips_by_id[line.trip_id]
            trip.is_invoiced = True
            _revert_temp_branch_if_needed(db, trip)
            line_data = line.model_dump(exclude={"trip_id"}, exclude_unset=True)
            row_data = {**shared, **line_data, "invoice_no": invoice_no, "is_combined": True}
            db.add(models.TripInvoice(trip_id=trip.id, **row_data))
        db.commit()
    finally:
        if got_lock:
            db.execute(text("SELECT RELEASE_LOCK('cgi_invoice_no')"))

    for t in trips:
        db.refresh(t)
    return [_enrich(t) for t in trips]


@router.get("/recheck-events", response_model=list[schemas.TripRecheckEventListOut])
def list_all_recheck_events(db: Session = Depends(get_db)):
    """Every Flag / Return for Review / Verify event ever logged, across every
    trip — the page-wide "Recheck History" log on Audit Flagged Trips, so the
    full audit trail is searchable in one place instead of opening each
    trip's history individually. Most recent first. Registered before
    GET /{trip_id} so "recheck-events" isn't swallowed as a trip_id path param.
    """
    events = (
        db.query(models.TripRecheckEvent)
        .order_by(models.TripRecheckEvent.created_at.desc(), models.TripRecheckEvent.id.desc())
        .all()
    )
    if not events:
        return []
    trip_ids = {e.trip_id for e in events}
    trips_by_id = {t.id: t for t in db.query(models.Trip).filter(models.Trip.id.in_(trip_ids)).all()}
    driver_names = {d.driver_id: d.name for d in db.query(models.Driver.driver_id, models.Driver.name).all()}
    # The truck too, so Vehicle Based Record's Edit History can show and search it.
    truck_regs = {t.truck_id: t.registration_number for t in db.query(models.Truck.truck_id, models.Truck.registration_number).all()}

    result = []
    for e in events:
        trip = trips_by_id.get(e.trip_id)
        result.append({
            "id": e.id,
            "trip_id": e.trip_id,
            "trip_id_str": trip.trip_id if trip else "—",
            "driver_name": driver_names.get(trip.driver_id) if trip else None,
            "vehicle_id": trip.vehicle_id if trip else None,
            "truck_registration": truck_regs.get(trip.vehicle_id) if trip else None,
            "origin": trip.origin if trip else None,
            "destination": trip.destination if trip else None,
            "event": e.event,
            "remark": e.remark,
            "actor_name": e.actor_name,
            "actor_role": e.actor_role,
            "created_at": e.created_at,
        })
    return result


@router.get("/edit-events", response_model=list[schemas.TripEditEventListOut])
def list_all_edit_events(db: Session = Depends(get_db)):
    """Every Booking/Trip Sheet/Closure/Verification save ever logged, across
    every trip — the page-wide "Edit History" log on the Trip History page,
    so who-changed-what is searchable in one place instead of opening each
    trip individually. Most recent first. Registered before GET /{trip_id}
    so "edit-events" isn't swallowed as a trip_id path param.
    """
    events = (
        db.query(models.TripEditEvent)
        .order_by(models.TripEditEvent.created_at.desc(), models.TripEditEvent.id.desc())
        .all()
    )
    if not events:
        return []
    trip_ids = {e.trip_id for e in events}
    trips_by_id = {t.id: t for t in db.query(models.Trip).filter(models.Trip.id.in_(trip_ids)).all()}
    driver_names = {d.driver_id: d.name for d in db.query(models.Driver.driver_id, models.Driver.name).all()}

    result = []
    for e in events:
        trip = trips_by_id.get(e.trip_id)
        result.append({
            "id": e.id,
            "trip_id": e.trip_id,
            "trip_id_str": trip.trip_id if trip else "—",
            "driver_name": driver_names.get(trip.driver_id) if trip else None,
            "origin": trip.origin if trip else None,
            "destination": trip.destination if trip else None,
            "event": e.event,
            "actor_name": e.actor_name,
            "actor_role": e.actor_role,
            "remark": e.remark,
            "created_at": e.created_at,
        })
    return result


@router.get("/audit-verified", response_model=list[schemas.AuditVerifiedTripOut])
def list_audit_verified_trips(db: Session = Depends(get_db)):
    """Registered before GET /{trip_id} so "audit-verified" isn't swallowed as
    a trip_id path param."""
    return audit_verified_rows(db)


def audit_verified_rows(db: Session) -> list[dict]:
    """The counterpart to Flagged Trips: every trip whose most recent Auditor
    recheck event is "Verified" — closed-out review, whether the trip was
    disputed-then-fixed or verified proactively clean. Most recently verified
    first. The Audit Verified Trips page and its export both use this."""
    events = (
        db.query(models.TripRecheckEvent)
        # id (autoincrement) breaks ties deterministically for events created
        # within the same second — created_at alone is only second-precision,
        # so a rapid Flag → Return → Verify sequence can land on one MySQL
        # DATETIME tick and sort arbitrarily without this tiebreaker.
        .order_by(models.TripRecheckEvent.trip_id, models.TripRecheckEvent.created_at.desc(), models.TripRecheckEvent.id.desc())
        .all()
    )
    # Ordered by (trip_id, created_at desc, id desc), so the first row seen for
    # a given trip_id is that trip's latest event — a single pass is enough, no window
    # function needed for a table this size.
    latest_by_trip: dict[int, models.TripRecheckEvent] = {}
    ever_flagged: dict[int, bool] = {}
    for e in events:
        if e.trip_id not in latest_by_trip:
            latest_by_trip[e.trip_id] = e
        if e.event == "Flagged":
            ever_flagged[e.trip_id] = True

    verified_ids = [tid for tid, e in latest_by_trip.items() if e.event == "Verified"]
    if not verified_ids:
        return []

    trips_by_id = {t.id: t for t in db.query(models.Trip).filter(
        models.Trip.id.in_(verified_ids), models.Trip.deleted_at.is_(None)).all()}
    driver_names = {d.driver_id: d.name for d in db.query(models.Driver.driver_id, models.Driver.name).all()}

    result = []
    for tid in verified_ids:
        trip = trips_by_id.get(tid)
        if not trip:
            continue
        e = latest_by_trip[tid]
        result.append({
            "trip_id": trip.id,
            "trip_id_str": trip.trip_id,
            "driver_name": driver_names.get(trip.driver_id),
            "origin": trip.origin,
            "destination": trip.destination,
            "scheduled_date": trip.scheduled_date,
            "verified_by": e.actor_name,
            "verified_role": e.actor_role,
            "verified_at": e.created_at,
            "verified_remark": e.remark,
            "was_disputed": ever_flagged.get(tid, False),
        })
    result.sort(key=lambda r: r["verified_at"], reverse=True)
    return result


def pending_audit_rows(db: Session) -> list[dict]:
    """Completed trips verified by Accounts (they've reached the Auditor on
    Driver / Vehicle Based Record) that the Auditor hasn't verified or flagged.
    Oldest first. The Pending Audit page and its Excel export both use this."""
    trips = (
        db.query(models.Trip)
        .filter(
            models.Trip.deleted_at.is_(None),
            models.Trip.status == "Completed",
            models.Trip.verification_status == "verified",
            models.Trip.flagged_for_recheck.is_(False),
            models.Trip.audit_verified.is_(False),
        )
        .order_by(models.Trip.scheduled_date, models.Trip.id)
        .all()
    )
    driver_names = {d.driver_id: d.name for d in db.query(models.Driver.driver_id, models.Driver.name).all()}
    registrations = dict(db.query(models.Truck.truck_id, models.Truck.registration_number).all())
    return [{
        "trip_id": t.id,
        "trip_id_str": t.trip_id,
        "driver_name": driver_names.get(t.driver_id),
        "vehicle_id": t.vehicle_id,
        "truck_registration": registrations.get(t.vehicle_id),
        "origin": t.origin,
        "destination": t.destination,
        "scheduled_date": t.scheduled_date,
    } for t in trips]


@router.get("/last-trip")
def last_trip(
    vehicle_id: str = Query(..., min_length=1, max_length=20),
    trip_id: Optional[int] = Query(None, description="The trip being edited (left out)"),
    db: Session = Depends(get_db),
):
    """Assign Trip, the picked truck's card: its latest trip (by trip date) - from,
    to, driver and distance. Deleted and cancelled trips don't count. None if none."""
    rows = _live_trips(db).filter(models.Trip.vehicle_id == vehicle_id.strip())
    if trip_id is not None:
        rows = rows.filter(models.Trip.id != trip_id)
    dated = [(trip_km.trip_day(t), t.id, t) for t in rows.all()]
    dated = [r for r in dated if r[0] is not None]
    if not dated:
        return None
    d, _, t = max(dated, key=lambda x: (x[0], x[1]))
    driver = db.query(models.Driver.name).filter(models.Driver.driver_id == t.driver_id).scalar() if t.driver_id else None
    # The trip's Approx KM, else its route's km (saved one way; never a paid map lookup here)
    base = trip_km._one_way_km(db, t, allow_geo=False)
    own = base["km"] if base else None
    sheet = t.sheet
    return {"trip_db_id": t.id, "trip_code": t.trip_id, "category": t.trip_category, "date": d.isoformat(),
            "origin": t.origin, "destination": t.destination, "driver_name": driver or t.driver_id,
            # Approx KM as people see it: an Export trip's one-way km x 2 (the round trip)
            "approx_km": own * legs(t.trip_category) if own else None, "round_trip": legs(t.trip_category) == 2,
            "km_from": base["detail"] if base else None,
            # A Return Load's km are on its Import trip's sheet (the whole journey)
            "after_trip": db.query(models.Trip.trip_id).filter(models.Trip.id == t.return_of_trip_id).scalar()
                          if t.return_of_trip_id else None,
            "sheet_km": float(sheet.total_km) if sheet is not None and sheet.total_km else None,
            "status": t.status}


@router.get("/return-candidate")
def return_candidate(
    vehicle_id: str = Query(..., min_length=1, max_length=20),
    trip_id: Optional[int] = Query(None, description="The Return Load being edited (left out)"),
    scheduled_date: Optional[date_type] = Query(None),
    db: Session = Depends(get_db),
):
    """Assign Trip, a Return Load: the trip it may come back after - the truck's
    last trip (up to the scheduled date) when that is an Outstation trip or a
    Return Load (a chain) and has no Return Load yet. None otherwise."""
    rows = _live_trips(db).filter(models.Trip.vehicle_id == vehicle_id.strip())
    if trip_id is not None:
        rows = rows.filter(models.Trip.id != trip_id)
    dated = []
    for t in rows.all():
        d = trip_km.trip_day(t)
        if d is None or (scheduled_date and d > scheduled_date):
            continue
        dated.append((d, t.id, t))
    if not dated:
        return None
    d, _, last = max(dated, key=lambda x: (x[0], x[1]))
    if (last.trip_category or "") not in RETURN_AFTER:
        return None
    row = _option(db, last, d, trip_id, scheduled_date, [])
    return row if row["can_attach"] else None


def _option(db: Session, t: "models.Trip", d, trip_id: Optional[int], scheduled_date, outs: list) -> dict:
    """One trip a Return Load may come back after: what's linked after it (a Return
    Trip: taken; an Outstation trip booked as "no Return Load": replaceable), and a
    date warning. outs: the truck's Outstation trips, (date, id, code)."""
    taken = _live_trips(db).filter(models.Trip.return_of_trip_id == t.id)
    if trip_id is not None:
        taken = taken.filter(models.Trip.id != trip_id)
    other = taken.first()
    replaces = other if other is not None and other.trip_category != "RETURN TRIP" else None
    sheet_in = _sheet_in(t)
    warning = None
    if scheduled_date and d and scheduled_date < d:
        warning = f"This Return Load is dated before {t.trip_id} ({d:%d %b %Y})."
    elif scheduled_date and d:
        nxt = next(((od, oc) for od, oid, oc in sorted(outs) if (od, oid) > (d, t.id)), None)
        if nxt and scheduled_date > nxt[0]:
            warning = f"{nxt[1]} runs between them ({nxt[0]:%d %b %Y}). Is this the right trip?"
    head = None
    if t.trip_category == "RETURN TRIP":
        import journey
        head = journey.root(db, t)
    # A Return Load that left its journey open: the next trip closes it.
    j_open = bool(head is not None and other is None and (head.origin or "").strip()
                  and not _at_base(t.destination, head.origin))
    return {"trip_db_id": t.id, "trip_code": t.trip_id, "category": t.trip_category,
            "journey_head": head.trip_id if head is not None else None,
            "journey_base": head.origin if head is not None else None, "journey_open": j_open,
            "origin": t.origin, "destination": t.destination, "date": d.isoformat() if d else None,
            "approx_km": float(t.approx_km) if t.approx_km else None,
            "can_attach": other is None or replaces is not None,
            "replaces": {"trip_db_id": replaces.id, "trip_code": replaces.trip_id} if replaces is not None else None,
            "sheet_in": sheet_in, "admin_only": replaces is not None and sheet_in, "warning": warning}


def _shown_km(trip) -> str:
    """Approx KM as people see it: an Export trip's one-way km x 2 (the round trip)."""
    if not trip.approx_km:
        return ""
    v = float(trip.approx_km) * legs(trip.trip_category)
    return f"{v:g}" + (" (round trip)" if legs(trip.trip_category) == 2 else "")


@router.get("/return-options")
def return_options(
    vehicle_id: str = Query(..., min_length=1, max_length=20),
    trip_id: Optional[int] = Query(None, description="The Return Load being edited (left out)"),
    scheduled_date: Optional[date_type] = Query(None),
    db: Session = Depends(get_db),
):
    """Assign Trip, a Return Load: the truck's recent Outstation trips and Return
    Trips it may come back after (newest first; ones that already have a Return
    Trip left out), each with a date warning. The one just before the date is
    marked suggested."""
    rows = _live_trips(db).filter(models.Trip.vehicle_id == vehicle_id.strip(),
                                  models.Trip.trip_category.in_(RETURN_AFTER))
    if trip_id is not None:
        rows = rows.filter(models.Trip.id != trip_id)
    dated = sorted(((trip_km.trip_day(t), t.id, t) for t in rows.all() if trip_km.trip_day(t)),
                   key=lambda x: (x[0], x[1]), reverse=True)
    outs = [(d, i, t.trip_id) for d, i, t in dated if is_outstation(t.trip_category)]
    sug = return_candidate(vehicle_id, trip_id, scheduled_date, db)
    out = []
    for d, _, t in dated:
        row = _option(db, t, d, trip_id, scheduled_date, outs)
        if row["can_attach"]:
            row["suggested"] = bool(sug and sug["trip_db_id"] == t.id)
            out.append(row)
        if len(out) >= 10:
            break
    return out


class EmptyRunIn(BaseModel):
    from_trip_id: int
    origin: str
    customer_destination_id: Optional[int] = None
    # The pickup picked from the place list: its state and pin.
    origin_state: Optional[str] = None
    origin_lat: Optional[float] = None
    origin_lon: Optional[float] = None


def _same_place(a: Optional[str], b: Optional[str]) -> bool:
    norm = lambda s: " ".join((s or "").replace(",", " ").split()).lower()
    return bool(norm(a)) and norm(a) == norm(b)


@router.post("/empty-run-km",
             dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def empty_run_km(payload: EmptyRunIn, db: Session = Depends(get_db),
                 current_user: TokenUser = Depends(get_current_user)):
    """Assign Trip, an attached Return Load: the empty run from the trip before
    it's drop (its Destination, or its route's pin) to this trip's pickup (its
    Origin, or the picked route's pin), measured on the map. The same place is
    0 km with no lookup."""
    import geo_distance, geo_usage
    prev = _live_trips(db).filter(models.Trip.id == payload.from_trip_id).first()
    if prev is None:
        raise HTTPException(404, "Trip not found")
    drop, pickup = (prev.destination or "").strip(), payload.origin.strip()
    if not drop:
        raise HTTPException(422, f"{prev.trip_id} has no Destination Location to measure from. Type the km.")
    if not pickup:
        raise HTTPException(422, "Fill in the Origin Location first.")
    base = {"from_trip_code": prev.trip_id, "from": drop, "to": pickup}
    if _same_place(drop, pickup):
        return {**base, "km": 0, "sure": True, "same": True, "warnings": []}
    pin = lambda lat, lon: (float(lat), float(lon)) if lat is not None and lon is not None else None
    prev_route = db.get(models.CustomerDestination, prev.customer_destination_id) if prev.customer_destination_id else None
    route = db.get(models.CustomerDestination, payload.customer_destination_id) if payload.customer_destination_id else None
    d_pin = pin(prev.destination_lat, prev.destination_lon) or (
        pin(prev_route.destination_lat, prev_route.destination_lon) if prev_route else None)
    o_pin = pin(payload.origin_lat, payload.origin_lon) or (pin(route.origin_lat, route.origin_lon) if route else None)
    d_state = prev.destination_state or (prev_route.destination_state if prev_route else None)
    o_state = payload.origin_state or (route.origin_state if route else None)
    try:
        with geo_usage.as_user(current_user):
            r = geo_distance.road_distance(drop, d_state, pickup, o_state, d_pin, o_pin)
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))
    km = r["km"] if r["km"] >= 1 else 0
    return {**base, "km": km, "sure": bool(r.get("sure")), "same": km == 0, "warnings": r.get("warnings") or []}


class AfterOutstationIn(EmptyRunIn):
    pass


@router.post("/after-outstation-km",
             dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def after_outstation_km(payload: AfterOutstationIn, db: Session = Depends(get_db),
                        current_user: TokenUser = Depends(get_current_user)):
    """Assign Trip, an Outstation trip after an Outstation trip with no Return
    Trip: the empty run before it. Starting where that trip started (back to
    base): its own km. Elsewhere: both ways the truck could have come - straight
    from the drop, or back to base and on - for the user to pick."""
    import geo_distance, geo_usage
    prev = _live_trips(db).filter(models.Trip.id == payload.from_trip_id).first()
    if prev is None:
        raise HTTPException(404, "Trip not found")
    # After a Return Load (closing its journey): "back to base" is where the journey started.
    import journey
    home = journey.root(db, prev) if prev.trip_category == "RETURN TRIP" else None
    org = home if home is not None else prev
    start, drop, pickup = (org.origin or "").strip(), (prev.destination or "").strip(), payload.origin.strip()
    if not pickup:
        raise HTTPException(422, "Fill in the Origin Location first.")
    if not start or not drop:
        raise HTTPException(422, f"{prev.trip_id} has no Origin or Destination to measure from. Type the km.")
    base = {"from_trip_code": prev.trip_id, "start": start, "drop": drop, "pickup": pickup}
    pin = lambda lat, lon: (float(lat), float(lon)) if lat is not None and lon is not None else None
    prev_route = db.get(models.CustomerDestination, prev.customer_destination_id) if prev.customer_destination_id else None
    route = db.get(models.CustomerDestination, payload.customer_destination_id) if payload.customer_destination_id else None
    org_route = prev_route if org is prev else (db.get(models.CustomerDestination, org.customer_destination_id)
                                                 if org.customer_destination_id else None)
    start_at = (start, org.origin_state or (org_route.origin_state if org_route else None),
                pin(org.origin_lat, org.origin_lon) or (pin(org_route.origin_lat, org_route.origin_lon) if org_route else None))
    drop_at = (drop, prev.destination_state or (prev_route.destination_state if prev_route else None),
               pin(prev.destination_lat, prev.destination_lon) or (pin(prev_route.destination_lat, prev_route.destination_lon) if prev_route else None))
    pick_at = (pickup, payload.origin_state or (route.origin_state if route else None),
               pin(payload.origin_lat, payload.origin_lon) or (pin(route.origin_lat, route.origin_lon) if route else None))

    def measure(a, b):
        r = geo_distance.road_distance(a[0], a[1], b[0], b[1], a[2], b[2])
        return (r["km"] if r["km"] >= 1 else 0), bool(r.get("sure"))

    try:
        with geo_usage.as_user(current_user):
            own = float(prev.approx_km) if prev.approx_km and org is prev else None
            back_km, back_sure = (own, True) if own else measure(drop_at, start_at)
            if _same_place(start, pickup):
                return {**base, "case": "back", "km": back_km, "back_km": back_km, "sure": back_sure}
            if _same_place(drop, pickup):
                return {**base, "case": "same", "km": 0, "sure": True}
            direct_km, direct_sure = measure(drop_at, pick_at)
            onward_km, onward_sure = measure(start_at, pick_at)
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))
    return {**base, "case": "choose", "direct_km": direct_km, "back_km": back_km, "onward_km": onward_km,
            "via_km": round(back_km + onward_km, 1), "sure": direct_sure and back_sure and onward_sure}


@router.get("/{trip_id}/journey-impact")
def journey_impact(trip_id: int, db: Session = Depends(get_db)):
    """Before detaching / cancelling / deleting: does this break a journey whose
    Outstation sheet holds the km? {"message": ...} or {"message": None}."""
    import journey
    trip = db.get(models.Trip, trip_id)
    if trip is None:
        raise HTTPException(404, "Trip not found")
    info = journey.impact(db, trip)
    return {"message": info["message"] if info else None}


@router.get("/{trip_id}/linked")
def linked_trips(trip_id: int, db: Session = Depends(get_db)):
    """Trip Sheet: the trips linked after this one on the Assign Trip form, in
    order - its Return Load (and the Return Loads chained after it), or the
    next Outstation trip booked after confirming it had no Return Load."""
    trip = _live_trips(db).filter(models.Trip.id == trip_id).first()
    if trip is None:
        raise HTTPException(404, "Trip not found")
    after, cur, seen = [], trip, {trip.id}
    while len(after) < 10:
        nxt = _live_trips(db).filter(models.Trip.return_of_trip_id == cur.id).first()
        if nxt is None or nxt.id in seen:
            break
        seen.add(nxt.id)
        after.append({"trip_db_id": nxt.id, "trip_code": nxt.trip_id, "category": nxt.trip_category,
                      "origin": nxt.origin, "destination": nxt.destination,
                      "empty_km_before": float(nxt.empty_km_before) if nxt.empty_km_before is not None else None,
                      "empty_km_source": nxt.empty_km_source, "has_sheet": nxt.sheet is not None,
                      "approx_km": float(nxt.approx_km) if nxt.approx_km is not None else None})
        cur = nxt
    import journey
    plan = journey.planned(db, trip, allow_geo=True) if takes_return(trip.trip_category) else None
    head = journey.root(db, trip) if trip.trip_category == "RETURN TRIP" else None
    return {"after": after, "no_return_confirmed_by": trip.no_return_confirmed_by,
            "no_return_confirmed_at": trip.no_return_confirmed_at,
            "planned": plan,
            # A Return Trip: its journey's Outstation trip, and whether its km are there.
            "journey_head": {"trip_db_id": head.id, "trip_code": head.trip_id, "origin": head.origin,
                             "destination": head.destination, "has_sheet": head.sheet is not None,
                             "planned": journey.planned(db, head)} if head else None,
            "km_on_head": journey.km_on_head(db, trip),
            # A Return Trip in a journey: its own planned km and its share of the real km.
            "own_km": journey.own_km(db, trip) if head else None,
            # The journey was broken (detached / cancelled / deleted) after this
            # Outstation sheet was saved, and its km no longer match the plan.
            "journey_changed": _journey_changed(db, trip, plan)}


def _journey_changed(db: Session, trip, plan) -> dict | None:
    import journey
    s = trip.sheet
    if not takes_return(trip.trip_category) or s is None or not s.total_km or not plan or not plan.get("km"):
        return None
    saved, now = float(s.total_km), float(plan["km"])
    # Something really changed after the sheet was saved: any real difference counts
    # (was 15% - a Return Load adding 23 km to a 724 km journey went unnoticed).
    if abs(saved - now) < 10 or not journey.changed_after_sheet(db, trip):
        return None
    return {"saved_km": saved, "planned_km": now}


# The Auditor reads it too, for their dashboard's backlog (the page itself isn't in their menu).
@router.get("/pending-audit", response_model=list[schemas.PendingAuditTripOut], dependencies=[Depends(require_roles(*PENDING_AUDIT_ROLES, "Auditor"))])
def list_pending_audit_trips(db: Session = Depends(get_db)):
    """Registered before GET /{trip_id} so "pending-audit" isn't swallowed as a
    trip_id path param."""
    return pending_audit_rows(db)


@router.get("/deleted-ids", dependencies=[Depends(require_roles())])
def list_deleted_trip_ids(db: Session = Depends(get_db)):
    """Admin only: ids of trips currently soft-deleted (deleted_at IS NOT NULL).

    Lets the "Deleted Trips" page (which lists from the deletion_approval_requests
    audit trail) tell apart a still-deleted trip from one that was since restored —
    the audit row itself never changes on restore, since it's a historical record,
    not a live status flag.
    """
    rows = db.query(models.Trip.id).filter(models.Trip.deleted_at.isnot(None)).all()
    return [i for (i,) in rows]


CONTAINER_FIELDS = ("container_number", "container_number_1", "container_number_2")


def _apply_close_containers(trip, payload) -> list[dict]:
    """Close Trip's corrected container number(s) onto the trip and its sheet.
    Only the fields that fit the trip's container spec are taken. Returns the
    [{field, old, new}] changes for Edit History."""
    spec = trip.container_specification or ""
    if spec == "2 X 20 FEET CONTAINERS":
        fields = ("container_number_1", "container_number_2")
    elif spec in ("20 FT CONTAINER", "40 FT CONTAINER"):
        fields = ("container_number",)
    else:
        return []
    changes, changed = [], set()
    for f in fields:
        new = getattr(payload, f, None)
        if new is None or new == (getattr(trip, f) or ""):
            continue
        changes.append({"field": f, "old": getattr(trip, f) or "", "new": new})
        setattr(trip, f, new)
        changed.add(f)
    if changed:
        _sync_sheet_from_trip(trip, changed)
    return changes


def _missing_containers(trip) -> str | None:
    """What Close Trip still needs before a container trip can be closed."""
    spec = trip.container_specification or ""
    if spec == "2 X 20 FEET CONTAINERS":
        if not trip.container_number_1 or not trip.container_number_2:
            return "container numbers for both containers"
    elif spec in ("20 FT CONTAINER", "40 FT CONTAINER") and not trip.container_number:
        return "Container Number"
    return None


def _container_label(trip) -> str | None:
    nums = [n for n in (trip.container_number, trip.container_number_1, trip.container_number_2) if n]
    return ", ".join(nums) or None


@router.get("/container-in-use")
def container_in_use(numbers: str = Query(..., max_length=200), exclude: Optional[int] = None,
                     db: Session = Depends(get_db)):
    """Close Trip's duplicate warning: other active trips already carrying any of
    these container numbers (comma separated). Read only."""
    wanted = {n.strip().upper() for n in numbers.split(",") if n.strip()}
    if not wanted:
        return []
    q = db.query(models.Trip).filter(
        models.Trip.status.in_(ACTIVE_STATUSES), models.Trip.deleted_at.is_(None),
        # Plain = per value (an IN on three similarly named columns clashed in bind names).
        or_(*[getattr(models.Trip, f) == n for f in CONTAINER_FIELDS for n in sorted(wanted)[:10]]),
    )
    if exclude:
        q = q.filter(models.Trip.id != exclude)
    return [{"tripId": t.trip_id, "bookingReferenceNo": t.booking_reference_no,
             "containers": sorted(wanted & {(getattr(t, f) or "").upper() for f in CONTAINER_FIELDS})}
            for t in q.limit(20).all()]


# A customer or route added this many days before the trip's booking date is "new"
# on Verify Trip's alert.
NEW_WITHIN_DAYS = 30


@router.get("/{trip_id}/pricing-check")
def pricing_check(trip_id: int, db: Session = Depends(get_db)):
    """For Verify Trip's alert: is the customer new, is the route new, and does the
    route have a Final Customer Pricing? Routes belong to one customer, so the price
    is looked up on this customer's own route only. Read only."""
    from datetime import timedelta
    trip = db.query(models.Trip).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.customer_id:
        return {"oneOff": True}

    base = trip.booking_created_date or trip.scheduled_date or date_type.today()
    since = base - timedelta(days=NEW_WITHIN_DAYS)
    def _day(dt):
        return dt.date() if isinstance(dt, datetime) else dt

    customer = db.query(models.Customer).filter(models.Customer.id == trip.customer_id).first()
    cust_added = _day(customer.created_at) if customer and customer.created_at else None
    out = {
        "oneOff": False,
        "newWithinDays": NEW_WITHIN_DAYS,
        "customerName": customer.name if customer else None,
        "customerNew": bool(cust_added and cust_added >= since),
        "customerAddedOn": cust_added.isoformat() if cust_added else None,
        "routeLinked": False,
        "routeName": None,
        "routeNew": False,
        "routeAddedOn": None,
        "firstTripOnRoute": False,
        "hasFinalPricing": None,
    }

    dest = None
    if trip.customer_destination_id:
        dest = db.query(models.CustomerDestination).filter(
            models.CustomerDestination.id == trip.customer_destination_id,
            models.CustomerDestination.customer_id == trip.customer_id,
        ).first()
    finals = db.query(models.FinalCustomerPricing).filter(
        models.FinalCustomerPricing.customer_id == trip.customer_id).all()

    if dest is None:
        # Not linked to a route: a price can only be found by the destination text,
        # and only when exactly one unlinked price has it (as the batta panel does).
        by_label = [f for f in finals if f.customer_destination == trip.destination and not f.customer_destination_id]
        if len(by_label) == 1:
            out["hasFinalPricing"] = True
        return out

    route_added = _day(dest.created_at) if dest.created_at else None
    earlier = db.query(func.count(models.Trip.id)).filter(
        models.Trip.customer_destination_id == dest.id,
        models.Trip.id != trip.id,
        models.Trip.deleted_at.is_(None),
        or_(models.Trip.booking_created_date < trip.booking_created_date,
            (models.Trip.booking_created_date == trip.booking_created_date) & (models.Trip.id < trip.id)),
    ).scalar() or 0
    has_final = any(f.customer_destination_id == dest.id for f in finals)
    if not has_final:
        label = dest.destination_name or dest.destination_address
        has_final = len([f for f in finals if not f.customer_destination_id
                         and f.customer_destination in (label, trip.destination)]) == 1
    out.update({
        "routeLinked": True,
        "routeName": dest.destination_name or dest.destination_address or trip.destination,
        "routeAddedOn": route_added.isoformat() if route_added else None,
        "firstTripOnRoute": earlier == 0,
        "routeNew": bool(route_added and route_added >= since) or earlier == 0,
        "hasFinalPricing": has_final,
    })
    return out


@router.get("/{trip_id}", response_model=schemas.TripOut)
def get_trip(trip_id: int, db: Session = Depends(get_db)):
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    return _enrich(trip)


# Fields the trip sheet MIRRORS from the trip (booking). The trip is the source of
# truth; whenever one of these changes on the trip, the linked sheet's copy must be
# updated too — otherwise every screen and P&L calc that reads the sheet copy goes
# stale (this is the general form of the hire-amount drift bug). Keep this in sync with
# the frontend `tripMirroredFields()` in TripSheetDialog.tsx.
#   trip column                →  trip_sheet column
TRIP_TO_SHEET_MIRROR = {
    "booking_reference_no":     "booking_reference_no",
    "container_number":         "container_number",
    "container_number_1":       "container_number_1",
    "container_number_2":       "container_number_2",
    "container_specification":  "container_type",
    "shipping_line":            "line",
    "trip_category":            "trip_type",
    "vehicle_id":               "vehicle_id",
    "driver_id":                "driver_id",
    "booking_created_date":     "booking_date",
    "scheduled_date":           "trip_scheduled_date",
    "origin":                   "from_location",
    "destination":              "to_location",
    "cha_name":                 "clearing_agent",
    # NOTE: cargo_weight is deliberately NOT mirrored — trips.cargo_weight is a category
    # string ("NORMAL", "Between 20-25 Tons"), whereas trip_sheets.cargo_weight is numeric
    # tons. They share a name but are different fields; syncing would corrupt the sheet.
    "open_load_hire_type":      "open_load_hire_type",
    "rate_per_ton":             "rate_per_ton",
    "transport_hire_amount":    "hire_amount",
    "driver_compensation_type": "driver_compensation_type",
}


def _same_money(a, b) -> bool:
    return Decimal(str(a or 0)) == Decimal(str(b or 0))


def _batta_to_sheet(trip: "models.Trip") -> None:
    """The Driver Batta, kept the same on the booking and the trip sheet
    (2026-12-21): the booking's "Driver Batta Amount" is trips.driver_advance_amount,
    the sheet's is trip_sheets.driver_pay. A booking edit copies it to the sheet
    and works the sheet's totals out again (Total Trip Expense feeds
    Profitability); the version moves so an open copy of the sheet can't
    overwrite it unseen. The other way: upsert_trip_sheet."""
    sheet = trip.sheet
    if sheet is None or _same_money(sheet.driver_pay, trip.driver_advance_amount):
        return
    sheet.driver_pay = trip.driver_advance_amount or 0
    data = derive_sheet_totals({c.name: getattr(sheet, c.name) for c in sheet.__table__.columns})
    for key in ("driver_expenses_total", "driver_balance", "trip_expenses_total", "total_expense"):
        setattr(sheet, key, data[key])
    sheet.version = (sheet.version or 1) + 1


def _sync_sheet_from_trip(trip: "models.Trip", changed_keys: set) -> None:
    """Propagate every changed mirrored field from the trip to its sheet (if one exists),
    so a booking edit can never leave the sheet — or anything that reads it — stale."""
    sheet = trip.sheet
    if sheet is None:
        return
    for trip_attr, sheet_attr in TRIP_TO_SHEET_MIRROR.items():
        if trip_attr in changed_keys:
            setattr(sheet, sheet_attr, getattr(trip, trip_attr))
    # trip_sheet_no is derived from the booking reference (CGI… → TS…)
    if "booking_reference_no" in changed_keys and (trip.booking_reference_no or "").startswith("CGI"):
        sheet.trip_sheet_no = "TS" + trip.booking_reference_no[3:]


@router.put("/{trip_id}", response_model=schemas.TripOut)
def update_trip(
    trip_id: int,
    payload: schemas.TripBase,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    update_data = payload.model_dump(exclude_unset=True)
    edit_context = update_data.pop("edit_context", None)
    # The Auditor's recheck state changes ONLY through Flag / Return for
    # Review / Verify (the /recheck-* endpoints below). A booking / trip-sheet
    # edit carries the client's copy of it — possibly from before the Auditor
    # acted — and writing that back re-flagged verified trips (locking both
    # audit buttons) or silently cleared live flags.
    for audit_field in ("flagged_for_recheck", "flagged_remark", "recheck_returned", "audit_verified"):
        update_data.pop(audit_field, None)
    batta_before = trip.driver_advance_amount
    effective_driver = update_data.get("driver_id", trip.driver_id)
    effective_vehicle = update_data.get("vehicle_id", trip.vehicle_id)
    # Only check conflict when driver or vehicle is actually changing
    driver_changing = effective_driver != trip.driver_id
    vehicle_changing = effective_vehicle != trip.vehicle_id
    if driver_changing or vehicle_changing:
        _check_driver_truck_conflict(
            db,
            effective_driver if driver_changing else None,
            effective_vehicle if vehicle_changing else None,
            exclude_trip_id=trip_id,
        )
    km_before = (trip.approx_km, trip.approx_km_source, trip.approx_km_by)
    empty_before = (trip.empty_km_before, trip.empty_km_source, trip.empty_km_by)
    link_before = trip.return_of_trip_id
    spec_before = trip.container_specification
    cargo_before = (trip.trip_category, trip.cargo_classification)
    import journey
    journey_hit = (journey.impact(db, trip) if "return_of_trip_id" in update_data
                   and update_data["return_of_trip_id"] != trip.return_of_trip_id else None)
    trip_changes = _changes(trip, update_data)
    for field, value in update_data.items():
        setattr(trip, field, value)
    _stamp_km_source(trip, km_before, current_user)
    # The sheet's End KM was applied to the old truck's odometer — the truck
    # that actually did the trip must get it too. (The old truck keeps its
    # reading; Admin corrects it from Our Fleet if it was wrong.)
    if vehicle_changing and effective_vehicle and trip.sheet is not None and trip.sheet.end_km:
        new_truck = db.query(models.Truck).filter(models.Truck.truck_id == effective_vehicle).first()
        if new_truck:
            odometer.advance(db, new_truck, trip.sheet.end_km)
    _check_custom_customer(trip)
    _check_route_link(db, trip)
    _check_places(trip)
    _own_fleet(db, trip)
    if spec_before and "container_specification" in update_data:
        _check_container_spec(trip)
    if vehicle_changing or ("container_specification" in update_data and update_data["container_specification"] != spec_before):
        _check_truck_fits(db, trip)
    if (trip.trip_category, trip.cargo_classification) != cargo_before:
        _check_cargo(trip)
    _check_return_link(db, trip, current_user)
    _note_journey_grew(db, trip, link_before, current_user)
    if vehicle_changing:
        _check_open_journey(db, trip)
    _stamp_empty_km(trip, empty_before, current_user)
    journey.log_change(db, trip, "was detached from its journey", journey_hit, current_user)
    # Keep the trip sheet's mirrored copies in sync with the booking (see
    # TRIP_TO_SHEET_MIRROR). Prevents the hire-drift class of bug for ANY mirrored field.
    _sync_sheet_from_trip(trip, set(update_data.keys()))
    if "driver_advance_amount" in update_data and not _same_money(batta_before, trip.driver_advance_amount):
        _batta_to_sheet(trip)
    event_label = (
        "Booking Edited" if edit_context == "BookingSheet"
        else "Trip Sheet Saved" if edit_context == "TripSheet"
        else "Trip Updated"
    )
    db.add(models.TripEditEvent(
        trip_id=trip.id, event=event_label,
        actor_name=current_user.name, actor_role=current_user.role,
        changes=trip_changes,
    ))
    db.commit()
    db.refresh(trip)
    _remember_customer_origin(db, trip.customer_id, trip.origin)
    emit("trip_updated", {"trip_id": trip.trip_id, "id": trip.id})
    return _enrich(trip)


@router.patch("/{trip_id}/status", response_model=schemas.TripOut)
def update_trip_status(
    trip_id: int,
    payload: schemas.TripStatusUpdate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    # Cancelling a trip is an Admin-only action
    if payload.status == "Cancelled" and current_user.role != "Admin":
        raise HTTPException(403, "Only an Admin can cancel a trip.")
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if payload.status == "Cancelled" and trip.status != "Cancelled":
        import journey
        journey.log_change(db, trip, "was cancelled", journey.impact(db, trip), current_user)
    if payload.status == "Assigned":
        trip.driver_started_at = None   # back to not started: the driver-app note no longer applies
        trip.driver_received_advance = None   # he types it again when he starts again
    if payload.status != "Completed":
        trip.driver_completed_at = None  # no longer completed: the app's end reading no longer applies
        trip.driver_end_advance = None   # confirmed again when he completes again
    trip.status = payload.status
    if payload.status == "Cancelled":
        # In-trip expenses already entered: sent for verification, tagged "Cancelled trip".
        from routers.maintenance_requests import auto_send_on_cancel
        auto_send_on_cancel(db, trip)
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"trip_id": trip.trip_id, "id": trip.id, "status": payload.status})
    return _enrich(trip)


@router.delete("/{trip_id}", status_code=204, dependencies=[Depends(require_roles())])
def delete_trip(
    trip_id: int,
    payload: schemas.TripDeleteRequest,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Admin only: soft-delete a trip (hides it from every normal listing, keeps its
    closure/sheet/invoice intact). Recoverable from "Deleted Trips" via /restore;
    only /permanent there does an actual, unrecoverable DELETE.

    No approval step needed here (Admin has full authority), but the Admin must
    still type a reason — it's stored as-is on a self-approved
    DeletionApprovalRequest row so this trip shows up on the "Deleted Trips"
    audit page with a real description, the same way an Accounts/Commercial-
    Manager-requested deletion does.
    """
    reason = payload.reason.strip()
    if not reason:
        raise HTTPException(400, "A reason for deletion is required.")
    trip = db.get(models.Trip, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.deleted_at is not None:
        raise HTTPException(409, "Trip is already deleted")
    trip_id_str = trip.trip_id
    booking_ref = trip.booking_reference_no
    import journey
    journey.log_change(db, trip, "was deleted", journey.impact(db, trip), current_user)
    now = datetime.now(timezone.utc)
    trip.deleted_at = now
    if current_user.id is not None:
        db.add(models.DeletionApprovalRequest(
            resource_type="Trip",
            resource_id=trip_id,
            resource_name=booking_ref or trip_id_str,
            requested_by_staff_id=current_user.id,
            requested_by_name=current_user.name,
            reason=reason,
            status="Approved",
            approved_by_name=current_user.name,
            approved_at=now,
        ))
    db.add(models.TripEditEvent(
        trip_id=trip_id, event="Trip Deleted",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    emit("trip_deleted", {"trip_db_id": trip_id, "trip_id_str": trip_id_str})


@router.post("/{trip_id}/restore", response_model=schemas.TripOut, dependencies=[Depends(require_roles())])
def restore_trip(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Admin only: undo a soft-delete — the trip reappears in Trip History (and
    everywhere else) exactly as it was, with its closure/sheet/invoice untouched."""
    trip = db.get(models.Trip, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.deleted_at is None:
        raise HTTPException(409, "Trip is not deleted")
    # Its truck and driver were freed by the delete and may be on a new trip now.
    if trip.status in ACTIVE_STATUSES:
        _check_driver_truck_conflict(db, trip.driver_id, trip.vehicle_id, exclude_trip_id=trip.id)
    trip.deleted_at = None
    db.add(models.TripEditEvent(
        trip_id=trip.id, event="Trip Restored",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"trip_id": trip.trip_id, "id": trip.id})
    return _enrich(trip)


@router.delete("/{trip_id}/permanent", status_code=204, dependencies=[Depends(require_roles())])
def permanently_delete_trip(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Admin only: irreversibly delete an already soft-deleted trip (cascades to
    closure/sheet/invoice). Only reachable from the "Deleted Trips" page."""
    trip = db.get(models.Trip, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    trip_id_str = trip.trip_id
    auto_reject_stale_requests(db, "Trip", trip_id, current_user.name)
    db.delete(trip)
    db.commit()
    import trip_papers
    trip_papers.remove_trip(trip_id)
    emit("trip_deleted", {"trip_db_id": trip_id, "trip_id_str": trip_id_str})


# ---------------------------------------------------------------------------
# Trip Closure  — POST /trips/{id}/close
# ---------------------------------------------------------------------------

def _trip_billing_applies(trip: models.Trip) -> bool:
    """False for a SHIFTING trip marked "Is Billing Applicable? = No" — it has
    no Bill To / Payment Type at all."""
    return not (trip.trip_category == "SHIFTING" and trip.is_billing_applicable is False)


def _trip_payment_locked_to_credit(trip: models.Trip) -> bool:
    """The Self/CGI customer, or Bill To = SELF/CGI, is always Credit — the same
    rule the Trip Form used to apply to its Payment Type field."""
    if trip.bill_to == "SELF/CGI":
        return True
    if trip.use_custom_customer:
        return False
    name = ((trip.customer.name if trip.customer else None) or trip.shipper_consignee or "").strip().lower()
    return name in ("self", "cgi")


@router.post("/{trip_id}/close", response_model=schemas.TripClosureOut, status_code=201)
def close_trip(
    trip_id: int,
    payload: schemas.TripCloseIn,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    # SELECT FOR UPDATE — serialises concurrent requests on this trip row
    trip = db.query(models.Trip).with_for_update().filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.status != "Completed":
        raise HTTPException(400, "Only Completed trips can be closed")

    # Payment Type — chosen at Close Trip, stored on the trip (Verify Trip's
    # "To Be Paid" auto-waive, CAB, Trip History and exports all read it there).
    if not _trip_billing_applies(trip):
        trip.payment_type = None
    elif _trip_payment_locked_to_credit(trip):
        trip.payment_type = "Credit"
    elif payload.payment_type:
        trip.payment_type = payload.payment_type
    elif not trip.payment_type and not trip.closure:
        # Required when the trip is first closed. A later Booking Sheet save of
        # an older trip closed without one isn't blocked.
        raise HTTPException(400, "Select a Payment Type to close this trip.")

    # Container number(s): checked and corrected at Close Trip, saved on the trip
    # (the source of truth) and copied to its sheet and this closure. Required
    # the first time a container trip is closed (optional at Assign Trip).
    container_changes = _apply_close_containers(trip, payload)
    if trip.closure is None:
        missing = _missing_containers(trip)
        if missing:
            raise HTTPException(400, f"Enter the {missing} to close this trip.")

    # payment_mode (Close Trip's old "Payment Mode") is retired — never written,
    # so the few old values are kept as they were.
    data = payload.model_dump(exclude={"client_version", "payment_type", "payment_mode",
                                       "container_number", "container_number_1", "container_number_2"})
    if container_changes:
        data["container_no"] = _container_label(trip)

    if trip.closure:
        closure = trip.closure
        # Optimistic locking: reject if client is working from a stale version
        if payload.client_version is not None and closure.version != payload.client_version:
            raise HTTPException(
                409,
                "This closure was modified by someone else while you were editing. "
                "Please refresh the page to get the latest data and try again."
            )
        closure_changes = (_changes(closure, data) or []) + container_changes or None
        for field, value in data.items():
            setattr(closure, field, value)
        closure.version = (closure.version or 1) + 1
        _mark_edit_approval_used(db, ["BookingSheet"], trip_id, current_user.id)
        db.add(models.TripEditEvent(
            trip_id=trip_id, event="Trip Closed",
            actor_name=current_user.name, actor_role=current_user.role,
            remark="Close Trip edited", changes=closure_changes,
        ))
        db.commit()
        db.refresh(closure)
        return closure

    # New closure — UNIQUE constraint on trip_id is the final safety net
    # (global IntegrityError handler converts duplicates to 409)
    closure = models.TripClosure(trip_id=trip_id, **data)
    # Closed again after a Reject & Return: no longer waiting on Completed Trips.
    trip.returned_reason = trip.returned_by = trip.returned_at = None
    db.add(closure)
    _mark_edit_approval_used(db, ["BookingSheet"], trip_id, current_user.id)
    db.add(models.TripEditEvent(
        trip_id=trip_id, event="Trip Closed",
        actor_name=current_user.name, actor_role=current_user.role,
        changes=container_changes or None,
    ))
    db.commit()
    db.refresh(closure)
    emit("trip_closed", {
        "trip_id": trip_id,
        "trip_id_str": trip.trip_id,
        "origin": trip.origin or "",
        "destination": trip.destination or "",
        "closed_by": current_user.name,
    })
    # Persist so users who were offline still see it on reconnect
    db.add(models.Notification(
        event_type="trip_closed",
        title=f"Trip {trip.trip_id} completed",
        message=json.dumps({"origin": trip.origin or "", "destination": trip.destination or "", "by": current_user.name}),
        trip_id_str=trip.trip_id,
        booking_reference_no=trip.booking_reference_no,
        target_roles=_ALL_ROLES,
        created_by=current_user.name,
        created_by_role=current_user.role,
    ))
    db.commit()
    return closure


class RejectReturnBody(BaseModel):
    reason: str


# A returned trip keeps "Delivered by Yard" (it skips Sheet Collection when closed
# again, user 2026-12-25) but is received again in Reconciliation.
_SHEET_STEP_RESET = {
    "trip_sheet_received": False, "trip_sheet_received_at": None, "trip_sheet_received_by": None,
    "trip_sheet_rejected": False, "trip_sheet_reject_reason": None, "trip_sheet_rejected_by": None,
    "trip_sheet_rejected_at": None,
}


@router.post("/{trip_id}/reject-return", response_model=schemas.TripOut)
def reject_and_return(
    trip_id: int,
    body: RejectReturnBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Trip Reconciliation → Reject & Return (2026-12-24): the trip's closing is
    removed so it is back on Completed Trips, to be closed again. Any trip not yet
    verified; a trip sheet already entered is kept and comes back with it. The
    sheet stays delivered by the yard (no Sheet Collection again) but is marked
    received again in Reconciliation. The reason and the removed closing figures
    go into the trip's Edit History."""
    reason = (body.reason or "").strip()
    if not reason:
        raise HTTPException(400, "Say why the trip is rejected and returned.")
    trip = db.query(models.Trip).with_for_update().filter(models.Trip.id == trip_id).first()
    if not trip or trip.deleted_at is not None:
        raise HTTPException(404, "Trip not found")
    if trip.closure is None:
        raise HTTPException(400, "This trip isn't closed, so there's nothing to return.")
    if trip.verification_status == "verified" or trip.is_invoiced:
        raise HTTPException(400, "This trip is already verified, so it can't be returned.")
    closure = trip.closure
    kept = {c.name for c in closure.__table__.columns} - {"id", "trip_id", "version", "created_at", "updated_at"}
    removed = _changes(closure, {name: None for name in kept}) or []
    steps = _changes(trip, _SHEET_STEP_RESET) or []
    for field, value in _SHEET_STEP_RESET.items():
        setattr(trip, field, value)
    trip.returned_reason = reason
    trip.returned_by = current_user.name
    trip.returned_at = datetime.now(timezone.utc)
    db.delete(closure)
    db.add(models.TripEditEvent(
        trip_id=trip_id, event="Trip Returned",
        actor_name=current_user.name, actor_role=current_user.role,
        remark=reason[:300], changes=(removed + steps) or None,
    ))
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip_id})
    return _enrich(trip)


@router.get("/{trip_id}/closure", response_model=schemas.TripClosureOut)
def get_closure(trip_id: int, db: Session = Depends(get_db)):
    trip = db.get(models.Trip, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.closure:
        raise HTTPException(404, "No closure record for this trip")
    return trip.closure


# ---------------------------------------------------------------------------
# Trip Sheet  — POST /trips/{id}/sheet
# ---------------------------------------------------------------------------

# The trip sheet's expense lines the driver paid out of pocket.
_DRIVER_EXPENSE_LINES = (
    "port_pass_expense", "weight_sheet_expense", "mamol_expense", "claimable_mamol_expense",
    "traffic_rto_expense", "lift_on_off_expense", "crane_operator_expense", "parking_expense", "other_expenses",
)


def derive_sheet_totals(data: dict) -> dict:
    """Works out a trip sheet's totals from its lines — the browser's sums are
    never trusted (every profit figure in the app starts from these):

      Total KM              End KM − Start KM (when both are set and End > Start)
      Driver Expenses       the 9 out-of-pocket lines above
      Driver Balance        Driver Expenses − Driver Advance
      Trip Expenses (total) Driver Pay + Driver Expenses + Toll + Halt Pay
    Same rules the trip sheet form shows; they reproduce every stored sheet."""
    def D(key):
        return Decimal(str(data.get(key) or 0))
    start, end = D("start_km"), D("end_km")
    data["total_km"] = end - start if start > 0 and end > start else None
    driver = sum((D(k) for k in _DRIVER_EXPENSE_LINES), Decimal(0))
    data["driver_expenses_total"] = driver
    data["driver_balance"] = driver - D("driver_advance_amount")
    trip_total = D("driver_pay") + driver + D("toll_charges") + D("halt_pay")
    data["trip_expenses_total"] = trip_total
    data["total_expense"] = trip_total
    return data


@router.post("/{trip_id}/sheet", response_model=schemas.TripSheetOut, status_code=201)
def upsert_trip_sheet(trip_id: int, payload: schemas.TripSheetCreate, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    # SELECT FOR UPDATE — serialises concurrent requests on this trip row
    trip = db.query(models.Trip).with_for_update().filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.closure:
        raise HTTPException(400, "Trip must be closed before adding a trip sheet")

    # A Return Trip in a journey: its km are on the Outstation trip's sheet.
    import journey
    km_on_head = journey.km_on_head(db, trip)
    if km_on_head:
        payload.start_km = payload.end_km = None
    data = derive_sheet_totals(payload.model_dump(exclude={"client_version", "skip_reason"}))
    is_new = not trip.sheet
    # "Is there a Return Trip after this one?" is no longer asked on the sheet; an
    # answer sent anyway is kept (all but Return Trip), never required.
    if (trip.trip_category or "").upper() not in trip_km.ASKED_CATEGORIES:
        data["km_basis"] = None
    # A new sheet over a skipped trip: an earlier Closed trip of this truck has no
    # sheet yet, so this one's km would swallow its distance. Blocked — Admin may
    # save with a reason (kept in the trip's Edit History). Edits aren't checked.
    skip_reason = (payload.skip_reason or "").strip()
    if is_new and not km_on_head:
        missing = trip_km.missing_sheets(db, trip, payload.vehicle_id, payload.trip_scheduled_date)
        if missing:
            msg = trip_km.missing_message(missing)
            if current_user.role != "Admin":
                raise HTTPException(409, msg)
            if not skip_reason:
                raise HTTPException(409, msg + " As Admin you can save anyway with a reason.")
    else:
        skip_reason = ""
    # Before it's overwritten — a lowered End KM may need to bring the truck's odometer down.
    old_end_km = trip.sheet.end_km if trip.sheet else None
    old_vehicle = (trip.sheet.vehicle_id or trip.vehicle_id) if trip.sheet else None

    # The batta changed on the sheet (Trip Sheet, or corrected in Verify Trip):
    # the booking's Driver Batta Amount follows (see _batta_to_sheet).
    # Only when the save carries a batta (a save without one never zeroes the booking's).
    batta_old = trip.sheet.driver_pay if trip.sheet else trip.driver_advance_amount
    if "driver_pay" in payload.model_fields_set and not _same_money(batta_old, data.get("driver_pay")):
        trip.driver_advance_amount = data.get("driver_pay") or 0

    sheet_changes = None
    if trip.sheet:
        sheet = trip.sheet
        # Optimistic locking: reject if client is working from a stale version
        if payload.client_version is not None and sheet.version != payload.client_version:
            raise HTTPException(
                409,
                "This trip sheet was modified by someone else while you were editing. "
                "Please refresh the page to get the latest data and try again."
            )
        sheet_changes = _changes(sheet, data)
        for field, value in data.items():
            setattr(sheet, field, value)
        sheet.version = (sheet.version or 1) + 1
    else:
        # New sheet — UNIQUE constraint on trip_id is the final safety net
        sheet = models.TripSheet(trip_id=trip_id, **data)
        db.add(sheet)

    # A save here is made under either a "TripSheet" approval (editing the
    # sheet itself) or a "TripData" approval (editing the auto-fetched trip
    # fields mirrored into this same form) — mark whichever is active as used.
    _mark_edit_approval_used(db, ["TripSheet", "TripData"], trip_id, current_user.id)
    db.add(models.TripEditEvent(
        trip_id=trip_id, event="Trip Sheet Saved",
        actor_name=current_user.name, actor_role=current_user.role,
        remark=f"Saved before the earlier trip's sheet: {skip_reason}" if skip_reason else None,
        changes=sheet_changes,
    ))

    db.commit()
    db.refresh(sheet)
    emit("sheet_entered", {"trip_db_id": trip_id, "trip_id_str": trip.trip_id, "is_new": is_new})

    # If the Docs user recorded a KM variance remark, persist a notification and
    # alert Admin + Commercial Manager in real time via WebSocket.
    if payload.km_variance_remark:
        notif = models.Notification(
            event_type="km_variance",
            title=f"KM Variance — {trip.trip_id}",
            message=json.dumps({
                "actualKm": str(data["total_km"] or ""),
                "approxKm": _shown_km(trip),
                "kmRemark": payload.km_variance_remark,
            }),
            trip_id_str=trip.trip_id,
            booking_reference_no=trip.booking_reference_no,
            target_roles="Admin,Commercial Manager,Assistant Commercial Manager",
            created_at=datetime.now(timezone.utc),
        )
        db.add(notif)
        db.commit()
        emit("km_variance_alert", {
            "trip_db_id": trip_id,
            "trip_id_str": trip.trip_id,
            "booking_ref": trip.booking_reference_no or "",
            "actual_km": str(data["total_km"] or ""),
            "approx_km": _shown_km(trip),
            "km_remark": payload.km_variance_remark,
        })

    # Resolve the truck — try payload.vehicle_id first, then trip.vehicle_id
    vehicle_id = (payload.vehicle_id or "").strip() or (trip.vehicle_id or "").strip()
    truck = db.query(models.Truck).filter(models.Truck.truck_id == vehicle_id).first() if vehicle_id else None
    print(f"[TripSheet] vehicle_id='{vehicle_id}' truck={'found id='+str(truck.id) if truck else 'NOT FOUND'}", flush=True)

    # Always update the truck's current odometer to end_km if it advances it
    if truck and payload.end_km and odometer.advance(db, truck, payload.end_km):
        db.commit()
    # An edit that lowered End KM (a typo fixed): if the odometer came from
    # this sheet, bring it down — never below another record's reading.
    elif truck and old_end_km and old_vehicle == truck.truck_id and trip_km.lower_after_edit(
            db, truck, trip, old_end_km, payload.end_km, current_user.name, current_user.role) is not None:
        db.commit()
        emit("truck_updated", {"id": truck.id})

    # Auto-sync diesel entries to FuelLog
    entries = payload.diesel_entries or []
    print(f"[TripSheet] diesel_entries count={len(entries)}", flush=True)
    if truck and entries:
        try:
            used_fills: set[int] = set()
            for i, entry in enumerate(entries):
                litres = float(entry.get("litres") or 0)
                cost_per_litre = float(entry.get("costPerLitre") or 0)
                total_cost = float(entry.get("totalCost") or 0) or round(litres * cost_per_litre, 2)
                if litres <= 0:
                    print(f"[TripSheet] entry {i} skipped: litres={litres}", flush=True)
                    continue
                raw_odometer = entry.get("odometer") or ""
                odometer_val = int(float(raw_odometer)) if str(raw_odometer).strip() else int(payload.end_km or 0)
                log_date = entry.get("date") or payload.trip_sheet_date or date_type.today()
                if isinstance(log_date, str):   # the sheet sends "YYYY-MM-DD"; the mileage alert needs a date
                    try:
                        log_date = date_type.fromisoformat(log_date[:10])
                    except ValueError:
                        log_date = payload.trip_sheet_date or date_type.today()
                # Our Facilities → Fuel Stations; blank stays blank (it used to say "Trip Sheet").
                from routers.cfs_yard import ensure_fuel_station
                fuel_station = ensure_fuel_station(db, entry.get("fuelStation"), current_user.name, "a Trip Sheet")
                marker = f"trip:{trip_id}:{i}"
                print(f"[TripSheet] upserting FuelLog marker={marker} litres={litres} date={log_date}", flush=True)
                # Calculate distance/mileage using same formula as manual create
                # Not this fill's own row from an earlier save of the sheet.
                prev_log = db.query(models.FuelLog)\
                    .filter(models.FuelLog.truck_id == truck.id, models.FuelLog.odometer < odometer_val,
                            or_(models.FuelLog.logged_by.is_(None), models.FuelLog.logged_by != marker))\
                    .order_by(models.FuelLog.odometer.desc())\
                    .first()
                distance = float(odometer_val - prev_log.odometer) if prev_log else 0
                mileage = (distance / litres) if (litres > 0 and distance > 0) else 0

                existing_log = db.query(models.FuelLog).filter(
                    models.FuelLog.truck_id == truck.id,
                    models.FuelLog.logged_by == marker,
                ).first()
                # Mileage check (fuel_check.py): Admins alerted for a new fill, or one
                # whose odometer / litres changed - not on every re-save of the sheet.
                changed = existing_log is None or (int(existing_log.odometer or 0), float(existing_log.litres or 0)) != (odometer_val, litres)
                if existing_log:
                    existing_log.date = log_date
                    existing_log.odometer = odometer_val
                    existing_log.litres = litres
                    existing_log.price_per_litre = cost_per_litre
                    existing_log.total_cost = total_cost
                    existing_log.fuel_station = fuel_station
                    existing_log.distance = distance
                    existing_log.mileage = mileage
                    existing_log.entered_by_name = current_user.name
                    existing_log.source = f"Trip Sheet-{trip.trip_id}"
                else:
                    db.add(models.FuelLog(
                        truck_id=truck.id,
                        date=log_date,
                        odometer=odometer_val,
                        litres=litres,
                        price_per_litre=cost_per_litre,
                        total_cost=total_cost,
                        fuel_station=fuel_station,
                        distance=distance,
                        mileage=mileage,
                        logged_by=marker,
                        entered_by_name=current_user.name,
                        source=f"Trip Sheet-{trip.trip_id}",
                    ))
                db.flush()
                saved_log = existing_log or db.query(models.FuelLog).filter(
                    models.FuelLog.truck_id == truck.id, models.FuelLog.logged_by == marker).first()
                if saved_log is not None:
                    import fuel_check
                    fuel_check.apply(db, saved_log, entry.get("mileageReason") or (existing_log.mileage_reason if existing_log else None),
                                     current_user.name, notify=changed)
                    # A driver's fill brought in with "Use these": now in Fuel History.
                    fill_id = entry.get("driverFillId")
                    fill = db.get(models.DriverFuelFill, int(fill_id)) if str(fill_id or "").isdigit() else None
                    if fill is not None and fill.fluid == "DIESEL" and fill.truck_id == truck.id and (
                            fill.fuel_log_id in (None, saved_log.id) or db.get(models.FuelLog, fill.fuel_log_id) is None):
                        from routers.maintenance import link_driver_fill
                        link_driver_fill(db, fill, saved_log.id, current_user.name)
                        used_fills.add(fill.id)
            # Remove stale entries (e.g. user deleted one)
            stale = db.query(models.FuelLog).filter(
                models.FuelLog.truck_id == truck.id,
                models.FuelLog.logged_by.like(f"trip:{trip_id}:%"),
            ).all()
            valid_markers = {f"trip:{trip_id}:{i}" for i in range(len(entries))}
            for log in stale:
                if log.logged_by not in valid_markers:
                    db.delete(log)
            # A driver's fill taken off this sheet goes back on the to-check list.
            sheet_logs = [log.id for log in stale]
            if sheet_logs:
                D = models.DriverFuelFill
                for fill in db.query(D).filter(D.fluid == "DIESEL", D.fuel_log_id.in_(sheet_logs),
                                               D.id.notin_(used_fills or {0})).all():
                    fill.fuel_log_id = fill.added_by = fill.added_at = None
            db.commit()
            print(f"[TripSheet] FuelLog sync committed for truck id={truck.id}", flush=True)
        except Exception as exc:
            db.rollback()
            print(f"[TripSheet] FuelLog sync FAILED: {exc}", flush=True)
    elif not truck:
        print(f"[TripSheet] FuelLog sync skipped: truck not found for vehicle_id='{vehicle_id}'", flush=True)
    elif not entries:
        # Every fill was cleared/removed: drop the Fuel History rows this sheet
        # made earlier (the cleanup above only runs while a fill remains).
        # Rows from the old single-diesel form ("trip:<id>", no ":<n>") are real
        # fills kept from before diesel entries existed — never touched here.
        stale = db.query(models.FuelLog).filter(
            models.FuelLog.truck_id == truck.id,
            models.FuelLog.logged_by.like(f"trip:{trip_id}:%"),
        ).all()
        for log in stale:
            db.delete(log)
        if stale:
            db.commit()
        print(f"[TripSheet] no diesel entries with litres > 0 — removed {len(stale)} earlier FuelLog row(s)", flush=True)

    # Major repairs → Maintenance Approvals (runs on every save, not just
    # first). Each line becomes a request for Admin/Accounts; unchanged lines
    # keep their request/record, so re-saving never duplicates or wipes them.
    if truck:
        from routers.maintenance_requests import sync_trip_repairs
        record_date = payload.trip_sheet_date or date_type.today()
        default_odometer = int(payload.end_km or 0)
        trip_ref = f"Trip Sheet — {trip.trip_id}"

        lines: list[dict] = []
        for repair in (payload.major_repairs or []):
            name = (repair.get("name") or "").strip()
            if not name:
                continue
            cost = float(repair.get("cost") or 0)
            try:
                r_date = date_type.fromisoformat(repair["date"]) if repair.get("date") else record_date
            except (ValueError, KeyError):
                r_date = record_date
            r_odometer = int(repair.get("odometer") or default_odometer)
            r_description = (repair.get("description") or "").strip() or trip_ref
            lines.append({
                "maintenance_type": name, "date": r_date.isoformat(), "odometer": r_odometer,
                "cost": cost, "description": r_description,
            })
        sync_trip_repairs(db, trip, truck, lines, current_user)
        db.commit()
        emit("maintenance_request_updated", {})
        emit("maintenance_updated", {})

    trip_record.keep(trip_id, current_user.name)
    return sheet


@router.post("/{trip_id}/sheet/km-check")
def check_trip_sheet_km(trip_id: int, payload: schemas.TripSheetKmCheckIn, db: Session = Depends(get_db),
                        current_user: TokenUser = Depends(get_current_user)):
    """Trip Sheet form → Start/End KM against the truck's trips before and
    after this one and its highest other reading (new sheets and edits), and
    what saving would do to the truck's odometer. Warnings only."""
    trip = db.get(models.Trip, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    import geo_usage
    # Geoapify (for the expected km) only for a sheet open for editing, charged to this person.
    with geo_usage.as_user(current_user):
        r = trip_km.check(db, trip, payload.vehicle_id, payload.trip_scheduled_date, payload.start_km, payload.end_km,
                          allow_geo=payload.lookup_distance, km_basis=payload.km_basis)
    for k in ("previous", "next"):
        if r[k]:
            r[k] = {**r[k], "date": r[k]["date"].isoformat() if r[k]["date"] else None}
    # Earlier Closed trips of this truck with no sheet (a new sheet can't be saved over them).
    r["missing"] = [{**m, "date": m["date"].isoformat()} for m in r.get("missing") or []]
    return r


def _driver_start_reading(db: Session, trip_id: int):
    """The newest odometer the driver gave in the app when starting this trip,
    or None. Only while the trip still counts as started by the driver (the
    office moving it back to Assigned clears driver_started_at)."""
    started = db.query(models.Trip.driver_started_at).filter(models.Trip.id == trip_id).scalar()
    if started is None:
        return None
    R = models.TripDriverReading
    return (db.query(R).filter(R.trip_id == trip_id, R.kind == "start")
            .order_by(R.created_at.desc(), R.id.desc()).first())


@router.get("/{trip_id}/driver-start")
def get_driver_start(trip_id: int, db: Session = Depends(get_db)):
    """Trip Sheet: the km and photo the driver gave when starting the trip."""
    r = _driver_start_reading(db, trip_id)
    if r is None:
        return None
    return {"km": r.km, "has_photo": bool(r.photo_size), "driver_name": r.driver_name,
            "km_check": r.km_check, "ref_km": r.ref_km,
            "taken_at": r.created_at.replace(tzinfo=timezone.utc).isoformat() if r.created_at else None}


@router.get("/{trip_id}/driver-start/photo")
def get_driver_start_photo(trip_id: int, db: Session = Depends(get_db)):
    from fastapi import Response
    from routers.files import _sniff_mime

    r = _driver_start_reading(db, trip_id)
    data = (db.query(models.TripDriverReading.photo).filter(models.TripDriverReading.id == r.id).scalar()
            if r is not None else None)
    if not data:
        raise HTTPException(404, "No odometer photo for this trip")
    return Response(content=data, media_type=_sniff_mime(data) or "image/jpeg", headers={
        "Content-Disposition": 'inline; filename="odometer.jpg"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    })


def _driver_end_reading(db: Session, trip_id: int, kind: str):
    """The newest end odometer ("end") or Trip Sheet photo ("sheet") the driver
    sent with Mark as Trip Completed, while the trip is still completed by
    the driver (the office moving it to another status clears it)."""
    done = db.query(models.Trip.driver_completed_at).filter(models.Trip.id == trip_id).scalar()
    if done is None:
        return None
    R = models.TripDriverReading
    return (db.query(R).filter(R.trip_id == trip_id, R.kind == kind)
            .order_by(R.created_at.desc(), R.id.desc()).first())


@router.get("/{trip_id}/driver-end")
def get_driver_end(trip_id: int, db: Session = Depends(get_db)):
    """Trip Sheet: the end km / odometer photo and the Trip Sheet photo from the app."""
    r = _driver_end_reading(db, trip_id, "end")
    if r is None:
        return None
    sheet = _driver_end_reading(db, trip_id, "sheet")
    return {"km": r.km, "has_photo": bool(r.photo_size), "has_sheet": bool(sheet and sheet.photo_size),
            "driver_name": r.driver_name, "km_check": r.km_check, "ref_km": r.ref_km,
            "taken_at": r.created_at.replace(tzinfo=timezone.utc).isoformat() if r.created_at else None}


def _reading_photo(r, missing: str, filename: str):
    from fastapi import Response
    from routers.files import _sniff_mime

    data = (_db_photo(r) if r is not None else None)
    if not data:
        raise HTTPException(404, missing)
    return Response(content=data, media_type=_sniff_mime(data) or "image/jpeg", headers={
        "Content-Disposition": f'inline; filename="{filename}"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    })


def _db_photo(r):
    from sqlalchemy.orm import object_session
    return object_session(r).query(models.TripDriverReading.photo).filter(models.TripDriverReading.id == r.id).scalar()


@router.get("/{trip_id}/driver-expenses")
def get_driver_expenses(trip_id: int, db: Session = Depends(get_db)):
    """Trip Sheet: what the driver recorded under Update Expenses in the app,
    added up per expense (removed payments left out), for "Use these"."""
    from sqlalchemy import func
    E = models.TripDriverExpense
    rows = (db.query(E.kind, func.sum(E.amount), func.count(E.id))
            .filter(E.trip_id == trip_id, E.removed_at.is_(None)).group_by(E.kind).all())
    totals = {k: int(t or 0) for k, t, _ in rows}
    return {"totals": totals, "counts": {k: int(c) for k, _, c in rows}, "total": sum(totals.values())}


@router.get("/{trip_id}/driver-end/photo")
def get_driver_end_photo(trip_id: int, db: Session = Depends(get_db)):
    return _reading_photo(_driver_end_reading(db, trip_id, "end"), "No odometer photo for this trip", "odometer-end.jpg")


@router.get("/{trip_id}/driver-end/sheet")
def get_driver_end_sheet(trip_id: int, db: Session = Depends(get_db)):
    return _reading_photo(_driver_end_reading(db, trip_id, "sheet"), "No Trip Sheet photo for this trip", "trip-sheet.jpg")


# ── Trip papers (Snap To Fill, 2026-12-25) ──────────────────────────────────
# The office photographs a trip's papers from the Trip Sheet form: the Actual
# Trip Sheet, diesel bills and other bills. Each photo is saved with the trip at
# once, as a file on the server (trip_papers.py), and shown beside the Trip
# Sheet and Verify Trip forms. A verified or invoiced trip's papers are proof
# and can no longer change.

PAPER_MAX = 10 * 1024 * 1024
PAPERS_PER_TRIP = 30
SHEET_PAGES_MAX = 2          # the Actual Trip Sheet: front, and back if written on


class PaperKindBody(BaseModel):
    kind: str


def _paper_out(p: models.TripPaper) -> dict:
    return {"id": p.id, "kind": p.kind, "size": p.file_size, "taken_by": p.taken_by,
            "taken_at": p.created_at.replace(tzinfo=timezone.utc).isoformat() if p.created_at else None,
            "has_original": bool(p.original_path), "corners": json.loads(p.corners) if p.corners else None,
            "edited_by": p.edited_by,
            "edited_at": p.edited_at.replace(tzinfo=timezone.utc).isoformat() if p.edited_at else None}


def _read_photo(file: UploadFile) -> tuple[bytes, str]:
    import trip_papers
    from routers.files import _sniff_mime
    data = file.file.read(PAPER_MAX + 1)
    if len(data) > PAPER_MAX:
        raise HTTPException(413, "The photo is too big (10 MB at most).")
    mime = _sniff_mime(data) if data else None
    if mime not in trip_papers.EXT:
        raise HTTPException(415, "The photo must be a JPEG, PNG or WebP picture.")
    return data, mime


def _check_corners(text_: str | None) -> str | None:
    """Where a photo was cut from its original: 4 points, 0..1. None when not given."""
    if not text_:
        return None
    try:
        pts = [[round(float(x), 5), round(float(y), 5)] for x, y in json.loads(text_)]
    except (ValueError, TypeError):
        pts = []
    if len(pts) != 4 or not all(0 <= v <= 1 for p in pts for v in p):
        raise HTTPException(422, "The four corners of the cut aren't right.")
    return json.dumps(pts)


def _papers_locked(trip: models.Trip):
    if trip.verification_status == "verified" or trip.is_invoiced:
        raise HTTPException(409, "This trip is verified, so its trip papers can't be changed.")


def _check_kind(kind: str) -> str:
    import trip_papers
    kind = (kind or "").strip().lower()
    if kind not in trip_papers.KINDS:
        raise HTTPException(422, "The paper must be the Actual Trip Sheet, a diesel bill or another bill.")
    return kind


def _sheet_room(db: Session, trip_id: int, kind: str, moving: int | None = None):
    if kind != "sheet":
        return
    P = models.TripPaper
    q = db.query(func.count(P.id)).filter(P.trip_id == trip_id, P.kind == "sheet")
    if moving is not None:
        q = q.filter(P.id != moving)
    if q.scalar() >= SHEET_PAGES_MAX:
        raise HTTPException(409, f"The Actual Trip Sheet already has {SHEET_PAGES_MAX} photos (front and back).")


@router.get("/{trip_id}/papers")
def list_trip_papers(trip_id: int, db: Session = Depends(get_db)):
    P = models.TripPaper
    rows = db.query(P).filter(P.trip_id == trip_id).order_by(P.created_at, P.id).all()
    return [_paper_out(p) for p in rows]


@router.post("/{trip_id}/papers", status_code=201)
def add_trip_paper(trip_id: int, file: UploadFile = File(...), kind: str = Form("sheet"),
                   original: Optional[UploadFile] = File(None), corners: Optional[str] = Form(None),
                   db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    return store_trip_paper(db, trip_id, file, kind, current_user.name, original, corners)


def store_trip_paper(db: Session, trip_id: int, file: UploadFile, kind: str, taken_by: str | None,
                     original: UploadFile | None = None, corners: str | None = None) -> dict:
    """Checks and saves one paper photo (from the office, or a phone: routers/snap.py).
    original + corners: the full picture it was cut from, and where, for Edit."""
    import trip_papers

    kind = _check_kind(kind)
    trip = db.query(models.Trip).with_for_update().filter(models.Trip.id == trip_id, models.Trip.deleted_at.is_(None)).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    _papers_locked(trip)
    P = models.TripPaper
    if db.query(func.count(P.id)).filter(P.trip_id == trip_id).scalar() >= PAPERS_PER_TRIP:
        raise HTTPException(409, f"This trip already has {PAPERS_PER_TRIP} papers. Remove one first.")
    _sheet_room(db, trip_id, kind)
    data, mime = _read_photo(file)
    cut = _check_corners(corners) if original is not None else None
    full = _read_photo(original) if cut else None
    rel = trip_papers.save(trip_id, data, mime)
    full_rel = trip_papers.save(trip_id, *full) if full else None
    p = P(trip_id=trip_id, kind=kind, file_path=rel, file_size=len(data), mime=mime, taken_by=taken_by,
          original_path=full_rel, corners=cut)
    db.add(p)
    try:
        db.commit()
    except Exception:
        db.rollback()
        trip_papers.remove(rel)
        if full_rel:
            trip_papers.remove(full_rel)
        raise
    trip_record.keep(trip_id, taken_by)
    db.refresh(p)
    return _paper_out(p)


@router.put("/{trip_id}/papers/{paper_id}/image")
def edit_trip_paper(trip_id: int, paper_id: int, file: UploadFile = File(...), corners: str = Form(...),
                    db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    return recut_trip_paper(db, trip_id, paper_id, file, corners, current_user.name)


def recut_trip_paper(db: Session, trip_id: int, paper_id: int, file: UploadFile, corners: str, by: str | None) -> dict:
    """Edit: the photo cut again by hand. corners are where, in its original.
    A photo without an original (saved whole) becomes the original of its cut."""
    import trip_papers

    trip = db.query(models.Trip).with_for_update().filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    _papers_locked(trip)
    P = models.TripPaper
    p = db.query(P).filter(P.id == paper_id, P.trip_id == trip_id).first()
    if not p:
        raise HTTPException(404, "Trip paper not found")
    cut = _check_corners(corners)
    if not cut:
        raise HTTPException(422, "The four corners of the cut aren't right.")
    data, mime = _read_photo(file)
    rel, old = trip_papers.save(trip_id, data, mime), p.file_path
    if not p.original_path:
        p.original_path, old = old, None
    p.file_path, p.file_size, p.mime, p.corners = rel, len(data), mime, cut
    p.edited_by, p.edited_at = by, datetime.now(timezone.utc).replace(tzinfo=None)
    try:
        db.commit()
    except Exception:
        db.rollback()
        trip_papers.remove(rel)
        raise
    if old:
        trip_papers.remove(old)
    trip_record.keep(trip_id, by)
    db.refresh(p)
    return _paper_out(p)


@router.get("/{trip_id}/papers/{paper_id}/original")
def get_trip_paper_original(trip_id: int, paper_id: int, db: Session = Depends(get_db)):
    """The full picture a cut photo came from (until the trip is verified)."""
    from fastapi import Response
    import trip_papers

    P = models.TripPaper
    p = db.query(P).filter(P.id == paper_id, P.trip_id == trip_id).first()
    data = trip_papers.read(p.original_path) if p and p.original_path else None
    if not data:
        raise HTTPException(404, "The original picture isn't kept any more.")
    from routers.files import _sniff_mime
    return Response(content=data, media_type=_sniff_mime(data) or "image/jpeg",
                    headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"})


def drop_paper_originals(db: Session, trip_id: int) -> None:
    """The trip is verified: its photos can't change any more, so the full
    pictures behind the cut ones go. A failure here never undoes the verifying."""
    import trip_papers

    P = models.TripPaper
    try:
        rows = db.query(P).filter(P.trip_id == trip_id, P.original_path.isnot(None)).all()
        paths = [p.original_path for p in rows]
        for p in rows:
            p.original_path = p.corners = None
        db.commit()
    except Exception:
        db.rollback()
        return
    for path in paths:
        trip_papers.remove(path)


@router.get("/{trip_id}/papers/{paper_id}")
def get_trip_paper(trip_id: int, paper_id: int, db: Session = Depends(get_db)):
    from fastapi import Response
    import trip_papers

    P = models.TripPaper
    p = db.query(P).filter(P.id == paper_id, P.trip_id == trip_id).first()
    data = trip_papers.read(p.file_path) if p else None
    if not data:
        raise HTTPException(404, "Trip paper not found")
    return Response(content=data, media_type=p.mime or "image/jpeg", headers={
        "Content-Disposition": f'inline; filename="trip-paper-{paper_id}{trip_papers.EXT.get(p.mime, ".jpg")}"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=86400",
    })


@router.patch("/{trip_id}/papers/{paper_id}")
def set_trip_paper_kind(trip_id: int, paper_id: int, body: PaperKindBody, db: Session = Depends(get_db),
                        current_user: TokenUser = Depends(get_current_user)):
    """Picked the wrong type when taking it: Actual Trip Sheet, diesel or other bill."""
    kind = _check_kind(body.kind)
    trip = db.query(models.Trip).with_for_update().filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    _papers_locked(trip)
    P = models.TripPaper
    p = db.query(P).filter(P.id == paper_id, P.trip_id == trip_id).first()
    if not p:
        raise HTTPException(404, "Trip paper not found")
    if p.kind != kind:
        _sheet_room(db, trip_id, kind, moving=p.id)
        p.kind = kind
        db.commit()
        trip_record.keep(trip_id, current_user.name)
        db.refresh(p)
    return _paper_out(p)


@router.delete("/{trip_id}/papers/{paper_id}", status_code=204)
def delete_trip_paper(trip_id: int, paper_id: int, db: Session = Depends(get_db),
                      current_user: TokenUser = Depends(get_current_user)):
    drop_trip_paper(db, trip_id, paper_id)


def drop_trip_paper(db: Session, trip_id: int, paper_id: int) -> None:
    import trip_papers

    trip = db.query(models.Trip).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    _papers_locked(trip)
    P = models.TripPaper
    p = db.query(P).filter(P.id == paper_id, P.trip_id == trip_id).first()
    if not p:
        raise HTTPException(404, "Trip paper not found")
    paths = [p.file_path, p.original_path]
    db.delete(p)
    db.commit()
    for path in paths:
        if path:
            trip_papers.remove(path)
    trip_record.keep(trip_id)


# ── The trip's record: its papers as one PDF (trip_record.py) ───────────────

@router.get("/{trip_id}/record")
def get_trip_record(trip_id: int, db: Session = Depends(get_db)):
    """Whether the trip has its PDF, or null. A sheet saved before records were kept gets one here."""
    trip_record.keep(trip_id)
    db.rollback()                                     # see what was just kept
    r = db.query(models.TripRecordPdf).filter(models.TripRecordPdf.trip_id == trip_id).first()
    return {"pages": r.pages, "size": r.size_bytes, "made_by": r.made_by,
            "made_at": r.made_at.replace(tzinfo=timezone.utc).isoformat()} if r else None


@router.get("/{trip_id}/record/pdf")
def get_trip_record_pdf(trip_id: int, db: Session = Depends(get_db)):
    from fastapi import Response
    row = (db.query(models.TripRecordPdf.data, models.Trip.trip_id).join(models.Trip, models.Trip.id == models.TripRecordPdf.trip_id)
           .filter(models.TripRecordPdf.trip_id == trip_id).first())
    if row is None:
        raise HTTPException(404, "This trip has no PDF of its papers.")
    return Response(content=row[0], media_type="application/pdf", headers={
        "Content-Disposition": f'attachment; filename="{row[1]}-papers.pdf"',
        "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"})


@router.get("/{trip_id}/sheet", response_model=Optional[schemas.TripSheetOut])
def get_trip_sheet(trip_id: int, db: Session = Depends(get_db)):
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    return trip.sheet  # None → serialised as JSON null with 200


# ---------------------------------------------------------------------------
# Lorry Receipt / Consignment Note
# ---------------------------------------------------------------------------

@router.patch("/{trip_id}/lr")
def save_lr_data(trip_id: int, payload: schemas.LRDataSave, db: Session = Depends(get_db),
                 current_user: TokenUser = Depends(get_current_user)):
    trip = db.get(models.Trip, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    for field, val in payload.model_dump().items():
        setattr(trip, field, val)
    trip.lr_saved_at = datetime.now(timezone.utc)
    _log_sheet_event(db, trip_id, "LR Saved", current_user)
    db.commit()
    db.refresh(trip)
    return {"ok": True, "lr_saved_at": trip.lr_saved_at.isoformat()}


# Verification & Finalization Workflow
# ---------------------------------------------------------------------------

class VerifyTripBody(BaseModel):
    # The verifier ticked the trip's in-trip repairs (set marked complete): verify them with the trip.
    in_trip_ok: bool = False


@router.post("/{trip_id}/verify", response_model=schemas.TripOut)
def verify_trip(
    trip_id: int,
    body: Optional[VerifyTripBody] = Body(None),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.sheet:
        raise HTTPException(400, "Trip sheet must exist before verifying")
    trip_record.keep(trip_id, current_user.name)      # up to date now: once verified it stays as it is
    from routers.maintenance_requests import check_in_trip_for_verification
    in_trip_verified = check_in_trip_for_verification(db, trip, bool(body and body.in_trip_ok), current_user)
    trip.verification_status = "verified"
    if trip.invoice_required is False:
        trip.is_invoiced = True
    # SHIFTING trips are never billed to a customer (no bill_to/hire), so there is
    # nothing to invoice — verifying one goes straight to "Waived Invoice" instead
    # of landing in Verified and waiting on a manual Waive Invoice click. Same for
    # a "To Be Paid" payment type — the customer is deliberately not being invoiced
    # for this trip. Both only fire on a genuine approval; a rejected trip sheet
    # still goes back to Docs for correction like any other trip.
    if trip.trip_category == "SHIFTING" or trip.payment_type == "To Be Paid":
        trip.invoice_waived = True
        trip.invoice_waived_reason = ("Waived automatically: Shifting trip (nothing to bill)"
                                      if trip.trip_category == "SHIFTING"
                                      else "Waived automatically: Payment Type is To Be Paid")
        trip.invoice_waived_by = current_user.name
        trip.invoice_waived_at = datetime.now(timezone.utc)
    if trip.is_invoiced or trip.invoice_waived:
        _revert_temp_branch_if_needed(db, trip)
    db.add(models.TripEditEvent(
        trip_id=trip_id, event="Verification Confirmed",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    drop_paper_originals(db, trip_id)
    db.refresh(trip)
    if in_trip_verified:
        emit("maintenance_request_updated", {})
    return _enrich(trip)


@router.post("/{trip_id}/resubmit-verification", response_model=schemas.TripOut)
def resubmit_verification(trip_id: int, db: Session = Depends(get_db),
                          current_user: TokenUser = Depends(get_current_user)):
    """Docs re-submits a rejected trip sheet for accounts verification after corrections."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.verification_status != "rejected":
        raise HTTPException(400, "Trip must be in rejected state to re-submit")
    if not trip.sheet:
        raise HTTPException(400, "Trip sheet must exist before re-submitting")
    trip.verification_status = "pending"
    trip.verification_rejection_reason = None
    _log_sheet_event(db, trip_id, "Resubmitted for Verification", current_user)
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


class RejectVerificationBody(BaseModel):
    reason: str


@router.post("/{trip_id}/reject-verification", response_model=schemas.TripOut)
def reject_verification(
    trip_id: int,
    body: RejectVerificationBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Accounts rejects a trip sheet — sends it back to Docs with a reason."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.sheet:
        raise HTTPException(400, "Trip sheet must exist before rejecting")
    trip.verification_status = "rejected"
    trip.verification_rejection_reason = body.reason
    db.add(models.TripEditEvent(
        trip_id=trip_id, event="Verification Rejected",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


class WaiveBody(BaseModel):
    reason: str


@router.post("/{trip_id}/waive-invoice", response_model=schemas.TripOut)
def waive_invoice(trip_id: int, body: WaiveBody, db: Session = Depends(get_db),
                  current_user: TokenUser = Depends(get_current_user)):
    """Mark a verified trip's invoice as waived — trip is complete without invoicing."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.verification_status != "verified":
        raise HTTPException(400, "Only verified trips can have their invoice waived")
    reason = (body.reason or "").strip()
    if len(reason) < 3:
        raise HTTPException(422, "Type the reason for waiving this invoice.")
    trip.invoice_waived = True
    trip.invoice_waived_reason = reason[:1000]
    trip.invoice_waived_by = current_user.name
    trip.invoice_waived_at = datetime.now(timezone.utc)
    _revert_temp_branch_if_needed(db, trip)
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


def _log_sheet_event(db: Session, trip_id: int, event: str, user: TokenUser, remark: Optional[str] = None) -> None:
    """A trip sheet step (delivered, received, rejected, advance checked, LR saved…)
    in the trip's Edit History, with who did it. Added to the same commit as the change."""
    db.add(models.TripEditEvent(
        trip_id=trip_id, event=event,
        actor_name=user.name, actor_role=user.role,
        remark=(remark or "").strip()[:300] or None,
    ))


@router.post("/{trip_id}/flag", response_model=schemas.TripOut)
def flag_trip(trip_id: int, db: Session = Depends(get_db)):
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    trip.verification_status = "flagged"
    db.commit()
    db.refresh(trip)
    return _enrich(trip)

def _log_recheck_event(db: Session, trip_id: int, event: str, remark: Optional[str], current_user: TokenUser) -> None:
    db.add(models.TripRecheckEvent(
        trip_id=trip_id,
        event=event,
        remark=remark or None,
        actor_name=current_user.name,
        actor_role=current_user.role,
    ))


def _clear_reverification(trip: models.Trip) -> None:
    trip.reverification_remark = None
    trip.reverification_by = None
    trip.reverification_at = None


class RecheckFlagBody(BaseModel):
    remark: str


@router.post("/{trip_id}/recheck-flag", response_model=schemas.TripOut)
def flag_trip_for_recheck(
    trip_id: int,
    body: RecheckFlagBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Auditor: flag a trip's Booking Sheet / Trip Sheet data as suspect. Both
    this action and Verify are blocked for the trip (on Driver Record) until
    someone corrects the data and returns it via POST .../recheck-return."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.flagged_for_recheck and not trip.recheck_returned:
        raise HTTPException(409, "This trip is already under review — it must be returned for review before it can be re-flagged.")
    if not body.remark.strip():
        raise HTTPException(400, "A reason is required to flag a trip for rechecking.")
    trip.flagged_for_recheck = True
    trip.recheck_returned = False
    trip.flagged_remark = body.remark.strip()
    # A new flag supersedes any past verification — the trip is no longer
    # considered "closed, verified" once it's under review again.
    trip.audit_verified = False
    _clear_reverification(trip)
    _log_recheck_event(db, trip_id, "Flagged", body.remark.strip(), current_user)
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


class RecheckReturnBody(BaseModel):
    remark: str = ""


@router.post("/{trip_id}/recheck-return", response_model=schemas.TripOut)
def return_trip_for_review(
    trip_id: int,
    body: RecheckReturnBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Whoever corrected the flagged trip's data (typically via Edit Approval)
    sends it back to the Auditor for a fresh Verify/Flag decision — re-enables
    both actions on Driver Record without clearing the flag itself, so the
    trip stays visible on Flagged Trips until the Auditor actually closes it."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.flagged_for_recheck:
        raise HTTPException(409, "This trip isn't currently flagged for rechecking.")
    if trip.recheck_returned:
        raise HTTPException(409, "This trip has already been returned for review.")
    trip.recheck_returned = True
    _log_recheck_event(db, trip_id, "Returned for Review", body.remark.strip(), current_user)
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


class RecheckVerifyBody(BaseModel):
    remark: str = ""


@router.post("/{trip_id}/recheck-verify", response_model=schemas.TripOut)
def verify_trip_recheck(
    trip_id: int,
    body: RecheckVerifyBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles("Auditor")),
):
    """Auditor: close the loop — clears any flag/return state entirely (the
    trip drops off Flagged Trips) and marks the trip as terminally verified:
    it stays visibly "Verified" and both Flag and Verify are disabled for it
    on Driver Record from now on. Callable on a trip that was never flagged
    too, as a proactive "reviewed, no issue" confirmation."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.flagged_for_recheck and not trip.recheck_returned:
        raise HTTPException(409, "This trip is under review — it must be returned for review before it can be verified.")
    trip.flagged_for_recheck = False
    trip.recheck_returned = False
    trip.flagged_remark = None
    trip.audit_verified = True
    _clear_reverification(trip)
    _log_recheck_event(db, trip_id, "Verified", body.remark.strip(), current_user)
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


class AuditReasonBody(BaseModel):
    remark: str = ""


def _verified_trip_or_error(db: Session, trip_id: int, body: AuditReasonBody) -> models.Trip:
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.audit_verified:
        raise HTTPException(409, "This trip isn't verified by Audit any more.")
    if not body.remark.strip():
        raise HTTPException(400, "A reason is required.")
    return trip


@router.post("/{trip_id}/recheck-undo-verify", response_model=schemas.TripOut)
def undo_trip_verification(
    trip_id: int,
    body: AuditReasonBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles("Auditor")),
):
    """Auditor: take back a Verify made by mistake. The trip goes back to
    Pending Audit, with Flag and Verify unlocked for a fresh decision."""
    trip = _verified_trip_or_error(db, trip_id, body)
    trip.audit_verified = False
    _log_recheck_event(db, trip_id, "Verification Undone", body.remark.strip(), current_user)
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


@router.post("/{trip_id}/request-reverification", response_model=schemas.TripOut)
def request_reverification(
    trip_id: int,
    body: AuditReasonBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles("Accounts", "Trip Sheet Register")),
):
    """Audit Verified Trips: a user sends a verified trip back to the Auditor
    to be checked again. Unlike a Flag there's nothing to correct first, so
    Flag and Verify unlock straight away; the Auditor sees why on Driver /
    Vehicle Record and in their notifications."""
    trip = _verified_trip_or_error(db, trip_id, body)
    remark = body.remark.strip()
    trip.audit_verified = False
    trip.reverification_remark = remark
    trip.reverification_by = current_user.name
    trip.reverification_at = datetime.now(timezone.utc)
    _log_recheck_event(db, trip_id, "Flagged for Re-Verification", remark, current_user)
    db.add(models.Notification(
        event_type="reverification_requested",
        title=f"Trip {trip.trip_id} sent for Re-Verification",
        message=json.dumps({"remark": remark, "by": current_user.name, "role": current_user.role, "driver_id": trip.driver_id or ""}),
        trip_id_str=trip.trip_id,
        booking_reference_no=trip.booking_reference_no,
        target_roles="Auditor",
        created_by=current_user.name,
        created_by_role=current_user.role,
    ))
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


@router.get("/{trip_id}/recheck-history", response_model=list[schemas.TripRecheckEventOut])
def get_trip_recheck_history(trip_id: int, db: Session = Depends(get_db)):
    """Full Flag / Return for Review / Verify history for one trip, oldest first."""
    return (
        db.query(models.TripRecheckEvent)
        .filter(models.TripRecheckEvent.trip_id == trip_id)
        .order_by(models.TripRecheckEvent.created_at.asc())
        .all()
    )


class AdvanceVerifyBody(BaseModel):
    verified: bool                        # True = correct, False = incorrect
    remark: str = ""
    corrected_amount: Optional[float] = None


@router.post("/{trip_id}/verify-advance", response_model=schemas.TripOut)
def verify_driver_advance(trip_id: int, body: AdvanceVerifyBody, db: Session = Depends(get_db),
                          current_user: TokenUser = Depends(get_current_user)):
    """Yard Supervisor verifies whether the advance paid to driver matches records."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    trip.advance_verified = body.verified
    trip.advance_verification_remark = body.remark if not body.verified else None
    trip.advance_corrected_amount = body.corrected_amount if not body.verified else None
    if body.verified:
        note = "Correct"
    else:
        amount = f" — right amount ₹{body.corrected_amount:,.0f}" if body.corrected_amount is not None else ""
        note = f"Mismatch{amount}" + (f": {body.remark.strip()}" if (body.remark or "").strip() else "")
    _log_sheet_event(db, trip_id, "Advance Checked", current_user, note)
    db.commit()
    db.refresh(trip)
    return _enrich(trip)


class CollectSheetBody(BaseModel):
    collected: bool                       # desired state: True = delivered, False = undo


@router.post(
    "/{trip_id}/collect-sheet",
    response_model=schemas.TripOut,
    dependencies=[Depends(require_roles(*SHEET_COLLECTOR_ROLES))],
)
def collect_trip_sheet(
    trip_id: int,
    body: Optional[CollectSheetBody] = Body(None),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Mark a trip sheet as delivered by the Yard Staff.

    Clients send the desired state ({"collected": true/false}) so a repeated
    click or a retried request can't flip a delivery back. A request with no
    body falls back to the legacy toggle for older mobile builds.
    """
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.status != "Completed":
        raise HTTPException(400, "Trip sheet can only be marked as delivered for Completed trips")
    if not trip.closure:
        raise HTTPException(400, "Trip must be closed before marking the sheet as delivered")
    target = (not trip.trip_sheet_collected) if body is None else body.collected
    if bool(trip.trip_sheet_collected) == target:
        # Already in the requested state — no-op, so a duplicate request is harmless.
        return _enrich(trip)
    trip.trip_sheet_collected = target
    trip.trip_sheet_collected_at = datetime.now(timezone.utc) if trip.trip_sheet_collected else None
    trip.trip_sheet_collected_by = current_user.name if trip.trip_sheet_collected else None
    if trip.trip_sheet_collected:
        # Delivered again after a Reject Sheet: the rejection is dealt with.
        trip.trip_sheet_rejected = False
        trip.trip_sheet_reject_reason = None
        trip.trip_sheet_rejected_by = None
        trip.trip_sheet_rejected_at = None
    if not trip.trip_sheet_collected:
        # Undoing delivery also clears any receive-confirmation
        trip.trip_sheet_received = False
        trip.trip_sheet_received_at = None
        trip.trip_sheet_received_by = None
    _log_sheet_event(db, trip_id, "Sheet Delivered" if trip.trip_sheet_collected else "Sheet Delivery Undone", current_user)
    db.commit()
    db.refresh(trip)
    emit("sheet_collected", {"trip_id": trip_id, "collected": trip.trip_sheet_collected})
    return _enrich(trip)


@router.post(
    "/{trip_id}/receive-sheet",
    response_model=schemas.TripOut,
    dependencies=[Depends(require_roles("Trip Sheet Register"))],
)
def receive_trip_sheet(
    trip_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Confirm the physical trip sheet was received by the Trip Sheet Register."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.trip_sheet_collected:
        raise HTTPException(400, "Trip sheet must be marked as delivered by the Yard Supervisor first")
    if trip.trip_sheet_received:
        raise HTTPException(400, "Trip sheet is already marked as received")
    trip.trip_sheet_received = True
    trip.trip_sheet_received_at = datetime.now(timezone.utc)
    trip.trip_sheet_received_by = current_user.name
    _log_sheet_event(db, trip_id, "Sheet Received", current_user)
    # In-trip expenses never answered go for verification now (as "no expenses").
    from routers.maintenance_requests import auto_send_on_sheet_received
    in_trip_sent = auto_send_on_sheet_received(db, trip)
    db.commit()
    db.refresh(trip)
    if in_trip_sent:
        emit("trip_updated", {"id": trip.id})
    emit("sheet_received", {
        "trip_db_id": trip_id,
        "trip_id_str": trip.trip_id,
        "booking_reference_no": trip.booking_reference_no,
        "received_by": current_user.name,
    })
    return _enrich(trip)


class RejectSheetBody(BaseModel):
    reason: str


@router.post(
    "/{trip_id}/reject-sheet",
    response_model=schemas.TripOut,
    dependencies=[Depends(require_roles("Trip Sheet Register"))],
)
def reject_trip_sheet(
    trip_id: int,
    body: RejectSheetBody,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Reconciliation → Mark as Received → Reject Sheet: the delivered sheet isn't
    right, so it goes back to Sheet Collection as Rejected, with the reason. It is
    fixed and marked as delivered again there."""
    reason = (body.reason or "").strip()
    if not reason:
        raise HTTPException(400, "Say why the sheet is rejected.")
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.sheet is not None:
        raise HTTPException(400, "The trip sheet has already been entered, so it can't be rejected.")
    if not trip.trip_sheet_collected:
        raise HTTPException(400, "Trip sheet is not currently marked as delivered")
    if trip.trip_sheet_received:
        raise HTTPException(400, "Trip sheet is already marked as received")
    trip.trip_sheet_collected = False
    trip.trip_sheet_collected_at = None
    trip.trip_sheet_collected_by = None
    trip.trip_sheet_rejected = True
    trip.trip_sheet_reject_reason = reason
    trip.trip_sheet_rejected_by = current_user.name
    trip.trip_sheet_rejected_at = datetime.now(timezone.utc)
    _log_sheet_event(db, trip_id, "Sheet Rejected", current_user, reason)
    # Alert the Yard Supervisor (kept, so it's there even if they weren't online).
    db.add(models.Notification(
        event_type="sheet_rejected",
        title="Trip sheet rejected",
        message=(f"Trip sheet for {trip.trip_id} ({trip.booking_reference_no}) was rejected in "
                 f"reconciliation by {current_user.name}: {reason}. Fix it and mark it as delivered again."),
        trip_id_str=trip.trip_id,
        booking_reference_no=trip.booking_reference_no,
        target_roles="Yard Supervisor",
        created_by=current_user.name,
        created_by_role=current_user.role,
    ))
    db.commit()
    db.refresh(trip)
    emit("sheet_collected", {"trip_id": trip_id, "collected": False})
    emit("sheet_rejected", {"trip_db_id": trip_id, "trip_id_str": trip.trip_id, "reason": reason,
                            "rejected_by": current_user.name, "vehicle_id": trip.vehicle_id or ""})
    return _enrich(trip)


@router.post("/{trip_id}/unmark-sheet", response_model=schemas.TripOut)
def unmark_trip_sheet(
    trip_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Mark a trip sheet as not received — clears delivery status and alerts Admin."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.sheet is not None:
        raise HTTPException(
            400,
            "Trip sheet has already been entered in reconciliation and cannot be unmarked. "
            "Please contact an Admin."
        )
    if not trip.trip_sheet_collected:
        raise HTTPException(400, "Trip sheet is not currently marked as delivered")
    trip.trip_sheet_collected = False
    trip.trip_sheet_collected_at = None
    trip.trip_sheet_received = False
    trip.trip_sheet_received_at = None
    _log_sheet_event(db, trip_id, "Sheet Not Received", current_user)
    # Persist the alert so Admin sees it even without a live WebSocket connection
    db.add(models.Notification(
        event_type="sheet_not_received",
        title="Trip sheet not received in reconciliation",
        message=(
            f"Trip sheet for {trip.trip_id} ({trip.booking_reference_no}) was marked as "
            f"delivered but was NOT received in reconciliation. "
            f"Reported by {current_user.name} ({current_user.role})."
        ),
        trip_id_str=trip.trip_id,
        booking_reference_no=trip.booking_reference_no,
        target_roles="Admin,Commercial Manager,Assistant Commercial Manager",
        created_by=current_user.name,
        created_by_role=current_user.role,
    ))
    db.commit()
    db.refresh(trip)
    emit("sheet_unmarked", {
        "trip_db_id": trip_id,
        "trip_id_str": trip.trip_id,
        "booking_reference_no": trip.booking_reference_no,
        "reported_by": current_user.name,
    })
    # Admin notification: a person in reconciliation reported the physical sheet is missing
    emit("sheet_not_received_alert", {
        "trip_db_id": trip_id,
        "trip_id_str": trip.trip_id,
        "booking_reference_no": trip.booking_reference_no,
        "reported_by": current_user.name,
        "reported_by_role": current_user.role,
        "message": (
            f"Trip sheet for {trip.trip_id} ({trip.booking_reference_no}) was marked as "
            f"delivered by the Yard Supervisor but was NOT received in reconciliation. "
            f"Reported by {current_user.name} ({current_user.role})."
        ),
    })
    return _enrich(trip)


@router.post(
    "/{trip_id}/flag-sheet-missing",
    response_model=schemas.TripOut,
    dependencies=[Depends(require_roles(*SHEET_COLLECTOR_ROLES))],
)
def flag_sheet_missing(
    trip_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Flag that a trip sheet has not been received; notifies Admin and Fleet Manager."""
    trip = db.query(models.Trip).options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    # If currently marked as collected but not yet in reconciliation, undo it
    if trip.trip_sheet_collected and trip.sheet is None:
        trip.trip_sheet_collected = False
        trip.trip_sheet_collected_at = None
        trip.trip_sheet_received = False
        trip.trip_sheet_received_at = None
        db.commit()
        db.refresh(trip)
        emit("sheet_unmarked", {
            "trip_db_id": trip_id,
            "trip_id_str": trip.trip_id,
            "booking_reference_no": trip.booking_reference_no,
        })
    _log_sheet_event(db, trip_id, "Sheet Reported Missing", current_user)
    # Persist the alert so it survives without a live WebSocket connection
    db.add(models.Notification(
        event_type="sheet_missing",
        title="Trip sheet flagged as missing",
        message=(
            f"Trip sheet for {trip.trip_id} ({trip.booking_reference_no}) was flagged as "
            f"missing by {current_user.name} ({current_user.role})."
        ),
        trip_id_str=trip.trip_id,
        booking_reference_no=trip.booking_reference_no,
        target_roles="Admin,Commercial Manager,Assistant Commercial Manager",
        created_by=current_user.name,
        created_by_role=current_user.role,
    ))
    db.commit()
    # Always broadcast the alert notification
    emit("sheet_alert", {
        "trip_db_id": trip_id,
        "trip_id_str": trip.trip_id,
        "booking_reference_no": trip.booking_reference_no,
    })
    return _enrich(trip)


@router.get("/{trip_id}/invoice", response_model=schemas.TripInvoiceOut)
def get_invoice(trip_id: int, db: Session = Depends(get_db)):
    invoice = db.query(models.TripInvoice).filter(models.TripInvoice.trip_id == trip_id).first()
    if not invoice:
        raise HTTPException(404, "No invoice for this trip")
    return invoice


@router.post("/{trip_id}/invoice", response_model=schemas.TripOut)
def generate_invoice(trip_id: int, payload: schemas.TripInvoiceCreate, db: Session = Depends(get_db)):
    # SELECT FOR UPDATE — serialises concurrent invoice generation on the same trip
    trip = db.query(models.Trip).with_for_update().options(
        joinedload(models.Trip.closure), joinedload(models.Trip.sheet)
    ).filter(models.Trip.id == trip_id).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    if not trip.sheet:
        raise HTTPException(400, "Trip sheet must exist before generating an invoice")
    was_invoiced = trip.is_invoiced
    trip.is_invoiced = True
    if not was_invoiced:
        _revert_temp_branch_if_needed(db, trip)
    existing = db.query(models.TripInvoice).filter(models.TripInvoice.trip_id == trip_id).first()
    data = payload.model_dump(exclude_unset=True)
    if existing:
        # Editing an already-generated invoice: keep its original number so it stays
        # stable — never renumber issued invoices.
        data.pop("invoice_no", None)
        for k, v in data.items():
            setattr(existing, k, v)
        existing.version = (existing.version or 1) + 1
        db.commit()
    else:
        # New invoice — assign the running number server-side, serialised across all
        # trips/users with a MySQL named lock so two invoices can't take the same
        # number. The client-supplied invoice_no is ignored in favour of this.
        # We commit while still holding the lock so the next waiter sees this number.
        inv_type = data.get("invoice_type") or "Tax Invoice"
        got_lock = db.execute(text("SELECT GET_LOCK('cgi_invoice_no', 10)")).scalar()
        try:
            data["invoice_no"] = _next_invoice_no(db, inv_type, _current_fy())
            db.add(models.TripInvoice(trip_id=trip_id, **data))
            db.commit()
        finally:
            if got_lock:
                db.execute(text("SELECT RELEASE_LOCK('cgi_invoice_no')"))
    db.refresh(trip)
    return _enrich(trip)
