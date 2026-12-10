"""Overview → Quick Summary (2026-12-10): the company at a glance for the owner.

For every department: the last thing that happened (what, which record, who,
when), a few "right now" figures, and whether it has gone quiet. Everything is
read from the department's own tables (the same ones its pages use); "who" comes
from the record itself where it keeps a name, else from Staff Work
(work_items), which logs every save with its person and record.

Nothing here is estimated or made up: a line with no record says so.

Times: the database keeps UTC (naive). They go out as ISO with "Z"; the page
shows them in the viewer's clock. "Today" is India's day.
"""
import logging
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_
from sqlalchemy.orm import Session, load_only

import models

log = logging.getLogger("canaan.app")
IST = ZoneInfo("Asia/Kolkata")

CURRENT_TRIP = ("Started", "Loaded", "On-Transit", "Reached", "Unloaded")
# The Driver Attendance page's own working statuses (its summary tiles).
AT_WORK_DRIVER = ("On Trip", "On Halt", "On Workshop")
IN_TRIP = "IN-TRIP REPAIR"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _today() -> date:
    return datetime.now(IST).date()


def _day_start_utc(day: date) -> datetime:
    return datetime(day.year, day.month, day.day, tzinfo=IST).astimezone(timezone.utc).replace(tzinfo=None)


def _iso(dt) -> str | None:
    if dt is None:
        return None
    if isinstance(dt, datetime):
        if dt.tzinfo is not None:
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt.isoformat(timespec="seconds") + "Z"
    return dt.isoformat()


def _money(v) -> str:
    v = float(v or 0)
    s = f"{abs(v):,.0f}"
    if abs(v) >= 1000:   # Indian grouping: 12,34,567
        head, tail = f"{abs(int(round(v)))}"[:-3], f"{abs(int(round(v)))}"[-3:]
        parts = []
        while len(head) > 2:
            parts.insert(0, head[-2:])
            head = head[:-2]
        if head:
            parts.insert(0, head)
        s = ",".join(parts + [tail])
    return ("-₹" if v < 0 else "₹") + s


def _num(v, unit: str = "") -> str:
    v = float(v or 0)
    text = f"{v:,.0f}" if v == int(v) else f"{v:,.1f}"
    return f"{text} {unit}".strip()


def _sundays_between(a: datetime, b: datetime) -> int:
    """India-time Sundays from a to b: the office is shut, so they don't count towards quiet."""
    da = a.replace(tzinfo=timezone.utc).astimezone(IST).date()
    db_ = b.replace(tzinfo=timezone.utc).astimezone(IST).date()
    n, d = 0, da
    while d < db_ and n < 60:
        d += timedelta(days=1)
        if d.weekday() == 6:
            n += 1
    return n


def _row(label: str, at, *, record: str | None = None, text: str | None = None, by: str | None = None,
         href: str | None = None, quiet_hours: int | None = None, now: datetime, upcoming: bool = False) -> dict:
    """One "Last …" line. `at` is a UTC datetime (or a date for upcoming /
    date-only things). quiet_hours: how long this normally goes without
    happening; longer than that (Sundays not counted) marks it quiet."""
    quiet = False
    if at is not None and quiet_hours and not upcoming:
        when = at if isinstance(at, datetime) else datetime(at.year, at.month, at.day)
        allowance = timedelta(hours=quiet_hours + 24 * _sundays_between(when, now))
        quiet = now - when > allowance
    return {"label": label, "at": _iso(at), "date_only": at is not None and not isinstance(at, datetime),
            "record": record, "text": text, "by": by or None, "href": href, "quiet": quiet,
            "quiet_hours": quiet_hours, "upcoming": upcoming, "empty": at is None}


def _who(db: Session, works: tuple[str, ...], record: str | None = None, near: datetime | None = None) -> str | None:
    """The person Staff Work logged for this work at the record's time (the save
    is logged a moment after). Strict: a name only when exactly one person did
    that work (on that record) in the window, never a guess between two."""
    W = models.WorkItem
    q = db.query(W.user_name).filter(W.work.in_(works))
    if record:
        q = q.filter(W.record == record)
    if near is not None:
        q = q.filter(W.created_at >= near - timedelta(minutes=2), W.created_at <= near + timedelta(minutes=10))
    names = {n for (n,) in q.distinct().limit(3).all() if n}
    return names.pop() if len(names) == 1 else None


def _last_work(db: Session, works: tuple[str, ...]):
    W = models.WorkItem
    return db.query(W).filter(W.work.in_(works)).order_by(W.created_at.desc()).first()


def _regs(db: Session) -> dict:
    """Registration by Truck.id (fuel, maintenance, tyres, documents) AND by the
    truck's code (trips and sheets keep Truck.truck_id, e.g. CGI-T0020)."""
    out = {}
    for tid, code, reg in db.query(models.Truck.id, models.Truck.truck_id, models.Truck.registration_number).all():
        out[tid] = reg
        if code:
            out[code] = reg
    return out


