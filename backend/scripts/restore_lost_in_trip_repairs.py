"""Brings back in-trip repairs whose maintenance record was removed by mistake.

Until 2026-11-28, saving a trip sheet (Edit Trip Sheet, or correcting the Driver
Batta in Verify Trip) removed the trip's in-trip repair records: the sheet's
Major Repairs sync took them for old repairs no longer on the sheet. The repair
itself (the request) stayed "Approved", so Verify Trip still listed it, but the
truck's record, its costs and P&L lost it.

Each lost repair is rebuilt from its saved request (same type, date, odometer,
cost, vendor, items) and linked back to the request and its trip. Proof of
Payment files can't be brought back: they were removed with the record, so
attach them again in View Record if you have them.

Run it on the server, from the backend folder (it uses the server's .env, the
same database as the app):

    python scripts/restore_lost_in_trip_repairs.py            # check only: lists them, saves nothing
    python scripts/restore_lost_in_trip_repairs.py --apply    # rebuild them

Running it again finds nothing more to restore.
"""
from __future__ import annotations

import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

IN_TRIP = "IN-TRIP REPAIR"


def lost(db):
    import models
    return (db.query(models.MaintenanceRequest)
            .filter(models.MaintenanceRequest.kind == IN_TRIP, models.MaintenanceRequest.status == "Approved",
                    models.MaintenanceRequest.record_id.is_(None))
            .order_by(models.MaintenanceRequest.id).all())


def restore(db, apply: bool) -> list[dict]:
    import models
    import schemas
    from routers.maintenance import create_record

    out = []
    for req in lost(db):
        p = req.payload or {}
        trip = db.get(models.Trip, req.trip_id) if req.trip_id else None
        truck = db.get(models.Truck, req.truck_id)
        row = {"request": req.id, "trip": trip.trip_id if trip else "-",
               "truck": truck.registration_number if truck else req.truck_id,
               "type": p.get("maintenance_type"), "date": p.get("date"), "cost": p.get("cost"), "record": None}
        if apply:
            record = create_record(
                db, schemas.MaintenanceRecordCreate(**p),
                entered_by_name=req.submitted_by_name, actor_role=req.submitted_by_role,
                source=req.source, trip_id=req.trip_id,
            )
            req.record_id = record.id
            row["record"] = record.id
        out.append(row)
    if apply:
        db.commit()
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="rebuild them (without it, only lists them)")
    args = ap.parse_args()
    from database import SessionLocal
    db = SessionLocal()
    try:
        rows = restore(db, args.apply)
    finally:
        db.close()
    if not rows:
        print("Nothing to restore.")
        return
    for r in rows:
        done = f" -> record {r['record']}" if r["record"] else ""
        print(f"request {r['request']}: {r['trip']} | {r['truck']} | {r['type']} | {r['date']} | Rs {r['cost']}{done}")
    print(f"\n{len(rows)} lost in-trip repair(s)." + ("" if args.apply else " Run again with --apply to rebuild them."))


if __name__ == "__main__":
    main()
