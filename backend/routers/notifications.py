from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from database import get_db
from sqlalchemy import or_
from security import get_current_user, has_role, roles_of, TokenUser


def _for_my_roles(user: TokenUser):
    """Notifications aimed at this user's role, or a role it includes
    (a Yard Coordinator gets Yard Supervisor's and Maintenance's)."""
    return or_(*[models.Notification.target_roles.contains(r) for r in sorted(roles_of(user.role)) if r])
import models, schemas

router = APIRouter(prefix="/notifications", tags=["Notifications"])


def _reader_key(user: TokenUser) -> str:
    return f"staff:{user.id}" if user.id is not None else f"admin:{user.name}"


def _unread_filter(db: Session, user: TokenUser):
    """Not read by THIS person. Rows read under the old shared flag stay read."""
    read_ids = db.query(models.NotificationRead.notification_id).filter(
        models.NotificationRead.reader_key == _reader_key(user)
    )
    return (models.Notification.is_read.is_(False)) & (~models.Notification.id.in_(read_ids))


def _out(n: models.Notification, unread: bool) -> schemas.NotificationOut:
    out = schemas.NotificationOut.model_validate(n)
    out.is_read = not unread
    return out


@router.get("", response_model=list[schemas.NotificationOut])
def list_notifications(
    unread_only: bool = True,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Notifications targeted at the current user's role (newest first, max 50).
    Read state is per person — one person opening an alert doesn't clear it
    for the others in that role."""
    q = db.query(models.Notification).filter(_for_my_roles(current_user))
    unread = _unread_filter(db, current_user)
    if unread_only:
        rows = q.filter(unread).order_by(models.Notification.created_at.desc()).limit(50).all()
        return [_out(n, True) for n in rows]
    rows = q.order_by(models.Notification.created_at.desc()).limit(50).all()
    unread_ids = {nid for (nid,) in db.query(models.Notification.id).filter(
        models.Notification.id.in_([n.id for n in rows]), unread)} if rows else set()
    return [_out(n, n.id in unread_ids) for n in rows]


def _mark(db: Session, user: TokenUser, ids: list[int]) -> None:
    key = _reader_key(user)
    have = {nid for (nid,) in db.query(models.NotificationRead.notification_id).filter(
        models.NotificationRead.reader_key == key,
        models.NotificationRead.notification_id.in_(ids),
    )} if ids else set()
    for nid in ids:
        if nid not in have:
            db.add(models.NotificationRead(notification_id=nid, reader_key=key))


# ── Removed from the bell (bell only; the Notifications page keeps everything) ──
BELL_HIDDEN_KEEP_DAYS = 180   # older removals are forgotten; the bell only shows recent things


class BellHideBody(BaseModel):
    keys: list[str] = Field(..., min_length=1, max_length=500)


@router.get("/bell-hidden", response_model=list[str])
def bell_hidden(db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """The items this person removed from their bell."""
    return [k for (k,) in db.query(models.BellHidden.key).filter(
        models.BellHidden.reader_key == _reader_key(current_user))]


@router.post("/bell-hidden", response_model=list[str])
def hide_from_bell(body: BellHideBody, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Remove one or more items from this person's bell (the × or "Clear")."""
    reader = _reader_key(current_user)
    cutoff = datetime.now(timezone.utc) - timedelta(days=BELL_HIDDEN_KEEP_DAYS)
    db.query(models.BellHidden).filter(models.BellHidden.reader_key == reader,
                                       models.BellHidden.hidden_at < cutoff).delete(synchronize_session=False)
    have = {k for (k,) in db.query(models.BellHidden.key).filter(models.BellHidden.reader_key == reader)}
    for key in {k.strip()[:160] for k in body.keys if k and k.strip()} - have:
        db.add(models.BellHidden(reader_key=reader, key=key))
    db.commit()
    return bell_hidden(db, current_user)


@router.post("/{notification_id}/read", response_model=schemas.NotificationOut)
def mark_read(
    notification_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    notif = db.query(models.Notification).filter(models.Notification.id == notification_id).first()
    if not notif:
        raise HTTPException(404, "Notification not found")
    _mark(db, current_user, [notif.id])
    try:
        db.commit()
    except IntegrityError:   # the same person marked it twice at once
        db.rollback()
    return _out(notif, False)


@router.post("/read-all")
def mark_all_read(
    exclude: str = "",
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Mark every unread notification read for this person. `exclude` is a
    comma-separated list of event types to leave unread (e.g. the bell's
    "clear trip sheet alerts" mustn't clear maintenance alerts)."""
    q = db.query(models.Notification.id).filter(
        _for_my_roles(current_user),
        _unread_filter(db, current_user),
    )
    skip = [t.strip() for t in exclude.split(",") if t.strip()]
    if skip:
        q = q.filter(~models.Notification.event_type.in_(skip))
    _mark(db, current_user, [nid for (nid,) in q])
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
    return {"ok": True}


# ---------------------------------------------------------------------------
# Computed reminders: renewals, EMI, recurring payments, licenses.
# Recomputed from live data on every call — always current, nothing to sync.
# ---------------------------------------------------------------------------

from datetime import date

DOC_WINDOW_DAYS = 30    # documents: alert 30 days before expiry (unless DOC_WINDOWS says otherwise)
PAY_WINDOW_DAYS = 7     # payments: alert 7 days before due
# The client's own windows (2026-12-09): how many days before expiry each
# document starts showing, in the bell and the daily Documents Expiring pop-up.
# RC, Road Tax and Driving Licence weren't given: they keep DOC_WINDOW_DAYS.
DOC_WINDOWS = {"local_permit": 60, "fc": 10, "insurance": 10, "national_permit": 10, "pollution": 7}
# Document renewals go only to people who can open the page they link to
# (2026-12-10), so every link works. Admin is let through separately.
# These mirror frontend nav-config ROLE_HREFS: change them together.
COMPLIANCE_PAGE_ROLES = ("Accounts",)                                      # "/maintenance/compliance"
DRIVERS_PAGE_ROLES = ("Commercial Manager", "Assistant Commercial Manager")  # "/resources/drivers"
# The daily pop-up: whoever can open Compliance & Renewals.
EXPIRY_POPUP_ROLES = COMPLIANCE_PAGE_ROLES


def _days_left(d: date) -> int:
    # India's date, not the server's: the live server may run on another time zone.
    from activity_tracker import today_ist
    return (d - today_ist()).days


def _doc_reminder(kind: str, label: str, entity: str, expiry: date | None, href: str):
    if expiry is None:
        return None
    days = _days_left(expiry)
    window = DOC_WINDOWS.get(kind, DOC_WINDOW_DAYS)
    if days > window:
        return None
    return {
        "label": label,
        "window_days": window,
        "kind": kind,
        "severity": "overdue" if days < 0 else "due_soon",
        "title": f"{label} {'expired' if days < 0 else 'expiring'}",
        "detail": f"{entity} — {label} {'expired' if days < 0 else 'expires'} on {expiry.isoformat()}",
        "entity": entity,
        "due_date": expiry.isoformat(),
        "days_left": days,
        "href": href,
    }


@router.get("/reminders")
def list_reminders(
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Upcoming/overdue reminders, split by role:
    - Truck document renewals: whoever can open Compliance & Renewals (Admin + Accounts)
    - Driving licence renewals: whoever can open Drivers (Admin + Commercial Manager + Assistant)
    - Payments (EMI & recurring): Admin + Accounts
    Admin sees both."""
    role = current_user.role
    show_trucks = role == "Admin" or has_role(current_user, COMPLIANCE_PAGE_ROLES)
    show_licences = role == "Admin" or has_role(current_user, DRIVERS_PAGE_ROLES)
    show_renewals = show_trucks or show_licences
    show_payments = role in ("Admin", "Accounts")
    if not show_renewals and not show_payments:
        return []

    reminders = []

    # -- Renewals: each only to people who can open its page --------------
    if show_renewals:
        reminders.extend(r for r in document_reminders(db)
                         if (show_trucks if r["group"] == "truck" else show_licences))

    # -- Payments (Admin + Finance Manager) -------------------------------
    # NOTE: EMI due/overdue reminders were removed along with emi_payment_date —
    # the EMI alert system is being redesigned around auto_debit_date.
    if show_payments:
        for p in db.query(models.RecurringPayment).filter(
            models.RecurringPayment.status == "Active"
        ).all():
            if p.next_due_date is None:
                continue
            days = _days_left(p.next_due_date)
            if days <= PAY_WINDOW_DAYS:
                reminders.append({
                    "kind": "recurring",
                    "severity": "overdue" if days < 0 else "due_soon",
                    "title": f"Recurring payment {'overdue' if days < 0 else 'due'}",
                    "detail": f"{p.title} ({p.frequency}) — ₹{p.amount or 0} due {p.next_due_date.isoformat()}",
                    "entity": p.title,
                    "due_date": p.next_due_date.isoformat(),
                    "days_left": days,
                    "href": "/finance/emi-tracking",
                })

    reminders.sort(key=lambda r: r["days_left"])
    return reminders


def document_reminders(db: Session) -> list[dict]:
    """Truck documents and driving licences inside their window (DOC_WINDOWS)
    or already expired. Sold / deleted trucks and drivers are left out, and so
    is a document marked Not Applicable for its truck."""
    from sqlalchemy.orm import load_only
    T, D = models.Truck, models.Driver
    out = []
    # Only the columns needed: a truck row otherwise carries its photo and 7
    # document files (up to 25 MB each), read on every call (2026-12-09).
    trucks = db.query(T).options(load_only(
        T.id, T.truck_id, T.registration_number, T.docs_not_applicable, T.insurance_expiry_date, T.fc_expiry_date,
        T.rc_validity_date, T.road_tax_date, T.national_permit_date, T.local_permit_date, T.pollution_certificate_date,
    )).filter(T.deleted_at.is_(None))
    for t in trucks:
        entity = t.registration_number
        for kind, label, expiry in (
            ("insurance", "Insurance", t.insurance_expiry_date),
            ("fc", "Fitness Certificate (FC)", t.fc_expiry_date),
            ("rc", "RC Validity", t.rc_validity_date),
            ("road_tax", "Road Tax", t.road_tax_date),
            ("national_permit", "National Permit", t.national_permit_date),
            ("local_permit", "Local Permit", t.local_permit_date),
            ("pollution", "Pollution Certificate", t.pollution_certificate_date),
        ):
            if t.doc_not_applicable("pollution_cert" if kind == "pollution" else kind):
                continue   # Admin marked it Not Applicable for this truck
            r = _doc_reminder(kind, label, entity, expiry, f"/maintenance/compliance?search={entity or ''}")
            if r:
                out.append({**r, "group": "truck", "truck_code": t.truck_id})
    for d in db.query(D).options(load_only(D.id, D.name, D.license_expiry_date)).filter(D.deleted_at.is_(None)):
        r = _doc_reminder("license", "Driving License", d.name, d.license_expiry_date, "/resources/drivers")
        if r:
            out.append({**r, "group": "driver", "truck_code": None})
    return out


# ---------------------------------------------------------------------------
# Daily "Documents Expiring" pop-up (2026-12-09): once a day, after attendance,
# for the people who handle renewals. Closing it is remembered per person per
# day in bell_hidden (key "doc-expiry:<date>"), so a refresh or a second device
# doesn't show it again.
# ---------------------------------------------------------------------------

def _expiry_key() -> str:
    from activity_tracker import today_ist
    return f"doc-expiry:{today_ist().isoformat()}"


@router.get("/document-expiry")
def document_expiry(db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Today's pop-up: show = for this person, not closed yet today, and
    something to show. Items soonest (most overdue) first."""
    if not (current_user.role == "Admin" or has_role(current_user, EXPIRY_POPUP_ROLES)):
        return {"show": False, "items": []}
    seen = db.query(models.BellHidden.key).filter(
        models.BellHidden.reader_key == _reader_key(current_user), models.BellHidden.key == _expiry_key()).first()
    items = sorted(document_reminders(db), key=lambda r: (r["days_left"], r["entity"] or ""))
    return {"show": bool(items) and not seen, "items": items}


@router.post("/document-expiry/seen")
def document_expiry_seen(db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Closed for today."""
    hide_from_bell(BellHideBody(keys=[_expiry_key()]), db, current_user)
    return {"ok": True}