def _route(t) -> str:
    a, b = (t.origin or "").strip(), (t.destination or "").strip()
    return f"{a} → {b}" if a or b else ""


def _trip_text(t, regs: dict) -> str:
    bits = [t.customer.name if t.customer else None, _route(t), regs.get(t.vehicle_id)]
    return " · ".join(b for b in bits if b)


def _stat(label: str, value, href: str | None = None, tone: str | None = None, hint: str | None = None) -> dict:
    return {"label": label, "value": value, "href": href, "tone": tone, "hint": hint}


# ---------------------------------------------------------------------------
# Departments
# ---------------------------------------------------------------------------

def _trips(db: Session, now: datetime, today: date, regs: dict) -> dict:
    T = models.Trip
    live = db.query(T).filter(T.deleted_at.is_(None))
    rows = []
    t = live.order_by(T.created_at.desc(), T.id.desc()).first()
    rows.append(_row("Last trip booked", t.created_at if t else None, record=t and t.trip_id,
                     text=t and _trip_text(t, regs), by=t and _who(db, ("Trip booked",), t.trip_id, t.created_at),
                     href="/trips/assign", quiet_hours=24, now=now))
    w = _last_work(db, ("Trip status updated",))
    wt = w and w.record and live.filter(T.trip_id == w.record).first()
    rows.append(_row("Last trip status update", w.created_at if w else None, record=w and w.record,
                     text=(f"Now {wt.status} · {_route(wt)}" if wt else None), by=w and w.user_name,
                     href="/trips/current", quiet_hours=24, now=now))
    C = models.TripClosure
    c = (db.query(C).join(T, T.id == C.trip_id).filter(T.deleted_at.is_(None))
         .order_by(C.created_at.desc(), C.id.desc()).first())
    rows.append(_row("Last trip completed", c.created_at if c else None, record=c and c.trip.trip_id,
                     text=c and _trip_text(c.trip, regs), by=c and _who(db, ("Booking sheet completed",), c.trip.trip_id, c.created_at),
                     href="/trips/completed", quiet_hours=48, now=now))
    on_road = live.filter(T.status.in_(CURRENT_TRIP)).count()
    waiting = live.filter(T.status == "Assigned").count()
    scheduled = live.filter(T.scheduled_date == today, T.status != "Cancelled").count()
    return {"key": "trips", "title": "Trips", "href": "/trips/current", "rows": rows, "now": [
        _stat("Trips on the road", on_road, "/trips/current"),
        _stat("Assigned, not started", waiting, "/trips/available"),
        _stat("Scheduled today", scheduled, "/trips/assign"),
    ]}


def _sheets(db: Session, now: datetime, today: date, regs: dict) -> dict:
    T, S = models.Trip, models.TripSheet
    live = db.query(T).filter(T.deleted_at.is_(None))
    rows = []
    t = live.filter(T.trip_sheet_collected_at.isnot(None)).order_by(T.trip_sheet_collected_at.desc()).first()
    rows.append(_row("Last sheet collected", t.trip_sheet_collected_at if t else None, record=t and t.trip_id,
                     text=t and _trip_text(t, regs), by=t and t.trip_sheet_collected_by,
                     href="/trips/sheet-collection", quiet_hours=48, now=now))
    t = live.filter(T.trip_sheet_received_at.isnot(None)).order_by(T.trip_sheet_received_at.desc()).first()
    rows.append(_row("Last sheet received", t.trip_sheet_received_at if t else None, record=t and t.trip_id,
                     text=t and _trip_text(t, regs), by=t and t.trip_sheet_received_by,
                     href="/trips/sheet-collection", quiet_hours=48, now=now))
    s = (db.query(S).join(T, T.id == S.trip_id).filter(T.deleted_at.is_(None))
         .order_by(S.created_at.desc(), S.id.desc()).first())
    km = s and s.total_km
    rows.append(_row("Last sheet entered", s.created_at if s else None, record=s and s.trip.trip_id,
                     text=s and " · ".join(x for x in (_route(s.trip), f"{_num(km)} km" if km else None) if x),
                     by=s and _who(db, ("Trip sheet entered",), s.trip.trip_id, s.created_at),
                     href="/trips/reconciliation", quiet_hours=48, now=now))
    from routers.dashboard import awaiting_sheet_query
    awaiting = awaiting_sheet_query(db).with_entities(func.count(T.id)).scalar() or 0
    # Sheet Collection's own "Pending" (lib/trip-stage awaitingCollection): completed,
    # booking sheet done, not delivered and no trip sheet entered yet.
    no_sheet = live.filter(T.status == "Completed", T.closure.has(), ~T.sheet.has())
    with_driver = no_sheet.filter(T.trip_sheet_collected.is_(False)).with_entities(func.count(T.id)).scalar() or 0
    not_received = (no_sheet.filter(T.trip_sheet_collected.is_(True), T.trip_sheet_received.is_(False))
                    .with_entities(func.count(T.id)).scalar() or 0)
    return {"key": "sheets", "title": "Trip Sheets", "href": "/trips/sheet-collection", "rows": rows, "now": [
        _stat("Completed, sheet not entered", awaiting, "/trips/reconciliation", "warn" if awaiting else None),
        _stat("Sheets still to be delivered", with_driver, "/trips/sheet-collection", "warn" if with_driver else None),
        _stat("Delivered, not received yet", not_received, "/trips/sheet-collection"),
    ]}


