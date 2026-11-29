"""Fills in the road distance (one way) of every customer route that has none,
so Profitability can charge each trip on its route's km instead of its sheet's.

Run it on the server, from the backend folder (it uses the server's .env, the
same database as the app):

    python scripts/fill_route_distances.py              # check only: measures, saves nothing
    python scripts/fill_route_distances.py --apply      # save the distances
    python scripts/fill_route_distances.py --limit 20   # try a few first
    python scripts/fill_route_distances.py --max-credits 1000   # today's cap (default)

How each route is measured:
  ends      the route's own map pins; else its addresses / names. A route with
            no origin takes the one its trips start from most (their pins too).
            A name we pinned ourselves (Admin's places, our CFS / yards, pinned
            routes) is pinned from there for free; otherwise Geoapify looks it up
            by name and state (never the India Post list: district middles and
            namesake villages put DINDIGUL and METTUR tens of km off).
  the map   geo_distance.road_distance (truck road km), the same as the Assign
            Trip form; every answer is cached, so a re-run costs nothing for
            routes already looked up.
  namesakes a route no trip has used yet, whose To is a name found in several
            districts, isn't saved (nothing to check the map's pick against).
  saved     only when the map is sure (both ends found exactly) with nothing to
            double-check (no warnings: wrong state, off-road pin...), AND the km
            fits what the route's trips really ran: between 0.3x and 1.15x the
            middle of their trip sheets' km (a one-way road can't be longer than
            the trucks ran, nor a sliver of it). The map can be sure and still
            wrong: "CHENNAI TO METTUR" typed as a destination is found as Chennai
            (4 km), and RAJAPALAIYAM as a namesake town 500 km away. Rough
            answers are listed in the CSV for someone to check and type in by hand.
  "A TO B"  a destination typed as a whole route ("CHENNAI TO METTUR") is
            measured to the place after the last " TO " (Mettur).
            A route that already has a distance is never touched.
  order     routes that trips use first, busiest first (what Profitability
            needs); routes no trip uses come last.
  budget    Geoapify credits used by this script today are capped (--max-credits,
            default 1000 of the app's 2,500 a day), so staff keep the rest. A route
            costs up to about 5. When the cap is reached it stops; run it again
            tomorrow and it carries on with the routes still empty.

Every route is written to a CSV (route_distances_<date>_<time>.csv) with what
happened to it.
"""
from __future__ import annotations

import argparse
import csv
import os
import re
import sys
from collections import Counter
from datetime import datetime
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

SCRIPT_NAME = "Route distance script"      # how its Geoapify use shows on Admin's usage line
PER_ROUTE = 5                              # the most one route can cost (2 lookups + route + a retry)
SHEET_LOW, SHEET_HIGH = 0.3, 1.15          # the km must be this share of its trips' middle sheet km
# A there-and-back sheet runs twice the route plus some yard / CFS moves (up to
# YARD_KM), so one way can't be much under (sheet - YARD_KM) / 2. The map is
# sure of itself even when it found a namesake village (SARAVANAMPATTI near
# Karur: 241 km, trips ran 772; KUNNATHUR near Trichy: 250 km, trips ran 703).
YARD_KM, HALF_LOW = 120, 0.9


def _pin(lat, lon):
    return (float(lat), float(lon)) if lat is not None and lon is not None else None


def _clean(s) -> str:
    return " ".join((s or "").replace("\n", " ").split())


# Only pins someone placed on purpose are taken from the place list: Admin's
# added places, our CFS / yard facilities, pinned customer routes. The India
# Post part of the list is no good for this: a "district" pin is the middle of
# the district (DINDIGUL 40 km off the town: 253 km instead of ~205), and a
# lone post office can be a namesake village (METTUR near Tirunelveli: Chennai
# -> Mettur 681 km instead of ~350). Those names go to the map instead, which
# checks the state and how exactly the name matched.
OWN_KINDS = ("added", "facility", "route")


def place_pin(db, name: str, state: str | None):
    """A free pin for a place name that we pinned ourselves (OWN_KINDS), or None:
    the map service looks the name up instead."""
    import places
    if not name or not state:
        return None
    try:
        hits = places.search(db, state, name, limit=10)
    except Exception:
        return None
    key = places.sound(name)
    same = [h for h in hits if places.sound(h["name"]) == key and h.get("lat") is not None
            and h.get("kind") in OWN_KINDS]
    if len({(round(float(h["lat"]), 3), round(float(h["lon"]), 3)) for h in same}) != 1:
        return None                  # not ours, or ours in two different spots
    return (float(same[0]["lat"]), float(same[0]["lon"]))


def to_part(name: str) -> str:
    """ "CHENNAI TO METTUR" (a whole route typed as the destination) -> "METTUR"."""
    parts = re.split(r"\s+TO\s+", name or "", flags=re.IGNORECASE)
    return parts[-1].strip() if len(parts) > 1 and parts[-1].strip() else (name or "")


