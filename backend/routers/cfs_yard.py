"""The CFS/yard directory behind TripFormDialog's "View All CFS" / "View All
Yard" (Route Information, when "Use Yard/CFS instead of Routes" is on).
Seeded once from the lists that used to be hardcoded in lib/lane-places.ts
(see main.py's startup seed) — Admin-editable from here on, same pattern as
Maintenance Types. Deletion is soft (deleted_at) so an approved deletion
lands on the "Archive" page with Restore / Permanently Delete, same as
Driver/Truck/Staff/Customer/Vendor — see deletion_approvals.py's
approve_deletion and resources/archive/page.tsx."""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

from database import get_db
import models, schemas
from security import get_current_user, require_roles, TokenUser

router = APIRouter(prefix="/cfs-yard", tags=["CFS/Yard"])

# Our Facilities (resources/facilities): who manages the CFS / Yard lists.
# Admin directly; the Commercial Managers add directly, but a rename needs an
# approved Edit Approval first (same as Our Customers) and a delete goes through
# Deletion Approvals. Anyone signed in can still read the lists (the Assign Trip
# form picks from them).
MANAGE = [Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))]


def _log(db: Session, entry: models.CfsYardEntry, event: str, user: TokenUser, detail: str | None = None) -> None:
    db.add(models.CfsYardEditEvent(entry_id=entry.id, kind=entry.kind, name=entry.name, event=event,
                                   detail=detail, actor_name=user.name, actor_role=user.role))


def _pincode(value: str | None) -> str | None:
    """A 6-digit PIN code, None when blank."""
    value = "".join((value or "").split())
    if value and not (value.isdigit() and len(value) == 6):
        raise HTTPException(400, "PIN code is 6 digits, e.g. 628101.")
    return value or None


def _address(value: str | None) -> str | None:
    """Trimmed address, None when blank (max 500 characters)."""
    value = (value or "").strip()
    if len(value) > 500:
        raise HTTPException(400, "Address is too long (500 characters at most).")
    return value or None


def _pin(lat: float | None, lon: float | None) -> tuple[float | None, float | None]:
    """A map pin: both or neither, and in India (geo_distance.pinned's check)."""
    if lat is None and lon is None:
        return None, None
    if lat is None or lon is None:
        raise HTTPException(400, "A map pin needs both latitude and longitude.")
    import geo_distance
    try:
        geo_distance.pinned(lat, lon)
    except geo_distance.GeoError as e:
        raise HTTPException(400, str(e))
    return round(float(lat), 6), round(float(lon), 6)


def _pin_label(lat: float | None, lon: float | None, user: TokenUser) -> str | None:
    """What the map calls a pinned spot (Geoapify reverse lookup, cached for good),
    shown in place of a bare "Pinned". None when there's no pin or no answer."""
    if lat is None or lon is None:
        return None
    import geo_distance, geo_usage
    try:
        with geo_usage.as_user(user):
            name = (geo_distance.place_name(lat, lon).get("name") or "").strip()
    except Exception:          # no key, budget used up, service down: the pin still saves
        return None
    return name[:300] or None


def ensure_fuel_station(db: Session, name: str | None, by: str, where: str = "a fuel log") -> str | None:
    """The fuel log's Fuel Station, from Our Facilities → Fuel Stations. A name
    not on the list yet is added there, marked "Added from a fuel log by <name>",
    so Admin can tidy it later (user, 2026-12-20). Returns the name to save:
    the list's own spelling when it matches, ignoring case and spaces."""
    name = " ".join((name or "").split())
    if not name:
        return None
    E = models.CfsYardEntry
    for (existing,) in db.query(E.name).filter(E.kind == "FUEL", E.deleted_at.is_(None)).all():
        if existing.strip().lower() == name.lower():
            return existing
    entry = E(kind="FUEL", name=name[:200], added_from=f"Added from {where} by {by}"[:200])
    db.add(entry)
    db.flush()
    db.add(models.CfsYardEditEvent(entry_id=entry.id, kind="FUEL", name=entry.name, event="Created",
                                   detail=f"Added from {where}"[:300], actor_name=by or "Someone"))
    return entry.name


def _as_floats(e: models.CfsYardEntry) -> tuple[float | None, float | None]:
    return (float(e.lat) if e.lat is not None else None, float(e.lon) if e.lon is not None else None)


def _approved_edit(db: Session, entry_id: int, user: TokenUser) -> models.EditApprovalRequest | None:
    """The caller's approved, unused Edit Approval for this entry (None for Admin)."""
    if user.role == "Admin" or user.id is None:
        return None
    return (db.query(models.EditApprovalRequest)
            .filter(models.EditApprovalRequest.resource_type == "CfsYardEntry",
                    models.EditApprovalRequest.resource_id == entry_id,
                    models.EditApprovalRequest.staff_db_id == user.id,
                    models.EditApprovalRequest.action == "Edit",
                    models.EditApprovalRequest.status == "Approved",
                    models.EditApprovalRequest.used_at.is_(None))
            .order_by(models.EditApprovalRequest.approved_at.desc())
            .first())


