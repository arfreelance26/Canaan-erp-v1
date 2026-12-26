"""The services the AI adds to an invoice (ai_fill/invoice.py). Google is never called."""
import json
from datetime import date

import pytest

import models
from ai_fill import invoice as rules
from test_ai_fill import google  # noqa: F401 (fixture)
from world import sheeted_trip

TAX = {"invoice_type": "Tax Invoice"}


@pytest.fixture()
def codes(db):
    """A SAC table of its own, whatever the database had. Put back afterwards."""
    kept = [{c.name: getattr(r, c.name) for c in models.SacCode.__table__.columns} for r in db.query(models.SacCode)]
    db.query(models.SacCode).delete()
    made = {}
    for name, gst, linked, preset in (("TRANSPORT CHARGES", 18, "Hire Amount", "Tax Invoice"), ("LIFT ON", 18, "Lift On / Off", "Tax Invoice"),
                                      ("HALTING", 18, "Halt Pay", None), ("HALTING EXEMPTED", 0, "Halt Pay", "Bill of Supply"),
                                      ("EXEMPTED", 0, "Hire Amount", None), ("ADDITIONAL", 18, "Toll Charges", None)):
        made[name] = models.SacCode(description=name, code="9965", gst_rate=gst, linked_expense=linked, auto_populate_invoice_type=preset)
        db.add(made[name])
    db.commit()
    yield {k: v.id for k, v in made.items()}
    db.rollback()
    db.query(models.SacCode).delete()
    db.bulk_insert_mappings(models.SacCode, kept)
    db.commit()


@pytest.fixture()
def trip(api, world, db, codes):
    return made(api, world, db)


def made(api, world, db, remarks="", halt=0, **costs):
    t = sheeted_trip(api, world)
    db.rollback()
    row = db.get(models.Trip, t["id"])
    row.transport_hire_amount, row.internal_remarks, row.lift_on_remarks = 25500, None, None
    row.closure.party_halt_pay, row.closure.halt_remarks, row.closure.closure_remarks = halt, None, None
    for column in rules._COLUMNS.values():
        if column != "party_halt_pay":
            setattr(row.sheet, column, 0)
    row.sheet.remarks, row.sheet.halt_remarks = remarks or None, None
    for k, v in {"lift_on_off_expense": 960, "toll_charges": 700, **costs}.items():
        setattr(row.sheet, k, v)
    db.commit()
    return row


def pick(sac, figure, amount=None, why="because"):
    return {"sac": sac, "figure": figure, "amount": amount, "why": why}


def test_nothing_to_decide_is_never_asked(api_as, google, trip):  # noqa: F811
    google.asked.clear()
    out = api_as("Accounts").post(f"/ai-fill/invoices/{trip.id}", json=TAX)
    assert out == {"services": [], "not_billed": [{"name": "Toll", "amount": "700.00"}]} and not google.asked


def test_the_ai_names_the_code_and_the_erp_gives_the_amount(api, api_as, google, world, db, codes):  # noqa: F811
    t = made(api, world, db, halt=600, remarks="Party agreed Rs.1,500 for detour. Toll 700 by us.")
    google.asked.clear()
    google.says({"services": [
        pick(codes["HALTING"], "party_halt", 99999), pick(codes["HALTING"], "party_halt"),       # a wrong amount, and twice
        pick(codes["ADDITIONAL"], "remark", 1500), pick(codes["ADDITIONAL"], "remark", 1800),    # the second isn't written anywhere
        pick(codes["ADDITIONAL"], "remark", 700),                                                # the toll in disguise
        pick(codes["LIFT ON"], "lift"), pick(codes["EXEMPTED"], "hire"), pick(999999, "toll"), "nonsense"]})
    accounts = api_as("Accounts")
    out = accounts.post(f"/ai-fill/invoices/{t.id}", json=TAX)
    assert [(s["sac_id"], s["figure"], s["amount"]) for s in out["services"]] == [(codes["HALTING"], "party_halt", "600.00"), (codes["ADDITIONAL"], "remark", "1500.00")]
    assert out["not_billed"] == [{"name": "Toll", "amount": "700.00"}]
    asked = json.loads(google.asked[0]["input"][0]["text"])
    assert asked["on_it"] == ["hire", "lift"] and asked["left"] == {"party_halt": 600, "toll": 700}
    assert {c["id"] for c in asked["codes"]} == {codes["HALTING"], codes["ADDITIONAL"]}          # not a second hire, nor the untaxed halt

    assert accounts.post(f"/ai-fill/invoices/{t.id}", json=TAX) == out and len(google.asked) == 1   # opened again: free
    db.rollback()
    db.get(models.Trip, t.id).closure.party_halt_pay = 900
    db.commit()
    assert accounts.post(f"/ai-fill/invoices/{t.id}", json=TAX)["services"][0]["amount"] == "900.00" and len(google.asked) == 2


def test_a_cost_is_offered_when_this_customer_was_billed_it_before(api, api_as, google, world, db, codes):  # noqa: F811
    before = made(api, world, db, parking_expense=310)
    before_id, customer = before.id, models.Customer(name="PYTEST BILLED BEFORE", customer_type="Shipping")
    db.add(customer)
    db.flush()
    before.customer_id = customer.id
    db.add(models.TripInvoice(trip_id=before_id, invoice_no=f"PT-{before_id}", invoice_date=date.today(), invoice_type="Tax Invoice", services=[
        {"descriptionOfService": "PARKING", "sacCode": "9965", "quantity": "1", "rate": "310"}, {"descriptionOfService": "WASHING", "quantity": "2", "rate": "50"}]))
    db.commit()
    t = made(api, world, db, parking_expense=420)
    t.customer_id = customer.id
    db.commit()
    google.asked.clear()
    google.says({"services": [pick(codes["ADDITIONAL"], "parking"), pick(codes["ADDITIONAL"], "toll")]})
    out = api_as("Accounts").post(f"/ai-fill/invoices/{t.id}", json=TAX)
    asked = json.loads(google.asked[0]["input"][0]["text"])
    assert asked["left"] == {"parking": 420} and asked["earlier"] == {"parking": "billed on 1 of 1"} and asked["earlier_other_lines"] == ["WASHING 100"]
    assert [(s["description"], s["amount"]) for s in out["services"]] == [("ADDITIONAL (PARKING)", "420.00")]     # the toll never was


def test_who_may_and_when(api, api_as, google, trip, db, monkeypatch, world):  # noqa: F811
    url = f"/ai-fill/invoices/{trip.id}"
    api_as("Commercial Manager").post(url, json=TAX, expect=403)
    api.post(url, json={"invoice_type": "Receipt"}, expect=422)
    api.post("/ai-fill/invoices/99999999", json=TAX, expect=404)
    monkeypatch.setenv("GEMINI_ENABLED", "0")
    halted = made(api, world, db, halt=600)
    assert api.post(f"/ai-fill/invoices/{halted.id}", json=TAX)["services"] == []       # switched off: the form still works
    trip.is_invoiced = True
    db.commit()
    api.post(url, json=TAX, expect=409)
