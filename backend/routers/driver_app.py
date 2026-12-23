"""Driver app (Canaan Captain) login.

Drivers log in with the phone number on their "Our Drivers" record and the
password the office set there. Their token is a separate kind ("driver"):
security.decode_token refuses it, so it never opens an ERP page, and these
routes accept nothing else.

A driver stays logged in while they use the app: each token lasts
DRIVER_TOKEN_DAYS and /driver-app/refresh hands out a fresh one. A login ends
when the driver logs out, is deleted, or the office changes their password
(the token carries a fingerprint of the password it was issued under).
"""
import hashlib
import os
import re
import secrets
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from jose import JWTError, jwt
from pydantic import BaseModel
from sqlalchemy import func, literal
from sqlalchemy.orm import Session, defer

import models
from audit import client_ip, record_audit
from database import get_db
from routers.auth import _check_lockout, _clear_failures, _record_failure, pwd_ctx
from security import ALGORITHM, SECRET_KEY, is_token_revoked, revoke_token

router = APIRouter(prefix="/driver-app", tags=["Driver App"])

DRIVER_TOKEN_DAYS = int(os.getenv("DRIVER_TOKEN_DAYS", "30"))
BAD_LOGIN = "Wrong phone number or password"


# Drivers' uploaded files (photo, Aadhaar, licence: up to 25 MB each) are never
# loaded with the driver; only the route that sends a file reads it.
_NO_FILES = (defer(models.Driver.photo_blob), defer(models.Driver.aadhaar_blob),
             defer(models.Driver.license_blob), defer(models.Driver.photo_url))


def _drivers(db: Session):
    return db.query(models.Driver).options(*_NO_FILES)


# ── Phone numbers ──────────────────────────────────────────────────────────

def phone_key(raw: str | None) -> str | None:
    """The 10-digit mobile number in what was typed: spaces, dashes, +91 and a
    leading 0 are ignored. None when it isn't a 10-digit number."""
    digits = re.sub(r"\D", "", raw or "")
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    return digits if len(digits) == 10 else None


def phones_on_record(contact: str | None) -> set[str]:
    """Every mobile number in a driver's Contact Number field. Some records
    hold two ("98xxxxxxxx, 0461xxxxx") or are typed with spaces inside."""
    found = {k for part in re.split(r"[,/;]|\s{2,}", contact or "") if (k := phone_key(part))}
    whole = phone_key(contact)
    if whole:
        found.add(whole)
    return found


# ── Tokens ─────────────────────────────────────────────────────────────────

def _password_mark(driver: models.Driver) -> str:
    return hashlib.sha256((driver.password_hash or "").encode()).hexdigest()[:12]


def create_driver_token(driver: models.Driver, *, sid: str | None = None, login_at: int | None = None) -> str:
    now = datetime.now(timezone.utc)
    return jwt.encode({
        "kind": "driver",
        "sub": str(driver.id),
        "driver_id": driver.driver_id,
        "name": driver.name,
        "pw": _password_mark(driver),
        "login_at": login_at if login_at is not None else int(now.timestamp()),
        "sid": sid or secrets.token_hex(16),
        "jti": secrets.token_hex(16),
        "iat": now,
        "exp": now + timedelta(days=DRIVER_TOKEN_DAYS),
    }, SECRET_KEY, algorithm=ALGORITHM)


def _expired(detail: str = "Please log in again.") -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


