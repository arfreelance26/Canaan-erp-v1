"""What the Assign Trip and Trip Sheet forms work out from related records, for
the same work done through Claude (changes.prepare_change).

Booking: do the customer, route, driver, truck, container and last journey belong
together? Trip sheet: what the form copies from the trip and its closure, and
whether the readings fit the truck's other trips.

Reads only; the rules themselves stay where they are (routers/trips.py, trip_km.py)."""
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy.orm import Session, joinedload, load_only

import models
import trip_km
from categories import is_outstation


@dataclass
class Findings:
    problems: list[str] = field(default_factory=list)     # must be put right first
    warnings: list[str] = field(default_factory=list)     # the Admin decides
    filled: dict = field(default_factory=dict)            # values taken from related records
    related: dict = field(default_factory=dict)           # the names behind the ids
    first: list[str] = field(default_factory=list)        # steps done just before the save (receiving)


def today() -> date:
    return datetime.now(ZoneInfo("Asia/Kolkata")).date()


def _day(value) -> date | None:
    try:
        return date.fromisoformat(str(value)[:10]) if value else None
    except ValueError:
        return None


def _num(value) -> Decimal:
    try:
        return Decimal(str(value or 0))
    except InvalidOperation:
        return Decimal(0)


def _money(value) -> str:
    return f"₹{_num(value):,.2f}"


def _blank(value) -> bool:
    return value in (None, "")


# ── Handing the paper over, before a trip sheet is entered ──────────────────

DELIVER, RECEIVE = "collect-sheet", "receive-sheet"


def receiving(trip: models.Trip) -> list[str]:
    """What Trip Reconciliation still expects before this trip's sheet is entered:
    Mark as Delivered (Yard), then Sheet Received (Trip Sheet Register)."""
    if trip.sheet is not None or trip.trip_sheet_received:
        return []
    return [RECEIVE] if trip.trip_sheet_collected else [DELIVER, RECEIVE]


def still_to_receive(db: Session, trip_id: int) -> list[str]:
    trip = db.query(models.Trip).options(joinedload(models.Trip.sheet)).filter(models.Trip.id == trip_id).first()
    return receiving(trip) if trip else []


def _receive(trip, f: Findings) -> None:
    f.first = receiving(trip)
    if not f.first:
        return
    if trip.status != "Completed" and DELIVER in f.first:
        f.problems.append(f"{trip.trip_id} is {trip.status}: only a Completed trip's sheet can be marked as delivered and received.")
        return
    f.warnings.append(("The paper sheet is marked as delivered and received" if DELIVER in f.first else "The paper sheet is marked as received")
                      + " in the Admin's name first, then the figures are saved. Say yes only if the paper is really in hand.")
    if trip.trip_sheet_rejected:
        f.warnings.append(f"This sheet was rejected earlier by {trip.trip_sheet_rejected_by or 'the Trip Sheet Register'}: {trip.trip_sheet_reject_reason or 'no reason given'}.")
    if trip.in_trip_state is None:
        f.warnings.append("In-trip expenses haven't been sent for verification yet. Receiving the sheet sends them, or \"no expenses\" if none were entered. "
                          "If there were repairs on the way, enter them first.")


# ── Booking ─────────────────────────────────────────────────────────────────

_ROUTE_SPEC = {"20 FEET": "20 FT CONTAINER", "40 FEET": "40 FT CONTAINER", "2 X 20 FEET": "2 X 20 FEET CONTAINERS",
               "OPEN LOAD": "OPEN LOAD CARGO"}


def _route_ends(r: models.CustomerDestination) -> tuple[str, str]:
    """As the form's route card names them."""
    return (r.origin_address or r.origin_state or "").strip(), (r.destination_name or r.destination_address or r.destination_state or "").strip()


def _route_places(r: models.CustomerDestination) -> tuple[str, str]:
    """The same without the states: many routes name only the state they start in, which no typed place equals."""
    return (r.origin_address or "").strip(), (r.destination_name or r.destination_address or "").strip()


