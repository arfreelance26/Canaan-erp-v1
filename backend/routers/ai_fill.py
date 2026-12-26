"""Paste booking details (Assign Trip), Upload trip sheet (Trip Sheet Register) and an
invoice's services (Verification & Invoicing): see ai_fill/. These read, match and offer; the forms' own endpoints save. Only
"book the others the same" saves here, through routers.trips.create_trip."""
import re
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import models
from ai_fill import booking, gemini, invoice, same, sheet
from ai_fill.gemini import AiError, Picture
from database import get_db
from routers.files import _sniff_mime
from security import TokenUser, get_current_user, has_role, require_roles

router = APIRouter(prefix="/ai-fill", tags=["AI fill"])

BOOKERS = ("Commercial Manager", "Assistant Commercial Manager")
REGISTER = ("Trip Sheet Register",)
BILLING = ("Accounts",)
MAX_PICTURES = 8
MAX_BYTES = 13 * 1024 * 1024        # all together: Google takes 20 MB as base64
MAX_PAPERS = 16                     # a trip's own saved papers are small, so more of them fit
MAX_TEXT = 6000
SHOWN_DAYS = 14                     # an unfinished job stays on Assign Trips this long


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


# ── Pictures and limits ─────────────────────────────────────────────────────

def _pictures(files: list[UploadFile]) -> list[Picture]:
    out: list[Picture] = []
    for f in files:
        data = f.file.read(MAX_BYTES + 1)
        kind = _sniff_mime(data)
        if kind == "application/pdf":
            out += _pages(data, f.filename or "")
        elif kind in ("image/jpeg", "image/png", "image/webp"):
            out.append(Picture(data, kind, (f.filename or "")[:255]))
        else:
            raise HTTPException(415, "Only photos (JPG, PNG, WEBP) and PDFs can be read.")
        if len(out) > MAX_PICTURES:
            raise HTTPException(413, f"Give at most {MAX_PICTURES} pictures or pages at a time.")
    if sum(p.size for p in out) > MAX_BYTES:
        raise HTTPException(413, "These pictures are too large together. Send fewer, or smaller ones.")
    return out


def _pages(data: bytes, name: str) -> list[Picture]:
    import fitz
    try:
        with fitz.open(stream=data, filetype="pdf") as doc:
            if doc.page_count > MAX_PICTURES:
                raise HTTPException(413, f"This PDF has {doc.page_count} pages. Give at most {MAX_PICTURES}.")
            out = []
            for page in doc:
                zoom = min(2.5, 2000 / max(page.rect.width, page.rect.height, 1))
                out.append(Picture(page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False).tobytes("jpeg"), "image/jpeg", name[:255]))
            return out
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 — any broken PDF
        raise HTTPException(415, "This PDF can't be opened.") from exc


def _within_limits(db: Session, user: TokenUser, kinds: tuple[str, ...] = ("booking", "sheet"), hourly: int | None = None) -> None:
    if not gemini.enabled():
        raise HTTPException(503, "Reading with AI isn't switched on. Fill in the form by hand.")
    R = models.AiRead                    # the assistant's chat has its own limits (routers/ai_chat.py)
    if db.query(R.id).filter(R.kind.in_(kinds), R.staff_id == user.id, R.staff_name == user.name, R.created_at > _now() - timedelta(hours=1)).count() >= (hourly or gemini.HOURLY_READS):
        raise HTTPException(429, "You've used this many times in the last hour. Wait a little, or fill in the form by hand.")
    if db.query(R.id).filter(R.kind.in_(kinds), R.created_at > _now() - timedelta(days=1)).count() >= gemini.daily_reads():
        raise HTTPException(429, "Today's limit for reading with AI is used up. Fill in the form by hand.")


def _begin(db: Session, user: TokenUser, kind: str, pictures: list[Picture], **values) -> models.AiRead:
    """Written down before Google is asked, so every request counts, and the
    database isn't held while waiting for the answer."""
    row = models.AiRead(kind=kind, status="reading", staff_id=user.id, staff_name=user.name, staff_role=user.role, **values)
    db.add(row)
    db.flush()
    db.add_all(models.AiReadFile(read_id=row.id, file_name=p.name, mime=p.mime, size_bytes=p.size, data=p.data) for p in pictures)
    db.commit()
    return row


