"""Maintenance Approvals — every new maintenance record waits for Admin or
Accounts before it reaches the truck's record.

A request is created by the Update Maintenance Record form ("Web") or by a
Trip Sheet's Major Repairs ("Trip Sheet", one per repair line). Until it's
approved nothing else sees it: the truck's records, running cost, P&L, vendor
records and reminders only ever read real MaintenanceRecord rows, which are
created here on approval (routers/maintenance.create_record).

A job whose cost isn't known yet can be saved as "Scheduled" instead: it
keeps the details (and the real date of the work) and waits in the truck's
Scheduled Records until someone adds the costs, which sends it on as
"Pending". Nothing counts a scheduled job — no record, cost, P&L or running
cost — until it's approved, and then on its own date, so the right period's
figures change. The places that show figures warn when a job in their
period is still waiting for its cost.

A rejected request can be fixed and sent back by the person who submitted
it (Maintenance Requests → Submit for Re-Verification): the same request
returns to Pending with the edited details, keeping the last rejection's
reason for the approver. A trip-sheet repair keeps its line fingerprint, so
re-saving the sheet neither duplicates nor cancels it.

Edits to existing records are unchanged — they still go to Edit Approvals.
Admin and Accounts may approve their own requests.
"""
import hashlib
import json
from decimal import Decimal
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.orm import Session

import models
import schemas
from database import get_db
from routers.maintenance import (
    PROOF_IMAGE_MIMES, PROOF_MAX_BYTES, PROOF_MAX_IMAGES, PROOF_MAX_PDFS,
    _apply_maintenance_by, _clean_items, _proof_mime, check_new_record, create_record,
)
from security import TokenUser, get_current_user, has_role, require_roles
from websocket_manager import emit

router = APIRouter(prefix="/maintenance-requests", tags=["Maintenance Approvals"])

APPROVER_ROLES = ("Admin", "Accounts")
# Who may add the costs to a scheduled job besides the person who scheduled it.
SCHEDULE_EDITOR_ROLES = ("Admin", "Maintenance")
# A scheduled job waiting this long reminds its owner and shows in the recap.
SCHEDULED_REMIND_DAYS = 7
# Update Maintenance Record → "Choose the Maintenance type".
IN_TRIP = "IN-TRIP REPAIR"
NORMAL = "NORMAL MAINTENANCE"
AUTO_APPROVED = "Auto-approved · In-Trip Repair"
# An in-trip repair's trip: started (any stage after Assigned) up to Completed.
# Assigned too since 2026-12-09: In Trip Maintenance lists a trip from the moment it's assigned.
IN_TRIP_STATUSES = ("Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded", "Completed")


def _open_for_repairs(trip: models.Trip) -> bool:
    """Assigned up to Completed — or cancelled with its in-trip expenses sent back
    (2026-12-09): the money was spent, so they're still fixed and verified."""
    return trip.status in IN_TRIP_STATUSES or (trip.status == "Cancelled" and trip.in_trip_state == "returned")
approver = require_roles("Accounts")       # Admin always passes
trip_checker = require_roles("Maintenance")  # "No In-Trip Repair" — Admin always passes


def _is_approver(user: TokenUser) -> bool:
    return has_role(user, APPROVER_ROLES)


def _mine(user: TokenUser):
    """Requests this person submitted — by staff id, or by name for the staff-less admin login."""
    if user.id is not None:
        return models.MaintenanceRequest.submitted_by_id == user.id
    return (models.MaintenanceRequest.submitted_by_id.is_(None)) & (models.MaintenanceRequest.submitted_by_name == user.name)


def _is_submitter(req: models.MaintenanceRequest, user: TokenUser) -> bool:
    return req.submitted_by_id == user.id if user.id is not None else req.submitted_by_name == user.name


def _changed() -> None:
    emit("maintenance_request_updated", {})


def _out(db: Session, rows: list[models.MaintenanceRequest]) -> list[schemas.MaintenanceRequestOut]:
    """Requests with their truck / trip labels and proof counts, in a few grouped queries."""
    if not rows:
        return []
    trucks = {
        t.id: t for t in db.query(models.Truck.id, models.Truck.truck_id, models.Truck.registration_number)
        .filter(models.Truck.id.in_({r.truck_id for r in rows}))
    }
    trip_ids = {r.trip_id for r in rows if r.trip_id}
    trips = {
        t.id: t for t in db.query(models.Trip.id, models.Trip.trip_id, models.Trip.in_trip_state, models.Trip.status)
        .filter(models.Trip.id.in_(trip_ids))
    } if trip_ids else {}
    counts = dict(
        db.query(models.MaintenanceRequestProof.request_id, func.count(models.MaintenanceRequestProof.id))
        .filter(models.MaintenanceRequestProof.request_id.in_([r.id for r in rows]))
        .group_by(models.MaintenanceRequestProof.request_id)
    )
    out = []
    for r in rows:
        t = trucks.get(r.truck_id)
        item = schemas.MaintenanceRequestOut.model_validate(r)
        item.truck_id_str = t.truck_id if t else None
        item.registration_number = t.registration_number if t else None
        trip = trips.get(r.trip_id)
        item.trip_id_str = trip.trip_id if trip else None
        item.trip_in_trip_state = trip.in_trip_state if trip else None
        item.trip_cancelled = bool(trip and trip.status == "Cancelled")
        item.proof_count = int(counts.get(r.id, 0))
        out.append(item)
    return out


def _get(db: Session, request_id: int, lock: bool = False) -> models.MaintenanceRequest:
    q = db.query(models.MaintenanceRequest).filter(models.MaintenanceRequest.id == request_id)
    if lock:
        q = q.with_for_update()
    req = q.first()
    if not req:
        raise HTTPException(404, "Request not found")
    return req


def _payload_json(payload: schemas.MaintenanceRecordCreate) -> dict:
    return json.loads(payload.model_dump_json())


# ── Submit ──────────────────────────────────────────────────────────────────

def _prepared(db: Session, payload: schemas.MaintenanceRecordCreate, *, need_cost: bool) -> schemas.MaintenanceRecordCreate:
    """Checked and with names snapshotted: the vendor's (each repair line's
    too) so the approval card always shows it, and the cost as the total of
    the costs known so far."""
    if not (payload.maintenance_type or "").strip():
        raise HTTPException(400, "Select the Maintenance Type.")
    check_new_record(db, payload, need_cost=need_cost)
    data = _apply_maintenance_by(db, payload.model_dump())
    if data.get("items"):
        data["items"] = _clean_items(db, data["items"], need_cost=need_cost)
        data["cost"] = sum((Decimal(str(i["cost"])) for i in data["items"] if i.get("cost") is not None), Decimal("0"))
    elif need_cost and data.get("cost") is None:
        raise HTTPException(400, "Enter the cost.")
    return schemas.MaintenanceRecordCreate(**data)


def _check_repair_trip(db: Session, trip_id: int | None, truck_db_id: int) -> models.Trip:
    """An in-trip repair's trip: this truck's, Assigned up to Completed, not verified yet."""
    if not trip_id:
        raise HTTPException(400, "Select the trip this repair happened on.")
    trip = db.get(models.Trip, trip_id)
    truck = db.get(models.Truck, truck_db_id)
    if trip is None or trip.deleted_at is not None:
        raise HTTPException(404, "Trip not found.")
    if truck is None or trip.vehicle_id != truck.truck_id:
        raise HTTPException(400, f"{trip.trip_id} isn't this truck's trip.")
    if not _open_for_repairs(trip):
        raise HTTPException(400, f"{trip.trip_id} is {trip.status}: pick a trip from Assigned up to Completed.")
    if trip.verification_status == "verified":
        raise HTTPException(400, f"{trip.trip_id} is already verified.")
    return trip