def _claims(request: Request) -> dict:
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        raise _expired()
    try:
        claims = jwt.decode(auth.removeprefix("Bearer ").strip(), SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        raise _expired()
    if claims.get("kind") != "driver":
        raise _expired()
    if any(claims.get(k) and is_token_revoked(claims[k]) for k in ("jti", "sid")):
        raise _expired()
    return claims


def current_driver(request: Request, db: Session = Depends(get_db)) -> models.Driver:
    """The logged-in driver. Checked on every call, so a deleted driver or a
    password changed by the office ends the login at once."""
    claims = _claims(request)
    driver = _drivers(db).filter(models.Driver.id == int(claims["sub"])).first()
    if driver is None or driver.deleted_at is not None:
        raise _expired("This account was removed. Please contact the office.")
    if claims.get("pw") != _password_mark(driver):
        raise _expired("Your password was changed. Please log in again.")
    request.state.driver_claims = claims
    return driver


# ── Routes ─────────────────────────────────────────────────────────────────

class DriverLoginRequest(BaseModel):
    phone: str
    password: str


class DriverOut(BaseModel):
    id: int
    driver_id: str
    name: str
    phone: str | None


class DriverLoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    driver: DriverOut


class DriverTokenResponse(BaseModel):
    access_token: str


def _out(driver: models.Driver, phone: str | None = None) -> DriverOut:
    if phone is None:
        found = sorted(phones_on_record(driver.contact_number))
        phone = found[0] if found else None
    return DriverOut(id=driver.id, driver_id=driver.driver_id, name=driver.name, phone=phone)


@router.post("/login", response_model=DriverLoginResponse)
def driver_login(payload: DriverLoginRequest, request: Request, db: Session = Depends(get_db)):
    phone = phone_key(payload.phone)
    lockout_key = f"driver|{client_ip(request) or 'unknown'}|{phone or payload.phone.strip()}"
    _check_lockout(lockout_key)

    def fail(detail: str):
        _record_failure(lockout_key)
        record_audit("driver_login.failure", outcome="failure", request=request,
                     actor_name=payload.phone.strip()[:100], actor_role="Driver", detail=detail)
        raise HTTPException(status_code=401, detail=BAD_LOGIN)

    if phone is None:
        fail("not a 10-digit phone number")
    rows = (_drivers(db)
            .filter(models.Driver.deleted_at.is_(None), models.Driver.contact_number.isnot(None))
            .all())
    matches = [d for d in rows if phone in phones_on_record(d.contact_number)]
    if not matches:
        fail("no driver has this phone number")
    if len(matches) > 1:
        fail("phone number is on more than one driver: " + ", ".join(d.driver_id for d in matches))
    driver = matches[0]
    if not driver.password_hash or not pwd_ctx.verify(payload.password, driver.password_hash):
        fail(f"wrong password for {driver.driver_id}" if driver.password_hash
             else f"{driver.driver_id} has no password set")

    _clear_failures(lockout_key)
    record_audit("driver_login.success", request=request, actor_name=driver.name,
                 actor_role="Driver", detail=driver.driver_id)
    return DriverLoginResponse(access_token=create_driver_token(driver), driver=_out(driver, phone))


@router.get("/me", response_model=DriverOut)
def driver_me(driver: models.Driver = Depends(current_driver)):
    return _out(driver)


@router.post("/refresh", response_model=DriverTokenResponse)
def driver_refresh(request: Request, driver: models.Driver = Depends(current_driver)):
    """A fresh token for the same login, so a driver who uses the app at least
    once every DRIVER_TOKEN_DAYS never has to log in again."""
    claims = request.state.driver_claims
    return DriverTokenResponse(access_token=create_driver_token(
        driver, sid=claims.get("sid"), login_at=claims.get("login_at")))


@router.post("/logout", status_code=204)
def driver_logout(request: Request, driver: models.Driver = Depends(current_driver)):
    claims = request.state.driver_claims
    for key in ("jti", "sid"):          # sid: every renewed copy of this login ends too
        if claims.get(key):
            revoke_token(claims[key])
    record_audit("driver_logout", request=request, actor_name=driver.name,
                 actor_role="Driver", detail=driver.driver_id)


# ── Current trip ───────────────────────────────────────────────────────────

# A trip on the road; "Assigned" ones haven't started yet.
TRIP_UNDER_WAY = ("Started", "Loaded", "On-Transit", "Reached", "Unloaded")
TRIP_OPEN = ("Assigned", *TRIP_UNDER_WAY)


class DriverTripOut(BaseModel):
    trip_id: str
    status: str
    category: str | None
    origin: str | None
    destination: str | None
    truck: str | None                 # registration number, e.g. TN69 AB 1234
    cargo: str | None                 # IMPORT / EXPORT / EMPTY ...
    container_size: str | None
    containers: list[str]
    scheduled_date: str | None        # YYYY-MM-DD
    approx_km: float | None
    # Assigned trips only: the first day the driver may press Mark as Started
    # (the day before the scheduled date; None = any time). START_DAYS_EARLY.
    start_from: str | None = None
    # Sense check for the typed odometer (not shown as numbers in the app; the
    # Expected KM itself is shown on Complete Trip since 2026-12-20):
    # below km_low or above km_high asks "Is this correct?". See _km_range.
    km_low: int | None = None
    km_high: int | None = None
    # Under way, when the trip's Expected KM is known: an end reading below
    # km_short ran a lot less than expected (km_high: a lot more). ±15%, as the
    # Trip Sheet's own check (user, 2026-12-15).
    km_short: int | None = None
    # Start Trip only (user, 2026-12-15): the truck's last reading, shown under
    # the km box. last_trip is the trip it ended (None: the Our Fleet odometer).
    last_km: int | None = None
    last_trip: str | None = None
    # The driver's Update Expenses payments, added up (₹): shown on the card.
    expenses_total: int = 0
    # Start Trip only: the Driver Advance the office entered (₹), shown under
    # the Received Advance box (user, 2026-12-20). None = not entered.
    office_advance: int | None = None
    # Complete Trip only (a trip under way): the advance he typed on Start Trip
    # (₹), shown under the confirm box (user, 2026-12-20). None = not typed.
    start_advance: int | None = None
    # Complete Trip only: the km he typed on Start Trip, shown under the km box
    # (user, 2026-12-20). None = he gave only a photo, or the office started it.
    start_km: int | None = None
    # Complete Trip only: the Expected KM (the Trip Sheet's own working-out from
    # Approx KM), shown with the reading the trip should end near (user's
    # choice, 2026-12-20). None = not known for sure.
    expected_km: int | None = None
    # Otherwise no customer and no money (batta, rates): the user's choice
    # (2026-12-15). The app only views trips.


class DriverCurrentTripOut(BaseModel):
    trip: DriverTripOut | None
    more_open: int                    # other open trips after this one


def _trip_out(db: Session, t: models.Trip) -> DriverTripOut:
    truck = (db.query(models.Truck.registration_number)
             .filter(models.Truck.truck_id == t.vehicle_id).scalar()) if t.vehicle_id else None
    day = t.scheduled_date             # shown as "Scheduled Trip Date": never the assigned date
    km_range = _km_range(db, t)
    return DriverTripOut(
        trip_id=t.trip_id, status=t.status, category=t.trip_category,
        origin=t.origin, destination=t.destination, truck=truck or t.vehicle_id,
        cargo=t.cargo_classification,
        container_size=t.container_specification,
        containers=[c for c in (t.container_number, t.container_number_1, t.container_number_2) if c],
        scheduled_date=day.isoformat() if day else None,
        approx_km=float(t.approx_km) if t.approx_km is not None else None,
        start_from=(_start_from(t).isoformat() if t.status == "Assigned" and _start_from(t) else None),
        **dict(zip(("km_low", "km_high", "km_short"), km_range[:3])),
        start_km=km_range[0] if km_range[3] == "start" else None,
        expected_km=(round(exp) if t.status in TRIP_UNDER_WAY and (exp := _expected_km(db, t)) else None),
        **(dict(zip(("last_km", "last_trip"), _last_reading(db, t))) if t.status == "Assigned" else {}),
        office_advance=(int(round(t.driver_advance)) if t.status == "Assigned" and t.driver_advance is not None
                        else None),
        start_advance=(int(round(t.driver_received_advance))
                       if t.status in TRIP_UNDER_WAY and t.driver_received_advance is not None else None),
        expenses_total=int(db.query(func.coalesce(func.sum(models.TripDriverExpense.amount), 0))
                           .filter(models.TripDriverExpense.trip_id == t.id,
                                   models.TripDriverExpense.removed_at.is_(None)).scalar() or 0),
    )


def _last_reading(db: Session, t: models.Trip) -> tuple[int | None, str | None]:
    """The truck's last odometer before this trip: the End KM on its latest trip
    sheet; a trip completed in the app but not yet on a sheet gives the driver's
    end reading; none at all gives the Our Fleet odometer (trip None)."""
    import trip_km
    if not t.vehicle_id:
        return None, None
    day = trip_km.trip_day(t)
    found: dict[int, tuple] = {}
    R, T = models.TripDriverReading, models.Trip
    for r, trip in (db.query(R, T).join(T, T.id == R.trip_id)
                    .filter(T.vehicle_id == t.vehicle_id, T.id != t.id, T.deleted_at.is_(None),
                            T.status == "Completed", T.driver_completed_at.isnot(None),
                            R.kind == "end", R.km.isnot(None))
                    .order_by(R.created_at, R.id).all()):
        found[trip.id] = (trip_km.trip_day(trip), r.km, trip.trip_id)
    for row in trip_km.truck_sheets(db, t.vehicle_id, exclude_trip_id=t.id):
        if row["end_km"] > 0:
            found[row["trip_db_id"]] = (row["date"], row["end_km"], row["trip_code"])   # the sheet wins
    before = [v for v in found.values() if not (day and v[0] and v[0] > day)]
    if before:
        _, km, code = max(before, key=lambda v: (v[0] or datetime.min.date(), v[1]))
        return int(km), code
    odo = db.query(models.Truck.odometer).filter(models.Truck.truck_id == t.vehicle_id).scalar()
    return (int(odo), None) if odo and int(odo) > 0 else (None, None)


# A typed reading more than this above the last one is likely a typo (an extra
# digit). For the end of a trip the trip's own km counts too (user, 2026-12-15).
KM_JUMP = 2000


def _expected_km(db: Session, t: models.Trip) -> float | None:
    """The km this trip should run, as the Trip Sheet works it out (trip_km),
    but never asking Geoapify from the app (no credits), and for an Import trip
    in a journey only its own leg (the driver completes this trip, not the whole
    journey). None when unknown or not sure."""
    import trip_km
    try:
        if trip_km.takes_return(t.trip_category):
            base = trip_km._one_way_km(db, t, allow_geo=False)
            return float(base["km"]) if base and base.get("sure") else None
        e = trip_km.expected_km(db, t, allow_geo=False)
        return float(e["km"]) if e and not e.get("pending") and e.get("sure") and e.get("km") else None
    except Exception:
        return None


def _km_range(db: Session, t: models.Trip) -> tuple[int | None, int | None, int | None, str | None]:
    """(low, high, short, what low is) for a typed odometer.
    Starting: from the truck's odometer in Our Fleet (as the ERP's Trip Sheet
    checks Start KM) to KM_JUMP above it. Under way: never below the start
    reading; with an Expected KM, between start + 85% and start + 115% of it
    (EXPECTED_TOLERANCE, the Trip Sheet's own limit)."""
    import trip_km
    if t.status in TRIP_UNDER_WAY and t.driver_started_at is not None:
        R = models.TripDriverReading
        start = (db.query(R.km).filter(R.trip_id == t.id, R.kind == "start", R.km.isnot(None))
                 .order_by(R.created_at.desc(), R.id.desc()).limit(1).scalar())
        if start is not None:
            exp = _expected_km(db, t)
            if not exp:
                return start, None, None, "start"
            tol = trip_km.EXPECTED_TOLERANCE
            return start, round(start + exp * (1 + tol)), round(start + exp * (1 - tol)), "start"
    if t.status == "Assigned":
        last, _ = _last_reading(db, t)       # the same number the app shows under the km box
        return (last, last + KM_JUMP, None, "truck") if last else (None, None, None, None)
    odo = (db.query(models.Truck.odometer).filter(models.Truck.truck_id == t.vehicle_id).scalar()
           if t.vehicle_id else None)
    if not odo or int(odo) <= 0:
        return None, None, None, None
    return int(odo), None, None, "truck"   # under way with no typed start: only "not below"


def _km_check(db: Session, t: models.Trip, reading: int | None) -> tuple[str | None, int | None]:
    """("low" | "high" | None, the reading it was checked against) for the
    Trip Sheet's note. Under way, the Expected KM range is the Trip Sheet's own
    ±15% check, so it isn't noted twice: only "below" counts there."""
    low, high, _, _ = _km_range(db, t)
    if reading is None or low is None:
        return None, None
    if reading < low:
        return "low", low
    if t.status == "Assigned" and high is not None and reading > high:
        return "high", low
    return None, None


# A driver may start a trip from the day before its Scheduled Trip Date (trucks
# often leave the night before). User's rule, 2026-12-15.
START_DAYS_EARLY = 1


def _start_from(t: models.Trip):
    return t.scheduled_date - timedelta(days=START_DAYS_EARLY) if t.scheduled_date else None


def open_trips_in_order(db: Session, driver: models.Driver) -> list[models.Trip]:
    """The driver's open trips, the current one first: one under way (the
    oldest), otherwise the next Assigned trip (earliest date first)."""
    trips = (db.query(models.Trip)
             .filter(models.Trip.driver_id == driver.driver_id,
                     models.Trip.status.in_(TRIP_OPEN),
                     models.Trip.deleted_at.is_(None))
             .all())

    def order(t: models.Trip):
        day = t.scheduled_date or t.assigned_date
        return (t.status == "Assigned", day is None, day or datetime.min.date(), t.id)

    return sorted(trips, key=order)


@router.get("/current-trip", response_model=DriverCurrentTripOut)
def driver_current_trip(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The driver's trip now (see open_trips_in_order). Read-only."""
    open_trips = open_trips_in_order(db, driver)
    if not open_trips:
        return DriverCurrentTripOut(trip=None, more_open=0)
    return DriverCurrentTripOut(trip=_trip_out(db, open_trips[0]), more_open=len(open_trips) - 1)


# ── My Documents ───────────────────────────────────────────────────────────

class DriverDocFile(BaseModel):
    uploaded: bool
    file_name: str | None


class DriverDocumentsOut(BaseModel):
    licence_number: str | None
    licence_expiry: str | None        # YYYY-MM-DD
    licence_file: DriverDocFile
    aadhaar_number: str | None
    aadhaar_file: DriverDocFile
    pan_number: str | None
    esi_number: str | None
    form_11: str | None               # Yes / No
    agreement_signed: str | None      # Yes / No


# The two files a driver can open: app name -> (column, file-name column, files.py field).
_DOC_FILES = {
    "licence": ("license_blob", "license_file_name", "license"),
    "aadhaar": ("aadhaar_blob", "aadhaar_file_name", "aadhaar"),
}


@router.get("/my-documents", response_model=DriverDocumentsOut)
def driver_documents(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The logged-in driver's own documents, as saved in Our Drivers (bank
    details left out). Whether each file is uploaded is checked by its size,
    so the files themselves aren't read here."""
    sizes = (db.query(func.length(models.Driver.license_blob), func.length(models.Driver.aadhaar_blob))
             .filter(models.Driver.id == driver.id).one())

    def blank(v):
        return (v or "").strip() or None

    return DriverDocumentsOut(
        licence_number=blank(driver.license_number),
        licence_expiry=driver.license_expiry_date.isoformat() if driver.license_expiry_date else None,
        licence_file=DriverDocFile(uploaded=bool(sizes[0]), file_name=driver.license_file_name if sizes[0] else None),
        aadhaar_number=blank(driver.aadhaar_number),
        aadhaar_file=DriverDocFile(uploaded=bool(sizes[1]), file_name=driver.aadhaar_file_name if sizes[1] else None),
        pan_number=blank(driver.pan_number),
        esi_number=blank(driver.esi_number),
        form_11=driver.form_11,
        agreement_signed=driver.agreement_signed,
    )


@router.get("/my-photo")
def driver_photo(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The driver's own photo from Our Drivers, for the app's profile picture.
    404 when none is uploaded (the app then shows a drawn placeholder)."""
    from fastapi import Response
    from routers.files import _sniff_mime

    data = db.query(models.Driver.photo_blob).filter(models.Driver.id == driver.id).scalar()
    mime = _sniff_mime(data) if data else None
    if not mime or not mime.startswith("image/"):
        raise HTTPException(404, "No photo uploaded yet.")
    return Response(content=data, media_type=mime, headers={"X-Content-Type-Options": "nosniff",
                                                            "Cache-Control": "no-store"})


@router.get("/my-documents/{doc}")
def driver_document_file(doc: str, request: Request, driver: models.Driver = Depends(current_driver),
                         db: Session = Depends(get_db)):
    """One of the driver's own uploaded files (licence / aadhaar). Every opening
    is written to the audit log, like the ERP's own identity-file downloads."""
    from fastapi import Response
    from routers.files import _sniff_mime

    if doc not in _DOC_FILES:
        raise HTTPException(404, "No such document")
    col, name_col, field = _DOC_FILES[doc]
    data = db.query(getattr(models.Driver, col)).filter(models.Driver.id == driver.id).scalar()
    if not data:
        raise HTTPException(404, "No file uploaded yet. Ask the office to upload it in Our Drivers.")
    mime = _sniff_mime(data)
    if mime is None:                    # only images and PDFs are ever sent
        raise HTTPException(415, "This file can't be shown in the app. Ask the office for a copy.")
    record_audit("file.download", request=request, actor_name=driver.name, actor_role="Driver",
                 resource=f"drivers/{driver.id}/{field}", detail=f"driver app ({driver.driver_id})")
    ext = {"application/pdf": "pdf", "image/png": "png", "image/webp": "webp", "image/gif": "gif"}.get(mime, "jpg")
    return Response(content=data, media_type=mime, headers={
        "Content-Disposition": f'inline; filename="{doc}.{ext}"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    })


# ── Truck Documents ────────────────────────────────────────────────────────

# The truck's documents in the order the app lists them:
# key -> (name, number column or None, file column, file-name column).
# No dates: the user asked for nothing about expiry on this page (2026-12-14).
TRUCK_DOCS = {
    "rc":              ("RC", None, "rc_document_blob", "rc_document_url"),
    "fc":              ("FC", None, "fc_document_blob", "fc_document_file_name"),
    "road_tax":        ("Road Tax", "road_tax_number", "road_tax_document_blob", "road_tax_document_file_name"),
    "insurance":       ("Insurance", None, "insurance_document_proof_blob", "insurance_document_proof_file_name"),
    "national_permit": ("National Permit", "national_permit_number", "national_permit_proof_blob",
                        "national_permit_proof_file_name"),
    "local_permit":    ("Local Permit", "local_permit_number", "local_permit_proof_blob",
                        "local_permit_proof_file_name"),
    "pollution_cert":  ("PUC (Pollution)", "pollution_certificate_number", "pollution_certificate_blob",
                        "pollution_certificate_proof_file_name"),
}


class TruckDocOut(BaseModel):
    key: str
    name: str
    number: str | None
    uploaded: bool
    not_applicable: bool              # marked Not Applicable for this truck by Admin


class TruckDocumentsOut(BaseModel):
    truck: str | None                 # registration number; None = no truck
    truck_id: str | None
    source: str | None                # "trip" (current trip's truck) or "assigned"
    trip_id: str | None
    documents: list[TruckDocOut]


def driver_truck(db: Session, driver: models.Driver) -> tuple[models.Truck | None, str | None, str | None]:
    """The truck whose papers the driver needs: the current trip's truck, else
    their assigned truck. -> (truck, "trip" | "assigned", trip id)."""
    from sqlalchemy.orm import load_only
    light = load_only(models.Truck.id, models.Truck.truck_id, models.Truck.registration_number,
                      models.Truck.docs_not_applicable, *[getattr(models.Truck, n) for _, n, _, _ in TRUCK_DOCS.values() if n])

    def find(truck_id: str | None):
        if not truck_id:
            return None
        return (db.query(models.Truck).options(light)
                .filter(models.Truck.truck_id == truck_id, models.Truck.deleted_at.is_(None)).first())

    trips = open_trips_in_order(db, driver)
    if trips and (truck := find(trips[0].vehicle_id)):
        return truck, "trip", trips[0].trip_id
    assigned = (db.query(models.DriverAssignment.vehicle_id)
                .filter(models.DriverAssignment.driver_id == driver.driver_id).scalar())
    if truck := find(assigned):
        return truck, "assigned", None
    return None, None, None


@router.get("/truck-documents", response_model=TruckDocumentsOut)
def driver_truck_documents(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The documents of the driver's truck (see driver_truck): name, number,
    whether a file is uploaded. No dates or expenses. Read-only."""
    truck, source, trip_id = driver_truck(db, driver)
    if truck is None:
        return TruckDocumentsOut(truck=None, truck_id=None, source=None, trip_id=None, documents=[])
    sizes = (db.query(*[func.length(getattr(models.Truck, f)) for _, _, f, _ in TRUCK_DOCS.values()])
             .filter(models.Truck.id == truck.id).one())
    docs = []
    for (key, (name, number_col, _, _)), size in zip(TRUCK_DOCS.items(), sizes):
        number = (getattr(truck, number_col) or "").strip() if number_col else ""
        docs.append(TruckDocOut(key=key, name=name, number=number or None, uploaded=bool(size),
                                not_applicable=truck.doc_not_applicable(key)))
    return TruckDocumentsOut(truck=truck.registration_number, truck_id=truck.truck_id, source=source,
                             trip_id=trip_id, documents=docs)


@router.get("/truck-documents/{doc}")
def driver_truck_document_file(doc: str, request: Request, driver: models.Driver = Depends(current_driver),
                               db: Session = Depends(get_db)):
    """One uploaded file of the driver's truck. Audit-logged like the ERP's own
    compliance-document downloads."""
    from fastapi import Response
    from routers.files import _sniff_mime

    if doc not in TRUCK_DOCS:
        raise HTTPException(404, "No such document")
    truck, _, _ = driver_truck(db, driver)
    if truck is None:
        raise HTTPException(404, "No truck assigned to you yet.")
    data = db.query(getattr(models.Truck, TRUCK_DOCS[doc][2])).filter(models.Truck.id == truck.id).scalar()
    if not data:
        raise HTTPException(404, "No file uploaded yet. Ask the office to upload it in Our Fleet.")
    mime = _sniff_mime(data)
    if mime is None:
        raise HTTPException(415, "This file can't be shown in the app. Ask the office for a copy.")
    record_audit("file.download", request=request, actor_name=driver.name, actor_role="Driver",
                 resource=f"trucks/{truck.id}/{doc}", detail=f"driver app ({driver.driver_id})")
    ext = {"application/pdf": "pdf", "image/png": "png", "image/webp": "webp", "image/gif": "gif"}.get(mime, "jpg")
    return Response(content=data, media_type=mime, headers={
        "Content-Disposition": f'inline; filename="{doc}.{ext}"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    })


# ── Attendance (month view) ────────────────────────────────────────────────
# The office's marks from Driver Attendance, read-only (2026-12-14): status per
# day only. No remarks (may be internal notes), no batta or advance amounts.
# Any past month can be opened; not future ones.

class DriverAttendanceDayOut(BaseModel):
    date: date
    status: str


class DriverHolidayOut(BaseModel):
    date: date
    name: str


class DriverAttendanceMonthOut(BaseModel):
    month: str                         # "2026-12"
    days: list[DriverAttendanceDayOut]
    holidays: list[DriverHolidayOut]
    counts: dict[str, int]             # status -> days, "Not Marked" left out


@router.get("/attendance", response_model=DriverAttendanceMonthOut)
def driver_attendance_month(month: str | None = None, driver: models.Driver = Depends(current_driver),
                            db: Session = Depends(get_db)):
    """The driver's own attendance for one month (default: this month, India time)."""
    import calendar
    from activity_tracker import today_ist

    today = today_ist()
    if month is None:
        year, mon = today.year, today.month
    else:
        m = re.fullmatch(r"(\d{4})-(\d{2})", month)
        if not m or not 1 <= int(m.group(2)) <= 12:
            raise HTTPException(422, "Month must look like 2026-12.")
        year, mon = int(m.group(1)), int(m.group(2))
    if (year, mon) > (today.year, today.month):
        raise HTTPException(422, "That month hasn't started yet.")

    first = date(year, mon, 1)
    last = date(year, mon, calendar.monthrange(year, mon)[1])
    A = models.DriverAttendance
    rows = (db.query(A.date, A.status)
            .filter(A.driver_id == driver.driver_id, A.date >= first, A.date <= last)
            .order_by(A.date, A.id).all())
    by_day: dict[date, str] = {}
    for d, status in rows:              # one per day; the latest row wins if there are two
        by_day[d] = status
    days = [DriverAttendanceDayOut(date=d, status=s) for d, s in sorted(by_day.items()) if s != "Not Marked"]
    counts: dict[str, int] = {}
    for day in days:
        counts[day.status] = counts.get(day.status, 0) + 1
    H = models.Holiday
    holidays = [DriverHolidayOut(date=d, name=n) for d, n in
                db.query(H.date, H.name).filter(H.date >= first, H.date <= last).order_by(H.date).all()]
    return DriverAttendanceMonthOut(month=f"{year:04d}-{mon:02d}", days=days, holidays=holidays, counts=counts)


# ── Attendance (today, from the Dashboard card) ────────────────────────────
# The driver marks today On Trip, On Halt, On Workshop or Leave and it lands
# straight on the ERP's Driver Attendance (user, 2026-12-21). On Halt only while
# a trip is under way, and it adds 1 to that trip's driver_halt_days (shown on
# Close Trip). The selfie and location stay on the phone. A day the office has
# already marked is the office's: the driver can't change it.

DRIVER_MARKS = ("On Trip", "On Halt", "On Workshop", "Leave")


class DriverTodayOut(BaseModel):
    date: date
    status: str                        # "Not Marked" when there's no record
    check_in_time: str | None          # "HH:MM", India time
    marked_at: datetime | None
    trip_under_way: bool = False       # On Halt can be picked only then
    # The driver marked it in the app and the office changed it afterwards.
    changed_by_office: bool = False
    # The selfie sent with today's mark is on the server (GET .../today/photo),
    # with where he was, so the card shows it whatever the status is now.
    has_photo: bool = False
    latitude: float | None = None
    longitude: float | None = None
    accuracy_m: int | None = None


class DriverMarkIn(BaseModel):
    status: str


def _today_row(db: Session, driver: models.Driver, day: date):
    A = models.DriverAttendance
    return (db.query(A).filter(A.driver_id == driver.driver_id, A.date == day)
            .order_by(A.id.desc()).first())


def _trip_under_way(db: Session, driver: models.Driver):
    T = models.Trip
    return (db.query(T).filter(T.driver_id == driver.driver_id, T.deleted_at.is_(None), T.status.in_(TRIP_UNDER_WAY))
            .order_by(T.id.desc()).first())


APP_ROLE = "Driver (app)"


def _today_photo(db: Session, driver: models.Driver, day: date):
    """The newest selfie the driver sent for [day], without the picture itself."""
    P = models.DriverAttendancePhoto
    return (db.query(P).filter(P.driver_id == driver.driver_id, P.date == day)
            .order_by(P.created_at.desc(), P.id.desc()).first())


def _changed_by_office(db: Session, driver: models.Driver, day: date) -> bool:
    """He marked [day] in the app, and the last mark since is the office's."""
    E = models.DriverAttendanceEditEvent
    marks = (db.query(E.actor_role).filter(E.driver_id == driver.driver_id, E.date == day,
                                           E.event.in_(("Attendance Marked", "Attendance Updated")))
             .order_by(E.created_at.asc(), E.id.asc()).all())
    roles = [r for (r,) in marks]
    return APP_ROLE in roles and roles[-1] != APP_ROLE


def _today_out(db: Session, driver: models.Driver, day: date, row, under_way: bool) -> DriverTodayOut:
    photo = _today_photo(db, driver, day)
    extra = dict(
        trip_under_way=under_way,
        changed_by_office=_changed_by_office(db, driver, day),
        has_photo=photo is not None,
        latitude=float(photo.latitude) if photo is not None and photo.latitude is not None else None,
        longitude=float(photo.longitude) if photo is not None and photo.longitude is not None else None,
        accuracy_m=photo.accuracy_m if photo is not None else None,
    )
    if row is None or row.status == "Not Marked":
        return DriverTodayOut(date=day, status="Not Marked", check_in_time=None, marked_at=None, **extra)
    return DriverTodayOut(date=day, status=row.status, check_in_time=row.check_in_time, marked_at=row.marked_at,
                          **extra)


@router.get("/attendance/today", response_model=DriverTodayOut)
def driver_attendance_today(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """Today's mark (India time), whoever made it."""
    from activity_tracker import today_ist
    day = today_ist()
    return _today_out(db, driver, day, _today_row(db, driver, day), _trip_under_way(db, driver) is not None)


@router.get("/attendance/today/photo")
def driver_attendance_today_photo(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The selfie he sent with today's mark, for the Attendance card."""
    from fastapi import Response
    from activity_tracker import today_ist
    from routers.files import _sniff_mime

    P = models.DriverAttendancePhoto
    data = (db.query(P.photo).filter(P.driver_id == driver.driver_id, P.date == today_ist())
            .order_by(P.created_at.desc(), P.id.desc()).limit(1).scalar())
    if not data:
        raise HTTPException(404, "No photo for today.")
    return Response(content=data, media_type=_sniff_mime(data) or "image/jpeg", headers={
        "Content-Disposition": 'inline; filename="selfie.jpg"',
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    })


def _coordinate(raw: str | None, limit: float) -> float | None:
    """A latitude/longitude from the app; None when missing or not a number in range."""
    try:
        value = float((raw or "").strip())
    except ValueError:
        return None
    return round(value, 6) if -limit <= value <= limit else None


@router.post("/attendance/today", response_model=DriverTodayOut, status_code=201)
def driver_attendance_mark(status: str = Form(...), photo: UploadFile | None = File(None),
                           latitude: str | None = Form(None), longitude: str | None = Form(None),
                           accuracy: str | None = Form(None),
                           driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """Mark today. Vehicle type for On Trip comes from the trip under way, if
    any; the On Workshop advance is left for the office to fill. The selfie
    and location from I'm Present are kept as the day's Proof (2026-12-21)."""
    from zoneinfo import ZoneInfo
    from activity_tracker import today_ist
    from websocket_manager import emit

    payload = DriverMarkIn(status=status)
    if payload.status not in DRIVER_MARKS:
        raise HTTPException(422, "Pick On Trip, On Halt, On Workshop or Leave.")
    selfie = _picture(photo, "selfie") if payload.status != "Leave" else None
    day = today_ist()
    from attendance_start import before_start_message
    if why := before_start_message(driver, day):
        raise HTTPException(409, why)
    row = _today_row(db, driver, day)
    if row is not None and row.status != "Not Marked":
        raise HTTPException(409, f"Today is already marked {row.status}. Please talk to the office to change it.")

    trip = _trip_under_way(db, driver)
    if payload.status == "On Halt":
        if trip is None:
            raise HTTPException(422, "On Halt is only for a trip under way.")
        trip.driver_halt_days = (trip.driver_halt_days or 0) + 1
    vehicle = trip.container_specification if trip is not None and payload.status in ("On Trip", "On Halt") else None
    now = datetime.now(timezone.utc)
    clock = now.astimezone(ZoneInfo("Asia/Kolkata")).strftime("%H:%M")
    event = "Attendance Updated" if row is not None else "Attendance Marked"
    if row is None:
        row = models.DriverAttendance(driver_id=driver.driver_id, date=day)
        db.add(row)
    row.status = payload.status
    row.check_in_time = clock
    row.marked_at = now
    row.container_specification = vehicle
    row.workshop_advance = None
    db.add(models.DriverAttendanceEditEvent(
        driver_id=driver.driver_id, driver_name=driver.name, date=day,
        event=event, actor_name=driver.name, actor_role=APP_ROLE,
    ))
    if selfie is not None:
        lat, lng = _coordinate(latitude, 90), _coordinate(longitude, 180)
        if lat is None or lng is None:
            lat = lng = None
        acc = _coordinate(accuracy, 100_000)
        db.add(models.DriverAttendancePhoto(
            driver_id=driver.driver_id, date=day, status=payload.status, photo=selfie,
            photo_size=len(selfie), latitude=lat, longitude=lng,
            accuracy_m=int(acc) if acc is not None and acc >= 0 else None,
        ))
    db.commit()
    db.refresh(row)
    emit("attendance_updated", {})
    if payload.status == "On Halt":
        emit("trip_updated", {"id": trip.id})
    return _today_out(db, driver, day, row, trip is not None)


# ── Trips tab ──────────────────────────────────────────────────────────────
# View only (2026-12-15): the driver's own trips, no customer, no money.

TRIPS_PAGE = 20


class DriverTripRowOut(BaseModel):
    trip_id: str
    status: str
    origin: str | None
    destination: str | None
    truck: str | None
    date: str | None                  # scheduled date, else assigned, else booking date
    expenses_total: int = 0           # the driver's Update Expenses payments, added up


class DriverTripsOut(BaseModel):
    open: list[DriverTripRowOut]      # current + upcoming, current first (first page only)
    past: list[DriverTripRowOut]      # Completed / Cancelled, newest first
    has_more: bool


def _trip_day(t: models.Trip):
    return t.scheduled_date or t.assigned_date or t.booking_created_date


def _trip_rows(db: Session, trips: list[models.Trip]) -> list[DriverTripRowOut]:
    ids = {t.vehicle_id for t in trips if t.vehicle_id}
    regs = dict(db.query(models.Truck.truck_id, models.Truck.registration_number)
                .filter(models.Truck.truck_id.in_(ids)).all()) if ids else {}
    E = models.TripDriverExpense
    spent = dict(db.query(E.trip_id, func.sum(E.amount))
                 .filter(E.trip_id.in_([t.id for t in trips]), E.removed_at.is_(None))
                 .group_by(E.trip_id).all()) if trips else {}
    out = []
    for t in trips:
        day = _trip_day(t)
        out.append(DriverTripRowOut(trip_id=t.trip_id, status=t.status, origin=t.origin, destination=t.destination,
                                    truck=regs.get(t.vehicle_id) or t.vehicle_id,
                                    date=day.isoformat() if day else None,
                                    expenses_total=int(spent.get(t.id) or 0)))
    return out


@router.get("/trips", response_model=DriverTripsOut)
def driver_trips(offset: int = 0, driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The driver's trips: open ones (first page only) and past ones, newest
    first, TRIPS_PAGE at a time (offset = how many past trips are already shown)."""
    from sqlalchemy import case, desc

    offset = max(offset, 0)
    T = models.Trip
    day = func.coalesce(T.scheduled_date, T.assigned_date, T.booking_created_date)
    past = (db.query(T)
            .filter(T.driver_id == driver.driver_id, T.deleted_at.is_(None), ~T.status.in_(TRIP_OPEN))
            .order_by(case((day.is_(None), 1), else_=0), desc(day), desc(T.id))
            .offset(offset).limit(TRIPS_PAGE + 1).all())
    open_rows = _trip_rows(db, open_trips_in_order(db, driver)) if offset == 0 else []
    return DriverTripsOut(open=open_rows, past=_trip_rows(db, past[:TRIPS_PAGE]), has_more=len(past) > TRIPS_PAGE)


@router.get("/trips/{trip_id}", response_model=DriverTripOut)
def driver_trip(trip_id: str, driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """One of the driver's own trips. Someone else's looks exactly like a missing one."""
    t = (db.query(models.Trip)
         .filter(models.Trip.trip_id == trip_id, models.Trip.driver_id == driver.driver_id,
                 models.Trip.deleted_at.is_(None)).first())
    if t is None:
        raise HTTPException(404, "Trip not found")
    return _trip_out(db, t)


# ── Mark as Started ────────────────────────────────────────────────────────
# The driver presses the same "Mark as Started" the office has on Assign Trips:
# Assigned -> Started. Recorded in the trip's Edit History and in
# trips.driver_started_at (a small note on Assign Trips). No bell alert. The
# driver gives the odometer (typed km and/or photo), shown on the Trip Sheet.
# Only the office can undo it.

START_PHOTO_MAX = 10 * 1024 * 1024
ODOMETER_MAX = 9_999_999


def _picture(upload: UploadFile | None, what: str) -> bytes | None:
    """A photo from the app: at most START_PHOTO_MAX, JPEG/PNG/WebP. None if not sent."""
    from routers.files import _sniff_mime

    if upload is None:
        return None
    data = upload.file.read(START_PHOTO_MAX + 1)
    if len(data) > START_PHOTO_MAX:
        raise HTTPException(413, "The photo is too big. Please take it again.")
    if not data:
        return None
    if _sniff_mime(data) not in ("image/jpeg", "image/png", "image/webp"):
        raise HTTPException(415, f"The {what} photo must be a picture.")
    return data


def _odometer(km: str | None, photo: UploadFile | None) -> tuple[int | None, bytes | None]:
    """The odometer: typed km and/or a photo; at least one is needed."""
    reading: int | None = None
    if km is not None and km.strip():
        if not km.strip().isdigit() or not 0 < int(km.strip()) <= ODOMETER_MAX:
            raise HTTPException(422, "The odometer reading must be whole km, more than 0.")
        reading = int(km.strip())
    data = _picture(photo, "odometer")
    if reading is None and data is None:
        raise HTTPException(422, "Take a photo of the odometer, or type the reading.")
    return reading, data


ADVANCE_MAX = 999_999   # ₹: a received advance above this is a typo


def _received_advance(raw: str | None) -> int:
    """Start Trip's "Received Advance": whole rupees, 0 when he got nothing.
    Required (user, 2026-12-20)."""
    text = (raw or "").strip()
    if not text:
        raise HTTPException(422, "Type the advance you received. Type 0 if you got nothing.")
    if not text.isdigit() or int(text) > ADVANCE_MAX:
        raise HTTPException(422, "The received advance must be whole rupees.")
    return int(text)


@router.post("/trips/{trip_id}/start", response_model=DriverTripOut)
def driver_trip_start(trip_id: str, km: str | None = Form(None), photo: UploadFile | None = File(None),
                      received_advance: str | None = Form(None),
                      driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """Needs the odometer at the start: a typed km, a photo, or both
    (2026-12-15). Both are kept in trip_driver_readings for the Trip Sheet.
    Also the advance the driver received (₹, required; 2026-12-20)."""
    from activity_tracker import today_ist
    from websocket_manager import emit

    T = models.Trip
    t = (db.query(T).filter(T.trip_id == trip_id, T.driver_id == driver.driver_id, T.deleted_at.is_(None))
         .with_for_update().first())
    if t is None:
        raise HTTPException(404, "Trip not found")
    if t.status != "Assigned":
        raise HTTPException(409, f"This trip is already {t.status.lower()}.")
    start_from = _start_from(t)
    if start_from and today_ist() < start_from:
        raise HTTPException(409, f"You can start this trip from {start_from.day} {start_from.strftime('%b')}.")
    busy = (db.query(T.trip_id)
            .filter(T.driver_id == driver.driver_id, T.id != t.id, T.status.in_(TRIP_UNDER_WAY),
                    T.deleted_at.is_(None)).first())
    if busy:
        raise HTTPException(409, f"Finish {busy[0]} first. Only one trip can be under way at a time.")

    reading, data = _odometer(km, photo)
    advance = _received_advance(received_advance)
    km_check, ref_km = _km_check(db, t, reading)   # the app already asked "Is this correct?"

    t.status = "Started"
    t.driver_started_at = datetime.now(timezone.utc).replace(tzinfo=None)
    t.driver_received_advance = advance
    db.add(models.TripEditEvent(
        trip_id=t.id, event="Trip Updated", actor_name=driver.name, actor_role="Driver",
        remark="Trip started from the driver app",
        changes=[{"field": "status", "old": "Assigned", "new": "Started"},
                 {"field": "driver_received_advance", "old": None, "new": advance}],
    ))
    db.add(models.TripDriverReading(
        trip_id=t.id, kind="start", km=reading, photo=data, photo_size=len(data) if data else None,
        km_check=km_check, ref_km=ref_km, driver_id=driver.driver_id, driver_name=driver.name,
    ))
    db.commit()
    db.refresh(t)
    emit("trip_updated", {"trip_id": t.trip_id, "id": t.id, "status": "Started"})
    return _trip_out(db, t)


# ── Mark as Trip Completed ─────────────────────────────────────────────────
# A trip under way -> Completed (user, 2026-12-15). Needs the odometer at the
# end (typed km and/or photo, like the start) and a photo of the Trip Sheet.
# Both are shown to the office on the Trip Sheet; expenses lock.

@router.post("/trips/{trip_id}/complete", response_model=DriverTripOut)
def driver_trip_complete(trip_id: str, km: str | None = Form(None), photo: UploadFile | None = File(None),
                         sheet: UploadFile | None = File(None), received_advance: str | None = Form(None),
                         driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The end odometer, a Trip Sheet photo, and the advance he received
    confirmed again (₹, required; user 2026-12-20)."""
    from websocket_manager import emit

    T = models.Trip
    t = (db.query(T).filter(T.trip_id == trip_id, T.driver_id == driver.driver_id, T.deleted_at.is_(None))
         .with_for_update().first())
    if t is None:
        raise HTTPException(404, "Trip not found")
    if t.status not in TRIP_UNDER_WAY:
        raise HTTPException(409, "Only a trip under way can be completed." if t.status == "Assigned"
                            else f"This trip is already {t.status.lower()}.")
    reading, data = _odometer(km, photo)
    sheet_data = _picture(sheet, "Trip Sheet")
    if sheet_data is None:
        raise HTTPException(422, "Take a photo of the Trip Sheet.")
    km_check, ref_km = _km_check(db, t, reading)
    if km_check == "low":
        # No number in the message: the driver should read the meter, not adjust a figure.
        than = "the start reading" if _km_range(db, t)[3] == "start" else "the truck's last reading"
        raise HTTPException(422, f"The end reading can't be less than {than}. Look at the meter again.")
    advance = _received_advance(received_advance)

    old = t.status
    t.status = "Completed"
    t.driver_completed_at = datetime.now(timezone.utc).replace(tzinfo=None)
    t.driver_end_advance = advance
    db.add(models.TripEditEvent(
        trip_id=t.id, event="Trip Updated", actor_name=driver.name, actor_role="Driver",
        remark="Trip completed from the driver app",
        changes=[{"field": "status", "old": old, "new": "Completed"},
                 {"field": "driver_end_advance", "old": None, "new": advance}],
    ))
    db.add(models.TripDriverReading(
        trip_id=t.id, kind="end", km=reading, photo=data, photo_size=len(data) if data else None,
        km_check=km_check, ref_km=ref_km, driver_id=driver.driver_id, driver_name=driver.name,
    ))
    db.add(models.TripDriverReading(
        trip_id=t.id, kind="sheet", photo=sheet_data, photo_size=len(sheet_data),
        driver_id=driver.driver_id, driver_name=driver.name,
    ))
    db.commit()
    db.refresh(t)
    emit("trip_updated", {"trip_id": t.trip_id, "id": t.id, "status": "Completed"})
    return _trip_out(db, t)


# ── Update Expenses ────────────────────────────────────────────────────────
# While a trip is Started the driver records each payment on its own (one
# expense, one amount); the app shows the total per expense, so drivers never
# add up. While Started a payment can be changed (old amounts kept in edits) or
# removed (user, 2026-12-15). Kept in trip_driver_expense_entries; not copied
# into the Trip Sheet.

EXPENSE_KEYS = ("port_pass", "weight_sheet", "mamol", "traffic_rto", "lift_on_off", "crane_operator", "parking",
                # Other Expenses (2026-12-21): all three go to the Trip Sheet's Other Expenses.
                "other_food", "other_stay", "other_personal")
EXPENSE_MAX = 100_000


class DriverExpenseIn(BaseModel):
    kind: str
    amount: int


class DriverExpenseEntryOut(BaseModel):
    id: int
    kind: str
    amount: int
    created_at: datetime
    can_remove: bool                   # can be changed or removed (the trip is Started)
    edited: bool = False


class DriverExpenseEditIn(BaseModel):
    amount: int


class DriverExpensesOut(BaseModel):
    totals: dict[str, int]
    counts: dict[str, int]
    total: int
    entries: list[DriverExpenseEntryOut]   # newest first
    can_add: bool                          # the trip is Started


def _own_trip(db: Session, driver: models.Driver, trip_id: str, lock: bool = False) -> models.Trip:
    T = models.Trip
    q = db.query(T).filter(T.trip_id == trip_id, T.driver_id == driver.driver_id, T.deleted_at.is_(None))
    t = (q.with_for_update() if lock else q).first()
    if t is None:
        raise HTTPException(404, "Trip not found")
    return t


def _now_naive() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _expenses_out(db: Session, t: models.Trip) -> DriverExpensesOut:
    E = models.TripDriverExpense
    rows = (db.query(E).filter(E.trip_id == t.id, E.removed_at.is_(None))
            .order_by(E.created_at.desc(), E.id.desc()).all())
    totals = {k: 0 for k in EXPENSE_KEYS}
    counts = {k: 0 for k in EXPENSE_KEYS}
    for r in rows:
        if r.kind in totals:
            totals[r.kind] += r.amount
            counts[r.kind] += 1
    started = t.status == "Started"
    return DriverExpensesOut(
        totals=totals, counts=counts, total=sum(totals.values()), can_add=started,
        entries=[DriverExpenseEntryOut(id=r.id, kind=r.kind, amount=r.amount,
                                       created_at=r.created_at.replace(tzinfo=timezone.utc),
                                       can_remove=started, edited=bool(r.edits)) for r in rows],
    )


def _check_amount(amount: int) -> None:
    if not 0 < amount <= EXPENSE_MAX:
        raise HTTPException(422, f"The amount must be between ₹1 and ₹{EXPENSE_MAX:,}.")


def _own_payment(db: Session, t: models.Trip, entry_id: int) -> models.TripDriverExpense:
    E = models.TripDriverExpense
    r = db.query(E).filter(E.id == entry_id, E.trip_id == t.id, E.removed_at.is_(None)).first()
    if r is None:
        raise HTTPException(404, "Payment not found")
    if t.status != "Started":
        raise HTTPException(409, "Payments can be changed only while the trip is started. Call the office to correct it.")
    return r


@router.get("/trips/{trip_id}/expenses", response_model=DriverExpensesOut)
def driver_trip_expenses(trip_id: str, driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    return _expenses_out(db, _own_trip(db, driver, trip_id))


@router.post("/trips/{trip_id}/expenses", response_model=DriverExpensesOut)
def driver_trip_expense_add(trip_id: str, payload: DriverExpenseIn, driver: models.Driver = Depends(current_driver),
                            db: Session = Depends(get_db)):
    t = _own_trip(db, driver, trip_id, lock=True)
    if t.status != "Started":
        raise HTTPException(409, "Expenses can be added only while the trip is started.")
    if payload.kind not in EXPENSE_KEYS:
        raise HTTPException(422, "Unknown expense")
    _check_amount(payload.amount)
    db.add(models.TripDriverExpense(trip_id=t.id, kind=payload.kind, amount=payload.amount,
                                    driver_id=driver.driver_id, driver_name=driver.name, created_at=_now_naive()))
    db.commit()
    return _expenses_out(db, t)


@router.put("/trips/{trip_id}/expenses/{entry_id}", response_model=DriverExpensesOut)
def driver_trip_expense_edit(trip_id: str, entry_id: int, payload: DriverExpenseEditIn,
                             driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    t = _own_trip(db, driver, trip_id, lock=True)
    r = _own_payment(db, t, entry_id)
    _check_amount(payload.amount)
    if payload.amount != r.amount:
        r.edits = [*(r.edits or []), {"old": r.amount, "new": payload.amount, "at": _now_naive().isoformat()}]
        r.amount = payload.amount
        db.commit()
    return _expenses_out(db, t)


@router.delete("/trips/{trip_id}/expenses/{entry_id}", response_model=DriverExpensesOut)
def driver_trip_expense_remove(trip_id: str, entry_id: int, driver: models.Driver = Depends(current_driver),
                               db: Session = Depends(get_db)):
    t = _own_trip(db, driver, trip_id, lock=True)
    r = _own_payment(db, t, entry_id)
    r.removed_at = _now_naive()
    db.commit()
    return _expenses_out(db, t)


# ── Fuel: diesel fills ─────────────────────────────────────────────────────
# The driver sends a fill for any company truck, any time (user, 2026-12-19):
# the odometer km and litres, plus photos of the odometer, the pump's screen
# and the payment bill. It waits in driver_fuel_fills until the office adds it
# to Fuel History (there, or from the Trip Sheet's "Use these").

FUEL_PAGE = 30
LITRES_MAX = 1000
RATE_MAX = 500       # rupees per litre of diesel
AMOUNT_MAX = 300000   # rupees on one diesel bill: 1000 litres at well above today's rate
FUEL_PHOTOS = {"odometer": "odometer_photo", "pump": "pump_photo", "bill": "bill_photo"}
FUEL_REPEAT = timedelta(minutes=10)   # the same truck and km sent again this soon is a double tap
# The AdBlue tab (2026-12-20) is the same flow: its fills sit in the same table
# (fluid="ADBLUE") until the office adds them to AdBlue History.
FLUID_LOG = {"DIESEL": models.FuelLog, "ADBLUE": models.AdBlueLog}
FLUID_WORD = {"DIESEL": "diesel", "ADBLUE": "AdBlue"}
FLUID_PUMP = {"DIESEL": "diesel pump", "ADBLUE": "AdBlue pump or cans"}
FLUID_EVENT = {"DIESEL": "driver_fuel_updated", "ADBLUE": "driver_adblue_updated"}


class FuelTruckOut(BaseModel):
    id: int
    number: str
    last_km: int | None = None
    # The truck's last diesel fill (Fuel History, or a driver's fill not yet
    # added or set aside): its odometer and day - shown under the km box.
    last_fill_km: int | None = None
    last_fill_date: date | None = None
    # The truck's usual km per litre (the ERP's Fuel History average): the app
    # shows the litres to expect for the km since the last fill.
    avg_kmpl: float | None = None
    # AdBlue only (user, 2026-12-20): the rate the app fills in, still editable -
    # the truck's manufacturer's AdBlue rate (as the ERP's AdBlue form), else
    # the truck's last AdBlue History price; and where it came from.
    rate: float | None = None
    rate_from: str | None = None


class FuelTrucksOut(BaseModel):
    trucks: list[FuelTruckOut]
    own_truck_id: int | None = None   # picked at first: the trip's truck, else the assigned one


class DriverFuelFillOut(BaseModel):
    id: int
    truck_id: int
    truck_number: str
    odometer: int
    litres: float
    amount: float | None = None   # rupees on the bill (None on fills sent before it was asked)
    rate: float | None = None     # diesel rate per litre the driver typed
    trip: str | None = None
    sent_at: datetime
    status: str          # "Sent" (waiting for the office), "Added" (in Fuel History), "Not used"
    mileage: float | None = None   # km per litre, once in Fuel History
    edited: bool = False           # the office corrected the numbers (2026-12-20)


class DriverFuelOut(BaseModel):
    fills: list[DriverFuelFillOut]


def _last_truck_km(db: Session, truck_ids: list[int] | None = None, fluid: str = "DIESEL") -> dict[int, int]:
    """Each truck's highest known odometer: Fuel History (AdBlue History for
    AdBlue), fills drivers sent, and the Our Fleet odometer."""
    F, D, K = FLUID_LOG[fluid], models.DriverFuelFill, models.Truck
    best: dict[int, int] = {}

    def take(rows):
        for tid, km in rows:
            if km and int(km) > best.get(tid, 0):
                best[tid] = int(km)

    for q in (db.query(F.truck_id, func.max(F.odometer)).group_by(F.truck_id),
              db.query(D.truck_id, func.max(D.odometer)).filter(D.dismissed_at.is_(None), D.fluid == fluid)
              .group_by(D.truck_id),
              db.query(K.id, K.odometer).filter(K.deleted_at.is_(None))):
        if truck_ids is not None:
            col = q.column_descriptions[0]["expr"]
            q = q.filter(col.in_(truck_ids))
        take(q.all())
    return best


def _last_fills(db: Session, truck_id: int | None = None, fluid: str = "DIESEL") -> dict[int, tuple[int, date]]:
    """Each truck's last diesel (or AdBlue) fill: the highest odometer in Fuel
    History (AdBlue History) or among drivers' fills still waiting, with that fill's day."""
    F, D = FLUID_LOG[fluid], models.DriverFuelFill
    best: dict[int, tuple[int, date]] = {}

    def take(tid, km, day):
        if km and (tid not in best or int(km) > best[tid][0]):
            best[tid] = (int(km), day)

    top = db.query(F.truck_id, func.max(F.odometer).label("km"))
    if truck_id is not None:
        top = top.filter(F.truck_id == truck_id)
    top = top.group_by(F.truck_id).subquery()
    for tid, km, day in (db.query(F.truck_id, F.odometer, func.max(F.date))
                         .join(top, (top.c.truck_id == F.truck_id) & (top.c.km == F.odometer))
                         .group_by(F.truck_id, F.odometer).all()):
        take(tid, km, day)
    waiting = (db.query(D.truck_id, D.odometer, D.created_at, D.fuel_log_id)
               .filter(D.dismissed_at.is_(None), D.fluid == fluid))
    if truck_id is not None:
        waiting = waiting.filter(D.truck_id == truck_id)
    waiting = waiting.all()
    ids = {log_id for *_, log_id in waiting if log_id}
    live = {i for (i,) in db.query(F.id).filter(F.id.in_(ids)).all()} if ids else set()
    for tid, km, at, log_id in waiting:
        if log_id in live:
            continue    # already in Fuel History above
        take(tid, km, (at.replace(tzinfo=timezone.utc) + timedelta(hours=5, minutes=30)).date())  # India day
    return best


@router.get("/fuel/trucks", response_model=FuelTrucksOut)
def driver_fuel_trucks(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    return _fluid_trucks(db, driver, "DIESEL")


@router.get("/adblue/trucks", response_model=FuelTrucksOut)
def driver_adblue_trucks(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    return _fluid_trucks(db, driver, "ADBLUE")


def _fluid_trucks(db: Session, driver: models.Driver, fluid: str) -> FuelTrucksOut:
    K = models.Truck
    rows = (db.query(K.id, K.registration_number, K.manufacturer).filter(K.deleted_at.is_(None))
            .order_by(K.registration_number).all())
    last = _last_truck_km(db, fluid=fluid)
    rates = _adblue_rates(db, rows) if fluid == "ADBLUE" else {}
    from routers.maintenance import fuel_mileage_all   # here: maintenance is the bigger module

    fills = _last_fills(db, fluid=fluid)
    # Expected litres only for diesel: AdBlue is a small top-up (user, 2026-12-20).
    avg = fuel_mileage_all(db) if fluid == "DIESEL" else {}
    own, _, _ = driver_truck(db, driver)
    return FuelTrucksOut(trucks=[FuelTruckOut(id=i, number=n, last_km=last.get(i),
                                              last_fill_km=fills.get(i, (None, None))[0],
                                              last_fill_date=fills.get(i, (None, None))[1],
                                              avg_kmpl=round(avg[str(i)], 2) if avg.get(str(i)) else None,
                                              rate=rates.get(i, (None, None))[0], rate_from=rates.get(i, (None, None))[1])
                                 for i, n, _ in rows],
                         own_truck_id=own.id if own else None)


def _adblue_rates(db: Session, rows) -> dict[int, tuple[float, str]]:
    """Each truck's starting AdBlue rate, the same way the ERP's AdBlue form
    fills Cost Per Litre: its manufacturer's rate, else its last logged price."""
    M, L = models.AdBlueManufacturer, models.AdBlueLog
    by_name = {(name or "").strip().lower(): (name, float(p or 0)) for name, p in db.query(M.name, M.default_price_per_litre).all()}
    last_price: dict[int, float] = {}
    for tid, p in db.query(L.truck_id, L.price_per_litre).order_by(L.date.desc(), L.id.desc()).all():
        if tid not in last_price and p:   # the newest, as AdBlue History lists them
            last_price[tid] = float(p)
    out: dict[int, tuple[float, str]] = {}
    for tid, _number, maker in rows:
        name, price = by_name.get((maker or "").strip().lower(), (None, 0))
        if price > 0:
            out[tid] = (price, "maker:" + name.strip())
        elif tid in last_price:
            out[tid] = (last_price[tid], "last")
    return out


def _fill_status(f: models.DriverFuelFill, live_logs: dict[int, float]) -> tuple[str, float | None]:
    if f.fuel_log_id and f.fuel_log_id in live_logs:
        return "Added", live_logs[f.fuel_log_id]
    if f.dismissed_at:
        return "Not used", None
    return "Sent", None


@router.get("/fuel", response_model=DriverFuelOut)
def driver_fuel_list(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The diesel fills this driver sent, newest first."""
    return _fluid_list(db, driver, "DIESEL")


@router.get("/adblue", response_model=DriverFuelOut)
def driver_adblue_list(driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """The AdBlue fills this driver sent, newest first."""
    return _fluid_list(db, driver, "ADBLUE")


def _fluid_list(db: Session, driver: models.Driver, fluid: str) -> DriverFuelOut:
    D, K, T = models.DriverFuelFill, models.Truck, models.Trip
    rows = (db.query(D, K.registration_number, T.trip_id)
            .join(K, K.id == D.truck_id).outerjoin(T, T.id == D.trip_id)
            .filter(D.driver_id == driver.driver_id, D.fluid == fluid)
            .order_by(D.created_at.desc(), D.id.desc()).limit(FUEL_PAGE).all())
    ids = [f.fuel_log_id for f, _, _ in rows if f.fuel_log_id]
    L = FLUID_LOG[fluid]
    mileage_col = L.mileage if fluid == "DIESEL" else literal(None)
    live = {i: float(m or 0) for i, m in db.query(L.id, mileage_col)
            .filter(L.id.in_(ids)).all()} if ids else {}
    out = []
    for f, number, trip in rows:
        status, mileage = _fill_status(f, live)
        out.append(DriverFuelFillOut(
            id=f.id, truck_id=f.truck_id, truck_number=number, odometer=f.odometer, litres=float(f.litres),
            amount=float(f.amount) if f.amount is not None else None,
            rate=float(f.rate) if f.rate is not None else None, trip=trip, sent_at=f.created_at.replace(tzinfo=timezone.utc), status=status,
            mileage=round(mileage, 2) if mileage else None, edited=bool(f.edited_by)))
    return DriverFuelOut(fills=out)


def _litres(raw: str | None) -> float:
    try:
        value = float((raw or "").strip())
    except ValueError:
        value = 0
    if not 0 < value <= LITRES_MAX or round(value, 2) != value:
        raise HTTPException(422, f"The litres must be more than 0 and up to {LITRES_MAX}, at most 2 decimals.")
    return value


def _rupees(raw: str | None) -> float:
    try:
        value = float((raw or "").strip())
    except ValueError:
        value = 0
    if not 0 < value <= AMOUNT_MAX or round(value, 2) != value:
        raise HTTPException(422, f"The bill amount must be more than ₹0 and up to ₹{AMOUNT_MAX:,}, at most 2 decimals.")
    return value


def _rate(raw: str | None, what: str = "diesel") -> float:
    try:
        value = float((raw or "").strip())
    except ValueError:
        value = 0
    if not 0 < value <= RATE_MAX or round(value, 2) != value:
        raise HTTPException(422, f"The {what} rate must be more than ₹0 and up to ₹{RATE_MAX} a litre, at most 2 decimals.")
    return value


@router.post("/fuel", response_model=DriverFuelFillOut, status_code=201)
def driver_fuel_add(truck_id: int = Form(...), km: str | None = Form(None), litres: str | None = Form(None),
                    amount: str | None = Form(None), rate: str | None = Form(None), odometer_photo: UploadFile | None = File(None), pump_photo: UploadFile | None = File(None),
                    bill_photo: UploadFile | None = File(None),
                    driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    return _fluid_add(db, driver, "DIESEL", truck_id, km, litres, amount, rate, odometer_photo, pump_photo, bill_photo)


@router.post("/adblue", response_model=DriverFuelFillOut, status_code=201)
def driver_adblue_add(truck_id: int = Form(...), km: str | None = Form(None), litres: str | None = Form(None),
                      amount: str | None = Form(None), rate: str | None = Form(None), odometer_photo: UploadFile | None = File(None), pump_photo: UploadFile | None = File(None),
                      bill_photo: UploadFile | None = File(None),
                      driver: models.Driver = Depends(current_driver), db: Session = Depends(get_db)):
    """An AdBlue fill: the same three photos, km, litres, rate and amount; photo 2
    may be the pump screen or the AdBlue cans (user, 2026-12-20)."""
    return _fluid_add(db, driver, "ADBLUE", truck_id, km, litres, amount, rate, odometer_photo, pump_photo, bill_photo)


def _fluid_add(db: Session, driver: models.Driver, fluid: str, truck_id: int, km, litres, amount, rate,
               odometer_photo, pump_photo, bill_photo) -> DriverFuelFillOut:
    from websocket_manager import emit

    K, T, D = models.Truck, models.Trip, models.DriverFuelFill
    truck = (db.query(K.id, K.truck_id, K.registration_number)
             .filter(K.id == truck_id, K.deleted_at.is_(None)).first())
    if truck is None:
        raise HTTPException(404, "Truck not found")
    raw_km = (km or "").strip()
    if not raw_km.isdigit() or not 0 < int(raw_km) <= ODOMETER_MAX:
        raise HTTPException(422, "The odometer reading must be whole km, more than 0.")
    reading = int(raw_km)
    per_litre = _rate(rate, FLUID_WORD[fluid])
    volume = _litres(litres)
    rupees = _rupees(amount)
    photos = {}
    for key, label in (("odometer", "odometer"), ("pump", FLUID_PUMP[fluid]), ("bill", "bill")):
        data = _picture({"odometer": odometer_photo, "pump": pump_photo, "bill": bill_photo}[key], label)
        if data is None:
            raise HTTPException(422, f"Take a photo of the {label}.")
        photos[key] = data

    recent = (db.query(D.id).filter(D.truck_id == truck.id, D.odometer == reading, D.dismissed_at.is_(None),
                                    D.fluid == fluid, D.created_at >= _now_naive() - FUEL_REPEAT).first())
    if recent:
        raise HTTPException(409, "This fill was already sent.")
    # The app already asked "Is this correct?" for a reading that looked wrong:
    # against the truck's last diesel fill, as shown under the km box, else
    # (a truck never filled) its last known reading.
    prev = _last_fills(db, truck.id, fluid).get(truck.id)
    last = prev[0] if prev else _last_truck_km(db, [truck.id], fluid).get(truck.id)
    km_check = None
    if last and reading < last:
        km_check = "low"
    elif last and reading > last + KM_JUMP:
        km_check = "high"
    trip = (db.query(T).filter(T.vehicle_id == truck.truck_id, T.status.in_(TRIP_UNDER_WAY), T.deleted_at.is_(None))
            .order_by((T.driver_id == driver.driver_id).desc(), T.id.desc()).first())

    fill = D(fluid=fluid, truck_id=truck.id, trip_id=trip.id if trip else None, odometer=reading, litres=volume, amount=rupees, rate=per_litre,
             km_check=km_check, ref_km=last if km_check else None,
             odometer_photo=photos["odometer"], pump_photo=photos["pump"], bill_photo=photos["bill"],
             driver_id=driver.driver_id, driver_name=driver.name)
    db.add(fill)
    db.commit()
    db.refresh(fill)
    emit(FLUID_EVENT[fluid], {"id": fill.id})
    return DriverFuelFillOut(id=fill.id, truck_id=truck.id, truck_number=truck.registration_number,
                             odometer=reading, litres=volume, amount=rupees, rate=per_litre, trip=trip.trip_id if trip else None,
                             sent_at=fill.created_at.replace(tzinfo=timezone.utc), status="Sent")


@router.get("/adblue/{fill_id}/photo/{which}")
def driver_adblue_photo(fill_id: int, which: str, driver: models.Driver = Depends(current_driver),
                        db: Session = Depends(get_db)):
    return driver_fuel_photo(fill_id, which, driver, db)


@router.get("/fuel/{fill_id}/photo/{which}")
def driver_fuel_photo(fill_id: int, which: str, driver: models.Driver = Depends(current_driver),
                      db: Session = Depends(get_db)):
    """One of the photos of a fill this driver sent."""
    from fastapi import Response
    from routers.files import _sniff_mime

    if which not in FUEL_PHOTOS:
        raise HTTPException(404, "No such photo")
    D = models.DriverFuelFill
    data = (db.query(getattr(D, FUEL_PHOTOS[which]))
            .filter(D.id == fill_id, D.driver_id == driver.driver_id).scalar())
    if not data:
        raise HTTPException(404, "No such photo")
    return Response(content=data, media_type=_sniff_mime(data) or "image/jpeg",
                    headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600"})