def _accounts(db: Session, now: datetime, today: date, regs: dict) -> dict:
    I, T = models.TripInvoice, models.Trip
    rows = []
    inv = (db.query(I).join(T, T.id == I.trip_id).filter(T.deleted_at.is_(None))
           .order_by(I.created_at.desc(), I.id.desc()).first())
    by = None
    if inv:
        by = (_who(db, ("Invoice generated",), inv.trip.trip_id, inv.created_at)
              or _who(db, ("Combined invoice generated",), None, inv.created_at))
    rows.append(_row("Last invoice", inv.created_at if inv else None, record=inv and inv.invoice_no,
                     text=inv and " · ".join(x for x in (inv.trip.trip_id, inv.trip.customer.name if inv.trip.customer else None,
                                                          "combined" if inv.is_combined else None) if x),
                     by=by, href="/trips/verification", quiet_hours=72, now=now))
    w = _last_work(db, ("Trip verified",))
    E = models.TripEditEvent
    e = db.query(E).filter(E.event == "Verification Confirmed").order_by(E.created_at.desc()).first()
    if e and (not w or e.created_at > w.created_at):
        code = db.query(T.trip_id).filter(T.id == e.trip_id).scalar()
        rows.append(_row("Last trip verified", e.created_at, record=code, by=e.actor_name, href="/trips/verification",
                         quiet_hours=72, now=now))
    else:
        rows.append(_row("Last trip verified", w.created_at if w else None, record=w and w.record, by=w and w.user_name,
                         href="/trips/verification", quiet_hours=72, now=now))
    P = models.CompensationTransaction
    p = db.query(P).order_by(P.created_at.desc(), P.id.desc()).first()
    rows.append(_row("Last payment recorded", p.created_at if p else None, record=p and p.trip_number,
                     text=p and f"{p.person_name} · {p.type} · {_money(p.amount)}",
                     by=p and _who(db, ("Driver payment recorded", "Staff payment recorded"), None, p.created_at),
                     href="/finance/driver-compensation" if p and p.person_type == "driver" else "/finance/staff-compensation",
                     quiet_hours=168, now=now))
    # Coming up: the next EMI auto-debit and the next recurring payment.
    nxt = None
    for e in db.query(models.EmiRecord).filter(models.EmiRecord.auto_debit_date.isnot(None)):
        day = e.auto_debit_date.day
        for months in range(0, 2):
            y, m = today.year + (today.month - 1 + months) // 12, (today.month - 1 + months) % 12 + 1
            try:
                d = date(y, m, day)
            except ValueError:   # 31st in a short month: the last day
                d = (date(y, m % 12 + 1, 1) if m < 12 else date(y + 1, 1, 1)) - timedelta(days=1)
            if d >= today and (not e.emi_start_date or e.emi_start_date <= d) and (not e.emi_end_date or e.emi_end_date >= d):
                if nxt is None or d < nxt[0]:
                    nxt = (d, e)
                break
    rows.append(_row("Next EMI debit", nxt[0] if nxt else None, record=nxt and (nxt[1].truck_registration or nxt[1].emi_name),
                     text=nxt and f"{_money(nxt[1].emi_amount)} · {nxt[1].bank_name or ''}".rstrip(" ·"),
                     href="/finance/emi-tracking", upcoming=True, now=now))
    R = models.RecurringPayment
    r = (db.query(R).filter(R.status == "Active", R.next_due_date.isnot(None))
         .order_by(R.next_due_date).first())
    rows.append(_row("Next recurring payment", r.next_due_date if r else None, record=r and r.title,
                     text=r and f"{_money(r.amount)} · {r.frequency}" + (" · overdue" if r.next_due_date < today else ""),
                     href="/finance/emi-tracking", upcoming=True, now=now))
    from routers.dashboard import pending_invoice_query
    waiting = pending_invoice_query(db).with_entities(func.count(T.id)).scalar() or 0
    month_start = _day_start_utc(today.replace(day=1))
    month_invoices = db.query(func.count(func.distinct(I.invoice_no))).filter(I.created_at >= month_start).scalar() or 0
    return {"key": "accounts", "title": "Accounts", "href": "/trips/verification", "rows": rows, "now": [
        _stat("Waiting to be invoiced", waiting, "/trips/verification", "warn" if waiting else None),
        _stat("Invoices this month", month_invoices, "/trips/verification"),
    ]}


