"""A journey: an Outstation trip and the Return Loads attached after it on the
Assign Trip form (trips.return_of_trip_id, chains allowed).

The rule (decided 2026-11-23, the way staff already work): the Outstation trip's
sheet holds the km of the WHOLE journey - Start KM where it starts, End KM where
the truck is when the last Return Load ends - and its Return Loads' sheets carry
no km. An Outstation trip with no Return Load ends back at base (or wherever the
next Outstation trip's empty run took it), so the next trip adds nothing.

planned()  - the km the journey should run, leg by leg (Auto Calculate / the
             expected-km check): this trip's Approx KM, then for each Return
             Trip its empty run + its Approx KM; with no Return Load, the empty
             run after it (the next Outstation trip's, else back to base).
P&L charges each trip its own Approx KM and puts the rest of the sheet's km
on an Empty running line (pl_km.py). split() is only its fallback for a
journey where a trip has no Approx KM (nor route km).
"""
from __future__ import annotations

from contextlib import contextmanager

from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import set_committed_value

from categories import is_outstation, takes_return
import models

_LINKS = "journey_links"     # db.info key: {trip id: the live trip linked after it}, inside links_known()


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _live(db: Session):
    return db.query(models.Trip).filter(models.Trip.deleted_at.is_(None), models.Trip.status != "Cancelled")


def after(db: Session, trip: models.Trip) -> models.Trip | None:
    """The trip linked right after this one (its Return Load, or the next Outstation trip)."""
    known = db.info.get(_LINKS)
    if known is not None:
        return known.get(trip.id)
    return _live(db).filter(models.Trip.return_of_trip_id == trip.id).first()


@contextmanager
def links_known(db: Session):
    """For a read-only pass over many trips (Journey Profitability): every link
    read once, so after() / members() / planned() don't ask the database trip
    by trip (580 queries on a year). The same answers: the lowest id first, as
    the return_of_trip_id index hands them to .first()."""
    if db.info.get(_LINKS) is not None:      # already inside one
        yield
        return
    known: dict[int, models.Trip] = {}
    for t in _live(db).filter(models.Trip.return_of_trip_id.isnot(None)).order_by(models.Trip.id).all():
        known.setdefault(t.return_of_trip_id, t)
    db.info[_LINKS] = known
    try:
        yield
    finally:
        db.info.pop(_LINKS, None)


def preload_sheets(db: Session, trips) -> None:
    """Load the trip sheet of every one of these trips in one query, so reading
    trip.sheet doesn't ask the database trip by trip. Only trips whose sheet
    isn't loaded yet; a trip with no sheet gets None (what reading it gives)."""
    todo = {t.id: t for t in trips if t is not None and "sheet" not in t.__dict__}
    if not todo:
        return
    found: dict[int, models.TripSheet] = {}
    for s in db.query(models.TripSheet).filter(models.TripSheet.trip_id.in_(list(todo))).order_by(models.TripSheet.id):
        found.setdefault(s.trip_id, s)
    for tid, t in todo.items():
        set_committed_value(t, "sheet", found.get(tid))


def root(db: Session, trip: models.Trip) -> models.Trip | None:
    """A Return Load's journey: the Outstation trip at the head of its chain (else None)."""
    cur, seen = trip, {trip.id}
    while cur is not None and cur.trip_category == "RETURN TRIP" and cur.return_of_trip_id:
        prev = _live(db).filter(models.Trip.id == cur.return_of_trip_id).first()
        if prev is None or prev.id in seen:
            return None
        seen.add(prev.id)
        cur = prev
    return cur if cur is not None and cur is not trip and takes_return(cur.trip_category) else None


def members(db: Session, head: models.Trip) -> list[models.Trip]:
    """The Outstation trip and its Return Loads, in order."""
    out, cur, seen = [head], head, {head.id}
    while len(out) < 12:
        nxt = after(db, cur)
        if nxt is None or nxt.id in seen or nxt.trip_category != "RETURN TRIP":
            break
        seen.add(nxt.id)
        out.append(nxt)
        cur = nxt
    return out


