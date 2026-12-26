"""Snap To Fill trip papers (2026-12-25): photos of the Actual Trip Sheet,
diesel bills and other bills, saved as files on the server with their details
in trip_papers; listed, opened, re-typed and removed; locked once the trip is
verified; in the Files ZIP backup; the folder goes when the trip is deleted."""
import io
import os
import secrets
import zipfile
from datetime import date

import pytest

JPEG = b"\xff\xd8\xff\xe0" + b"0" * 200


@pytest.fixture(autouse=True)
def papers_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TRIP_PAPERS_DIR", str(tmp_path / "papers"))
    return tmp_path / "papers"


@pytest.fixture()
def trip(db):
    import models
    made = []

    def make(**extra):
        tag = secrets.token_hex(4).upper()
        t = models.Trip(trip_id=f"PYT-TP-{tag}", booking_reference_no=f"PYT-TP-BK-{tag}",
                        booking_created_date=date(2026, 12, 1), status="Completed",
                        trip_category="LOCAL", container_specification="20 FT CONTAINER", **extra)
        db.add(t)
        db.commit()
        made.append(t.id)
        return t

    yield make
    for tid in made:
        db.query(models.TripPaper).filter(models.TripPaper.trip_id == tid).delete()
        db.query(models.Trip).filter(models.Trip.id == tid).delete()
    db.commit()


def _upload(api, tid, kind="sheet", data=JPEG, expect=None):
    return api.post(f"/trips/{tid}/papers", files={"file": ("paper.jpg", data, "image/jpeg")},
                    data={"kind": kind}, expect=expect)


def test_add_list_open_retype_remove(api, trip, papers_dir):
    t = trip()
    sheet = _upload(api, t.id, "sheet")
    diesel = _upload(api, t.id, "diesel")
    other = _upload(api, t.id, "other")
    assert sheet["kind"] == "sheet" and sheet["size"] == len(JPEG) and sheet["taken_by"] and sheet["taken_at"]
    listed = api.get(f"/trips/{t.id}/papers")
    assert [(p["id"], p["kind"]) for p in listed] == [(sheet["id"], "sheet"), (diesel["id"], "diesel"), (other["id"], "other")]

    # A file on disk, in the trip's folder; not in the database.
    files = list((papers_dir / str(t.id)).iterdir())
    assert len(files) == 3 and all(f.read_bytes() == JPEG for f in files)

    res = api.get(f"/trips/{t.id}/papers/{diesel['id']}")
    assert res.content == JPEG and res.headers["content-type"] == "image/jpeg"

    assert api.patch(f"/trips/{t.id}/papers/{other['id']}", json={"kind": "diesel"})["kind"] == "diesel"

    api.call("DELETE", f"/trips/{t.id}/papers/{sheet['id']}", expect=204)
    assert [p["id"] for p in api.get(f"/trips/{t.id}/papers")] == [diesel["id"], other["id"]]
    api.get(f"/trips/{t.id}/papers/{sheet['id']}", expect=404)
    assert len(list((papers_dir / str(t.id)).iterdir())) == 2


def test_kind_and_picture_checked(api, trip):
    t = trip()
    _upload(api, t.id, kind="invoice", expect=422)
    _upload(api, t.id, data=b"%PDF-1.4 not a photo", expect=415)
    _upload(api, t.id, data=b"", expect=415)
    p = _upload(api, t.id, "other")
    api.patch(f"/trips/{t.id}/papers/{p['id']}", json={"kind": "bill"}, expect=422)


def test_actual_trip_sheet_two_photos_at_most(api, trip):
    t = trip()
    _upload(api, t.id, "sheet")
    _upload(api, t.id, "sheet")
    _upload(api, t.id, "sheet", expect=409)
    bill = _upload(api, t.id, "other")
    api.patch(f"/trips/{t.id}/papers/{bill['id']}", json={"kind": "sheet"}, expect=409)


def test_paper_of_other_trip_not_shown(api, trip):
    a, b = trip(), trip()
    p = _upload(api, a.id)
    api.get(f"/trips/{b.id}/papers/{p['id']}", expect=404)
    api.patch(f"/trips/{b.id}/papers/{p['id']}", json={"kind": "other"}, expect=404)
    api.call("DELETE", f"/trips/{b.id}/papers/{p['id']}", expect=404)


def test_limit_per_trip(api, trip, monkeypatch):
    import routers.trips as rt
    monkeypatch.setattr(rt, "PAPERS_PER_TRIP", 2)
    t = trip()
    _upload(api, t.id, "diesel")
    _upload(api, t.id, "other")
    _upload(api, t.id, "other", expect=409)


def test_verified_trip_locked(api, db, trip):
    import models
    t = trip()
    p = _upload(api, t.id, "diesel")
    db.query(models.Trip).filter(models.Trip.id == t.id).update({"verification_status": "verified"})
    db.commit()
    _upload(api, t.id, expect=409)
    api.patch(f"/trips/{t.id}/papers/{p['id']}", json={"kind": "other"}, expect=409)
    api.call("DELETE", f"/trips/{t.id}/papers/{p['id']}", expect=409)
    assert len(api.get(f"/trips/{t.id}/papers")) == 1


def test_missing_trip(api):
    _upload(api, 99999999, expect=404)


def test_in_files_backup(api, trip):
    t = trip()
    p = _upload(api, t.id, "diesel")
    res = api.get("/backup/files")
    with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
        name = f"trip_papers/{t.id}/{p['id']}_diesel.jpg"
        assert zf.read(name) == JPEG
        assert f"trip_papers,{t.id},diesel,{p['id']}_diesel.jpg,{len(JPEG)}" in zf.read("MANIFEST.csv").decode()