def _route_line(r: models.CustomerDestination) -> str:
    start, end = _route_ends(r)
    extra = ", ".join(x for x in (r.cargo_classification, r.container_type) if x)
    return f"id {r.id}: {start or '?'} to {end or '?'}" + (f" ({extra})" if extra else "")


def booking(db: Session, body: dict) -> Findings:
    """Checks a new booking against the records it names. Nothing is saved."""
    f = Findings()
    truck = _truck(db, body, f)
    driver = _driver(db, body, f)
    if truck and driver:
        _pair(db, body, truck, driver, f)
    _customer_and_route(db, body, f)
    _batta(db, {**body, **f.filled}, truck, f)
    _container(db, body, f)
    booked, runs = _day(body.get("booking_created_date")), _day(body.get("scheduled_date"))
    if booked and runs and runs < booked:
        f.warnings.append(f"The trip date ({runs}) is before the booking date ({booked}).")
    if truck and driver:
        _erp_rules(db, {**body, **f.filled}, f)
        _last_trip(db, body, truck, f)
    return f


_ROUTE_FIELDS = {"customer_id", "customer_destination_id", "origin", "destination", "cargo_classification", "container_specification", "trip_category"}


def edited(db: Session, trip_id: int, body: dict, changed: set) -> Findings:
    """The same for an edit: only what it touches, and as warnings where the ERP
    itself lets an edit through. `body`: the trip with the edit in it."""
    f, own = Findings(), {"vehicle_id", "driver_id"} & changed
    truck = _truck(db, body, f) if "vehicle_id" in changed else _find_truck(db, body.get("vehicle_id"))
    driver = _driver(db, body, f) if "driver_id" in changed else _find_driver(db, body.get("driver_id"))
    soft = Findings()
    if own and truck and driver:
        _pair(db, body, truck, driver, soft)
        from routers.trips import ACTIVE_STATUSES, _check_driver_truck_conflict
        if body.get("status") in ACTIVE_STATUSES:
            try:
                _check_driver_truck_conflict(db, body["driver_id"] if "driver_id" in own else None,
                                             body["vehicle_id"] if "vehicle_id" in own else None, trip_id)
            except HTTPException as exc:
                f.problems.append(str(exc.detail))
    if _ROUTE_FIELDS & changed:
        _customer_and_route(db, body, soft)
    if {"container_number", "container_number_1", "container_number_2"} & changed:
        _container(db, body, soft, trip_id)
    f.related |= soft.related
    f.warnings += soft.problems + soft.warnings
    return f


def _find_truck(db, code):
    T = models.Truck
    return db.query(T).options(load_only(T.id, T.truck_id, T.registration_number, T.truck_type, T.branch_registered_to, T.deleted_at,
                                         T.fc_expiry_date, T.insurance_expiry_date)).filter(T.truck_id == str(code)).first()


def _find_driver(db, code):
    D = models.Driver
    return db.query(D).options(load_only(D.id, D.driver_id, D.name, D.license_expiry_date, D.deleted_at)).filter(D.driver_id == str(code)).first()


def _truck(db, body, f):
    code = body.get("vehicle_id")
    if _blank(code):
        f.problems.append("Pick the truck (vehicle_id).")
        return None
    row = _find_truck(db, code)
    if row is None or row.deleted_at is not None:
        f.problems.append(f"There is no truck {code} in Our Fleet.")
        return None
    f.related["truck"] = f"{row.registration_number} ({row.truck_id}), {row.truck_type or 'type not set'}"
    runs = _day(body.get("scheduled_date")) or today()
    for label, until in (("FC", row.fc_expiry_date), ("insurance", row.insurance_expiry_date)):
        if until and until < runs:
            f.warnings.append(f"The truck's {label} expired on {until}.")
    return row