def _check_open(trip: models.Trip | None) -> None:
    """No new in-trip repair once the trip's repairs are marked complete or verified."""
    if trip is not None and trip.in_trip_state in ("complete", "verified"):
        raise HTTPException(409, f"{trip.trip_id}'s in-trip repairs are already marked complete"
                                 f"{' and verified' if trip.in_trip_state == 'verified' else ''}.")


def _reset_state(trip: models.Trip) -> None:
    trip.in_trip_state = None
    trip.in_trip_completed_by = trip.in_trip_completed_at = None
    trip.in_trip_decided_by = trip.in_trip_decided_at = None
    trip.in_trip_return_reason = None
    trip.in_trip_returned_by = trip.in_trip_returned_at = None


def _clear_no_repair(db: Session, trip_id: int | None) -> None:
    trip = db.get(models.Trip, trip_id) if trip_id else None
    if trip is not None and trip.no_in_trip_repair:
        trip.no_in_trip_repair = False
        trip.no_in_trip_repair_by = None
        trip.no_in_trip_repair_at = None


def _in_trip_counts(db: Session, trip_ids: list[int]) -> dict[int, int]:
    """In-trip repairs on each trip: recorded, or waiting for their cost (not rejected / removed)."""
    if not trip_ids:
        return {}
    return dict(
        db.query(models.MaintenanceRequest.trip_id, func.count(models.MaintenanceRequest.id))
        .filter(models.MaintenanceRequest.kind == IN_TRIP, models.MaintenanceRequest.trip_id.in_(trip_ids),
                models.MaintenanceRequest.status.in_(("Approved", "Scheduled", "Pending")))
        .group_by(models.MaintenanceRequest.trip_id)
    )


def _record(db: Session, req: models.MaintenanceRequest, decided_by: str) -> models.MaintenanceRecord:
    """Approve: create the real record - it reaches the truck, costs, P&L,
    vendor records and reminders now - and move the proof files onto it."""
    payload = schemas.MaintenanceRecordCreate(**req.payload)
    record = create_record(
        db, payload,
        entered_by_name=req.submitted_by_name, actor_role=req.submitted_by_role,
        source=req.source, trip_id=req.trip_id,
    )
    proofs = db.query(models.MaintenanceRequestProof).filter(models.MaintenanceRequestProof.request_id == req.id).all()
    for p in proofs:
        db.add(models.MaintenanceProof(
            record_id=record.id, kind=p.kind, file_name=p.file_name, size_bytes=p.size_bytes,
            data=p.data, uploaded_by_name=p.uploaded_by_name, created_at=p.created_at,
        ))
        db.delete(p)
    req.status = "Approved"
    req.record_id = record.id
    req.decided_by_name = decided_by
    req.decided_at = datetime.now(timezone.utc)
    return record


def _hub(db: Session, trip_or_id, event: str, user=None, details: str = "", actor: str | None = None) -> None:
    """In Trip Maintenance → Edit History (maintenance_hub_history.py; the caller commits)."""
    import maintenance_hub_history as hub_log
    trip = db.get(models.Trip, trip_or_id) if isinstance(trip_or_id, int) else trip_or_id
    if trip is not None:
        hub_log.add(db, "in-trip", event, user, trip=trip, details=details, actor=actor)


def _hub_job_decided(db: Session, req: models.MaintenanceRequest, event: str, user, details: str) -> None:
    """A Maintenance Hub record's approval decided: on Resolved Maintenance's Edit History."""
    if req.source != "Maintenance Hub":
        return
    import maintenance_hub_history as hub_log
    job = db.query(models.MaintenanceJob).filter(models.MaintenanceJob.request_id == req.id).first()
    if job is not None:
        hub_log.add(db, "resolved", event, user, job=job, details=details)


def _payload_of(req: models.MaintenanceRequest):
    """The request's saved form, for the Edit History text (None if unreadable)."""
    try:
        raw = req.payload
        return (schemas.MaintenanceRecordCreate.model_validate_json(raw) if isinstance(raw, str)
                else schemas.MaintenanceRecordCreate.model_validate(raw))
    except Exception:
        return None


def _items_text(payload) -> str:
    """The repairs of an in-trip expense: "Puncture (₹500), Clutch (₹2,000)"."""
    if payload is None:
        return "—"
    items = getattr(payload, "items", None) or []
    parts = []
    for i in items:
        cost = getattr(i, "cost", None)
        parts.append(f"{i.repair_type} ({'₹' + format(cost, ',.2f').replace('.00', '') if cost is not None else 'cost later'})")
    if not parts:
        parts.append(f"{payload.maintenance_type} ({'₹' + format(payload.cost, ',.2f').replace('.00', '') if payload.cost is not None else 'cost later'})")
    return ", ".join(parts)


