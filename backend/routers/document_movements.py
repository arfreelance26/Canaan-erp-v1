"""Connect → Document Movement (2026-12-09).

Anyone (except the Auditor) records documents they hand to someone else:
which documents (name + ID), why, to whom, and whether they must come back by
a date. The receiver confirms they got them, hands them back, and the sender
confirms the return:

    sent ──receiver: "I've got it"──▶ received ──receiver: "Hand back"──▶ returning ──sender: "Received back"──▶ returned
    sent ──receiver: "I've got it" (not coming back)──▶ kept

Everyone sees the movements they sent or received; Admin sees all. Only the
sender (or Admin) edits or deletes, and only before the receiver confirms.
"""
from datetime import date, datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session, selectinload

import models
from activity_tracker import today_ist
from database import get_db
from security import TokenUser, require_roles
from websocket_manager import emit

router = APIRouter(prefix="/document-movements", tags=["Document Movement"])

# Everyone but the Auditor (require_roles always lets Admin in).
member = require_roles("Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance",
                       "Trip Sheet Register", "Yard Supervisor", "Yard Coordinator")

DOCUMENT_NAMES = ("RC", "Insurance", "National Permit", "Local Permit", "FC", "PUC", "Road Tax",
                  "Driving Licence", "Trip Sheet", "Invoice / Bill", "Agreement", "Cheque")
STATUS_LABEL = {"sent": "Waiting for receiver", "received": "With receiver", "returning": "Being returned",
                "returned": "Returned", "kept": "Handed over"}
EVENT = "document_movement_updated"


class ItemIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    doc_number: str = Field(..., min_length=1, max_length=80)


class MovementIn(BaseModel):
    items: list[ItemIn] = Field(..., min_length=1, max_length=20)
    reason: str = Field(..., min_length=1, max_length=1000)
    receiver_id: int
    truck_id: Optional[int] = None
    sent_date: date
    needs_return: bool = True
    expected_return: Optional[date] = None


class HandBackIn(BaseModel):
    note: Optional[str] = Field(None, max_length=1000)


def code(m: models.DocumentMovement) -> str:
    return f"DM-{m.id:04d}"


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _iso(d) -> Optional[str]:
    return d.isoformat() if d else None


def _late(m: models.DocumentMovement, today: date) -> bool:
    """Not back by the promised date (still with the receiver, or not picked up)."""
    return bool(m.needs_return and m.expected_return and m.status in ("sent", "received") and m.expected_return < today)


def _out(m: models.DocumentMovement, user: TokenUser, today: date) -> dict:
    mine_sent, mine_got = m.sender_id == user.id, m.receiver_id == user.id
    admin = user.role == "Admin"
    return {
        "id": m.id, "code": code(m),
        "items": [{"name": i.name, "doc_number": i.doc_number} for i in m.items],
        "reason": m.reason, "truck_id": m.truck_id, "truck_reg": m.truck_reg,
        "sender_id": m.sender_id, "sender_name": m.sender_name,
        "receiver_id": m.receiver_id, "receiver_name": m.receiver_name,
        "sent_date": _iso(m.sent_date), "needs_return": m.needs_return, "expected_return": _iso(m.expected_return),
        "status": m.status, "status_label": STATUS_LABEL.get(m.status, m.status), "late": _late(m, today),
        "received_at": _iso(m.received_at), "handed_back_at": _iso(m.handed_back_at), "hand_back_note": m.hand_back_note,
        "returned_at": _iso(m.returned_at), "returned_by_name": m.returned_by_name, "created_at": _iso(m.created_at),
        # What this person can do on it now.
        "can_edit": m.status == "sent" and (mine_sent or admin),
        "can_receive": m.status == "sent" and mine_got,
        "can_hand_back": m.status == "received" and mine_got,
        "can_confirm_return": m.status == "returning" and (mine_sent or admin),
    }


def _d(v) -> str:
    return v.strftime("%d-%m-%Y") if v else "—"


def _snapshot(m: models.DocumentMovement) -> dict:
    """What the form holds, to compare before and after an edit."""
    return {
        "Documents": ", ".join(f"{i.name} ({i.doc_number})" for i in m.items) or "—",
        "Reason": m.reason or "—",
        "Sent to": m.receiver_name or "—",
        "Truck": m.truck_reg or "None",
        "Date sent": _d(m.sent_date),
        "Comes back": "Yes" if m.needs_return else "No, handed over for good",
        "Back by": _d(m.expected_return) if m.needs_return else "—",
    }


def _diff(before: dict, after: dict) -> str:
    return "\n".join(f"{k}: {before[k]} → {after[k]}" for k in before if before[k] != after.get(k))


def _log(db: Session, m: models.DocumentMovement, event: str, user: TokenUser, details: str = "") -> None:
    """One Edit History row (the caller commits)."""
    db.add(models.DocumentMovementEditEvent(
        movement_id=m.id, record=code(m), truck=m.truck_reg, event=event[:80],
        details=(details or "").strip() or None, actor_name=user.name[:100], actor_role=user.role,
    ))


