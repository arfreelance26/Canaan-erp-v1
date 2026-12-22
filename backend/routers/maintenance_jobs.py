"""Maintenance Hub → Assign Maintenance (2026-12-08): "Create Maintenance
Record" saves a maintenance job (status Assigned) listed on the page.

Separate from Truck Maintenance's records: nothing here reaches P&L or the
truck's Maintenance Record yet. Active / Resolved / History come later."""
import logging
from decimal import Decimal, InvalidOperation
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload, undefer

import maintenance_hub_history as hub_log
import models
from activity_tracker import day_bounds_utc, today_ist
from database import get_db
from routers.remembered import remember_values
from security import TokenUser, require_roles
from websocket_manager import emit

router = APIRouter(prefix="/maintenance-jobs", tags=["Maintenance Jobs"])
log = logging.getLogger(__name__)

# Maintenance Hub's pages: Admin, Maintenance (and the Yard Coordinator, who holds Maintenance).
hub = require_roles("Maintenance")
# Reading a record (View Maintenance Record): also Accounts, who decide it on Maintenance Approvals.
viewer = require_roles("Maintenance", "Accounts")

STATUSES = ("Assigned", "Active", "Resolved")
OVER_LIMIT = Decimal("0.10")          # actual > quote by more than 10% → "why more?" is required


class LineIn(BaseModel):
    repair_type: str = Field(..., min_length=1, max_length=200)
    quoted_cost: Optional[str] = None
    maintenance_location: Optional[str] = Field(None, max_length=200)
    maintenance_by_type: Optional[str] = None
    vendor_id: Optional[int] = None
    maintenance_by: Optional[str] = Field(None, max_length=200)


class JobIn(BaseModel):
    truck_id: int
    odometer: int = Field(..., ge=0, le=9_999_999)
    # Taken off the form (2026-12-08); kept for older callers and records.
    start_date: Optional[date] = None
    # Maintenance Record Date (2026-12-10: unlocked; a past day can be picked).
    # Left out: a new record gets today, an edit keeps its date.
    record_date: Optional[date] = None
    maintenance_type: str = Field(..., min_length=1, max_length=200)
    repair_type: Optional[str] = Field(None, max_length=1000)
    compliant: Optional[str] = Field(None, max_length=5000)
    remarks: str = Field(..., min_length=1, max_length=5000)
    remind_at_odometer: Optional[int] = Field(None, ge=1, le=9_999_999)
    lines: list[LineIn] = Field(..., min_length=1, max_length=50)


def code(n: int) -> str:
    """MNT-0007; grows past 9999 (MNT-10000) rather than wrapping."""
    return f"MNT-{n:04d}"


def _notes(j: models.MaintenanceJob) -> dict:
    if j.status != "Active":
        return {"today_note": None, "missing_days": [], "note_count": len(j.logs)}
    today = today_ist()
    mine = next((l for l in j.logs if l.log_date == today), None)
    return {"today_note": mine.note if mine else None,
            "missing_days": [d.isoformat() for d in missing_days(j, today) if d != today],
            "note_count": len(j.logs)}


def _next_no(db: Session) -> int:
    """The next Record ID number: one above the highest in use.

    - Deleting the newest record frees its number; deleting an older one leaves
      a gap (records keep their numbers, nothing is renumbered).
    - Read from the records themselves, so a restart, a restored backup or a
      reset row counter can't throw it off.
    - Deleted records (marked, not removed) keep counting, so a deleted
      record's number is never given to a new one.
    - Two saves at the same moment may read the same number: the unique index
      lets only one keep it and the other retries with the next (create_job)."""
    return (db.query(func.max(models.MaintenanceJob.code_no)).scalar() or 0) + 1


def days_needing_a_note(j: models.MaintenanceJob, today: Optional[date] = None) -> list[date]:
    """Every day from the Start Date to today (Sundays too) while Active.
    Reopened: only from the reopen day (the days before were checked at the first close)."""
    if j.status != "Active" or j.start_date is None:
        return []
    today = today or today_ist()
    first = max(j.start_date, j.notes_from) if j.notes_from else j.start_date
    n = (today - first).days
    return [first + timedelta(days=i) for i in range(n + 1)] if n >= 0 else []


def missing_days(j: models.MaintenanceJob, today: Optional[date] = None) -> list[date]:
    """Days with no note yet. Resolve must be refused while this isn't empty
    (decided 2026-12-08; the Resolve step isn't built yet)."""
    have = {l.log_date for l in j.logs}
    return [d for d in days_needing_a_note(j, today) if d not in have]


