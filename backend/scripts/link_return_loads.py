"""Links each old Return Load (trip category RETURN TRIP) to the Import trip it
came back from, so Profitability can show the two as one journey.

Return Loads booked before linking existed (Nov 2026) were never linked: they
have no "comes after" trip, so Profitability can't put them with their Import
trip - the Import trip's sheet holds the whole journey's km, and the Return
Load shows 0 km.

The rule: a Return Load is linked to the trip just before it on the SAME truck
(by trip date, then booking order), when that trip is
  - an Import trip (or an old OUTSTATION one), or
  - a Return Load that is linked itself (a second Return Load on the same journey).
It is NOT linked, and is listed for a person to decide, when the trip before it
  - is anything else (Export, Local, Shifting ...), or none was found,
  - already has another trip linked after it,
  - was marked "no Return Load" by staff.
Linked ones that are worth a second look (the trip before was booked after the
Return Load, or is more than 7 days before it) are listed too.

Run it on the server, from the backend folder (it uses the server's .env, the
same database as the app), AFTER sort_outstation_trips.py - it needs the Import
trips sorted first:

    python scripts/link_return_loads.py            # check only: lists them, saves nothing
    python scripts/link_return_loads.py --apply    # save the links

Every link is written to both trips' Edit History ("Return Load link script"),
and every Return Load checked to a CSV (return_load_links_<date>_<time>.csv).
Running it again finds nothing more to link (except the ones left for a person).
Deleted and cancelled trips are left alone.
"""
from __future__ import annotations

import argparse
import csv
import os
import sys
from datetime import date, datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

SCRIPT_NAME = "Return Load link script"
RETURN = "RETURN TRIP"
FAR_DAYS = 7


def _day(t) -> date:
    return t.scheduled_date or t.assigned_date or t.booking_created_date or date.min


def _key(t) -> tuple:
    return (_day(t), t.id)


def find(db) -> list[dict]:
    """One row per unlinked live Return Load, oldest first:
    {trip, prev, link (bool), why, look (a note worth a second look, or "")}."""
    import models
    from categories import takes_return
    T = models.Trip
    live = (db.query(T).filter(T.deleted_at.is_(None), T.status != "Cancelled").all())
    by_truck: dict[str, list] = {}
    for t in live:
        if t.vehicle_id:
            by_truck.setdefault(t.vehicle_id, []).append(t)
    for ts in by_truck.values():
        ts.sort(key=_key)
    taken = {t.return_of_trip_id for t in live if t.return_of_trip_id}      # trips with a trip linked after them
    linked = {t.id for t in live if t.return_of_trip_id}                     # trips that are linked themselves
    todo = sorted((t for t in live if t.trip_category == RETURN and not t.return_of_trip_id), key=_key)
    out = []
    for rl in todo:
        mine = by_truck.get(rl.vehicle_id or "", [])
        before = [t for t in mine if t.id != rl.id and _key(t) < _key(rl)]
        prev = before[-1] if before else None
        row = {"trip": rl, "prev": prev, "link": False, "why": "", "look": ""}
        out.append(row)
        if prev is None:
            row["why"] = "no trip before it on this truck" if rl.vehicle_id else "no truck on the trip"
            continue
        if prev.id in taken:
            row["why"] = f"{prev.trip_id} already has a trip linked after it"
            continue
        if prev.no_return_confirmed_by:
            row["why"] = f"{prev.trip_id} was marked 'no Return Load' by {prev.no_return_confirmed_by}"
            continue
        if takes_return(prev.trip_category):
            row["why"] = f"after Import trip {prev.trip_id}"
        elif prev.trip_category == RETURN and prev.id in linked:
            row["why"] = f"second Return Load, after {prev.trip_id}"
        else:
            row["why"] = f"the trip before it, {prev.trip_id}, is {prev.trip_category or 'blank'} - pick by hand"
            continue
        row["link"] = True
        taken.add(prev.id)
        linked.add(rl.id)
        notes = []
        if prev.id > rl.id:
            notes.append(f"{prev.trip_id} was booked after {rl.trip_id}")
        gap = (_day(rl) - _day(prev)).days
        if gap > FAR_DAYS:
            notes.append(f"{gap} days after {prev.trip_id}")
        row["look"] = "; ".join(notes)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Link old Return Loads to the Import trip they came back from.")
    ap.add_argument("--apply", action="store_true", help="save (default: check only)")
    a = ap.parse_args(argv)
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
        old = db.query(models.Trip).filter(models.Trip.trip_category == "OUTSTATION",
                                           models.Trip.deleted_at.is_(None)).count()
        if old:
            print(f"Note: {old} trip(s) are still OUTSTATION - run sort_outstation_trips.py first.\n"
                  "(Old OUTSTATION trips are linked like Import trips, so this is safe, just less tidy.)\n")
        rows = find(db)
        if not rows:
            print("No unlinked Return Loads.")
            return 0
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        path = os.path.join(os.getcwd(), f"return_load_links_{stamp}.csv")
        with open(path, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["Return Load", "Date", "Truck", "From", "To", "Trip before", "Its category", "Its date",
                        "Its route", "Linked", "Why", "Worth a look"])
            for r in rows:
                t, p = r["trip"], r["prev"]
                w.writerow([t.trip_id, _day(t), t.vehicle_id, t.origin, t.destination,
                            p.trip_id if p else "", p.trip_category if p else "", _day(p) if p else "",
                            f"{p.origin} -> {p.destination}" if p else "",
                            ("yes" if r["link"] else "no") if a.apply else ("would link" if r["link"] else "no"),
                            r["why"], r["look"]])
        ok = [r for r in rows if r["link"]]
        left = [r for r in rows if not r["link"]]
        look = [r for r in ok if r["look"]]
        print(f"{len(rows)} unlinked Return Load(s): {len(ok)} can be linked, {len(left)} left for a person.")
        for title, group in (("\nLinked, worth a second look:", look), ("\nLeft for a person to pick:", left)):
            if group:
                print(title)
                for r in group:
                    t = r["trip"]
                    print(f"  {t.trip_id:<10} {str(_day(t)):<10} {t.vehicle_id or '':<10} "
                          f"{(t.origin or '')[:14]:<14} -> {(t.destination or '')[:14]:<14} {r['look'] or r['why']}")
        if not a.apply:
            print(f"\nCheck only - nothing saved. Listed in {path}\nRun again with --apply to save.")
            return 0
        for r in ok:
            t, p = r["trip"], r["prev"]
            t.return_of_trip_id = p.id
            db.add(models.TripEditEvent(
                trip_id=t.id, event="Trip Updated", actor_name=SCRIPT_NAME, actor_role="Admin",
                remark=f"Linked after {p.trip_id} (old Return Load, {r['why']})."[:300]))
            db.add(models.TripEditEvent(
                trip_id=p.id, event="Trip Updated", actor_name=SCRIPT_NAME, actor_role="Admin",
                remark=f"Return Load {t.trip_id} linked after this trip (old Return Load)."[:300]))
        db.commit()
        print(f"\nLinked {len(ok)} Return Load(s). Listed in {path}")
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
