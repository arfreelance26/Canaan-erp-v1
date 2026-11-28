from datetime import datetime, timezone
from decimal import Decimal
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session
from database import get_db
from security import get_current_user, TokenUser, require_roles
import models, schemas
from duplicate_checks import check_customer_duplicates, check_customer_destination_duplicates
from websocket_manager import emit
from routers.deletion_approvals import auto_reject_stale_requests

router = APIRouter(prefix="/customers", tags=["Customers"])


# ---------------------------------------------------------------------------
# Customers
# ---------------------------------------------------------------------------

@router.get("/destination-origin-states", response_model=list[str])
def list_destination_origin_states(db: Session = Depends(get_db)):
    rows = (
        db.query(models.CustomerDestination.origin_state)
        .filter(models.CustomerDestination.origin_state.isnot(None), models.CustomerDestination.origin_state != "")
        .distinct()
        .all()
    )
    return sorted({r[0].strip() for r in rows if r[0] and r[0].strip()})


@router.get("/destination-states", response_model=list[str])
def list_destination_states(db: Session = Depends(get_db)):
    rows = (
        db.query(models.CustomerDestination.destination_state)
        .filter(models.CustomerDestination.destination_state.isnot(None), models.CustomerDestination.destination_state != "")
        .distinct()
        .all()
    )
    return sorted({r[0].strip() for r in rows if r[0] and r[0].strip()})


@router.get("", response_model=list[schemas.CustomerOut])
def list_customers(
    search: Optional[str] = Query(None, description="Search by name, GSTIN, phone, email"),
    limit: Optional[int] = Query(None, le=100, description="Max rows (AI use); omit for full list"),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
):
    q = db.query(models.Customer).filter(models.Customer.deleted_at.is_(None)).order_by(models.Customer.name)
    if search:
        s = f"%{search.strip()}%"
        q = q.filter(or_(
            models.Customer.name.ilike(s),
            models.Customer.gstin.ilike(s),
            models.Customer.phone.ilike(s),
            models.Customer.email.ilike(s),
        ))
    if limit is not None:
        q = q.offset(offset).limit(limit)
    return q.all()


class RouteDistanceIn(BaseModel):
    origin_address: Optional[str] = Field(None, max_length=500)
    origin_state: Optional[str] = Field(None, max_length=100)
    destination_address: Optional[str] = Field(None, max_length=500)
    destination_state: Optional[str] = Field(None, max_length=100)
    # Pick on map: an end pinned exactly (both lat and lon), used instead of its address.
    origin_lat: Optional[float] = Field(None, ge=-90, le=90)
    origin_lon: Optional[float] = Field(None, ge=-180, le=180)
    destination_lat: Optional[float] = Field(None, ge=-90, le=90)
    destination_lon: Optional[float] = Field(None, ge=-180, le=180)


# Who can add or edit customer routes (Our Customers): the same roles.
ROUTE_ROLES = [Depends(require_roles("Commercial Manager", "Assistant Commercial Manager", "Accounts"))]
# Who may change a customer's pricing, routes and origins: the roles that open Our Customers (Admin always).
DATA_ROLES = [Depends(require_roles("Commercial Manager", "Assistant Commercial Manager", "Accounts"))]


# ── Edit History (customer_edit_events): every change, with before → after ──

def _rs(v) -> str:
    if v is None or v == "":
        return "—"
    x = float(v)
    return f"₹{x:,.0f}" if x == int(x) else f"₹{x:,.2f}"


def _km(v) -> str:
    if v is None or v == "":
        return "—"
    x = float(v)
    return f"{x:,.0f} km" if x == int(x) else f"{x:,.1f} km"


def _text(v) -> str:
    if v is None or (isinstance(v, str) and not v.strip()):
        return "—"
    t = str(v).strip()
    return t if len(t) <= 60 else t[:57] + "…"


def _same(a, b) -> bool:
    """Unchanged? Blank and None are the same; numbers compared as numbers."""
    a = None if isinstance(a, str) and not a.strip() else a
    b = None if isinstance(b, str) and not b.strip() else b
    if a is None or b is None:
        return a is None and b is None
    if isinstance(a, (int, float, Decimal)) or isinstance(b, (int, float, Decimal)):
        try:
            return abs(float(a) - float(b)) < 1e-7
        except (TypeError, ValueError):
            return str(a) == str(b)
    return str(a).strip() == str(b).strip()


