"""Diesel fill mileage check (2026-12-09).

A fill whose km/L is worse than the truck's normal may be lost diesel - or a
partial fill, a heavy load, a typo. Three levels:

  check   more than WORSE_PCT % worse than normal: the person typing is asked
          to check the odometer and litres, and saves it with a reason
          (frontend FillMileageNote.mileageCheck - the same rule).
  alert   more than ALERT_PCT % worse, or outside FUEL_KML_MIN-MAX km/L (a
          typo or a missed fill): saved anyway, Admins get a notification.
  streak  (the recap) a truck's last STREAK_FILLS fills together more than
          WORSE_PCT % worse than its normal: a steady leak, in the Admin recap.

  better  (2026-12-09) more than ALERT_PCT % BETTER than normal: no money lost
          on this fill, but the tank probably wasn't filled full or a fill was
          missed (the next fill will look worse) - the person typing is asked
          why; no Admin alert, not in the recap's "below normal" list.

Better by less than ALERT_PCT % isn't flagged (fills swing both ways).

"Normal" is the truck's average km/L as Fuel History shows it
(maintenance.fuel_mileage_all): total km / total litres over its plausible
fills, odd ones out - worked out from the fills BEFORE the one judged.
"""
from __future__ import annotations

import json

from sqlalchemy.orm import Session

import models

WORSE_PCT = 5
ALERT_PCT = 15
STREAK_FILLS = 5
EVENT = "fuel_mileage_alert"
ALERT_ROLES = "Admin"


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def intervals(db: Session, truck_id: int, below_odo: int | None = None) -> list[dict]:
    """The truck's gaps between fills in odometer order (up to below_odo):
    {log_id, date, distance, litres, mileage}."""
    q = db.query(models.FuelLog).filter(models.FuelLog.truck_id == truck_id)
    if below_odo is not None:
        q = q.filter(models.FuelLog.odometer < below_odo)
    out, prev = [], None
    for log in q.order_by(models.FuelLog.odometer.asc(), models.FuelLog.id.asc()).all():
        litres = _f(log.litres)
        if prev is not None and litres > 0:
            dist = _f(log.odometer) - _f(prev.odometer)
            if dist > 0:
                out.append({"log_id": log.id, "date": log.date, "distance": dist, "litres": litres, "mileage": dist / litres})
        prev = log
    return out


def normal_of(gaps: list[dict]) -> float | None:
    """The truck's normal km/L from these gaps, as Fuel History works it out."""
    from routers.maintenance import _iqr_filter, plausible_fuel
    kept = _iqr_filter(plausible_fuel(gaps))
    litres = sum(g["litres"] for g in kept)
    return sum(g["distance"] for g in kept) / litres if litres > 0 else None


def judge(kmpl: float, normal: float | None) -> dict | None:
    """{level: check|alert, pct, normal, typo} for a fill's km/L, or None when fine."""
    from routers.maintenance import FUEL_KML_MAX, FUEL_KML_MIN
    if kmpl <= 0:
        return None
    if not (FUEL_KML_MIN <= kmpl <= FUEL_KML_MAX):
        return {"level": "alert", "pct": round((kmpl - normal) / normal * 100, 1) if normal else None,
                "normal": normal, "typo": True}
    if not normal:
        return None
    pct = (kmpl - normal) / normal * 100
    if pct <= -ALERT_PCT:
        return {"level": "alert", "pct": round(pct, 1), "normal": normal, "typo": False}
    if pct <= -WORSE_PCT:
        return {"level": "check", "pct": round(pct, 1), "normal": normal, "typo": False}
    if pct >= ALERT_PCT:
        return {"level": "better", "pct": round(pct, 1), "normal": normal, "typo": False}
    return None


def apply(db: Session, log: models.FuelLog, reason: str | None, user_name: str, notify: bool = True) -> dict | None:
    """Judge a saved fill (its distance / mileage already set) and mark it:
    mileage_flag (check / alert / better / None), its % and normal, the reason and who
    saved it. An alert notifies the Admins when `notify` (a new fill, or one
    whose odometer / litres changed). Doesn't commit."""
    kmpl = _f(log.mileage)
    verdict = None
    if _f(log.distance) > 0 and kmpl > 0:
        verdict = judge(kmpl, normal_of(intervals(db, log.truck_id, int(log.odometer))))
    log.mileage_flag = verdict["level"] if verdict else None
    # Clamped: a wrong odometer digit can make the % huge, past the column's size.
    log.mileage_pct = max(-9999.0, min(9999.0, verdict["pct"])) if verdict and verdict["pct"] is not None else None
    log.mileage_normal = min(9999.0, round(verdict["normal"], 2)) if verdict and verdict["normal"] else None
    log.mileage_reason = ((reason or "").strip()[:300] or None) if verdict else None
    log.mileage_flag_by = user_name if verdict else None
    if verdict and verdict["level"] == "alert" and notify:
        truck = db.get(models.Truck, log.truck_id)
        reg = (truck.registration_number or truck.truck_id) if truck else "A truck"
        normal = verdict["normal"]
        why = ("looks like a typo or a missed fill" if verdict["typo"]
               else f"{abs(verdict['pct']):.0f}% worse than its normal {normal:.2f} km/L")
        extra_l = (_f(log.distance) / normal) if normal else None
        db.add(models.Notification(
            event_type=EVENT,
            title=f"{reg}: diesel fill at {kmpl:.2f} km/L - {why}",
            message=json.dumps({
                "truck_db_id": log.truck_id, "registration": reg, "log_id": log.id,
                "date": log.date.isoformat() if log.date else None, "odometer": int(log.odometer or 0),
                "litres": _f(log.litres), "distance": _f(log.distance), "kmpl": round(kmpl, 2),
                "normal": round(normal, 2) if normal else None, "pct": verdict["pct"], "typo": verdict["typo"],
                "expected_litres": round(extra_l, 1) if extra_l else None,
                "reason": log.mileage_reason or "", "by": user_name, "source": log.source or "",
            }),
            target_roles=ALERT_ROLES, created_by=user_name or "System", created_by_role="System",
        ))
    return verdict


def streak(db: Session, truck_id: int) -> dict | None:
    """The truck's last STREAK_FILLS plausible fills together vs its normal
    from the fills before them: {kmpl, normal, pct, extra_litres, last_log_id,
    last_date} when more than WORSE_PCT % worse, else None."""
    from routers.maintenance import plausible_fuel
    gaps = plausible_fuel(intervals(db, truck_id))
    if len(gaps) < STREAK_FILLS + 3:
        return None
    recent, before = gaps[-STREAK_FILLS:], gaps[:-STREAK_FILLS]
    normal = normal_of(before)
    km = sum(g["distance"] for g in recent)
    litres = sum(g["litres"] for g in recent)
    if not normal or litres <= 0:
        return None
    kmpl = km / litres
    pct = (kmpl - normal) / normal * 100
    if pct > -WORSE_PCT:
        return None
    return {"kmpl": kmpl, "normal": normal, "pct": pct, "extra_litres": litres - km / normal,
            "last_log_id": recent[-1]["log_id"], "last_date": recent[-1]["date"]}