def _asked(db: Session, row_id: int, ask) -> gemini.Reading:
    try:
        return ask()
    except AiError as exc:
        db.query(models.AiRead).filter(models.AiRead.id == row_id).update({"status": "failed", "problem": str(exc)[:300]})
        db.commit()
        raise HTTPException(502, str(exc))
    except Exception:
        db.query(models.AiRead).filter(models.AiRead.id == row_id).update({"status": "failed", "problem": "unexpected error"})
        db.commit()
        raise


def _keep(row: models.AiRead, reading: gemini.Reading) -> None:
    row.model, row.input_tokens, row.output_tokens, row.millis = reading.model, reading.input_tokens, reading.output_tokens, reading.millis


@router.get("/status")
def status():
    """Whether the pages show the AI buttons."""
    return {"enabled": gemini.enabled()}


# ── Booking ─────────────────────────────────────────────────────────────────

class Picked(BaseModel):
    """What the person chose on the review screen. Only what was changed is sent."""
    customer_id: Optional[int] = None
    route_id: Optional[int] = None
    container_specification: Optional[Literal["20 FT CONTAINER", "40 FT CONTAINER", "2 X 20 FEET CONTAINERS", "OPEN LOAD CARGO"]] = None
    cargo_classification: Optional[Literal["EXPORT", "IMPORT", "EMPTY", "COASTAL", "CFS LADEN", "OPEN LOAD"]] = None
    trip_category: Optional[Literal["LOCAL", "LOCAL CFS", "IMPORT TRIP (OUTSTATION)", "EXPORT TRIP (OUTSTATION)"]] = None
    vehicle_id: Optional[str] = Field(None, max_length=20)


class Booked(BaseModel):
    trip_id: int
    n: int = Field(0, ge=0, le=booking.MAX_TRIPS)


class SameRow(BaseModel):
    vehicle_id: str = Field(max_length=20)
    container_number: Optional[str] = Field(None, max_length=30)
    container_number_2: Optional[str] = Field(None, max_length=30)
    n: Optional[int] = Field(None, ge=0, le=booking.MAX_TRIPS)


class SameIn(BaseModel):
    rows: list[SameRow] = Field(min_length=1, max_length=booking.MAX_TRIPS)


def _booking(db: Session, read_id: int, *, lock: bool = False) -> models.AiRead:
    q = db.query(models.AiRead).filter(models.AiRead.id == read_id, models.AiRead.kind == "booking", models.AiRead.status.in_(("open", "done", "dropped")))
    row = (q.with_for_update() if lock else q).first()
    if row is None:
        raise HTTPException(404, "These booking details aren't there any more.")
    return row


def _next(live: list[dict]) -> int:
    """The first truck of the message not booked yet."""
    taken = {b["n"] for b in live}
    return next(i for i in range(booking.MAX_TRIPS * 2) if i not in taken)


def _live(db: Session, row: models.AiRead) -> list[dict]:
    """The trips booked from it that still stand: a deleted or cancelled one can be booked again."""
    ids = [b["id"] for b in row.booked or []]
    if not ids:
        return []
    T = models.Trip
    stands = {i for (i,) in db.query(T.id).filter(T.id.in_(ids), T.deleted_at.is_(None), T.status != "Cancelled")}
    return [b for b in row.booked if b["id"] in stands]


def _out(db: Session, row: models.AiRead) -> dict:
    said, live = row.said, _live(db, row)
    row_out = {"id": row.id, "status": row.status, "total": row.total, "booked": [{"id": b["id"], "code": b["code"]} for b in live],
               "left": max(0, row.total - len(live)), "text": row.source_text, "customer_said": said["customer"],
               "by": row.staff_name, "at": row.created_at.isoformat() + "Z",
               "files": [i for (i,) in db.query(models.AiReadFile.id).filter(models.AiReadFile.read_id == row.id).order_by(models.AiReadFile.id)]}
    if live:
        first = db.get(models.Trip, live[0]["id"])
        row_out["like"] = {"code": first.trip_id, "customer": first.shipper_consignee, "origin": first.origin, "destination": first.destination,
                           "container": first.container_specification, "driver_advance": first.driver_advance and str(first.driver_advance)}
    return row_out


def _reviewed(db: Session, row: models.AiRead, vehicle_id: str | None = None) -> dict:
    n = _next(_live(db, row))
    picked = {**(row.picked or {}), **({"vehicle_id": vehicle_id} if vehicle_id else {})}
    out = _out(db, row)
    return {**out, "n": n, **booking.match(db, row.said, picked, n)}


