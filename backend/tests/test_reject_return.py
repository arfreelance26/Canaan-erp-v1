"""Trip Reconciliation → Reject & Return (2026-12-24): the closing is removed so
the trip is back on Completed Trips; any trip not yet verified; a reason is
required; the sheet stays delivered but is received again; Edit History keeps the reason
and the removed closing figures."""
import secrets
from datetime import date

import pytest


@pytest.fixture()
def closed_trip(db, api):
    import models
    made = []

    def make(with_sheet=False, **extra):
        tag = secrets.token_hex(4).upper()
        t = models.Trip(trip_id=f"PYT-RR-{tag}", booking_reference_no=f"PYT-RR-BK-{tag}",
                        booking_created_date=date(2026, 12, 1), status="Completed",
                        trip_category="LOCAL", container_specification="20 FT CONTAINER",
                        container_number="ABCU1234567", **extra)
        db.add(t)
        db.commit()
        made.append(t.id)
        api.post(f"/trips/{t.id}/close", json={"payment_type": "Credit", "trip_completed_date": "2026-12-05",
                                                 "hire_amount": "29000"})
        db.commit()
        if with_sheet:
            db.add(models.TripSheet(trip_id=t.id, container_number="ABCU1234567"))
        db.query(models.Trip).filter(models.Trip.id == t.id).update(
            {"trip_sheet_collected": True, "trip_sheet_collected_by": "Yard", "trip_sheet_received": True})
        db.commit()
        return t

    yield make
    for tid in made:
        for m in (models.TripEditEvent, models.TripClosure, models.TripSheet):
            db.query(m).filter(m.trip_id == tid).delete()
        db.query(models.Trip).filter(models.Trip.id == tid).delete()
    db.commit()


def _fresh_trip(db, tid):
    import models
    db.commit()
    db.expire_all()
    return db.query(models.Trip).filter(models.Trip.id == tid).first()


def test_returns_trip_to_completed(api, db, closed_trip):
    import models
    t = closed_trip()
    out = api.post(f"/trips/{t.id}/reject-return", json={"reason": "Wrong hire typed"})
    assert out["status"] == "Completed"
    trip = _fresh_trip(db, t.id)
    assert trip.closure is None
    # Still delivered by the yard (skips Sheet Collection); received again.
    assert trip.trip_sheet_collected is True and trip.trip_sheet_collected_by == "Yard"
    assert trip.trip_sheet_received is False
    assert trip.returned_reason == "Wrong hire typed" and trip.returned_by and trip.returned_at
    ev = db.query(models.TripEditEvent).filter_by(trip_id=t.id, event="Trip Returned").one()
    assert ev.remark == "Wrong hire typed"
    assert any(c["field"] == "hire_amount" for c in ev.changes)   # the removed figures are kept
    # It can be closed again.
    api.post(f"/trips/{t.id}/close", json={"payment_type": "Credit", "trip_completed_date": "2026-12-06"})
    again = _fresh_trip(db, t.id)
    assert again.closure is not None and again.returned_reason is None and again.returned_at is None


def test_keeps_an_entered_trip_sheet(api, db, closed_trip):
    import models
    t = closed_trip(with_sheet=True)
    api.post(f"/trips/{t.id}/reject-return", json={"reason": "Recheck"})
    db.commit()
    assert db.query(models.TripSheet).filter_by(trip_id=t.id).count() == 1
    assert db.query(models.TripClosure).filter_by(trip_id=t.id).count() == 0


def test_reason_required(api, closed_trip):
    t = closed_trip()
    r = api.post(f"/trips/{t.id}/reject-return", json={"reason": "   "}, expect=400)
    assert "why" in r["detail"]


def test_verified_trip_refused(api, closed_trip):
    t = closed_trip(verification_status="verified")
    r = api.post(f"/trips/{t.id}/reject-return", json={"reason": "x"}, expect=400)
    assert "verified" in r["detail"]


def test_not_closed_refused(api, db, closed_trip):
    t = closed_trip()
    api.post(f"/trips/{t.id}/reject-return", json={"reason": "first"})
    api.post(f"/trips/{t.id}/reject-return", json={"reason": "again"}, expect=400)