def _get(db: Session, movement_id: int) -> models.DocumentMovement:
    m = (db.query(models.DocumentMovement).options(selectinload(models.DocumentMovement.items))
         .filter(models.DocumentMovement.id == movement_id, models.DocumentMovement.deleted_at.is_(None))
         .with_for_update().first())
    if m is None:
        raise HTTPException(404, "This document movement doesn't exist any more.")
    return m


def _visible(db: Session, user: TokenUser):
    q = (db.query(models.DocumentMovement).options(selectinload(models.DocumentMovement.items))
         .filter(models.DocumentMovement.deleted_at.is_(None)))
    if user.role != "Admin":
        q = q.filter(or_(models.DocumentMovement.sender_id == user.id, models.DocumentMovement.receiver_id == user.id))
    return q


def _people(db: Session):
    """Who documents can go to: active staff, not frozen, not the Auditor."""
    S = models.Staff
    return (db.query(S.id, S.name, S.software_designation)
            .filter(S.deleted_at.is_(None), S.frozen_at.is_(None), S.software_designation != "Auditor")
            .order_by(S.name).all())


def _fill(db: Session, m: models.DocumentMovement, body: MovementIn, user: TokenUser) -> None:
    today = today_ist()
    if body.receiver_id == user.id:
        raise HTTPException(400, "Pick the person you're giving the documents to, not yourself.")
    receiver = next((p for p in _people(db) if p.id == body.receiver_id), None)
    if receiver is None:
        raise HTTPException(400, "Pick who the documents are going to.")
    if body.sent_date > today:
        raise HTTPException(400, "The date sent can't be in the future.")
    if body.needs_return:
        if body.expected_return is None:
            raise HTTPException(400, "Pick the date the documents should come back by.")
        if body.expected_return < body.sent_date:
            raise HTTPException(400, "The return date can't be before the date sent.")
    items = [(i.name.strip(), i.doc_number.strip()) for i in body.items]
    if any(not n or not d for n, d in items):
        raise HTTPException(400, "Each document needs its name and its ID.")
    truck = None
    if body.truck_id is not None:
        truck = db.get(models.Truck, body.truck_id)
        if truck is None or truck.deleted_at is not None:
            raise HTTPException(400, "That truck isn't in the list any more.")
    m.receiver_id, m.receiver_name = receiver.id, receiver.name
    m.truck_id, m.truck_reg = (truck.id, truck.registration_number) if truck else (None, None)
    m.reason = body.reason.strip()
    m.sent_date = body.sent_date
    m.needs_return = body.needs_return
    m.expected_return = body.expected_return if body.needs_return else None
    m.items = [models.DocumentMovementItem(name=n[:80], doc_number=d[:80]) for n, d in items]


def _done(db: Session, m: models.DocumentMovement, user: TokenUser) -> dict:
    db.commit()
    emit(EVENT, {"id": m.id})
    return _out(_get_plain(db, m.id), user, today_ist())


def _get_plain(db: Session, movement_id: int) -> models.DocumentMovement:
    return (db.query(models.DocumentMovement).options(selectinload(models.DocumentMovement.items))
            .filter(models.DocumentMovement.id == movement_id).one())


# ── Reading ──────────────────────────────────────────────────────────────────