@router.post("", response_model=schemas.MaintenanceRequestOut, status_code=201)
def submit_request(
    payload: schemas.MaintenanceRecordCreate,
    schedule: bool = False,
    kind: str | None = None,
    trip_id: int | None = None,
    complete: bool = False,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """The Update Maintenance Record form. Checked now (odometer, vendor) so
    the submitter hears about mistakes straight away, and again on approval.
    ?schedule=true saves it to Scheduled Records instead, costs left for later.
    ?kind=IN-TRIP REPAIR&trip_id=…: a repair during that trip - recorded on the
    truck straight away (marked approved) and shown in Maintenance Approvals
    as a notice Admin / Accounts can reject.
    &complete=true ("Add & Mark as Complete"): and the trip's in-trip repairs are
    marked complete in the same go - both, or neither."""
    if kind not in (None, "", IN_TRIP, NORMAL):
        raise HTTPException(400, "Choose the Maintenance type: In-Trip Repair or Normal Maintenance.")
    in_trip = kind == IN_TRIP
    if complete:
        if not in_trip or schedule:
            raise HTTPException(400, "Only an in-trip repair with its cost can be added and marked complete together.")
        if not has_role(current_user, ("Admin", "Maintenance")):
            raise HTTPException(403, f"Your role ({current_user.role}) can't mark in-trip repairs complete.")
    if in_trip:
        _check_repair_trip(db, trip_id, payload.truck_id)
        _check_open(db.get(models.Trip, trip_id))
    payload = _prepared(db, payload, need_cost=not schedule)
    req = models.MaintenanceRequest(
        truck_id=payload.truck_id, source="Web", payload=_payload_json(payload),
        status="Scheduled" if schedule else "Pending", kind=kind or None,
        trip_id=trip_id if in_trip else None,
        submitted_by_id=current_user.id, submitted_by_name=current_user.name, submitted_by_role=current_user.role,
    )
    db.add(req)
    db.flush()
    if in_trip:
        _clear_no_repair(db, trip_id)          # a trip with a repair can't be "No repairs"
        _hub(db, trip_id, "In-trip repair scheduled (cost later)" if schedule else "In-trip expense added",
             current_user, _items_text(payload))
    if in_trip and not schedule:
        _record(db, req, AUTO_APPROVED)
    resent = None
    if complete:
        db.flush()
        trip = db.get(models.Trip, trip_id)
        was_returned = trip.in_trip_state == "returned"
        _complete(db, trip, current_user)
        _hub(db, trip, "Sent for verification", current_user, "Marked complete together with the expense")
        resent = trip if was_returned else None
    db.commit()
    db.refresh(req)
    if complete:
        emit("trip_updated", {"id": trip_id})
    if resent is not None:
        _emit_resent(resent, current_user)
    _changed()
    return _out(db, [req])[0]


@router.post("/{request_id}/proofs", response_model=schemas.MaintenanceRequestProofOut, status_code=201)
async def upload_request_proof(
    request_id: int,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Proof of Payment picked in the form — same limits as on a record
    (5 images + 3 PDFs, 10 MB each, type checked by the real bytes)."""
    data = await file.read(PROOF_MAX_BYTES + 1)
    if len(data) > PROOF_MAX_BYTES:
        raise HTTPException(413, f"File too large. Each proof can be at most {PROOF_MAX_BYTES // (1024 * 1024)} MB.")
    if not data:
        raise HTTPException(400, "The file is empty.")
    mime = _proof_mime(data)
    if mime in PROOF_IMAGE_MIMES:
        kind, limit = "image", PROOF_MAX_IMAGES
    elif mime == "application/pdf":
        kind, limit = "pdf", PROOF_MAX_PDFS
    else:
        raise HTTPException(415, "Only images (JPG, PNG, WEBP, GIF, BMP) and PDF files can be uploaded as Proof of Payment.")
    req = _get(db, request_id, lock=True)
    # An in-trip repair is recorded straight away: its files go onto its record.
    on_record = req.kind == IN_TRIP and req.status == "Approved" and req.record_id is not None
    if req.status not in ("Pending", "Scheduled") and not on_record:
        raise HTTPException(409, "This request has already been decided.")
    if not _is_submitter(req, current_user) and not _is_approver(current_user) and not has_role(current_user, SCHEDULE_EDITOR_ROLES):
        raise HTTPException(403, "Only the person who submitted this request can add files to it.")
    if on_record:
        have = (db.query(func.count(models.MaintenanceProof.id))
                .filter(models.MaintenanceProof.record_id == req.record_id, models.MaintenanceProof.kind == kind).scalar())
        if have >= limit:
            db.rollback()
            raise HTTPException(400, f"This record already has the maximum of {limit} {'images' if kind == 'image' else 'PDFs'}.")
        name = (file.filename or ("proof.jpg" if kind == "image" else "proof.pdf")).replace("\\", "/").split("/")[-1][:255]
        proof = models.MaintenanceProof(record_id=req.record_id, kind=kind, file_name=name, size_bytes=len(data),
                                        data=data, uploaded_by_name=current_user.name)
        db.add(proof)
        if req.kind == IN_TRIP and req.trip_id:
            _hub(db, req.trip_id, "Proof of Payment added", current_user, name)
        db.commit()
        db.refresh(proof)
        emit("maintenance_updated", {})
        _changed()
        return schemas.MaintenanceRequestProofOut(id=proof.id, request_id=req.id, kind=proof.kind, file_name=proof.file_name,
                                                  size_bytes=proof.size_bytes, uploaded_by_name=proof.uploaded_by_name,
                                                  created_at=proof.created_at)
    existing = (
        db.query(func.count(models.MaintenanceRequestProof.id))
        .filter(models.MaintenanceRequestProof.request_id == request_id, models.MaintenanceRequestProof.kind == kind)
        .scalar()
    )
    if existing >= limit:
        db.rollback()
        raise HTTPException(400, f"This request already has the maximum of {limit} {'images' if kind == 'image' else 'PDFs'}.")
    name = (file.filename or ("proof.jpg" if kind == "image" else "proof.pdf")).replace("\\", "/").split("/")[-1][:255]
    proof = models.MaintenanceRequestProof(
        request_id=request_id, kind=kind, file_name=name, size_bytes=len(data),
        data=data, uploaded_by_name=current_user.name,
    )
    db.add(proof)
    if req.kind == IN_TRIP and req.trip_id:
        _hub(db, req.trip_id, "Proof of Payment added", current_user, name)
    db.commit()
    db.refresh(proof)
    _changed()
    return proof


# ── Read ────────────────────────────────────────────────────────────────────

@router.get("", response_model=list[schemas.MaintenanceRequestOut])
def list_requests(
    status: str | None = None,
    truck_id: int | None = None,
    unseen_in_trip: bool = False,
    kind: str | None = None,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Admin/Accounts: every request (the Maintenance Approvals page).
    kind=IN-TRIP REPAIR: only in-trip repairs (Approvals → In-Trip Expenses).
    Anyone else: one truck's pending requests (its "Pending approval" list),
    or otherwise only their own."""
    q = db.query(models.MaintenanceRequest)
    if unseen_in_trip:
        # In-trip repairs recorded straight away whose notice nobody has checked yet.
        q = q.filter(models.MaintenanceRequest.kind == IN_TRIP, models.MaintenanceRequest.status == "Approved",
                     models.MaintenanceRequest.seen_at.is_(None))
    if kind == IN_TRIP:
        q = q.filter(models.MaintenanceRequest.kind == IN_TRIP)
    if status:
        q = q.filter(models.MaintenanceRequest.status == status)
    else:
        # Scheduled jobs aren't up for approval yet: they live in Scheduled Records.
        q = q.filter(models.MaintenanceRequest.status != "Scheduled")
    if truck_id is not None:
        q = q.filter(models.MaintenanceRequest.truck_id == truck_id)
    if not _is_approver(current_user):
        if truck_id is not None:
            q = q.filter(models.MaintenanceRequest.status == "Pending")
        else:
            q = q.filter(_mine(current_user))
    rows = q.order_by(models.MaintenanceRequest.created_at.desc(), models.MaintenanceRequest.id.desc()).limit(500).all()
    return _out(db, rows)


@router.get("/mine", response_model=list[schemas.MaintenanceRequestOut])
def my_requests(
    limit: int = 100,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """The caller's own requests, newest first — the bell's "Your Request
    Updates" (100) and the Maintenance Requests page (up to 500)."""
    rows = (
        db.query(models.MaintenanceRequest)
        .filter(_mine(current_user), models.MaintenanceRequest.status.notin_(("Cancelled", "Scheduled")))
        .order_by(models.MaintenanceRequest.created_at.desc(), models.MaintenanceRequest.id.desc())
        .limit(max(1, min(limit, 500))).all()
    )
    return _out(db, rows)


@router.post("/mine/mark-seen")
def mark_mine_seen(db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    db.query(models.MaintenanceRequest).filter(
        _mine(current_user),
        models.MaintenanceRequest.status.in_(("Approved", "Rejected")),
        models.MaintenanceRequest.requester_seen_at.is_(None),
    ).update({"requester_seen_at": datetime.now(timezone.utc)}, synchronize_session=False)
    db.commit()
    return {"ok": True}


@router.get("/{request_id}/proofs", response_model=list[schemas.MaintenanceRequestProofOut])
def list_request_proofs(request_id: int, db: Session = Depends(get_db)):
    _get(db, request_id)
    return (
        db.query(models.MaintenanceRequestProof)
        .filter(models.MaintenanceRequestProof.request_id == request_id)
        .order_by(models.MaintenanceRequestProof.kind.desc(), models.MaintenanceRequestProof.id)
        .all()
    )


@router.get("/{request_id}/proofs/{proof_id}")
def download_request_proof(request_id: int, proof_id: int, db: Session = Depends(get_db)):
    proof = (
        db.query(models.MaintenanceRequestProof)
        .filter(models.MaintenanceRequestProof.id == proof_id, models.MaintenanceRequestProof.request_id == request_id)
        .first()
    )
    if not proof:
        raise HTTPException(404, "Proof not found")
    mime = _proof_mime(proof.data) or ("application/pdf" if proof.kind == "pdf" else "application/octet-stream")
    return Response(
        content=proof.data,
        media_type=mime,
        headers={
            "Content-Disposition": f'inline; filename="{proof.file_name.replace(chr(34), "")}"',
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
        },
    )


# ── Scheduled jobs (cost added later) ─────────────────────────────────────────

def _can_edit_scheduled(req: models.MaintenanceRequest, user: TokenUser) -> bool:
    return _is_submitter(req, user) or has_role(user, SCHEDULE_EDITOR_ROLES)


@router.get("/scheduled", response_model=list[schemas.MaintenanceRequestOut])
def list_scheduled(
    truck_id: int | None = None,
    mine: bool = False,
    min_days: int = 0,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Jobs waiting for their cost, oldest first: a truck's (Scheduled
    Records), every truck's (warnings on Profitability and the Running Cost
    Calculator), or the caller's own waiting at least `min_days` (the bell)."""
    q = db.query(models.MaintenanceRequest).filter(models.MaintenanceRequest.status == "Scheduled")
    if truck_id is not None:
        q = q.filter(models.MaintenanceRequest.truck_id == truck_id)
    if mine:
        q = q.filter(_mine(current_user))
    rows = q.order_by(models.MaintenanceRequest.created_at, models.MaintenanceRequest.id).all()
    if min_days > 0:
        cutoff = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=min_days)
        rows = [r for r in rows if r.created_at and r.created_at.replace(tzinfo=None) <= cutoff]
    return _out(db, rows)


@router.put("/{request_id}/costs", response_model=schemas.MaintenanceRequestOut)
def add_scheduled_costs(
    request_id: int,
    payload: schemas.MaintenanceRecordCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Scheduled Records → Add costs: the job, now with every repair's cost,
    goes to Maintenance Approvals. Its date stays the date of the work."""
    req = _get(db, request_id, lock=True)
    if req.status != "Scheduled":
        raise HTTPException(409, "This job isn't waiting for a cost any more.")
    if not _can_edit_scheduled(req, current_user):
        raise HTTPException(403, "Only the person who scheduled this job, Admin or Maintenance can add its costs.")
    if payload.truck_id != req.truck_id:
        raise HTTPException(400, "A scheduled job can't move to another truck.")
    payload = _prepared(db, payload, need_cost=True)
    req.payload = _payload_json(payload)
    req.status = "Pending"
    if req.kind == IN_TRIP:
        db.flush()
        _record(db, req, AUTO_APPROVED)       # an in-trip repair is recorded as soon as it's priced
        if req.trip_id:
            _hub(db, req.trip_id, "In-trip expense cost added", current_user, _items_text(payload))
        emit("maintenance_updated", {})
    db.commit()
    db.refresh(req)
    _changed()
    return _out(db, [req])[0]


@router.delete("/{request_id}/scheduled", status_code=204)
def remove_scheduled(request_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """A scheduled job entered by mistake: the person who scheduled it, or Admin."""
    req = _get(db, request_id, lock=True)
    if req.status != "Scheduled":
        raise HTTPException(409, "This job isn't waiting for a cost any more.")
    if not _is_submitter(req, current_user) and current_user.role != "Admin":
        raise HTTPException(403, "Only the person who scheduled this job, or Admin, can remove it.")
    req.status = "Cancelled"
    db.query(models.MaintenanceRequestProof).filter(
        models.MaintenanceRequestProof.request_id == req.id
    ).delete(synchronize_session=False)
    db.commit()
    _changed()


# ── Decide (Admin / Accounts) ───────────────────────────────────────────────

@router.put("/{request_id}/approve", response_model=schemas.MaintenanceRequestOut)
def approve_request(request_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(approver)):
    """Creates the real record — it reaches the truck, costs, P&L, vendor
    records and reminders now — and moves the proof files onto it."""
    req = _get(db, request_id, lock=True)
    if req.status != "Pending":
        raise HTTPException(409, f"This request was already {req.status.lower()}.")
    _record(db, req, current_user.name)
    _hub_job_decided(db, req, "Approved", current_user, "Costs added to the truck's maintenance record")
    db.commit()
    db.refresh(req)
    emit("maintenance_updated", {})
    _changed()
    return _out(db, [req])[0]


@router.put("/{request_id}/reject", response_model=schemas.MaintenanceRequestOut)
def reject_request(
    request_id: int,
    body: schemas.MaintenanceRejectIn,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(approver),
):
    req = _get(db, request_id, lock=True)
    recorded_in_trip = req.kind == IN_TRIP and req.status == "Approved"
    if req.status != "Pending" and not recorded_in_trip:
        raise HTTPException(409, f"This request was already {req.status.lower()}.")
    if recorded_in_trip:
        # Recorded straight away: rejecting takes it off the truck's record (and its files).
        rec = db.get(models.MaintenanceRecord, req.record_id) if req.record_id else None
        if rec is not None:
            db.add(models.MaintenanceRecordEditEvent(
                truck_id=rec.truck_id, record_id=rec.id, maintenance_type=rec.maintenance_type, record_date=rec.date,
                event="Record Deleted", actor_name=current_user.name, actor_role=current_user.role,
            ))
            db.delete(rec)
        req.record_id = None
        req.seen_at = req.seen_at or datetime.now(timezone.utc)
        req.seen_by_name = req.seen_by_name or current_user.name
        emit("maintenance_updated", {})
    req.status = "Rejected"
    req.reject_reason = body.reason
    req.decided_by_name = current_user.name
    req.decided_at = datetime.now(timezone.utc)
    _hub_job_decided(db, req, "Rejected", current_user, f"Reason: {body.reason}")
    if req.kind == IN_TRIP and req.trip_id:
        _hub(db, req.trip_id, "In-trip expense rejected", current_user, f"{_items_text(_payload_of(req))}\nReason: {body.reason}")
        db.flush()
        trip = db.get(models.Trip, req.trip_id)
        if trip is not None and trip.in_trip_state and not _in_trip_counts(db, [trip.id]).get(trip.id):
            _reset_state(trip)
    # The files aren't needed any more — a resubmission brings its own.
    db.query(models.MaintenanceRequestProof).filter(
        models.MaintenanceRequestProof.request_id == req.id
    ).delete(synchronize_session=False)
    db.commit()
    db.refresh(req)
    _changed()
    return _out(db, [req])[0]


# ── A trip's in-trip repair status ──────────────────────────────────────────

def _status(trip: models.Trip, count: int) -> dict:
    # A "no in-trip expenses" answer is sent for verification too (2026-12-09):
    # no repairs, but a state — complete / verified / returned.
    state = trip.in_trip_state if count or trip.in_trip_state else None
    return {
        "trip_id": trip.id, "repair_count": count,
        "trip_cancelled": trip.status == "Cancelled",
        # "repairs" (open) | "complete" (waiting for verification) | "verified" |
        # "returned" (sent back) | "none" (checked: nothing repaired) | "unchecked"
        "status": (state or "repairs") if count else (state or ("none" if trip.no_in_trip_repair else "unchecked")),
        # Sent with nothing entered ("No In-Trip Expenses", or automatically at Sheet Received).
        "no_expenses": bool(not count and state),
        "marked_by": trip.no_in_trip_repair_by if not count and trip.no_in_trip_repair else None,
        "marked_at": trip.no_in_trip_repair_at if not count and trip.no_in_trip_repair else None,
        "completed_by": trip.in_trip_completed_by if state else None,
        "completed_at": trip.in_trip_completed_at if state else None,
        "decided_by": trip.in_trip_decided_by if state in ("verified", "returned") else None,
        "decided_at": trip.in_trip_decided_at if state in ("verified", "returned") else None,
        "return_reason": trip.in_trip_return_reason if state == "returned" else None,
        # Sent back earlier and sent again: what to re-check.
        "resent": bool(state == "complete" and trip.in_trip_return_reason),
        "last_return_reason": trip.in_trip_return_reason if state == "complete" else None,
        "last_returned_by": trip.in_trip_returned_by if state == "complete" and trip.in_trip_return_reason else None,
        "last_returned_at": trip.in_trip_returned_at if state == "complete" and trip.in_trip_return_reason else None,
    }


@router.get("/in-trip-status")
def in_trip_status(trip_ids: str = "", db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Each trip's in-trip repair status — the trip list of Update In-Trip
    Repair Record, and the trip sheet. trip_ids: "1,2,3"."""
    ids = [int(x) for x in trip_ids.split(",") if x.strip().isdigit()][:500]
    if not ids:
        return []
    trips = db.query(models.Trip).filter(models.Trip.id.in_(ids)).all()
    counts = _in_trip_counts(db, ids)
    # Repairs still waiting for their cost (Scheduled Records): the trip can't be marked complete yet.
    waiting = dict(
        db.query(models.MaintenanceRequest.trip_id, func.count(models.MaintenanceRequest.id))
        .filter(models.MaintenanceRequest.kind == IN_TRIP, models.MaintenanceRequest.trip_id.in_(ids),
                models.MaintenanceRequest.status == "Scheduled")
        .group_by(models.MaintenanceRequest.trip_id)
    )
    return [{**_status(t, int(counts.get(t.id, 0))), "scheduled_count": int(waiting.get(t.id, 0))} for t in trips]


def _repair_trip(db: Session, trip_id: int) -> models.Trip:
    trip = db.query(models.Trip).filter(models.Trip.id == trip_id).with_for_update().first()
    if trip is None or trip.deleted_at is not None:
        raise HTTPException(404, "Trip not found.")
    if not _open_for_repairs(trip):
        raise HTTPException(400, f"{trip.trip_id} is {trip.status}: pick a trip from Assigned up to Completed.")
    if trip.verification_status == "verified":
        raise HTTPException(400, f"{trip.trip_id} is already verified.")
    return trip


@router.put("/trips/{trip_id}/no-in-trip-repair")
def mark_no_in_trip_repair(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(trip_checker)):
    """Update In-Trip Repair Record → "No In-Trip Repair": nothing was repaired on this trip."""
    trip = _repair_trip(db, trip_id)
    count = int(_in_trip_counts(db, [trip.id]).get(trip.id, 0))
    if count:
        raise HTTPException(409, f"{trip.trip_id} already has {count} in-trip repair{'' if count == 1 else 's'} recorded.")
    if not trip.no_in_trip_repair:
        trip.no_in_trip_repair = True
        trip.no_in_trip_repair_by = current_user.name
        trip.no_in_trip_repair_at = datetime.now(timezone.utc)
        _hub(db, trip, "Marked no in-trip repair", current_user)
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip.id})
    return _status(trip, 0)


AUTO_NONE = "Auto · Sheet Received"


def _send_none(trip: models.Trip, by: str) -> None:
    """Nothing to enter on this trip: sent for verification with no expenses
    (the caller commits). Accounts verify it, or send it back to be entered."""
    now = datetime.now(timezone.utc)
    trip.no_in_trip_repair = True
    trip.no_in_trip_repair_by = by
    trip.no_in_trip_repair_at = now
    trip.in_trip_state = "complete"
    trip.in_trip_completed_by = by
    trip.in_trip_completed_at = now
    trip.in_trip_decided_by = trip.in_trip_decided_at = None


@router.put("/trips/{trip_id}/no-in-trip-expenses")
def send_no_in_trip_expenses(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(trip_checker)):
    """In Trip Maintenance → "No In-Trip Expenses" (2026-12-09): nothing was
    repaired on this trip — sent for verification like an entered set (also
    after a send back, if there really was nothing)."""
    trip = _repair_trip(db, trip_id)
    count = int(_in_trip_counts(db, [trip.id]).get(trip.id, 0))
    if count:
        raise HTTPException(409, f"{trip.trip_id} already has {count} in-trip expense{'' if count == 1 else 's'} entered.")
    if trip.in_trip_state not in (None, "returned"):
        raise HTTPException(409, f"{trip.trip_id}'s in-trip expenses were already sent for verification.")
    was_returned = trip.in_trip_state == "returned"
    _send_none(trip, current_user.name)
    _hub(db, trip, "Sent for verification", current_user, "No in-trip expenses on this trip")
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip.id})
    if was_returned:
        _emit_resent(trip, current_user)
    _changed()
    return _status(trip, 0)


