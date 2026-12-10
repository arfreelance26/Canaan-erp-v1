"""Renewing a login while it's in use (POST /auth/refresh). Every test makes its
own tokens, so logging one out never touches the suite's shared headers."""
import time

from jose import jwt

import security
from conftest import headers_for


def _claims(headers):
    return jwt.get_unverified_claims(headers["Authorization"].removeprefix("Bearer "))


def _renew(client, headers, expect=200):
    res = client.post("/auth/refresh", headers=headers)
    assert res.status_code == expect, res.text
    return {"Authorization": f"Bearer {res.json()['access_token']}"} if expect == 200 else res


def test_a_renewed_login_works_and_stays_the_same_login(client, staff):
    old = headers_for(staff["Maintenance"])
    new = _renew(client, old)
    assert new != old
    assert client.get("/branches", headers=new).status_code == 200
    a, b = _claims(old), _claims(new)
    assert (b["sid"], b["login_at"], b["sub"], b["role"], b["tv"]) == (a["sid"], a["login_at"], a["sub"], a["role"], a["tv"])
    assert b["exp"] >= a["exp"]
    # The old token keeps working until it runs out (a lost reply mustn't log anyone out).
    assert client.get("/branches", headers=old).status_code == 200


def test_logging_out_ends_every_renewed_copy(client, staff):
    old = headers_for(staff["Maintenance"])
    new = _renew(client, old)
    assert client.post("/auth/logout", headers=new).status_code == 204
    assert client.get("/branches", headers=new).status_code == 401
    assert client.get("/branches", headers=old).status_code == 401
    _renew(client, old, expect=401)


def test_no_renewal_after_the_session_limit(client, staff):
    person = staff["Maintenance"]
    stale = security.create_access_token(
        user_id=person.id, name=person.name, role=person.software_designation, staff_id=person.staff_id,
        token_version=person.token_version or 0,
        login_at=int(time.time()) - security.SESSION_MAX_DAYS * 86400 - 60)
    _renew(client, {"Authorization": f"Bearer {stale}"}, expect=401)


def test_a_forced_logout_cannot_be_renewed_away(client, staff, db):
    person = staff["Maintenance"]
    headers = headers_for(person)
    person = db.merge(person)
    person.token_version = (person.token_version or 0) + 1
    db.commit()
    try:
        _renew(client, headers, expect=401)
    finally:
        person.token_version -= 1
        db.commit()


def test_an_expired_or_missing_token_is_refused(client):
    _renew(client, {}, expect=401)
    _renew(client, {"Authorization": "Bearer nonsense"}, expect=401)


def test_renewing_is_not_logged_as_activity():
    import main
    assert "/auth/refresh" in main._ACTIVITY_SKIP
