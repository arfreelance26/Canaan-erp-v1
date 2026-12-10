"""Sorts the old OUTSTATION trips into IMPORT TRIP (OUTSTATION) and EXPORT TRIP
(OUTSTATION) (the split of 2026-12-07), by their cargo:

  EXPORT, COASTAL      -> EXPORT TRIP (OUTSTATION)   round trip, route km x 2, never a Return Trip
  IMPORT, OPEN LOAD    -> IMPORT TRIP (OUTSTATION)   one way, Return Trips / journeys
  linked like Import   -> IMPORT TRIP (OUTSTATION)   an EXPORT / COASTAL trip with a trip linked
                                                     after it (its Return Trip), or itself linked
                                                     after another trip, or marked "no Return
                                                     Trip": it ran one way, so it stays one
  any other cargo      -> left as OUTSTATION, listed ("not sorted")

Deleted (recycle bin) trips are sorted too, so a restored trip is already right.
A trip sheet's own copy of the category (trip_type) follows when it says OUTSTATION.

Run it on the server, from the backend folder (it uses the server's .env, the
same database as the app), AFTER the new backend has started once - its
startup adds the two new values to the trips table:

    python scripts/sort_outstation_trips.py            # check only: lists them, saves nothing
    python scripts/sort_outstation_trips.py --apply    # save

Every change is written to the trip's Edit History ("Outstation sort script"),
and every OUTSTATION trip to a CSV (outstation_sort_<date>_<time>.csv). Running
it again finds nothing more to sort (except the "not sorted" ones).

Safety: production MySQL runs non-strict, where saving a value the column
doesn't know silently blanks it. So the script first checks the trips table
knows both new values and stops if it doesn't (start the new backend first).
"""
from __future__ import annotations

import argparse
import csv
import os
import sys
from collections import Counter
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

SCRIPT_NAME = "Outstation sort script"
IMPORT = "IMPORT TRIP (OUTSTATION)"
EXPORT = "EXPORT TRIP (OUTSTATION)"
BY_CARGO = {"EXPORT": EXPORT, "COASTAL": EXPORT, "IMPORT": IMPORT, "OPEN LOAD": IMPORT}


def decide(cargo: str | None, linked: bool) -> tuple[str | None, str]:
    """(new category or None, why) for an OUTSTATION trip."""
    c = (cargo or "").strip().upper()
    to = BY_CARGO.get(c)
    if to is None:
        return None, f"not sorted: cargo {c or 'blank'}"
    if to == EXPORT and linked:
        return IMPORT, f"cargo {c}, but linked like an Import trip (Return Trip / link)"
    return to, f"cargo {c}"


def column_ready(db) -> bool:
    """The trips table knows both new values (else non-strict MySQL would blank them)."""
    from sqlalchemy import text
    row = db.execute(text("SHOW COLUMNS FROM trips LIKE 'trip_category'")).first()
    kind = str(row[1]) if row else ""
    return IMPORT in kind and EXPORT in kind


def find(db):
    """[(trip, new category or None, why)] for every OUTSTATION trip, deleted ones too."""
    import models
    T = models.Trip
    trips = db.query(T).filter(T.trip_category == "OUTSTATION").all()
    live = db.query(T.return_of_trip_id).filter(T.deleted_at.is_(None), T.status != "Cancelled",
                                                 T.return_of_trip_id.isnot(None)).all()
    has_after = {r[0] for r in live}
    out = []
    for t in trips:
        linked = t.id in has_after or t.return_of_trip_id is not None or bool(t.no_return_confirmed_by)
        new, why = decide(t.cargo_classification, linked)
        out.append((t, new, why))
    out.sort(key=lambda r: (r[0].scheduled_date or r[0].assigned_date or datetime.min.date(), r[0].id))
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Sort old OUTSTATION trips into Import / Export trips by cargo.")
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
        if not column_ready(db):
            print("STOPPED: the trips table doesn't know IMPORT / EXPORT TRIP (OUTSTATION) yet.\n"
                  "Deploy and start the new backend once (its startup adds them), then run this again.")
            return 2
        rows = find(db)
        if not rows:
            print("No OUTSTATION trips left to sort.")
            return 0
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        path = os.path.join(os.getcwd(), f"outstation_sort_{stamp}.csv")
        with open(path, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["Trip", "Date", "Truck", "From", "To", "Cargo", "Deleted", "New category", "Why", "Saved"])
            for t, new, why in rows:
                w.writerow([t.trip_id, t.scheduled_date or t.assigned_date, t.vehicle_id, t.origin, t.destination,
                            t.cargo_classification, "yes" if t.deleted_at else "", new or "(left as OUTSTATION)", why,
                            ("yes" if new else "no") if a.apply else "no (check only)"])
        counts = Counter((new or "left as OUTSTATION", bool(t.deleted_at)) for t, new, _ in rows)
        print(f"{len(rows)} OUTSTATION trip(s):")
        for (to, deleted), n in sorted(counts.items()):
            print(f"  {n:>5}  -> {to}" + ("   (deleted)" if deleted else ""))
        odd = [(t, why) for t, new, why in rows if new is None or "linked like" in why]
        if odd:
            print("\nWorth a look:")
            for t, why in odd:
                print(f"  {t.trip_id:<10} {str(t.scheduled_date or ''):<10} {(t.origin or '')[:16]:<16} -> "
                      f"{(t.destination or '')[:16]:<16} {why}" + ("  (deleted)" if t.deleted_at else ""))
        if not a.apply:
            print(f"\nCheck only - nothing saved. Listed in {path}\nRun again with --apply to save.")
            return 0
        n = 0
        for t, new, why in rows:
            if new is None:
                continue
            t.trip_category = new
            if t.sheet is not None and (t.sheet.trip_type or "").strip().upper() == "OUTSTATION":
                t.sheet.trip_type = new
            db.add(models.TripEditEvent(
                trip_id=t.id, event="Trip Updated", actor_name=SCRIPT_NAME, actor_role="Admin",
                remark=f"Trip Category OUTSTATION -> {new} ({why})."[:300]))
            n += 1
        db.commit()
        print(f"\nSaved {n} trip(s). Listed in {path}")
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
