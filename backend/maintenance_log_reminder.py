"""6 PM reminder for Active Maintenance's daily notes (2026-12-08).

At 6 PM IST, if any Active record has no note for today, one notification
goes to Admin and Maintenance (the Yard Coordinator holds Maintenance) naming
those records. Once a day at most, even with several server processes."""
import json
import logging
import os
import threading
import time
from datetime import datetime, time as dtime

from sqlalchemy import text
from sqlalchemy.orm import Session, selectinload

import models
from activity_tracker import _IST, day_bounds_utc, today_ist
from database import SessionLocal
from websocket_manager import announce

log = logging.getLogger("maintenance_log_reminder")
INTERVAL_SECONDS = 300
REMIND_AT = dtime(18, 0)                 # 6 PM IST
EVENT = "maintenance_note_missing"
ROLES = "Admin,Maintenance"
_started_lock = threading.Lock()
_thread: threading.Thread | None = None


def _reset_after_fork() -> None:
    global _started_lock, _thread
    _started_lock = threading.Lock()
    _thread = None


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_after_fork)


def check(db: Session, now_ist: datetime | None = None) -> int:
    """Send today's reminder if it's due and not sent yet. Returns how many records it names."""
    now_ist = now_ist or datetime.now(_IST)
    if now_ist.time() < REMIND_AT:
        return 0
    today = now_ist.date() if now_ist.tzinfo else today_ist()
    start, end = day_bounds_utc(today)
    # One process at a time, so two server processes can't both send it.
    if not db.execute(text("SELECT GET_LOCK('maintenance_note_reminder', 0)")).scalar():
        return 0
    try:
        sent = (db.query(models.Notification.id)
                .filter(models.Notification.event_type == EVENT,
                        models.Notification.created_at >= start, models.Notification.created_at < end).first())
        if sent:
            return 0
        jobs = (db.query(models.MaintenanceJob)
                .options(selectinload(models.MaintenanceJob.logs), selectinload(models.MaintenanceJob.truck))
                .filter(models.MaintenanceJob.status == "Active", models.MaintenanceJob.deleted_at.is_(None)).all())
        waiting = [j for j in jobs if j.start_date and j.start_date <= today and not any(l.log_date == today for l in j.logs)]
        if not waiting:
            return 0
        names = [f"MNT-{(j.code_no or j.id):04d} ({j.truck.registration_number if j.truck else '?'})" for j in waiting]
        db.add(models.Notification(
            event_type=EVENT,
            title=f"{len(waiting)} maintenance record{'s' if len(waiting) != 1 else ''} without today's note",
            message=json.dumps({"date": today.isoformat(), "records": names}),
            target_roles=ROLES, created_by="System", created_by_role="System",
        ))
        db.commit()
        announce("notifications")
        return len(waiting)
    finally:
        db.execute(text("SELECT RELEASE_LOCK('maintenance_note_reminder')"))


def _loop() -> None:
    while True:
        time.sleep(INTERVAL_SECONDS)
        db = SessionLocal()
        try:
            check(db)
        except Exception:
            db.rollback()
            log.exception("Maintenance note reminder failed; will retry")
        finally:
            db.close()


def start() -> None:
    """Idempotent, like the other workers (see main._ensure_background_workers)."""
    global _thread
    with _started_lock:
        if _thread is not None and _thread.is_alive():
            return
        _thread = threading.Thread(target=_loop, name="maintenance-note-reminder", daemon=True)
        _thread.start()
