"""A trip's papers as one PDF in the database (trip_record.py): made with the
trip sheet, follows its papers, holds what was uploaded to be read, and stays
as it is once the trip is verified."""
import json

import fitz
import pytest

import models
import trip_papers
import trip_record
from ai_fill import sheet
from world import add_sheet, build_world, complete_and_close, fresh_trip


@pytest.fixture(autouse=True)
def papers_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TRIP_PAPERS_DIR", str(tmp_path / "papers"))
    return tmp_path / "papers"


@pytest.fixture()
def trip(api):
    t = fresh_trip(api, build_world(api))
    complete_and_close(api, t)
    return t


def photo(shade: int, width=300, height=400) -> bytes:
    pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, width, height))
    pix.clear_with(shade)
    return pix.tobytes("jpeg")


def snap(api, trip, kind, data):
    return api.post(f"/trips/{trip['id']}/papers", files={"file": ("p.jpg", data, "image/jpeg")}, data={"kind": kind})


def record(api, trip):
    return api.get(f"/trips/{trip['id']}/record")


def pdf_text(db, trip) -> list[str]:
    db.rollback()
    data = db.query(models.TripRecordPdf.data).filter(models.TripRecordPdf.trip_id == trip["id"]).scalar()
    with fitz.open(stream=data, filetype="pdf") as doc:
        assert all(len(page.get_images()) == 1 for page in doc)
        return [page.get_text() for page in doc]


def test_made_with_the_sheet_and_follows_its_papers(api, trip, db, client, auth):
    first = snap(api, trip, "other", photo(10, 400, 300))
    snap(api, trip, "sheet", photo(20))
    assert record(api, trip) is None                                # not before the trip sheet
    api.get(f"/trips/{trip['id']}/record/pdf", expect=404)
    add_sheet(api, trip)
    assert db.query(models.TripRecordPdf).filter(models.TripRecordPdf.trip_id == trip["id"]).count() == 1    # nobody had to open it
    pages = pdf_text(db, trip)
    assert len(pages) == 2 and "Actual Trip Sheet" in pages[0] and "Other bill" in pages[1] and trip["trip_id"] in pages[0]

    got = client.get(f"/trips/{trip['id']}/record/pdf", headers=auth("Admin"))
    assert got.status_code == 200 and got.headers["content-type"] == "application/pdf" and got.content.startswith(b"%PDF")

    made = record(api, trip)["made_at"]
    assert record(api, trip)["made_at"] == made                     # nothing changed: not made again
    snap(api, trip, "diesel", photo(30))
    assert record(api, trip)["pages"] == 3
    api.patch(f"/trips/{trip['id']}/papers/{first['id']}", json={"kind": "diesel"})
    assert sum("Diesel bill" in p for p in pdf_text(db, trip)) == 2
    for p in api.get(f"/trips/{trip['id']}/papers"):
        api.delete(f"/trips/{trip['id']}/papers/{p['id']}")
    assert record(api, trip) is None


def test_verified_stays_and_a_lost_photo_file_costs_nothing(api, trip, db, papers_dir):
    snap(api, trip, "sheet", photo(20))
    add_sheet(api, trip)
    made = record(api, trip)
    paper = db.query(models.TripPaper).filter(models.TripPaper.trip_id == trip["id"]).one()
    trip_papers.remove(paper.file_path)
    db.query(models.TripRecordPdf).filter(models.TripRecordPdf.trip_id == trip["id"]).update({"fingerprint": "x"})
    db.commit()
    assert record(api, trip) == made                                # made from what is left would lose the page
    api.post(f"/trips/{trip['id']}/verify")
    assert record(api, trip) == made


def test_uploaded_papers_are_in_it_once(api, trip, db):
    blank = {"value": None, "said": None, "sure": False}
    said = {**dict.fromkeys(("truck", "driver", "date", "place_from", "place_to", "paper_total", "remarks")), "containers": [], "diesel": [], "other_lines": [],
            "unclear": [], "bills": [], "documents": [], "start_km": blank, "end_km": blank, **{k: blank for k in sheet.EXPENSES}}

    def read(data, **over):
        r = models.AiRead(kind="sheet", status="done", staff_name="Reader", said=json.loads(json.dumps({**said, **over})), trip_id=trip["id"])
        db.add(r)
        db.flush()
        db.add(models.AiReadFile(read_id=r.id, file_name="a.jpg", mime="image/jpeg", size_bytes=len(data), data=data))
        db.commit()

    snap(api, trip, "sheet", photo(20))
    read(photo(40))
    read(photo(40))                                                 # generated again
    read(photo(50), truck="KA01AB1234", containers=["MSCU9999999"])                 # another trip's
    add_sheet(api, trip)
    pages = pdf_text(db, trip)
    assert len(pages) == 2 and "Uploaded paper" in pages[1] and "Reader" in pages[1]


def test_a_problem_never_stops_the_save(api, trip, monkeypatch):
    snap(api, trip, "sheet", photo(20))
    monkeypatch.setattr(trip_record, "_draw", lambda *a, **k: 1 / 0)
    add_sheet(api, trip)
    assert api.get(f"/trips/{trip['id']}/sheet") and record(api, trip) is None


def test_too_big_is_made_smaller_and_a_broken_photo_is_left_out(api, trip, monkeypatch):
    snap(api, trip, "sheet", photo(20))
    snap(api, trip, "other", b"\xff\xd8\xff\xe0" + b"0" * 200)
    real, asked = trip_record._draw, []
    monkeypatch.setattr(trip_record, "MAX_PDF", 100)
    monkeypatch.setattr(trip_record, "_draw", lambda *a, **k: asked.append(k) or real(*a, **k))
    add_sheet(api, trip)
    assert asked == [{}, {"smaller": True}] and record(api, trip) is None
    monkeypatch.setattr(trip_record, "MAX_PDF", 25 * 1024 * 1024)
    assert record(api, trip)["pages"] == 1