def _driver(db, body, f):
    code = body.get("driver_id")
    if _blank(code):
        f.problems.append("Pick the driver (driver_id).")
        return None
    row = _find_driver(db, code)
    if row is None or row.deleted_at is not None:
        f.problems.append(f"There is no driver {code}.")
        return None
    f.related["driver"] = f"{row.name} ({row.driver_id})"
    runs = _day(body.get("scheduled_date")) or today()
    if row.license_expiry_date and row.license_expiry_date < runs:
        f.warnings.append(f"The driver's licence expired on {row.license_expiry_date}.")
    A = models.DriverAttendance
    marked = db.query(A.status).filter(A.driver_id == row.driver_id, A.date == runs).scalar()
    if marked in ("Absent", "On Leave", "Leave", "On Workshop"):
        f.warnings.append(f"The driver is marked {marked} on {runs}.")
    return row


def _pair(db, body, truck, driver, f):
    """The form starts from the truck's assigned driver; another one needs a reason."""
    A = models.DriverAssignment
    codes = [c for (c,) in db.query(A.driver_id).filter(A.vehicle_id == truck.truck_id)]
    if driver.driver_id in codes:
        return
    if not codes:
        f.problems.append(f"No driver is assigned to {truck.registration_number}. Assign {driver.name} to it first (POST /drivers/assignments).")
        return
    usual = ", ".join(n for (n,) in db.query(models.Driver.name).filter(models.Driver.driver_id.in_(codes)))
    if _blank(body.get("driver_change_remark")):
        f.problems.append(f"{truck.registration_number} is assigned to {usual}, not {driver.name}. If that is meant, give the reason in driver_change_remark.")
    else:
        f.warnings.append(f"{driver.name} drives instead of {usual}.")


def _customer_and_route(db, body, f):
    if body.get("use_custom_customer"):
        f.related["customer"] = f"{body.get('custom_customer_name')} (typed, not in Our Customers)"
        return
    C = models.Customer
    row = db.query(C.id, C.name, C.deleted_at).filter(C.id == body.get("customer_id")).first() if body.get("customer_id") else None
    if row is None or row.deleted_at is not None:
        f.problems.append("Pick the customer from Our Customers (customer_id), or set use_custom_customer and custom_customer_name.")
        return
    f.related["customer"] = row.name
    if body.get("trip_category") in ("SHIFTING", "RETURN TRIP") or body.get("use_custom_route") or body.get("use_yard_cfs"):
        if body.get("trip_category") != "SHIFTING" and (_blank(body.get("origin")) or _blank(body.get("destination"))):
            f.problems.append("Give the origin and the destination.")
        return
    _route(db, body, row, f)


