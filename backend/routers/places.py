"""Assign Trip form, typed places: the states, the place search for one state
(places.py), and Admin adding a place the list is missing."""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from database import get_db
import models
import places
from security import get_current_user, require_roles, TokenUser

router = APIRouter(prefix="/places", tags=["Places"])


@router.get("/states")
def list_states():
    return places.STATES


@router.get("/search")
def search_places(state: str = Query(..., max_length=100), q: str = Query(..., min_length=1, max_length=100),
                  limit: int = Query(10, ge=1, le=25), db: Session = Depends(get_db)):
    if not places.state_name(state):
        raise HTTPException(422, f"Unknown state: {state}")
    return places.search(db, state, q, limit)


class PlaceIn(BaseModel):
    name: str = Field(..., min_length=2, max_length=200)
    state: str = Field(..., max_length=100)
    district: Optional[str] = Field(None, max_length=120)
    pincode: Optional[str] = Field(None, max_length=10)
    lat: Optional[float] = Field(None, ge=-90, le=90)
    lon: Optional[float] = Field(None, ge=-180, le=180)


@router.post("", status_code=201, dependencies=[Depends(require_roles())])   # Admin only
def add_place(payload: PlaceIn, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    st = places.state_name(payload.state)
    if not st:
        raise HTTPException(422, f"Unknown state: {payload.state}")
    name = " ".join(payload.name.split()).upper()
    if (payload.lat is None) != (payload.lon is None):
        raise HTTPException(422, "Give both the latitude and the longitude, or neither.")
    if db.query(models.Place).filter(models.Place.state == st, models.Place.name == name).first():
        raise HTTPException(409, f"{name} is already in the list for {st.title()}.")
    p = models.Place(name=name, state=st, district=(payload.district or "").strip().upper() or None,
                     pincode=(payload.pincode or "").strip() or None, lat=payload.lat, lon=payload.lon,
                     added_by=(current_user.name or "")[:120] or None)
    db.add(p)
    db.commit()
    return {"id": p.id, "name": p.name, "state": p.state, "district": p.district,
            "pincode": p.pincode, "lat": payload.lat, "lon": payload.lon, "kind": "added"}
