"""Maintenance Hub → Edit History (2026-12-09).

Each action on Assign, Active, Resolved and In Trip Maintenance adds one row to
maintenance_hub_edit_events: the page it belongs to, the record (MNT-0002) or
trip (TRP-2924), the truck, what was done, what changed, and who did it. The
caller commits, so the row is saved together with the change or not at all.
"""
from __future__ import annotations

from decimal import Decimal

from sqlalchemy.orm import Session

import models

PAGES = ("assign", "active", "resolved", "in-trip")
PAGE_NAMES = {"assign": "Assign Maintenance", "active": "Active Maintenance",
              "resolved": "Resolved Maintenance", "in-trip": "In Trip Maintenance"}


def page_of(job: models.MaintenanceJob) -> str:
    """The page a record is on right now."""
    return {"Assigned": "assign", "Active": "active"}.get(job.status, "resolved")


def _money(v) -> str:
    if v is None or v == "":
        return "—"
    n = Decimal(str(v))
    return f"₹{n:,.2f}".replace(".00", "")


def _d(v) -> str:
    return v.strftime("%d-%m-%Y") if v else "—"


def _reg(db: Session, truck_id) -> str | None:
    t = db.get(models.Truck, truck_id) if truck_id else None
    return (t.registration_number or t.truck_id) if t else None


def job_code(job: models.MaintenanceJob) -> str:
    return f"MNT-{(job.code_no or job.id):04d}"


def snapshot(db: Session, job: models.MaintenanceJob) -> dict:
    """What Assign Maintenance's form holds, to compare before and after an edit."""
    out = {
        "Record Date": f"{job.record_date:%d-%m-%Y}" if job.record_date else "—",
        "Truck": _reg(db, job.truck_id) or "—",
        "Odometer": f"{int(job.odometer or 0):,} km",
        "Maintenance Type": job.maintenance_type or "—",
        "Compliant": job.compliant or "—",
        "Remarks": job.remarks or "—",
        "Reminder": f"{job.remind_at_odometer:,} km" if job.remind_at_odometer else "None",
    }
    for l in job.lines:
        out[f"{l.repair_type}: quote"] = _money(l.quoted_cost)
        out[f"{l.repair_type}: location"] = l.maintenance_location or "—"
        out[f"{l.repair_type}: done by"] = l.maintenance_by or "—"
    return out


def diff(before: dict, after: dict) -> str:
    """One line per change: "Odometer: 50,000 km → 50,150 km"."""
    lines = []
    for k in list(before) + [k for k in after if k not in before]:
        a, b = before.get(k), after.get(k)
        if a == b:
            continue
        if a is None:
            lines.append(f"Added {k}: {b}")
        elif b is None:
            lines.append(f"Removed {k} (was {a})")
        else:
            lines.append(f"{k}: {a} → {b}")
    return "\n".join(lines)


def describe_job(db: Session, job: models.MaintenanceJob) -> str:
    """A new record in a few lines."""
    repairs = ", ".join(f"{l.repair_type} ({_money(l.quoted_cost)})" for l in job.lines) or "—"
    return "\n".join([f"Record Date: {job.record_date:%d-%m-%Y}" if job.record_date else "Record Date: —",
                      f"Truck: {_reg(db, job.truck_id) or '—'}", f"Maintenance Type: {job.maintenance_type}",
                      f"Odometer: {int(job.odometer or 0):,} km", f"Repairs (quote): {repairs}",
                      f"Remarks: {job.remarks or '—'}"])


def bill_lines(job: models.MaintenanceJob) -> dict:
    """Enter Bill Details as it stands, to compare before and after."""
    out = {}
    for l in job.lines:
        if l.not_done:
            continue
        out[f"{l.repair_type}: actual cost"] = _money(l.actual_cost)
        if l.invoice_number:
            out[f"{l.repair_type}: invoice"] = l.invoice_number
        if l.invoice_date:
            out[f"{l.repair_type}: invoice date"] = _d(l.invoice_date)
        if l.bill_received_date:
            out[f"{l.repair_type}: bill received"] = _d(l.bill_received_date)
        if l.maintenance_by:
            out[f"{l.repair_type}: done by"] = l.maintenance_by
        if l.over_reason:
            out[f"{l.repair_type}: why more"] = l.over_reason
    return out


def add(db: Session, page: str, event: str, user=None, *, job: models.MaintenanceJob | None = None,
        trip: models.Trip | None = None, details: str = "", actor: str | None = None) -> None:
    """One Edit History row (the caller commits). `user` is the TokenUser;
    `actor` names an automatic step ("Auto · Sheet Received") instead."""
    record, truck = None, None
    if job is not None:
        record, truck = job_code(job), _reg(db, job.truck_id)
    elif trip is not None:
        record = trip.trip_id
        t = db.query(models.Truck).filter(models.Truck.truck_id == trip.vehicle_id).first() if trip.vehicle_id else None
        truck = (t.registration_number if t else None) or trip.vehicle_id
    db.add(models.MaintenanceHubEditEvent(
        page=page, record=record, job_id=job.id if job is not None else None,
        trip_id=trip.id if trip is not None else None, truck=(truck or None) and truck[:40],
        event=event[:80], details=(details or "").strip() or None,
        actor_name=(actor or (user.name if user else None) or "System")[:100],
        actor_role=(None if actor else (user.role if user else None)),
    ))