def _fuel(db: Session, now: datetime, today: date, regs: dict) -> dict:
    F, A = models.FuelLog, models.AdBlueLog
    rows = []
    f = db.query(F).order_by(F.created_at.desc(), F.id.desc()).first()
    if f:
        bits = [_num(f.litres, "L"), f.fuel_station,
                f"{float(f.mileage):.2f} km/L" if f.mileage else None]
        text = " · ".join(b for b in bits if b)
    rows.append(_row("Last diesel fill", f.created_at if f else None, record=f and regs.get(f.truck_id),
                     text=f and text, by=f and f.entered_by_name, href="/maintenance/fuel-history", quiet_hours=24, now=now))
    a = db.query(A).order_by(A.created_at.desc(), A.id.desc()).first()
    rows.append(_row("Last AdBlue fill", a.created_at if a else None, record=a and regs.get(a.truck_id),
                     text=a and " · ".join(b for b in (_num(a.litres, "L"), a.supplier) if b), by=a and a.entered_by_name,
                     href="/admin/adblue", quiet_hours=24 * 14, now=now))
    first = today.replace(day=1)
    litres, cost = db.query(func.coalesce(func.sum(F.litres), 0), func.coalesce(func.sum(F.total_cost), 0)).filter(F.date >= first).one()
    flagged = db.query(func.count(F.id)).filter(F.date >= first, F.mileage_flag.in_(("check", "alert"))).scalar() or 0
    return {"key": "fuel", "title": "Fuel", "href": "/maintenance/fuel-history", "rows": rows, "now": [
        _stat("Diesel this month", _num(litres, "L"), "/maintenance/fuel-history", hint=_money(cost)),
        _stat("Fills flagged by the mileage check", flagged, "/maintenance/fuel-history", "warn" if flagged else None),
    ]}


def _maintenance(db: Session, now: datetime, today: date, regs: dict) -> dict:
    J, L, R = models.MaintenanceJob, models.MaintenanceJobLog, models.MaintenanceRequest
    live = db.query(J).filter(J.deleted_at.is_(None))

    def code(j) -> str:
        return f"MNT-{(j.code_no or j.id):04d}"

    def text(j) -> str:
        return " · ".join(b for b in (regs.get(j.truck_id), j.maintenance_type) if b)

    rows = []
    j = live.order_by(J.created_at.desc(), J.id.desc()).first()
    rows.append(_row("Last record opened", j.created_at if j else None, record=j and code(j), text=j and text(j),
                     by=j and j.created_by, href="/maintenance/assign", quiet_hours=24 * 7, now=now))
    j = live.filter(J.closed_at.isnot(None)).order_by(J.closed_at.desc()).first()
    rows.append(_row("Last work closed", j.closed_at if j else None, record=j and code(j), text=j and text(j),
                     by=j and j.closed_by, href="/maintenance/resolved", quiet_hours=24 * 7, now=now))
    active = live.filter(J.status == "Active").all()
    n = (db.query(L).join(J, J.id == L.job_id).filter(J.deleted_at.is_(None))
         .order_by(L.written_at.desc(), L.id.desc()).first())
    rows.append(_row("Last daily note", n.written_at if n else None, record=n and code(n.job), text=n and text(n.job),
                     by=n and n.written_by, href="/maintenance/active",
                     quiet_hours=30 if active else None, now=now))
    r = (db.query(R).filter(R.decided_at.isnot(None), R.status == "Approved")
         .order_by(R.decided_at.desc()).first())
    rows.append(_row("Last repair approved", r.decided_at if r else None, record=r and regs.get(r.truck_id),
                     text=r and ("In-trip repair" if r.kind == "IN-TRIP REPAIR" else "Repair"), by=r and r.decided_by_name,
                     href="/attendance/maintenance-approvals", quiet_hours=None, now=now))
    resolved = live.filter(J.status == "Resolved").options(load_only(J.id, J.bill_pending, J.bill_at, J.sent_at, J.request_id)).all()
    bills = sum(1 for x in resolved if x.bill_pending or not x.bill_at)
    pending_ids = {x.request_id for x in resolved if x.sent_at and x.request_id}
    waiting = (db.query(func.count(R.id)).filter(R.id.in_(pending_ids), R.status == "Pending").scalar() or 0) if pending_ids else 0
    return {"key": "maintenance", "title": "Maintenance", "href": "/maintenance/active", "rows": rows, "now": [
        _stat("Work in progress", len(active), "/maintenance/active"),
        _stat("Waiting to start", live.filter(J.status == "Assigned").count(), "/maintenance/assign"),
        _stat("Bills to enter", bills, "/maintenance/resolved", "warn" if bills else None),
        _stat("Waiting for approval", waiting, "/maintenance/resolved"),
    ]}


