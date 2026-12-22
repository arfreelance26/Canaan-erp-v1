"""ID Forge — staff ID cards, made in the app (Tools → ID Forge, Admin only).

The back of every card carries the same company details; Admin edits them
with Edit Profile and they're kept in app_settings (settings_store). The
company seal (front, above Issuing Authority) is a picture, kept in
id_card_assets."""
import base64
import binascii
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import models
import settings_store
from audit import record_audit
from database import get_db
from security import TokenUser, require_roles

router = APIRouter(prefix="/id-forge", tags=["ID Forge"])

MAX = settings_store.ID_CARD_FIELD_MAX
SEAL_KEY = "seal"
SEAL_MAX_BYTES = 2 * 1024 * 1024
SEAL_PREFIXES = ("data:image/png;base64,", "data:image/jpeg;base64,")


class CompanyIn(BaseModel):
    address: str = Field(max_length=MAX)
    phone: str = Field(max_length=MAX)
    email: str = Field(max_length=MAX)
    website: str = Field(max_length=MAX)
    # Left out: the seal stays as it is. null: the seal is removed.
    seal: Optional[str] = Field(default=None, max_length=3_000_000)


def _seal(db: Session) -> Optional[str]:
    row = db.get(models.IdCardAsset, SEAL_KEY)
    return row.value if row else None


def _check_seal(value: str) -> str:
    prefix = next((p for p in SEAL_PREFIXES if value.startswith(p)), None)
    if not prefix:
        raise HTTPException(400, "The seal must be a PNG or JPG picture.")
    try:
        raw = base64.b64decode(value[len(prefix):], validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(400, "The seal picture couldn't be read. Choose it again.")
    if not raw:
        raise HTTPException(400, "The seal picture is empty. Choose it again.")
    if len(raw) > SEAL_MAX_BYTES:
        raise HTTPException(400, "The seal picture is over 2 MB. Choose a smaller one.")
    return value


def _company(db: Session) -> dict:
    return {**settings_store.id_card_company(db), "seal": _seal(db)}


@router.get("/company", dependencies=[Depends(require_roles())])
def get_company(db: Session = Depends(get_db)):
    return _company(db)


@router.put("/company")
def set_company(
    payload: CompanyIn,
    request: Request,
    db: Session = Depends(get_db),
    user: TokenUser = Depends(require_roles()),
):
    details = {k: v.strip() for k, v in payload.model_dump(exclude={"seal"}).items()}
    empty = [k for k, v in details.items() if not v]
    if empty:
        raise HTTPException(400, f"Fill in: {', '.join(empty)}.")
    seal_sent = "seal" in payload.model_fields_set
    new_seal = _check_seal(payload.seal) if seal_sent and payload.seal else None
    before = settings_store.id_card_company(db)
    seal_before = _seal(db)
    settings_store.set_id_card_company(db, details)
    changed = sorted(k for k in details if details[k] != before[k])
    if seal_sent and new_seal != seal_before:
        row = db.get(models.IdCardAsset, SEAL_KEY)
        if new_seal is None:
            if row:
                db.delete(row)
        elif row:
            row.value = new_seal
        else:
            db.add(models.IdCardAsset(key=SEAL_KEY, value=new_seal))
        db.commit()
        changed.append("seal removed" if new_seal is None else "seal")
    record_audit(
        "id_forge.company", request=request, actor_id=user.id, actor_name=user.name,
        actor_role=user.role, detail="edited: " + ", ".join(changed) if changed else "no changes",
    )
    return _company(db)