@router.post("/bookings", dependencies=[Depends(require_roles(*BOOKERS))])
def read_booking(text: str = Form("", max_length=MAX_TEXT), files: list[UploadFile] = File(default=[]), db: Session = Depends(get_db),
                 user: TokenUser = Depends(get_current_user)):
    """Reads a pasted message or its photo. Each separate booking in it comes back matched to our records."""
    text = text.strip()
    if not text and not files:
        raise HTTPException(422, "Paste the booking details, or add a photo of them.")
    _within_limits(db, user)
    pictures = _pictures(files)
    before = db.query(models.AiRead).filter(models.AiRead.kind == "booking", models.AiRead.source_text == text, models.AiRead.status.in_(("open", "done")),
                                            models.AiRead.created_at > _now() - timedelta(days=SHOWN_DAYS)).order_by(models.AiRead.id.desc()).first() if text else None
    seen = f"The same message was read before by {before.staff_name}: {len(before.booked or [])} of {before.total} booked." if before else None
    row = _begin(db, user, "booking", pictures, source_text=text or None)
    row_id = row.id
    db.commit()
    reading = _asked(db, row_id, lambda: booking.read(text, pictures))
    found = booking.clean(reading.data, text, bool(pictures))
    row = db.get(models.AiRead, row_id)
    _keep(row, reading)
    if not found:
        row.status, row.problem = "failed", "no booking found"
        db.commit()
        raise HTTPException(422, "No booking details were found in this. Check what was pasted, or fill in the form by hand.")
    rows = [row]
    for _ in found[1:]:
        # The hourly count is per reading: these came from one.
        rows.append(models.AiRead(kind="booking", staff_id=user.id, staff_name=user.name, staff_role=user.role, source_text=row.source_text,
                                  status="open", created_at=row.created_at))
    for r, said in zip(rows, found):
        r.status, r.said, r.total = "open", said, booking.total(said)
    db.add_all(rows[1:])
    db.commit()
    ids = [r.id for r in rows]
    return {"seen_before": seen, "bookings": [_reviewed(db, db.get(models.AiRead, i)) for i in ids]}


@router.get("/bookings", dependencies=[Depends(require_roles(*BOOKERS))])
def open_bookings(db: Session = Depends(get_db)):
    """The jobs with trips still to book, for the strip on Assign Trips."""
    R = models.AiRead
    rows = db.query(R).filter(R.kind == "booking", R.status == "open", R.created_at > _now() - timedelta(days=SHOWN_DAYS)).order_by(R.id.desc()).limit(30).all()
    return [_out(db, r) for r in rows]


@router.post("/bookings/{read_id}/match", dependencies=[Depends(require_roles(*BOOKERS))])
def match_booking(read_id: int, picked: Picked, db: Session = Depends(get_db)):
    """Matches again with what the person picked (or after a new customer, route or price was added)."""
    row = _booking(db, read_id)
    given = picked.model_dump(exclude_none=True)
    vehicle = given.pop("vehicle_id", None)            # belongs to one trip; the rest to the whole job
    kept = {**(row.picked or {}), **given}
    if "customer_id" in given and "route_id" not in given:
        kept.pop("route_id", None)
    if kept != (row.picked or {}):
        row.picked = kept
        row.total = booking.total(row.said, kept)
        db.commit()
    return _reviewed(db, row, vehicle)


@router.post("/bookings/{read_id}/booked", dependencies=[Depends(require_roles(*BOOKERS))])
def booking_saved(read_id: int, body: Booked, db: Session = Depends(get_db)):
    """The Assign Trip form saved this trip: counted, and its seal and tare put on the LR."""
    row = _booking(db, read_id, lock=True)
    trip = db.query(models.Trip).filter(models.Trip.id == body.trip_id, models.Trip.deleted_at.is_(None)).first()
    if trip is None:
        raise HTTPException(404, "Trip not found")
    _count(db, row, trip, body.n)
    db.commit()
    return _out(db, row)


def _count(db: Session, row: models.AiRead, trip: models.Trip, n: int) -> None:
    if any(b["id"] == trip.id for b in row.booked or []):
        return
    row.booked = [*_live(db, row), {"id": trip.id, "code": trip.trip_id, "n": n}]
    if len(row.booked) >= row.total:
        row.status, row.closed_at, row.closed_by = "done", _now(), row.staff_name
    vehicles = row.said["vehicles"]
    if n < len(vehicles):
        trip.lr_seal_no_packages = trip.lr_seal_no_packages or (vehicles[n]["seal"] or "")[:100] or None
        trip.lr_tare = trip.lr_tare or (vehicles[n]["tare"] or "")[:50] or None


