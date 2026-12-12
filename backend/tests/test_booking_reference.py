"""Booking Reference No (2026-12-12): the next number follows the highest one
used for that booking date (deleted and date-edited trips included), and a
taken number on save moves on to the next free one instead of failing."""
import secrets

import pytest
from datetime import date, datetime, timedelta

from world import fresh_trip


def _ref(day: date, n: int) -> str:
    fy = day.year if day.month >= 4 else day.year - 1
    return f"CGI/{day:%d%m%y}/{n:03d}/{str(fy)[2:]}-{str(fy + 1)[2:]}"


def test_numbers_follow_the_highest_and_never_clash(api, db, world):
    import models
    day = date(2003, 1, 1) + timedelta(days=secrets.randbelow(80))   # a day no other test books
    nxt = lambda d=day: api.get("/trips/next-booking-ref", params={"date": d.isoformat()})["booking_reference_no"]  # noqa: E731
    assert nxt() == _ref(day, 1) and _ref(day, 1).endswith("/02-03")

    a = fresh_trip(api, world, booking_reference_no=_ref(day, 1), booking_created_date=day.isoformat())
    assert a["booking_reference_no"] == _ref(day, 1)
    # A form still showing 001 (someone saved first): saved as the next free number.
    b = fresh_trip(api, world, booking_reference_no=_ref(day, 1), booking_created_date=day.isoformat())
    assert b["booking_reference_no"] == _ref(day, 2)

    # A's date edited later: its reference stays, and the date's numbering goes on past it.
    row = db.get(models.Trip, a["id"])
    row.booking_created_date = day - timedelta(days=1)
    db.commit()
    assert db.get(models.Trip, a["id"]).booking_reference_no == _ref(day, 1)
    assert nxt() == _ref(day, 3)
    # A deleted trip keeps its number too.
    db.get(models.Trip, b["id"]).deleted_at = datetime.now()
    db.commit()
    assert nxt() == _ref(day, 3)

    # A reference made for another day is redone for the trip's own booking date.
    other = day + timedelta(days=200)
    c = fresh_trip(api, world, booking_reference_no=_ref(day, 9), booking_created_date=other.isoformat())
    assert c["booking_reference_no"] == _ref(other, 1)

    # A typed (non-CGI) reference that's taken is still refused.
    with pytest.raises(AssertionError, match="400.*already exists"):
        fresh_trip(api, world, booking_reference_no=world.trip["booking_reference_no"])