def _changes(obj, data: dict, fields: dict) -> list[str]:
    """"Label old → new" for each field in data that differs from obj.
    fields: {field: (label, format)}."""
    out = []
    for field, (label, fmt) in fields.items():
        if field in data and not _same(getattr(obj, field), data[field]):
            out.append(f"{label} {fmt(getattr(obj, field))} → {fmt(data[field])}")
    return out


def _log(db: Session, customer_id: int, event: str, user: TokenUser, parts: list[str] | None = None,
         name: str | None = None) -> None:
    """One Edit History row (the caller commits)."""
    if name is None:
        c = db.get(models.Customer, customer_id)
        name = c.name if c else None
    db.add(models.CustomerEditEvent(
        customer_id=customer_id, customer_name=name, event=event, actor_name=user.name, actor_role=user.role,
        details=" · ".join(p for p in (parts or []) if p) or None,
    ))


CUSTOMER_FIELDS = {
    "name": ("Name", _text), "gstin": ("GSTIN", _text), "contact_personnel_name": ("Contact Person", _text),
    "phone": ("Phone", _text), "email": ("Email", _text), "address": ("Address", _text),
    "customer_type": ("Customer Type", _text), "is_gta": ("GTA", _text),
    "applicable_for_e_invoice": ("E-Invoice", _text),
}
PRICING_FIELDS = {
    "customer_destination": ("Route", _text), "rate": ("Hire Amount", _rs), "commission_amount": ("Commission", _rs),
    "remarks": ("Remarks", _text), "status": ("Status", _text),
}
ROUTE_FIELDS = {
    "destination_name": ("Name", _text), "origin_state": ("Origin State", _text), "origin_address": ("Origin Address", _text),
    "destination_state": ("Destination State", _text), "destination_address": ("Destination Address", _text),
    "cargo_classification": ("Cargo", _text), "container_type": ("Container", _text), "weight_in_tons": ("Weight", _text),
    "approx_distance_km": ("Approx KM", _km), "status": ("Status", _text),
}
PIN_FIELDS = ("origin_lat", "origin_lon", "destination_lat", "destination_lon")


def _route_label(d) -> str:
    return (d.destination_name or d.destination_address or "(route)").strip()


def _route_summary(d) -> list[str]:
    return [_route_label(d),
            f"{d.origin_state or '?'} → {d.destination_state or '?'}",
            " / ".join(x for x in (d.cargo_classification, d.container_type) if x),
            f"Approx KM {_km(d.approx_distance_km)}" if d.approx_distance_km is not None else ""]


def _pin(lat, lon):
    return (lat, lon) if lat is not None and lon is not None else None


@router.post("/route-distance", dependencies=ROUTE_ROLES)
def route_distance(payload: RouteDistanceIn, current_user: TokenUser = Depends(get_current_user)):
    """Our Customers → Destinations → "Calculate road distance" / "Pick on map":
    the truck road distance (one way) between the route's two ends — pins if
    placed, else the addresses — with what was matched and the path for the map
    (Geoapify, geo_distance.py)."""
    import geo_distance, geo_usage
    o_pin, d_pin = _pin(payload.origin_lat, payload.origin_lon), _pin(payload.destination_lat, payload.destination_lon)
    if not (o_pin or (payload.origin_address or "").strip()) or not (d_pin or (payload.destination_address or "").strip()):
        raise HTTPException(422, "Enter both the origin and destination address, or pin them on the map.")
    try:
        with geo_usage.as_user(current_user):       # credits charged to this person (budget + hourly limit)
            return geo_distance.road_distance(payload.origin_address, payload.origin_state,
                                              payload.destination_address, payload.destination_state, o_pin, d_pin)
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))


@router.post("/routes/{dest_id}/distance",
             dependencies=[Depends(require_roles("Commercial Manager", "Assistant Commercial Manager"))])
