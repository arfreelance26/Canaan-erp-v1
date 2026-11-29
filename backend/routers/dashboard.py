from datetime import date, timedelta
from fastapi import APIRouter, Depends
from sqlalchemy import func, or_
from sqlalchemy.orm import Session
from database import get_db
import models

router = APIRouter(prefix="/dashboard", tags=["Dashboard"])

ACTIVE_TRIP_STATUSES = {"Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded"}
# Only trips that have actually started (Assigned excluded from the stat-card count)
CURRENT_TRIP_STATUSES = {"Started", "Loaded", "On-Transit", "Reached", "Unloaded"}
EXPIRING_SOON_DAYS = 30


def _completed_not_invoiced(db: Session):
    """Completed trips still open for invoicing: not invoiced, not waived (a
    waived trip is never invoiced) and not deleted."""
    T = models.Trip
    return db.query(T).filter(
        T.status == "Completed", T.deleted_at.is_(None), T.invoice_waived.is_(False),
        or_(T.is_invoiced.is_(False), T.is_invoiced.is_(None)))


def pending_invoice_query(db: Session):
    """Trips waiting to be invoiced — the ones Verification & Invoicing lists as
    Pending, Rejected or Verified: completed, with a trip sheet, not invoiced or
    waived. The Trip Status card's Pending Invoice, also counted by the Admin
    morning summary (daily_summary.py)."""
    return _completed_not_invoiced(db).filter(models.Trip.sheet.has())


def awaiting_sheet_query(db: Session):
    """Completed trips with no trip sheet yet: not invoiceable until one is
    entered (Trip Reconciliation), so they aren't "waiting to be invoiced"."""
    return _completed_not_invoiced(db).filter(~models.Trip.sheet.has())


def _compliance_status(expiry_date) -> str:
    if not expiry_date:
        return "Expired"
    today = date.today()
    if expiry_date < today:
        return "Expired"
    if expiry_date <= today + timedelta(days=EXPIRING_SOON_DAYS):
        return "Expiring Soon"
    return "Valid"


@router.get("/overview")
def get_overview(db: Session = Depends(get_db)):
    today = date.today()

    trucks = db.query(models.Truck).all()

    # Aggregate counts via SQL — avoid loading full rows into Python
    # Exclude closed (has TripClosure) and invoiced trips from active count
    active_trips = (
        db.query(func.count(models.Trip.id))
          .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.Trip.id)
          .filter(
              models.Trip.status.in_(CURRENT_TRIP_STATUSES),
              models.TripClosure.id.is_(None),
              models.Trip.is_invoiced == False,
          )
          .scalar() or 0
    )
    total_trips     = db.query(func.count(models.Trip.id)).scalar() or 0
    total_drivers   = db.query(func.count(models.Driver.id)).scalar() or 0
    total_staff     = db.query(func.count(models.Staff.id)).scalar() or 0
    pending_leave   = db.query(func.count(models.LeaveRequest.id)).filter(models.LeaveRequest.status == "Pending").scalar() or 0
    active_recurring = db.query(func.count(models.RecurringPayment.id)).filter(models.RecurringPayment.status == "Active").scalar() or 0

    trip_status_counts = dict(
        db.query(models.Trip.status, func.count(models.Trip.id))
          .group_by(models.Trip.status)
          .all()
    )

    # Completed trips that have NOT yet been closed — matches the Completed Trips page filter
    completed_pending_closure = (
        db.query(func.count(models.Trip.id))
          .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.Trip.id)
          .filter(models.Trip.status == "Completed", models.TripClosure.id.is_(None))
          .scalar() or 0
    )

    monthly_emi_total = float(
        db.query(func.coalesce(func.sum(models.EmiRecord.emi_amount), 0)).scalar() or 0
    )

    compliance_expired = 0
    compliance_expiring_soon = 0

    for truck in trucks:
        for field in ("fc_expiry_date", "road_tax_date", "national_permit_date", "pollution_certificate_date"):
            if truck.doc_not_applicable(field):
                continue
            expiry_date = getattr(truck, field)
            status = _compliance_status(expiry_date)
            if status == "Expired":
                compliance_expired += 1
            elif status == "Expiring Soon":
                compliance_expiring_soon += 1

    return {
        "total_trucks": len(trucks),
        "active_trips": active_trips,
        "total_trips": total_trips,
        "trip_status_counts": trip_status_counts,
        "completed_pending_closure": completed_pending_closure,
        "total_drivers": total_drivers,
        "total_staff": total_staff,
        "pending_leave_requests": pending_leave,
        "compliance_expired": compliance_expired,
        "compliance_expiring_soon": compliance_expiring_soon,
        "monthly_emi_total": monthly_emi_total,
        "active_recurring_payments": active_recurring,
        "today": str(today),
    }


@router.get("/trips-overview")
def get_trips_overview(db: Session = Depends(get_db)):
    """Lightweight trip summary used by the Trip Status card on every role dashboard."""
    # Just the columns the card shows (whole trip rows were most of the time).
    T = models.Trip
    cols = (T.trip_id, T.status, T.origin, T.destination, T.scheduled_date, T.vehicle_id, T.driver_id)
    trips = (
        db.query(*cols)
        .filter(T.status.in_(ACTIVE_TRIP_STATUSES | {"Completed"}))
        .order_by(T.scheduled_date.desc(), T.id)     # same-day trips by id: a fixed order (it was MySQL's pick)
        .all()
    )

    driver_names = {
        d.driver_id: d.name
        for d in db.query(models.Driver.driver_id, models.Driver.name).all()
    }
    truck_regs = {
        t.truck_id: t.registration_number
        for t in db.query(models.Truck.truck_id, models.Truck.registration_number).all()
    }

    def _row(t):
        return {
            "trip_id": t.trip_id,
            "status": t.status,
            "origin": t.origin,
            "destination": t.destination,
            "scheduled_date": str(t.scheduled_date) if t.scheduled_date else None,
            "truck_registration": truck_regs.get(t.vehicle_id),
            "driver_name": driver_names.get(t.driver_id),
        }

    current = [_row(t) for t in trips if t.status in ACTIVE_TRIP_STATUSES]
    completed_all = [_row(t) for t in trips if t.status == "Completed"]
    pending_invoice = [_row(t) for t in pending_invoice_query(db).with_entities(*cols).order_by(T.scheduled_date.desc(), T.id)]

    return {
        "current_trips": current,
        "completed_trips": completed_all,
        "pending_invoice_trips": pending_invoice,
    }
