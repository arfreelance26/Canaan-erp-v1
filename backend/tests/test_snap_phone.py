"""Snap To Fill from a phone (routers/snap.py, 2026-12-25): a QR code opens one
trip's camera on one phone, without a login, for 15 minutes; it can add photos
and take back its own, nothing else."""
import secrets
from datetime import datetime, timedelta, timezone

import pytest

from test_trip_papers import JPEG, _upload, papers_dir, trip  # noqa: F401 — fixtures


def _phone(code, device=None):
    return {"X-Snap-Code": code, "X-Snap-Device": device or secrets.token_hex(16)}


@pytest.fixture()
def phone(client):
    """phone(headers, method, path, expect, **kw): a request with no login."""
    def go(headers, method, path, expect=200, **kw):
        res = client.request(method, path, headers=headers, **kw)
        assert res.status_code == expect, f"{method} {path} -> {res.status_code}: {res.text[:300]}"
        return res.json() if res.content else None
    return go


def _send(phone, h, kind="sheet", expect=201, data=JPEG):
    return phone(h, "POST", "/snap/papers", expect, files={"file": ("p.jpg", data, "image/jpeg")}, data={"kind": kind})


def test_scan_photograph_take_back_and_finish(api, staff, trip, phone):
    t = trip()
    link = api.post("/snap/links", json={"trip_id": t.id})
    assert api.get(f"/snap/links/{link['id']}")["state"] == "waiting"

    h = _phone(link["code"])
    opened = phone(h, "POST", "/snap/open")
    assert opened["trip_code"] == t.trip_id and opened["counts"] == {"sheet": 0, "diesel": 0, "other": 0} and opened["room"] == 30
    a, b = _send(phone, h, "sheet"), _send(phone, h, "diesel")
    assert a["taken_by"] == staff["Admin"].name          # whoever showed the QR code

    now = api.get(f"/snap/links/{link['id']}")
    assert now["state"] == "connected" and now["added"] == 2
    assert [(p["id"], p["kind"]) for p in now["papers"]] == [(a["id"], "sheet"), (b["id"], "diesel")]

    phone(h, "DELETE", f"/snap/papers/{a['id']}", 204)
    assert [p["id"] for p in api.get(f"/trips/{t.id}/papers")] == [b["id"]]
    assert phone(h, "POST", "/snap/open")["counts"]["sheet"] == 0     # refreshed: still the same phone

    phone(h, "POST", "/snap/end")
    assert api.get(f"/snap/links/{link['id']}")["state"] == "ended"
    _send(phone, h, expect=410)


def test_the_code_is_never_stored(api, db, trip):
    import models
    link = api.post("/snap/links", json={"trip_id": trip().id})
    db.rollback()   # look afresh: this session read the trip before the link was made
    row = db.query(models.TripPhoneLink).filter_by(id=link["id"]).one()
    assert link["code"] not in str({c.name: getattr(row, c.name) for c in row.__table__.columns})


def test_only_the_first_phone(api, trip, phone):
    link = api.post("/snap/links", json={"trip_id": trip().id})
    first, second = _phone(link["code"]), _phone(link["code"])
    _send(phone, first, expect=410)              # must open the page first
    phone(first, "POST", "/snap/open")
    phone(second, "POST", "/snap/open", 409)
    _send(phone, second, expect=409)
    _send(phone, first)


def test_wrong_missing_and_old_codes(api, db, trip, phone):
    import models
    t = trip()
    phone(_phone("not-a-code"), "POST", "/snap/open", 410)
    phone({}, "POST", "/snap/open", 410)
    link = api.post("/snap/links", json={"trip_id": t.id})
    h = _phone(link["code"])
    phone(h, "POST", "/snap/open")
    db.query(models.TripPhoneLink).filter_by(id=link["id"]).update(
        {"expires_at": datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=1)})
    db.commit()
    _send(phone, h, expect=410)
    assert api.get(f"/snap/links/{link['id']}")["state"] == "ended"


def test_a_new_code_or_stop_ends_the_old_one(api, trip, phone):
    t = trip()
    one = api.post("/snap/links", json={"trip_id": t.id})
    h1 = _phone(one["code"])
    phone(h1, "POST", "/snap/open")
    two = api.post("/snap/links", json={"trip_id": t.id})
    _send(phone, h1, expect=410)
    h2 = _phone(two["code"])
    phone(h2, "POST", "/snap/open")
    api.post(f"/snap/links/{two['id']}/end")
    _send(phone, h2, expect=410)