@router.get("/bookings/{read_id}/rest", dependencies=[Depends(require_roles(*BOOKERS))])
def rest_of_booking(read_id: int, db: Session = Depends(get_db)):
    """"Book the others the same?": a row for each, with the truck and container the message gave, and the free trucks."""
    row = _booking(db, read_id)
    live = _live(db, row)
    if not live:
        raise HTTPException(409, "Book the first trip before the others.")
    everyone = booking.pairs(db)
    spec = db.query(models.Trip.container_specification).filter(models.Trip.id == live[0]["id"]).scalar()
    from routers.trips import TOO_BIG_FOR_20FT
    free = [p for p in everyone if p["driver_id"] and not p["on_trip"] and not (spec in TOO_BIG_FOR_20FT and (p["type"] or "").strip().startswith("20"))]
    can, taken, rows, n = {p["vehicle_id"] for p in free}, {b["n"] for b in live}, [], 0
    while len(rows) < row.total - len(live):
        if n not in taken:
            v = row.said["vehicles"][n] if n < len(row.said["vehicles"]) else None
            pair, _, why, _ = booking.find_pair(db, v, everyone) if v else (None, None, None, None)
            ok = pair is not None and pair["vehicle_id"] in can
            rows.append({"n": n, "vehicle_id": pair["vehicle_id"] if ok else None, "container_number": v and v["container"], "container_number_2": v and v["container_2"],
                         "note": (why if ok else f"{pair['truck']} isn't free." if pair else why) if v else None})
        n += 1
    return {**_out(db, row), "rows": rows, "both": spec == booking.SPEC["2x20"], "trucks": [{"value": p["vehicle_id"], "label": booking._pair_name(p)} for p in free]}


def _planned(db: Session, row: models.AiRead, rows: list[SameRow]) -> list[dict]:
    live = _live(db, row)
    if not live:
        raise HTTPException(409, "Book the first trip before the others.")
    left = max(0, row.total - len(live))
    if len(rows) > left:
        raise HTTPException(409, f"Only {left} of this job are still to book. Open it again.")
    return same.plan(db, [db.get(models.Trip, b["id"]) for b in live], [r.model_dump() for r in rows])


@router.post("/bookings/{read_id}/rest/check", dependencies=[Depends(require_roles(*BOOKERS))])
def check_the_rest(read_id: int, body: SameIn, db: Session = Depends(get_db)):
    """What stands in the way of booking these the same way. Saves nothing."""
    plans = _planned(db, _booking(db, read_id), body.rows)
    return {"results": [{"problems": p["problems"], "warnings": p["warnings"]} for p in plans]}