def _tyres(db: Session, now: datetime, today: date, regs: dict) -> dict:
    F, E, I = models.TyreFitmentRecord, models.TyreMovementEvent, models.TyreInventory
    rows = []
    f = db.query(F).order_by(F.created_at.desc(), F.id.desc()).first()
    rows.append(_row("Last tyre fitted", f.created_at if f else None, record=f and f.tyre and f.tyre.tyre_number,
                     text=f and " · ".join(b for b in (regs.get(f.truck_id), f.position) if b), by=f and f.fitted_by_name,
                     href="/maintenance/tyre-management", quiet_hours=None, now=now))
    e = db.query(E).order_by(E.created_at.desc(), E.id.desc()).first()
    number = e and db.query(I.tyre_number).filter(I.id == e.tyre_id).scalar()
    rows.append(_row("Last tyre movement", e.created_at if e else None, record=number, text=e and e.event,
                     by=e and e.actor_name, href="/maintenance/tyre-inventory", quiet_hours=None, now=now))
    fitted = db.query(func.count(F.id)).filter(F.removed_date.is_(None)).scalar() or 0
    retread = (db.query(func.count(I.id)).filter(I.deleted_at.is_(None), I.discarded_at.is_(None),
                                                 I.retread_flagged_at.isnot(None)).scalar() or 0)
    return {"key": "tyres", "title": "Tyres", "href": "/maintenance/tyre-management", "rows": rows, "now": [
        _stat("Tyres on trucks", fitted, "/maintenance/tyre-management"),
        _stat("Flagged for retreading", retread, "/maintenance/retread-queue"),
    ]}


def _people(db: Session, now: datetime, today: date, regs: dict) -> dict:
    S, D, L = models.StaffAttendance, models.DriverAttendance, models.LeaveRequest
    rows = []
    s = db.query(S).filter(S.marked_at.isnot(None)).order_by(S.marked_at.desc()).first()
    rows.append(_row("Last staff attendance", s.marked_at if s else None, record=s and s.staff_name,
                     text=s and s.status, href="/attendance/staff", quiet_hours=24, now=now))
    d = db.query(D).filter(D.marked_at.isnot(None)).order_by(D.marked_at.desc()).first()
    rows.append(_row("Last driver attendance", d.marked_at if d else None, record=d and d.driver and d.driver.name,
                     text=d and d.status, by=d and d.driver and _who(db, ("Driver attendance marked", "Driver attendance edited"), d.driver.driver_id, d.marked_at),
                     href="/attendance/drivers", quiet_hours=24, now=now))
    lv = db.query(L).order_by(L.created_at.desc(), L.id.desc()).first()
    rows.append(_row("Last leave request", lv.created_at if lv else None, record=lv and lv.applicant_name,
                     text=lv and f"{lv.from_date:%d %b}" + (f" – {lv.to_date:%d %b}" if lv.to_date != lv.from_date else "") + f" · {lv.status}",
                     href="/attendance/leave-approvals", quiet_hours=None, now=now))
    St, Dr = models.Staff, models.Driver
    # The Staff Attendance page lists every staff member not deleted (frozen included).
    staff_total = db.query(func.count(St.id)).filter(St.deleted_at.is_(None)).scalar() or 0
    present = db.query(func.count(S.id)).filter(S.date == today, S.status == "Present").scalar() or 0
    drivers_total = db.query(func.count(Dr.id)).filter(Dr.deleted_at.is_(None)).scalar() or 0
    drivers = db.query(func.count(D.id)).filter(D.date == today, D.status.in_(AT_WORK_DRIVER)).scalar() or 0
    on_leave = (db.query(func.count(L.id)).filter(L.status == "Approved", L.from_date <= today, L.to_date >= today).scalar() or 0)
    return {"key": "people", "title": "Attendance", "href": "/attendance/staff", "rows": rows, "now": [
        _stat("Staff present today", f"{present} of {staff_total}", "/attendance/staff"),
        _stat("Drivers at work today", f"{drivers} of {drivers_total}", "/attendance/drivers"),
        _stat("On leave today", on_leave, "/attendance/leave-approvals"),
    ], "_present": (present, staff_total), "_drivers": (drivers, drivers_total)}