def test_the_phone_can_touch_nothing_else(api, client, trip, phone):
    t, other = trip(), trip()
    office, elsewhere = _upload(api, t.id, "diesel"), _upload(api, other.id, "other")
    link = api.post("/snap/links", json={"trip_id": t.id})
    h = _phone(link["code"])
    phone(h, "POST", "/snap/open")
    phone(h, "DELETE", f"/snap/papers/{office['id']}", 404)       # the office's own photo
    phone(h, "DELETE", f"/snap/papers/{elsewhere['id']}", 404)    # another trip's
    for path in (f"/trips/{t.id}/papers", f"/trips/{t.id}", f"/snap/links/{link['id']}"):
        assert client.get(path, headers=h).status_code == 401, path
        assert client.get(path, headers={"Authorization": f"Bearer {link['code']}"}).status_code == 401, path


def test_same_limits_as_the_office(api, db, trip, phone):
    t = trip()
    link = api.post("/snap/links", json={"trip_id": t.id})
    h = _phone(link["code"])
    phone(h, "POST", "/snap/open")
    _send(phone, h), _send(phone, h)
    _send(phone, h, expect=409)                              # two trip sheet photos at most
    _send(phone, h, "other", expect=415, data=b"%PDF-1.4 not a photo")
    _send(phone, h, "selfie", expect=422)
    t.verification_status = "verified"
    db.commit()
    _send(phone, h, "other", expect=409)
    phone(h, "POST", "/snap/open", 409)
    api.post("/snap/links", json={"trip_id": t.id}, expect=409)


def test_links_are_private_and_a_frozen_account_stops_them(api, api_as, db, staff, trip, phone):
    import models
    t = trip()
    accounts = api_as("Accounts")
    link = accounts.post("/snap/links", json={"trip_id": t.id})
    api.get(f"/snap/links/{link['id']}", expect=404)
    api.post(f"/snap/links/{link['id']}/end", expect=404)
    h = _phone(link["code"])
    phone(h, "POST", "/snap/open")
    q = db.query(models.Staff).filter(models.Staff.id == staff["Accounts"].id)
    q.update({"frozen_at": datetime.now(timezone.utc).replace(tzinfo=None)})
    db.commit()
    try:
        _send(phone, h, expect=410)
    finally:
        q.update({"frozen_at": None})
        db.commit()


def test_making_a_code_needs_a_login(client, trip):
    assert client.post("/snap/links", json={"trip_id": trip().id}).status_code == 401


def test_every_phone_route_needs_the_code(app, plain_client):
    from routers.snap import phone_router
    routes = [(m, r.path) for r in phone_router.routes for m in r.methods]
    assert len(routes) == 5      # a new one must be thought about here, and in test_contract.PUBLIC
    for method, path in routes:
        for headers in ({}, _phone("wrong-code")):
            kw = {"files": {"file": ("p.jpg", JPEG, "image/jpeg")}, "data": {"corners": "[]"}} if path.endswith(("/papers", "/image")) else {}
            res = plain_client.request(method, path.replace("{paper_id}", "1"), headers=headers, **kw)
            assert res.status_code == 410, f"{method} {path} -> {res.status_code}"


def test_the_phone_edits_its_own_photo_only(api, trip, phone):
    t = trip()
    office = _upload(api, t.id, "other")
    link = api.post("/snap/links", json={"trip_id": t.id})
    h = _phone(link["code"])
    phone(h, "POST", "/snap/open")
    corners = "[[0.1,0.1],[0.9,0.1],[0.9,0.9],[0.1,0.9]]"
    mine = phone(h, "POST", "/snap/papers", 201, data={"kind": "sheet", "corners": corners},
                 files={"file": ("p.jpg", JPEG, "image/jpeg"), "original": ("o.jpg", JPEG + b"full", "image/jpeg")})
    assert mine["has_original"] and mine["corners"][0] == [0.1, 0.1]
    body = {"files": {"file": ("p.jpg", JPEG + b"cut", "image/jpeg")}, "data": {"corners": corners}}
    out = phone(h, "PUT", f"/snap/papers/{mine['id']}/image", **body)
    assert out["edited_by"] and api.get(f"/trips/{t.id}/papers/{mine['id']}").content == JPEG + b"cut"
    phone(h, "PUT", f"/snap/papers/{office['id']}/image", 404, **body)


def test_a_refreshed_phone_still_knows_what_it_sent(api, trip, phone):
    t = trip()
    h = _phone(api.post("/snap/links", json={"trip_id": t.id})["code"])
    assert phone(h, "POST", "/snap/open")["added"] == 0
    _send(phone, h)
    _send(phone, h, "diesel")
    assert phone(h, "POST", "/snap/open")["added"] == 2