def route_km(dest_id: int, save: bool = False, db: Session = Depends(get_db),
             current_user: TokenUser = Depends(get_current_user)):
    """Assign Trip form, Calculate / Recalculate: a customer route's one-way
    road km measured from the map (Geoapify, cached) between its pins, or else
    its addresses, for this trip. Saved on the route (Our Customers) only when
    asked (?save=true) and sure; a rough match (a place not found exactly) is
    never saved. The trip form takes a saved km from the route list itself."""
    import geo_distance, geo_usage
    dest = db.get(models.CustomerDestination, dest_id)
    if not dest:
        raise HTTPException(404, "Route not found")
    o_pin = _pin(float(dest.origin_lat), float(dest.origin_lon)) if dest.origin_lat is not None and dest.origin_lon is not None else None
    d_pin = _pin(float(dest.destination_lat), float(dest.destination_lon)) if dest.destination_lat is not None and dest.destination_lon is not None else None
    o_addr = (dest.origin_address or dest.origin_state or "").strip()
    d_addr = (dest.destination_address or dest.destination_state or "").strip()
    if not (o_pin or o_addr) or not (d_pin or d_addr):
        raise HTTPException(422, "This route has no addresses or map pins to measure from. Type the km.")
    try:
        with geo_usage.as_user(current_user):
            r = geo_distance.road_distance(o_addr, dest.origin_state, d_addr, dest.destination_state, o_pin, d_pin)
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))
    sure = bool(r.get("sure"))
    saved = False
    if save and sure and r["km"] >= 1:
        old_km = dest.approx_distance_km
        dest.approx_distance_km = round(r["km"])
        dest.distance_source = "map" if (o_pin and d_pin) else "auto"
        if not _same(old_km, dest.approx_distance_km):
            _log(db, dest.customer_id, "Route Edited", current_user, [
                _route_label(dest), f"Approx KM {_km(old_km)} → {_km(dest.approx_distance_km)}",
                "measured from the map on Assign Trip"])
        db.commit()
        emit("customer_updated", {})
        saved = True
    return {"km": r["km"], "sure": sure, "saved": saved, "warnings": r.get("warnings") or []}


@router.get("/pin-check", dependencies=ROUTE_ROLES)
def pin_check(
    origin_lat: float = Query(..., ge=-90, le=90), origin_lon: float = Query(..., ge=-180, le=180),
    destination_lat: float = Query(..., ge=-90, le=90), destination_lon: float = Query(..., ge=-180, le=180),
    origin_address: Optional[str] = Query(None, max_length=500), origin_state: Optional[str] = Query(None, max_length=100),
    destination_address: Optional[str] = Query(None, max_length=500), destination_state: Optional[str] = Query(None, max_length=100),
    current_user: TokenUser = Depends(get_current_user),
):
    """Pick on map → Use these pins: does each pin agree with its typed address
    (warn when they're far apart), and for an empty address, the map's name for
    the spot to offer (geo_distance.check_pin)."""
    import geo_distance, geo_usage
    try:
        with geo_usage.as_user(current_user):
            return {
                "origin": geo_distance.check_pin(origin_address, origin_state, origin_lat, origin_lon),
                "destination": geo_distance.check_pin(destination_address, destination_state, destination_lat, destination_lon),
                "far_km": geo_distance.FAR_KM,
            }
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))


@router.get("/place-search", dependencies=ROUTE_ROLES)
def place_search(text: str = Query(..., max_length=200), state: Optional[str] = Query(None, max_length=100),
                 current_user: TokenUser = Depends(get_current_user)):
    """Pick on map's search box: up to five places to jump to (Geoapify, India only)."""
    import geo_distance, geo_usage
    try:
        with geo_usage.as_user(current_user):
            return geo_distance.search_places(text, state)
    except geo_distance.GeoError as e:
        raise HTTPException(422, str(e))


@router.get("/geo-usage", dependencies=[Depends(require_roles())])
def geo_usage_today():
    """Admin: Geoapify credits used today (India time) against the daily budget,
    who used most, and how many answers are cached (geo_usage.py)."""
    import geo_usage
    return geo_usage.usage_today()


