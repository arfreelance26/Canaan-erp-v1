"""The km Profitability charges each trip for, and the empty running left over.

The rule (decided 2026-11-24): a trip is judged on its own loaded distance,
not on its sheet's odometer km - else a journey's Outstation trip pays for the
way back and its Return Loads look free (or the other way round).

  loaded km   the trip's Approx KM (typed / from the map on Assign Trip), else
              its customer route's Approx Distance, else - an old trip with
              neither - its sheet's Total KM (source "sheet", marked on the page).
  empty km    what a sheet's odometer ran beyond the loaded km of the trips it
              covers: an Outstation sheet that holds a journey covers its Return
              Trips too (journey.py); any other sheet just its own trip.
              empty = sheet Total KM - the trips' loaded km. It is its own line
              on Profitability ("Empty running"), costed at the truck's per-km
              rates, and comes off the period's Final Profit.

A sheet whose km are less than its trips' loaded km gets no empty running and
is flagged ("short"): the Start / End KM or an Approx KM is wrong. Its trips
are charged no more than the sheet ran (2026-12-09): the odometer is what the
truck drove, so a wrong Approx KM / route km (e.g. a round trip typed, then
doubled) can't make a trip look like a loss. Shared by planned share when a
sheet covers several trips; "planned_km" keeps what was planned.

When a Return Load has no loaded km at all (an old one: no Approx KM, no route),
it gets none, the Import trip its own, and the rest of the sheet is the empty
running - inside the journey's row on Trip Profitability (pl_journeys.py). Only
when the Import trip's own km aren't known either is the sheet split by planned
share (journey.split), source "sheet".

Safety rule (a typo, e.g. the hire typed into Approx KM): an Approx KM (or route
km) over 3,000 km, or more than 2 x (and 50 km over) what its sheet ran - one
loaded leg can't run further than its whole sheet - isn't trusted - the trip
falls back to the next source and is listed in Plan.ignored (the page warns).
"""
from __future__ import annotations

from sqlalchemy.orm import Session

import journey
import models
from categories import legs, takes_return


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


class Plan:
    """build() result: per trip its P&L km, and the empty runs."""

    def __init__(self):
        self.trips: dict[int, dict] = {}     # trip id → {km, source, sheet_km}
        self.empties: list[dict] = []        # one per sheet with empty running
        self.ignored: dict[int, dict] = {}   # trip id → the Approx / route km not trusted, and why


MAX_ONE_WAY = 3000      # no trip from here runs further one way
SHEET_TIMES = 2         # one loaded leg can't run further than its whole sheet: over 2 x is a typo
                        # (between 1 x and 2 x either may be wrong: kept, the sheet flagged "short")
SHEET_SLACK = 50        # ... and at least this many km over (a rough estimate on a short sheet isn't)
SHEET_MIN = 50          # ... checked only against a sheet of some length


def distrust(km: float, sheet_km: float) -> str | None:
    """Why an Approx KM / route km can't be right (None: it can)."""
    if km > MAX_ONE_WAY:
        return f"over {MAX_ONE_WAY:,} km"
    if sheet_km > SHEET_MIN and km > sheet_km * SHEET_TIMES and km - sheet_km >= SHEET_SLACK:
        return f"over {SHEET_TIMES:g} x the {sheet_km:,.0f} km its sheet ran"
    return None


def _cap(km: float, loaded: float, sheet_km: float) -> float:
    """A trip's km on a short sheet: its planned share of what the sheet ran."""
    if sheet_km > 0 and loaded > sheet_km + 0.5:
        return round(km * sheet_km / loaded, 1)
    return km


def _capped(entry: dict, planned: float) -> dict:
    """Mark a trip's km entry as capped at its sheet (planned_km: what it was)."""
    if entry["km"] < planned - 0.05:
        entry["planned_km"] = planned
    return entry


