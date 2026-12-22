"""Tidies the Fuel Station names in Fuel History and fills Our Facilities →
Fuel Stations from them (2026-12-20).

Until now the Fuel Station dropdown listed every name ever typed, so repeats,
typos and non-stations crept in. From now on the dropdown is the Fuel Stations
tab of Our Facilities (a new name typed in a fuel log is added there by itself).
This script, once:
  1. merges repeats and typos into one name (MERGE below);
  2. clears names that are not a fuel station (CLEAR below): the station is
     left empty on those fuel logs;
  3. adds every name left to Our Facilities → Fuel Stations (if not there yet).

Run it from the backend folder (it uses the server's .env, the same database
as the app):

    python scripts/fuel_stations_cleanup.py            # check only: shows what it would do, saves nothing
    python scripts/fuel_stations_cleanup.py --apply    # save it

Every changed fuel log gets a "Log Edited" line in its Edit History (by
"Fuel station clean-up"), every added station a "Created" line in Our
Facilities' Edit History. --apply also writes fuel_stations_undo_<date>_<time>.sql,
which puts every name back and removes the stations it added. It prints the
database name first: check it. Running it again finds nothing more to do.
"""
from __future__ import annotations

import argparse
import os
import sys
from collections import Counter
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from sqlalchemy import text  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402

ACTOR = "Fuel station clean-up"
# Same station, one name. Keys and values compared ignoring case and spaces.
MERGE = {
    "HP": "HINDUSTAN PETROLEUM",
    "RAMRSH FUELS": "RAMESH FUELS",
}
# Not a fuel station: "Trip Sheet" was filled in by the Trip Sheet when its
# station box was empty; GILBARCO makes pump machines (read off a pump screen).
CLEAR = {"TRIP SHEET", "GILBARCO"}

# The same columns the backend adds at start-up (main.py), in case it hasn't
# been restarted since this change.
DDL = (
    "ALTER TABLE cfs_yard_entries MODIFY COLUMN kind ENUM('CFS','YARD','FUEL') NOT NULL",
    "ALTER TABLE cfs_yard_entries ADD COLUMN added_from VARCHAR(200) NULL",
)


def norm(s: str | None) -> str:
    return " ".join((s or "").split()).upper()


def sql_str(s: str | None) -> str:
    return "NULL" if s is None else "'" + s.replace("\\", "\\\\").replace("'", "''") + "'"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="save the changes (default: only show them)")
    args = ap.parse_args()

    db = database.SessionLocal()
    try:
        print("Database:", db.execute(text("SELECT DATABASE()")).scalar())
        merge = {norm(k): v for k, v in MERGE.items()}

        logs = db.query(models.FuelLog).filter(models.FuelLog.fuel_station.isnot(None)).all()
        changes: list[tuple[models.FuelLog, str, str | None]] = []
        for log in logs:
            key = norm(log.fuel_station)
            if not key:
                new = None
            elif key in CLEAR:
                new = None
            elif key in merge:
                new = merge[key]
            else:
                new = " ".join(log.fuel_station.split())
            if new != log.fuel_station:
                changes.append((log, log.fuel_station, new))

        summary = Counter((old, new) for _, old, new in changes)
        print(f"\nFuel logs to change: {len(changes)}")
        for (old, new), n in sorted(summary.items(), key=lambda x: -x[1]):
            print(f"  {old!r:28} -> {new or '(empty)'!r:24} {n} log(s)")

        after = Counter()
        for log in logs:
            hit = next((new for lg, _, new in changes if lg is log), log.fuel_station)
            if hit:
                after[hit] += 1
        print("\nNames left, each a fuel station:")
        for name, n in sorted(after.items()):
            print(f"  {name:28} {n} log(s)")

        if not args.apply:
            print("\nCheck only: nothing saved. Run with --apply to save.")
            return

        for stmt in DDL:
            try:
                db.execute(text(stmt))
                db.commit()
            except Exception:
                db.rollback()   # already there

        E = models.CfsYardEntry
        have = {norm(n) for (n,) in db.query(E.name).filter(E.kind == "FUEL", E.deleted_at.is_(None)).all()}
        added: list[models.CfsYardEntry] = []
        for name in sorted(after):
            if norm(name) not in have:
                e = E(kind="FUEL", name=name)
                db.add(e)
                db.flush()
                db.add(models.CfsYardEditEvent(entry_id=e.id, kind="FUEL", name=name, event="Created",
                                               detail="From the names already in Fuel History", actor_name=ACTOR))
                added.append(e)
                have.add(norm(name))

        for log, _old, new in changes:
            log.fuel_station = new
            db.add(models.FuelLogEditEvent(truck_id=log.truck_id, log_id=log.id, log_date=log.date,
                                           litres=log.litres, event="Log Edited", actor_name=ACTOR))
        db.commit()

        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        undo = os.path.join(HERE, f"fuel_stations_undo_{stamp}.sql")
        with open(undo, "w", encoding="utf-8") as f:
            f.write("-- Undo for scripts/fuel_stations_cleanup.py --apply\n")
            by_old: dict[str | None, list[int]] = {}
            for log, old, _new in changes:
                by_old.setdefault(old, []).append(log.id)
            for old, ids in by_old.items():
                f.write(f"UPDATE fuel_logs SET fuel_station = {sql_str(old)} WHERE id IN ({', '.join(map(str, ids))});\n")
            if added:
                ids = ", ".join(str(e.id) for e in added)
                f.write(f"DELETE FROM cfs_yard_edit_events WHERE entry_id IN ({ids}) AND actor_name = {sql_str(ACTOR)};\n")
                f.write(f"DELETE FROM cfs_yard_entries WHERE id IN ({ids});\n")
            f.write(f"DELETE FROM fuel_log_edit_events WHERE actor_name = {sql_str(ACTOR)};\n")
        print(f"\nSaved: {len(changes)} fuel log(s) changed, {len(added)} fuel station(s) added.")
        print("Undo file:", undo)
    finally:
        db.close()


if __name__ == "__main__":
    main()