def sheet_middle(db, route_ids) -> dict:
    """The middle (median) trip-sheet km of each route's trips."""
    import statistics
    import models
    km: dict[int, list[float]] = {}
    q = (db.query(models.Trip.customer_destination_id, models.TripSheet.total_km)
         .join(models.TripSheet, models.TripSheet.trip_id == models.Trip.id)
         .filter(models.Trip.deleted_at.is_(None), models.Trip.customer_destination_id.in_(list(route_ids))))
    for rid, k in q.all():
        if k is not None and float(k) > 0:
            km.setdefault(rid, []).append(float(k))
    return {rid: statistics.median(v) for rid, v in km.items()}


def misfit(km: float, middle: float | None) -> str | None:
    """Why this km can't be the route's one-way distance, given what its trips ran."""
    if not middle:
        return None
    if km > middle * SHEET_HIGH:
        return f"longer than its trips ran: their sheets' middle is {middle:,.0f} km"
    if middle > 2 * YARD_KM and km < HALF_LOW * (middle - YARD_KM) / 2:
        return f"too short for what its trips ran: their sheets' middle is {middle:,.0f} km (a namesake place?)"
    if km < middle * SHEET_LOW:
        return f"far shorter than its trips ran: their sheets' middle is {middle:,.0f} km"
    return None


def namesakes(name: str, state: str | None) -> int:
    """How many districts of the state have a place by this name (India Post
    list) - 0 when the name is a district itself (TIRUPPUR: the town is meant)."""
    import places
    st = places.state_name(state)
    if not st or not name:
        return 0
    key = places.sound(name)
    hits = [e for e in places._load(st) if e["_s"] == key]
    if any(e["kind"] in ("district", "alias") for e in hits):
        return 0
    return len({e["district"] for e in hits})


def route_ends(db, r) -> dict:
    """Where a route starts and ends: pins, names and states (the route's own,
    else its trips')."""
    import models
    o_addr = _clean(r.origin_address)
    o_state = r.origin_state
    o_pin = _pin(r.origin_lat, r.origin_lon)
    o_from = "route"
    if not (o_addr or o_pin):
        trips = (db.query(models.Trip).filter(models.Trip.customer_destination_id == r.id,
                                              models.Trip.deleted_at.is_(None)).all())
        names = Counter(_clean(t.origin).upper() for t in trips if _clean(t.origin))
        if names:
            o_addr = names.most_common(1)[0][0]
            o_from = "trips"
            mine = [t for t in trips if _clean(t.origin).upper() == o_addr]
            o_state = next((t.origin_state for t in mine if t.origin_state), None) or o_state
            o_pin = next((_pin(t.origin_lat, t.origin_lon) for t in mine if t.origin_lat is not None), None)
    d_addr = _clean(r.destination_address) or _clean(r.destination_name)
    d_addr = to_part(d_addr)
    d_state = r.destination_state
    d_pin = _pin(r.destination_lat, r.destination_lon)
    # The place list's pin for a bare name (free, and spelling-tolerant).
    o_list = d_list = False
    if not o_pin and o_addr:
        o_pin = place_pin(db, o_addr, o_state)
        o_list = o_pin is not None
    if not d_pin and d_addr:
        d_pin = place_pin(db, d_addr, d_state)
        d_list = d_pin is not None
    return {"o_addr": o_addr, "o_state": o_state, "o_pin": o_pin, "o_from": o_from, "o_list": o_list,
            "d_addr": d_addr, "d_state": d_state, "d_pin": d_pin, "d_list": d_list}


def credits_used_today(db) -> int:
    import geo_usage
    import models
    from sqlalchemy import func
    return int(db.query(func.coalesce(func.sum(models.GeoUsage.credits), 0))
               .filter(models.GeoUsage.staff_name == SCRIPT_NAME,
                       models.GeoUsage.created_at >= geo_usage._today_start_utc()).scalar() or 0)