def _route(db, body, customer, f):
    from routers.trips import _same_place
    R = models.CustomerDestination
    routes = db.query(R).filter(R.customer_id == customer.id, R.status == "ACTIVE").all()
    wanted = body.get("customer_destination_id")
    start, end = body.get("origin"), body.get("destination")
    if wanted:
        route = next((r for r in routes if str(r.id) == str(wanted)), None)
        if route is None:
            f.problems.append(f"Route {wanted} isn't an active route of {customer.name}. {_choices(routes)}")
            return
    else:
        fits = [r for r in routes if _same_place(_route_ends(r)[1], end) and (_blank(start) or not _route_places(r)[0] or _same_place(_route_places(r)[0], start))]
        for key, value in (("cargo_classification", body.get("cargo_classification")), ("container_type", body.get("container_specification"))):
            exact = [r for r in fits if (_ROUTE_SPEC.get(r.container_type) if key == "container_type" else r.cargo_classification) == value]
            fits = exact or fits
        if len(fits) != 1:
            why = "More than one route fits" if fits else f"{customer.name} has no saved route from {start or '?'} to {end or '?'}"
            f.problems.append(f"{why}. Ask which one and send its id as customer_destination_id, or use_custom_route=true for a one-off. {_choices(fits or routes)}")
            return
        route = fits[0]
        f.filled["customer_destination_id"] = route.id
    here, there = _route_ends(route)
    f.related["route"] = _route_line(route)
    places = _route_places(route)
    for name, given, label, own in (("origin", start, here, places[0]), ("destination", end, there, places[1])):
        if _blank(given):
            if label:
                f.filled[name] = label
        elif own and not _same_place(own, given):
            say = f"The route's {name} is {own}, not {given}."
            # The form lets someone load elsewhere on the same route, never drop elsewhere.
            (f.warnings if name == "origin" else f.problems).append(say)
    spec = _ROUTE_SPEC.get(route.container_type)
    if spec and spec != body.get("container_specification"):
        f.warnings.append(f"This route is saved for {spec}, not {body.get('container_specification')}.")
    if route.cargo_classification and route.cargo_classification != body.get("cargo_classification"):
        f.warnings.append(f"This route is saved for {route.cargo_classification} cargo, not {body.get('cargo_classification')}.")
    if route.approx_distance_km and _blank(body.get("approx_km")):
        f.filled |= {"approx_km": str(route.approx_distance_km), "approx_trip_distance": str(route.approx_distance_km), "approx_km_source": "route"}
    for key, value in (("origin_state", route.origin_state), ("destination_state", route.destination_state)):
        if value and _blank(body.get(key)):
            f.filled[key] = value
    P = models.CustomerPricing
    price = db.query(P.rate, P.commission_amount).filter(P.customer_id == customer.id, P.customer_destination_id == route.id,
                                                         P.status == "ACTIVE").order_by(P.id.desc()).first()
    if price is None:
        # An old price that was never linked to a route: found by the route's name,
        # as the Assign Trip page does (TripFormDialog findPricingForDestination).
        price = (db.query(P.rate, P.commission_amount)
                 .filter(P.customer_id == customer.id, P.customer_destination_id.is_(None), P.status == "ACTIVE",
                         P.customer_destination == (route.destination_name or route.destination_address)).order_by(P.id).first())
    hire = price.rate if price else None
    if price and price.commission_amount and _blank(body.get("transport_commission_amount")):
        f.filled["transport_commission_amount"] = str(price.commission_amount)
    if not hire:
        f.warnings.append("This route has no saved customer price, so the hire can't be compared.")
    elif _blank(body.get("transport_hire_amount")):
        f.filled["transport_hire_amount"] = str(hire)
    elif _num(hire) != _num(body["transport_hire_amount"]):
        f.warnings.append(f"The saved price of this route is {_money(hire)}, not {_money(body['transport_hire_amount'])}.")


def _choices(routes) -> str:
    if not routes:
        return "This customer has no routes saved."
    return "Routes: " + "; ".join(_route_line(r) for r in routes[:15]) + (f"; and {len(routes) - 15} more" if len(routes) > 15 else "")


_BATTA_CARGO = {"20 FT CONTAINER": "20FT CONTAINER", "40 FT CONTAINER": "40FT CONTAINER",
                "2 X 20 FEET CONTAINERS": "2X20 FEET CONTAINERS", "OPEN LOAD CARGO": "OPEN LOAD CARGO"}


def _default_batta(db, branch, category, container) -> Decimal | None:
    R = models.DefaultBattaRate
    trip_type = "OUTSTATION" if is_outstation(category) else category
    return db.query(R.amount).join(models.Branch, models.Branch.id == R.branch_id).filter(
        models.Branch.name == branch, R.trip_type == trip_type, R.cargo_type == _BATTA_CARGO.get(container)).scalar()


def _batta(db, body, truck, f):
    """DEFAULT batta comes from Default Batta Management: the truck's branch, the trip category and the container."""
    if body.get("driver_compensation_type") != "DEFAULT" or body.get("trip_category") == "RETURN TRIP" or truck is None:
        return
    amount = _default_batta(db, truck.branch_registered_to, body.get("trip_category"), body.get("container_specification"))
    if amount is None:
        f.warnings.append("There is no default batta for this branch, trip category and container.")
    elif _blank(body.get("driver_advance_amount")):
        f.filled["driver_advance_amount"] = str(amount)
    elif _num(amount) != _num(body["driver_advance_amount"]):
        f.warnings.append(f"The default batta is {_money(amount)}, not {_money(body['driver_advance_amount'])}.")


