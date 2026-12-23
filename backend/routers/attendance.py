import calendar as _calendar
from datetime import date as date_type, datetime, timezone, timedelta
from zoneinfo import ZoneInfo
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session
from database import get_db
import models, schemas
from websocket_manager import emit
from security import get_current_user, require_roles, TokenUser
import settings_store
import activity_tracker
from attendance_start import before_start_message, start_of
from routers.finance import CLEANER_BATTA_STATUSES, WORKSHOP_BATTA_STATUSES

_IST = ZoneInfo("Asia/Kolkata")

def _today_ist() -> date_type:
    return datetime.now(_IST).date()


def _holiday_dates_in_range(db: Session, start: date_type, end: date_type) -> set:
    """Government/company holiday dates (from the Holiday master) within [start, end]."""
    rows = db.query(models.Holiday.date).filter(
        models.Holiday.date >= start,
        models.Holiday.date <= end,
    ).all()
    return {r[0] for r in rows}


def _non_working_dates(start: date_type, end: date_type, holiday_dates: set) -> set:
    """All non-working staff days in [start, end] = Sundays ∪ government holidays.
    (Python weekday(): Monday=0 … Sunday=6.)"""
    result = set(d for d in holiday_dates if start <= d <= end)
    d = start
    while d <= end:
        if d.weekday() == 6:  # Sunday
            result.add(d)
        d += timedelta(days=1)
    return result

def _assert_editable_date(record_date, user: Optional[TokenUser] = None, bypass_lock: bool = False) -> None:
    """Raise 403 if record_date is older than today−2 days (IST).
    Admin users and dates with an approved late-entry log bypass this restriction."""
    if user and user.role == "Admin":
        return
    if bypass_lock:
        return
    if isinstance(record_date, str):
        record_date = date_type.fromisoformat(record_date)
    cutoff = _today_ist() - timedelta(days=2)
    if record_date < cutoff:
        raise HTTPException(
            403,
            f"Attendance for {record_date} is locked — only today and the past 2 days can be edited.",
        )

router = APIRouter(prefix="/attendance", tags=["Attendance"])


# ---------------------------------------------------------------------------
# Attendance Summary (date-range report)
# ---------------------------------------------------------------------------

@router.get("/summary", response_model=list[schemas.AttendanceSummaryOut])
def attendance_summary(
    category: str = Query(..., description="'driver' or 'staff'"),
    date_from: str = Query(..., alias="from"),
    date_to: str = Query(..., alias="to"),
    db: Session = Depends(get_db),
):
    if category not in ("driver", "staff"):
        raise HTTPException(400, "category must be 'driver' or 'staff'")

    try:
        start = date_type.fromisoformat(date_from)
        end = date_type.fromisoformat(date_to)
    except ValueError:
        raise HTTPException(400, "from/to must be valid dates (YYYY-MM-DD)")
    if end < start:
        raise HTTPException(400, "'to' date cannot be before 'from' date")
    total_days = (end - start).days + 1

    result = []
    if category == "driver":
        people = db.query(models.Driver).order_by(models.Driver.name).all()
        records = db.query(models.DriverAttendance).filter(
            models.DriverAttendance.date >= start,
            models.DriverAttendance.date <= end,
        ).all()
        by_person: dict[str, list] = {}
        for r in records:
            by_person.setdefault(r.driver_id, []).append(r)
        for p in people:
            recs = by_person.get(p.driver_id, [])
            # Days before they joined aren't theirs to mark (attendance_start.py).
            first = max(start, start_of(p) or start)
            if first > end and not recs:
                continue
            my_days = max((end - first).days + 1, 0)
            counts = {"On Trip": 0, "On Halt": 0, "Leave": 0, "On Workshop": 0}
            for r in recs:
                if r.status in counts:
                    counts[r.status] += 1
            marked = sum(counts.values())
            marked_in_range = sum(1 for r in recs if r.status in counts and r.date >= first)
            result.append(schemas.AttendanceSummaryOut(
                id=str(p.id), code=p.driver_id, name=p.name,
                on_trip=counts["On Trip"], on_halt=counts["On Halt"],
                leave=counts["Leave"], on_workshop=counts["On Workshop"],
                not_marked=max(my_days - marked_in_range, 0), total_days=max(my_days, marked),
                attendance_from=start_of(p),
            ))
    else:
        people = db.query(models.Staff).order_by(models.Staff.name).all()
        records = db.query(models.StaffAttendance).filter(
            models.StaffAttendance.date >= start,
            models.StaffAttendance.date <= end,
        ).all()
        # Staff working days exclude Sundays and government/company holidays.
        staff_non_working = len(_non_working_dates(start, end, _holiday_dates_in_range(db, start, end)))
        staff_working_days = max(total_days - staff_non_working, 0)
        by_person: dict[int, list] = {}
        for r in records:
            by_person.setdefault(r.staff_id, []).append(r)
        holiday_set = _holiday_dates_in_range(db, start, end)
        for p in people:
            recs = by_person.get(p.id, [])
            # Days before they joined aren't theirs to mark (attendance_start.py).
            first = max(start, start_of(p) or start)
            if first > end and not recs:
                continue
            my_working = staff_working_days if first == start else (
                0 if first > end else
                (end - first).days + 1 - len(_non_working_dates(first, end, {d for d in holiday_set if d >= first})))
            counts = {"Present": 0, "Absent": 0, "On Leave": 0}
            for r in recs:
                if r.status in counts:
                    counts[r.status] += 1
            marked = sum(counts.values())
            marked_in_range = sum(1 for r in recs if r.status in counts and r.date >= first)
            result.append(schemas.AttendanceSummaryOut(
                id=str(p.id), code=p.staff_id, name=p.name,
                present=counts["Present"], absent=counts["Absent"], on_leave=counts["On Leave"],
                not_marked=max(my_working - marked_in_range, 0), total_days=max(my_working, 0),
                attendance_from=start_of(p),
            ))
    return result
