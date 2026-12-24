"""Whose turn is it? Suggests the driver and truck for a trip, so that batta is shared fairly.

The batta of a trip is set by its route, so a driver's pay depends on which routes they are
given. Each free driver is compared with drivers of the same branch and truck size, on batta
per available day over the last 30 days:
  a well-paid trip  -> the free driver furthest below that average
  a low-paid trip   -> the free driver furthest above it
"Well-paid" is at or above the average batta of a trip in that branch and truck size.

Reads only. The Admin decides; a booking that skips the turn is pointed out, not refused."""
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Literal

from pydantic import Field
from sqlalchemy import func
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

import models
from database import SessionLocal
from mcp_server.erp import Erp, ErpError
from mcp_server.tools import Args, tool

WINDOW_DAYS = 30
SETTLED_DAYS = 7            # with fewer available days a driver counts as average: one trip would swing the figure
SHOWN = 5
PLACEHOLDER = "ACTING DRIVER"     # a driver record that stands for "whoever is acting", not a person
OFF = ("Absent", "On Leave", "Leave", "On Workshop")

Container = Literal["20 FT CONTAINER", "40 FT CONTAINER", "2 X 20 FEET CONTAINERS", "OPEN LOAD CARGO"]


@dataclass
class Pair:
    """A truck with the driver assigned to it."""
    driver_id: str
    driver: str
    truck_id: str
    truck: str
    size: str                       # "20 FT" or "40 FT"
    branch: str
    earned: float = 0
    trips: int = 0
    well_paid: int = 0
    days: int = WINDOW_DAYS
    average: float = 0              # batta per available day of its branch and size
    busy: list[str] = field(default_factory=list)

    @property
    def per_day(self) -> float:
        return self.earned / self.days if self.days else 0

    @property
    def level(self) -> float:
        """1 = the average of its group; below 1 has earned less than their share."""
        return self.per_day / self.average if self.average and self.days >= SETTLED_DAYS else 1.0


@dataclass
class Turns:
    ranked: list[Pair]              # free pairs, whose turn it is first
    away: list[Pair]                # fit the trip but aren't free
    batta: float | None
    usual: float                    # average batta of a trip in this branch and size
    batta_from: str = ""

    @property
    def low_paid(self) -> bool:
        return self.batta is not None and self.batta < self.usual


def _rupees(value: float) -> str:
    whole = f"{round(value):d}"
    head, tail = whole[:-3], whole[-3:]
    while len(head) > 2:
        head, tail = head[:-2], f"{head[-2:]},{tail}"
    return f"₹{head},{tail}" if head else f"₹{tail}"


def _size(truck_type: str | None) -> str:
    return "20 FT" if (truck_type or "").strip().startswith("20") else "40 FT"