def run(db, apply: bool = False, limit: int | None = None, max_credits: int = 1000,
        out_path: str | None = None, log=print) -> dict:
    import models

    todo = (db.query(models.CustomerDestination)
            .filter((models.CustomerDestination.approx_distance_km.is_(None))
                    | (models.CustomerDestination.approx_distance_km <= 0))
            .order_by(models.CustomerDestination.id).all())
    # The routes trips use come first, busiest first: they're what Profitability needs.
    from sqlalchemy import func
    used = dict(db.query(models.Trip.customer_destination_id, func.count(models.Trip.id))
                .filter(models.Trip.deleted_at.is_(None), models.Trip.customer_destination_id.isnot(None))
                .group_by(models.Trip.customer_destination_id).all())
    todo.sort(key=lambda r: -used.get(r.id, 0))
    if limit:
        todo = todo[:limit]
    customers = {c.id: c.name for c in db.query(models.Customer).all()}
    out_path = out_path or os.path.join(os.getcwd(), f"route_distances_{datetime.now():%Y%m%d_%H%M}.csv")
    rows, counts = [], Counter()
    log(f"{len(todo)} route(s) with no distance. {'Saving' if apply else 'Check only (nothing is saved; add --apply to save)'}.")
    me = SimpleNamespace(id=None, name=SCRIPT_NAME)

    middle = sheet_middle(db, [r.id for r in todo]) if todo else {}
    try:
        _measure_all(db, todo, used, customers, me, apply, max_credits, rows, counts, log, middle)
    finally:
        # Written even when the run stops partway (Ctrl+C, a lost connection), so
        # nothing measured is lost.
        with open(out_path, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys()) if rows else ["route_id"])
            w.writeheader()
            w.writerows(rows)
    used = credits_used_today(db)
    log("")
    log("Done: " + ", ".join(f"{n} {k}" for k, n in counts.most_common()) if counts else "Done: nothing to do.")
    log(f"Geoapify credits used by this script today: {used} (cap {max_credits}).")
    log(f"Every route and what happened to it: {out_path}")
    return {"counts": dict(counts), "rows": rows, "out": out_path, "credits": used}


def _measure_all(db, todo, used, customers, me, apply, max_credits, rows, counts, log, middle):
    import geo_distance
    import geo_usage
    for r in todo:
        cust = customers.get(r.customer_id, "?")
        e = route_ends(db, r)
        row = {"route_id": r.id, "customer": cust, "trips": used.get(r.id, 0), "origin": e["o_addr"], "origin_state": e["o_state"] or "",
               "origin_from": e["o_from"], "destination": e["d_addr"], "destination_state": e["d_state"] or "",
               "km": "", "result": "", "note": ""}
        label = f"{cust} · {e['o_addr'] or '?'} → {e['d_addr'] or '?'}"
        if not (e["o_pin"] or e["o_addr"]) or not (e["d_pin"] or e["d_addr"]):
            row.update(result="skipped", note="no origin or destination to measure from"
                       + ("" if used.get(r.id) else "; no trips use this route"))
        elif credits_used_today(db) + PER_ROUTE > max_credits:
            row.update(result="not done", note=f"today's cap of {max_credits} credits reached: run again tomorrow")
        else:
            try:
                with geo_usage.as_user(me):
                    m = geo_distance.road_distance(e["o_addr"], e["o_state"], e["d_addr"], e["d_state"], e["o_pin"], e["d_pin"])
            except geo_distance.GeoError as ex:
                msg = str(ex)
                row.update(result="not found", note=msg)
                if "limit" in msg.lower():
                    row.update(result="not done")
            else:
                km = round(m["km"])
                row["km"] = km
                warnings = m.get("warnings") or []
                odd = misfit(km, middle.get(r.id))
                if not odd and not middle.get(r.id) and not e["d_list"] and namesakes(e["d_addr"], e["d_state"]) > 1:
                    odd = (f"no trips to check it against, and {e['d_addr']} is the name of places in "
                           f"{namesakes(e['d_addr'], e['d_state'])} districts: pin it on the map")
                if not m.get("sure") or warnings or km < 1 or odd:
                    row.update(result="rough", note=" | ".join(warnings + ([odd] if odd else [])) or "a place wasn't found exactly")
                else:
                    db.refresh(r)
                    if r.approx_distance_km is not None and float(r.approx_distance_km) > 0:
                        row.update(result="skipped", note="someone saved a distance meanwhile")
                    elif apply:
                        r.approx_distance_km = km
                        # "map": both ends pinned on the route itself; else "auto" (filled by Geoapify).
                        r.distance_source = "map" if _pin(r.origin_lat, r.origin_lon) and _pin(r.destination_lat, r.destination_lon) else "auto"
                        db.commit()
                        row.update(result="saved")
                    else:
                        row.update(result="would save")
                if e["o_list"] or e["d_list"]:
                    row["note"] = (row["note"] + " | " if row["note"] else "") + "pinned from the place list"
        counts[row["result"]] += 1
        rows.append(row)
        log(f"  {label} · {str(row['km']) + ' km · ' if row['km'] != '' else ''}{row['result']}"
            + (f" ({row['note']})" if row["note"] and row["result"] != "saved" else ""))


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Fill in customer routes' road distance from the map.")
    p.add_argument("--apply", action="store_true", help="save the distances (default: check only)")
    p.add_argument("--limit", type=int, default=None, help="only the first N routes")
    p.add_argument("--max-credits", type=int, default=1000, help="Geoapify credits this script may use today")
    p.add_argument("--out", default=None, help="where to write the CSV")
    a = p.parse_args(argv)
    # Its lines have → and ·: print them even when the output goes to a file or a
    # server log whose encoding can't (Windows, or a server with no UTF-8 locale).
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(HERE), ".env"))
    import database
    db = database.SessionLocal()
    try:
        run(db, apply=a.apply, limit=a.limit, max_credits=a.max_credits, out_path=a.out)
    finally:
        db.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
