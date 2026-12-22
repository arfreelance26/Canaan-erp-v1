"""ID Forge: the company details on the back of every ID card (Admin only)."""
import models
import settings_store

URL = "/id-forge/company"


DEFAULTS = {**settings_store.DEFAULT_ID_CARD_COMPANY, "seal": None}
# A 1 × 1 PNG.
PNG = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"
       "YPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")


def _clear(db):
    db.query(models.AppSetting).filter(models.AppSetting.key.like("id_card_%")).delete(synchronize_session=False)
    db.query(models.IdCardAsset).delete(synchronize_session=False)
    db.commit()


def test_defaults_then_save_and_read_back(client, db, auth):
    _clear(db)
    try:
        h = auth("Admin")
        r = client.get(URL, headers=h)
        assert r.status_code == 200
        assert r.json() == DEFAULTS

        new = {"address": "  1 Harbour Road, Tuticorin  ", "phone": "0461 1234567",
               "email": "office@example.com", "website": "www.example.com"}
        r = client.put(URL, headers=h, json=new)
        assert r.status_code == 200
        assert r.json()["address"] == "1 Harbour Road, Tuticorin"
        assert client.get(URL, headers=h).json()["phone"] == "0461 1234567"
    finally:
        _clear(db)


def test_blank_or_too_long_is_refused(plain_client, db, auth):
    _clear(db)
    try:
        h = auth("Admin")
        ok = dict(settings_store.DEFAULT_ID_CARD_COMPANY)
        r = plain_client.put(URL, headers=h, json={**ok, "email": "   "})
        assert r.status_code == 400 and "email" in r.json()["detail"]
        r = plain_client.put(URL, headers=h, json={**ok, "address": "x" * 251})
        assert r.status_code == 422
        assert plain_client.get(URL, headers=h).json() == DEFAULTS
    finally:
        _clear(db)


def test_seal_is_saved_kept_and_removed(client, plain_client, db, auth):
    """2026-12-22: the company seal (front, above Issuing Authority) is set in Edit Profile."""
    _clear(db)
    try:
        h = auth("Admin")
        ok = dict(settings_store.DEFAULT_ID_CARD_COMPANY)
        assert client.put(URL, headers=h, json={**ok, "seal": PNG}).json()["seal"] == PNG
        # Saving the text details without sending the seal keeps it.
        r = client.put(URL, headers=h, json={**ok, "phone": "0461 7654321"})
        assert r.json()["seal"] == PNG and r.json()["phone"] == "0461 7654321"
        # Not a picture, broken, or too big: refused, the old seal stays.
        for bad in ("hello", "data:image/gif;base64,R0lGOD", "data:image/png;base64,***",
                    "data:image/png;base64," + "A" * 2_900_000):
            assert plain_client.put(URL, headers=h, json={**ok, "seal": bad}).status_code in (400, 422)
        assert client.get(URL, headers=h).json()["seal"] == PNG
        # null removes it.
        assert client.put(URL, headers=h, json={**ok, "seal": None}).json()["seal"] is None
        assert client.get(URL, headers=h).json() == {**DEFAULTS, "phone": ok["phone"]}
    finally:
        _clear(db)


def test_only_admin(plain_client, auth):
    for role in ("Maintenance", "Commercial Manager", "Auditor"):
        h = auth(role)
        assert plain_client.get(URL, headers=h).status_code == 403
        assert plain_client.put(URL, headers=h, json=settings_store.DEFAULT_ID_CARD_COMPANY).status_code == 403
    assert plain_client.get(URL).status_code == 401