def in_journey(db: Session, trip: models.Trip) -> bool:
    """A Return Load whose km are on its Outstation trip's sheet."""
    return trip.trip_category == "RETURN TRIP" and root(db, trip) is not None


def _same(a: str | None, b: str | None) -> bool:
    n = lambda s: " ".join((s or "").replace(",", " ").split()).lower()
    return bool(n(a)) and n(a) == n(b)


def _pin(lat, lon):
    return (float(lat), float(lon)) if lat is not None and lon is not None else None


def home_leg(db: Session, head: models.Trip, last: models.Trip, allow_geo: bool = False) -> dict | None:
    """The empty run that closes a journey: from the last Return Load's drop to
    the next Outstation trip's pickup (when one is booked next), else back to
    base (where the journey started). 0 when it's the same place. Measured once
    on the map and kept on the Outstation trip; without allow_geo an unmeasured
    leg has km None."""
    import trip_km
    frm = (last.destination or "").strip()
    # The trip that closed the journey (linked after this Return Load on Assign
    # Trip, any category), else the truck's next Outstation trip.
    linked = after(db, last)
    if linked is not None and linked.trip_category != "RETURN TRIP":
        nxt = linked
    else:
        nxt_row = trip_km.next_trip(db, last)
        nxt = db.get(models.Trip, nxt_row["trip_db_id"]) if nxt_row and is_outstation(nxt_row["category"]) else None
    to = ((nxt.origin if nxt is not None else head.origin) or "").strip()
    why = "next" if nxt is not None else "home"
    base = {"kind": "empty", "why": why, "from": frm, "to": to, "code": nxt.trip_id if nxt is not None else None}
    if not frm or not to:
        return None
    if _same(frm, to):
        return {**base, "km": 0.0}
    if nxt is not None and nxt is linked and nxt.empty_km_before is not None:
        return {**base, "km": _f(nxt.empty_km_before)}       # confirmed when it was booked
    if head.journey_home_from == frm and head.journey_home_to == to and head.journey_home_km is not None:
        return {**base, "km": _f(head.journey_home_km)}
    if not allow_geo:
        return {**base, "km": None}
    import geo_distance
    route = lambda tid: db.get(models.CustomerDestination, tid) if tid else None
    lr, hr = route(last.customer_destination_id), route(head.customer_destination_id)
    from_pin = _pin(last.destination_lat, last.destination_lon) or (_pin(lr.destination_lat, lr.destination_lon) if lr else None)
    if nxt is not None:
        nr = route(nxt.customer_destination_id)
        to_pin = _pin(nxt.origin_lat, nxt.origin_lon) or (_pin(nr.origin_lat, nr.origin_lon) if nr else None)
        to_state = nxt.origin_state or (nr.origin_state if nr else None)
    else:
        to_pin = _pin(head.origin_lat, head.origin_lon) or (_pin(hr.origin_lat, hr.origin_lon) if hr else None)
        to_state = head.origin_state or (hr.origin_state if hr else None)
    try:
        r = geo_distance.road_distance(frm, last.destination_state or (lr.destination_state if lr else None),
                                       to, to_state, from_pin, to_pin)
    except geo_distance.GeoError:
        return {**base, "km": None}
    km = round(r["km"]) if r["km"] >= 1 else 0
    head.journey_home_from, head.journey_home_to, head.journey_home_km = frm[:200], to[:200], km
    db.commit()
    return {**base, "km": float(km)}


