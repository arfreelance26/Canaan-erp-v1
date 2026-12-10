from datetime import datetime, timedelta, timezone
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import or_
from sqlalchemy.orm import Session
from database import get_db
from excel_utils import build_excel_response
from security import get_current_user, has_role, TokenUser, require_roles
import models, schemas
from websocket_manager import emit

router = APIRouter(prefix="/deletion-approvals", tags=["Deletion Approvals"])


def auto_reject_stale_requests(db: Session, resource_type: str, resource_id: int, actor_name: str) -> None:
    """Called wherever a resource is permanently (hard) deleted — any other still-
    Pending DeletionApprovalRequest row for the same resource would otherwise sit
    forever, or later get approved against a resource that no longer exists.
    approve_deletion() now rejects that case loudly rather than silently marking
    "Approved" with nothing actually deleted (the root cause of a driver vanishing
    from the Archive page despite an approved deletion), but auto-resolving here
    keeps the Deletion Approvals page from showing a stale Pending row at all.

    Updates rows individually (not a bulk .update()) so each can attribute
    approved_by_name to the admin who triggered the permanent delete — same
    field every manual reject sets — and so each fires its own
    deletion_approval_updated event, letting an open Deletion Approvals page
    live-refresh instead of showing a stale "Pending" row until its next poll.
    """
    stale = db.query(models.DeletionApprovalRequest).filter(
        models.DeletionApprovalRequest.resource_type == resource_type,
        models.DeletionApprovalRequest.resource_id == resource_id,
        models.DeletionApprovalRequest.status == "Pending",
    ).all()
    now = datetime.now(timezone.utc)
    for req in stale:
        req.status = "Rejected"
        req.approved_by_name = actor_name
        req.approved_at = now
        req.admin_note = "Auto-rejected: this record was permanently deleted before the request could be reviewed."
        emit("deletion_approval_updated", {
            "id": req.id, "status": "Rejected",
            "requested_by_staff_id": req.requested_by_staff_id,
            "resource_type": req.resource_type, "resource_name": req.resource_name,
        })