def auto_send_on_sheet_received(db: Session, trip: models.Trip) -> bool:
    """Trip Reconciliation → Sheet Received (2026-12-09): a trip whose in-trip
    expenses were never answered is sent for verification as "no expenses",
    so it can't slip through; Accounts verify it or send it back to be
    entered. Expenses entered but not sent yet go for verification too
    (unless one is still waiting for its cost). The caller commits."""
    if trip.in_trip_state is not None:
        return False
    repairs = _set_repairs(db, [trip.id])
    if not repairs:
        _send_none(trip, AUTO_NONE)
        _hub(db, trip, "Sent for verification", details="Trip sheet received with no in-trip expenses entered", actor=AUTO_NONE)
        return True
    if any(r.status == "Scheduled" for r in repairs):
        return False
    _hub(db, trip, "Sent for verification", details="Trip sheet received: the entered expenses went for verification", actor=AUTO_NONE)
    trip.in_trip_state = "complete"
    trip.in_trip_completed_by = AUTO_NONE
    trip.in_trip_completed_at = datetime.now(timezone.utc)
    trip.in_trip_decided_by = trip.in_trip_decided_at = None
    return True


AUTO_CANCEL = "Auto · Trip Cancelled"


def auto_send_on_cancel(db: Session, trip: models.Trip) -> bool:
    """A trip cancelled after in-trip expenses were entered (2026-12-09): the money
    was spent, so the expenses go for verification (tagged "Cancelled trip") and
    stay on In Trip Maintenance until verified. Nothing entered: nothing happens.
    The caller commits."""
    if trip.in_trip_state is not None:
        return False
    repairs = _set_repairs(db, [trip.id])
    if not repairs or any(r.status == "Scheduled" for r in repairs):
        return False
    _hub(db, trip, "Sent for verification", details="Trip cancelled after in-trip expenses were entered", actor=AUTO_CANCEL)
    trip.in_trip_state = "complete"
    trip.in_trip_completed_by = AUTO_CANCEL
    trip.in_trip_completed_at = datetime.now(timezone.utc)
    trip.in_trip_decided_by = trip.in_trip_decided_at = None
    return True