def planned(db: Session, head: models.Trip, own: float | None = None, allow_geo: bool = False) -> dict | None:
    """The km this Outstation trip's sheet should cover, leg by leg - or None
    when its own km isn't known (own: given by the caller, else its Approx KM).
    With Return Loads, the journey closes with home_leg (allow_geo: it may be
    measured now; else an unmeasured one is left out, flagged home_unknown)."""
    own = own or _f(head.approx_km) or _f(head.approx_trip_distance)
    if own <= 0 and head.customer_destination_id:
        # No Approx KM of its own (most trips): the route's km, as trip_km.expected_km
        # uses - else Auto Calculate fell back to one way and dropped the journey.
        route = db.get(models.CustomerDestination, head.customer_destination_id)
        own = _f(route.approx_distance_km) if route is not None else 0.0
    if own <= 0:
        return None
    legs = [{"kind": "trip", "code": head.trip_id, "km": own}]
    chain = members(db, head)[1:]
    for r in chain:
        legs.append({"kind": "empty", "code": r.trip_id, "km": _f(r.empty_km_before)})
        legs.append({"kind": "trip", "code": r.trip_id, "km": _f(r.approx_km) or _f(r.approx_trip_distance)})
    home = home_leg(db, head, chain[-1], allow_geo) if chain else None
    if home is not None and home["km"]:
        legs.append({"kind": "empty", "code": home["code"], "km": home["km"], "why": home["why"],
                     "from": home["from"], "to": home["to"]})
    if not chain:
        nxt = after(db, head)
        if nxt is not None and nxt.trip_category != "RETURN TRIP" and nxt.empty_km_before is not None:
            legs.append({"kind": "empty", "code": nxt.trip_id, "km": _f(nxt.empty_km_before), "why": "next"})
        else:
            legs.append({"kind": "empty", "code": None, "km": own, "why": "back"})   # back to base
    total = round(sum(l["km"] for l in legs), 2)
    return {"km": total, "legs": legs, "return_trips": [r.trip_id for r in chain], "text": describe(legs),
            "home": home, "home_unknown": bool(home is not None and home["km"] is None)}


def describe(legs: list[dict]) -> str:
    """'336 + 70 empty + 405 (TRP-2623)' / '336 there + 336 back to base'."""
    k = lambda v: f"{v:,.0f}"
    parts = []
    for i, l in enumerate(legs):
        if i == 0:
            parts.append(k(l["km"]) + (" there" if any(x.get("why") == "back" for x in legs) else ""))
        elif l["kind"] == "empty" and l.get("why") == "home":
            parts.append(f"{k(l['km'])} empty back to base")
        elif l["kind"] == "empty":
            parts.append(f"{k(l['km'])} back to base" if l.get("why") == "back"
                         else f"{k(l['km'])} empty" + (f" (to {l['code']}'s pickup)" if l.get("why") == "next" else ""))
        else:
            parts.append(f"{k(l['km'])} ({l['code']})")
    return " + ".join(parts)


def covers(head: models.Trip) -> bool:
    """The Outstation sheet's km run past its own leg (it holds the journey)."""
    hs = head.sheet
    if hs is None or _f(hs.total_km) <= 0:
        return False
    own = _f(head.approx_km) or _f(head.approx_trip_distance)
    return own <= 0 or _f(hs.total_km) > own * 1.3


CHANGED = "Journey changed:"


def impact(db: Session, trip: models.Trip) -> dict | None:
    """What detaching / cancelling / deleting this trip would break: its
    journey's Outstation sheet holds km that cover it. {"head", "message"} or None."""
    if trip.trip_category == "RETURN TRIP":
        head = root(db, trip)
        if head is not None and km_on_head(db, trip) and covers(head):
            return {"head": head, "message": (
                f"{head.trip_id}'s sheet holds this Return Load's km (its End KM covers the whole journey). "
                f"After this, fix {head.trip_id}'s End KM so it ends where the truck really stopped.")}
    elif takes_return(trip.trip_category):
        rest = members(db, trip)[1:]
        if rest and covers(trip):
            codes = ", ".join(r.trip_id for r in rest)
            return {"head": trip, "message": (
                f"This trip's sheet holds the km of its whole journey, including {codes}. "
                f"{codes} would be left with no km - enter them on their own sheet(s).")}
    return None


def log_change(db: Session, trip: models.Trip, what: str, info: dict | None, user) -> None:
    """Edit History on the journey's Outstation trip: the journey was broken."""
    if not info:
        return
    db.add(models.TripEditEvent(
        trip_id=info["head"].id, event="Trip Updated",
        actor_name=(getattr(user, "name", None) or "someone")[:100], actor_role=getattr(user, "role", None),
        remark=f"{CHANGED} {trip.trip_id} {what}. Check {info['head'].trip_id}'s End KM."[:300]))


