"""scripts/link_return_loads.py: old unlinked Return Loads are linked to the
Import trip just before them on the same truck (a second one after the first),
listed in check mode, saved with --apply, written to Edit History; the rest are
left for a person."""
import os
import sys
from datetime import date, timedelta

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import link_return_loads as S  # noqa: E402
from world import fresh_trip  # noqa: E402

IMPORT = "IMPORT TRIP (OUTSTATION)"
EXPORT = "EXPORT TRIP (OUTSTATION)"


def test_links_old_return_loads(api, world, db, monkeypatch, tmp_path):
    import models
    monkeypatch.chdir(tmp_path)
    base = date(2020, 3, 1)
    plan = [("imp", IMPORT, 0), ("rl1", S.RETURN, 1), ("rl2", S.RETURN, 2), ("exp", EXPORT, 4),
            ("rl3", S.RETURN, 5), ("imp2", IMPORT, 6), ("rl4", S.RETURN, 7)]
    made = {k: fresh_trip(api, world) for k, _, _ in plan}
    truck = made["imp"]["vehicle_id"]
    trips = {}
    for k, cat, d in plan:                 # all on one truck, as old data (no links)
        t = db.get(models.Trip, made[k]["id"])
        t.vehicle_id, t.trip_category, t.return_of_trip_id = truck, cat, None
        t.scheduled_date = t.assigned_date = t.booking_created_date = base + timedelta(days=d)
        trips[k] = t
    trips["imp2"].no_return_confirmed_by = "Pytest"
    db.commit()
    ids = {k: t.id for k, t in trips.items()}

    def link(k):
        db.commit()     # end the snapshot: the script saved through its own session
        return db.get(models.Trip, ids[k]).return_of_trip_id

    assert S.main([]) == 0                                     # check only
    assert link("rl1") is None
    assert list(tmp_path.glob("return_load_links_*.csv"))

    assert S.main(["--apply"]) == 0
    assert link("rl1") == ids["imp"]                           # after its Import trip
    assert link("rl2") == ids["rl1"]                           # a second Return Load on the same journey
    assert link("rl3") is None                                 # an Export before it: a person picks
    assert link("rl4") is None                                 # "no Return Load" was answered
    ev = db.query(models.TripEditEvent).filter(models.TripEditEvent.actor_name == S.SCRIPT_NAME,
                                               models.TripEditEvent.trip_id.in_([ids["rl1"], ids["imp"]])).all()
    assert len(ev) == 3          # rl1: linked after imp + rl2 linked after it; imp: rl1 linked after it

    db.commit()
    rows = {r["trip"].id: r for r in S.find(db)}               # again: only the ones left for a person
    assert ids["rl1"] not in rows and ids["rl2"] not in rows
    assert not rows[ids["rl3"]]["link"] and "pick by hand" in rows[ids["rl3"]]["why"]
    assert not rows[ids["rl4"]]["link"] and "no Return Load" in rows[ids["rl4"]]["why"]
