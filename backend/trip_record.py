"""The trip's record: its papers (trip sheet, bills) as one PDF, kept in the database.

Made when the trip sheet is saved, made again when its papers change, and left
alone once the trip is verified. It holds, in this order:
  - the photos taken with Snap To Fill (files on the server: trip_papers.py);
  - the Trip Sheet photo the driver sent from the app;
  - the photos given to "Upload trip sheet" or to the assistant's chat (ai_fill/).
The database backup carries it, so the record outlives the photo files.
"""
import hashlib
import json
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable

import fitz
from sqlalchemy.orm import Session

import models
import trip_papers
from database import SessionLocal

_log = logging.getLogger("canaan.trip_record")

MAX_PDF = 25 * 1024 * 1024          # the column's own limit
A4 = (595, 842)
MARGIN, CAPTION = 24, 26


@dataclass
class _Page:
    key: str                        # changes when the photo does
    label: str
    load: Callable[[], bytes | None]


def _day(when: datetime | None) -> str:
    return when.strftime("%d-%m-%Y") if when else ""


def _pages(db: Session, trip: models.Trip) -> list[_Page]:
    from ai_fill import sheet
    from routers.trips import _db_photo, _driver_end_reading

    P, F, R = models.TripPaper, models.AiReadFile, models.AiRead
    papers = db.query(P).filter(P.trip_id == trip.id).order_by(P.created_at, P.id).all()
    papers.sort(key=lambda p: trip_papers.KINDS.index(p.kind) if p.kind in trip_papers.KINDS else len(trip_papers.KINDS))
    out = [_Page(f"paper {p.kind} {p.file_path}", " · ".join(filter(None, (trip_papers.KIND_LABELS.get(p.kind, "Other bill"), p.taken_by, _day(p.created_at)))),
                 lambda path=p.file_path: trip_papers.read(path)) for p in papers]

    sent = _driver_end_reading(db, trip.id, "sheet")
    if sent is not None and sent.photo_size:
        out.append(_Page(f"driver {sent.id}", " · ".join(filter(None, ("Trip Sheet from the driver app", sent.driver_name, _day(sent.created_at)))), lambda: _db_photo(sent)))

    for read in db.query(R).filter(R.trip_id == trip.id, R.kind == "sheet", R.status == "done").order_by(R.id):
        files = db.query(F.id).filter(F.read_id == read.id).order_by(F.id).all()
        if files and not sheet.match(db, trip, read.said)["wrong_trip"]:        # another trip's paper, given by mistake
            label = " · ".join(filter(None, ("Uploaded paper", read.staff_name, _day(read.created_at))))
            out += [_Page(f"upload {i}", label, lambda i=i: db.query(F.data).filter(F.id == i).scalar()) for (i,) in files]
    return out


def _draw(trip: models.Trip, photos: list[tuple[str, bytes]], smaller: bool = False) -> tuple[bytes, int]:
    """(the PDF, its pages): one photo to an A4 page, turned to suit it, with a line saying what it is."""
    with fitz.open() as doc:
        for label, data in photos:
            try:
                picture = fitz.Pixmap(data)
                wide = picture.width > picture.height
                if smaller:
                    if picture.alpha:
                        picture = fitz.Pixmap(picture, 0)
                    data = picture.tobytes("jpeg", jpg_quality=60)
                width, height = A4[::-1] if wide else A4
                page = doc.new_page(width=width, height=height)
                page.insert_text((MARGIN, MARGIN + 8), f"{trip.trip_id} · {label}", fontsize=9)
                page.insert_image(fitz.Rect(MARGIN, MARGIN + CAPTION - 8, width - MARGIN, height - MARGIN), stream=data)
            except Exception as exc:  # noqa: BLE001: one bad photo mustn't cost the others
                _log.warning("a paper of %s couldn't go into its PDF: %s", trip.trip_id, type(exc).__name__)
        return (doc.tobytes(garbage=3, deflate=True), doc.page_count) if doc.page_count else (b"", 0)


def keep(trip_id: int, by: str | None = None) -> None:
    """Brings the trip's PDF up to date. In its own session, and never raises:
    a problem here must not undo the save it follows."""
    try:
        with SessionLocal() as db:
            _keep(db, trip_id, by)
    except Exception:  # noqa: BLE001
        _log.exception("the PDF record of trip %s couldn't be made", trip_id)


def _keep(db: Session, trip_id: int, by: str | None) -> None:
    T, D = models.Trip, models.TripRecordPdf
    # Locked: two saves at once make it one after the other.
    trip = db.query(T).filter(T.id == trip_id).with_for_update().first()
    if trip is None or trip.sheet is None:
        return
    row = db.query(D).filter(D.trip_id == trip_id).first()
    if row is not None and (trip.verification_status == "verified" or trip.is_invoiced):
        return
    pages = _pages(db, trip)
    mark = hashlib.sha256(json.dumps([p.key + p.label for p in pages]).encode()).hexdigest()
    if row is not None and row.fingerprint == mark:
        return
    if not pages:
        if row is not None:
            db.delete(row)
            db.commit()
        return
    photos, seen = [], set()
    for p in pages:
        data = p.load()
        if not data:
            if row is not None:
                _log.warning("a photo of %s is missing, so its PDF is kept as it was", trip.trip_id)
                return
            continue
        same = hashlib.sha256(data).digest()
        if same not in seen:                    # the same photo given twice
            seen.add(same)
            photos.append((p.label, data))
    pdf, count = _draw(trip, photos)
    if len(pdf) > MAX_PDF:
        pdf, count = _draw(trip, photos, smaller=True)
    if not count or len(pdf) > MAX_PDF:
        _log.warning("no PDF kept for %s: %s pages, %s bytes", trip.trip_id, count, len(pdf))
        return
    if row is None:
        row = D(trip_id=trip_id)
        db.add(row)
    row.data, row.size_bytes, row.pages, row.fingerprint = pdf, len(pdf), count, mark
    row.made_at, row.made_by = datetime.now(timezone.utc).replace(tzinfo=None), by
    db.commit()