def _container(db, body, f, trip_id=None):
    from routers.trips import container_in_use
    numbers = [str(body[k]).strip().upper().replace(" ", "") for k in ("container_number", "container_number_1", "container_number_2") if not _blank(body.get(k))]
    if len(set(numbers)) < len(numbers):
        f.problems.append("The two container numbers are the same.")
    for used in container_in_use(",".join(numbers), trip_id, db) if numbers else []:
        f.warnings.append(f"Container {', '.join(used['containers'])} is already on active trip {used['tripId']}.")


def _erp_rules(db, body, f):
    """The rules POST /trips itself applies, run ahead of saving on a trip that is
    never added; whatever they touch is rolled back."""
    from routers import trips as t
    columns = {c.key for c in models.Trip.__table__.columns}
    values = {k: v for k, v in body.items() if k in columns}
    for k in ("booking_created_date", "scheduled_date", "assigned_date"):
        values[k] = _day(values.get(k))
    for k in ("empty_km_before", "approx_km"):
        values[k] = _num(values[k]) if not _blank(values.get(k)) else None
    trip = models.Trip(**values)
    try:
        for rule in (lambda: t._check_driver_truck_conflict(db, trip.driver_id, None), lambda: t._check_driver_truck_conflict(db, None, trip.vehicle_id),
                     lambda: t._check_custom_customer(trip), lambda: t._check_container_spec(trip), lambda: t._check_truck_fits(db, trip),
                     lambda: t._check_cargo(trip), lambda: t._check_return_link(db, trip, None), lambda: t._check_open_journey(db, trip)):
            try:
                rule()
            except HTTPException as exc:
                f.problems.append(str(exc.detail))
    finally:
        db.rollback()


def _last_trip(db, body, truck, f):
    from routers.trips import _last_trip as last_trip
    last = last_trip(db, truck.truck_id, _day(body.get("scheduled_date")))
    if last is not None:
        f.related["truck's last trip"] = f"{last.trip_id}: {last.origin or '?'} to {last.destination or '?'}, {last.status}"


# ── Trip sheet ──────────────────────────────────────────────────────────────

# Copied from the trip on a first sheet, as the form does (TripSheetDialog.tsx tripMirroredFields).
MIRRORED = {
    "booking_reference_no": "booking_reference_no", "container_number": "container_number", "container_number_1": "container_number_1",
    "container_number_2": "container_number_2", "container_type": "container_specification", "line": "shipping_line",
    "trip_type": "trip_category", "vehicle_id": "vehicle_id", "driver_id": "driver_id", "booking_date": "booking_created_date",
    "trip_scheduled_date": "scheduled_date", "from_location": "origin", "to_location": "destination", "clearing_agent": "cha_name",
    "open_load_hire_type": "open_load_hire_type", "rate_per_ton": "rate_per_ton", "hire_amount": "transport_hire_amount",
    "driver_compensation_type": "driver_compensation_type",
}
# What is written on the paper sheet: asked for on a first sheet, so nothing is left out unnoticed.
FROM_PAPER = {
    "start_km": "Start KM", "end_km": "End KM", "port_pass_expense": "Port Pass (பாஸ்)", "weight_sheet_expense": "Weight Sheet (எடை)",
    "mamol_expense": "Mamol (இறக்கு / ஏற்று மாமூல்)", "claimable_mamol_expense": "Claimable Mamol", "traffic_rto_expense": "Traffic, RTO / Police",
    "lift_on_off_expense": "Lift On / Off (லிப்டான்)", "crane_operator_expense": "Crane Operator", "parking_expense": "Parking",
    "other_expenses": "Other expenses (food, stay, personal)", "toll_charges": "Toll (டோல்)", "diesel_entries": "Diesel fills",
    "remarks": "Remarks",
}
_APP_EXPENSES = {
    "port_pass": "port_pass_expense", "weight_sheet": "weight_sheet_expense", "mamol": "mamol_expense", "traffic_rto": "traffic_rto_expense",
    "lift_on_off": "lift_on_off_expense", "crane_operator": "crane_operator_expense", "parking": "parking_expense",
    "other_food": "other_expenses", "other_stay": "other_expenses", "other_personal": "other_expenses",
}
_EXPENSES = [k for k in FROM_PAPER if k.endswith(("_expense", "_expenses", "_charges"))]
_FILL_KEYS = {"date", "odometer", "litres", "costPerLitre", "totalCost", "fuelStation", "driverFillId", "mileageReason"}
KM_VARIANCE = Decimal(15)       # percent, as the form asks


