"""Diesel fill mileage check (fuel_check.py, 2026-12-09): a fill over 5% worse
than the truck's normal is marked with the reason it was saved anyway; over 15%
worse (or a likely typo) also notifies the Admins; the recap names a truck
whose last 5 fills together run over 5% below its normal."""
import json
from datetime import date, timedelta

import fuel_check
import models
from world import create_truck

D0 = date.today() - timedelta(days=40)


def _fill(api, truck, days, odo, litres, reason=None):
    body = {"truck_id": truck["id"], "date": (D0 + timedelta(days=days)).isoformat(), "odometer": odo,
            "litres": litres, "price_per_litre": 100, "total_cost": litres * 100}
    if reason is not None:
        body["mileage_reason"] = reason
    return api.post("/maintenance/fuel-logs", json=body)


def _normal_fills(api, truck, n=6, start=10_000):
    """n fills at 4.0 km/L (400 km on 100 L); returns the last odometer."""
    odo = start
    _fill(api, truck, 0, odo, 100)
    for i in range(1, n + 1):
        odo += 400
        _fill(api, truck, i, odo, 100)
    return odo


def _alerts(db, log_id):
    db.expire_all()
    return [n for n in db.query(models.Notification).filter(models.Notification.event_type == fuel_check.EVENT).all()
            if json.loads(n.message or "{}").get("log_id") == log_id]


def test_a_normal_fill_is_not_flagged(api, db):
    t = create_truck(api)
    odo = _normal_fills(api, t)
    log = _fill(api, t, 10, odo + 396, 100)          # 3.96 km/L: 1% worse
    assert log["mileage_flag"] is None


def test_a_fill_over_5_percent_worse_keeps_its_reason_without_alerting(api, db):
    t = create_truck(api)
    odo = _normal_fills(api, t)
    log = _fill(api, t, 10, odo + 370, 100, reason="Tank not filled full last time")   # 3.7: 7.5% worse
    assert log["mileage_flag"] == "check" and float(log["mileage_pct"]) < -5
    assert log["mileage_reason"] == "Tank not filled full last time"
    assert not _alerts(db, log["id"])


def test_a_fill_over_15_percent_worse_alerts_the_admins(api, db):
    t = create_truck(api)
    odo = _normal_fills(api, t)
    log = _fill(api, t, 10, odo + 300, 100, reason="Loaded both ways")                  # 3.0: 25% worse
    assert log["mileage_flag"] == "alert"
    (n,) = _alerts(db, log["id"])
    m = json.loads(n.message)
    assert n.target_roles == "Admin" and m["kmpl"] == 3.0 and m["normal"] == 4.0 and m["reason"] == "Loaded both ways"
    # Editing something else doesn't alert again.
    api.put(f"/maintenance/fuel-logs/{log['id']}", json={"fuel_station": "IOC"})
    assert len(_alerts(db, log["id"])) == 1


def test_a_likely_typo_alerts_even_without_a_normal(api, db):
    t = create_truck(api)
    _fill(api, t, 0, 10_000, 100)
    log = _fill(api, t, 1, 13_000, 100)               # 30 km/L: a wrong odometer digit
    assert log["mileage_flag"] == "alert" and len(_alerts(db, log["id"])) == 1


def test_a_slightly_better_fill_is_not_flagged(api, db):
    t = create_truck(api)
    odo = _normal_fills(api, t)
    assert _fill(api, t, 10, odo + 440, 100)["mileage_flag"] is None   # 4.4 km/L: 10% better


def test_a_fill_over_15_percent_better_keeps_its_reason_without_alerting(api, db):
    """Better isn't a loss, but the tank wasn't filled full or a fill was missed:
    asked about, never an Admin alert, not in the recap's below-normal list."""
    t = create_truck(api)
    odo = _normal_fills(api, t)
    log = _fill(api, t, 10, odo + 480, 100, reason="Tank not filled full")   # 4.8 km/L: 20% better
    assert log["mileage_flag"] == "better" and float(log["mileage_pct"]) >= 15
    assert log["mileage_reason"] == "Tank not filled full" and not _alerts(db, log["id"])
    import daily_summary
    _, attention, _ = daily_summary._fuel(db, D0 + timedelta(days=10))
    assert not any(t["registration_number"] in x["text"] for x in attention)


def test_the_recap_names_a_truck_whose_last_5_fills_run_below_normal(api, db):
    t = create_truck(api)
    odo = _normal_fills(api, t, n=6)
    for i in range(5):                                # 5 fills at 3.7 km/L: 7.5% worse each
        odo += 370
        _fill(api, t, 10 + i, odo, 100, reason="pytest")
    s = fuel_check.streak(db, t["id"])
    assert s is not None and round(s["kmpl"], 2) == 3.7 and round(s["normal"], 2) == 4.0
    assert round(s["extra_litres"]) == round(500 - 1850 / 4.0)

    import daily_summary
    day = D0 + timedelta(days=14)
    _, attention, _ = daily_summary._fuel(db, day)
    assert any(t["registration_number"] in a["text"] and "last 5 fills" in a["text"] for a in attention)


def test_two_fills_on_one_day_list_the_later_one_first(api):
    """2026-12-20: two driver fills on the same day came out in the wrong order."""
    t = create_truck(api)
    _fill(api, t, 0, 10_000, 100)
    _fill(api, t, 5, 10_070, 20)       # same day, the earlier fill
    _fill(api, t, 5, 10_200, 30)       # same day, the later fill
    logs = api.get(f"/maintenance/fuel-logs?truck_id={t['id']}")
    assert [l["odometer"] for l in logs] == [10_200, 10_070, 10_000]