def _out(j: models.MaintenanceJob) -> dict:
    """One record as the pages show it."""
    lines = [{"repair_type": l.repair_type, "maintenance_type": l.maintenance_type or j.maintenance_type,
              "quoted_cost": float(l.quoted_cost) if l.quoted_cost is not None else None,
              "actual_cost": float(l.actual_cost) if l.actual_cost is not None else None,
              "not_done": bool(l.not_done), "added_at_close": bool(l.added_at_close),
              "added_at_bill": bool(l.added_at_bill),
              "over_reason": l.over_reason or "",
              "invoice_number": l.invoice_number or "",
              "invoice_date": l.invoice_date.isoformat() if l.invoice_date else None,
              "bill_received_date": l.bill_received_date.isoformat() if l.bill_received_date else None,
              "maintenance_location": l.maintenance_location or "",
              "maintenance_by_type": l.maintenance_by_type,
              "vendor_id": l.vendor_id,
              "maintenance_by": l.maintenance_by or ""} for l in j.lines]
    known = [l["quoted_cost"] for l in lines if l["quoted_cost"] is not None]
    return {
        "id": j.id, "code": code(j.code_no or j.id), "status": j.status,
        "truck_id": j.truck_id,
        "truck_code": j.truck.truck_id if j.truck else None,
        "registration_number": (j.truck.registration_number if j.truck else None),
        "record_date": j.record_date.isoformat(),
        "odometer": j.odometer,
        "maintenance_type": j.maintenance_type, "repair_type": j.repair_type or "",
        "compliant": j.compliant or "", "remarks": j.remarks,
        "remind_at_odometer": j.remind_at_odometer,
        "lines": lines,
        "quoted_total": sum(known) if known else None,
        "costs_missing": len(lines) - len(known),
        "created_by": j.created_by,
        "created_at": j.created_at.isoformat() if j.created_at else None,
        "updated_by": j.updated_by,
        "start_date": j.start_date.isoformat() if j.start_date else None,
        "started_at": j.started_at.isoformat() if j.started_at else None,
        "started_by": j.started_by,
        "end_date": j.end_date.isoformat() if j.end_date else None,
        "end_odometer": j.end_odometer, "closing_remark": j.closing_remark or "",
        "closed_by": j.closed_by, "closed_at": j.closed_at.isoformat() if j.closed_at else None,
        "request_id": j.request_id,
        "request_status": j.request.status if j.request_id and j.request else None,
        "reject_reason": (j.request.reject_reason or "") if j.request_id and j.request else "",
        "sent_by": j.sent_by, "sent_at": j.sent_at.isoformat() if j.sent_at else None,
        "bill_pending": bool(j.bill_pending),
        "bill_by": j.bill_by, "bill_at": j.bill_at.isoformat() if j.bill_at else None,
        "reopened_by": j.reopened_by, "reopened_at": j.reopened_at.isoformat() if j.reopened_at else None,
        "proof_count": len(j.proofs),
        "actual_total": (sum(float(l.actual_cost) for l in j.lines if l.actual_cost is not None and not l.not_done)
                         if j.status == "Resolved" and not j.bill_pending else None),
        **_notes(j),
    }


@router.get("")
def list_jobs(status: Optional[str] = Query(None), db: Session = Depends(get_db), _: TokenUser = Depends(hub)) -> list[dict]:
    q = db.query(models.MaintenanceJob).options(selectinload(models.MaintenanceJob.lines),
                                                 selectinload(models.MaintenanceJob.truck),
                                                 selectinload(models.MaintenanceJob.logs),
                                                 selectinload(models.MaintenanceJob.request),
                                                 selectinload(models.MaintenanceJob.proofs))
    q = q.filter(models.MaintenanceJob.deleted_at.is_(None))
    if status:
        q = q.filter(models.MaintenanceJob.status == status)
    return [_out(j) for j in q.order_by(models.MaintenanceJob.code_no.desc(), models.MaintenanceJob.id.desc()).all()]


@router.get("/edit-history")
def edit_history(page: str = Query(..., pattern="^(assign|active|resolved|in-trip)$"),
                 db: Session = Depends(get_db), _: TokenUser = Depends(require_roles())) -> list[dict]:
    """Maintenance Hub → a page's Edit History (Admin): every action on it,
    newest first (maintenance_hub_history.py)."""
    E = models.MaintenanceHubEditEvent
    rows = db.query(E).filter(E.page == page).order_by(E.created_at.desc(), E.id.desc()).limit(3000).all()
    return [{"id": r.id, "record": r.record, "truck": r.truck, "event": r.event, "details": r.details or "",
             "actor_name": r.actor_name or "", "actor_role": r.actor_role or "",
             "created_at": r.created_at.isoformat() if r.created_at else None} for r in rows]


@router.get("/by-request/{request_id}")
def job_for_request(request_id: int, db: Session = Depends(get_db), _: TokenUser = Depends(viewer)) -> dict:
    """Maintenance Approvals → "View Maintenance Record": the Maintenance Hub
    record a request came from (the latest send, if it was sent again)."""
    job = (db.query(models.MaintenanceJob).filter(models.MaintenanceJob.request_id == request_id).first()
           or _job_by_payload(db, request_id))
    if job is None or job.deleted_at is not None:
        raise HTTPException(404, "This request didn't come from a Maintenance Hub record.")
    return _out(job)


@router.get("/by-record/{record_id}")
def job_for_record(record_id: int, db: Session = Depends(get_db), _: TokenUser = Depends(viewer)) -> dict:
    """Maintenance History → View Record → "View Maintenance Record": the
    Maintenance Hub record an approved truck record came from."""
    req = (db.query(models.MaintenanceRequest)
           .filter(models.MaintenanceRequest.record_id == record_id, models.MaintenanceRequest.source == "Maintenance Hub")
           .first())
    job = None
    if req is not None:
        job = (db.query(models.MaintenanceJob).filter(models.MaintenanceJob.request_id == req.id).first()
               or _job_by_payload(db, req.id))
    if job is None or job.deleted_at is not None:
        raise HTTPException(404, "This record didn't come from a Maintenance Hub record.")
    return _out(job)


def _job_by_payload(db: Session, request_id: int) -> Optional[models.MaintenanceJob]:
    """An earlier send that was rejected and sent again: its description starts with the Record ID."""
    req = db.get(models.MaintenanceRequest, request_id)
    if req is None or req.source != "Maintenance Hub":
        return None
    desc = str((req.payload or {}).get("description") or "")
    head = desc.split(" · ", 1)[0].strip()
    if not head.startswith("MNT-") or not head[4:].isdigit():
        return None
    return db.query(models.MaintenanceJob).filter(models.MaintenanceJob.code_no == int(head[4:])).first()


def _money(v: Optional[str], repair: str) -> Optional[Decimal]:
    if v is None or str(v).strip() == "":
        return None
    try:
        d = Decimal(str(v).strip())
    except InvalidOperation:
        raise HTTPException(422, f"The quoted cost of {repair} isn't a number.")
    if d < 0 or d > Decimal("99999999"):
        raise HTTPException(422, f"The quoted cost of {repair} is out of range.")
    return d.quantize(Decimal("0.01"))