def find_trip(db: Session, given: str) -> models.Trip | None:
    """By trip ID (TRP-3051), booking reference or numeric id."""
    given = str(given).strip()
    T = models.Trip
    q = db.query(T).options(joinedload(T.closure), joinedload(T.sheet)).filter(T.deleted_at.is_(None))
    return q.filter((T.trip_id == given.upper()) | (T.booking_reference_no == given.upper())).first() \
        or (q.filter(T.id == int(given)).first() if given.isdigit() else None)


def _plain(value):
    return value.isoformat() if isinstance(value, (date, datetime)) else str(value) if isinstance(value, Decimal) else value


def sheet_from_trip(trip: models.Trip, *, first: bool) -> dict:
    """The values the form fills in by itself."""
    out = {f: _plain(getattr(trip, own)) for f, own in MIRRORED.items()}
    out["hire_amount"] = out["hire_amount"] or "0"
    c = trip.closure
    if c is not None:
        out |= {"trip_closed_date": _plain(c.created_at)[:10] if c.created_at else None, "halt_remarks": c.halt_remarks,
                "total_halt_days": (c.company_halt_days or 0) + (c.party_halt_days or 0), "halt_pay": str(_company_halt_pay(c))}
    if first:
        ref = trip.booking_reference_no or ""
        out |= {"trip_sheet_no": "TS" + ref[3:] if ref.startswith("CGI") else ref, "trip_sheet_date": today().isoformat(), "driver_pay": str(_num(trip.driver_advance_amount)),
                "trip_completed_date": _plain(c.trip_completed_date) if c is not None else None,
                "driver_advance": _plain(c.driver_advance) if c is not None else None,
                "additional_driver_advance": _plain(c.additional_driver_advance) if c is not None else None}
    return out


def _company_halt_pay(c: models.TripClosure) -> Decimal:
    """Only company-caused halt is a trip expense (frontend/src/lib/halt-pay.ts haltPayFromClosure)."""
    if c.company_halt_pay is not None:
        return _num(c.company_halt_pay)
    days, party = c.company_halt_days or 0, c.party_halt_days or 0
    return (_num(c.driver_halt_compensation) * days / (days + party)).quantize(Decimal("0.01")) if days + party else Decimal(0)