class DistanceIn(BaseModel):
    from_id: int
    to_id: int


@router.get("/place-name", dependencies=MANAGE)
def place_name(lat: float = Query(..., ge=-90, le=90), lon: float = Query(..., ge=-180, le=180),
               current_user: TokenUser = Depends(get_current_user)):
    """Our Facilities → Pick on map: what the map calls the pinned spot, offered
    as the address when the Address box is empty (Geoapify, cached)."""
    import geo_distance, geo_usage
    _pin(lat, lon)
    try:
        with geo_usage.as_user(current_user):
            return geo_distance.place_name(lat, lon)
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))


@router.post("/distance", dependencies=MANAGE)
def facility_distance(payload: DistanceIn, db: Session = Depends(get_db),
                      current_user: TokenUser = Depends(get_current_user)):
    """Assign Trip form (Use Yard/CFS): the truck road distance, one way, between
    two pinned facilities — fills Approximate KM. Cached by geo_usage, so the
    same pair costs nothing the second time."""
    import geo_distance, geo_usage
    ends = []
    for entry_id in (payload.from_id, payload.to_id):
        e = db.get(models.CfsYardEntry, entry_id)
        if not e or e.deleted_at is not None:
            raise HTTPException(404, "That CFS or yard no longer exists.")
        if e.lat is None or e.lon is None:
            raise HTTPException(422, f"'{e.name}' has no map pin yet. Pin it on Our Facilities.")
        ends.append(e)
    a, b = ends
    try:
        with geo_usage.as_user(current_user):
            r = geo_distance.road_distance(a.name, None, b.name, None, _as_floats(a), _as_floats(b))
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))
    return {"km": r["km"], "minutes": r.get("minutes"), "from": a.name, "to": b.name}


@router.get("/edit-events", response_model=list[schemas.CfsYardEditEventOut], dependencies=[Depends(require_roles())])
def list_edit_events(db: Session = Depends(get_db)):
    """Admin: Our Facilities → Edit History, newest first."""
    return (db.query(models.CfsYardEditEvent)
            .order_by(models.CfsYardEditEvent.created_at.desc(), models.CfsYardEditEvent.id.desc())
            .all())


@router.get("", response_model=list[schemas.CfsYardEntryOut])
def list_entries(db: Session = Depends(get_db)):
    return (
        db.query(models.CfsYardEntry)
        .filter(models.CfsYardEntry.deleted_at.is_(None))
        .order_by(models.CfsYardEntry.kind, models.CfsYardEntry.name)
        .all()
    )


@router.get("/deleted-ids", response_model=list[int])
def list_deleted_ids(
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles()),  # Admin only
):
    """IDs currently soft-deleted — the Archive page cross-checks this against
    its own Approved-deletion history to decide what's "currently archived"."""
    rows = db.query(models.CfsYardEntry.id).filter(models.CfsYardEntry.deleted_at.isnot(None)).all()
    return [i for (i,) in rows]