@router.get("/latest-date")
def get_latest_attendance_date(
    category: str = Query(..., description="'driver' or 'staff'"),
    db: Session = Depends(get_db)
):
    if category == "driver":
        latest = db.query(models.DriverAttendance.date).order_by(models.DriverAttendance.date.desc()).first()
    elif category == "staff":
        latest = db.query(models.StaffAttendance.date).order_by(models.StaffAttendance.date.desc()).first()
    else:
        raise HTTPException(400, "category must be 'driver' or 'staff'")
    
    return {"latest_date": latest[0] if latest else None}



# ---------------------------------------------------------------------------
# Driver Attendance
# ---------------------------------------------------------------------------

@router.get("/drivers/edit-events", response_model=list[schemas.DriverAttendanceEditEventListOut])
def list_driver_attendance_edit_events(db: Session = Depends(get_db)):
    """Every mark/remark event ever logged, across every driver — the
    page-wide "Edit History" log on Driver Attendance. Most recent first.
    Registered before GET /drivers (no {id} path param on this router to
    collide with, but kept consistent with the rest of the codebase)."""
    return (
        db.query(models.DriverAttendanceEditEvent)
        .order_by(models.DriverAttendanceEditEvent.created_at.desc(), models.DriverAttendanceEditEvent.id.desc())
        .all()
    )


@router.get("/drivers", response_model=list[schemas.DriverAttendanceOut])
def list_driver_attendance(
    date: Optional[str] = Query(None, description="Filter by exact date YYYY-MM-DD"),
    driver_id: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None, description="Range start YYYY-MM-DD (inclusive)"),
    date_to: Optional[str] = Query(None, description="Range end YYYY-MM-DD (inclusive)"),
    db: Session = Depends(get_db),
):
    q = db.query(models.DriverAttendance)
    if date:
        q = q.filter(models.DriverAttendance.date == date)
    else:
        if date_from:
            q = q.filter(models.DriverAttendance.date >= date_from)
        if date_to:
            q = q.filter(models.DriverAttendance.date <= date_to)
    if driver_id:
        q = q.filter(models.DriverAttendance.driver_id == driver_id)
    rows = q.order_by(models.DriverAttendance.date.asc(), models.DriverAttendance.id.asc()).all()
    return _with_proof(db, rows)


def _proof_query(db: Session, pairs: set):
    """The newest app selfie per (driver, day), without the picture itself."""
    P = models.DriverAttendancePhoto
    if not pairs:
        return {}
    days = {d for _, d in pairs}
    found = {}
    for p in (db.query(P).filter(P.date.in_(days), P.driver_id.in_({d for d, _ in pairs}))
              .order_by(P.created_at.asc(), P.id.asc()).all()):
        if (p.driver_id, p.date) in pairs:
            found[(p.driver_id, p.date)] = p   # newest wins
    return found


def _with_proof(db: Session, rows):
    """Driver Attendance rows as DriverAttendanceOut, each with its Proof."""
    found = _proof_query(db, {(r.driver_id, r.date) for r in rows})
    out = []
    for r in rows:
        item = schemas.DriverAttendanceOut.model_validate(r)
        p = found.get((r.driver_id, r.date))
        if p is not None:
            item.proof = schemas.DriverAttendanceProofOut(
                taken_at=p.created_at.replace(tzinfo=timezone.utc) if p.created_at else None,
                latitude=float(p.latitude) if p.latitude is not None else None,
                longitude=float(p.longitude) if p.longitude is not None else None,
                accuracy_m=p.accuracy_m,
            )
        out.append(item)
    return out


