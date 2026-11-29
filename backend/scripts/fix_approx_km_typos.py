"""Corrects trips whose Approx KM is clearly a typo - most often the hire amount
typed into the Approx KM box (Sep 2026: 13 Tuticorin -> Cochin trips with
47,400 km). Profitability charges every trip its Approx KM, so one such trip
can wipe out a month.

Run it on the server, from the backend folder (it uses the server's .env, the
same database as the app):

    python scripts/fix_approx_km_typos.py            # check only: lists them, saves nothing
    python scripts/fix_approx_km_typos.py --apply    # save the corrections

A trip is listed when its Approx KM (or its older "approx trip distance"):
  over      is over 3,000 km (no trip from here runs that far one way), or
  hire      equals its hire amount (and is over 1,000), or
  sheet     is more than 2 x what its own trip sheet ran, and 50 km more
            (sheet over 50 km): one loaded leg can't run further than its whole sheet.

What it is corrected to, first found:
  route     its customer route's Approx Distance
  usual     the usual (middle) Approx KM of at least 2 other trips with the same
            origin and destination whose Approx KM look right
  cleared   nothing reliable: the box is emptied, so Profitability falls back
            to the route's km, else the trip sheet's km (as before Approx KM)

Every correction is written to the trip's Edit History ("Approx KM fix script"),
and every listed trip to a CSV (approx_km_fixes_<date>_<time>.csv). Deleted trips
are left alone. Running it again finds nothing more to fix.
"""
from __future__ import annotations

import argparse
import csv
import os
import statistics
import sys
from collections import defaultdict
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

SCRIPT_NAME = "Approx KM fix script"
MAX_ONE_WAY = 3000
HIRE_MIN = 1000
SHEET_TIMES = 2      # one loaded leg can't run further than its whole sheet
SHEET_SLACK = 50     # ... by this many km at least (a rough estimate on a short sheet isn't a typo)
SHEET_MIN = 50


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _place(s) -> str:
    return " ".join((s or "").replace(",", " ").split()).lower()


def why_wrong(km: float, hire: float, sheet_km: float) -> str | None:
    if km > MAX_ONE_WAY:
        return f"over {MAX_ONE_WAY:,} km"
    if km > HIRE_MIN and hire and abs(km - hire) < 0.01:
        return "same as the hire amount"
    if sheet_km > SHEET_MIN and km > sheet_km * SHEET_TIMES and km - sheet_km >= SHEET_SLACK:
        return f"over {SHEET_TIMES:g} x its sheet's {sheet_km:,.0f} km"
    return None


def find(db):
    """[(trip, field, km, why, new_km or None, how)] for every trip to correct."""
    import models
    trips = db.query(models.Trip).filter(models.Trip.deleted_at.is_(None)).all()
    hire = lambda t: _f(t.closure.hire_amount) if t.closure is not None else 0.0
    sheet = lambda t: _f(t.sheet.total_km) if t.sheet is not None else 0.0

    # The usual Approx KM of each origin -> destination, from trips that look right.
    usual: dict[tuple, list[float]] = defaultdict(list)
    bad = []
    for t in trips:
        for field in ("approx_km", "approx_trip_distance"):
            km = _f(getattr(t, field))
            if km <= 0:
                continue
            why = why_wrong(km, hire(t), sheet(t))
            if why:
                bad.append((t, field, km, why))
            elif field == "approx_km":
                usual[(_place(t.origin), _place(t.destination))].append(km)

    routes = {}
    out = []
    for t, field, km, why in bad:
        rid = t.customer_destination_id
        if rid and rid not in routes:
            r = db.get(models.CustomerDestination, rid)
            routes[rid] = _f(r.approx_distance_km) if r is not None else 0.0
        route_km = routes.get(rid, 0.0)
        same = usual.get((_place(t.origin), _place(t.destination)), [])
        if route_km > 0 and not why_wrong(route_km, hire(t), sheet(t)):
            new, how = route_km, "route"
        elif len(same) >= 2:
            new, how = round(statistics.median(same), 2), f"usual ({len(same)} trips)"
        else:
            new, how = None, "cleared"
        out.append((t, field, km, why, new, how))
    out.sort(key=lambda r: (r[0].scheduled_date or r[0].assigned_date or datetime.min.date(), r[0].id))
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Correct Approx KM typos (e.g. the hire typed into Approx KM).")
    ap.add_argument("--apply", action="store_true", help="save the corrections (default: check only)")
    a = ap.parse_args(argv)
    # Print place names safely even when the output goes to a file or a server log.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass

    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(HERE), ".env"))
    import database
    import models
    db = database.SessionLocal()
    try:
        rows = find(db)
        if not rows:
            print("No Approx KM typos found.")
            return 0
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        path = os.path.join(os.getcwd(), f"approx_km_fixes_{stamp}.csv")
        with open(path, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["Trip", "Date", "Truck", "From", "To", "Field", "Approx KM now", "Why it's wrong",
                        "Hire", "Sheet KM", "Corrected to", "From where", "Saved"])
            for t, field, km, why, new, how in rows:
                w.writerow([t.trip_id, t.scheduled_date or t.assigned_date, t.vehicle_id, t.origin, t.destination, field,
                            km, why, _f(t.closure.hire_amount) if t.closure else "", _f(t.sheet.total_km) if t.sheet else "",
                            "" if new is None else new, how, "yes" if a.apply else "no (check only)"])
        print(f"{len(rows)} trip(s) with an Approx KM typo:\n")
        for t, field, km, why, new, how in rows:
            to = f"{new:,.0f} km" if new is not None else "(emptied)"
            print(f"  {t.trip_id:<10} {str(t.scheduled_date or ''):<10} {(t.origin or '')[:16]:<16} -> {(t.destination or '')[:16]:<16}"
                  f" {km:>9,.0f} km  {why:<26} -> {to:<10} [{how}]" + ("" if field == "approx_km" else f"  ({field})"))
        if not a.apply:
            print(f"\nCheck only - nothing saved. Listed in {path}\nRun again with --apply to save.")
            return 0
        for t, field, km, why, new, how in rows:
            setattr(t, field, new)
            if field == "approx_km" and new is None:
                t.approx_km_source = None
            db.add(models.TripEditEvent(
                trip_id=t.id, event="Trip Updated", actor_name=SCRIPT_NAME, actor_role="Admin",
                remark=(f"Approx KM {km:,.0f} -> " + (f"{new:,.0f}" if new is not None else "emptied")
                        + f" ({why}; corrected from: {how}).")[:300]))
        db.commit()
        print(f"\nSaved {len(rows)} correction(s). Listed in {path}")
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