def _pairs(db: Session, runs: date) -> list[Pair]:
    """Every truck of Our Fleet with its driver, what they earned in the window and why they aren't free."""
    from routers.trips import ACTIVE_STATUSES
    T, D, K, A = models.Trip, models.Driver, models.Truck, models.DriverAssignment
    since = runs - timedelta(days=WINDOW_DAYS)
    rows = db.query(D.driver_id, D.name, D.id, D.license_expiry_date, D.date_of_joining, K.truck_id, K.registration_number, K.truck_type,
                    K.branch_registered_to, K.fc_expiry_date, K.insurance_expiry_date).join(A, A.driver_id == D.driver_id).join(
                    K, K.truck_id == A.vehicle_id).filter(D.deleted_at.is_(None), K.deleted_at.is_(None)).all()

    earned = defaultdict(list)
    batta = func.coalesce(T.driver_advance_amount, models.TripSheet.driver_pay, 0)
    for driver_id, amount in db.query(T.driver_id, batta).outerjoin(models.TripSheet, models.TripSheet.trip_id == T.id).filter(
            T.deleted_at.is_(None), T.status != "Cancelled", T.scheduled_date >= since, T.scheduled_date < runs):
        earned[driver_id].append(float(amount))
    H = models.DriverAttendance
    off = dict(db.query(H.driver_id, func.count(H.id)).filter(H.date >= since, H.date < runs, H.status.in_(OFF)).group_by(H.driver_id).all())
    marked = dict(db.query(H.driver_id, H.status).filter(H.date == runs, H.status.in_(OFF)).all())
    L = models.LeaveRequest
    leave = {i for (i,) in db.query(L.applicant_id).filter(L.category == "Driver", L.status == "Approved", L.from_date <= runs, L.to_date >= runs)}
    by_driver, by_truck = {}, {}
    for code, driver_id, vehicle_id in db.query(T.trip_id, T.driver_id, T.vehicle_id).filter(T.status.in_(ACTIVE_STATUSES), T.deleted_at.is_(None)):
        by_driver[driver_id] = by_truck[vehicle_id] = code

    out = []
    for r in rows:
        there = max(since, r.date_of_joining or since)
        p = Pair(r.driver_id, r.name, r.truck_id, r.registration_number or r.truck_id, _size(r.truck_type), r.branch_registered_to or "no branch")
        p.earned, p.trips = sum(earned[r.driver_id]), len(earned[r.driver_id])
        p.days = max(0, (runs - there).days - off.get(r.driver_id, 0))
        if code := by_driver.get(r.driver_id) or by_truck.get(r.truck_id):
            p.busy.append(f"on trip {code}")
        if r.id in leave or r.driver_id in marked:
            p.busy.append(f"marked {marked[r.driver_id]}" if r.driver_id in marked else "on approved leave")
        for what, until in (("driver's licence", r.license_expiry_date), ("truck's FC", r.fc_expiry_date), ("truck's insurance", r.insurance_expiry_date)):
            if until and until < runs:
                p.busy.append(f"{what} expired on {until}")
        out.append(p)
    groups = defaultdict(list)
    for p in out:
        if p.driver.strip().upper() == PLACEHOLDER:
            p.busy.append("this truck has no named driver: assign one first")
            continue
        groups[p.branch, p.size].append(p)
    for group in groups.values():
        days, trips = sum(p.days for p in group), sum(p.trips for p in group)
        usual = sum(p.earned for p in group) / trips if trips else 0
        for p in group:
            p.average = sum(q.earned for q in group) / days if days else 0
            p.well_paid = sum(1 for amount in earned[p.driver_id] if usual and amount >= usual)
    return out