@router.delete("/trips/{trip_id}/no-in-trip-repair")
def undo_no_in_trip_repair(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(trip_checker)):
    """Marked "No In-Trip Repair" by mistake: back to not checked."""
    trip = _repair_trip(db, trip_id)
    _clear_no_repair(db, trip.id)
    _hub(db, trip, "No in-trip repair mark undone", current_user)
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip.id})
    return _status(trip, int(_in_trip_counts(db, [trip.id]).get(trip.id, 0)))


# ── Mark as Complete → verified as one set (Maintenance Approvals) ──────────

def _set_repairs(db: Session, trip_ids: list[int]) -> list[models.MaintenanceRequest]:
    if not trip_ids:
        return []
    return (
        db.query(models.MaintenanceRequest)
        .filter(models.MaintenanceRequest.kind == IN_TRIP, models.MaintenanceRequest.trip_id.in_(trip_ids),
                models.MaintenanceRequest.status.in_(("Approved", "Scheduled", "Pending")))
        .order_by(models.MaintenanceRequest.created_at, models.MaintenanceRequest.id).all()
    )


def _complete(db: Session, trip: models.Trip, user: TokenUser) -> list[models.MaintenanceRequest]:
    """Mark a trip's in-trip repairs complete (the caller commits): every
    repair is in, and none is still waiting for its cost."""
    if trip.in_trip_state in ("complete", "verified"):
        raise HTTPException(409, f"{trip.trip_id}'s in-trip repairs are already marked complete.")
    repairs = _set_repairs(db, [trip.id])
    if not repairs:
        raise HTTPException(400, f"{trip.trip_id} has no in-trip repair to mark complete.")
    if any(r.status == "Scheduled" for r in repairs):
        raise HTTPException(400, "Add the costs of this trip's scheduled repairs (Scheduled Records) first.")
    trip.in_trip_state = "complete"
    trip.in_trip_completed_by = user.name
    trip.in_trip_completed_at = datetime.now(timezone.utc)
    trip.in_trip_decided_by = trip.in_trip_decided_at = None
    return repairs