@router.get("/drivers/{record_id}/photo")
def driver_attendance_photo(record_id: int, db: Session = Depends(get_db)):
    """The selfie the driver sent from the app for this day (Proof column)."""
    from fastapi import Response
    from routers.files import _sniff_mime

    row = db.get(models.DriverAttendance, record_id)
    if row is None:
        raise HTTPException(404, "Attendance record not found")
    P = models.DriverAttendancePhoto
    data = (db.query(P.photo).filter(P.driver_id == row.driver_id, P.date == row.date)
            .order_by(P.created_at.desc(), P.id.desc()).limit(1).scalar())
    if not data:
        raise HTTPException(404, "No photo uploaded for this day")
    return Response(content=data, media_type=_sniff_mime(data) or "image/jpeg", headers={
        "Content-Disposition": 'inline; filename="attendance-selfie.jpg"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    })


def _vehicle_type_for(status: str, container_specification: Optional[str]) -> Optional[str]:
    """A day that earns Cleaner Batta needs a vehicle type (it sets the fee);
    any other day has none."""
    if status not in CLEANER_BATTA_STATUSES:
        return None
    if not container_specification:
        raise HTTPException(400, "Select which vehicle the driver is driving.")
    return container_specification


def _workshop_advance_for(db: Session, status: str, amount: Optional[float]) -> Optional[float]:
    """An On Workshop day needs the advance paid (0 if none), up to the max
    amount set by the Admins; any other day has none."""
    if status not in WORKSHOP_BATTA_STATUSES:
        return None
    if amount is None:
        raise HTTPException(400, "Enter the advance paid to the driver.")
    max_amount = settings_store.driver_advance_max(db)
    if not 0 <= amount <= max_amount:
        raise HTTPException(400, f"Advance paid must be between 0 and {max_amount:g}.")
    return round(amount, 2)


@router.post("/drivers", response_model=schemas.DriverAttendanceOut, status_code=201, dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def mark_driver_attendance(payload: schemas.DriverAttendanceCreate, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    values = {**payload.model_dump(),
              "container_specification": _vehicle_type_for(payload.status, payload.container_specification),
              "workshop_advance": _workshop_advance_for(db, payload.status, payload.workshop_advance)}
    late_entry_exists = db.query(models.DriverAttendanceLateEntryLog).filter(
        models.DriverAttendanceLateEntryLog.date == payload.date
    ).first() is not None
    _assert_editable_date(payload.date, user, bypass_lock=late_entry_exists)
    existing = db.query(models.DriverAttendance).filter(
        models.DriverAttendance.driver_id == payload.driver_id,
        models.DriverAttendance.date == payload.date,
    ).first()
    driver = db.query(models.Driver).filter(models.Driver.driver_id == payload.driver_id).first()
    driver_name = driver.name if driver else payload.driver_id
    # A day before the driver joined can't be marked; a day already marked stays editable.
    if not existing and driver and (why := before_start_message(driver, payload.date)):
        raise HTTPException(400, why)
    if existing:
        for field, value in values.items():
            setattr(existing, field, value)
        db.add(models.DriverAttendanceEditEvent(
            driver_id=payload.driver_id, driver_name=driver_name, date=payload.date,
            event="Attendance Updated", actor_name=user.name, actor_role=user.role,
        ))
        db.commit()
        db.refresh(existing)
        emit("attendance_updated", {})
        return _with_proof(db, [existing])[0]
    record = models.DriverAttendance(**values)
    db.add(record)
    db.add(models.DriverAttendanceEditEvent(
        driver_id=payload.driver_id, driver_name=driver_name, date=payload.date,
        event="Attendance Marked", actor_name=user.name, actor_role=user.role,
    ))
    db.commit()
    db.refresh(record)
    emit("attendance_updated", {})
    return _with_proof(db, [record])[0]


@router.put("/drivers/{record_id}", response_model=schemas.DriverAttendanceOut, dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def update_driver_attendance(record_id: int, payload: schemas.DriverAttendanceUpdate, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    record = db.get(models.DriverAttendance, record_id)
    if not record:
        raise HTTPException(404, "Attendance record not found")
    late_entry_exists = db.query(models.DriverAttendanceLateEntryLog).filter(
        models.DriverAttendanceLateEntryLog.date == record.date
    ).first() is not None
    _assert_editable_date(record.date, user, bypass_lock=late_entry_exists)
    for field, value in payload.model_dump(exclude_unset=True).items():
        setattr(record, field, value)
    record.container_specification = _vehicle_type_for(record.status, payload.container_specification)
    record.workshop_advance = _workshop_advance_for(db, record.status, payload.workshop_advance)
    record.marked_at = datetime.now(timezone.utc)
    driver = db.query(models.Driver).filter(models.Driver.driver_id == record.driver_id).first()
    db.add(models.DriverAttendanceEditEvent(
        driver_id=record.driver_id, driver_name=driver.name if driver else record.driver_id, date=record.date,
        event="Attendance Updated", actor_name=user.name, actor_role=user.role,
    ))
    db.commit()
    db.refresh(record)
    emit("attendance_updated", {})
    return _with_proof(db, [record])[0]


@router.get("/drivers/late-entry-log", response_model=list[schemas.DriverLateEntryLogOut])
def list_driver_late_entry_logs(
    date: Optional[str] = Query(None, description="Filter by exact date YYYY-MM-DD"),
    db: Session = Depends(get_db),
):
    q = db.query(models.DriverAttendanceLateEntryLog)
    if date:
        q = q.filter(models.DriverAttendanceLateEntryLog.date == date)
    return q.order_by(models.DriverAttendanceLateEntryLog.date.desc()).all()


@router.post("/drivers/late-entry-log", response_model=schemas.DriverLateEntryLogOut, status_code=201, dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def create_driver_late_entry_log(payload: schemas.DriverLateEntryLogCreate, db: Session = Depends(get_db)):
    """Creates a date-level late-entry log record. This unlocks normal attendance marking
    for that date (bypasses the 2-day lock) and gives admin visibility into why it was late."""
    existing = db.query(models.DriverAttendanceLateEntryLog).filter(
        models.DriverAttendanceLateEntryLog.date == payload.date
    ).first()
    if existing:
        return existing
    log = models.DriverAttendanceLateEntryLog(date=payload.date, remark=payload.remark)
    db.add(log)
    db.commit()
    db.refresh(log)
    return log


# ---------------------------------------------------------------------------
# Driver Attendance Remarks
# ---------------------------------------------------------------------------

@router.get("/drivers/remarks", response_model=list[schemas.DriverAttendanceRemarkOut])
def list_driver_remarks(
    driver_id: Optional[str] = Query(None),
    date: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None, alias="from"),
    date_to: Optional[str] = Query(None, alias="to"),
    db: Session = Depends(get_db),
):
    q = db.query(models.DriverAttendanceRemark)
    if driver_id:
        q = q.filter(models.DriverAttendanceRemark.driver_id == driver_id)
    if date:
        q = q.filter(models.DriverAttendanceRemark.date == date)
    if date_from:
        q = q.filter(models.DriverAttendanceRemark.date >= date_from)
    if date_to:
        q = q.filter(models.DriverAttendanceRemark.date <= date_to)
    return q.order_by(models.DriverAttendanceRemark.date.asc(), models.DriverAttendanceRemark.created_at.asc()).all()


@router.post("/drivers/remarks", response_model=schemas.DriverAttendanceRemarkOut, status_code=201, dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def add_driver_remark(payload: schemas.DriverAttendanceRemarkCreate, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    late_entry_exists = db.query(models.DriverAttendanceLateEntryLog).filter(
        models.DriverAttendanceLateEntryLog.date == payload.date
    ).first() is not None
    _assert_editable_date(payload.date, user, bypass_lock=late_entry_exists)
    remark = models.DriverAttendanceRemark(**payload.model_dump())
    db.add(remark)
    driver = db.query(models.Driver).filter(models.Driver.driver_id == payload.driver_id).first()
    db.add(models.DriverAttendanceEditEvent(
        driver_id=payload.driver_id, driver_name=driver.name if driver else payload.driver_id, date=payload.date,
        event="Remark Added", actor_name=user.name, actor_role=user.role,
    ))
    db.commit()
    db.refresh(remark)
    emit("attendance_updated", {})
    return remark


@router.put("/drivers/remarks/{remark_id}", response_model=schemas.DriverAttendanceRemarkOut, dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def update_driver_remark(remark_id: int, payload: schemas.DriverAttendanceRemarkUpdate, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    remark = db.get(models.DriverAttendanceRemark, remark_id)
    if not remark:
        raise HTTPException(404, "Remark not found")
    late_entry_exists = db.query(models.DriverAttendanceLateEntryLog).filter(
        models.DriverAttendanceLateEntryLog.date == remark.date
    ).first() is not None
    _assert_editable_date(remark.date, user, bypass_lock=late_entry_exists)
    remark.remark = payload.remark
    driver = db.query(models.Driver).filter(models.Driver.driver_id == remark.driver_id).first()
    db.add(models.DriverAttendanceEditEvent(
        driver_id=remark.driver_id, driver_name=driver.name if driver else remark.driver_id, date=remark.date,
        event="Remark Edited", actor_name=user.name, actor_role=user.role,
    ))
    db.commit()
    db.refresh(remark)
    emit("attendance_updated", {})
    return remark


@router.delete("/drivers/remarks/{remark_id}", status_code=204, dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def delete_driver_remark(remark_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    remark = db.get(models.DriverAttendanceRemark, remark_id)
    if not remark:
        raise HTTPException(404, "Remark not found")
    late_entry_exists = db.query(models.DriverAttendanceLateEntryLog).filter(
        models.DriverAttendanceLateEntryLog.date == remark.date
    ).first() is not None
    _assert_editable_date(remark.date, user, bypass_lock=late_entry_exists)
    driver = db.query(models.Driver).filter(models.Driver.driver_id == remark.driver_id).first()
    db.add(models.DriverAttendanceEditEvent(
        driver_id=remark.driver_id, driver_name=driver.name if driver else remark.driver_id, date=remark.date,
        event="Remark Deleted", actor_name=user.name, actor_role=user.role,
    ))
    db.delete(remark)
    db.commit()
    emit("attendance_updated", {})


# ---------------------------------------------------------------------------
# Staff Attendance
# ---------------------------------------------------------------------------

@router.post("/staff/self-mark", response_model=schemas.StaffAttendanceOut, status_code=201)
def self_mark_staff_attendance(payload: schemas.StaffSelfMarkCreate, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """
    Self-service endpoint used by the Mark Attendance page.
    Always marks attendance for TODAY (IST) — the client cannot supply a date.
    Creates a new record; rejects if today's record already exists (one mark per day).
    Records check_in_time (IST HH:MM AM/PM) when status is Present.
    """
    # Without this, any authenticated user could pass a different staff_id in the
    # body and create a fabricated attendance record for someone else — the
    # frontend always sends the caller's own id, but the API itself enforced
    # nothing. Admin may still mark on behalf of anyone via the admin-override
    # endpoints (POST/PUT /staff), which now require the Admin role instead.
    if current_user.role != "Admin" and current_user.id != payload.staff_id:
        raise HTTPException(403, "You can only mark your own attendance.")
    today = _today_ist()
    # Sundays and government/company holidays are non-working days — nobody is
    # required to mark one (see get_staff_self_summary's working_days, which
    # still excludes them). But not everyone is off: Maintenance, Yard
    # Supervisor and others genuinely work through them, so marking is no
    # longer blocked outright — just optional, same self-mark flow as any
    # other day for whoever actually is working.
    existing = db.query(models.StaffAttendance).filter(
        models.StaffAttendance.staff_id == payload.staff_id,
        models.StaffAttendance.date == today,
    ).first()
    if existing:
        raise HTTPException(400, "Attendance already marked for today. Use close-shift to record shift end.")
    staff = db.get(models.Staff, payload.staff_id)
    if not staff:
        raise HTTPException(404, "Staff member not found.")
    if why := before_start_message(staff, today):
        raise HTTPException(400, why)
    now_ist = datetime.now(_IST)
    check_in = now_ist.strftime("%I:%M %p") if payload.status == "Present" else None
    record = models.StaffAttendance(
        staff_id=payload.staff_id,
        staff_name=staff.name,
        date=today,
        status=payload.status,
        check_in_time=check_in,
        marked_at=datetime.now(timezone.utc),
        source="Web",
    )
    db.add(record)
    db.commit()
    db.refresh(record)
    emit("attendance_updated", {"staff_id": payload.staff_id})
    return record


def shift_start_ist(record: models.StaffAttendance) -> Optional[datetime]:
    """The check-in moment of a shift, in IST, or None if it can't be read."""
    if not record.check_in_time:
        return None
    try:
        clock = datetime.strptime(record.check_in_time, "%I:%M %p").time()
    except ValueError:
        return None
    return datetime.combine(record.date, clock, tzinfo=_IST)


def _activity_checkout_time(record: models.StaffAttendance, fallback: datetime) -> str:
    """The IST "HH:MM AM/PM" check-out stamp for closing `record`'s shift: the
    staff member's actual last logged activity that day, clamped to never be
    before their check-in (a clock-skew/no-activity edge case, not the norm)
    and never after `fallback` (the moment/limit the caller is closing at).
    Falls back to `fallback` itself if no activity is on record at all — e.g.
    an admin-created record with no real session behind it."""
    last = activity_tracker.last_activity_at(str(record.staff_id), record.date)
    start = shift_start_ist(record)
    if last is None:
        return fallback.strftime("%I:%M %p")
    last_ist = last.replace(tzinfo=timezone.utc).astimezone(_IST)
    if start is not None and last_ist < start:
        last_ist = start
    if last_ist > fallback:
        last_ist = fallback
    return last_ist.strftime("%I:%M %p")


def auto_close_expired_shifts(db: Session) -> int:
    """Closes every open Present shift that's gone quiet for the configured
    number of hours — based on genuine INACTIVITY (their last real logged
    activity), not elapsed time since check-in.

    This used to trigger purely on "check-in + limit_hours has passed,"
    which broke anyone working a split/dynamic schedule (a bit in the
    morning, more in the evening, sometimes past midnight): a person still
    actively working that night would get force-closed mid-shift just
    because a lot of wall-clock time had passed since their morning
    check-in. Keying off last activity instead means continued real use
    keeps resetting the window, so only a shift someone has actually
    stopped touching — forgotten, device died, whatever — ever gets closed
    this way. Closed shifts are never changed again, so running this
    repeatedly is harmless."""
    limit_hours = settings_store.staff_max_shift_hours(db)
    now = datetime.now(_IST)
    open_shifts = db.query(models.StaffAttendance).filter(
        models.StaffAttendance.status == "Present",
        models.StaffAttendance.check_out_time.is_(None),
        models.StaffAttendance.check_in_time.isnot(None),
        models.StaffAttendance.date <= now.date(),
    ).with_for_update().all()

    closed = 0
    for record in open_shifts:
        if not record.staff_id:
            continue
        last = activity_tracker.last_activity_at(str(record.staff_id), record.date)
        reference = last.replace(tzinfo=timezone.utc).astimezone(_IST) if last else shift_start_ist(record)
        if reference is None:
            continue
        if reference >= now - timedelta(hours=limit_hours):
            continue  # still within the inactivity window — leave it open
        record.check_out_time = _activity_checkout_time(record, now)
        record.auto_closed = True
        record.closed_by = "auto"
        closed += 1
    if closed:
        db.commit()
        emit("attendance_updated", {})
    return closed


@router.post("/staff/close-shift", response_model=schemas.StaffAttendanceOut)
def close_shift(staff_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """
    Records the shift end time for today's Present attendance record.
    Can only be called once per day (once check_out_time is set it is locked).
    """
    if current_user.role != "Admin" and current_user.id != staff_id:
        raise HTTPException(403, "You can only close your own shift.")
    today = _today_ist()
    record = db.query(models.StaffAttendance).filter(
        models.StaffAttendance.staff_id == staff_id,
        models.StaffAttendance.date == today,
    ).first()
    if not record:
        raise HTTPException(404, "No attendance record found for today. Mark attendance first.")
    if record.status != "Present":
        raise HTTPException(400, "Close shift is only applicable for Present status.")
    if record.check_out_time:
        raise HTTPException(400, "Shift already closed for today.")
    # Stamped at their real last activity, not the moment this was clicked —
    # closing the shift long after they actually stopped working (whether
    # forgotten or left open deliberately) shouldn't credit that dead time.
    record.check_out_time = _activity_checkout_time(record, datetime.now(_IST))
    # Only the person themselves closing their own shift is a deliberate
    # "I'm done for the day" — that's final. Admin closing it on their behalf
    # is still a guess, same as auto-close, so it stays resumable (see
    # resume_shift below).
    record.closed_by = "self" if current_user.id == staff_id else "admin"
    if current_user.id != staff_id:
        # Admin closing someone else's shift is an edit to their attendance.
        db.add(models.StaffAttendanceEditEvent(
            staff_id=record.staff_id, staff_name=record.staff_name or "(deleted)", date=record.date,
            event="Shift Closed", actor_name=current_user.name, actor_role=current_user.role,
        ))
    db.commit()
    db.refresh(record)
    emit("attendance_updated", {"staff_id": staff_id})
    return record


@router.post("/staff/resume-shift", response_model=schemas.StaffAttendanceOut)
def resume_shift(staff_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Reopens today's shift after an auto-close or an Admin force-close —
    both are guesses on the person's behalf, not their own confirmation that
    they're done, so either can be wrong (e.g. a break longer than the
    configured inactivity limit). A self-close stays final; there's nothing
    to resume from that.

    Keeps the original check_in_time rather than starting a new one — this
    is "the same shift continuing," not a second shift. The eventual
    check-out (whenever close-shift is next called) is still always stamped
    at real last activity, so resuming never opens a way to pad hours."""
    if current_user.role != "Admin" and current_user.id != staff_id:
        raise HTTPException(403, "You can only resume your own shift.")
    today = _today_ist()
    record = db.query(models.StaffAttendance).filter(
        models.StaffAttendance.staff_id == staff_id,
        models.StaffAttendance.date == today,
    ).first()
    if not record:
        raise HTTPException(404, "No attendance record found for today.")
    if record.status != "Present" or not record.check_in_time:
        raise HTTPException(400, "There's no shift to resume today.")
    if not record.check_out_time:
        raise HTTPException(400, "This shift is still open — nothing to resume.")
    if record.closed_by == "self":
        raise HTTPException(400, "This shift was closed for the day and can't be resumed. Mark attendance again tomorrow.")
    record.check_out_time = None
    record.auto_closed = False
    record.closed_by = None
    if current_user.id != staff_id:
        db.add(models.StaffAttendanceEditEvent(
            staff_id=record.staff_id, staff_name=record.staff_name or "(deleted)", date=record.date,
            event="Shift Resumed", actor_name=current_user.name, actor_role=current_user.role,
        ))
    db.commit()
    db.refresh(record)
    emit("attendance_updated", {"staff_id": staff_id})
    return record


_WORKING_DAYS_PER_MONTH = 26


@router.get("/staff/self-summary", response_model=schemas.StaffSelfSummaryOut)
def get_staff_self_summary(
    staff_id: int = Query(..., description="Numeric staff PK"),
    year: int = Query(..., ge=2020, le=2100),
    month: int = Query(..., ge=1, le=12),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """
    Returns the attendance summary for a single staff member for the given month.
    Used by the Mark Attendance page to render the circular percentage ring and
    summary counts without shipping every daily record to the client.
    """
    if current_user.role != "Admin" and current_user.id != staff_id:
        raise HTTPException(403, "You can only view your own attendance summary.")
    last_day = _calendar.monthrange(year, month)[1]
    start = date_type(year, month, 1)
    end = date_type(year, month, last_day)
    today = _today_ist()
    effective_end = min(end, today)
    # Days before they joined don't count (attendance_start.py).
    joined = start_of(db.get(models.Staff, staff_id))
    if joined and joined > start:
        start = joined

    if effective_end < start:
        # Month hasn't started yet (or they joined later) (future month viewed — shouldn't happen, but safe)
        return schemas.StaffSelfSummaryOut(
            present=0, absent=0, on_leave=0, not_marked=0, holidays=0,
            days_elapsed=0, working_days=0, percentage=0.0,
        )

    records = (
        db.query(models.StaffAttendance)
        .filter(
            models.StaffAttendance.staff_id == staff_id,
            models.StaffAttendance.date >= start,
            models.StaffAttendance.date <= effective_end,
        )
        .all()
    )

    # Working days exclude Sundays and government/company holidays elapsed so far
    # — nobody is REQUIRED to mark on one, so these stay out of the denominator
    # even though self-mark no longer blocks marking on one (some roles — e.g.
    # Maintenance, Yard Supervisor — genuinely work through them).
    holiday_dates = _holiday_dates_in_range(db, start, effective_end)
    non_working = _non_working_dates(start, effective_end, holiday_dates)
    days_elapsed = (effective_end - start).days + 1
    working_days = max(days_elapsed - len(non_working), 0)

    counts = {"Present": 0, "Absent": 0, "On Leave": 0}
    working_day_marked = 0
    marked_dates: set = set()
    for r in records:
        if r.status in counts:
            counts[r.status] += 1
            marked_dates.add(r.date)
            if r.date not in non_working:
                working_day_marked += 1
    # "Holiday" only counts a non-working day nobody chose to mark — one
    # someone actually worked (and marked Present/Absent/On Leave for) shows
    # up under its real status instead, not double-counted here too.
    holidays = len([d for d in non_working if d not in marked_dates])
    # Only working days can be "not marked" — holidays never count against staff,
    # and a voluntary holiday mark isn't "filling" a required working day either.
    not_marked = max(working_days - working_day_marked, 0)
    percentage = round(min((counts["Present"] / working_days) * 100, 100.0), 1) if working_days else 0.0

    return schemas.StaffSelfSummaryOut(
        present=counts["Present"],
        absent=counts["Absent"],
        on_leave=counts["On Leave"],
        not_marked=not_marked,
        holidays=holidays,
        days_elapsed=days_elapsed,
        working_days=working_days,
        percentage=percentage,
    )


@router.get("/staff/edit-events", response_model=list[schemas.StaffAttendanceEditEventListOut])
def list_staff_attendance_edit_events(db: Session = Depends(get_db)):
    """Every Admin-override mark/edit ever logged, across every staff member —
    the page-wide "Edit History" log on Staff Attendance. Most recent first.
    A self-mark/close-shift is never logged here — see StaffAttendanceEditEvent."""
    return (
        db.query(models.StaffAttendanceEditEvent)
        .order_by(models.StaffAttendanceEditEvent.created_at.desc(), models.StaffAttendanceEditEvent.id.desc())
        .all()
    )


@router.get("/staff", response_model=list[schemas.StaffAttendanceOut])
def list_staff_attendance(
    date: Optional[str] = Query(None, description="Filter by exact date YYYY-MM-DD"),
    staff_id: Optional[int] = Query(None),
    date_from: Optional[str] = Query(None, description="Range start YYYY-MM-DD (inclusive)"),
    date_to: Optional[str] = Query(None, description="Range end YYYY-MM-DD (inclusive)"),
    include_last_active: bool = Query(False, description="Populate last_active_at for open shifts (Staff Attendance page only — skipped otherwise, it's one activity-log query per open shift)"),
    db: Session = Depends(get_db),
):
    q = db.query(models.StaffAttendance)
    if date:
        q = q.filter(models.StaffAttendance.date == date)
    else:
        if date_from:
            q = q.filter(models.StaffAttendance.date >= date_from)
        if date_to:
            q = q.filter(models.StaffAttendance.date <= date_to)
    if staff_id:
        q = q.filter(models.StaffAttendance.staff_id == staff_id)
    records = q.order_by(models.StaffAttendance.date.asc(), models.StaffAttendance.id.asc()).all()
    if not include_last_active:
        return records

    out = []
    for r in records:
        item = schemas.StaffAttendanceOut.model_validate(r)
        if r.status == "Present" and r.check_in_time and not r.check_out_time and r.staff_id:
            item.last_active_at = activity_tracker.last_activity_at(str(r.staff_id), r.date)
        out.append(item)
    return out


@router.post("/staff", response_model=schemas.StaffAttendanceOut, status_code=201, dependencies=[Depends(require_roles())])
def mark_staff_attendance(payload: schemas.StaffAttendanceCreate, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    staff = db.get(models.Staff, payload.staff_id)
    if not staff:
        raise HTTPException(404, "Staff member not found.")
    existing = db.query(models.StaffAttendance).filter(
        models.StaffAttendance.staff_id == payload.staff_id,
        models.StaffAttendance.date == payload.date,
    ).first()
    # A day before they joined can't be marked; a day already marked stays editable.
    if not existing and (why := before_start_message(staff, payload.date)):
        raise HTTPException(400, why)
    if existing:
        for field, value in payload.model_dump().items():
            setattr(existing, field, value)
        existing.staff_name = staff.name
        existing.admin_override = True
        db.add(models.StaffAttendanceEditEvent(
            staff_id=staff.id, staff_name=staff.name, date=payload.date,
            event="Attendance Updated", actor_name=current_user.name, actor_role=current_user.role,
        ))
        db.commit()
        db.refresh(existing)
        emit("attendance_updated", {"staff_id": existing.staff_id})
        return existing
    record = models.StaffAttendance(**payload.model_dump(), staff_name=staff.name)
    record.admin_override = True
    db.add(record)
    db.add(models.StaffAttendanceEditEvent(
        staff_id=staff.id, staff_name=staff.name, date=payload.date,
        event="Attendance Marked", actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    db.refresh(record)
    emit("attendance_updated", {"staff_id": record.staff_id})
    return record


@router.put("/staff/{record_id}", response_model=schemas.StaffAttendanceOut, dependencies=[Depends(require_roles())])
def update_staff_attendance(record_id: int, payload: schemas.StaffAttendanceUpdate, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    record = db.get(models.StaffAttendance, record_id)
    if not record:
        raise HTTPException(404, "Attendance record not found")
    for field, value in payload.model_dump(exclude_unset=True).items():
        setattr(record, field, value)
    record.marked_at = datetime.now(timezone.utc)
    record.admin_override = True
    db.add(models.StaffAttendanceEditEvent(
        staff_id=record.staff_id, staff_name=record.staff_name or "(deleted)", date=record.date,
        event="Attendance Updated", actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    db.refresh(record)
    emit("attendance_updated", {"staff_id": record.staff_id})
    return record


# ---------------------------------------------------------------------------
# Holidays (staff attendance only — Sundays are automatic and not stored)
# ---------------------------------------------------------------------------

@router.get("/holidays/edit-events", response_model=list[schemas.HolidayEditEventListOut])
def list_holiday_edit_events(db: Session = Depends(get_db)):
    """Every Create/Edit/Delete ever logged, across every holiday — the
    page-wide "Edit History" log on Staff Holidays. Most recent first.
    Registered before DELETE /holidays/{holiday_id} so "edit-events" isn't
    swallowed as a holiday_id path param."""
    return (
        db.query(models.HolidayEditEvent)
        .order_by(models.HolidayEditEvent.created_at.desc(), models.HolidayEditEvent.id.desc())
        .all()
    )


@router.get("/holidays", response_model=list[schemas.HolidayOut])
def list_holidays(
    date_from: Optional[str] = Query(None, alias="from", description="Range start YYYY-MM-DD"),
    date_to: Optional[str] = Query(None, alias="to", description="Range end YYYY-MM-DD"),
    db: Session = Depends(get_db),
):
    q = db.query(models.Holiday)
    if date_from:
        q = q.filter(models.Holiday.date >= date_from)
    if date_to:
        q = q.filter(models.Holiday.date <= date_to)
    return q.order_by(models.Holiday.date.asc()).all()


@router.post("/holidays", response_model=schemas.HolidayOut, status_code=201)
def create_holiday(payload: schemas.HolidayCreate, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    if user.role != "Admin":
        raise HTTPException(403, "Only Admin can manage holidays.")
    existing = db.query(models.Holiday).filter(models.Holiday.date == payload.date).first()
    if existing:
        # A date is either a holiday or not — update the label/type instead of duplicating.
        existing.name = payload.name
        existing.type = payload.type
        db.add(models.HolidayEditEvent(
            holiday_date=existing.date, name=existing.name,
            event="Holiday Updated", actor_name=user.name, actor_role=user.role,
        ))
        db.commit()
        db.refresh(existing)
        emit("attendance_updated", {})
        return existing
    holiday = models.Holiday(**payload.model_dump())
    db.add(holiday)
    db.add(models.HolidayEditEvent(
        holiday_date=holiday.date, name=holiday.name,
        event="Holiday Created", actor_name=user.name, actor_role=user.role,
    ))
    db.commit()
    db.refresh(holiday)
    emit("attendance_updated", {})
    return holiday


@router.delete("/holidays/{holiday_id}", status_code=204)
def delete_holiday(holiday_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    if user.role != "Admin":
        raise HTTPException(403, "Only Admin can manage holidays.")
    holiday = db.get(models.Holiday, holiday_id)
    if not holiday:
        raise HTTPException(404, "Holiday not found")
    db.add(models.HolidayEditEvent(
        holiday_date=holiday.date, name=holiday.name,
        event="Holiday Deleted", actor_name=user.name, actor_role=user.role,
    ))
    db.delete(holiday)
    db.commit()
    emit("attendance_updated", {})


# ---------------------------------------------------------------------------
# Leave Requests
# ---------------------------------------------------------------------------

@router.get("/lookup-applicant", response_model=schemas.ApplicantLookupOut)
def lookup_applicant(code: str, db: Session = Depends(get_db)):
    code_upper = code.strip().upper()
    # Check Driver
    driver = db.query(models.Driver).filter(
        models.Driver.driver_id == code_upper, models.Driver.deleted_at.is_(None)
    ).first()
    if driver:
        return schemas.ApplicantLookupOut(
            category="Driver",
            applicant_id=driver.id,
            applicant_name=driver.name,
            applicant_code=driver.driver_id
        )
    # Check Staff
    staff = db.query(models.Staff).filter(models.Staff.staff_id == code_upper).first()
    if staff:
        return schemas.ApplicantLookupOut(
            category=staff.software_designation if staff.software_designation in ["Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance", "Trip Sheet Register", "Yard Supervisor", "Yard Coordinator"] else "Trip Sheet Register",
            applicant_id=staff.id,
            applicant_name=staff.name,
            applicant_code=staff.staff_id
        )
    raise HTTPException(404, "Applicant not found with the provided code")

# Staff designations that map straight onto a leave category; anything else files as "Trip Sheet Register".
_LEAVE_STAFF_CATEGORIES = {
    "Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance",
    "Trip Sheet Register", "Yard Supervisor", "Auditor", "Yard Coordinator",
}


def leave_mine_filter(query, user: TokenUser):
    """Restrict a LeaveRequest query to the requests this user filed.

    A request is "mine" when I submitted it. Rows created before `submitted_by`
    existed have no submitter, so they count as mine when I'm the applicant —
    but only for non-driver categories, because driver and staff ids share the
    same number space and a driver with my id must not leak to me."""
    from sqlalchemy import and_, false, or_

    if user.id is None:  # built-in admin login has no staff record
        return query.filter(false())
    L = models.LeaveRequest
    return query.filter(
        or_(
            L.submitted_by == user.id,
            and_(L.submitted_by.is_(None), L.category != "Driver", L.applicant_id == user.id),
        )
    )


def _leave_is_mine(request: models.LeaveRequest, user: TokenUser) -> bool:
    if user.id is None:
        return False
    if request.submitted_by is not None:
        return request.submitted_by == user.id
    return request.category != "Driver" and request.applicant_id == user.id


@router.get("/leave-requests", response_model=list[schemas.LeaveRequestOut])
def list_leave_requests(
    status: Optional[str] = Query(None),
    scope: Optional[str] = Query(None, pattern="^(mine|all)$", description="mine = only requests I filed. Non-admins always get 'mine'."),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Admin sees every request (Leave Approvals, dashboard, notifications) unless
    scope=mine; every other role only ever sees the requests they filed."""
    q = db.query(models.LeaveRequest)
    if current_user.role != "Admin" or scope == "mine":
        q = leave_mine_filter(q, current_user)
    if status:
        q = q.filter(models.LeaveRequest.status == status)
    return q.order_by(models.LeaveRequest.applied_at.desc()).all()


@router.post("/leave-requests", response_model=schemas.LeaveRequestOut, status_code=201)
def create_leave_request(
    payload: schemas.LeaveRequestCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    data = payload.model_dump()
    if data["to_date"] < data["from_date"]:
        raise HTTPException(400, "End date cannot be earlier than start date.")
    if current_user.role != "Admin":
        # Everyone else can only file leave for themselves — the applicant is taken
        # from their own staff record, never from what the browser sent.
        staff = db.get(models.Staff, current_user.id) if current_user.id is not None else None
        if staff is None:
            raise HTTPException(403, "Your login is not linked to a staff record, so you cannot file leave.")
        data["applicant_id"] = staff.id
        data["applicant_name"] = staff.name
        data["applicant_code"] = staff.staff_id
        data["category"] = (
            staff.software_designation if staff.software_designation in _LEAVE_STAFF_CATEGORIES else "Trip Sheet Register"
        )
    request = models.LeaveRequest(**data, submitted_by=current_user.id)
    db.add(request)
    db.commit()
    db.refresh(request)
    emit("leave_request_created", {
        "id": request.id,
        "applicant_name": request.applicant_name,
        "category": request.category,
        "from_date": str(request.from_date),
        "to_date": str(request.to_date),
        "reason": request.reason,
        "applied_at": request.applied_at.isoformat() if request.applied_at else None,
    })
    return request


@router.get("/leave-requests/edit-events", response_model=list[schemas.LeaveRequestEditEventListOut])
def list_leave_request_edit_events(db: Session = Depends(get_db), current_user: TokenUser = Depends(require_roles())):
    """Every Requested/Approved/Rejected event ever logged, across every leave
    request — the page-wide "Edit History" log on Leave Approvals. Derived
    directly from LeaveRequest itself (status/decided_by_name/decided_at
    already live on the row), no dedicated event table needed. Admin only,
    same gate as approve/reject. Registered before GET /leave-requests/{id}
    so "edit-events" isn't swallowed as a request_id path param."""
    requests = db.query(models.LeaveRequest).order_by(models.LeaveRequest.id.desc()).all()
    submitter_ids = {r.submitted_by for r in requests if r.submitted_by is not None}
    submitters_by_id = {
        s.id: s.name for s in db.query(models.Staff).filter(models.Staff.id.in_(submitter_ids)).all()
    } if submitter_ids else {}

    events = []
    for r in requests:
        actor = submitters_by_id.get(r.submitted_by) if r.submitted_by is not None else None
        events.append({
            "id": r.id * 10 + 1, "applicant_name": r.applicant_name, "category": r.category,
            "event": "Leave Requested", "actor_name": actor or r.applicant_name,
            "created_at": r.applied_at or r.created_at,
        })
        if r.status in ("Approved", "Rejected") and r.decided_at:
            events.append({
                "id": r.id * 10 + 2, "applicant_name": r.applicant_name, "category": r.category,
                "event": "Leave Approved" if r.status == "Approved" else "Leave Rejected",
                "actor_name": r.decided_by_name or "Unknown", "created_at": r.decided_at,
            })
    events.sort(key=lambda e: e["created_at"], reverse=True)
    return events


@router.get("/leave-requests/{request_id}", response_model=schemas.LeaveRequestOut)
def get_leave_request(
    request_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    request = db.get(models.LeaveRequest, request_id)
    # Someone else's request looks exactly like a missing one.
    if not request or (current_user.role != "Admin" and not _leave_is_mine(request, current_user)):
        raise HTTPException(404, "Leave request not found")
    return request


def _decide_leave(request_id: int, status: str, db: Session, user: TokenUser) -> models.LeaveRequest:
    request = db.get(models.LeaveRequest, request_id)
    if not request:
        raise HTTPException(404, "Leave request not found")
    request.status = status
    request.decided_at = datetime.now(timezone.utc)
    request.decided_by_name = user.name

    # Approving a Staff leave request (Drivers aren't tracked in
    # StaffAttendance — applicant_id there is a driver.id, not staff.id)
    # auto-marks every working day in the range "On Leave", overwriting
    # whatever was already marked — an approved leave is authoritative.
    # admin_override=True locks the Staff's own Mark Attendance page for
    # those days (same as any other admin-set record); only the Admin can
    # change it afterward, from the Staff Attendance page.
    if status == "Approved" and request.category != "Driver":
        staff = db.get(models.Staff, request.applicant_id)
        if staff:
            holiday_dates = _holiday_dates_in_range(db, request.from_date, request.to_date)
            non_working = _non_working_dates(request.from_date, request.to_date, holiday_dates)
            d = request.from_date
            joined = start_of(staff)
            while d <= request.to_date:
                if d not in non_working and (joined is None or d >= joined):
                    existing = db.query(models.StaffAttendance).filter(
                        models.StaffAttendance.staff_id == staff.id,
                        models.StaffAttendance.date == d,
                    ).first()
                    if existing:
                        existing.status = "On Leave"
                        existing.staff_name = staff.name
                        existing.marked_at = datetime.now(timezone.utc)
                        existing.admin_override = True
                    else:
                        db.add(models.StaffAttendance(
                            staff_id=staff.id,
                            staff_name=staff.name,
                            date=d,
                            status="On Leave",
                            marked_at=datetime.now(timezone.utc),
                            source="Web",
                            admin_override=True,
                        ))
                d += timedelta(days=1)

    db.commit()
    db.refresh(request)
    emit("leave_request_updated", {"id": request.id, "status": status})
    if status == "Approved":
        emit("attendance_updated", {"staff_id": request.applicant_id})
    return request


@router.patch("/leave-requests/{request_id}/approve", response_model=schemas.LeaveRequestOut)
def approve_leave(
    request_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles()),  # Admin only
):
    return _decide_leave(request_id, "Approved", db, current_user)


@router.patch("/leave-requests/{request_id}/reject", response_model=schemas.LeaveRequestOut)
def reject_leave(
    request_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles()),  # Admin only
):
    return _decide_leave(request_id, "Rejected", db, current_user)