def changed_after_sheet(db: Session, head: models.Trip) -> bool:
    """The journey was broken after this Outstation sheet was last saved."""
    hs = head.sheet
    if hs is None:
        return False
    q = db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == head.id,
                                             models.TripEditEvent.remark.like(f"{CHANGED}%"))
    if hs.updated_at is not None:
        # Times are kept to the second: a change in the same second as the save counts.
        q = q.filter(models.TripEditEvent.created_at >= hs.updated_at.replace(microsecond=0, tzinfo=None))
    return q.first() is not None


def km_on_head(db: Session, trip: models.Trip) -> bool:
    """A Return Load whose km are on its Outstation trip's sheet (the journey):
    not when it already has km of its own (an older sheet), nor when the
    Outstation sheet was saved ending at the drop (before this Return Load was
    attached) - then this sheet carries its own leg as before."""
    if trip.trip_category != "RETURN TRIP":
        return False
    head = root(db, trip)
    if head is None:
        return False
    if trip.sheet is not None and _f(trip.sheet.total_km) > 0:
        return False
    hs = head.sheet
    if hs is None or _f(hs.total_km) <= 0:
        return True
    own = _f(head.approx_km) or _f(head.approx_trip_distance)
    return own <= 0 or _f(hs.total_km) > own * 1.3


def shares(db: Session, h: models.Trip, ms: list[models.Trip] | None = None) -> list[tuple[models.Trip, float, float]]:
    """Each trip of the journey and its planned km: (trip, planned, of which the
    empty run that closes the journey). The Outstation trip: its own km; a Return
    Trip: its empty run + its own km (+ the run home, for the last one - it left
    the truck there; as measured, never looked up here)."""
    ms = ms or members(db, h)
    out = [(h, _f(h.approx_km) or _f(h.approx_trip_distance), 0.0)] + [
        (m, _f(m.empty_km_before) + (_f(m.approx_km) or _f(m.approx_trip_distance)), 0.0) for m in ms[1:]]
    if len(ms) > 1:
        home = home_leg(db, h, ms[-1], allow_geo=False)
        if home is not None and home["km"]:
            m, p, _ = out[-1]
            out[-1] = (m, p + home["km"], home["km"])
    return out


def split(db: Session, h: models.Trip) -> dict[int, float]:
    """One journey's real km (its Outstation sheet) split by planned share, or {}."""
    ms = members(db, h)
    if len(ms) < 2 or h.sheet is None or _f(h.sheet.total_km) <= 0:
        return {}
    if any(m.sheet is not None and _f(m.sheet.total_km) > 0 for m in ms[1:]):
        return {}
    sh = shares(db, h, ms)
    total = sum(p for _, p, _ in sh)
    if total <= 0:
        return {}
    real = _f(h.sheet.total_km)
    return {m.id: round(real * p / total, 1) for m, p, _ in sh}


def own_km(db: Session, trip: models.Trip) -> dict | None:
    """A Return Load in a journey: its own planned km, and - once the
    Outstation sheet is in - the km P&L charges it (pl_km.py: its Approx KM;
    the journey's empty running is a line of its own)."""
    head = root(db, trip)
    if head is None:
        return None
    sh = {m.id: (p, home) for m, p, home in shares(db, head)}
    if trip.id not in sh:
        return None
    planned_km, home_km = sh[trip.id]
    has_km = head.sheet is not None and _f(head.sheet.total_km) > 0
    real = None
    if has_km:
        import pl_km
        route = db.get(models.CustomerDestination, trip.customer_destination_id) if trip.customer_destination_id else None
        x = pl_km._loaded(trip, {route.id: route.approx_distance_km} if route is not None else {}, _f(head.sheet.total_km))
        real = x[0] if x else None
    return {"empty_km": _f(trip.empty_km_before), "trip_km": _f(trip.approx_km) or _f(trip.approx_trip_distance),
            "home_km": home_km, "planned_km": planned_km, "share_km": real,
            "journey_km": _f(head.sheet.total_km) if head.sheet is not None and _f(head.sheet.total_km) > 0 else None}
