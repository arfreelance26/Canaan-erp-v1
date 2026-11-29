"""scripts/fix_approx_km_typos.py: trips whose Approx KM is a typo (the hire
typed in, or far over what the truck ran) - listed in check mode, corrected
with --apply, written to the trip's Edit History."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import fix_approx_km_typos as F  # noqa: E402
from world import complete_and_close, create_trip, fresh_trip, tag  # noqa: E402


def test_what_counts_as_a_typo():
    assert F.why_wrong(47400, 47400, 800) == "over 3,000 km"
    assert F.why_wrong(2500, 2500, 0) == "same as the hire amount"
    assert F.why_wrong(1300, 20000, 400) == "over 2 x its sheet's 400 km"
    assert F.why_wrong(2000, 26000, 786) == "over 2 x its sheet's 786 km"   # TRP-2084: 2,000 km on a 786 km sheet
    assert F.why_wrong(75, 3000, 60) is None             # a rough estimate on a short sheet, not a typo
    assert F.why_wrong(500, 20000, 300) is None          # 1-2 x: either may be wrong; Profitability flags the sheet "short"
    assert F.why_wrong(400, 20000, 800) is None          # an Outstation sheet holds there and back
    assert F.why_wrong(900, 900, 0) is None              # small: may really be both


def test_check_then_apply(api, world, db, monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    dest = "PYTEST TYPO TOWN " + tag()
    bad = fresh_trip(api, world, destination=dest, approx_km=47400)
    complete_and_close(api, bad)
    good = []
    for km in (390, 410):
        good.append(create_trip(api, world, driver_id=bad["driver_id"], vehicle_id=bad["vehicle_id"], destination=dest, approx_km=km))
        complete_and_close(api, good[-1])

    assert F.main([]) == 0                                # check only: nothing saved
    assert float(api.get(f"/trips/{bad['id']}")["approx_km"]) == 47400
    assert list(tmp_path.glob("approx_km_fixes_*.csv"))

    assert F.main(["--apply"]) == 0
    assert float(api.get(f"/trips/{bad['id']}")["approx_km"]) == 400      # the usual of the other two
    for g in good:
        assert float(api.get(f"/trips/{g['id']}")["approx_km"]) in (390, 410)
    import models
    db.expire_all()
    ev = db.query(models.TripEditEvent).filter_by(trip_id=bad["id"], actor_name=F.SCRIPT_NAME).one()
    assert "47,400 -> 400" in ev.remark
    assert not [r for r in F.find(db) if r[0].id == bad["id"]]      # nothing left to fix