def _emit_resent(trip: models.Trip, user: TokenUser) -> None:
    """A sent-back set was sent again: tell the verifiers (Accounts / Admin)."""
    emit("in_trip_resent", {"trip_db_id": trip.id, "trip_id_str": trip.trip_id, "by": user.name,
                            "vehicle_id": trip.vehicle_id or ""})


@router.post("/trips/{trip_id}/in-trip-fix")
def fix_in_trip_set(
    trip_id: int,
    payload: schemas.MaintenanceRecordCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(trip_checker),
):
    """In Trip Maintenance → Rejected → "Fix In-Trip Expenses" (2026-12-09): a
    sent-back trip's in-trip expenses are replaced, not added to. The earlier
    ones come off the truck's record (their requests marked Rejected as
    "replaced"), the fixed one is recorded straight away, its Proof of Payment
    files carried over, and the set goes for verification again — all or nothing."""
    trip = _repair_trip(db, trip_id)
    if trip.in_trip_state != "returned":
        raise HTTPException(409, f"{trip.trip_id}'s in-trip expenses weren't sent back, so there's nothing to fix.")
    _check_repair_trip(db, trip.id, payload.truck_id)
    payload = _prepared(db, payload, need_cost=True)
    now = datetime.now(timezone.utc)
    carried: list[tuple] = []          # the earlier Proof of Payment files, carried over
    for old in _set_repairs(db, [trip.id]):
        rec = db.get(models.MaintenanceRecord, old.record_id) if old.record_id else None
        if rec is not None:
            carried += [(p.kind, p.file_name, p.size_bytes, p.data, p.uploaded_by_name, p.created_at)
                        for p in db.query(models.MaintenanceProof).filter(models.MaintenanceProof.record_id == rec.id)]
            db.add(models.MaintenanceRecordEditEvent(
                truck_id=rec.truck_id, record_id=rec.id, maintenance_type=rec.maintenance_type, record_date=rec.date,
                event="Record Deleted", actor_name=current_user.name, actor_role=current_user.role,
            ))
            db.delete(rec)                 # off the truck's record (its files go with it)
        old.status = "Rejected"
        old.reject_reason = f"Replaced: fixed and sent again by {current_user.name}"
        old.decided_by_name = current_user.name
        old.decided_at = now
        old.record_id = None
    db.query(models.MaintenanceRequestProof).filter(
        models.MaintenanceRequestProof.request_id.in_(
            db.query(models.MaintenanceRequest.id).filter(models.MaintenanceRequest.trip_id == trip.id,
                                                           models.MaintenanceRequest.status == "Rejected"))
    ).delete(synchronize_session=False)
    db.flush()
    req = models.MaintenanceRequest(
        truck_id=payload.truck_id, source="Web", payload=_payload_json(payload), status="Pending", kind=IN_TRIP,
        trip_id=trip.id, submitted_by_id=current_user.id, submitted_by_name=current_user.name,
        submitted_by_role=current_user.role,
    )
    db.add(req)
    db.flush()
    _clear_no_repair(db, trip.id)
    record = _record(db, req, AUTO_APPROVED)
    limits = {"image": PROOF_MAX_IMAGES, "pdf": PROOF_MAX_PDFS}
    used = {"image": 0, "pdf": 0}
    for kind, name, size, data, by, at in carried:
        if used.get(kind, 0) >= limits.get(kind, 0):
            continue
        used[kind] += 1
        db.add(models.MaintenanceProof(record_id=record.id, kind=kind, file_name=name, size_bytes=size,
                                       data=data, uploaded_by_name=by, created_at=at))
    db.flush()
    _complete(db, trip, current_user)
    _hub(db, trip, "In-trip expenses fixed and sent again", current_user, _items_text(payload))
    db.commit()
    db.refresh(req)
    emit("trip_updated", {"id": trip.id})
    emit("maintenance_updated", {})
    _emit_resent(trip, current_user)
    _changed()
    return _out(db, [req])[0]


@router.put("/trips/{trip_id}/in-trip-complete")
def mark_in_trip_complete(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(trip_checker)):
    """Update In-Trip Repair Record → "Mark as Complete": every repair of this
    trip is in; the set goes to Trip Verification (Verify Trip) to be checked."""
    trip = _repair_trip(db, trip_id)
    was_returned = trip.in_trip_state == "returned"
    repairs = _complete(db, trip, current_user)
    _hub(db, trip, "Sent for verification", current_user,
         f"Marked complete: {len(repairs)} in-trip expense{'' if len(repairs) == 1 else 's'}")
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip.id})
    if was_returned:
        _emit_resent(trip, current_user)
    _changed()
    return _status(trip, len(repairs))


@router.delete("/trips/{trip_id}/in-trip-complete")
def undo_in_trip_complete(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(trip_checker)):
    """Marked complete by mistake: open again, while it isn't verified yet."""
    trip = _repair_trip(db, trip_id)
    if trip.in_trip_state != "complete":
        raise HTTPException(409, "Only a set waiting for verification can be undone.")
    _reset_state(trip)
    _hub(db, trip, "Sent for verification undone", current_user)
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip.id})
    _changed()
    return _status(trip, len(_set_repairs(db, [trip.id])))



