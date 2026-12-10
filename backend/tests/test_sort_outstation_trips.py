"""scripts/sort_outstation_trips.py: old OUTSTATION trips sorted into Import /
Export trips by cargo - listed in check mode, saved with --apply, written to
Edit History; an Export-cargo trip linked like an Import trip becomes Import."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import sort_outstation_trips as S  # noqa: E402
from world import create_trip, fresh_trip  # noqa: E402


def test_rules():
    assert S.decide("EXPORT", False) == (S.EXPORT, "cargo EXPORT")
    assert S.decide("COASTAL", False)[0] == S.EXPORT
    assert S.decide("IMPORT", False)[0] == S.IMPORT
    assert S.decide("OPEN LOAD", False)[0] == S.IMPORT
    assert S.decide("EXPORT", True)[0] == S.IMPORT          # linked like an Import trip
    assert S.decide("EMPTY", False)[0] is None and S.decide(None, False)[0] is None


def test_check_then_apply(api, world, db, monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    exp = fresh_trip(api, world, trip_category="OUTSTATION", cargo_classification="EXPORT")
    coast = fresh_trip(api, world, trip_category="OUTSTATION", cargo_classification="COASTAL")
    imp = fresh_trip(api, world, trip_category="OUTSTATION", cargo_classification="OPEN LOAD")
    empty = fresh_trip(api, world, trip_category="OUTSTATION", cargo_classification="EMPTY")
    linked = fresh_trip(api, world, trip_category="OUTSTATION", cargo_classification="EXPORT")
    api.patch(f"/trips/{linked['id']}/status", json={"status": "Completed"})
    create_trip(api, world, trip_category="RETURN TRIP", driver_id=linked["driver_id"], vehicle_id=linked["vehicle_id"],
                origin="X", destination="Y", return_of_trip_id=linked["id"])
    gone = fresh_trip(api, world, trip_category="OUTSTATION", cargo_classification="IMPORT")
    api.delete(f"/trips/{gone['id']}", json={"reason": "pytest"})

    assert S.main([]) == 0                                     # check only
    assert api.get(f"/trips/{exp['id']}")["trip_category"] == "OUTSTATION"
    assert list(tmp_path.glob("outstation_sort_*.csv"))

    assert S.main(["--apply"]) == 0
    cat = lambda t: api.get(f"/trips/{t['id']}")["trip_category"]
    assert cat(exp) == S.EXPORT and cat(coast) == S.EXPORT
    assert cat(imp) == S.IMPORT and cat(linked) == S.IMPORT
    assert cat(empty) == "OUTSTATION"                          # not sorted
    import models
    db.expire_all()
    assert db.get(models.Trip, gone["id"]).trip_category == S.IMPORT     # deleted trips too
    ev = db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == exp["id"],
                                              models.TripEditEvent.actor_name == S.SCRIPT_NAME).all()
    assert len(ev) == 1 and S.EXPORT in ev[0].remark
    assert S.main(["--apply"]) == 0                           # again: only the unsorted one is left