@router.post("", response_model=schemas.DeletionApprovalRequestOut, status_code=201)
def create_deletion_approval(
    payload: schemas.DeletionApprovalRequestCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    if current_user.role == "Admin" or current_user.id is None:
        raise HTTPException(400, "Admin can delete directly without an approval request.")
    existing = db.query(models.DeletionApprovalRequest).filter(
        models.DeletionApprovalRequest.resource_type == payload.resource_type,
        models.DeletionApprovalRequest.resource_id == payload.resource_id,
        models.DeletionApprovalRequest.status == "Pending",
    ).first()
    if existing:
        raise HTTPException(409, f"A deletion request for this {payload.resource_type.lower()} is already pending approval.")
    req = models.DeletionApprovalRequest(
        resource_type=payload.resource_type,
        resource_id=payload.resource_id,
        resource_name=payload.resource_name,
        log_details=payload.log_details,
        requested_by_staff_id=current_user.id,
        requested_by_name=current_user.name,
        reason=payload.reason,
    )
    db.add(req)
    db.commit()
    db.refresh(req)
    emit("deletion_approval_created", {"id": req.id, "requested_by_name": req.requested_by_name})
    return req


# The Archive page's kinds: their table and how a deletion names a row.
ARCHIVE_KINDS = {
    "Driver": (models.Driver, lambda r: f"{r.driver_id} — {r.name}"),
    "Truck": (models.Truck, lambda r: f"{r.truck_id} — {r.registration_number}"),
    "Staff": (models.Staff, lambda r: f"{r.staff_id} — {r.name}"),
    "Customer": (models.Customer, lambda r: r.name),
    "Vendor": (models.Vendor, lambda r: r.name),
    "CfsYardEntry": (models.CfsYardEntry, lambda r: f"{r.kind} — {r.name}"),
}
UNLOGGED_REASON = "Deleted before the Archive kept a record, so who deleted it isn't known."


def unlogged_deletions(db: Session, kind: str) -> list[dict]:
    """Rows deleted with no Approved deletion record (2026-12-10: an old Auditor
    login, 13 drivers, 4 trucks…, deleted by an early build or a script). The
    Archive lists only recorded deletions, so these could never be restored.
    Shown as stand-in rows: negative ids (never a real request), dated when
    deleted. Nothing is written."""
    if kind not in ARCHIVE_KINDS:
        return []
    model, name = ARCHIVE_KINDS[kind]
    D = models.DeletionApprovalRequest
    logged = (db.query(D.id).filter(D.resource_type == kind, D.resource_id == model.id, D.status == "Approved")
              .exists())
    q = db.query(model).filter(model.deleted_at.isnot(None), ~logged)
    if kind == "Truck":                       # sold trucks live under Our Fleet → Sold Trucks
        q = q.filter(or_(models.Truck.disposal_type.is_(None), models.Truck.disposal_type != "Sold"))
    rows = q.all()
    base = (list(ARCHIVE_KINDS).index(kind) + 1) * 100_000_000
    return [{
        "id": -(base + r.id), "resource_type": kind, "resource_id": r.id, "resource_name": name(r),
        "log_details": None, "requested_by_staff_id": 0, "requested_by_name": "Unknown",
        "reason": UNLOGGED_REASON, "status": "Approved", "admin_note": None,
        "approved_by_name": None, "approved_at": r.deleted_at, "created_at": r.deleted_at,
        "requester_seen_at": None,
    } for r in rows]


@router.get("", response_model=list[schemas.DeletionApprovalRequestOut])
def list_deletion_approvals(
    status: Optional[str] = Query(None),
    resource_type: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    # Admin reviews everything on the "Deletion Approvals" page. Maintenance has
    # no access to that page, but the "Tyre Archive" page needs this same
    # endpoint (filtered to Approved TyreInventory rows) — so Maintenance is let
    # through ONLY for that exact narrow query, never the full review queue.
    if current_user.role != "Admin" and not (has_role(current_user, "Maintenance") and resource_type == "TyreInventory"):
        raise HTTPException(403, f"Your role ({current_user.role}) does not have permission for this action.")

    q = db.query(models.DeletionApprovalRequest).order_by(
        models.DeletionApprovalRequest.created_at.desc()
    )
    if status:
        q = q.filter(models.DeletionApprovalRequest.status == status)
    if resource_type:
        q = q.filter(models.DeletionApprovalRequest.resource_type == resource_type)
    rows = q.all()
    # The Archive page asks per kind for Approved rows: add the unrecorded deletions.
    if status == "Approved" and resource_type in ARCHIVE_KINDS:
        rows = [*rows, *unlogged_deletions(db, resource_type)]
    return rows


@router.get("/edit-events", response_model=list[schemas.DeletionApprovalEditEventListOut])
def list_deletion_approval_edit_events(
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(require_roles()),  # Admin only
):
    """Every Approved/Rejected decision ever logged, across every deletion
    approval request — the page-wide "Edit History" log on Deletion
    Approvals. Derived directly from DeletionApprovalRequest itself (status/
    approved_by_name/approved_at already live on the row), no dedicated
    event table needed. Registered before PUT /{req_id}/approve|reject so
    "edit-events" isn't swallowed as a req_id path param."""
    rows = (
        db.query(models.DeletionApprovalRequest)
        .filter(models.DeletionApprovalRequest.status.in_(["Approved", "Rejected"]))
        .order_by(models.DeletionApprovalRequest.approved_at.desc())
        .all()
    )
    return [
        {
            "id": r.id, "requested_by_name": r.requested_by_name, "resource_type": r.resource_type,
            "resource_name": r.resource_name,
            "event": "Deletion Approved" if r.status == "Approved" else "Deletion Rejected",
            "actor_name": r.approved_by_name or "Unknown",
            "created_at": r.approved_at,
        }
        for r in rows if r.approved_at is not None
    ]


_IST = timezone(timedelta(hours=5, minutes=30))


def _to_ist(dt: Optional[datetime]) -> Optional[datetime]:
    """Stored timestamps are UTC (naive or aware); exports show IST."""
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(_IST)


def _fmt_ist(dt: Optional[datetime]) -> str:
    local = _to_ist(dt)
    return local.strftime("%d-%m-%Y %I:%M %p") if local else ""


@router.get("/mine", response_model=list[schemas.DeletionApprovalRequestOut])
def list_my_deletion_approvals(
    status: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Every deletion request the calling user has filed, any status. Read-only
    for the requester — the "Edit & Delete Requests" page. Registered before any
    /{req_id}-shaped route so "mine" isn't taken as a req_id."""
    if current_user.id is None:
        return []
    q = db.query(models.DeletionApprovalRequest).filter(
        models.DeletionApprovalRequest.requested_by_staff_id == current_user.id
    )
    if status:
        q = q.filter(models.DeletionApprovalRequest.status == status)
    return q.order_by(models.DeletionApprovalRequest.created_at.desc()).all()


@router.post("/mine/mark-seen")
def mark_my_deletion_approvals_seen(
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Clears the Topbar bell badge for this user's decided deletion requests
    — called when they open the bell or visit "Edit & Delete Requests".
    Registered before /{req_id}-shaped routes so "mine" isn't taken as one."""
    if current_user.id is None:
        return {"ok": True}
    now = datetime.now(timezone.utc)
    db.query(models.DeletionApprovalRequest).filter(
        models.DeletionApprovalRequest.requested_by_staff_id == current_user.id,
        models.DeletionApprovalRequest.status != "Pending",
        models.DeletionApprovalRequest.requester_seen_at.is_(None),
    ).update({"requester_seen_at": now}, synchronize_session=False)
    db.commit()
    return {"ok": True}


@router.get("/export", dependencies=[Depends(require_roles())])
def export_deletion_approvals(
    from_date: Optional[str] = Query(None, description="Range start YYYY-MM-DD (inclusive, on the requested date, IST)"),
    to_date: Optional[str] = Query(None, description="Range end YYYY-MM-DD (inclusive, on the requested date, IST)"),
    db: Session = Depends(get_db),
):
    """Excel export of the Deletion Approvals list (every status). Same audience
    as the list endpoint above; the record snapshot (log_details) is left out."""
    reqs = db.query(models.DeletionApprovalRequest).order_by(models.DeletionApprovalRequest.created_at.desc()).all()
    headers = [
        "Resource Type", "Resource", "Reason", "Requested By", "Requested At",
        "Status", "Decided By", "Decided At", "Admin Note",
    ]
    rows = []
    for r in reqs:
        asked = _to_ist(r.created_at)
        if asked is not None:
            day = asked.date().isoformat()
            if from_date and day < from_date:
                continue
            if to_date and day > to_date:
                continue
        elif from_date or to_date:
            continue
        rows.append([
            r.resource_type, r.resource_name, r.reason, r.requested_by_name, _fmt_ist(r.created_at),
            r.status, r.approved_by_name or "", _fmt_ist(r.approved_at), r.admin_note or "",
        ])
    suffix = f"_{from_date or ''}_to_{to_date or ''}" if from_date or to_date else ""
    return build_excel_response([("Deletion Approvals", headers, rows)], f"deletion_approvals{suffix}.xlsx")


@router.get("/archive-export", dependencies=[Depends(require_roles())])
def export_archive(
    resource_type: Optional[str] = Query(None, description="Driver, Truck, Staff, Customer, Vendor or CfsYardEntry; omit for all"),
    db: Session = Depends(get_db),
):
    """Admin only: Excel export of the Archive page. Mirrors the page: the latest
    Approved deletion request per resource that is still soft-deleted (restored
    resources are excluded)."""
    models_by_type = {
        "Driver": models.Driver, "Truck": models.Truck, "Staff": models.Staff,
        "Customer": models.Customer, "Vendor": models.Vendor, "CfsYardEntry": models.CfsYardEntry,
    }
    if resource_type and resource_type not in models_by_type:
        raise HTTPException(400, "Invalid resource_type.")
    kinds = [resource_type] if resource_type else list(models_by_type)
    latest = {}
    for kind in kinds:
        model = models_by_type[kind]
        still_deleted = {i for (i,) in db.query(model.id).filter(model.deleted_at.isnot(None)).all()}
        reqs = (
            db.query(models.DeletionApprovalRequest)
            .filter(
                models.DeletionApprovalRequest.status == "Approved",
                models.DeletionApprovalRequest.resource_type == kind,
            )
            .all()
        )
        for r in reqs:
            if r.resource_id not in still_deleted:
                continue
            key = (kind, r.resource_id)
            cur = latest.get(key)
            if cur is None or (r.approved_at or datetime.min) > (cur.approved_at or datetime.min):
                latest[key] = r
        for u in unlogged_deletions(db, kind):
            latest.setdefault((kind, u["resource_id"]), schemas.DeletionApprovalRequestOut(**u))
    # Stand-in rows come back from the schema with a time zone; recorded ones without.
    ordered = sorted(latest.items(), key=lambda kv: (kv[1].approved_at or datetime.min).replace(tzinfo=None), reverse=True)
    headers = ["Type", "Name", "Deleted By", "Reason", "Approved By", "Deletion Date", "Admin Note"]
    rows = [
        [kind, r.resource_name, r.requested_by_name, r.reason, r.approved_by_name or "", _fmt_ist(r.approved_at), r.admin_note or ""]
        for (kind, _), r in ordered
    ]
    suffix = f"_{resource_type.lower()}" if resource_type else ""
    return build_excel_response([("Archive", headers, rows)], f"archive{suffix}.xlsx")


@router.put("/{req_id}/approve", response_model=schemas.DeletionApprovalRequestOut, dependencies=[Depends(require_roles())])
def approve_deletion(
    req_id: int,
    payload: schemas.DeletionApprovalActionPayload,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    from datetime import datetime, timezone
    req = db.get(models.DeletionApprovalRequest, req_id)
    if not req:
        raise HTTPException(404, "Request not found.")
    if req.status != "Pending":
        raise HTTPException(409, f"Request is already {req.status}.")

    # Execute the deletion. A missing underlying row (hard-deleted since, or a
    # stale duplicate request for the same resource) fails loudly instead of
    # silently marking the request "Approved" with nothing actually deleted —
    # that silent-success case is exactly how a driver could vanish from the
    # Archive page forever despite showing as an approved deletion. An already
    # soft-deleted row (a legitimate second approval of a genuine duplicate
    # request) is not an error — the desired end state already holds.
    if req.resource_type == "FuelLog":
        record = db.get(models.FuelLog, req.resource_id)
        if not record:
            raise HTTPException(409, "This fuel log no longer exists — the request may be a stale duplicate. Reject it instead.")
        db.delete(record)
        emit("fuel_updated", {})
    elif req.resource_type == "MaintenanceRecord":
        record = db.get(models.MaintenanceRecord, req.resource_id)
        if not record:
            raise HTTPException(409, "This maintenance record no longer exists — the request may be a stale duplicate. Reject it instead.")
        db.delete(record)
        emit("maintenance_updated", {})
    elif req.resource_type == "AdBlueLog":
        record = db.get(models.AdBlueLog, req.resource_id)
        if not record:
            raise HTTPException(409, "This AdBlue log no longer exists — the request may be a stale duplicate. Reject it instead.")
        from routers.maintenance import remove_adblue_log
        remove_adblue_log(db, record, current_user.name, current_user.role)
        emit("adblue_updated", {})
    elif req.resource_type == "Trip":
        # Soft delete — keeps the trip (and its closure/sheet/invoice) recoverable
        # from the "Deleted Trips" page instead of destroying it outright.
        trip = db.get(models.Trip, req.resource_id)
        if not trip:
            raise HTTPException(409, "This trip no longer exists — the request may be a stale duplicate. Reject it instead.")
        if trip.deleted_at is None:
            trip.deleted_at = datetime.now(timezone.utc)
            emit("trip_deleted", {"trip_id": req.resource_id, "trip_id_str": req.resource_name})
    elif req.resource_type == "Driver":
        # Soft delete — keeps the driver recoverable from the "Archive" page
        # instead of destroying it outright, same pattern as drivers.py's
        # delete_driver (which handles the Admin-direct-delete path).
        driver = db.get(models.Driver, req.resource_id)
        if not driver:
            raise HTTPException(409, "This driver no longer exists — the request may be a stale duplicate. Reject it instead.")
        if driver.deleted_at is None:
            driver.deleted_at = datetime.now(timezone.utc)
            db.add(models.DriverEditEvent(
                driver_id=driver.id, event="Driver Deleted",
                actor_name=current_user.name, actor_role=current_user.role,
            ))
            emit("driver_updated", {})
    elif req.resource_type == "Truck":
        truck = db.get(models.Truck, req.resource_id)
        if not truck:
            raise HTTPException(409, "This truck no longer exists — the request may be a stale duplicate. Reject it instead.")
        if truck.deleted_at is None and (req.log_details or {}).get("action") == "sell":
            from routers.trucks import sell_truck_now
            try:
                sale = schemas.TruckSellIn(**(req.log_details or {}).get("sale", {}),
                                           tyre_plan=(req.log_details or {}).get("tyre_plan"))
            except Exception:
                raise HTTPException(400, "This sell request's details aren't valid any more — reject it instead.")
            requester = db.get(models.Staff, req.requested_by_staff_id)
            sell_truck_now(db, truck, sale, req.requested_by_name,
                           getattr(requester, "software_designation", None))
            emit("truck_updated", {})
        elif truck.deleted_at is None:
            # The requester's tyre choices, applied now. Tyres removed since
            # the request are simply skipped; tyres fitted since have no choice
            # and stop the approval (reject it and raise a new request).
            from routers.trucks import apply_truck_tyre_plan
            raw_plan = (req.log_details or {}).get("tyre_plan")
            try:
                plan = schemas.TruckTyrePlan(**raw_plan) if raw_plan else None
            except Exception:
                raise HTTPException(400, "This request's tyre choices aren't valid any more — reject it instead.")
            requester = db.get(models.Staff, req.requested_by_staff_id)
            apply_truck_tyre_plan(db, truck, plan, req.requested_by_name,
                                  getattr(requester, "software_designation", None), "deleted")
            from routers.trucks import release_truck_drivers
            release_truck_drivers(db, truck, req.requested_by_name, getattr(requester, "software_designation", None))
            truck.deleted_at = datetime.now(timezone.utc)
            truck.disposal_type = "Deleted"
            db.add(models.TruckEditEvent(
                truck_id=truck.id, event="Truck Deleted",
                actor_name=current_user.name, actor_role=current_user.role,
            ))
            emit("truck_updated", {})
    elif req.resource_type == "Staff":
        staff = db.get(models.Staff, req.resource_id)
        if not staff:
            raise HTTPException(409, "This staff member no longer exists — the request may be a stale duplicate. Reject it instead.")
        if staff.deleted_at is None:
            staff.deleted_at = datetime.now(timezone.utc)
            db.add(models.StaffEditEvent(
                staff_id=staff.id, event="Staff Deleted",
                actor_name=current_user.name, actor_role=current_user.role,
            ))
    elif req.resource_type == "Customer":
        customer = db.get(models.Customer, req.resource_id)
        if not customer:
            raise HTTPException(409, "This customer no longer exists — the request may be a stale duplicate. Reject it instead.")
        if customer.deleted_at is None:
            customer.deleted_at = datetime.now(timezone.utc)
            db.add(models.CustomerEditEvent(
                customer_id=customer.id, customer_name=customer.name, event="Customer Deleted",
                actor_name=current_user.name, actor_role=current_user.role,
                details=f"Deletion request approved · requested by {req.requested_by_name}" if req.requested_by_name else None,
            ))
            emit("customer_updated", {})
    elif req.resource_type == "Vendor":
        vendor = db.get(models.Vendor, req.resource_id)
        if not vendor:
            raise HTTPException(409, "This vendor no longer exists — the request may be a stale duplicate. Reject it instead.")
        if vendor.deleted_at is None:
            vendor.deleted_at = datetime.now(timezone.utc)
            db.add(models.VendorEditEvent(
                vendor_id=vendor.id, event="Vendor Deleted",
                actor_name=current_user.name, actor_role=current_user.role,
            ))
            emit("vendor_updated", {})
    elif req.resource_type == "CfsYardEntry":
        # Soft delete — keeps the entry recoverable from the "Archive" page,
        # same pattern as Driver/Truck/Staff/Customer/Vendor below.
        entry = db.get(models.CfsYardEntry, req.resource_id)
        if not entry:
            raise HTTPException(409, "This entry no longer exists — the request may be a stale duplicate. Reject it instead.")
        if entry.deleted_at is None:
            entry.deleted_at = datetime.now(timezone.utc)
            db.add(models.CfsYardEditEvent(
                entry_id=entry.id, kind=entry.kind, name=entry.name, event="Deleted",
                detail=f"Deletion requested by {req.requested_by_name}",
                actor_name=current_user.name, actor_role=current_user.role,
            ))
    elif req.resource_type == "TyreInventory":
        # Soft delete — keeps the tyre recoverable from the "Tyre Archive" page
        # instead of destroying it outright, same pattern as maintenance.py's
        # delete_tyre (which handles the Admin/Maintenance-direct-delete path).
        tyre = db.get(models.TyreInventory, req.resource_id)
        if not tyre:
            raise HTTPException(409, "This tyre no longer exists — the request may be a stale duplicate. Reject it instead.")
        if tyre.deleted_at is None:
            tyre.deleted_at = datetime.now(timezone.utc)
            db.add(models.TyreInventoryEditEvent(
                tyre_id=tyre.id, event="Tyre Deleted",
                actor_name=current_user.name, actor_role=current_user.role,
            ))
            emit("tyre_updated", {})

    req.status = "Approved"
    req.approved_by_name = current_user.name
    req.approved_at = datetime.now(timezone.utc)
    req.admin_note = payload.admin_note
    db.commit()
    db.refresh(req)
    emit("deletion_approval_updated", {
        "id": req.id, "status": "Approved",
        "requested_by_staff_id": req.requested_by_staff_id,
        "resource_type": req.resource_type, "resource_name": req.resource_name,
    })
    return req


@router.put("/{req_id}/reject", response_model=schemas.DeletionApprovalRequestOut, dependencies=[Depends(require_roles())])
def reject_deletion(
    req_id: int,
    payload: schemas.DeletionApprovalActionPayload,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    from datetime import datetime, timezone
    req = db.get(models.DeletionApprovalRequest, req_id)
    if not req:
        raise HTTPException(404, "Request not found.")
    if req.status != "Pending":
        raise HTTPException(409, f"Request is already {req.status}.")
    req.status = "Rejected"
    req.approved_by_name = current_user.name
    req.approved_at = datetime.now(timezone.utc)
    req.admin_note = payload.admin_note
    db.commit()
    db.refresh(req)
    emit("deletion_approval_updated", {
        "id": req.id, "status": "Rejected",
        "requested_by_staff_id": req.requested_by_staff_id,
        "resource_type": req.resource_type, "resource_name": req.resource_name,
    })
    return req