@router.get("/in-trip-returned")
def in_trip_returned(db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """In-trip repair sets sent back to fix, oldest first: the bell's reminder
    (Admin / Maintenance) and the count on Truck Maintenance's trucks."""
    trips = (db.query(models.Trip).filter(models.Trip.in_trip_state == "returned", models.Trip.deleted_at.is_(None))
             .order_by(models.Trip.in_trip_decided_at).all())
    counts = _in_trip_counts(db, [t.id for t in trips])
    trucks = {t.truck_id: t for t in db.query(models.Truck).filter(
        models.Truck.truck_id.in_({t.vehicle_id for t in trips if t.vehicle_id}))} if trips else {}
    out = []
    for t in trips:
        tr = trucks.get(t.vehicle_id)
        out.append({"trip_id": t.id, "trip_code": t.trip_id, "truck_db_id": tr.id if tr else None,
                    "truck_id": t.vehicle_id or "", "registration_number": (tr.registration_number if tr else "") or "",
                    "reason": t.in_trip_return_reason or "", "decided_by": t.in_trip_decided_by,
                    "decided_at": t.in_trip_decided_at, "repair_count": int(counts.get(t.id, 0))})
    return out


@router.get("/trips/{trip_id}/in-trip-repairs")
def trip_in_trip_repairs(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Update In-Trip Repair Record → "Already recorded on this trip": the trip's
    in-trip repairs so far, oldest first - recorded (as the truck's record holds
    it now, edits included), waiting for its cost, or rejected (with the reason)."""
    reqs = (db.query(models.MaintenanceRequest)
            .filter(models.MaintenanceRequest.kind == IN_TRIP, models.MaintenanceRequest.trip_id == trip_id,
                    models.MaintenanceRequest.status.in_(("Approved", "Scheduled", "Pending", "Rejected")))
            .order_by(models.MaintenanceRequest.created_at, models.MaintenanceRequest.id).all())
    recs = {r.id: r for r in db.query(models.MaintenanceRecord)
            .filter(models.MaintenanceRecord.id.in_([q.record_id for q in reqs if q.record_id]))} if reqs else {}
    out = []
    for q in reqs:
        p, rec = q.payload or {}, recs.get(q.record_id)
        lines = p.get("repair_lines") or []
        out.append({
            "id": q.id, "status": q.status, "source": q.source,
            "date": str(rec.date) if rec is not None and rec.date else p.get("date"),
            "repair_type": (rec.repair_type if rec is not None else None) or p.get("repair_type")
                           or ", ".join(str(l.get("repair_type") or "") for l in lines if l.get("repair_type")),
            "maintenance_type": (rec.maintenance_type if rec is not None else None) or p.get("maintenance_type") or "",
            "cost": float(rec.cost) if rec is not None and rec.cost is not None else
                    (float(p["cost"]) if p.get("cost") not in (None, "") else None),
            "entered_by": q.submitted_by_name, "created_at": q.created_at,
            "reject_reason": q.reject_reason if q.status == "Rejected" else None,
        })
    return out


@router.get("/in-trip-resent")
def in_trip_resent(db: Session = Depends(get_db), current_user: TokenUser = Depends(approver)):
    """Sets sent back and then sent again by Maintenance, waiting in Trip
    Verification: the bell's "sent again" notice (Accounts / Admin)."""
    trips = (db.query(models.Trip)
             .filter(models.Trip.in_trip_state == "complete", models.Trip.in_trip_return_reason.isnot(None),
                     models.Trip.deleted_at.is_(None))
             .order_by(models.Trip.in_trip_completed_at.desc()).limit(100).all())
    return [{"trip_id": t.id, "trip_code": t.trip_id, "vehicle_id": t.vehicle_id or "",
             "sent_by": t.in_trip_completed_by, "sent_at": t.in_trip_completed_at,
             "reason": t.in_trip_return_reason, "returned_by": t.in_trip_returned_by} for t in trips]


@router.get("/in-trip-sets")
def in_trip_sets(state: str = "complete", db: Session = Depends(get_db), current_user: TokenUser = Depends(approver)):
    """Maintenance Approvals: trips whose in-trip repairs were marked complete
    (state "complete": waiting for verification), each with its repairs."""
    trips = (
        db.query(models.Trip)
        .filter(models.Trip.in_trip_state == state, models.Trip.deleted_at.is_(None))
        .order_by(models.Trip.in_trip_completed_at).limit(300).all()
    )
    repairs = _set_repairs(db, [t.id for t in trips])
    outs = {r.id: o for r, o in zip(repairs, _out(db, repairs))}
    by_trip: dict[int, list] = {}
    for r in repairs:
        by_trip.setdefault(r.trip_id, []).append(outs[r.id])
    regs = dict(db.query(models.Truck.truck_id, models.Truck.registration_number)
                .filter(models.Truck.truck_id.in_({t.vehicle_id for t in trips if t.vehicle_id})))
    rows = []
    for t in trips:
        items = by_trip.get(t.id, [])
        if not items and not t.no_in_trip_repair:
            continue
        rows.append({
            **_status(t, len(items)),
            "trip_id_str": t.trip_id, "origin": t.origin, "destination": t.destination,
            "trip_status": t.status, "scheduled_date": t.scheduled_date,
            "vehicle_id": t.vehicle_id, "registration_number": regs.get(t.vehicle_id),
            "total_cost": float(sum(float((i.payload or {}).get("cost") or 0) for i in items)),
            "repairs": items,
        })
    return rows


def _verify_set(db: Session, trip: models.Trip, user: TokenUser) -> None:
    """The trip's in-trip repairs are right (the caller commits)."""
    now = datetime.now(timezone.utc)
    trip.in_trip_state = "verified"
    trip.in_trip_decided_by = user.name
    trip.in_trip_decided_at = now
    trip.in_trip_return_reason = None
    trip.in_trip_returned_by = trip.in_trip_returned_at = None
    _hub(db, trip, "In-trip expenses verified", user)
    for r in _set_repairs(db, [trip.id]):
        if r.seen_at is None:
            r.seen_at, r.seen_by_name = now, user.name


def check_in_trip_for_verification(db: Session, trip: models.Trip, in_trip_ok: bool, user: TokenUser) -> bool:
    """Verify Trip → Confirm Verification: the in-trip repairs must be settled.
    Open (still being entered) or sent back → refused. Marked complete → the
    verifier must have ticked them, and they're verified with the trip (the
    caller commits). Not checked / no repair / already verified → fine (soft:
    an unchecked trip only gets a warning in the window). True if verified now."""
    count = int(_in_trip_counts(db, [trip.id]).get(trip.id, 0))
    # A "no expenses" answer has a state too (sent for verification without repairs).
    state = (trip.in_trip_state or "repairs") if count else trip.in_trip_state
    if state == "repairs":
        raise HTTPException(409, f"{trip.trip_id}'s in-trip repairs are still being entered by Maintenance. "
                                 "Wait until they mark them complete.")
    if state == "returned":
        raise HTTPException(409, f"{trip.trip_id}'s in-trip repairs were sent back to Maintenance. "
                                 "Wait for the corrected version.")
    if state == "complete":
        if not has_role(user, ("Admin", "Accounts")):
            raise HTTPException(403, "Only Accounts can verify in-trip repairs.")
        if not in_trip_ok:
            raise HTTPException(409, f"Check {trip.trip_id}'s in-trip repairs (tick them) before confirming.")
        _verify_set(db, trip, user)
        return True
    return False


@router.put("/trips/{trip_id}/in-trip-verify")
def verify_in_trip_set(trip_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(approver)):
    """Verify the trip's in-trip repairs on their own (Verify Trip does it with
    Confirm Verification; kept for Admin tools and older screens)."""
    trip = db.query(models.Trip).filter(models.Trip.id == trip_id).with_for_update().first()
    if trip is None or trip.in_trip_state != "complete":
        raise HTTPException(409, "This trip's in-trip repairs aren't waiting for verification.")
    _verify_set(db, trip, current_user)
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip.id})
    _changed()
    return _status(trip, len(_set_repairs(db, [trip.id])))