@router.post("", response_model=schemas.CfsYardEntryOut, status_code=201, dependencies=MANAGE)
def create_entry(
    payload: schemas.CfsYardEntryCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    name = payload.name.strip()
    if not name:
        raise HTTPException(400, "Name is required.")
    if db.query(models.CfsYardEntry).filter(
        models.CfsYardEntry.kind == payload.kind,
        models.CfsYardEntry.name == name,
        models.CfsYardEntry.deleted_at.is_(None),
    ).first():
        raise HTTPException(400, f"'{name}' already exists.")
    lat, lon = _pin(payload.lat, payload.lon)
    record = models.CfsYardEntry(kind=payload.kind, name=name, address=_address(payload.address),
                                 pincode=_pincode(payload.pincode), lat=lat, lon=lon,
                                 pin_label=_pin_label(lat, lon, current_user))
    db.add(record)
    db.flush()
    _log(db, record, "Created", current_user)
    db.commit()
    db.refresh(record)
    return record


@router.put("/{entry_id}", response_model=schemas.CfsYardEntryOut, dependencies=MANAGE)
def update_entry(
    entry_id: int,
    payload: schemas.CfsYardEntryUpdate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    record = db.query(models.CfsYardEntry).with_for_update().filter(models.CfsYardEntry.id == entry_id).first()
    if not record:
        raise HTTPException(404, "Entry not found.")
    # Not Admin: only under an approved Edit Approval for this entry (used up on save).
    approval = _approved_edit(db, entry_id, current_user)
    if current_user.role != "Admin" and approval is None:
        raise HTTPException(403, "Editing a CFS or yard needs Admin's approval first. Send an edit request.")
    old_name, old_address, old_pin, old_pincode = record.name, record.address, _as_floats(record), record.pincode
    if payload.client_version is not None and record.version != payload.client_version:
        raise HTTPException(
            409,
            "This entry was modified by someone else while you were editing. "
            "Please refresh and try again.",
        )
    if payload.name is not None:
        name = payload.name.strip()
        if not name:
            raise HTTPException(400, "Name is required.")
        if db.query(models.CfsYardEntry).filter(
            models.CfsYardEntry.kind == record.kind,
            models.CfsYardEntry.name == name,
            models.CfsYardEntry.id != entry_id,
            models.CfsYardEntry.deleted_at.is_(None),
        ).first():
            raise HTTPException(400, f"'{name}' already exists.")
        record.name = name
    if payload.address is not None:
        record.address = _address(payload.address)
    if payload.pincode is not None:
        record.pincode = _pincode(payload.pincode)
    if {"lat", "lon"} & payload.model_fields_set:
        record.lat, record.lon = _pin(payload.lat, payload.lon)
    if _as_floats(record) != old_pin or (record.lat is not None and not record.pin_label):
        record.pin_label = _pin_label(*_as_floats(record), current_user)
    record.version = (record.version or 1) + 1
    if approval is not None:
        approval.used_at = datetime.now(timezone.utc)
    changes = []
    if record.name != old_name:
        changes.append(f"Renamed from {old_name}")
    if record.address != old_address:
        changes.append("Address added" if not old_address else "Address removed" if not record.address else "Address changed")
    if record.pincode != old_pincode:
        changes.append(f"PIN code {record.pincode}" if record.pincode else "PIN code removed")
    if _as_floats(record) != old_pin:
        changes.append("Location set" if old_pin[0] is None else "Location removed" if record.lat is None else "Location moved")
    _log(db, record, "Edited", current_user, "; ".join(changes) or None)
    db.commit()
    db.refresh(record)
    return record


@router.post("/{entry_id}/pin-label", response_model=schemas.CfsYardEntryOut, dependencies=MANAGE)
def fill_pin_label(entry_id: int, db: Session = Depends(get_db),
                   current_user: TokenUser = Depends(get_current_user)):
    """Our Facilities: a pin saved before pins were named gets its name, once.
    Not an edit (no approval, no version bump, no Edit History row)."""
    record = db.get(models.CfsYardEntry, entry_id)
    if not record or record.deleted_at is not None:
        raise HTTPException(404, "Entry not found.")
    if record.lat is not None and not record.pin_label:
        label = _pin_label(*_as_floats(record), current_user)
        if label:
            record.pin_label = label
            db.commit()
            db.refresh(record)
    return record


@router.delete("/{entry_id}", status_code=204, dependencies=[Depends(require_roles())])
def delete_entry(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Admin only: soft-deletes an entry directly (recoverable from the
    Archive page). Every other role must file a DeletionApprovalRequest via
    POST /deletion-approvals instead, reviewed on the "Deletion Approvals"
    page — see deletion_approvals.py's approve_deletion, which performs the
    same soft delete once an Admin approves. A self-approved
    DeletionApprovalRequest row is logged here for audit visibility, same
    pattern as vendors.py's delete_vendor."""
    record = db.get(models.CfsYardEntry, entry_id)
    if not record or record.deleted_at is not None:
        raise HTTPException(404, "Entry not found.")
    now = datetime.now(timezone.utc)
    db.add(models.DeletionApprovalRequest(
        resource_type="CfsYardEntry",
        resource_id=entry_id,
        resource_name=f"{record.kind} — {record.name}",
        requested_by_staff_id=current_user.id or 0,
        requested_by_name=current_user.name,
        reason="Deleted directly by Admin — no approval required.",
        status="Approved",
        approved_by_name=current_user.name,
        approved_at=now,
    ))
    record.deleted_at = now
    _log(db, record, "Deleted", current_user)
    db.commit()


@router.post("/{entry_id}/restore", response_model=schemas.CfsYardEntryOut)
def restore_entry(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles()),  # Admin only
):
    record = db.get(models.CfsYardEntry, entry_id)
    if not record or record.deleted_at is None:
        raise HTTPException(404, "Entry not found in the archive.")
    if db.query(models.CfsYardEntry).filter(
        models.CfsYardEntry.kind == record.kind,
        models.CfsYardEntry.name == record.name,
        models.CfsYardEntry.id != entry_id,
        models.CfsYardEntry.deleted_at.is_(None),
    ).first():
        raise HTTPException(400, f"'{record.name}' already exists — rename before restoring.")
    record.deleted_at = None
    _log(db, record, "Restored", current_user)
    db.commit()
    db.refresh(record)
    return record


@router.delete("/{entry_id}/permanent", status_code=204, dependencies=[Depends(require_roles())])
def permanently_delete_entry(
    entry_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    record = db.get(models.CfsYardEntry, entry_id)
    if not record or record.deleted_at is None:
        raise HTTPException(404, "Entry not found in the archive.")
    _log(db, record, "Permanently Deleted", current_user)
    db.flush()
    db.delete(record)
    db.commit()