def _check(db: Session, body: JobIn, job: Optional[models.MaintenanceJob] = None):
    """The form's checks, for a new record and an edit. Returns (truck, cat, picked, known)."""
    truck = db.get(models.Truck, body.truck_id)
    if not truck:
        raise HTTPException(404, "That truck no longer exists. Pick it again.")

    # Maintenance Type and Repair Type come from Admin → Maintenance Management.
    cat = (db.query(models.MaintenanceCategory).options(selectinload(models.MaintenanceCategory.repairs))
           .filter(models.MaintenanceCategory.name == body.maintenance_type.strip()).first())
    kept_type = job is not None and body.maintenance_type.strip() == job.maintenance_type
    if not cat and not kept_type:
        raise HTTPException(422, f"\"{body.maintenance_type}\" isn't a maintenance type any more. Pick one from the list.")
    known = [r.name for r in cat.repairs] if cat else []
    # An edit may keep a repair type since removed from Maintenance Management.
    if kept_type:
        known += [r.strip() for r in (job.repair_type or "").split(",") if r.strip() and r.strip() not in known]
    picked = [r.strip() for r in (body.repair_type or "").split(",") if r.strip()]
    type_name = cat.name if cat else job.maintenance_type
    if known:
        if not picked:
            raise HTTPException(422, "Pick at least one repair type.")
        unknown = [r for r in picked if r not in known]
        if unknown:
            raise HTTPException(422, f"\"{unknown[0]}\" isn't a repair type of {type_name} any more.")
        wanted = picked
    else:
        wanted = [type_name]                 # no repair types set up: one repair named after the type
    if [l.repair_type.strip() for l in body.lines] != wanted:
        raise HTTPException(422, "The repairs don't match the repair types picked. Close the form and try again.")

    if body.start_date is not None and body.start_date.year < 2000:
        raise HTTPException(422, "Check the Maintenance Start Date.")
    # Any day can be picked (2026-12-10); only a typo year like 0026 is stopped.
    if body.record_date is not None and body.record_date.year < 2000:
        raise HTTPException(422, "Check the Maintenance Record Date.")
    if not body.remarks.strip():
        raise HTTPException(422, "Enter the remarks.")

    # The reminder must be ahead of the truck; an edit that leaves it alone isn't re-checked.
    floor = max(int(truck.odometer or 0), body.odometer)
    unchanged = job is not None and body.remind_at_odometer == job.remind_at_odometer
    if body.remind_at_odometer is not None and not unchanged and body.remind_at_odometer <= floor:
        raise HTTPException(422, f"The reminder must be above {floor:,} km (the truck's current odometer).")
    return truck, type_name, picked, known


def _fill(db: Session, job: models.MaintenanceJob, body: JobIn, truck, type_name: str, picked, known) -> None:
    job.truck_id = truck.id
    if body.start_date is not None:          # not on the form any more: an edit keeps what's there
        job.start_date = body.start_date
    if body.record_date is not None:
        job.record_date = body.record_date
    job.odometer = body.odometer
    job.maintenance_type = type_name
    job.repair_type = ", ".join(picked) if known else None
    job.compliant = (body.compliant or "").strip() or None
    job.remarks = body.remarks.strip()
    job.remind_at_odometer = body.remind_at_odometer
    lines = []
    for i, l in enumerate(body.lines):
        by_type = l.maintenance_by_type if l.maintenance_by_type in ("Vendor", "Individual") else None
        vendor_id, by = None, (l.maintenance_by or "").strip() or None
        if by_type == "Vendor" and l.vendor_id is not None:
            v = db.get(models.Vendor, l.vendor_id)
            if not v or v.deleted_at is not None:
                raise HTTPException(422, f"The vendor for {l.repair_type} no longer exists. Pick it again.")
            vendor_id, by = v.id, v.name
        elif by_type == "Vendor":
            by = None
        lines.append(models.MaintenanceJobLine(
            position=i, repair_type=l.repair_type.strip(), quoted_cost=_money(l.quoted_cost, l.repair_type),
            maintenance_location=(l.maintenance_location or "").strip() or None,
            maintenance_by_type=by_type, vendor_id=vendor_id, maintenance_by=by))
    job.lines = lines                        # replaces the old repairs (delete-orphan)


def _remember(db: Session, body: JobIn, who: str, code_: str) -> None:
    """Maintenance Location's shared drop-down remembers these places. The record
    is already saved: a problem here must never turn the save into an error
    (2026-12-08: it did, and the retries made duplicate records)."""
    try:
        remember_values(db, "maintenance_location", [l.maintenance_location or "" for l in body.lines], who)
    except Exception:
        db.rollback()
        log.exception("Couldn't remember the maintenance locations of %s", code_)


def _live(db: Session, job_id: int) -> models.MaintenanceJob:
    job = db.get(models.MaintenanceJob, job_id)
    if not job or job.deleted_at is not None:
        raise HTTPException(404, "This maintenance record was deleted by someone else. The list has been refreshed.")
    return job


def _not_closed(job: models.MaintenanceJob) -> None:
    """A closed record's costs are with Maintenance Approvals: no edits or deletes here."""
    if job.status not in ("Assigned", "Active"):
        raise HTTPException(409, f"{code(job.code_no or job.id)} is {job.status}: its costs are with Maintenance Approvals, so it can't be changed here.")