def _usual_batta(db: Session, route: int | None) -> float | None:
    """What the last trips on this saved route paid."""
    T = models.Trip
    if not route:
        return None
    paid = [float(a) for (a,) in db.query(T.driver_advance_amount).filter(T.customer_destination_id == route, T.deleted_at.is_(None), T.status != "Cancelled",
                                                                           T.driver_advance_amount > 0).order_by(T.id.desc()).limit(5)]
    return sorted(paid)[len(paid) // 2] if paid else None


def turns(db: Session, runs: date, container: str | None, branch: str, batta: float | None, route: int | None = None) -> Turns:
    from routers.trips import TOO_BIG_FOR_20FT
    fits = [p for p in _pairs(db, runs) if p.branch.strip().upper() == branch.strip().upper()]
    if container in TOO_BIG_FOR_20FT:
        fits = [p for p in fits if p.size == "40 FT"]
    elif container == "20 FT CONTAINER" and any(p.size == "20 FT" and not p.busy for p in fits):
        fits = [p for p in fits if p.size == "20 FT"]           # keep the 40 FT trucks for what only they carry
    said = "given"
    if not batta:
        batta, said = _usual_batta(db, route), "the last trips on this route"
    trips = sum(p.trips for p in fits)
    out = Turns([], [p for p in fits if p.busy], batta or None, sum(p.earned for p in fits) / trips if trips else 0, said if batta else "")
    out.ranked = sorted((p for p in fits if not p.busy), key=lambda p: (-p.level if out.low_paid else p.level, p.trips, p.driver_id))
    return out


def reason(p: Pair, t: Turns) -> str:
    """Why this driver stands where they do, in words the Admin can repeat."""
    if p.days < SETTLED_DAYS:
        return f"Only {p.days} available days so far, so counted as average until {SETTLED_DAYS}."
    gap = round(abs(1 - p.level) * 100)
    against = "the same as" if gap == 0 else f"{gap}% {'below' if p.level < 1 else 'above'}"
    text = (f"Earned {_rupees(p.earned)} batta in {p.days} available days ({_rupees(p.per_day)} a day), {against} the average of "
            f"{p.branch} {p.size} drivers ({_rupees(p.average)} a day). {p.well_paid} of {p.trips} trips were well paid.")
    if t.batta is None or gap == 0:
        return text
    if t.low_paid:
        return text + (" Has had more than their share, so a low-paid trip is due." if p.level > 1 else " Has had less than their share, so better kept for a well-paid trip.")
    return text + (" Is due a well-paid trip." if p.level < 1 else " Has already had more than their share.")


# ── The tool ────────────────────────────────────────────────────────────────

class SuggestArgs(Args):
    scheduled_date: date = Field(description="The day the trip runs.")
    container_specification: Container = Field(description="Decides which trucks can carry it.")
    branch: str | None = Field(None, max_length=200, description="The branch whose truck should go, e.g. TUTICORIN. Ask the Admin if it isn't clear where the trip starts.")
    batta: float | None = Field(None, ge=0, le=1_000_000, description="The driver batta of this trip in rupees, if known.")
    customer_destination_id: int | None = Field(None, description="The customer's saved route: its usual batta is used when `batta` isn't known.")


@tool("Suggest a driver and truck", SuggestArgs)
async def suggest_driver(erp: Erp, args: SuggestArgs) -> dict:
    """Whose turn is it? Suggests the driver and truck for a trip, with the reason for each. Use it for every booking before a driver and truck
    are chosen. Only free pairs are suggested, ranked so that batta is shared fairly between drivers of the same branch and truck size."""
    return await run_in_threadpool(_suggest, args)


def _suggest(args: SuggestArgs) -> dict:
    with SessionLocal() as db:
        known = [n for (n,) in db.query(models.Branch.name).order_by(models.Branch.name)]
        branch = next((n for n in known if n.strip().upper() == (args.branch or "").strip().upper()), None)
        if branch is None:
            raise ErpError(f"Which branch's truck should go? Ask the Admin: {', '.join(known)}.")
        t = turns(db, args.scheduled_date, args.container_specification, branch, args.batta, args.customer_destination_id)
        return {
            "trip": {"scheduled_date": args.scheduled_date, "container_specification": args.container_specification, "branch": branch, "batta": t.batta,
                     "batta_from": t.batta_from or "not known: treated as a well-paid trip",
                     "average_batta_of_a_trip": round(t.usual), "counts_as": "low-paid" if t.low_paid else "well-paid"},
            "suggestions": [{"turn": i, "driver": p.driver, "driver_id": p.driver_id, "truck": p.truck, "vehicle_id": p.truck_id, "truck_size": p.size,
                             "reason": reason(p, t), "last_trip": _last(db, p)} for i, p in enumerate(t.ranked[:SHOWN], 1)],
            "free_in_all": len(t.ranked),
            "not_free": [{"driver": p.driver, "truck": p.truck, "why": ", ".join(p.busy)} for p in t.away],
            "how": f"Batta per available day over the {WINDOW_DAYS} days before the trip, without days marked leave, absent or workshop. It doesn't know of a "
                   "driver's own wishes, a customer's request or where the truck is now: last_trip shows where it went last.",
        }


def _last(db: Session, p: Pair) -> str | None:
    T = models.Trip
    row = db.query(T.trip_id, T.scheduled_date, T.origin, T.destination).filter(T.vehicle_id == p.truck_id, T.deleted_at.is_(None), T.status != "Cancelled").order_by(
        T.scheduled_date.desc(), T.id.desc()).first()
    return f"{row.trip_id} on {row.scheduled_date}: {row.origin or '?'} to {row.destination or '?'}" if row else None


# ── In a booking ────────────────────────────────────────────────────────────

def check(db: Session, body: dict, runs: date | None) -> tuple[str | None, str | None]:
    """(whose turn it is, a warning if the booking skips them)."""
    K = models.Truck
    branch = db.query(K.branch_registered_to).filter(K.truck_id == body.get("vehicle_id")).scalar()
    if not branch or not runs:
        return None, None
    try:
        batta = float(body.get("driver_advance_amount") or 0)
    except (TypeError, ValueError):
        batta = 0
    t = turns(db, runs, body.get("container_specification"), branch, batta, body.get("customer_destination_id"))
    if not t.ranked:
        return None, None
    first = t.ranked[0]
    line = f"{first.driver} ({first.driver_id}) with {first.truck}"
    chosen = next((p for p in t.ranked if p.driver_id == body.get("driver_id")), None)
    if chosen is first:
        return f"{line}: this booking follows the turn", None
    # Nobody is passed over when the two stand level.
    if chosen and abs(chosen.level - first.level) < 0.05:
        return f"{line}, level with the chosen driver", None
    own = f" The chosen driver, {chosen.driver}: {reason(chosen, t)}" if chosen else ""
    return line, f"By turn this trip goes to {line}. {reason(first, t)}{own} Tell the Admin; they may still choose."
