"""2026-12-10: a deleted staff member (an old Auditor login) could still log in,
and was hidden from both Our Staff and the Archive, so nobody could fix it."""
import secrets

import models
from world import create_staff


def _login(client, person, password):
    return client.post("/auth/login", json={"username": person["username"], "password": password})


def test_a_deleted_staff_member_is_locked_out(api, client):
    password = "Pytest#" + secrets.token_hex(6)
    person = create_staff(api, password=password)
    res = _login(client, person, password)
    assert res.status_code == 200, res.text
    headers = {"Authorization": f"Bearer {res.json()['access_token']}"}
    assert client.get("/trucks", headers=headers).status_code == 200

    api.delete(f"/staff/{person['id']}", expect=204)
    # The open session ends, renewing doesn't help, and logging in again is refused like a wrong password.
    gone = client.get("/trucks", headers=headers)
    assert gone.status_code == 401 and "removed" in gone.json()["detail"]
    assert client.post("/auth/refresh", headers=headers).status_code == 401
    again = _login(client, person, password)
    assert again.status_code == 401 and again.json()["detail"] == "Invalid username or password"

    # Restored: works again.
    api.post(f"/staff/{person['id']}/restore")
    assert _login(client, person, password).status_code == 200
    api.post("/auth/lockouts/reset", json={"ip_address": "testclient", "username": person["username"]})


def test_the_archive_lists_deletions_with_no_record(api, db):
    """Deleted without a deletion record: listed on the Archive, and restorable."""
    person = create_staff(api)
    row = db.get(models.Staff, person["id"])
    from datetime import datetime
    row.deleted_at = datetime(2026, 9, 12, 12, 34, 39)          # as an early build / script left it
    db.commit()
    listed = [r for r in api.get("/deletion-approvals?status=Approved&resource_type=Staff") if r["resource_id"] == person["id"]]
    assert len(listed) == 1
    r = listed[0]
    assert r["id"] < 0 and r["requested_by_name"] == "Unknown" and r["resource_name"].endswith(person["name"])
    assert r["approved_at"].startswith("2026-09-12")
    # Not on the Deletion Approvals queue (no resource_type), nor for other kinds.
    assert all(x["id"] > 0 for x in api.get("/deletion-approvals?status=Approved"))
    # The Excel export has it too.
    from openpyxl import load_workbook
    import io
    xlsx = api.client.get("/deletion-approvals/archive-export?resource_type=Staff", headers=api.headers)
    names = [c.value for c in load_workbook(io.BytesIO(xlsx.content)).active["B"]]
    assert r["resource_name"] in names
    # Restoring it brings it back and it leaves the Archive.
    api.post(f"/staff/{person['id']}/restore")
    assert person["id"] not in [x["resource_id"] for x in api.get("/deletion-approvals?status=Approved&resource_type=Staff") if x["id"] < 0]
    # A deletion made now is recorded, so it shows once (the real record, not a stand-in).
    api.delete(f"/staff/{person['id']}", expect=204)
    mine = [x for x in api.get("/deletion-approvals?status=Approved&resource_type=Staff") if x["resource_id"] == person["id"]]
    assert len(mine) == 1 and mine[0]["id"] > 0


def test_a_sold_truck_is_not_on_the_archive(api, db):
    """Sold trucks are kept as removed too, but belong on Our Fleet → Sold Trucks."""
    from datetime import date, datetime
    from world import create_truck
    sold, gone = create_truck(api), create_truck(api)
    for t, kind in ((sold, "Sold"), (gone, None)):
        row = db.get(models.Truck, int(t["id"]))
        row.deleted_at, row.disposal_type = datetime(2026, 11, 2), kind
        if kind:
            row.sold_date = date(2026, 11, 2)
    db.commit()
    stand_ins = {x["resource_id"] for x in api.get("/deletion-approvals?status=Approved&resource_type=Truck") if x["id"] < 0}
    assert int(gone["id"]) in stand_ins and int(sold["id"]) not in stand_ins