def sheet(db: Session, trip_id: int, body: dict, stored: dict | None) -> Findings:
    """Completes and checks a trip sheet. `body`: what was read or changed; `stored`: the sheet as saved, if any."""
    f = Findings()
    trip = db.query(models.Trip).options(joinedload(models.Trip.closure), joinedload(models.Trip.sheet)).filter(models.Trip.id == trip_id).first()
    if trip is None or trip.deleted_at is not None:
        f.problems.append("There is no such trip.")
        return f
    f.related = {**identity(db, trip)}
    if trip.closure is None:
        f.problems.append(f"{trip.trip_id} is {trip.status} and not closed yet. Its Close Trip comes before the trip sheet.")
        return f
    _receive(trip, f)
    own = sheet_from_trip(trip, first=stored is None)
    for name in MIRRORED:
        if name in body and not _alike(body[name], own[name]):
            f.problems.append(f"{name}: the booking says {own[name] or 'nothing'}, not {body[name] or 'nothing'}. Is this the right trip? "
                              "If the booking is wrong, change the booking first.")
    if stored is None:
        f.filled = {k: v for k, v in own.items() if k in MIRRORED or k not in body}
    elif apart := [k for k in MIRRORED if k not in body and not _alike(stored.get(k), own[k])]:
        # The page copies these again on every save. Here a correction changes only what was asked.
        f.warnings.append("The saved sheet differs from the booking, and stays so unless you send these: "
                          + "; ".join(f"{k} is {stored.get(k) or 'empty'}, the booking says {own[k] or 'nothing'}" for k in apart) + ".")
    if stored is None and (unsaid := [k for k in FROM_PAPER if k not in body]):
        f.problems.append(f"Say what the trip sheet shows for each of these, and send null for what is blank or can't be read: {', '.join(unsaid)}.")
    now = {**(stored or {}), **f.filled, **body}

    if {"driver_advance", "additional_driver_advance"} & set(body) or stored is None:
        if "driver_advance_amount" not in body:
            base = trip.initial_disbursed_advance if _num(trip.initial_disbursed_advance) else now.get("driver_advance")
            f.filled["driver_advance_amount"] = str(_num(base) + _num(now.get("additional_driver_advance")))
    if "major_repairs" in body:
        f.problems.append("Repairs aren't entered on the trip sheet any more: use Truck Maintenance (POST /maintenance-requests/trips/{trip_id}/in-trip-fix).")
    negative = [k for k in (*_EXPENSES, "start_km", "end_km", "driver_pay") if _num(body.get(k)) < 0]
    if negative:
        f.problems.append(f"Can't be negative: {', '.join(negative)}.")
    _diesel(body, f)
    if stored is None or {"start_km", "end_km"} & set(body):
        _km(db, trip, now, stored is None, f)
    _against_the_app(db, trip, body, f)
    return f


def _alike(x, y) -> bool:
    if _blank(x) or _blank(y):
        return _blank(x) and _blank(y)
    try:
        return Decimal(str(x)) == Decimal(str(y))
    except InvalidOperation:
        return " ".join(str(x).upper().split()) == " ".join(str(y).upper().split())


def _diesel(body, f):
    fills = body.get("diesel_entries")
    if not fills:
        return
    done = []
    for i, e in enumerate(fills, 1):
        if not isinstance(e, dict) or set(e) - _FILL_KEYS:
            f.problems.append(f"Diesel fill {i}: use only {', '.join(sorted(_FILL_KEYS))}.")
            return
        litres, rate, total = _num(e.get("litres")), _num(e.get("costPerLitre")), _num(e.get("totalCost"))
        if litres <= 0:
            f.problems.append(f"Diesel fill {i} has no litres, so it wouldn't be saved.")
        elif not rate and total:
            rate = (total / litres).quantize(Decimal("0.01"))
        elif rate and not total:
            total = (litres * rate).quantize(Decimal("0.01"))
        elif rate and abs(litres * rate - total) > 5:
            f.warnings.append(f"Diesel fill {i}: {litres} L x ₹{rate} is {_money(litres * rate)}, but the total says {_money(total)}.")
        if litres > 0 and not total:
            f.warnings.append(f"Diesel fill {i} has no price: it would go to Fuel History at ₹0.")
        if _blank(e.get("odometer")):
            f.warnings.append(f"Diesel fill {i} has no odometer reading; End KM would be used.")
        # Text, as the form sends them.
        done.append({**{k: str(v) for k, v in e.items() if not _blank(v)}, "litres": str(litres), "costPerLitre": str(rate), "totalCost": str(total)})
    body["diesel_entries"] = done