@router.post("", status_code=201)
def create_job(body: JobIn, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    truck, type_name, picked, known = _check(db, body)
    job = models.MaintenanceJob(record_date=today_ist(), status="Assigned", created_by=user.name)
    _fill(db, job, body, truck, type_name, picked, known)
    # Number it and save; on a clash (someone else saved the same number a
    # moment ago) take the next one and try again.
    for attempt in range(5):
        job.code_no = _next_no(db)
        db.add(job)
        try:
            db.commit()
            break
        except IntegrityError as exc:
            db.rollback()
            if "code_no" not in str(exc.orig) or attempt == 4:
                log.exception("Couldn't save a maintenance record")
                raise HTTPException(409, "Couldn't save the record just now. Please try again.")
    created = db.get(models.MaintenanceJob, job.id)
    try:                                     # Edit History; the record is already saved
        hub_log.add(db, "assign", "Record created", user, job=created, details=hub_log.describe_job(db, created))
        db.commit()
    except Exception:
        db.rollback()
        log.exception("Couldn't log the creation of a maintenance record")
    out = _out(db.get(models.MaintenanceJob, job.id))
    _remember(db, body, user.name, out["code"])
    emit("maintenance_job_created", {"id": job.id})
    return out


@router.put("/{job_id}")
def update_job(job_id: int, body: JobIn, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """Edit: everything on the form; the Record ID and who created it stay."""
    job = _live(db, job_id)
    _not_closed(job)
    truck, type_name, picked, known = _check(db, body, job)
    before = hub_log.snapshot(db, job)
    _fill(db, job, body, truck, type_name, picked, known)
    job.updated_by = user.name
    hub_log.add(db, hub_log.page_of(job), "Record edited", user, job=job,
                details=hub_log.diff(before, hub_log.snapshot(db, job)) or "Saved with no changes")
    db.commit()
    out = _out(db.get(models.MaintenanceJob, job.id))
    _remember(db, body, user.name, out["code"])
    emit("maintenance_job_updated", {"id": job.id})
    return out


@router.put("/{job_id}/start")
def start_job(job_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """Mark as Started: Assigned → Active (moves to Active Maintenance). The
    Maintenance Start Date becomes today (IST)."""
    job = _live(db, job_id)
    if job.status != "Assigned":
        raise HTTPException(409, f"{code(job.code_no or job.id)} is already {job.status}. The list has been refreshed.")
    job.status = "Active"
    job.start_date = today_ist()
    job.started_at = datetime.now(timezone.utc).replace(tzinfo=None)
    job.started_by = user.name
    hub_log.add(db, "assign", "Marked as started", user, job=job,
                details=f"Moved to Active Maintenance. Start date: {job.start_date:%d-%m-%Y}")
    db.commit()
    emit("maintenance_job_updated", {"id": job.id})
    return _out(db.get(models.MaintenanceJob, job.id))


@router.delete("/{job_id}", status_code=204)
def delete_job(job_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> None:
    """Marked deleted, not removed: its Record ID is never given to another
    record (_next_no counts deleted ones too), and it can be restored later."""
    job = _live(db, job_id)
    _not_closed(job)
    hub_log.add(db, hub_log.page_of(job), "Record deleted", user, job=job, details=hub_log.describe_job(db, job))
    job.deleted_at = datetime.now(timezone.utc).replace(tzinfo=None)
    job.deleted_by = user.name
    db.commit()
    emit("maintenance_job_updated", {"id": job.id})


# ── Daily notes (Active Maintenance) ─────────────────────────────────────────

class NoteIn(BaseModel):
    note: str = Field(..., min_length=1, max_length=5000)


class NewNoteIn(NoteIn):
    log_date: date


def _log_out(l: models.MaintenanceJobLog) -> dict:
    return {"id": l.id, "log_date": l.log_date.isoformat(), "note": l.note, "late": bool(l.late),
            "written_by": l.written_by, "written_at": l.written_at.isoformat() if l.written_at else None,
            "edited_by": l.edited_by, "edited_at": l.edited_at.isoformat() if l.edited_at else None}


@router.get("/{job_id}/logs")
def list_logs(job_id: int, db: Session = Depends(get_db), _: TokenUser = Depends(viewer)) -> dict:
    job = _live(db, job_id)
    return {"logs": [_log_out(l) for l in sorted(job.logs, key=lambda l: l.log_date, reverse=True)],
            "missing_days": [d.isoformat() for d in missing_days(job)]}


@router.post("/{job_id}/logs", status_code=201)
def add_log(job_id: int, body: NewNoteIn, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """A day's note. Any day from the Start Date to today; a past day is marked late."""
    job = _live(db, job_id)
    if job.status != "Active":
        raise HTTPException(409, f"{code(job.code_no or job.id)} isn't in progress, so it takes no daily notes.")
    today = today_ist()
    if body.log_date > today:
        raise HTTPException(422, "A note can't be written for a day that hasn't come yet.")
    if job.start_date is None or body.log_date < job.start_date:
        raise HTTPException(422, "That day is before the maintenance started.")
    if not body.note.strip():
        raise HTTPException(422, "Write the note.")
    if any(l.log_date == body.log_date for l in job.logs):
        raise HTTPException(409, "That day already has a note. Open it from View Log to change it.")
    log_ = models.MaintenanceJobLog(job_id=job.id, log_date=body.log_date, note=body.note.strip(),
                                    late=body.log_date < today, written_by=user.name)
    db.add(log_)
    hub_log.add(db, "active", "Daily note written", user, job=job,
                details=f"{body.log_date:%d-%m-%Y}{' (written late)' if body.log_date < today else ''}: {body.note.strip()}")
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "Someone else just wrote that day's note. Open View Log to see it.")
    db.refresh(log_)
    emit("maintenance_job_updated", {"id": job.id})
    return _log_out(log_)


@router.put("/{job_id}/logs/{log_id}")
def edit_log(job_id: int, log_id: int, body: NoteIn, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """The writer can change their note on the day they wrote it; after that only Admin."""
    job = _live(db, job_id)
    log_ = db.get(models.MaintenanceJobLog, log_id)
    if not log_ or log_.job_id != job.id:
        raise HTTPException(404, "That note no longer exists.")
    start, end = day_bounds_utc(today_ist())
    same_day = log_.written_at is not None and start <= log_.written_at < end
    if user.role != "Admin" and not (log_.written_by == user.name and same_day):
        raise HTTPException(403, "Only the person who wrote it can change it, on the same day. After that, ask Admin.")
    if not body.note.strip():
        raise HTTPException(422, "Write the note.")
    if log_.note != body.note.strip():
        hub_log.add(db, "active", "Daily note edited", user, job=job,
                    details=f"{log_.log_date:%d-%m-%Y}\nWas: {log_.note}\nNow: {body.note.strip()}")
    log_.note = body.note.strip()
    log_.edited_by = user.name
    log_.edited_at = datetime.now(timezone.utc).replace(tzinfo=None)
    db.commit()
    emit("maintenance_job_updated", {"id": job.id})
    return _log_out(log_)


# ── Close Maintenance (Active → Resolved) ────────────────────────────────────

class CloseLineIn(BaseModel):
    """Close: what was done. The costs come later with Enter Bill."""
    repair_type: str = Field(..., min_length=1, max_length=200)
    not_done: bool = False
    added_at_close: bool = False
    # A repair found during the work: its own Maintenance Type (required then),
    # and what's known at close — its quote (if one was given), where, and who.
    maintenance_type: Optional[str] = Field(None, max_length=100)
    quoted_cost: Optional[str] = None
    maintenance_location: Optional[str] = Field(None, max_length=200)
    maintenance_by_type: Optional[str] = None
    vendor_id: Optional[int] = None
    maintenance_by: Optional[str] = Field(None, max_length=200)


class CloseIn(BaseModel):
    end_date: date
    end_odometer: int = Field(..., ge=0, le=9_999_999)
    closing_remark: Optional[str] = Field(None, max_length=5000)
    lines: list[CloseLineIn] = Field(..., min_length=1, max_length=60)


class BillLineIn(BaseModel):
    repair_type: str = Field(..., min_length=1, max_length=200)
    # A repair missed out at close, added with the bill (2026-12-09), and its type.
    added_at_bill: bool = False
    maintenance_type: Optional[str] = Field(None, max_length=100)
    actual_cost: Optional[str] = None
    # An additional repair's quote, if one was given (the others keep Assign's).
    quoted_cost: Optional[str] = None
    over_reason: Optional[str] = Field(None, max_length=2000)
    maintenance_location: Optional[str] = Field(None, max_length=200)
    maintenance_by_type: Optional[str] = None
    vendor_id: Optional[int] = None
    maintenance_by: Optional[str] = Field(None, max_length=200)
    invoice_number: Optional[str] = Field(None, max_length=100)
    invoice_date: Optional[date] = None
    # The day the bill reached us (2026-12-09).
    bill_received_date: Optional[date] = None


class BillIn(BaseModel):
    lines: list[BillLineIn] = Field(..., min_length=1, max_length=60)


def over_quote(quoted: Optional[Decimal], actual: Optional[Decimal]) -> bool:
    """More than 10% above a real quote (no quote, or a ₹0 quote, can't be "over")."""
    return quoted is not None and quoted > 0 and actual is not None and actual > quoted * (1 + OVER_LIMIT)


def _extra_type(db: Session, name: str, type_name: Optional[str]) -> str:
    """An additional repair's Maintenance Type: any type, as long as the repair is one of its."""
    type_name = (type_name or "").strip()
    if not type_name:
        raise HTTPException(422, f"Pick the maintenance type of {name}.")
    cat = (db.query(models.MaintenanceCategory).options(selectinload(models.MaintenanceCategory.repairs))
           .filter(models.MaintenanceCategory.name == type_name).first())
    if cat is None:
        raise HTTPException(422, f"\"{type_name}\" isn't a maintenance type any more. Pick one from the list.")
    if name not in {r.name for r in cat.repairs}:
        raise HTTPException(422, f"{name} isn't a repair type under {cat.name}. Pick one from the list.")
    return cat.name


@router.post("/{job_id}/close")
def close_job(job_id: int, body: CloseIn, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """Close Maintenance (2026-12-09 split): the work is over — end date and
    odometer, which repairs were done, repairs found during the work. The
    record moves to Resolved → Waiting for Bill; the costs come with Enter
    Bill (bill below), since the bill often arrives later."""

    job = _live(db, job_id)
    label = code(job.code_no or job.id)
    if job.status != "Active":
        raise HTTPException(409, f"{label} is {job.status}, not in progress. The list has been refreshed.")
    today = today_ist()
    # Any end date from the start date on (2026-12-21, user's call; before: any
    # date). Daily notes are needed only up to the end date: a truck that left
    # on the 12th needs no notes for the days after it.
    if body.end_date.year < 2000:
        raise HTTPException(422, "Check the Maintenance End Date.")
    if job.start_date and body.end_date < job.start_date:
        raise HTTPException(422, f"The Maintenance End Date can't be before it started ({job.start_date.strftime('%d-%m-%Y')}).")
    gaps = [d for d in missing_days(job, today) if d <= body.end_date]
    if gaps:
        days = ", ".join(d.strftime("%d-%m-%Y") for d in gaps)
        raise HTTPException(409, f"{label} can't be closed yet: no daily note for {days}. Write {'it' if len(gaps) == 1 else 'them'} first (Log Note).")
    if body.end_odometer < job.odometer:
        raise HTTPException(422, f"The odometer when it left can't be below the reading during the repair ({job.odometer:,} km).")

    # Every repair on the record must be answered (done, or Not done);
    # extra repairs found during the work can be added.
    existing = {l.repair_type: l for l in job.lines}
    seen: set[str] = set()
    for l in body.lines:
        name = l.repair_type.strip()
        if "," in name:
            raise HTTPException(422, f"A repair name can't contain a comma ({name}).")
        if name.lower() in seen:
            raise HTTPException(422, f"{name} is listed twice.")
        seen.add(name.lower())
        row = existing.get(name)
        # A reopened record already has its additional repairs: they come back as additional.
        if not l.added_at_close and (row is None or row.added_at_close):
            raise HTTPException(422, f"{name} isn't on {label}. Add it as a repair found during the work.")
        if l.added_at_close and row is not None and not row.added_at_close:
            raise HTTPException(422, f"{name} is already on {label}.")
        if l.not_done and l.added_at_close:
            raise HTTPException(422, f"{name} was added at close, so it was done: remove it instead.")
    # Repairs found during the work come from Maintenance Management's lists,
    # under any Maintenance Type (2026-12-09).
    extra_types = {l.repair_type.strip(): _extra_type(db, l.repair_type.strip(), l.maintenance_type)
                   for l in body.lines if l.added_at_close}
    missing = [n for n, r in existing.items() if not r.added_at_close and n.lower() not in seen]
    if missing:
        raise HTTPException(422, f"Say whether {missing[0]} was done, or mark it Not done.")
    if all(l.not_done for l in body.lines):
        raise HTTPException(422, "Every repair is marked Not done. If nothing was done, delete the record instead.")

    # Additional repairs dropped on a reopened record go.
    for r in [r for n, r in existing.items() if r.added_at_close and n.lower() not in seen]:
        job.lines.remove(r)
    for l in body.lines:
        name = l.repair_type.strip()
        row = existing.get(name)
        if l.added_at_close:
            if row is None:
                row = models.MaintenanceJobLine(position=len(job.lines), repair_type=name, added_at_close=True)
                job.lines.append(row)
            by_type = l.maintenance_by_type if l.maintenance_by_type in ("Vendor", "Individual") else None
            row.maintenance_type = extra_types[name]
            row.quoted_cost = _money(l.quoted_cost, name)
            row.maintenance_location = (l.maintenance_location or "").strip() or None
            row.maintenance_by_type = by_type
            row.vendor_id = l.vendor_id if by_type == "Vendor" else None
            row.maintenance_by = (l.maintenance_by or "").strip() or None
        row.not_done = l.not_done
        if l.not_done:
            row.actual_cost = None
            row.over_reason = None
        # A reopened record keeps its earlier bill to start from (Enter Bill Details fills it in).

    job.status = "Resolved"
    job.end_date = body.end_date
    job.end_odometer = body.end_odometer
    job.closing_remark = (body.closing_remark or "").strip() or None
    job.closed_at = datetime.now(timezone.utc).replace(tzinfo=None)
    job.closed_by = user.name
    job.bill_pending = True
    job.bill_at = job.bill_by = None
    done = [l.repair_type for l in job.lines if not l.not_done and not l.added_at_close]
    skipped = [l.repair_type for l in job.lines if l.not_done]
    extra = [f"{l.repair_type} ({l.maintenance_type or job.maintenance_type})" for l in job.lines if l.added_at_close]
    hub_log.add(db, "active", "Maintenance closed", user, job=job, details="\n".join(filter(None, [
        f"End date: {body.end_date:%d-%m-%Y} · odometer out {body.end_odometer:,} km",
        f"Done: {', '.join(done)}" if done else "",
        f"Not done: {', '.join(skipped)}" if skipped else "",
        f"Found during the work: {', '.join(extra)}" if extra else "",
        f"Closing remark: {job.closing_remark}" if job.closing_remark else "",
        "Moved to Resolved Maintenance, waiting for the bill"])))
    db.commit()
    emit("maintenance_job_updated", {"id": job.id})
    return _out(db.get(models.MaintenanceJob, job.id))


@router.post("/{job_id}/bill")
def enter_bill(job_id: int, body: BillIn, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """Resolved Maintenance → Enter Bill Details: each done repair's actual
    cost (the quote stays for comparison; more than 10% over needs a reason),
    who did it and the invoice. Can be entered again until it's sent for
    approval, and after a rejection. Then View Maintenance Record → Send."""
    job = _live(db, job_id)
    bill_before, billed_before = hub_log.bill_lines(job), job.bill_at is not None
    label = code(job.code_no or job.id)
    if job.status != "Resolved":
        raise HTTPException(409, f"{label} isn't closed yet. Close it on Active Maintenance first.")
    if not job.bill_pending and not _can_send(job):
        raise HTTPException(409, f"{label} is already with Maintenance Approvals: its bill can't change here.")

    # Repairs missed out at close can be added with the bill (2026-12-09); added
    # before and left out now, they go.
    by_name = {l.repair_type: l for l in job.lines}
    seen: set[str] = set()
    for l in body.lines:
        name = l.repair_type.strip()
        if "," in name:
            raise HTTPException(422, f"A repair name can't contain a comma ({name}).")
        if name.lower() in seen:
            raise HTTPException(422, f"{name} is listed twice.")
        seen.add(name.lower())
        row = by_name.get(name)
        if l.added_at_bill:
            if row is not None and not row.added_at_bill:
                raise HTTPException(422, f"{name} is already on {label}"
                                         f"{' (marked Not done: Reopen it to change that)' if row.not_done else ''}.")
        elif row is None or row.not_done or row.added_at_bill:
            raise HTTPException(422, f"{name} isn't a done repair on {label}.")
    missing = [l.repair_type for l in job.lines
               if not l.not_done and not l.added_at_bill and l.repair_type.lower() not in seen]
    if missing:
        raise HTTPException(422, f"Enter the actual cost of {missing[0]}.")
    bill_types = {l.repair_type.strip(): _extra_type(db, l.repair_type.strip(), l.maintenance_type)
                  for l in body.lines if l.added_at_bill}
    for r in [r for r in job.lines if r.added_at_bill and r.repair_type.lower() not in seen]:
        job.lines.remove(r)
    for l in body.lines:
        name = l.repair_type.strip()
        if l.added_at_bill and name not in by_name:
            row = models.MaintenanceJobLine(position=len(job.lines), repair_type=name, added_at_close=True, added_at_bill=True)
            job.lines.append(row)
            by_name[name] = row
        if l.added_at_bill:
            by_name[name].maintenance_type = bill_types[name]
    done_rows = {l.repair_type: l for l in job.lines if not l.not_done}

    for l in body.lines:
        name = l.repair_type.strip()
        row = done_rows[name]
        actual = _money(l.actual_cost, name)
        if actual is None:
            raise HTTPException(422, f"Enter the actual cost of {name}.")
        if row.added_at_close:
            row.quoted_cost = _money(l.quoted_cost, name)
        reason = (l.over_reason or "").strip() or None
        if over_quote(row.quoted_cost, actual) and not reason:
            raise HTTPException(422, f"{name} cost more than 10% above its quote: say why.")
        by_type = l.maintenance_by_type if l.maintenance_by_type in ("Vendor", "Individual") else None
        row.actual_cost = actual
        row.over_reason = reason
        row.maintenance_location = (l.maintenance_location or "").strip() or None
        row.maintenance_by_type = by_type
        row.vendor_id = l.vendor_id if by_type == "Vendor" else None
        row.maintenance_by = (l.maintenance_by or "").strip() or None
        row.invoice_number = (l.invoice_number or "").strip() or None
        row.invoice_date = l.invoice_date
        received = l.bill_received_date
        if received and received > today_ist():
            raise HTTPException(422, f"{name}: the Bill Received Date can't be in the future.")
        if received and l.invoice_date and received < l.invoice_date:
            raise HTTPException(422, f"{name}: the bill can't be received before its Invoice Date.")
        row.bill_received_date = received

    job.bill_pending = False
    job.bill_at = datetime.now(timezone.utc).replace(tzinfo=None)
    job.bill_by = user.name
    bill_after = hub_log.bill_lines(job)
    if billed_before:
        hub_log.add(db, "resolved", "Bill edited", user, job=job,
                    details=hub_log.diff(bill_before, bill_after) or "Saved with no changes")
    else:
        hub_log.add(db, "resolved", "Bill entered", user, job=job,
                    details="\n".join(f"{k}: {v}" for k, v in bill_after.items()))
    db.commit()
    emit("maintenance_job_updated", {"id": job.id})
    return _out(db.get(models.MaintenanceJob, job.id))


@router.post("/{job_id}/reopen")
def reopen_job(job_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """Resolved Maintenance → Rejected → Reopen (2026-12-09): back to Active
    Maintenance, so the work part (done / not done, additional repairs, end
    date, odometer, closing remark) can be fixed and closed again. What was
    entered stays to start from; daily notes are needed again from today.
    The rejected request stays on Maintenance Approvals as history."""
    job = _live(db, job_id)
    label = code(job.code_no or job.id)
    if job.status != "Resolved" or job.request is None or job.request.status != "Rejected":
        raise HTTPException(409, f"Only a rejected record can be reopened, and {label} isn't one. The list has been refreshed.")
    job.status = "Active"
    job.closed_at = job.closed_by = None
    job.bill_pending = False
    job.reopened_at = datetime.now(timezone.utc).replace(tzinfo=None)
    job.reopened_by = user.name
    job.notes_from = today_ist()
    hub_log.add(db, "resolved", "Reopened", user, job=job,
                details=f"Back to Active Maintenance. Rejected because: {job.request.reject_reason or '—'}")
    db.commit()
    emit("maintenance_job_updated", {"id": job.id})
    return _out(db.get(models.MaintenanceJob, job.id))


# ── Resolved → View Maintenance Record → Send for Approval ───────────────────

def _can_send(job: models.MaintenanceJob) -> bool:
    """Resolved and not with Maintenance Approvals yet (or sent back as Rejected)."""
    return job.status == "Resolved" and (job.request_id is None or (job.request is not None and job.request.status == "Rejected"))


@router.post("/{job_id}/send-for-approval")
def send_for_approval(job_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """The actual costs go to Maintenance Approvals as a request, exactly like
    the old Update Maintenance Record form; once Admin or Accounts approves,
    they reach the truck's record, the P&L, vendors and reminders. The proof
    files are copied onto the request. A rejected one can be sent again."""
    from routers.maintenance_requests import NORMAL, _changed, _payload_json, _prepared
    import schemas

    job = _live(db, job_id)
    label = code(job.code_no or job.id)
    if job.status != "Resolved":
        raise HTTPException(409, f"{label} isn't closed yet. Close it on Active Maintenance first.")
    if job.bill_pending:
        raise HTTPException(409, f"{label} is waiting for its bill. Enter Bill Details first.")
    if not _can_send(job):
        raise HTTPException(409, f"{label} is already with Maintenance Approvals. The list has been refreshed.")
    done = [l for l in job.lines if not l.not_done and l.actual_cost is not None]
    if not done:
        raise HTTPException(409, f"{label} has no repair with an actual cost.")
    # The reminder goes with it if it's still ahead of the truck.
    truck = db.get(models.Truck, job.truck_id)
    floor = max(int(truck.odometer or 0) if truck else 0, job.end_odometer or 0, job.odometer)
    remind = job.remind_at_odometer if job.remind_at_odometer and job.remind_at_odometer > floor else None
    notes = [job.remarks]
    if job.closing_remark:
        notes.append(f"Closing: {job.closing_remark}")
    items = [schemas.MaintenanceItemIn(
        repair_type=l.repair_type,
        maintenance_type=l.maintenance_type if l.maintenance_type and l.maintenance_type != job.maintenance_type else None,
        cost=l.actual_cost, maintenance_location=l.maintenance_location,
        maintenance_by_type=l.maintenance_by_type if l.maintenance_by_type in ("Vendor", "Individual") else None,
        vendor_id=l.vendor_id, maintenance_by=l.maintenance_by,
        invoice_number=l.invoice_number, invoice_date=l.invoice_date,
        bill_received_date=l.bill_received_date,
    ) for l in done]
    payload = _prepared(db, schemas.MaintenanceRecordCreate(
        truck_id=job.truck_id, date=job.start_date or job.record_date, maintenance_end_date=job.end_date,
        odometer=job.odometer, maintenance_type=job.maintenance_type,
        repair_type=", ".join(l.repair_type for l in done)[:1000],
        compliant=job.compliant, description=f"{label} · " + "\n".join(notes),
        remind_at_odometer=remind, items=items,
    ), need_cost=True)
    req = models.MaintenanceRequest(
        truck_id=job.truck_id, source="Maintenance Hub", payload=_payload_json(payload), status="Pending", kind=NORMAL,
        submitted_by_id=user.id, submitted_by_name=user.name, submitted_by_role=user.role,
    )
    db.add(req)
    db.flush()
    for p in db.query(models.MaintenanceJobProof).options(undefer(models.MaintenanceJobProof.data)) \
            .filter(models.MaintenanceJobProof.job_id == job.id).all():
        db.add(models.MaintenanceRequestProof(request_id=req.id, kind=p.kind, file_name=p.file_name,
                                              size_bytes=p.size_bytes, data=p.data, uploaded_by_name=p.uploaded_by_name))
    job.request_id = req.id
    job.sent_at = datetime.now(timezone.utc).replace(tzinfo=None)
    job.sent_by = user.name
    total = sum((l.actual_cost for l in done), Decimal("0"))
    hub_log.add(db, "resolved", "Sent for approval", user, job=job,
                details=f"{len(done)} repair{'' if len(done) == 1 else 's'}, actual total ₹{total:,.2f}".replace(".00", "")
                + f" · {len(job.proofs)} proof file{'' if len(job.proofs) == 1 else 's'}")
    db.commit()
    db.expire_all()
    emit("maintenance_job_updated", {"id": job.id})
    _changed()
    out = _out(db.get(models.MaintenanceJob, job.id))
    out["reminder_dropped"] = bool(job.remind_at_odometer) and remind is None
    return out


# ── Proof of Payment on the record (before it's sent) ────────────────────────

def _proof_out(p: models.MaintenanceJobProof) -> dict:
    return {"id": p.id, "kind": p.kind, "file_name": p.file_name, "size_bytes": p.size_bytes,
            "uploaded_by_name": p.uploaded_by_name, "created_at": p.created_at.isoformat() if p.created_at else None}


@router.get("/{job_id}/proofs")
def list_proofs(job_id: int, db: Session = Depends(get_db), _: TokenUser = Depends(viewer)) -> list[dict]:
    job = _live(db, job_id)
    return [_proof_out(p) for p in job.proofs]


@router.get("/{job_id}/proofs/{proof_id}")
def download_proof(job_id: int, proof_id: int, db: Session = Depends(get_db), _: TokenUser = Depends(viewer)):
    from routers.maintenance import _proof_mime
    p = (db.query(models.MaintenanceJobProof).options(undefer(models.MaintenanceJobProof.data))
         .filter(models.MaintenanceJobProof.id == proof_id, models.MaintenanceJobProof.job_id == job_id).first())
    if not p:
        raise HTTPException(404, "That file no longer exists.")
    mime = _proof_mime(p.data) or ("application/pdf" if p.kind == "pdf" else "application/octet-stream")
    return Response(content=p.data, media_type=mime, headers={
        "Content-Disposition": f'inline; filename="{p.file_name.replace(chr(34), "")}"',
        "X-Content-Type-Options": "nosniff"})


def _proofs_open(job: models.MaintenanceJob) -> None:
    if job.status not in ("Active", "Resolved") or not _can_send(job):
        raise HTTPException(409, f"{code(job.code_no or job.id)} is already with Maintenance Approvals: its files can't change here.")


@router.post("/{job_id}/proofs", status_code=201)
async def upload_proof(job_id: int, file: UploadFile = File(...), db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    """Same limits as everywhere: 5 images + 3 PDFs, 10 MB each, type checked by the real bytes."""
    from routers.maintenance import PROOF_IMAGE_MIMES, PROOF_MAX_BYTES, PROOF_MAX_IMAGES, PROOF_MAX_PDFS, _proof_mime
    data = await file.read(PROOF_MAX_BYTES + 1)
    if len(data) > PROOF_MAX_BYTES:
        raise HTTPException(413, f"File too large. Each proof can be at most {PROOF_MAX_BYTES // (1024 * 1024)} MB.")
    if not data:
        raise HTTPException(400, "The file is empty.")
    mime = _proof_mime(data)
    if mime in PROOF_IMAGE_MIMES:
        kind, limit = "image", PROOF_MAX_IMAGES
    elif mime == "application/pdf":
        kind, limit = "pdf", PROOF_MAX_PDFS
    else:
        raise HTTPException(415, "Only images (JPG, PNG, WEBP, GIF, BMP) and PDF files can be uploaded as Proof of Payment.")
    job = _live(db, job_id)
    _proofs_open(job)
    if sum(1 for p in job.proofs if p.kind == kind) >= limit:
        raise HTTPException(400, f"This record already has the maximum of {limit} {'images' if kind == 'image' else 'PDFs'}.")
    name = (file.filename or ("proof.jpg" if kind == "image" else "proof.pdf")).replace("\\", "/").split("/")[-1][:255]
    p = models.MaintenanceJobProof(job_id=job.id, kind=kind, file_name=name, size_bytes=len(data), data=data,
                                   uploaded_by_name=user.name)
    db.add(p)
    hub_log.add(db, hub_log.page_of(job), "Proof of Payment added", user, job=job, details=name)
    db.commit()
    db.refresh(p)
    emit("maintenance_job_updated", {"id": job.id})
    return _proof_out(p)


@router.delete("/{job_id}/proofs/{proof_id}")
def delete_proof(job_id: int, proof_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(hub)) -> dict:
    job = _live(db, job_id)
    p = db.query(models.MaintenanceJobProof).filter(models.MaintenanceJobProof.id == proof_id,
                                                    models.MaintenanceJobProof.job_id == job.id).first()
    if not p:
        raise HTTPException(404, "That file no longer exists.")
    _proofs_open(job)
    hub_log.add(db, hub_log.page_of(job), "Proof of Payment removed", user, job=job, details=p.file_name)
    db.delete(p)
    db.commit()
    emit("maintenance_job_updated", {"id": job.id})
    return {"ok": True}