def _approvals(db: Session, now: datetime, today: date, regs: dict) -> dict:
    E, X, L, M = models.EditApprovalRequest, models.DeletionApprovalRequest, models.LeaveRequest, models.MaintenanceRequest
    decided = []
    for kind, model, at, by, name, href in (
        ("Edit request", E, E.approved_at, E.approved_by_name, E.resource_name, "/attendance/edit-approvals"),
        ("Deletion request", X, X.approved_at, X.approved_by_name, X.resource_name, "/attendance/deletion-approvals"),
        ("Leave", L, L.decided_at, L.decided_by_name, L.applicant_name, "/attendance/leave-approvals"),
        ("Repair request", M, M.decided_at, M.decided_by_name, M.truck_id, "/attendance/maintenance-approvals"),
    ):
        q = db.query(at, by, name, model.status).filter(at.isnot(None), by.isnot(None), ~by.like("Auto%"))
        r = q.order_by(at.desc()).first()
        if r:
            decided.append((r[0], kind, r[1], regs.get(r[2]) if model is M else r[2], r[3], href))
    raised = []
    for kind, model, who, name, href in (
        ("Edit request", E, E.staff_name, E.resource_name, "/attendance/edit-approvals"),
        ("Deletion request", X, X.requested_by_name, X.resource_name, "/attendance/deletion-approvals"),
        ("Leave", L, L.applicant_name, None, "/attendance/leave-approvals"),
        ("Repair request", M, M.submitted_by_name, M.truck_id, "/attendance/maintenance-approvals"),
    ):
        cols = [model.created_at, who] + ([name] if name is not None else [])
        r = db.query(*cols).order_by(model.created_at.desc()).first()
        if r and r[0]:
            rec = r[2] if len(r) > 2 else None
            raised.append((r[0], kind, r[1], regs.get(rec) if model is M else rec, href))
    rows = []
    d = max(decided, key=lambda x: x[0]) if decided else None
    rows.append(_row("Last decision", d and d[0], record=d and d[3], text=d and f"{d[1]} · {d[4]}", by=d and d[2],
                     href=d and d[5], quiet_hours=None, now=now))
    q = max(raised, key=lambda x: x[0]) if raised else None
    rows.append(_row("Last request raised", q and q[0], record=q and q[3], text=q and q[1], by=q and q[2],
                     href=q and q[4], quiet_hours=None, now=now))
    waiting = {
        "Edit": db.query(func.count(E.id)).filter(E.status == "Pending").scalar() or 0,
        "Deletion": db.query(func.count(X.id)).filter(X.status == "Pending").scalar() or 0,
        "Leave": db.query(func.count(L.id)).filter(L.status == "Pending").scalar() or 0,
        "Repair": db.query(func.count(M.id)).filter(M.status == "Pending", or_(M.kind.is_(None), M.kind != IN_TRIP)).scalar() or 0,
    }
    oldest = [x for x in (
        db.query(func.min(E.created_at)).filter(E.status == "Pending").scalar(),
        db.query(func.min(X.created_at)).filter(X.status == "Pending").scalar(),
        db.query(func.min(L.created_at)).filter(L.status == "Pending").scalar(),
        db.query(func.min(M.created_at)).filter(M.status == "Pending", or_(M.kind.is_(None), M.kind != IN_TRIP)).scalar(),
    ) if x]
    total = sum(waiting.values())
    old_days = (now - min(oldest)).days if oldest else 0
    return {"key": "approvals", "title": "Approvals", "href": "/attendance/edit-approvals", "rows": rows, "now": [
        _stat("Waiting for a decision", total, "/attendance/edit-approvals", "warn" if total and old_days > 3 else None,
              hint=", ".join(f"{n} {k.lower()}" for k, n in waiting.items() if n) or None),
        _stat("Oldest waiting", f"{old_days} day{'s' if old_days != 1 else ''}" if oldest else "—", None,
              "warn" if old_days > 3 else None),
    ]}


def _audit(db: Session, now: datetime, today: date, regs: dict) -> dict:
    R, T = models.TripRecheckEvent, models.Trip
    rows = []
    for label, events in (("Last audit action", None), ("Last trip verified by audit", ("Verified",))):
        q = db.query(R, T.trip_id).join(T, T.id == R.trip_id)
        if events:
            q = q.filter(R.event.in_(events))
        r = q.order_by(R.created_at.desc(), R.id.desc()).first()
        rows.append(_row(label, r[0].created_at if r else None, record=r and r[1],
                         text=r and (r[0].event if not events else None), by=r and r[0].actor_name,
                         href="/trips/audit-verified" if events else "/trips/pending-audit",
                         quiet_hours=24 * 7 if events else None, now=now))
    # Same rules as routers.trips.pending_audit_rows (the Pending Audit page), counted.
    pending = db.query(func.count(T.id)).filter(
        T.deleted_at.is_(None), T.status == "Completed", T.verification_status == "verified",
        T.flagged_for_recheck.is_(False), T.audit_verified.is_(False)).scalar() or 0
    flagged = db.query(func.count(T.id)).filter(T.deleted_at.is_(None), T.flagged_for_recheck.is_(True)).scalar() or 0
    return {"key": "audit", "title": "Audit", "href": "/trips/pending-audit", "rows": rows, "now": [
        _stat("Waiting for audit", pending, "/trips/pending-audit"),
        _stat("Flagged trips", flagged, "/trips/flagged", "warn" if flagged else None),
    ]}