def _km(db, trip, now, first, f):
    import journey
    if journey.km_on_head(db, trip):
        f.warnings.append("This Return Load's km are on its Outstation trip's sheet; its own km are left out.")
        return
    start, end = _num(now.get("start_km")), _num(now.get("end_km"))
    if start and end and end <= start:
        f.problems.append(f"End KM ({end}) must be more than Start KM ({start}).")
    found = trip_km.check(db, trip, trip.vehicle_id, trip.scheduled_date, start or None, end or None)
    f.warnings += [w["message"] for w in found["warnings"]]
    if first and found["missing"] and _blank(now.get("skip_reason")):
        f.problems.append(trip_km.missing_message(found["missing"]) + " To save anyway, give the Admin's reason in skip_reason.")
    exp = found["expected"] or {}
    if exp.get("km") and exp.get("sure") and not exp.get("pending") and end > start > 0 and _blank(now.get("km_variance_remark")):
        off = abs(end - start - _num(exp["km"])) / _num(exp["km"]) * 100
        if off > KM_VARIANCE:
            f.problems.append(f"The trip ran {end - start} km but about {exp['km']} km is expected ({exp.get('detail')}), {off:.0f}% off. "
                              "Check the readings, or give the Admin's reason in km_variance_remark.")


def app_figures(db: Session, trip: models.Trip) -> dict:
    """What the driver entered in the app for this trip."""
    from routers.trips import _driver_end_reading, _driver_start_reading, get_driver_expenses
    start, end, paper = _driver_start_reading(db, trip.id), _driver_end_reading(db, trip.id, "end"), _driver_end_reading(db, trip.id, "sheet")
    spent: dict[str, int] = {}
    for kind, amount in get_driver_expenses(trip.id, db)["totals"].items():
        if kind in _APP_EXPENSES:
            spent[_APP_EXPENSES[kind]] = spent.get(_APP_EXPENSES[kind], 0) + amount
    D = models.DriverFuelFill
    fills = db.query(D).filter(D.trip_id == trip.id, D.fluid == "DIESEL", D.dismissed_at.is_(None), D.fuel_log_id.is_(None)).all()
    return {"start_km": start.km if start else None, "end_km": end.km if end else None, "expenses": spent,
            "diesel_fills": [{"driverFillId": x.id, "odometer": x.odometer, "litres": _plain(x.litres), "costPerLitre": _plain(x.rate),
                              "totalCost": _plain(x.amount), "date": _plain(x.created_at)[:10]} for x in fills],
            "pictures_sent": [name for name, r in (("sheet", paper), ("start", start), ("end", end)) if r is not None and r.photo_size]}


def _against_the_app(db, trip, body, f):
    app = app_figures(db, trip)
    for name, theirs in (("start_km", app["start_km"]), ("end_km", app["end_km"]), *app["expenses"].items()):
        if theirs is not None and name in body and _num(body[name]) != _num(theirs):
            f.warnings.append(f"{FROM_PAPER[name]}: the driver's app says {theirs}, this says {body[name] or 0}.")
    if app["diesel_fills"] and "diesel_entries" in body and not any(isinstance(e, dict) and e.get("driverFillId") for e in body["diesel_entries"] or []):
        f.warnings.append("The driver sent diesel fills in the app. If one is the same fill, send its driverFillId, so it isn't counted twice.")


def identity(db: Session, trip: models.Trip) -> dict:
    """What the paper sheet should also say."""
    reg = db.query(models.Truck.registration_number).filter(models.Truck.truck_id == trip.vehicle_id).scalar()
    driver = db.query(models.Driver.name).filter(models.Driver.driver_id == trip.driver_id).scalar()
    customer = db.query(models.Customer.name).filter(models.Customer.id == trip.customer_id).scalar() if trip.customer_id else trip.custom_customer_name
    return {"id": trip.id, "trip_id": trip.trip_id, "booking_reference_no": trip.booking_reference_no, "status": trip.status, "customer": customer,
            "truck": reg or trip.vehicle_id, "driver": driver or trip.driver_id, "scheduled_date": _plain(trip.scheduled_date),
            "origin": trip.origin, "destination": trip.destination, "container_specification": trip.container_specification,
            "containers": [n for n in (trip.container_number, trip.container_number_1, trip.container_number_2) if n]}


def sheet_defaults(db: Session) -> dict:
    """Expenses an Admin marked to be filled in by themselves."""
    row = db.query(models.TripExpenseRate).first()
    return {k: _plain(getattr(row, k)) for k in _EXPENSES if row is not None and getattr(row, f"{k}_auto", False) and _num(getattr(row, k)) > 0}
