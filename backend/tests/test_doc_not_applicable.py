"""Compliance & Renewals → a truck document marked Not Applicable (Admin only,
with a reason): left out of reminders and counts; undo and renewing bring it back."""
import os
import sys
from datetime import date, timedelta

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
from mark_old_na_documents import is_na_note, mark  # noqa: E402
from world import create_truck  # noqa: E402


def _iso(days=0):
    return (date.today() + timedelta(days=days)).isoformat()


def _reminded(api, reg, kind):
    return any(r["kind"] == kind and r["entity"] == reg for r in api.get("/notifications/reminders"))


def test_not_applicable_is_admin_only_needs_a_reason_and_is_logged(api, api_as):
    truck = create_truck(api)
    url = f"/compliance-records/truck/{truck['id']}/national_permit"
    for role in ("Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance"):
        api_as(role).post(f"{url}/not-applicable", data={"reason": "Runs only inside Tamil Nadu"}, expect=403)
    api.post(f"{url}/not-applicable", data={"reason": " "}, expect=400)
    api.post(f"{url}/not-applicable", data={"reason": "NA"}, expect=400)            # a few words, please
    api.post(f"{url}/not-applicable", data={"reason": "Runs only inside Tamil Nadu"})
    api.post(f"{url}/not-applicable", data={"reason": "Runs only inside Tamil Nadu"}, expect=409)

    mark = api.get(f"/trucks/{truck['id']}")["docs_not_applicable"]["national_permit"]
    assert mark["reason"] == "Runs only inside Tamil Nadu" and mark["by"]
    log = [e for e in api.get("/trucks/compliance-history/all") if e["truck_id"] == truck["id"]]
    assert log[0]["action"] == "Not Applicable" and log[0]["note"] == "Runs only inside Tamil Nadu"

    api_as("Commercial Manager").delete(f"{url}/not-applicable", expect=403)
    api.delete(f"{url}/not-applicable")
    assert not api.get(f"/trucks/{truck['id']}")["docs_not_applicable"]
    api.delete(f"{url}/not-applicable", expect=409)
    log = [e for e in api.get("/trucks/compliance-history/all") if e["truck_id"] == truck["id"]]
    assert log[0]["action"] == "Applicable again" and "Runs only inside Tamil Nadu" in log[0]["note"]


def test_not_applicable_leaves_reminders_and_counts_and_renewing_clears_it(api, db):
    import finance_report
    truck = create_truck(api)
    reg = truck["registration_number"]
    url = f"/compliance-records/truck/{truck['id']}/national_permit"
    api.post(f"{url}/renew", data={"valid_until": _iso(-5)})                          # expired
    assert _reminded(api, reg, "national_permit")
    api.post(f"{url}/not-applicable", data={"reason": "Permit surrendered, local runs only"})
    assert not _reminded(api, reg, "national_permit")
    status = [r for r in api.get("/maintenance/compliance")
              if r["truck_id"] == truck["id"] and r["document"] == "National Permit"]
    assert status[0]["status"] == "Not Applicable"

    # The Compliance & Renewals report counts it on its own, not as expired.
    rep = finance_report._compliance(db, reg, date.today())
    by_doc = next(t for t in rep["tables"] if t["title"].startswith("BY DOCUMENT"))
    row = next(r for r in by_doc["rows"] if r[0]["v"] == "National Permit")
    assert row[1] == 0 and row[6] == 1                                                # expired 0 · not applicable 1

    # Renewing it means the truck has it again.
    api.post(f"{url}/renew", data={"valid_until": _iso(-1)})
    assert not api.get(f"/trucks/{truck['id']}")["docs_not_applicable"]
    assert _reminded(api, reg, "national_permit")


def test_old_na_notes_script(api, db):
    """scripts/mark_old_na_documents.py: "NO NP" typed in the number box becomes Not Applicable."""
    import models
    assert all(is_na_note(x) for x in ("NO NP", "NO NATIONAL PERMIT", "NA", "N/A", "nil", "Not Applicable"))
    assert not any(is_na_note(x) for x in ("TN2607NP0021", "NATIONAL", "", None))

    truck = create_truck(api)
    row = db.query(models.Truck).get(truck["id"])
    row.national_permit_number, row.national_permit_date = "NO NP", None
    db.commit()
    found = [r for r in mark(db, apply=False) if r["truck"] == truck["registration_number"]]
    assert found == [{"truck": truck["registration_number"], "document": "National Permit", "note": "NO NP"}]
    mark(db, apply=True)
    db.expire_all()
    row = db.query(models.Truck).get(truck["id"])
    assert row.doc_not_applicable("national_permit") and row.national_permit_number is None
    assert not [r for r in mark(db, apply=False) if r["truck"] == truck["registration_number"]]
