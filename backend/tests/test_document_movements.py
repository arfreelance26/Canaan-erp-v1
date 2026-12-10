"""Connect → Document Movement (2026-12-09): hand documents to someone, they
confirm, hand back, the sender confirms; late tag; who sees and does what."""
from datetime import date, timedelta

import models
import work_report

TODAY = date.today()


def _body(staff, to="Yard Coordinator", **kw):
    return {"items": [{"name": "RC", "doc_number": "TN69AB1234"}, {"name": "Insurance", "doc_number": "POL-9"}],
            "reason": "FC renewal at RTO", "receiver_id": staff[to].id, "sent_date": TODAY.isoformat(),
            "needs_return": True, "expected_return": (TODAY + timedelta(days=3)).isoformat(), **kw}


def test_the_whole_round_trip(api, api_as, staff, db):
    acm, yc = api_as("Assistant Commercial Manager"), api_as("Yard Coordinator")
    m = acm.post("/document-movements", json=_body(staff), expect=201)
    base = f"/document-movements/{m['id']}"
    assert m["code"].startswith("DM-") and m["status"] == "sent" and m["sender_name"] == staff["Assistant Commercial Manager"].name
    assert len(m["items"]) == 2 and m["can_edit"] and not m["can_receive"]

    # The receiver sees it in their bell and confirms.
    assert any(a["id"] == m["id"] and a["action"] == "receive" for a in yc.get("/document-movements/my-actions"))
    acm.put(f"{base}/receive", expect=403)                       # only the receiver
    yc.put(f"{base}/hand-back", json={}, expect=409)             # not yet received
    got = yc.put(f"{base}/receive")
    assert got["status"] == "received" and got["can_hand_back"]
    acm.put(base, json=_body(staff), expect=409)                 # locked once received
    acm.delete(base, expect=409)

    back = yc.put(f"{base}/hand-back", json={"note": "RTO kept nothing"})
    assert back["status"] == "returning" and back["hand_back_note"] == "RTO kept nothing"
    assert any(a["id"] == m["id"] and a["action"] == "confirm_return" for a in acm.get("/document-movements/my-actions"))
    yc.put(f"{base}/confirm-return", expect=403)                 # only the sender
    done = acm.put(f"{base}/confirm-return")
    assert done["status"] == "returned" and done["returned_by_name"]

    # Who sees it: sender, receiver, Admin — not a bystander; the Auditor can't open the page.
    assert m["id"] in [r["id"] for r in yc.get("/document-movements")]
    assert m["id"] in [r["id"] for r in api.get("/document-movements")]
    assert m["id"] not in [r["id"] for r in api_as("Accounts").get("/document-movements")]
    api_as("Auditor").get("/document-movements", expect=403)

    db.rollback()
    assert work_report.resolve_records(db, [{"record": m["id"], "lookup": "dmove"}])[0]["record"] == m["code"]


def test_not_coming_back_ends_when_received(api_as, staff):
    acm, yc = api_as("Assistant Commercial Manager"), api_as("Yard Coordinator")
    m = acm.post("/document-movements", json=_body(staff, needs_return=False, expected_return=None), expect=201)
    assert m["expected_return"] is None
    assert yc.put(f"/document-movements/{m['id']}/receive")["status"] == "kept"


def test_edit_delete_and_checks(api_as, staff):
    acm = api_as("Assistant Commercial Manager")
    acm.post("/document-movements", json=_body(staff, receiver_id=staff["Assistant Commercial Manager"].id), expect=400)
    acm.post("/document-movements", json=_body(staff, expected_return=None), expect=400)
    acm.post("/document-movements", json=_body(staff, sent_date=(TODAY + timedelta(days=1)).isoformat()), expect=400)
    acm.post("/document-movements", json=_body(staff, receiver_id=staff["Auditor"].id), expect=400)
    acm.post("/document-movements", json=_body(staff, items=[]), expect=422)
    m = acm.post("/document-movements", json=_body(staff), expect=201)
    api_as("Yard Coordinator").put(f"/document-movements/{m['id']}", json=_body(staff), expect=403)
    edited = acm.put(f"/document-movements/{m['id']}", json=_body(staff, to="Maintenance", reason="Permit"))
    assert edited["receiver_id"] == staff["Maintenance"].id and edited["reason"] == "Permit"
    acm.delete(f"/document-movements/{m['id']}")
    assert m["id"] not in [r["id"] for r in acm.get("/document-movements")]


def test_late_when_not_back_by_the_date(api_as, staff, db):
    acm, yc = api_as("Assistant Commercial Manager"), api_as("Yard Coordinator")
    m = acm.post("/document-movements", json=_body(staff, expected_return=TODAY.isoformat()), expect=201)
    yc.put(f"/document-movements/{m['id']}/receive")
    row = db.get(models.DocumentMovement, m["id"])
    row.sent_date, row.expected_return = TODAY - timedelta(days=5), TODAY - timedelta(days=1)
    db.commit()
    mine = [a for a in yc.get("/document-movements/my-actions") if a["id"] == m["id"]]
    assert mine and mine[0]["late"] and mine[0]["action"] == "late"


def test_edit_history(api, api_as, staff):
    acm, yc = api_as("Assistant Commercial Manager"), api_as("Yard Coordinator")
    m = acm.post("/document-movements", json=_body(staff), expect=201)
    base = f"/document-movements/{m['id']}"
    acm.put(base, json=_body(staff, reason="Permit renewal"))
    yc.put(f"{base}/receive")
    yc.put(f"{base}/hand-back", json={"note": "All back"})
    acm.put(f"{base}/confirm-return")
    events = [e for e in api.get("/document-movements/edit-history") if e["record"] == m["code"]]
    assert [e["event"] for e in events] == ["Return confirmed", "Handed back", "Received", "Edited", "Created"]
    assert events[3]["details"] == "Reason: FC renewal at RTO → Permit renewal"
    assert "Note: All back" in events[1]["details"] and events[2]["actor_role"] == "Yard Coordinator"
    acm.get("/document-movements/edit-history", expect=403)


def test_report(api, api_as, staff):
    acm, yc = api_as("Assistant Commercial Manager"), api_as("Yard Coordinator")
    m = acm.post("/document-movements", json=_body(staff), expect=201)
    yc.put(f"/document-movements/{m['id']}/receive")
    params = {"kind": "docmove", "from_date": TODAY.isoformat(), "to_date": TODAY.isoformat(), "search": m["code"]}
    rep = api.get("/exports/resource-report/preview", params=params)["report"]
    every = next(t for t in rep["tables"] if t["title"].startswith("EVERY MOVEMENT"))
    assert [r[0] for r in every["rows"]] == [m["code"]]
    assert "RC (TN69AB1234)" in every["rows"][0][2] and rep["items"][0]["title"] == staff["Yard Coordinator"].name
    # Others see only their own; the Auditor can't pull it; the Excel builds.
    mine = api_as("Accounts").get("/exports/resource-report/preview", params=params)["report"]
    assert not next(t for t in mine["tables"] if t["title"].startswith("EVERY MOVEMENT"))["rows"]
    api_as("Auditor").get("/exports/resource-report/preview", params=params, expect=403)
    assert api.client.get("/exports/resource-report", params=params, headers=api.headers).status_code == 200
