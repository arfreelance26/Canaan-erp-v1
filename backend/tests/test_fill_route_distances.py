"""scripts/fill_route_distances.py: fills in routes with no road distance,
saving only sure answers, only with --apply, within its credit cap."""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))


@pytest.fixture
def script():
    import fill_route_distances
    return fill_route_distances


def _route(db, **kw):
    import models
    c = db.query(models.Customer).first()
    r = models.CustomerDestination(customer_id=c.id, destination_name=kw.pop("destination_name", "PYTEST TOWN"),
                                   destination_state="Tamil Nadu", origin_address=kw.pop("origin_address", "TUTICORIN"),
                                   origin_state="Tamil Nadu", status="ACTIVE", **kw)
    db.add(r)
    db.commit()
    return r


def _session():
    import database
    return database.SessionLocal()


def _fake(monkeypatch, km=276.4, sure=True, warnings=()):
    import geo_distance
    calls = []

    def fake(oa, os_, da, ds, op, dp):
        calls.append((oa, da, op, dp))
        return {"km": km, "sure": sure, "warnings": list(warnings)}
    monkeypatch.setattr(geo_distance, "road_distance", fake)
    return calls


def _only(db, script, r, tmp_path, **kw):
    """Run the script on just this route (other routes in the test DB left alone)."""
    import models
    others = db.query(models.CustomerDestination).filter(models.CustomerDestination.id != r.id,
                                                         (models.CustomerDestination.approx_distance_km.is_(None))
                                                         | (models.CustomerDestination.approx_distance_km <= 0)).all()
    for o in others:
        o.approx_distance_km = 999999      # parked: not "empty" for this run
    db.commit()
    try:
        return script.run(db, out_path=str(tmp_path / "out.csv"), log=lambda *_: None, **kw)
    finally:
        for o in others:
            o.approx_distance_km = None
        db.commit()


def test_check_only_saves_nothing(api, world, script, monkeypatch, tmp_path):
    db = _session()
    try:
        r = _route(db)
        _fake(monkeypatch)
        res = _only(db, script, r, tmp_path)
        assert res["counts"] == {"would save": 1}
        db.refresh(r)
        assert r.approx_distance_km is None
        assert (tmp_path / "out.csv").read_text(encoding="utf-8").count("would save") == 1
    finally:
        db.close()


def test_apply_saves_a_sure_distance(api, world, script, monkeypatch, tmp_path):
    db = _session()
    try:
        r = _route(db)
        _fake(monkeypatch)
        assert _only(db, script, r, tmp_path, apply=True)["counts"] == {"saved": 1}
        db.refresh(r)
        assert float(r.approx_distance_km) == 276 and r.distance_source == "auto"
    finally:
        db.close()


def test_a_rough_answer_is_listed_not_saved(api, world, script, monkeypatch, tmp_path):
    db = _session()
    try:
        r = _route(db)
        _fake(monkeypatch, warnings=["Destination was matched in Karnataka, not Tamil Nadu."])
        res = _only(db, script, r, tmp_path, apply=True)
        assert res["counts"] == {"rough": 1} and "Karnataka" in res["rows"][0]["note"]
        db.refresh(r)
        assert r.approx_distance_km is None
    finally:
        db.close()


def test_a_route_with_no_origin_takes_its_trips_origin(api, world, script, monkeypatch, tmp_path):
    import models
    db = _session()
    try:
        r = _route(db, origin_address=None)
        r.origin_state = None
        db.commit()
        from world import fresh_trip
        t = fresh_trip(api, world, origin="TUTICORIN")
        db.query(models.Trip).filter(models.Trip.id == t["id"]).update({"customer_destination_id": r.id})
        db.commit()
        calls = _fake(monkeypatch)
        res = _only(db, script, r, tmp_path)
        assert res["rows"][0]["origin"] == "TUTICORIN" and res["rows"][0]["origin_from"] == "trips"
        assert calls[0][0] == "TUTICORIN"
    finally:
        db.close()


def test_stops_at_the_credit_cap(api, world, script, monkeypatch, tmp_path):
    db = _session()
    try:
        r = _route(db)
        calls = _fake(monkeypatch)
        monkeypatch.setattr(script, "credits_used_today", lambda db: 999)
        res = _only(db, script, r, tmp_path, apply=True, max_credits=1000)
        assert res["counts"] == {"not done": 1} and not calls
    finally:
        db.close()


def test_routes_trips_use_come_first(api, world, script, monkeypatch, tmp_path):
    import models
    from world import fresh_trip
    db = _session()
    try:
        idle = _route(db, destination_name="PYTEST IDLE")
        busy = _route(db, destination_name="PYTEST BUSY")
        t = fresh_trip(api, world)
        db.query(models.Trip).filter(models.Trip.id == t["id"]).update({"customer_destination_id": busy.id})
        db.commit()
        _fake(monkeypatch)
        others = db.query(models.CustomerDestination).filter(models.CustomerDestination.id.notin_([idle.id, busy.id]),
                                                             (models.CustomerDestination.approx_distance_km.is_(None))
                                                             | (models.CustomerDestination.approx_distance_km <= 0)).all()
        for o in others:
            o.approx_distance_km = 999999
        db.commit()
        try:
            res = script.run(db, out_path=str(tmp_path / "o.csv"), log=lambda *_: None)
        finally:
            for o in others:
                o.approx_distance_km = None
            db.commit()
        assert [r["route_id"] for r in res["rows"]] == [busy.id, idle.id] and res["rows"][0]["trips"] == 1
    finally:
        db.close()


def test_a_destination_typed_as_a_whole_route_is_measured_to_its_end():
    import fill_route_distances as f
    assert f.to_part("CHENNAI TO METTUR") == "METTUR"
    assert f.to_part("Chennai to Salem") == "Salem"
    for name in ("TUTICORIN", "TOTO", "STATION ROAD", ""):
        assert f.to_part(name) == name


def test_a_sure_answer_that_doesnt_fit_the_trips_is_not_saved():
    """Found on a copy of the real data: Geoapify was sure of 4 km for
    "CHENNAI TO METTUR" (trips ran ~790 km) and of 567 km for RAJAPALAIYAM
    (a namesake town; trips ran ~284 km there and back)."""
    import fill_route_distances as f
    assert f.misfit(4, 791) and f.misfit(567, 284)
    assert f.misfit(350, 791) is None       # one way of a round trip
    assert f.misfit(21, 64) is None         # a local run with extra moves
    assert f.misfit(500, None) is None      # no trips to compare with