def _documents(db: Session, now: datetime, today: date, regs: dict) -> dict:
    from routers.compliance_records import DOCS
    H, M = models.ComplianceUpdateHistory, models.DocumentMovement
    rows = []
    h = db.query(H).order_by(H.updated_at.desc(), H.id.desc()).first()
    rows.append(_row("Last document update", h.updated_at if h else None, record=h and regs.get(h.truck_id),
                     text=h and " · ".join(b for b in (h.document_type, h.action) if b), by=h and h.updated_by_name,
                     href="/maintenance/truck-compliance-record", quiet_hours=None, now=now))
    m = db.query(M).filter(M.deleted_at.is_(None)).order_by(M.created_at.desc(), M.id.desc()).first()
    docs = m and ", ".join(i.name for i in m.items)
    rows.append(_row("Last papers handed over", m.created_at if m else None, record=m and f"DM-{m.id:04d}",
                     text=m and f"{docs} · {(m.sender_name or '').strip()} → {(m.receiver_name or '').strip()}",
                     href="/connect/document-movement", quiet_hours=None, now=now))
    Tk = models.Truck
    cols = [Tk.id, Tk.registration_number, Tk.docs_not_applicable, Tk.sold_date, Tk.deleted_at] + [getattr(Tk, s["date"]) for s in DOCS.values()]
    expired, nxt = 0, None
    for t in db.query(Tk).options(load_only(*cols)).filter(Tk.deleted_at.is_(None), Tk.sold_date.is_(None)):
        for key, spec in DOCS.items():
            d = getattr(t, spec["date"], None)
            if not d or t.doc_not_applicable(key):
                continue
            if d < today:
                expired += 1
            elif nxt is None or d < nxt[0]:
                nxt = (d, t.registration_number, spec["label"])
    rows.append(_row("Next document to expire", nxt and nxt[0], record=nxt and nxt[1], text=nxt and nxt[2],
                     href="/maintenance/truck-compliance-record", upcoming=True, now=now))
    out = db.query(M).filter(M.deleted_at.is_(None), M.status.in_(("sent", "received", "returning"))).all()
    late = sum(1 for x in out if x.needs_return and x.expected_return and x.status in ("sent", "received") and x.expected_return < today)
    return {"key": "documents", "title": "Documents", "href": "/maintenance/truck-compliance-record", "rows": rows, "now": [
        _stat("Truck documents expired", expired, "/maintenance/truck-compliance-record", "danger" if expired else None),
        _stat("Papers out with someone", len(out), "/connect/document-movement",
              "warn" if late else None, hint=f"{late} late going back" if late else None),
    ]}


def _records(db: Session, now: datetime, today: date, regs: dict) -> dict:
    rows = []
    for label, model, name, href in (
        ("Last customer added", models.Customer, models.Customer.name, "/resources/customers"),
        ("Last vendor added", models.Vendor, models.Vendor.name, "/resources/vendors"),
        ("Last driver added", models.Driver, models.Driver.name, "/resources/drivers"),
        ("Last staff added", models.Staff, models.Staff.name, "/resources/staff"),
        ("Last truck added", models.Truck, models.Truck.registration_number, "/resources/fleet"),
    ):
        r = (db.query(model.created_at, name).filter(model.deleted_at.is_(None), model.created_at.isnot(None))
             .order_by(model.created_at.desc()).first())
        rows.append(_row(label, r and r[0], record=r and r[1], href=href, quiet_hours=None, now=now))
    Tk = models.Truck
    trucks = db.query(func.count(Tk.id)).filter(Tk.deleted_at.is_(None), Tk.sold_date.is_(None)).scalar() or 0
    customers = db.query(func.count(models.Customer.id)).filter(models.Customer.deleted_at.is_(None)).scalar() or 0
    return {"key": "records", "title": "Fleet & Records", "href": "/resources/fleet", "rows": rows, "now": [
        _stat("Trucks in the fleet", trucks, "/resources/fleet"),
        _stat("Customers", customers, "/resources/customers"),
    ], "_trucks": trucks}


def _team(db: Session, now: datetime, today: date, regs: dict) -> dict:
    U, N = models.UsageSession, models.Notice
    rows = []
    u = db.query(U).order_by(U.login_at.desc(), U.id.desc()).first()
    rows.append(_row("Last login", u.login_at if u else None, record=u and u.staff_name, text=u and u.staff_role,
                     href="/admin/usage-analytics", quiet_hours=24, now=now))
    n = db.query(N).order_by(N.created_at.desc(), N.id.desc()).first()
    rows.append(_row("Last notice posted", n.created_at if n else None, record=n and n.title, by=n and n.author_name,
                     href=None, quiet_hours=None, now=now))
    start = _day_start_utc(today)
    logins = db.query(func.count(func.distinct(U.staff_id))).filter(U.login_at >= start).scalar() or 0
    return {"key": "team", "title": "Team & App", "href": "/admin/usage-analytics", "rows": rows, "now": [
        _stat("People who logged in today", logins, "/admin/usage-analytics"),
    ]}