@router.put("/trips/{trip_id}/in-trip-return")
def return_in_trip_set(
    trip_id: int, body: schemas.MaintenanceRejectIn,
    db: Session = Depends(get_db), current_user: TokenUser = Depends(approver),
):
    """Verify Trip → in-trip repairs ✗: the set goes back to Maintenance with the
    reason (the trip can't be verified until it's sent again); its repairs stay
    on the record until fixed or rejected one by one."""
    trip = db.query(models.Trip).filter(models.Trip.id == trip_id).with_for_update().first()
    if trip is None or trip.in_trip_state != "complete":
        raise HTTPException(409, "This trip's in-trip repairs aren't waiting for verification.")
    trip.in_trip_state = "returned"
    trip.in_trip_decided_by = trip.in_trip_returned_by = current_user.name
    trip.in_trip_decided_at = trip.in_trip_returned_at = datetime.now(timezone.utc)
    trip.in_trip_return_reason = body.reason
    _hub(db, trip, "Sent back", current_user, f"Reason: {body.reason}")
    db.commit()
    db.refresh(trip)
    emit("trip_updated", {"id": trip.id})
    _changed()
    return _status(trip, len(_set_repairs(db, [trip.id])))


@router.put("/{request_id}/seen", response_model=schemas.MaintenanceRequestOut)
def mark_in_trip_seen(request_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(approver)):
    """Maintenance Approvals → an in-trip repair's notice: checked, it looks right
    (it stays recorded; this only clears the notice)."""
    req = _get(db, request_id, lock=True)
    if req.kind != IN_TRIP or req.status != "Approved":
        raise HTTPException(409, "Only a recorded in-trip repair can be marked as checked.")
    if req.seen_at is None:
        req.seen_at = datetime.now(timezone.utc)
        req.seen_by_name = current_user.name
    db.commit()
    db.refresh(req)
    _changed()
    return _out(db, [req])[0]


# ── Re-verification (the submitter fixes a rejected request) ────────────────

@router.put("/{request_id}/resubmit", response_model=schemas.MaintenanceRequestOut)
def resubmit_request(
    request_id: int,
    payload: schemas.MaintenanceRecordCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Maintenance Requests → Submit for Re-Verification: the person who
    submitted a rejected request sends it back, edited, to Maintenance
    Approvals. Checked like a new record; its proof files (removed on
    rejection) are uploaded again afterwards. The same request goes back to
    Pending, so its history stays in one place."""
    req = _get(db, request_id, lock=True)
    if req.status != "Rejected":
        raise HTTPException(409, "Only a rejected request can be sent for re-verification.")
    # Fixed on their own pages (2026-12-09): resending here would bypass the Hub record,
    # or bring back an in-trip expense Fix In-Trip Expenses already replaced (counted twice).
    if req.source == "Maintenance Hub":
        raise HTTPException(409, "This came from the Maintenance Hub: fix it on Resolved Maintenance → Rejected (Edit Bill or Reopen) and send it again from there.")
    if req.kind == IN_TRIP:
        raise HTTPException(409, "In-trip expenses are fixed on In Trip Maintenance → Rejected → Fix In-Trip Expenses.")
    if not _is_submitter(req, current_user) and current_user.role != "Admin":
        raise HTTPException(403, "Only the person who submitted this request, or Admin, can send it for re-verification.")
    if payload.truck_id != req.truck_id:
        raise HTTPException(400, "A request can't move to another truck.")
    payload = _prepared(db, payload, need_cost=True)
    req.payload = _payload_json(payload)
    req.previous_reject_reason = req.reject_reason
    req.reject_reason = None
    req.decided_by_name = None
    req.decided_at = None
    req.requester_seen_at = None
    req.resubmit_count = (req.resubmit_count or 0) + 1
    req.resubmitted_at = datetime.now(timezone.utc)
    req.status = "Pending"
    if req.kind == IN_TRIP:
        _check_open(db.get(models.Trip, req.trip_id) if req.trip_id else None)
        _clear_no_repair(db, req.trip_id)
        req.seen_at = None                     # a new notice for Admin / Accounts
        req.seen_by_name = None
        db.flush()
        _record(db, req, AUTO_APPROVED)
        emit("maintenance_updated", {})
    db.commit()
    db.refresh(req)
    _changed()
    return _out(db, [req])[0]


# ── Trip Sheet → Major Repairs ──────────────────────────────────────────────

def _line_sig(fields: dict) -> str:
    """Fingerprint of one repair line as it would be recorded."""
    key = json.dumps(
        [fields["maintenance_type"], fields["date"], int(fields["odometer"]),
         f"{float(fields['cost'] or 0):.2f}", fields["description"] or ""],
        separators=(",", ":"),
    )
    return hashlib.sha1(key.encode()).hexdigest()


def sync_trip_repairs(db: Session, trip: models.Trip, truck: models.Truck, lines: list[dict], user: TokenUser) -> None:
    """Called on every save of a trip sheet with its repair lines (already
    resolved to record fields). Instead of deleting and re-creating the
    trip's records each time:

    - a line already submitted (pending, approved or rejected) is left alone;
    - a new or changed line becomes a new request;
    - a line taken off the sheet cancels its pending request, or removes its
      record if it was already approved (as re-saving always did).

    Records from before approvals existed have no request — they're matched
    by their own fields. Doesn't commit."""
    wanted: dict[str, list[dict]] = {}
    for f in lines:
        wanted.setdefault(_line_sig(f), []).append(f)

    def take(sig: str) -> bool:
        bucket = wanted.get(sig)
        if bucket:
            bucket.pop()
            return True
        return False

    requests = (
        db.query(models.MaintenanceRequest)
        .filter(models.MaintenanceRequest.trip_id == trip.id,
                models.MaintenanceRequest.source == "Trip Sheet",
                models.MaintenanceRequest.status != "Cancelled")
        .with_for_update().all()
    )
    tracked_records = {r.record_id for r in requests if r.record_id}
    for r in requests:
        if take(r.line_sig):
            continue
        if r.status == "Pending":
            r.status = "Cancelled"
            r.decided_at = datetime.now(timezone.utc)
            r.decided_by_name = user.name
            r.reject_reason = "Removed or changed on the trip sheet."
        elif r.status == "Approved":
            if r.record_id:
                rec = db.get(models.MaintenanceRecord, r.record_id)
                if rec:
                    db.delete(rec)
            r.status = "Cancelled"
            r.reject_reason = "Removed or changed on the trip sheet after approval."
        # Rejected lines that are no longer on the sheet just stay rejected.

    # Records created before approvals existed (no request behind them). A record
    # with any request behind it isn't one of those: in-trip repairs (Update
    # In-Trip Repair Record) carry the trip too, and are never on the sheet.
    trip_records = db.query(models.MaintenanceRecord).filter(models.MaintenanceRecord.trip_id == trip.id).all()
    if trip_records:
        tracked_records |= {rid for (rid,) in db.query(models.MaintenanceRequest.record_id).filter(
            models.MaintenanceRequest.record_id.in_([r.id for r in trip_records]))}
    for rec in trip_records:
        if rec.id in tracked_records:
            continue
        sig = _line_sig({
            "maintenance_type": rec.maintenance_type, "date": rec.date.isoformat(),
            "odometer": rec.odometer, "cost": rec.cost, "description": rec.description,
        })
        if not take(sig):
            db.delete(rec)

    for sig, bucket in wanted.items():
        for f in bucket:
            payload = schemas.MaintenanceRecordCreate(
                truck_id=truck.id, date=date.fromisoformat(f["date"]), odometer=int(f["odometer"]),
                maintenance_type=f["maintenance_type"], description=f["description"], cost=f["cost"],
            )
            db.add(models.MaintenanceRequest(
                truck_id=truck.id, trip_id=trip.id, source="Trip Sheet", line_sig=sig,
                payload=_payload_json(payload), status="Pending",
                submitted_by_id=user.id, submitted_by_name=user.name, submitted_by_role=user.role,
            ))