def _loaded(t: models.Trip, routes: dict, sheet_km: float = 0.0, ignored: dict | None = None) -> tuple[float, str] | None:
    """The trip's loaded km and where from - an Approx KM / route km its sheet
    (sheet_km: the sheet that covers it) shows can't be right is skipped."""
    n = legs(t.trip_category)        # an Export trip runs its (one-way) route there and back
    own = _f(t.approx_km) or _f(t.approx_trip_distance)
    if own > 0:
        why = distrust(own, sheet_km / n)
        if why is None:
            return own * n, "approx"
        if ignored is not None:
            ignored[t.id] = {"trip_id": t.id, "trip_code": t.trip_id, "km": own, "what": "Approx KM",
                             "sheet_km": sheet_km, "why": why}
    r = _f(routes.get(t.customer_destination_id))
    if r > 0:
        why = distrust(r, sheet_km / n)
        if why is None:
            return r * n, "route"
        if ignored is not None and t.id not in ignored:
            ignored[t.id] = {"trip_id": t.id, "trip_code": t.trip_id, "km": r, "what": "route km",
                             "sheet_km": sheet_km, "why": why}
    return None


def _legs(trips: list[models.Trip], empty: float) -> list[dict]:
    """Where a sheet's empty km were run: each Return Load's "empty run before"
    (Assign Trip: the previous drop to its pickup), then whatever is left - back
    to base, or not explained by any link (to: ""). [{from, to, km, before}]."""
    legs, prev = [], trips[0]
    for m in trips[1:]:
        e = _f(m.empty_km_before)
        if e > 0:
            legs.append({"from": prev.destination or "", "to": m.origin or "", "km": round(e, 1), "before": m.trip_id})
        prev = m
    rest = empty - sum(l["km"] for l in legs)
    if rest > 0.5:
        legs.append({"from": trips[-1].destination or "", "to": "", "km": round(rest, 1), "before": None})
    return legs


def split_legs(x: dict) -> list[dict]:
    """A sheet's empty run, one piece per leg (as the Profitability page shows
    it): each leg's km and money its share of the run's by km. The last piece
    takes what's left, so the pieces add up to the run exactly. Each piece:
    {leg, km, diesel, truck_expenses, final_profit} (money None stays None)."""
    legs = x.get("legs") or []
    m = x.get("money") or {}
    whole = {"km": float(x["km"]), "diesel": m.get("diesel"), "truck_expenses": m.get("truck_expenses"),
             "final_profit": m.get("final_profit")}
    total = sum(float(l["km"]) for l in legs)
    if x.get("kind") == "between" or len(legs) < 2 or total <= 0:
        return [{"leg": legs[0] if legs else None, **whole}]
    out, left = [], dict(whole)
    for i, l in enumerate(legs):
        if i == len(legs) - 1:
            piece = dict(left)
        else:
            f = float(l["km"]) / total
            piece = {k: (None if v is None else v * f) for k, v in whole.items()}
            left = {k: (None if v is None else v - piece[k]) for k, v in left.items()}
        out.append({"leg": l, **piece})
    return out


def leg_text(l: dict) -> str:
    """One leg in words: "COIMBATORE → TIRUPUR (to TRP-2625's pickup)"."""
    to = l["to"] or "back to base / not explained"
    return f"{l['from'] or '?'} → {to}" + (f" (to {l['before']}'s pickup)" if l.get("before") else "")


def route_text(x: dict) -> str:
    """An empty run in words: "COIMBATORE → TIRUPUR 52 km" / "MADURAI → back to base 40 km"."""
    k = lambda v: f"{float(v):,.0f} km"
    if x.get("kind") == "between":
        return f"{x.get('from') or '?'} → {x.get('to') or '?'} {k(x['km'])} (between {' and '.join(x['trips'])})"
    legs = x.get("legs") or []
    if not legs:
        return f"{x.get('to') or '?'} → back to base / next pickup {k(x['km'])}"
    return " + ".join(f"{l['from'] or '?'} → {l['to'] or 'back to base / not explained'} {k(l['km'])}" for l in legs)


