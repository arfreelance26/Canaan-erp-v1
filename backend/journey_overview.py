"""Journey Overview Report (Reports Center, and Journey Profitability's journey
window): one journey - an Outstation trip and the Return Loads attached to it -
from booking to profit, as one designed PDF (frontend/src/lib/journey-overview-pdf.ts).

Everything comes from what already exists, so the report says what the pages say:
  - each trip's own story: trip_overview.collect (forms, timeline, sheet hand-over,
    repairs, verification, invoice) - without the map service (no credits);
  - the journey's money and parts: journey_pl.compute (the same numbers as
    Journey Profitability: each trip's P&L, the empty running on the sheet by
    leg, the km between sheets);
  - the plan: journey.planned (the km the sheet should cover, leg by leg);
  - the truck's sheets just before and after the journey (the odometer).

An Outstation trip with no Return Load is a journey of one (its run back to base
is part of its story). Any other trip (Local, Return Load on its own) has no journey.
"""
from __future__ import annotations

from datetime import date

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import journey
from categories import JOURNEY_CATS, takes_return
import models
import trip_overview


def head_of(db: Session, trip: models.Trip) -> models.Trip | None:
    """The journey a trip belongs to: its Outstation trip (None: not on a journey)."""
    if takes_return(trip.trip_category):
        return trip
    if trip.trip_category == "RETURN TRIP":
        return journey.root(db, trip)
    return None


def find(db: Session, q: str) -> models.Trip | None:
    """The head of the journey of a trip ID (TRP-2625 opens TRP-2624's journey)."""
    t = trip_overview.find(db, q)
    return head_of(db, t) if t is not None else None


def search(db: Session, q: str, limit: int = 12) -> list[dict]:
    """Journeys to pick from: any of their trips by trip ID, booking or container
    no (latest first when empty). One row per journey."""
    q = (q or "").strip()
    base = trip_overview._live(db).filter(models.Trip.trip_category.in_([*JOURNEY_CATS, "RETURN TRIP"]))
    if q:
        like = f"%{q}%"
        conds = [models.Trip.trip_id.ilike(like), models.Trip.booking_reference_no.ilike(like),
                 models.Trip.container_number.ilike(like)]
        if q.isdigit():
            conds.append(models.Trip.trip_id.ilike(f"%-{q}"))
        base = base.filter(or_(*conds)).order_by(func.length(models.Trip.trip_id), models.Trip.id.desc())
    else:
        base = base.order_by(models.Trip.id.desc())
    heads: dict[int, models.Trip] = {}
    for t in base.limit(limit * 3).all():
        h = head_of(db, t)
        if h is not None and h.id not in heads:
            heads[h.id] = h
        if len(heads) >= limit:
            break
    out = []
    regs = trip_overview._truck_regs(db, {h.vehicle_id for h in heads.values()})
    for h in heads.values():
        ms = journey.members(db, h)
        stops = [ms[0].origin or "?"] + [x for m in ms for x in ((m.origin or "?"), (m.destination or "?"))][1:]
        chain = [stops[0]]
        for s in stops[1:]:
            if s.strip().upper() != chain[-1].strip().upper():
                chain.append(s)
        out.append({"id": h.id, "trip_id": h.trip_id, "trips": [m.trip_id for m in ms], "route": chain,
                    "date": trip_overview._iso(h.scheduled_date), "status": h.status or "",
                    "truck": regs.get(h.vehicle_id or "", h.vehicle_id or "")})
    return out


def _day(db: Session, head: models.Trip) -> date | None:
    """The day Profitability counts the journey on: its Outstation trip's completed day."""
    from routers.pl_summary import TRIP_DAY
    if head.sheet is None:
        return None
    return (db.query(TRIP_DAY).select_from(models.TripSheet)
            .join(models.Trip, models.Trip.id == models.TripSheet.trip_id)
            .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.TripSheet.trip_id)
            .filter(models.TripSheet.trip_id == head.id).scalar())


def _money(db: Session, head: models.Trip) -> dict | None:
    """The journey's row of Journey Profitability (Advanced mode), on its day."""
    import journey_pl
    day = _day(db, head)
    if day is None:
        return None
    try:
        res = journey_pl.compute(db, day, day, "Advanced", search=head.trip_id or "")
    except Exception:
        import logging
        logging.getLogger(__name__).exception("Journey Overview: P&L for %s failed", head.trip_id)
        return None
    row = next((j for j in res["journeys"] if j["head_trip_db_id"] == head.id), None)
    return {**row, "mode": "Advanced", "day": day.isoformat()} if row else None


def collect(db: Session, head: models.Trip, user=None) -> dict:
    ms = journey.members(db, head)
    trips = [trip_overview.collect(db, m, user, with_api_km=False) for m in ms]
    plan = journey.planned(db, head)
    first = trips[0]
    # The head's sheet holds the whole journey: the sheets around it are the journey's.
    nb = first["neighbours"]
    return {
        "head": {"id": head.id, "trip_id": head.trip_id, "status": head.status or "", "origin": head.origin or "",
                 "destination": head.destination or "", "is_journey": len(ms) > 1,
                 "no_return_confirmed_by": getattr(head, "no_return_confirmed_by", None)},
        "names": first["names"],
        "drivers": sorted({t["names"]["driver"] for t in trips if t["names"]["driver"]}),
        "customers": [t["names"]["customer"] for t in trips],
        "truck": first["truck"],
        "trips": trips,
        "plan": {"km": plan["km"], "legs": plan["legs"], "text": plan["text"],
                 "home_unknown": plan["home_unknown"]} if plan else None,
        "journey": first["journey"],
        "money": _money(db, head),
        "before": nb["before"], "after": nb["after"],
    }
