"""Verify Trip's alert (GET /trips/{id}/pricing-check): new customer, new route
(added within 30 days of booking, or its first trip), and no Final Customer
Pricing on this customer's own route."""
import secrets
from datetime import date, datetime

import pytest


@pytest.fixture()
def setup(db):
    import models
    made = []

    def add(obj):
        db.add(obj)
        db.commit()
        db.refresh(obj)
        made.append(obj)
        return obj

    def trip(customer, dest, day, code_tag=None):
        tag = code_tag or secrets.token_hex(4).upper()
        return add(models.Trip(
            trip_id=f"PYT-PC-{tag}", booking_reference_no=f"PYT-PC-BK-{tag}",
            booking_created_date=day, status="Assigned", trip_category="LOCAL",
            customer_id=customer.id if customer else None,
            customer_destination_id=dest.id if dest else None,
            destination=(dest.destination_name if dest else "SOMEWHERE"),
        ))

    yield add, trip
    for obj in reversed(made):
        db.delete(db.merge(obj))
    db.commit()


def test_new_customer_new_route_no_final(api, setup):
    import models
    add, trip = setup
    cust = add(models.Customer(name=f"PYT PC NEW {secrets.token_hex(3)}", created_at=datetime(2026, 12, 1)))
    dest = add(models.CustomerDestination(customer_id=cust.id, destination_name="PYT ERODE", created_at=datetime(2026, 12, 5)))
    t = trip(cust, dest, date(2026, 12, 10))
    d = api.get(f"/trips/{t.id}/pricing-check")
    assert d["oneOff"] is False
    assert d["customerNew"] is True and d["customerAddedOn"] == "2026-12-01"
    assert d["routeLinked"] is True and d["routeNew"] is True and d["firstTripOnRoute"] is True
    assert d["hasFinalPricing"] is False


def test_old_customer_old_route_with_final(api, setup):
    import models
    add, trip = setup
    cust = add(models.Customer(name=f"PYT PC OLD {secrets.token_hex(3)}", created_at=datetime(2026, 1, 1)))
    dest = add(models.CustomerDestination(customer_id=cust.id, destination_name="PYT SALEM", created_at=datetime(2025, 1, 1)))
    trip(cust, dest, date(2026, 6, 1))                      # an earlier trip on the route
    t = trip(cust, dest, date(2026, 12, 10))
    add(models.FinalCustomerPricing(customer_id=cust.id, customer_destination_id=dest.id,
                                    customer_destination="PYT SALEM", accounts_hire_amount=10000))
    d = api.get(f"/trips/{t.id}/pricing-check")
    assert d["customerNew"] is False
    assert d["routeNew"] is False and d["firstTripOnRoute"] is False
    assert d["hasFinalPricing"] is True


def test_price_on_another_customers_route_does_not_count(api, setup):
    """Routes belong to one customer: another customer's price for the same place is not this one's."""
    import models
    add, trip = setup
    a = add(models.Customer(name=f"PYT PC A {secrets.token_hex(3)}", created_at=datetime(2026, 1, 1)))
    b = add(models.Customer(name=f"PYT PC B {secrets.token_hex(3)}", created_at=datetime(2026, 1, 1)))
    da = add(models.CustomerDestination(customer_id=a.id, destination_name="PYT KARUR"))
    db_ = add(models.CustomerDestination(customer_id=b.id, destination_name="PYT KARUR"))
    add(models.FinalCustomerPricing(customer_id=b.id, customer_destination_id=db_.id,
                                    customer_destination="PYT KARUR", accounts_hire_amount=9000))
    t = trip(a, da, date(2026, 12, 10))
    assert api.get(f"/trips/{t.id}/pricing-check")["hasFinalPricing"] is False


def test_unlinked_route_and_one_off(api, setup):
    import models
    add, trip = setup
    cust = add(models.Customer(name=f"PYT PC U {secrets.token_hex(3)}", created_at=datetime(2026, 1, 1)))
    d = api.get(f"/trips/{trip(cust, None, date(2026, 12, 10)).id}/pricing-check")
    assert d["routeLinked"] is False and d["hasFinalPricing"] is None
    assert api.get(f"/trips/{trip(None, None, date(2026, 12, 10)).id}/pricing-check") == {"oneOff": True}
    api.get("/trips/999999999/pricing-check", expect=404)