@router.post("/bookings/{read_id}/rest", dependencies=[Depends(require_roles(*BOOKERS))])
def book_one_the_same(read_id: int, body: SameRow, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """Books one more trip like the first, on this truck. One at a time, so one that's refused doesn't hold up the others."""
    plan = _planned(db, _booking(db, read_id), [body])[0]
    if plan["problems"]:
        raise HTTPException(409, " ".join(plan["problems"]))
    code = same.save(db, plan["body"], user)["trip_id"]
    row = _booking(db, read_id, lock=True)
    _count(db, row, db.query(models.Trip).filter(models.Trip.trip_id == code).one(), body.n if body.n is not None else _next(_live(db, row)))
    db.commit()
    return {**_out(db, row), "trip_id": code}


@router.post("/bookings/{read_id}/drop", dependencies=[Depends(require_roles(*BOOKERS))])
def drop_booking(read_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """The rest isn't needed: taken off the strip. What was booked stays."""
    row = _booking(db, read_id, lock=True)
    if row.status == "open":
        row.status, row.closed_at, row.closed_by = "dropped", _now(), user.name
        db.commit()
    return _out(db, row)


# ── Trip sheet ──────────────────────────────────────────────────────────────

_TRIP_CODE = re.compile(r"\bTRP[\s-]*(\d{1,7})\b", re.I)


def _named(db: Session, code: str) -> models.Trip:
    trip = db.query(models.Trip).filter(models.Trip.trip_id == code, models.Trip.deleted_at.is_(None)).first()
    if trip is None:
        raise HTTPException(404, f"There is no trip {code}.")
    if why := sheet.not_ready(trip):
        raise HTTPException(409, why)
    return trip


def _sheet_out(db: Session, row: models.AiRead, pictures: int, trip: models.Trip | None, maybe: list[models.Trip]) -> dict:
    """The reading beside its trip; without one, why not and which it could be."""
    why = sheet.not_ready(trip) if trip else None
    if trip is None or why:
        return {"id": row.id, "pictures": pictures, "trip_id": None, "why": why,
                "maybe": [{"trip_id": t.trip_id, "date": t.scheduled_date and t.scheduled_date.isoformat(), "truck": sheet.relations.identity(db, t)["truck"],
                           "origin": t.origin, "destination": t.destination, "why": sheet.not_ready(t)} for t in maybe]}
    row.trip_id = trip.id
    found = sheet.match(db, trip, row.said)
    db.commit()
    return {"id": row.id, "pictures": pictures, "trip_id": trip.id, "why": None, "maybe": [], "sheet": found}


@router.post("/sheets", dependencies=[Depends(require_roles(*REGISTER))])
def read_papers(files: list[UploadFile] = File(default=[]), words: str = Form("", max_length=MAX_TEXT), db: Session = Depends(get_db),
                user: TokenUser = Depends(get_current_user)):
    """The assistant's chat: a trip sheet with its bills and other papers. The trip is the one named in
    `words`, else the one the paper names. Saves no figures."""
    if not files:
        raise HTTPException(422, "Add the photos of the trip sheet.")
    code = _TRIP_CODE.search(words)
    named = _named(db, f"TRP-{code[1]}") if code else None       # before anything is paid for
    _within_limits(db, user)
    pictures = _pictures(files)
    row_id = _begin(db, user, "sheet", pictures, source_text=words or None, trip_id=named.id if named else None).id
    named_id = named.id if named else None
    db.commit()
    reading = _asked(db, row_id, lambda: sheet.read(pictures, words.strip()))
    row = db.get(models.AiRead, row_id)
    _keep(row, reading)
    row.said, row.status, row.closed_at = reading.data, "done", _now()
    db.commit()
    trip, maybe = (db.get(models.Trip, named_id), []) if named_id else sheet.find(db, reading.data)
    return _sheet_out(db, row, len(pictures), trip, maybe)


class WhichTrip(BaseModel):
    trip: str = Field(max_length=40)


@router.post("/sheets/reads/{read_id}/match", dependencies=[Depends(require_roles(*REGISTER))])
def match_papers(read_id: int, body: WhichTrip, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """Papers already read, now that the person said which trip they are of. Nothing is read or paid for again."""
    R = models.AiRead
    row = db.query(R).filter(R.id == read_id, R.kind == "sheet", R.status == "done", R.staff_id == user.id, R.staff_name == user.name).first()
    if row is None:
        raise HTTPException(404, "These photos aren't there any more. Add them again.")
    code = _TRIP_CODE.search(body.trip)
    if code is None:
        raise HTTPException(422, "Give the trip ID, e.g. TRP-3152.")
    pictures = db.query(models.AiReadFile.id).filter(models.AiReadFile.read_id == row.id).count()
    return _sheet_out(db, row, pictures, _named(db, f"TRP-{code[1]}"), [])


@router.post("/sheets/{trip_id}", dependencies=[Depends(require_roles(*REGISTER))])
def read_sheet(trip_id: int, files: list[UploadFile] = File(default=[]), driver_photos: bool = Form(False), trip_papers: bool = Form(False),
               db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """Reads the photos of this trip's sheet: those given, and if asked the trip's saved papers
    (Snap To Fill) and the ones the driver sent from the app. Saves no figures."""
    trip = db.query(models.Trip).filter(models.Trip.id == trip_id, models.Trip.deleted_at.is_(None)).first()
    if trip is None:
        raise HTTPException(404, "Trip not found")
    if trip.closure is None:
        raise HTTPException(409, "This trip isn't closed yet. Its Close Trip comes before the trip sheet.")
    _within_limits(db, user)
    given = _pictures(files)
    if driver_photos:
        given += _from_driver(db, trip_id)[:MAX_PICTURES - len(given)]
    papers, left = _from_trip(db, trip_id, MAX_BYTES - sum(p.size for p in given)) if trip_papers else ([], 0)
    pictures = [picture for _, picture in papers] + given
    if not pictures:
        raise HTTPException(422, "Add the photos of the trip sheet.")
    if sum(p.size for p in pictures) > MAX_BYTES:
        raise HTTPException(413, "These pictures are too large together. Send fewer, or smaller ones.")
    # The trip keeps its own papers: only which ones were read is noted, not a second copy.
    row_id = _begin(db, user, "sheet", given, trip_id=trip_id, picked={"papers": [paper_id for paper_id, _ in papers]} if papers else None).id
    db.commit()
    reading = _asked(db, row_id, lambda: sheet.read(pictures, filed=[picture.name for _, picture in papers]))
    row = db.get(models.AiRead, row_id)
    _keep(row, reading)
    row.said, row.status, row.closed_at = reading.data, "done", _now()
    db.commit()
    trip = db.get(models.Trip, trip_id)
    return {"id": row_id, "pictures": len(pictures), "papers_left": left, **sheet.match(db, trip, reading.data)}


def _from_trip(db: Session, trip_id: int, room: int) -> tuple[list[tuple[int, Picture]], int]:
    """([(paper's id, photo)], how many were left out): the papers photographed with Snap To Fill,
    the Trip Sheet first, then diesel bills, then the others, while they fit in `room` bytes."""
    import trip_papers as store
    P = models.TripPaper
    rows = db.query(P).filter(P.trip_id == trip_id).order_by(P.created_at, P.id).all()
    rows.sort(key=lambda p: store.KINDS.index(p.kind) if p.kind in store.KINDS else len(store.KINDS))
    out: list[tuple[int, Picture]] = []
    for p in rows:
        data = store.read(p.file_path) if len(out) < MAX_PAPERS and p.file_size <= room else None
        if data:
            room -= len(data)
            out.append((p.id, Picture(data, p.mime, store.KIND_LABELS.get(p.kind, "Other bill"))))
    return out, len(rows) - len(out)


def _from_driver(db: Session, trip_id: int) -> list[Picture]:
    from routers.trips import _driver_end_reading
    paper = _driver_end_reading(db, trip_id, "sheet")
    F = models.DriverFuelFill
    bills = db.query(F).filter(F.trip_id == trip_id, F.fluid == "DIESEL", F.dismissed_at.is_(None)).order_by(F.id).limit(4).all()
    out = [(paper.photo, "trip-sheet.jpg")] if paper is not None and paper.photo_size else []
    out += [(b.bill_photo, "diesel-bill.jpg") for b in bills]
    return [Picture(data, _sniff_mime(data), name) for data, name in out if data and _sniff_mime(data) in ("image/jpeg", "image/png", "image/webp")]


@router.get("/files/{file_id}")
def picture(file_id: int, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    F, R = models.AiReadFile, models.AiRead
    row = db.query(F, R.kind).join(R, R.id == F.read_id).filter(F.id == file_id).first()
    if row is None or not has_role(user, ("Admin", *(BOOKERS if row.kind == "booking" else REGISTER))):
        raise HTTPException(404, "Picture not found")
    return Response(row[0].data, media_type=row[0].mime, headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600"})


# ── Invoice ─────────────────────────────────────────────────────────────────

class InvoiceFor(BaseModel):
    invoice_type: Literal[invoice.TYPES]


@router.post("/invoices/{trip_id}", dependencies=[Depends(require_roles(*BILLING))])
def pick_services(trip_id: int, body: InvoiceFor, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """The services to add to this trip's new invoice, beside those preset for its type. Saves no invoice.
    The same trip with nothing changed gets the same answer, without asking again."""
    trip = db.query(models.Trip).filter(models.Trip.id == trip_id, models.Trip.deleted_at.is_(None)).first()
    if trip is None:
        raise HTTPException(404, "Trip not found")
    if trip.sheet is None:
        raise HTTPException(409, "This trip's sheet isn't entered yet.")
    if trip.is_invoiced:
        raise HTTPException(409, "This trip is already invoiced.")
    seen = invoice.look(db, trip, body.invoice_type)
    question, said = seen["question"], {}
    if question and gemini.enabled():
        R = models.AiRead
        before = db.query(R).filter(R.kind == "invoice", R.trip_id == trip_id, R.status == "done", R.source_text == question).order_by(R.id.desc()).first()
        if before is not None:
            said = before.said
        else:
            _within_limits(db, user, ("invoice",), gemini.HOURLY_INVOICES)
            row_id = _begin(db, user, "invoice", [], source_text=question, trip_id=trip_id).id
            db.commit()
            reading = _asked(db, row_id, lambda: invoice.choose(question))
            row = db.get(R, row_id)
            _keep(row, reading)
            row.said, row.status, row.closed_at = reading.data, "done", _now()
            said = reading.data
            db.commit()
            db.expire_all()
            seen = invoice.look(db, db.get(models.Trip, trip_id), body.invoice_type)     # as it is now: it may have changed while waiting
    picks = invoice.check(said, seen)
    return {"services": picks, "not_billed": invoice.not_billed(seen, picks)}
