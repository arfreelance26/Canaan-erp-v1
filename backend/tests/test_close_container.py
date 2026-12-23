"""Container number: optional at Assign Trip, checked, corrected and required at
Close Trip (2026-12-23). A corrected number goes onto the trip and its sheet and
into Edit History."""
import secrets
from datetime import date

import pytest


@pytest.fixture()
def make_trip(db):
    import models
    made = []

    def make(spec="20 FT CONTAINER", **containers):
        tag = secrets.token_hex(4).upper()
        t = models.Trip(trip_id=f"PYT-CC-{tag}", booking_reference_no=f"PYT-CC-BK-{tag}",
                        booking_created_date=date(2026, 12, 1), status="Completed",
                        trip_category="LOCAL", container_specification=spec, **containers)
        db.add(t)
        db.commit()
        db.add(models.TripSheet(trip_id=t.id, container_number=containers.get("container_number")))
        db.commit()
        db.refresh(t)
        made.append(t.id)
        return t

    yield make
    for tid in made:
        for m in (models.TripEditEvent, models.TripClosure, models.TripSheet):
            db.query(m).filter(m.trip_id == tid).delete()
        db.query(models.Trip).filter(models.Trip.id == tid).delete()
    db.commit()


BODY = {"payment_type": "Credit", "trip_completed_date": "2026-12-05"}


def _fresh(db, model, tid):
    db.commit()   # end the old read snapshot (MySQL repeatable read), then read again
    db.expire_all()
    return db.query(model).filter(model.trip_id == tid).first() if model.__name__ != "Trip" \
        else db.query(model).filter(model.id == tid).first()


def test_close_requires_container_number(api, make_trip):
    t = make_trip()
    r = api.post(f"/trips/{t.id}/close", json=BODY, expect=400)
    assert "Container Number" in r["detail"]


def test_close_saves_number_on_trip_sheet_and_history(api, db, make_trip):
    import models
    t = make_trip(container_number="ABCU1234567")
    api.post(f"/trips/{t.id}/close", json={**BODY, "container_number": "tgcu 7654321"})
    trip = _fresh(db, models.Trip, t.id)
    assert trip.container_number == "TGCU7654321"
    assert _fresh(db, models.TripSheet, t.id).container_number == "TGCU7654321"
    assert _fresh(db, models.TripClosure, t.id).container_no == "TGCU7654321"
    db.commit()
    ev = db.query(models.TripEditEvent).filter_by(trip_id=t.id, event="Trip Closed").one()
    assert {"field": "container_number", "old": "ABCU1234567", "new": "TGCU7654321"} in ev.changes


def test_close_keeps_number_when_not_sent(api, db, make_trip):
    import models
    t = make_trip(container_number="ABCU1234567")
    api.post(f"/trips/{t.id}/close", json=BODY)
    assert _fresh(db, models.Trip, t.id).container_number == "ABCU1234567"


def test_close_refuses_bad_shape(api, make_trip):
    t = make_trip()
    api.post(f"/trips/{t.id}/close", json={**BODY, "container_number": "AB12"}, expect=422)


def test_twin_needs_both(api, db, make_trip):
    import models
    t = make_trip(spec="2 X 20 FEET CONTAINERS", container_number_1="ABCU1234567")
    api.post(f"/trips/{t.id}/close", json=BODY, expect=400)
    api.post(f"/trips/{t.id}/close", json={**BODY, "container_number_2": "XYZU7654321"})
    trip = _fresh(db, models.Trip, t.id)
    assert (trip.container_number_1, trip.container_number_2) == ("ABCU1234567", "XYZU7654321")


def test_open_load_needs_no_container(api, make_trip):
    t = make_trip(spec="OPEN LOAD CARGO")
    api.post(f"/trips/{t.id}/close", json=BODY)


def test_assign_without_container_is_allowed():
    import schemas
    assert schemas.TripCreate.model_fields["container_number"].is_required() is False


def test_container_in_use(api, db, make_trip):
    import models
    other = make_trip(container_number="DUPU1234567")
    other_row = db.query(models.Trip).get(other.id)
    other_row.status = "On-Transit"
    db.commit()
    me = make_trip()
    hits = api.get("/trips/container-in-use", params={"numbers": "dupu1234567", "exclude": me.id})
    assert [h["tripId"] for h in hits] == [other.trip_id]
    assert api.get("/trips/container-in-use", params={"numbers": "DUPU1234567", "exclude": other.id}) == []
