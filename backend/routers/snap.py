"""Snap To Fill from a phone (2026-12-25): the office computer has no webcam, so
it shows a QR code and a phone becomes the camera for that one trip.

No login on the phone. The code in the QR is the key, and it's kept small:
  - one trip, one phone (the first to open it), 15 minutes;
  - it can add photos to that trip, and edit or take back the ones it added, nothing else;
  - only its fingerprint (SHA-256) is stored, and it travels in a header, never
    in an address, so it isn't left in the server's logs.
Photos are saved under the name of the person who showed the QR code.

/snap/links...  the computer (normal login)
/snap/...       the phone (X-Snap-Code + X-Snap-Device)
"""
import hashlib
import json
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

import models
from database import get_db
from routers import trips as T
from security import TokenUser, get_current_user

LINK_MINUTES = 15

router = APIRouter(prefix="/snap", tags=["Snap To Fill phone"])         # the computer
phone_router = APIRouter(prefix="/snap", tags=["Snap To Fill phone"])   # the phone: no login


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _iso(d: datetime | None) -> str | None:
    return d.replace(tzinfo=timezone.utc).isoformat() if d else None


def _papers(db: Session, trip_id: int) -> list[models.TripPaper]:
    P = models.TripPaper
    return db.query(P).filter(P.trip_id == trip_id).order_by(P.created_at, P.id).all()


# ── The computer ─────────────────────────────────────────────────────────────

class LinkBody(BaseModel):
    trip_id: int


def _mine(db: Session, link_id: int, user: TokenUser) -> models.TripPhoneLink:
    link = db.query(models.TripPhoneLink).filter(models.TripPhoneLink.id == link_id).first()
    if not link or link.created_by_id != user.id:
        raise HTTPException(404, "This phone link wasn't found.")
    return link