@router.post("", response_model=schemas.CustomerOut, status_code=201)
def create_customer(
    payload: schemas.CustomerCreate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    check_customer_duplicates(db, payload)
    customer = models.Customer(**payload.model_dump())
    db.add(customer)
    db.commit()
    db.refresh(customer)
    _log(db, customer.id, "Customer Created", current_user, [
        customer.gstin and f"GSTIN {customer.gstin}", customer.customer_type], name=customer.name)
    db.commit()
    emit("customer_updated", {})
    return customer


@router.get("/deleted-ids", dependencies=[Depends(require_roles())])
def list_deleted_customer_ids(db: Session = Depends(get_db)):
    """Admin only: ids of customers currently soft-deleted. Lets the "Archive" page
    (which lists from the deletion_approval_requests audit trail) tell apart a
    still-deleted customer from one that was since restored, same pattern as
    trips.py's list_deleted_trip_ids. Registered before GET /{customer_id} so
    "deleted-ids" isn't swallowed as a customer_id path param."""
    rows = db.query(models.Customer.id).filter(models.Customer.deleted_at.isnot(None)).all()
    return [i for (i,) in rows]


@router.get("/edit-events", response_model=list[schemas.CustomerEditEventListOut])
def list_all_customer_edit_events(db: Session = Depends(get_db)):
    """Every change ever logged across every customer (details, pricing,
    final pricing, routes, origins) — the page-wide "Edit History" log on Our Customers, so
    who-changed-what is searchable in one place instead of opening each
    customer individually. Most recent first. Registered before GET
    /{customer_id} so "edit-events" isn't swallowed as a customer_id path
    param.
    """
    events = (
        db.query(models.CustomerEditEvent)
        .order_by(models.CustomerEditEvent.created_at.desc(), models.CustomerEditEvent.id.desc())
        .all()
    )
    if not events:
        return []
    customer_ids = {e.customer_id for e in events}
    customers_by_id = {c.id: c for c in db.query(models.Customer).filter(models.Customer.id.in_(customer_ids)).all()}

    result = []
    for e in events:
        customer = customers_by_id.get(e.customer_id)
        result.append({
            "id": e.id,
            "customer_id": e.customer_id,
            "customer_name": customer.name if customer else (e.customer_name or "(deleted)"),
            "event": e.event,
            "actor_name": e.actor_name,
            "actor_role": e.actor_role,
            "created_at": e.created_at,
            "details": e.details,
        })
    return result


# Bulk variants of the per-customer list endpoints below — one query across
# every active customer instead of one request per customer. Scoped to
# non-deleted customers, matching what GET /customers returns. Registered
# before GET /{customer_id} so "bulk" isn't swallowed as a customer_id.

def _active_customer_ids(db: Session):
    return db.query(models.Customer.id).filter(models.Customer.deleted_at.is_(None))


@router.get("/bulk/destinations", response_model=list[schemas.CustomerDestinationOut])
def list_all_destinations(db: Session = Depends(get_db)):
    return db.query(models.CustomerDestination).filter(
        models.CustomerDestination.customer_id.in_(_active_customer_ids(db))
    ).all()


@router.get("/bulk/pricing", response_model=list[schemas.CustomerPricingOut])
def list_all_pricing(db: Session = Depends(get_db)):
    return db.query(models.CustomerPricing).filter(
        models.CustomerPricing.customer_id.in_(_active_customer_ids(db))
    ).all()


@router.get("/bulk/final-pricing", response_model=list[schemas.FinalCustomerPricingOut])
def list_all_final_pricing(db: Session = Depends(get_db)):
    return db.query(models.FinalCustomerPricing).filter(
        models.FinalCustomerPricing.customer_id.in_(_active_customer_ids(db))
    ).all()


@router.get("/{customer_id}", response_model=schemas.CustomerOut)
def get_customer(customer_id: int, db: Session = Depends(get_db)):
    customer = db.get(models.Customer, customer_id)
    if not customer:
        raise HTTPException(404, "Customer not found")
    return customer


@router.put("/{customer_id}", response_model=schemas.CustomerOut)
def update_customer(
    customer_id: int,
    payload: schemas.CustomerUpdate,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    check_customer_duplicates(db, payload, exclude_id=customer_id)
    customer = db.query(models.Customer).with_for_update().filter(models.Customer.id == customer_id).first()
    if not customer:
        raise HTTPException(404, "Customer not found")
    if payload.client_version is not None and customer.version != payload.client_version:
        raise HTTPException(
            409,
            "This customer record was modified by someone else while you were editing. "
            "Please refresh the page to get the latest data and try again."
        )
    data = payload.model_dump(exclude_unset=True, exclude={"client_version"})
    changes = _changes(customer, data, CUSTOMER_FIELDS)
    if any(f in data and not _same(getattr(customer, f), data[f]) for f in ("avatar_style", "avatar_seed")):
        changes.append("Picture changed")
    for field, value in data.items():
        setattr(customer, field, value)
    customer.version = (customer.version or 1) + 1
    if changes:                                     # a save with nothing changed isn't logged
        _log(db, customer.id, "Customer Edited", current_user, changes, name=customer.name)
    db.commit()
    db.refresh(customer)
    emit("customer_updated", {})
    return customer


@router.delete("/{customer_id}", status_code=204, dependencies=[Depends(require_roles())])
def delete_customer(customer_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Admin only: soft-delete a customer (hides them from "Our Customers", keeps
    their origins/destinations/pricing/final-pricing and every billed trip intact
    and still resolvable). A self-approved DeletionApprovalRequest row is logged
    for audit visibility, same pattern as drivers.py's delete_driver."""
    customer = db.get(models.Customer, customer_id)
    if not customer:
        raise HTTPException(404, "Customer not found")
    if customer.deleted_at is not None:
        raise HTTPException(409, "Customer is already deleted")
    now = datetime.now(timezone.utc)
    customer.deleted_at = now
    # Always log the audit row (even for the built-in "admin" login, whose
    # current_user.id is None) — see drivers.py's delete_driver for rationale.
    db.add(models.DeletionApprovalRequest(
        resource_type="Customer",
        resource_id=customer_id,
        resource_name=customer.name,
        requested_by_staff_id=current_user.id or 0,
        requested_by_name=current_user.name,
        reason="Deleted directly by Admin — no approval required.",
        status="Approved",
        approved_by_name=current_user.name,
        approved_at=now,
    ))
    _log(db, customer_id, "Customer Deleted", current_user, name=customer.name)
    db.commit()
    emit("customer_updated", {})


@router.post("/{customer_id}/restore", response_model=schemas.CustomerOut, dependencies=[Depends(require_roles())])
def restore_customer(
    customer_id: int,
    db: Session = Depends(get_db),
    current_user: TokenUser = Depends(get_current_user),
):
    """Admin only: undo a soft-delete — the customer reappears in Our Customers
    exactly as they were."""
    customer = db.get(models.Customer, customer_id)
    if not customer:
        raise HTTPException(404, "Customer not found")
    if customer.deleted_at is None:
        raise HTTPException(409, "Customer is not deleted")
    customer.deleted_at = None
    _log(db, customer.id, "Customer Restored", current_user, name=customer.name)
    db.commit()
    db.refresh(customer)
    emit("customer_updated", {})
    return customer


@router.delete("/{customer_id}/permanent", status_code=204, dependencies=[Depends(require_roles())])
def permanently_delete_customer(customer_id: int, db: Session = Depends(get_db), current_user: TokenUser = Depends(get_current_user)):
    """Admin only: irreversibly delete an already soft-deleted customer (cascades
    to origins/destinations/pricing/final-pricing). Only reachable from the
    "Archive" page."""
    customer = db.get(models.Customer, customer_id)
    if not customer:
        raise HTTPException(404, "Customer not found")
    auto_reject_stale_requests(db, "Customer", customer_id, current_user.name)
    # The history stays (no cascade): older rows get the name, then the delete is logged.
    db.query(models.CustomerEditEvent).filter(
        models.CustomerEditEvent.customer_id == customer_id, models.CustomerEditEvent.customer_name.is_(None),
    ).update({models.CustomerEditEvent.customer_name: customer.name}, synchronize_session=False)
    _log(db, customer_id, "Customer Permanently Deleted", current_user, [
        customer.gstin and f"GSTIN {customer.gstin}"], name=customer.name)
    db.delete(customer)
    db.commit()
    emit("customer_updated", {})


# ---------------------------------------------------------------------------
# Customer Origins
# ---------------------------------------------------------------------------

@router.get("/{customer_id}/origins", response_model=list[schemas.CustomerOriginOut])
def list_origins(customer_id: int, db: Session = Depends(get_db)):
    return db.query(models.CustomerOrigin).filter(
        models.CustomerOrigin.customer_id == customer_id
    ).order_by(models.CustomerOrigin.id.desc()).all()


@router.post("/{customer_id}/origins", response_model=schemas.CustomerOriginOut, status_code=201, dependencies=DATA_ROLES)
def create_origin(customer_id: int, payload: schemas.CustomerOriginCreate, db: Session = Depends(get_db),
                  current_user: TokenUser = Depends(get_current_user)):
    if not db.get(models.Customer, customer_id):
        raise HTTPException(404, "Customer not found")
    existing = db.query(models.CustomerOrigin).filter(
        models.CustomerOrigin.customer_id == customer_id,
        models.CustomerOrigin.origin_name == payload.origin_name,
    ).first()
    if existing:
        return existing
    origin = models.CustomerOrigin(customer_id=customer_id, **payload.model_dump())
    db.add(origin)
    _log(db, customer_id, "Origin Added", current_user, [origin.origin_name])
    db.commit()
    db.refresh(origin)
    emit("customer_updated", {})
    return origin


@router.delete("/{customer_id}/origins/{origin_id}", status_code=204, dependencies=DATA_ROLES)
def delete_origin(customer_id: int, origin_id: int, db: Session = Depends(get_db),
                  current_user: TokenUser = Depends(get_current_user)):
    origin = db.query(models.CustomerOrigin).filter(
        models.CustomerOrigin.id == origin_id,
        models.CustomerOrigin.customer_id == customer_id,
    ).first()
    if not origin:
        raise HTTPException(404, "Origin not found")
    _log(db, customer_id, "Origin Deleted", current_user, [origin.origin_name])
    db.delete(origin)
    db.commit()
    emit("customer_updated", {})


# ---------------------------------------------------------------------------
# Customer Destinations
# ---------------------------------------------------------------------------

@router.get("/{customer_id}/destinations", response_model=list[schemas.CustomerDestinationOut])
def list_destinations(customer_id: int, db: Session = Depends(get_db)):
    return db.query(models.CustomerDestination).filter(
        models.CustomerDestination.customer_id == customer_id
    ).all()


@router.post("/{customer_id}/destinations", response_model=schemas.CustomerDestinationOut, status_code=201, dependencies=DATA_ROLES)
def create_destination(customer_id: int, payload: schemas.CustomerDestinationCreate, db: Session = Depends(get_db),
                       current_user: TokenUser = Depends(get_current_user)):
    check_customer_destination_duplicates(db, payload, customer_id)
    if not db.get(models.Customer, customer_id):
        raise HTTPException(404, "Customer not found")
    dest = models.CustomerDestination(customer_id=customer_id, **payload.model_dump())
    db.add(dest)
    _log(db, customer_id, "Route Added", current_user, _route_summary(dest))
    db.commit()
    db.refresh(dest)
    emit("customer_updated", {})
    return dest


def _differs(a, b) -> bool:
    """Same place? Text compared trimmed and case-blind, numbers as numbers."""
    if isinstance(a, str) or isinstance(b, str):
        return (a or "").strip().lower() != (b or "").strip().lower()
    if a is None or b is None:
        return a is not b
    return abs(float(a) - float(b)) > 1e-7


@router.put("/{customer_id}/destinations/{dest_id}", response_model=schemas.CustomerDestinationOut, dependencies=DATA_ROLES)
def update_destination(customer_id: int, dest_id: int, payload: schemas.CustomerDestinationCreate, db: Session = Depends(get_db),
                       current_user: TokenUser = Depends(get_current_user)):
    check_customer_destination_duplicates(db, payload, customer_id, exclude_id=dest_id)
    dest = db.query(models.CustomerDestination).filter(
        models.CustomerDestination.id == dest_id,
        models.CustomerDestination.customer_id == customer_id,
    ).first()
    if not dest:
        raise HTTPException(404, "Destination not found")
    data = payload.model_dump(exclude_unset=True)
    # A form opened before the Assign Trip form saved this route's km sends no
    # km: keep the saved one, unless the route's places changed.
    where = ("origin_state", "origin_address", "destination_state", "destination_address",
             "origin_lat", "origin_lon", "destination_lat", "destination_lon")
    moved = any(f in data and _differs(getattr(dest, f), data[f]) for f in where)
    if not moved and not data.get("approx_distance_km") and dest.approx_distance_km:
        data.pop("approx_distance_km", None)
        data.pop("distance_source", None)
    before = _route_label(dest)
    changes = _changes(dest, data, ROUTE_FIELDS)
    if any(f in data and not _same(getattr(dest, f), data[f]) for f in PIN_FIELDS):
        changes.append("Map pins moved")
    for field, value in data.items():
        setattr(dest, field, value)
    if changes:
        _log(db, customer_id, "Route Edited", current_user, [before] + changes)
    # Pricing rows keep a copy of the route's label (used for display and for
    # matching legacy rows) — re-sync it, or renaming a route leaves its
    # Customer Pricing / Final Customer Pricing pointing at the old name.
    label = dest.destination_name or dest.destination_address
    for model in (models.CustomerPricing, models.FinalCustomerPricing):
        db.query(model).filter(
            model.customer_id == customer_id,
            model.customer_destination_id == dest_id,
        ).update({model.customer_destination: label}, synchronize_session=False)
    db.commit()
    db.refresh(dest)
    emit("customer_updated", {})
    return dest


@router.delete("/{customer_id}/destinations/{dest_id}", status_code=204, dependencies=DATA_ROLES)
def delete_destination(customer_id: int, dest_id: int, db: Session = Depends(get_db),
                       current_user: TokenUser = Depends(get_current_user)):
    dest = db.query(models.CustomerDestination).filter(
        models.CustomerDestination.id == dest_id,
        models.CustomerDestination.customer_id == customer_id,
    ).first()
    if not dest:
        raise HTTPException(404, "Destination not found")
    _log(db, customer_id, "Route Deleted", current_user, _route_summary(dest))
    db.delete(dest)
    db.commit()
    emit("customer_updated", {})


# ---------------------------------------------------------------------------
# Customer Pricing
# ---------------------------------------------------------------------------

def _resolve_destination_label(db: Session, customer_id: int, destination_id: int | None) -> str | None:
    """Looks up the destination's display label (name, falling back to
    address) so customer_destination stays a synced snapshot of whichever
    CustomerDestination row customer_destination_id actually points at —
    the FK is the real match key, this text is only for display/legacy
    matching (see the big comment on CustomerPricing.customer_destination_id).
    """
    if destination_id is None:
        return None
    dest = db.query(models.CustomerDestination).filter(
        models.CustomerDestination.id == destination_id,
        models.CustomerDestination.customer_id == customer_id,
    ).first()
    if not dest:
        raise HTTPException(404, "Destination not found for this customer")
    return dest.destination_name or dest.destination_address


@router.get("/{customer_id}/pricing", response_model=list[schemas.CustomerPricingOut])
def list_pricing(customer_id: int, db: Session = Depends(get_db)):
    return db.query(models.CustomerPricing).filter(
        models.CustomerPricing.customer_id == customer_id
    ).all()


@router.post("/{customer_id}/pricing", response_model=schemas.CustomerPricingOut, status_code=201, dependencies=DATA_ROLES)
def create_pricing(customer_id: int, payload: schemas.CustomerPricingCreate, db: Session = Depends(get_db),
                   current_user: TokenUser = Depends(get_current_user)):
    if not db.get(models.Customer, customer_id):
        raise HTTPException(404, "Customer not found")
    data = payload.model_dump()
    if data.get("customer_destination_id") is not None:
        data["customer_destination"] = _resolve_destination_label(db, customer_id, data["customer_destination_id"])
    pricing = models.CustomerPricing(customer_id=customer_id, **data)
    db.add(pricing)
    _log(db, customer_id, "Pricing Added", current_user, [
        _text(pricing.customer_destination), f"Hire Amount {_rs(pricing.rate)}",
        pricing.commission_amount is not None and f"Commission {_rs(pricing.commission_amount)}",
        pricing.status if pricing.status and pricing.status != "ACTIVE" else ""])
    db.commit()
    db.refresh(pricing)
    emit("customer_updated", {})
    return pricing


@router.put("/{customer_id}/pricing/{price_id}", response_model=schemas.CustomerPricingOut, dependencies=DATA_ROLES)
def update_pricing(customer_id: int, price_id: int, payload: schemas.CustomerPricingCreate, db: Session = Depends(get_db),
                   current_user: TokenUser = Depends(get_current_user)):
    pricing = db.query(models.CustomerPricing).filter(
        models.CustomerPricing.id == price_id,
        models.CustomerPricing.customer_id == customer_id,
    ).first()
    if not pricing:
        raise HTTPException(404, "Pricing not found")
    data = payload.model_dump(exclude_unset=True)
    if "customer_destination_id" in data:
        data["customer_destination"] = _resolve_destination_label(db, customer_id, data["customer_destination_id"])
    route = pricing.customer_destination
    changes = _changes(pricing, data, PRICING_FIELDS)
    for field, value in data.items():
        setattr(pricing, field, value)
    if changes:
        _log(db, customer_id, "Pricing Edited", current_user, [_text(route)] + changes)
    db.commit()
    db.refresh(pricing)
    emit("customer_updated", {})
    return pricing


@router.delete("/{customer_id}/pricing/{price_id}", status_code=204, dependencies=DATA_ROLES)
def delete_pricing(customer_id: int, price_id: int, db: Session = Depends(get_db),
                   current_user: TokenUser = Depends(get_current_user)):
    pricing = db.query(models.CustomerPricing).filter(
        models.CustomerPricing.id == price_id,
        models.CustomerPricing.customer_id == customer_id,
    ).first()
    if not pricing:
        raise HTTPException(404, "Pricing not found")
    _log(db, customer_id, "Pricing Deleted", current_user, [
        _text(pricing.customer_destination), f"Hire Amount {_rs(pricing.rate)}"])
    db.delete(pricing)
    db.commit()
    emit("customer_updated", {})


# ---------------------------------------------------------------------------
# Final Customer Pricing (For Accounts)
# ---------------------------------------------------------------------------

@router.get("/{customer_id}/final-pricing", response_model=list[schemas.FinalCustomerPricingOut])
def list_final_pricing(customer_id: int, db: Session = Depends(get_db)):
    return db.query(models.FinalCustomerPricing).filter(
        models.FinalCustomerPricing.customer_id == customer_id
    ).all()


# Final Customer Pricing: changed by Admin / Accounts only, and every change is
# logged in the Our Customers Edit History (route, before → after, where from).
FINAL_PRICING_ROLES = ("Admin", "Accounts")


def _log_final_pricing(db: Session, customer_id: int, event: str, route: str | None, changes: list[str],
                       source: str | None, user: TokenUser) -> None:
    where = (source or "").strip()[:80] or "Our Customers"
    _log(db, customer_id, event, user, [route or "(no route)"] + changes + [f"from {where}"])


@router.post("/{customer_id}/final-pricing", response_model=schemas.FinalCustomerPricingOut, status_code=201,
             dependencies=[Depends(require_roles(*FINAL_PRICING_ROLES))])
def create_final_pricing(customer_id: int, payload: schemas.FinalCustomerPricingCreate, db: Session = Depends(get_db),
                         source: str | None = Query(None, max_length=80),
                         current_user: TokenUser = Depends(get_current_user)):
    if not db.get(models.Customer, customer_id):
        raise HTTPException(404, "Customer not found")
    existing = db.query(models.FinalCustomerPricing).filter(
        models.FinalCustomerPricing.customer_id == customer_id,
        models.FinalCustomerPricing.customer_destination_id == payload.customer_destination_id,
    ).first()
    if existing:
        raise HTTPException(400, f"A final price already exists for the route '{payload.customer_destination}'. Edit that entry instead of adding another.")
    data = payload.model_dump()
    data["customer_destination"] = _resolve_destination_label(db, customer_id, data["customer_destination_id"])
    record = models.FinalCustomerPricing(customer_id=customer_id, **data)
    db.add(record)
    _log_final_pricing(db, customer_id, "Final Pricing Added", data.get("customer_destination"), [
        f"Actual Hire Amount {_rs(data.get('actual_hire_amount'))}",
        f"Hire Amount as per Accounts {_rs(data.get('accounts_hire_amount'))}",
    ], source, current_user)
    db.commit()
    db.refresh(record)
    emit("customer_updated", {})
    return record


@router.put("/{customer_id}/final-pricing/{pricing_id}", response_model=schemas.FinalCustomerPricingOut,
            dependencies=[Depends(require_roles(*FINAL_PRICING_ROLES))])
def update_final_pricing(customer_id: int, pricing_id: int, payload: schemas.FinalCustomerPricingUpdate, db: Session = Depends(get_db),
                         source: str | None = Query(None, max_length=80),
                         current_user: TokenUser = Depends(get_current_user)):
    record = db.query(models.FinalCustomerPricing).filter(
        models.FinalCustomerPricing.id == pricing_id,
        models.FinalCustomerPricing.customer_id == customer_id,
    ).first()
    if not record:
        raise HTTPException(404, "Final pricing not found")
    if payload.client_version is not None and record.version != payload.client_version:
        raise HTTPException(409, "Record was modified by someone else. Please refresh and try again.")
    data = payload.model_dump(exclude_unset=True, exclude={"client_version"})
    if "customer_destination_id" in data:
        data["customer_destination"] = _resolve_destination_label(db, customer_id, data["customer_destination_id"])
    names = {"actual_hire_amount": "Actual Hire Amount", "accounts_hire_amount": "Hire Amount as per Accounts"}
    changes = []
    for field, label in names.items():
        if field in data:
            old, new = getattr(record, field), data[field]
            if (None if old is None else float(old)) != (None if new in (None, "") else float(new)):
                changes.append(f"{label} {_rs(old)} → {_rs(new)}")
    for field, value in data.items():
        setattr(record, field, value)
    record.version = (record.version or 1) + 1
    if changes:
        _log_final_pricing(db, customer_id, "Final Pricing Edited", record.customer_destination, changes, source, current_user)
    db.commit()
    db.refresh(record)
    emit("customer_updated", {})
    return record


@router.delete("/{customer_id}/final-pricing/{pricing_id}", status_code=204,
               dependencies=[Depends(require_roles(*FINAL_PRICING_ROLES))])
def delete_final_pricing(customer_id: int, pricing_id: int, db: Session = Depends(get_db),
                         current_user: TokenUser = Depends(get_current_user)):
    record = db.query(models.FinalCustomerPricing).filter(
        models.FinalCustomerPricing.id == pricing_id,
        models.FinalCustomerPricing.customer_id == customer_id,
    ).first()
    if not record:
        raise HTTPException(404, "Final pricing not found")
    _log_final_pricing(db, customer_id, "Final Pricing Deleted", record.customer_destination, [
        f"Actual Hire Amount {_rs(record.actual_hire_amount)}",
        f"Hire Amount as per Accounts {_rs(record.accounts_hire_amount)}",
    ], None, current_user)
    db.delete(record)
    db.commit()
    emit("customer_updated", {})