def build(db: Session, sheets: list, trips_meta: dict[int, models.Trip]) -> Plan:
    """sheets: the period's trip sheets; trips_meta: their trips by id."""
    plan = Plan()
    links: dict[int, models.Trip] = {
        t.return_of_trip_id: t for t in journey._live(db).filter(models.Trip.return_of_trip_id.isnot(None)).all()}

    def members(head: models.Trip) -> list[models.Trip]:
        out, cur, seen = [head], head, {head.id}
        while len(out) < 12:
            nxt = links.get(cur.id)
            if nxt is None or nxt.id in seen or nxt.trip_category != "RETURN TRIP":
                break
            seen.add(nxt.id)
            out.append(nxt)
            cur = nxt
        return out

    def head_of(t: models.Trip) -> models.Trip | None:
        cur, seen = t, {t.id}
        while cur.trip_category == "RETURN TRIP" and cur.return_of_trip_id:
            prev = trips_meta.get(cur.return_of_trip_id) or db.get(models.Trip, cur.return_of_trip_id)
            if prev is None or prev.id in seen or prev.deleted_at is not None or prev.status == "Cancelled":
                return None
            seen.add(prev.id)
            cur = prev
        return cur if cur is not t and takes_return(cur.trip_category) else None

    by_trip = {s.trip_id: s for s in sheets}

    def sheet_of(t: models.Trip):
        return by_trip[t.id] if t.id in by_trip else t.sheet

    def sheet_km(t: models.Trip) -> float:
        s = sheet_of(t)
        return _f(s.total_km) if s is not None else 0.0

    def covers(h: models.Trip) -> bool:
        """journey.covers, on the preloaded sheet: the sheet runs past its own leg."""
        sk = sheet_km(h)
        own = _f(h.approx_km) or _f(h.approx_trip_distance)
        return sk > 0 and (own <= 0 or sk > own * 1.3)

    # Every trip whose loaded km may be needed: the period's, and their journeys'.
    heads: dict[int, models.Trip] = {}
    groups: dict[int, list[models.Trip]] = {}     # head trip id → trips its sheet covers
    for s in sheets:
        t = trips_meta.get(s.trip_id)
        if t is None:
            continue
        if takes_return(t.trip_category):
            heads[t.id] = t
        elif t.trip_category == "RETURN TRIP" and _f(s.total_km) <= 0:
            h = head_of(t)
            if h is not None:
                heads[h.id] = h
    for h in heads.values():
        ms = members(h)
        rest = [m for m in ms[1:] if sheet_km(m) <= 0]
        groups[h.id] = [h] + (rest if rest and covers(h) else [])
    on_head = {m.id: hid for hid, g in groups.items() for m in g[1:]}
    need = {t.customer_destination_id for t in trips_meta.values() if t.customer_destination_id}
    need |= {m.customer_destination_id for g in groups.values() for m in g if m.customer_destination_id}
    routes = dict(db.query(models.CustomerDestination.id, models.CustomerDestination.approx_distance_km)
                  .filter(models.CustomerDestination.id.in_(list(need) or [0])).all())

    done: dict[int, dict] = {}       # head id → {trip id: entry}

    def group_km(hid: int) -> dict:
        if hid in done:
            return done[hid]
        g = groups[hid]
        h = g[0]
        sk = sheet_km(h)
        # A blank sheet (no readings) ran nothing the odometer shows: no route /
        # Approx KM is charged on it (TRP-2334: an empty Erode sheet between
        # sheets whose readings run on without a gap) - it stays "no km".
        loads = [_loaded(m, routes, sk, plan.ignored) if sk > 0 else None for m in g]
        out: dict[int, dict] = {}
        if any(x is None for x in loads):
            if len(g) == 1:
                out[h.id] = {"km": sk, "source": "sheet", "sheet_km": sk}
            else:
                # A Return Load with no km of its own (an old one: no Approx KM,
                # no route): the Import trip gets its own km, the Return Load none,
                # and the rest of the sheet is its empty running - shown inside the
                # journey's row on Trip Profitability (pl_journeys.py). Nothing is
                # lost, and the Import trip isn't charged the whole journey.
                share = journey.split(db, h) if loads[0] is None else {}
                if not share and sk > 0:
                    if loads[0] is None:     # no km known for the Import trip either: it takes the sheet
                        for i, m in enumerate(g):
                            out[m.id] = {"km": sk if i == 0 else 0.0, "source": "sheet", "sheet_km": sheet_km(m)}
                        done[hid] = out
                        return out
                    known = [(m, x) for m, x in zip(g, loads)]
                    loaded = sum(x[0] for _, x in known if x)
                    for m, x in known:
                        out[m.id] = _capped({"km": _cap(x[0], loaded, sk) if x else 0.0, "source": x[1] if x else "sheet",
                                             "sheet_km": sheet_km(m)}, x[0] if x else 0.0)
                    empty = sk - loaded
                    plan.empties.append({
                        "trip_id": h.id, "sheet_id": sheet_of(h).id if sheet_of(h) is not None else None,
                        "trip_code": h.trip_id, "trips": [m.trip_id for m in g],
                        "from": h.origin or "", "to": g[-1].destination or "",
                        "sheet_km": sk, "loaded_km": loaded, "km": max(0.0, empty),
                        "short": empty < -0.5, "kind": "sheet", "legs": _legs(g, max(0.0, empty)),
                    })
                    done[hid] = out
                    return out
                for m, x in zip(g, loads):
                    out[m.id] = {"km": share.get(m.id, x[0] if x else 0.0), "source": "sheet" if m.id in share or not x
                                 else x[1], "sheet_km": sheet_km(m)}
        else:
            loaded = sum(km for km, _ in loads)
            for m, (km, src) in zip(g, loads):
                out[m.id] = _capped({"km": _cap(km, loaded, sk), "source": src, "sheet_km": sheet_km(m)}, km)
            if sk > 0:
                empty = sk - loaded
                plan.empties.append({
                    "trip_id": h.id, "sheet_id": sheet_of(h).id if sheet_of(h) is not None else None,
                    "trip_code": h.trip_id, "trips": [m.trip_id for m in g],
                    "from": h.origin or "", "to": g[-1].destination or "",
                    "sheet_km": sk, "loaded_km": loaded, "km": max(0.0, empty),
                    "short": empty < -0.5, "kind": "sheet", "legs": _legs(g, max(0.0, empty)),
                })
        done[hid] = out
        return out

    for s in sheets:
        t = trips_meta.get(s.trip_id)
        if t is None:
            continue
        sk = _f(s.total_km)
        if t.id in groups:
            plan.trips[t.id] = group_km(t.id)[t.id]
        elif t.id in on_head:
            plan.trips[t.id] = group_km(on_head[t.id])[t.id]
        else:
            x = _loaded(t, routes, sk, plan.ignored) if sk > 0 else None   # blank sheet: see group_km
            if x is None:
                plan.trips[t.id] = {"km": sk, "source": "sheet", "sheet_km": sk}
                continue
            plan.trips[t.id] = _capped({"km": _cap(x[0], x[0], sk), "source": x[1], "sheet_km": sk}, x[0])
            if sk > 0:
                empty = sk - x[0]
                plan.empties.append({
                    "trip_id": t.id, "sheet_id": s.id, "trip_code": t.trip_id, "trips": [t.trip_id],
                    "from": t.origin or "", "to": t.destination or "",
                    "sheet_km": sk, "loaded_km": x[0], "km": max(0.0, empty), "short": empty < -0.5,
                    "kind": "sheet", "legs": _legs([t], max(0.0, empty)),
                })
    # A head's group is only built for heads whose sheet is in the period:
    # keep only empties of sheets in the period.
    in_period = {s.id for s in sheets}
    plan.empties = [e for e in plan.empties if e["sheet_id"] in in_period]
    plan.ignored = {k: v for k, v in plan.ignored.items() if k in plan.trips}
    return plan


def loaded_km(db: Session, trip_ids=None) -> dict[int, dict]:
    """Every trip with a sheet (or just trip_ids): its P&L km - for the reports
    that list trips outside Profitability (Customer Profitability, Top Trips,
    Route Insights, Trip Planner, the trips summary)."""
    q = (db.query(models.TripSheet).join(models.Trip, models.Trip.id == models.TripSheet.trip_id)
         .filter(models.Trip.deleted_at.is_(None)))
    if trip_ids is not None:
        ids = list(trip_ids)
        if not ids:
            return {}
        q = q.filter(models.TripSheet.trip_id.in_(ids))
    sheets = q.all()
    metas = {t.id: t for t in db.query(models.Trip).filter(models.Trip.id.in_([s.trip_id for s in sheets] or [0])).all()}
    return build(db, sheets, metas).trips


def km_map(db: Session, trip_ids=None) -> dict[int, float]:
    """{trip id: the km P&L charges it for} (see loaded_km)."""
    return {k: v["km"] for k, v in loaded_km(db, trip_ids).items()}
