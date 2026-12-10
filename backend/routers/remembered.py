"""Remembered entries (2026-12-08): the shared drop-down lists behind boxes
like Maintenance Location. Saved when a form is submitted, newest first,
one shared list per box; anyone signed in can remove an entry."""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import models
from database import get_db
from security import TokenUser, get_current_user

router = APIRouter(prefix="/remembered", tags=["Remembered Entries"])

# The boxes that keep a list. A new box adds its name here.
LISTS = {"maintenance_location"}
MAX_LEN = 200
LIMIT = 200          # newest kept; older ones drop off


class Values(BaseModel):
    values: list[str]


def _list(name: str) -> str:
    if name not in LISTS:
        raise HTTPException(404, "No such list.")
    return name


def _clean(v: str) -> str:
    return " ".join((v or "").split())[:MAX_LEN]


@router.get("/{name}")
def list_entries(name: str, db: Session = Depends(get_db)) -> list[dict]:
    rows = (db.query(models.RememberedEntry).filter(models.RememberedEntry.list_name == _list(name))
            .order_by(models.RememberedEntry.seq.desc(), models.RememberedEntry.id.desc()).limit(LIMIT).all())
    return [{"id": r.id, "value": r.value} for r in rows]


@router.post("/{name}")
def remember(name: str, body: Values, db: Session = Depends(get_db),
             user: TokenUser = Depends(get_current_user)) -> list[dict]:
    """Add these values (or move them to the top if already there, ignoring case)."""
    remember_values(db, _list(name), body.values, user.name)
    return list_entries(name, db)


def remember_values(db: Session, name: str, values: list[str], who: str | None) -> None:
    """Also used by forms that save these values themselves (Create Maintenance Record)."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    seen: set[str] = set()
    seq = (db.query(func.max(models.RememberedEntry.seq)).filter(models.RememberedEntry.list_name == name).scalar() or 0)
    for raw in values[:20]:
        v = _clean(raw)
        if not v or v.lower() in seen:
            continue
        seen.add(v.lower())
        seq += 1
        row = (db.query(models.RememberedEntry)
               .filter(models.RememberedEntry.list_name == name, models.RememberedEntry.value == v).first())
        if row:
            row.last_used_at, row.seq = now, seq
        else:
            db.add(models.RememberedEntry(list_name=name, value=v, created_by=who, last_used_at=now, seq=seq))
    db.commit()
    # Keep the list to LIMIT entries.
    old = [r.id for r in db.query(models.RememberedEntry.id).filter(models.RememberedEntry.list_name == name)
           .order_by(models.RememberedEntry.seq.desc(), models.RememberedEntry.id.desc()).offset(LIMIT).all()]
    if old:
        db.query(models.RememberedEntry).filter(models.RememberedEntry.id.in_(old)).delete(synchronize_session=False)
        db.commit()


@router.delete("/{name}/{entry_id}", status_code=204)
def forget(name: str, entry_id: int, db: Session = Depends(get_db)) -> None:
    row = db.get(models.RememberedEntry, entry_id)
    if not row or row.list_name != _list(name):
        raise HTTPException(404, "Already removed from the list.")
    db.delete(row)
    db.commit()