DEPARTMENTS = (_trips, _sheets, _accounts, _fuel, _maintenance, _tyres, _people, _approvals, _audit, _documents, _records, _team)


# ---------------------------------------------------------------------------
# Today so far, against yesterday by the same time
# ---------------------------------------------------------------------------

def _today_counts(db: Session, now: datetime, today: date) -> list[dict]:
    T, S, I, F, P, J, W = (models.Trip, models.TripSheet, models.TripInvoice, models.FuelLog,
                           models.CompensationTransaction, models.MaintenanceJob, models.WorkItem)
    start = _day_start_utc(today)
    y_start, y_now = start - timedelta(days=1), now - timedelta(days=1)
    out = []
    for key, label, col, extra, href in (
        ("booked", "Trips booked", T.created_at, [T.deleted_at.is_(None)], "/trips/assign"),
        ("received", "Trip sheets received", T.trip_sheet_received_at, [T.deleted_at.is_(None)], "/trips/sheet-collection"),
        ("entered", "Trip sheets entered", S.created_at, [], "/trips/reconciliation"),
        ("invoices", "Invoices", I.created_at, [], "/trips/verification"),
        ("fuel", "Diesel fills", F.created_at, [], "/maintenance/fuel-history"),
        ("repairs", "Maintenance records", J.created_at, [J.deleted_at.is_(None)], "/maintenance/assign"),
        ("payments", "Payments recorded", P.created_at, [], "/finance/driver-compensation"),
        ("work", "Work done by the team", W.created_at, [], "/admin/activity-log"),
    ):
        # A combined invoice is one invoice number over several trips' rows.
        counted = func.count(func.distinct(I.invoice_no)) if key == "invoices" else func.count(col.class_.id)
        # No upper limit today: MySQL rounds a save to the second, so one made just
        # now can read a moment past `now` and would drop out.
        t = db.query(counted).filter(col >= start, *extra).scalar() or 0
        y = db.query(counted).filter(col >= y_start, col <= y_now, *extra).scalar() or 0
        out.append({"key": key, "label": label, "today": t, "yesterday": y, "href": href})
    return out


# ---------------------------------------------------------------------------
# The page
# ---------------------------------------------------------------------------

def build(db: Session) -> dict:
    now, today = _utcnow(), _today()
    regs = _regs(db)
    departments, extras = [], {}
    for fn in DEPARTMENTS:
        try:
            d = fn(db, now, today, regs)
        except Exception:   # one department failing must not blank the page
            log.exception("quick summary: %s failed", fn.__name__)
            db.rollback()
            d = {"key": fn.__name__.strip("_"), "title": fn.__name__.strip("_").title(), "href": None,
                 "rows": [], "now": [], "error": True}
        for k in [k for k in d if k.startswith("_")]:
            extras[k] = d.pop(k)
        past = [r for r in d["rows"] if r["at"] and not r["upcoming"]]
        d["last_at"] = max((r["at"] for r in past), default=None)
        watched = [r for r in past if r["quiet_hours"]]
        d["quiet"] = bool(watched) and all(r["quiet"] for r in watched)
        departments.append(d)

    # The latest thing anyone did, from Staff Work.
    W = models.WorkItem
    w = db.query(W).order_by(W.created_at.desc(), W.id.desc()).first()
    last = w and {"at": _iso(w.created_at), "by": w.user_name, "role": w.role, "work": w.work,
                  "record": w.record, "group": w.work_group}
    try:
        from routers.activity import online_now
        people = online_now(db)
    except Exception:
        log.exception("quick summary: presence failed")
        db.rollback()
        people = {}
    online = sorted(({"name": p.get("user_name"), "role": p.get("role"), "status": p.get("status"),
                      "screen": p.get("screen"), "last_at": _iso(p.get("last_at"))} for p in people.values()),
                    key=lambda p: (p["status"] != "active", p["name"] or ""))
    T = models.Trip
    on_road = (db.query(func.count(func.distinct(T.vehicle_id)))
               .filter(T.deleted_at.is_(None), T.status.in_(CURRENT_TRIP), T.vehicle_id.isnot(None)).scalar() or 0)
    quiet = [{"department": d["title"], "label": r["label"], "at": r["at"], "href": r["href"]}
             for d in departments for r in d["rows"] if r["quiet"]]
    quiet.sort(key=lambda q: q["at"] or "")
    present, staff_total = extras.get("_present", (0, 0))
    drivers, drivers_total = extras.get("_drivers", (0, 0))
    return {
        "built_at": _iso(now), "today": today.isoformat(),
        "pulse": {"last": last, "online": online,
                  "trucks": {"on_road": on_road, "total": extras.get("_trucks", 0)},
                  "staff": {"present": present, "total": staff_total},
                  "drivers": {"at_work": drivers, "total": drivers_total}},
        "today_counts": _today_counts(db, now, today),
        "quiet": quiet,
        "departments": departments,
    }
