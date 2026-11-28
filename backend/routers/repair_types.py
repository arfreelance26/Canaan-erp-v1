from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session
from database import get_db
import models, schemas
from security import get_current_user, has_role, TokenUser

router = APIRouter(prefix="/repair-types", tags=["Repair Types"])

_REPAIRS_ROLES = {"Admin", "Commercial Manager", "Assistant Commercial Manager", "Yard Supervisor"}


@router.get("", response_model=list[schemas.RepairTypeOut])
def list_repair_types(db: Session = Depends(get_db)):
    return db.query(models.RepairType).order_by(models.RepairType.name).all()


@router.get("/edit-events", response_model=list[schemas.RepairTypeEditEventListOut])
def list_all_repair_type_edit_events(db: Session = Depends(get_db)):
    """Every Create/Edit/Delete event ever logged, across every repair type
    — the page-wide "Edit History" log on Repairs Management. Most recent
    first. Registered before GET /{repair_type_id} so "edit-events" isn't
    swallowed as a repair_type_id path param."""
    return (
        db.query(models.RepairTypeEditEvent)
        .order_by(models.RepairTypeEditEvent.created_at.desc(), models.RepairTypeEditEvent.id.desc())
        .all()
    )


@router.post("", response_model=schemas.RepairTypeOut, status_code=201)
def create_repair_type(payload: schemas.RepairTypeCreate, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    if not has_role(current_user, _REPAIRS_ROLES):
        raise HTTPException(403, "Not authorized to manage Repair Types.")
    if db.query(models.RepairType).filter(models.RepairType.name == payload.name).first():
        raise HTTPException(400, f"Repair type '{payload.name}' already exists")
    record = models.RepairType(**payload.model_dump())
    db.add(record)
    db.commit()
    db.refresh(record)
    db.add(models.RepairTypeEditEvent(
        repair_type_id=record.id, name=record.name, event="Repair Type Created",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    return record


@router.put("/{repair_type_id}", response_model=schemas.RepairTypeOut)
def update_repair_type(repair_type_id: int, payload: schemas.RepairTypeUpdate, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    if not has_role(current_user, _REPAIRS_ROLES):
        raise HTTPException(403, "Not authorized to manage Repair Types.")
    record = db.query(models.RepairType).with_for_update().filter(models.RepairType.id == repair_type_id).first()
    if not record:
        raise HTTPException(404, "Repair type not found")
    if payload.client_version is not None and record.version != payload.client_version:
        raise HTTPException(
            409,
            "This repair type was modified by someone else while you were editing. "
            "Please refresh the page to get the latest data and try again."
        )
    for field, value in payload.model_dump(exclude_unset=True, exclude={"client_version"}).items():
        setattr(record, field, value)
    record.version = (record.version or 1) + 1
    db.add(models.RepairTypeEditEvent(
        repair_type_id=record.id, name=record.name, event="Repair Type Edited",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.commit()
    db.refresh(record)
    return record


@router.delete("/{repair_type_id}", status_code=204)
def delete_repair_type(repair_type_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    if not has_role(current_user, _REPAIRS_ROLES):
        raise HTTPException(403, "Not authorized to manage Repair Types.")
    record = db.get(models.RepairType, repair_type_id)
    if not record:
        raise HTTPException(404, "Repair type not found")
    db.add(models.RepairTypeEditEvent(
        repair_type_id=record.id, name=record.name, event="Repair Type Deleted",
        actor_name=current_user.name, actor_role=current_user.role,
    ))
    db.delete(record)
    db.commit()