@router.get("")
def list_movements(db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> list[dict]:
    """The movements this person sent or received (Admin: all), newest first."""
    today = today_ist()
    rows = _visible(db, user).order_by(models.DocumentMovement.id.desc()).limit(3000).all()
    return [_out(m, user, today) for m in rows]


@router.get("/edit-history")
def edit_history(db: Session = Depends(get_db), _: TokenUser = Depends(require_roles())) -> list[dict]:
    """Document Movement → Edit History (Admin): every action, newest first."""
    E = models.DocumentMovementEditEvent
    rows = db.query(E).order_by(E.created_at.desc(), E.id.desc()).limit(3000).all()
    return [{"id": r.id, "record": r.record, "truck": r.truck, "event": r.event, "details": r.details or "",
             "actor_name": r.actor_name or "", "actor_role": r.actor_role or "",
             "created_at": r.created_at.isoformat() if r.created_at else None} for r in rows]


@router.get("/options")
def options(db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> dict:
    """The form's lists: document names, people and trucks."""
    T = models.Truck
    trucks = db.query(T.id, T.registration_number).filter(T.deleted_at.is_(None)).order_by(T.registration_number).all()
    return {
        "document_names": list(DOCUMENT_NAMES),
        "people": [{"id": p.id, "name": p.name, "role": p.software_designation} for p in _people(db) if p.id != user.id],
        "trucks": [{"id": t.id, "registration": t.registration_number} for t in trucks],
    }


@router.get("/my-actions")
def my_actions(db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> list[dict]:
    """For the bell: documents waiting for this person — to confirm they got
    them, to confirm they came back, or overdue with them."""
    today = today_ist()
    D = models.DocumentMovement
    rows = (db.query(D).options(selectinload(D.items))
            .filter(D.deleted_at.is_(None),
                    or_((D.receiver_id == user.id) & D.status.in_(("sent", "received")),
                        (D.sender_id == user.id) & (D.status == "returning")))
            .order_by(D.id.desc()).limit(200).all())
    out = []
    for m in rows:
        if m.status == "received" and not _late(m, today):
            continue
        row = _out(m, user, today)
        row["action"] = ("receive" if m.status == "sent" else "confirm_return" if m.status == "returning" else "late")
        out.append(row)
    return out


# ── Sender ───────────────────────────────────────────────────────────────────

@router.post("", status_code=201)
def create_movement(body: MovementIn, db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> dict:
    """Create Document Movement: the sender is the person logged in."""
    m = models.DocumentMovement(sender_id=user.id, sender_name=user.name, status="sent")
    _fill(db, m, body, user)
    db.add(m)
    db.flush()
    _log(db, m, "Created", user, "\n".join(f"{k}: {v}" for k, v in _snapshot(m).items()))
    return _done(db, m, user)


def _own(m: models.DocumentMovement, user: TokenUser, what: str) -> None:
    if m.sender_id != user.id and user.role != "Admin":
        raise HTTPException(403, f"Only the person who sent these documents (or Admin) can {what}.")
    if m.status != "sent":
        raise HTTPException(409, f"{m.receiver_name} has already confirmed they got these documents, so they can't be changed.")


@router.put("/{movement_id}")
def edit_movement(movement_id: int, body: MovementIn, db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> dict:
    m = _get(db, movement_id)
    _own(m, user, "edit them")
    if body.receiver_id == m.sender_id:
        raise HTTPException(400, "Pick the person the documents are going to, not the sender.")
    sender = TokenUser(id=m.sender_id, name=m.sender_name, role=user.role, staff_id=None)
    before = _snapshot(m)
    _fill(db, m, body, sender)
    m.updated_at = _now()
    db.flush()
    _log(db, m, "Edited", user, _diff(before, _snapshot(m)) or "Saved with no changes")
    return _done(db, m, user)


@router.delete("/{movement_id}")
def delete_movement(movement_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> dict:
    m = _get(db, movement_id)
    _own(m, user, "delete them")
    m.deleted_at = _now()
    _log(db, m, "Deleted", user, "\n".join(f"{k}: {v}" for k, v in _snapshot(m).items()))
    db.commit()
    emit(EVENT, {"id": m.id})
    return {"ok": True, "code": code(m)}


@router.put("/{movement_id}/confirm-return")
def confirm_return(movement_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> dict:
    """The sender has the documents back."""
    m = _get(db, movement_id)
    if m.sender_id != user.id and user.role != "Admin":
        raise HTTPException(403, "Only the person who sent these documents (or Admin) can confirm they came back.")
    if m.status != "returning":
        raise HTTPException(409, "These documents haven't been handed back yet.")
    m.status, m.returned_at, m.returned_by_name = "returned", _now(), user.name
    _log(db, m, "Return confirmed", user, f"Documents back with {m.sender_name}"
         + ("" if user.id == m.sender_id else f" (confirmed by {user.name})"))
    return _done(db, m, user)


# ── Receiver ─────────────────────────────────────────────────────────────────

@router.put("/{movement_id}/receive")
def receive(movement_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> dict:
    """"I've got it": the receiver has the documents."""
    m = _get(db, movement_id)
    if m.receiver_id != user.id:
        raise HTTPException(403, f"Only {m.receiver_name} can confirm they got these documents.")
    if m.status != "sent":
        raise HTTPException(409, "You've already confirmed these documents.")
    m.status = "received" if m.needs_return else "kept"
    m.received_at = _now()
    _log(db, m, "Received", user, f"{m.receiver_name} confirmed they got the documents"
         + ("" if m.needs_return else " (handed over for good)"))
    return _done(db, m, user)


@router.put("/{movement_id}/hand-back")
def hand_back(movement_id: int, body: HandBackIn, db: Session = Depends(get_db), user: TokenUser = Depends(member)) -> dict:
    """The receiver gives the documents back; the sender then confirms."""
    m = _get(db, movement_id)
    if m.receiver_id != user.id:
        raise HTTPException(403, f"Only {m.receiver_name} can hand these documents back.")
    if m.status != "received":
        raise HTTPException(409, "These documents aren't with you to hand back.")
    m.status, m.handed_back_at = "returning", _now()
    m.hand_back_note = (body.note or "").strip() or None
    _log(db, m, "Handed back", user, f"Given back to {m.sender_name}" + (f"\nNote: {m.hand_back_note}" if m.hand_back_note else ""))
    return _done(db, m, user)