@router.post("/links", status_code=201)
def create_link(body: LinkBody, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """A new QR code for a trip. The person's earlier ones stop working."""
    L = models.TripPhoneLink
    trip = db.query(models.Trip).filter(models.Trip.id == body.trip_id, models.Trip.deleted_at.is_(None)).first()
    if not trip:
        raise HTTPException(404, "Trip not found")
    T._papers_locked(trip)
    now = _now()
    # Old links are of no use to anyone: clear them out a day later.
    db.query(L).filter(L.expires_at < now - timedelta(days=1)).delete(synchronize_session=False)
    db.query(L).filter(L.created_by_id == user.id, L.ended_at.is_(None)).update({"ended_at": now}, synchronize_session=False)
    code = secrets.token_urlsafe(24)
    link = L(trip_id=trip.id, code_hash=_hash(code), created_by_id=user.id, created_by=user.name,
             created_at=now, expires_at=now + timedelta(minutes=LINK_MINUTES), paper_ids="[]")
    db.add(link)
    db.commit()
    return {"id": link.id, "code": code, "expires_at": _iso(link.expires_at)}


@router.get("/links/{link_id}")
def link_status(link_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """Asked every 2 seconds while a phone link is on: is the phone there, and the trip's papers now."""
    link = _mine(db, link_id, user)
    return {
        "state": "ended" if link.ended_at or link.expires_at <= _now() else "connected" if link.device_hash else "waiting",
        "expires_at": _iso(link.expires_at),
        "added": len(json.loads(link.paper_ids or "[]")),
        "papers": [T._paper_out(p) for p in _papers(db, link.trip_id)],
    }


@router.post("/links/{link_id}/end")
def end_link(link_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    link = _mine(db, link_id, user)
    if not link.ended_at:
        link.ended_at = _now()
        db.commit()
    return {"ok": True}


# ── The phone ────────────────────────────────────────────────────────────────

GONE = "This link has ended. Show a new QR code on the computer and scan it again."


def phone_link(request: Request, db: Session = Depends(get_db)) -> models.TripPhoneLink:
    """The link this phone holds. 410 when it's over, whatever the reason."""
    code, device = request.headers.get("x-snap-code") or "", request.headers.get("x-snap-device") or ""
    if not code or not 16 <= len(device) <= 100:
        raise HTTPException(410, GONE)
    L = models.TripPhoneLink
    # Locked, so two phones scanning at once can't both be the first.
    link = db.query(L).filter(L.code_hash == _hash(code)).with_for_update().first()
    if not link or link.ended_at or link.expires_at <= _now():
        raise HTTPException(410, GONE)
    if link.created_by_id is not None:
        person = db.query(models.Staff.frozen_at, models.Staff.deleted_at).filter(models.Staff.id == link.created_by_id).first()
        if not person or person.frozen_at or person.deleted_at:
            raise HTTPException(410, GONE)
    if not link.device_hash:
        if request.url.path.rstrip("/") != "/snap/open":
            raise HTTPException(410, GONE)
        link.device_hash = _hash(device)
        db.commit()
    elif not secrets.compare_digest(link.device_hash, _hash(device)):
        raise HTTPException(409, "Another phone is already using this QR code. Show a new one on the computer.")
    return link


def _link_trip(db: Session, link: models.TripPhoneLink) -> models.Trip:
    trip = db.query(models.Trip).filter(models.Trip.id == link.trip_id, models.Trip.deleted_at.is_(None)).first()
    if not trip:
        raise HTTPException(410, "This trip is no longer there.")
    return trip


@phone_router.post("/open")
def open_link(db: Session = Depends(get_db), link: models.TripPhoneLink = Depends(phone_link)):
    """The phone opened the page (again, if it was refreshed)."""
    trip = _link_trip(db, link)
    T._papers_locked(trip)
    counts = {"sheet": 0, "diesel": 0, "other": 0}
    rows = _papers(db, trip.id)
    for p in rows:
        counts[p.kind] = counts.get(p.kind, 0) + 1
    return {"trip_code": trip.trip_id, "expires_at": _iso(link.expires_at), "counts": counts,
            "room": max(0, T.PAPERS_PER_TRIP - len(rows)), "added": len(json.loads(link.paper_ids or "[]"))}


@phone_router.post("/papers", status_code=201)
def add_paper(file: UploadFile = File(...), kind: str = Form("sheet"), original: Optional[UploadFile] = File(None),
              corners: Optional[str] = Form(None), db: Session = Depends(get_db),
              link: models.TripPhoneLink = Depends(phone_link)):
    link_id = link.id
    out = T.store_trip_paper(db, link.trip_id, file, kind, link.created_by, original, corners)
    link = db.query(models.TripPhoneLink).filter(models.TripPhoneLink.id == link_id).with_for_update().first()
    if link:
        link.paper_ids = json.dumps(json.loads(link.paper_ids or "[]") + [out["id"]])
        db.commit()
    return out


@phone_router.put("/papers/{paper_id}/image")
def edit_paper(paper_id: int, file: UploadFile = File(...), corners: str = Form(...), db: Session = Depends(get_db),
               link: models.TripPhoneLink = Depends(phone_link)):
    """Cut a photo this phone added again, by hand."""
    if paper_id not in json.loads(link.paper_ids or "[]"):
        raise HTTPException(404, "Only photos taken with this phone can be edited here.")
    return T.recut_trip_paper(db, link.trip_id, paper_id, file, corners, link.created_by)


@phone_router.delete("/papers/{paper_id}", status_code=204)
def remove_paper(paper_id: int, db: Session = Depends(get_db), link: models.TripPhoneLink = Depends(phone_link)):
    """Take back a photo this phone added (blurred, wrong paper)."""
    ids = json.loads(link.paper_ids or "[]")
    if paper_id not in ids:
        raise HTTPException(404, "Only photos taken with this phone can be removed here.")
    link.paper_ids = json.dumps([i for i in ids if i != paper_id])
    T.drop_trip_paper(db, link.trip_id, paper_id)


@phone_router.post("/end")
def finish(db: Session = Depends(get_db), link: models.TripPhoneLink = Depends(phone_link)):
    link.ended_at = _now()
    db.commit()
    return {"ok": True}