def test_folder_goes_when_trip_deleted(api, db, trip, papers_dir):
    import models
    from datetime import datetime
    t = trip()
    _upload(api, t.id, "other")
    assert (papers_dir / str(t.id)).is_dir()
    db.query(models.Trip).filter(models.Trip.id == t.id).update({"deleted_at": datetime(2026, 12, 25)})
    db.commit()
    api.call("DELETE", f"/trips/{t.id}/permanent", expect=204)
    assert not os.path.exists(papers_dir / str(t.id))


def test_paths_cannot_leave_the_folder():
    import trip_papers
    assert trip_papers.read("../../.env") is None
    assert trip_papers.full_path("../main.py") is None


def test_old_database_photos_moved_to_disk(db, trip, papers_dir):
    """The first Snap To Fill kept photos in trip_sheet_photos: on start they
    become "Actual Trip Sheet" files, and the empty old table goes."""
    import models
    from sqlalchemy import text, inspect
    import main
    t = trip()
    db.execute(text("CREATE TABLE trip_sheet_photos (id INT AUTO_INCREMENT PRIMARY KEY, trip_id INT NOT NULL, "
                    "photo LONGBLOB NOT NULL, photo_size INT NOT NULL, taken_by VARCHAR(100), created_at DATETIME)"))
    db.execute(text("INSERT INTO trip_sheet_photos (trip_id, photo, photo_size, taken_by, created_at) "
                    "VALUES (:t, :p, :s, 'Admin User', '2026-12-25 07:39:00')"), {"t": t.id, "p": JPEG, "s": len(JPEG)})
    db.commit()
    main._move_sheet_photos_to_disk()
    db.commit()
    db.expire_all()
    assert "trip_sheet_photos" not in inspect(db.get_bind()).get_table_names()
    p = db.query(models.TripPaper).filter(models.TripPaper.trip_id == t.id).one()
    assert p.kind == "sheet" and p.taken_by == "Admin User" and p.file_size == len(JPEG)
    assert (papers_dir / p.file_path).read_bytes() == JPEG


# ── Edit: cut again by hand; originals kept until the trip is verified ───────

CORNERS = "[[0.1,0.2],[0.9,0.2],[0.9,0.8],[0.1,0.8]]"
FULL, CUT, AGAIN = JPEG + b"full", JPEG + b"cut", JPEG + b"again"


def _cut_upload(api, tid, corners=CORNERS, expect=None):
    return api.post(f"/trips/{tid}/papers", data={"kind": "diesel", "corners": corners}, expect=expect,
                    files={"file": ("p.jpg", CUT, "image/jpeg"), "original": ("o.jpg", FULL, "image/jpeg")})


def _recut(api, tid, pid, data=AGAIN, corners=CORNERS, expect=None):
    return api.put(f"/trips/{tid}/papers/{pid}/image", files={"file": ("p.jpg", data, "image/jpeg")},
                   data={"corners": corners}, expect=expect)


def test_edit_a_cut_photo_keeps_its_original(api, trip, papers_dir):
    t = trip()
    p = _cut_upload(api, t.id)
    assert p["has_original"] and p["corners"][2] == [0.9, 0.8] and p["edited_at"] is None
    url = f"/trips/{t.id}/papers/{p['id']}"
    assert api.get(url).content == CUT and api.get(url + "/original").content == FULL
    out = _recut(api, t.id, p["id"], corners="[[0,0],[1,0],[1,1],[0,1]]")
    assert out["id"] == p["id"] and out["edited_by"] and out["edited_at"] and out["corners"][2] == [1, 1]
    assert api.get(url).content == AGAIN and api.get(url + "/original").content == FULL
    assert len(list((papers_dir / str(t.id)).iterdir())) == 2      # the old cut is gone
    api.delete(url)
    assert not list((papers_dir / str(t.id)).iterdir())


def test_edit_a_whole_photo_makes_it_the_original(api, trip):
    t = trip()
    p = _upload(api, t.id, "other")
    url = f"/trips/{t.id}/papers/{p['id']}"
    assert not p["has_original"]
    api.get(url + "/original", expect=404)
    assert _recut(api, t.id, p["id"])["has_original"]
    assert api.get(url).content == AGAIN and api.get(url + "/original").content == JPEG


def test_bad_edits_change_nothing(api, trip, papers_dir):
    t = trip()
    p = _cut_upload(api, t.id)
    for corners in ("", "nonsense", "[[0,0],[1,0],[1,1]]", "[[0,0],[2,0],[1,1],[0,1]]", '[[0,0],[1,0],[1,1],[0,NaN]]'):
        _recut(api, t.id, p["id"], corners=corners, expect=422)
    _recut(api, t.id, p["id"], data=b"%PDF not a photo", expect=415)
    _recut(api, t.id, 99999999, expect=404)
    _cut_upload(api, t.id, corners="[[5,5]]", expect=422)
    assert api.get(f"/trips/{t.id}/papers/{p['id']}").content == CUT
    assert len(list((papers_dir / str(t.id)).iterdir())) == 2


def test_verifying_deletes_the_originals_and_locks_the_photos(api, db, trip, papers_dir):
    import models
    t = trip()
    p, whole = _cut_upload(api, t.id), _upload(api, t.id, "other")
    db.add(models.TripSheet(trip_id=t.id))
    db.commit()
    api.post(f"/trips/{t.id}/verify")
    now = {x["id"]: x for x in api.get(f"/trips/{t.id}/papers")}
    assert not now[p["id"]]["has_original"] and now[p["id"]]["corners"] is None and whole["id"] in now
    assert sorted(f.read_bytes() for f in (papers_dir / str(t.id)).iterdir()) == sorted([CUT, JPEG])   # the photos stay
    api.get(f"/trips/{t.id}/papers/{p['id']}/original", expect=404)
    _recut(api, t.id, p["id"], expect=409)
