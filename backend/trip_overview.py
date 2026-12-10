"""Trip Overview Report — one trip from booking to profit, for Reports Center.

The trip's own fields (Trip Form, Close Trip, Trip Sheet) come from the normal
trip endpoints; this gathers everything around them in one read:
  - the timeline: every save (with the fields it changed, recorded since the
    report was added), sheet hand-over, verification, audit, invoice;
  - "Estimated Km by the API" (Geoapify, cached) next to the Approx KM entered;
  - in-trip repairs, verification, invoice / waiver, the journey's km and the
    trip's P&L (the same figures as Trip Profitability).
Read-only: nothing here writes to the database (Geoapify answers are cached by
geo_usage like any other look-up).
"""
from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import models
from categories import legs, takes_return

IN_TRIP = "IN-TRIP REPAIR"


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _iso(v) -> str | None:
    if v is None:
        return None
    return v.isoformat() if isinstance(v, (date, datetime)) else str(v)


def _live(db: Session):
    return db.query(models.Trip).filter(models.Trip.deleted_at.is_(None))


# --------------------------------------------------------------------------- find

def search(db: Session, q: str, limit: int = 12) -> list[dict]:
    """Trips matching a trip ID (TRP-1490 or just 1490), booking or container no."""
    q = (q or "").strip()
    if not q:
        rows = _live(db).order_by(models.Trip.id.desc()).limit(limit).all()
    else:
        like = f"%{q}%"
        conds = [models.Trip.trip_id.ilike(like), models.Trip.booking_reference_no.ilike(like),
                 models.Trip.container_number.ilike(like)]
        if q.isdigit():
            conds.append(models.Trip.trip_id.ilike(f"%-{q}"))
        rows = (_live(db).filter(or_(*conds))
                .order_by(func.length(models.Trip.trip_id), models.Trip.id.desc()).limit(limit).all())
    regs = _truck_regs(db, {t.vehicle_id for t in rows})
    return [{
        "id": t.id, "trip_id": t.trip_id, "booking_reference_no": t.booking_reference_no or "",
        "origin": t.origin or "", "destination": t.destination or "",
        "date": _iso(t.scheduled_date), "status": t.status or "", "category": t.trip_category or "",
        "truck": regs.get(t.vehicle_id or "", t.vehicle_id or ""),
    } for t in rows]


def find(db: Session, q: str) -> models.Trip | None:
    """One trip by its trip ID (exact, any case; "1490" = TRP-1490) or its database id."""
    q = (q or "").strip()
    if not q:
        return None
    t = _live(db).filter(func.upper(models.Trip.trip_id) == q.upper()).first()
    if t is None:   # "1490" or "e19127" for TRP-1490 / TRP-E19127
        t = _live(db).filter(models.Trip.trip_id.ilike(f"%-{q}")).first()
    return t


def _truck_regs(db: Session, vehicle_ids) -> dict[str, str]:
    ids = [v for v in vehicle_ids if v]
    if not ids:
        return {}
    return dict(db.query(models.Truck.truck_id, models.Truck.registration_number)
                .filter(models.Truck.truck_id.in_(ids)))


# --------------------------------------------------------------------------- parts

def _timeline(db: Session, trip: models.Trip) -> list[dict]:
    out = []
    for e in (db.query(models.TripEditEvent).filter(models.TripEditEvent.trip_id == trip.id)
              .order_by(models.TripEditEvent.created_at, models.TripEditEvent.id)):
        out.append({"at": _iso(e.created_at), "what": e.event, "who": e.actor_name, "role": e.actor_role or "",
                    "remark": e.remark or "", "changes": e.changes or [], "kind": "edit"})
    for e in (db.query(models.TripRecheckEvent).filter(models.TripRecheckEvent.trip_id == trip.id)
              .order_by(models.TripRecheckEvent.created_at)):
        out.append({"at": _iso(e.created_at), "what": f"Audit: {e.event}", "who": e.actor_name,
                    "role": e.actor_role or "", "remark": e.remark or "", "changes": [], "kind": "audit"})
    # Sheet hand-over, invoice and waiver from the work log (kept for good).
    wanted = ("Trip sheet collected", "Trip sheet received", "Invoice generated", "Invoice waived",
              "Combined invoice generated", "Trip status updated", "Advance verified")
    # Newer sheet steps are also in the Edit History (trips._log_sheet_event):
    # a work row with the same step a minute either side of one is not shown twice.
    same_step = {"Trip sheet collected": "Sheet Delivered", "Trip sheet received": "Sheet Received",
                 "Advance verified": "Advance Checked"}
    logged = [(e["what"], e["at"]) for e in out if e["kind"] == "edit" and e["what"] in same_step.values()]

    def _already_logged(work: str, at) -> bool:
        step = same_step.get(work)
        if not step or at is None:
            return False
        for what, when in logged:
            if what == step and when and abs((datetime.fromisoformat(when.rstrip("Z")).replace(tzinfo=None) - at).total_seconds()) <= 60:
                return True
        return False

    if trip.trip_id:
        for w in (db.query(models.WorkItem).filter(models.WorkItem.record == trip.trip_id,
                                                   models.WorkItem.work.in_(wanted))
                  .order_by(models.WorkItem.created_at)):
            if _already_logged(w.work, w.created_at.replace(tzinfo=None) if w.created_at else None):
                continue
            out.append({"at": _iso(w.created_at), "what": w.work, "who": w.user_name, "role": w.role or "",
                        "remark": "", "changes": [], "kind": "work"})
    out.sort(key=lambda x: x["at"] or "")
    return out


def _work_by(db: Session, trip: models.Trip, work: str, last: bool = True) -> dict | None:
    if not trip.trip_id:
        return None
    q = db.query(models.WorkItem).filter(models.WorkItem.record == trip.trip_id, models.WorkItem.work == work)
    w = q.order_by(models.WorkItem.created_at.desc() if last else models.WorkItem.created_at).first()
    return {"who": w.user_name, "at": _iso(w.created_at)} if w else None


def _pin(lat, lon):
    return (float(lat), float(lon)) if lat is not None and lon is not None else None


def _km(db: Session, trip: models.Trip, user=None, with_api: bool = True) -> dict:
    # Saved one way; an Export trip runs it there and back, so every km here is
    # shown x 2 (the round trip). The map distance is one way too: same x 2.
    n = legs(trip.trip_category)
    entered = _f(trip.approx_km) or _f(trip.approx_trip_distance) or None
    out = {"approx_km": entered * n if entered else entered, "round_trip": n == 2, "approx_km_source": getattr(trip, "approx_km_source", None) or "",
           "approx_km_by": getattr(trip, "approx_km_by", None) or "",
           "api_km": None, "api_minutes": None, "api_sure": None, "api_warnings": [], "api_error": None,
           "difference_km": None, "difference_pct": None}
    if not with_api:
        out["api_error"] = "Not looked up."
        return out
    if not (trip.origin and trip.destination):
        out["api_error"] = "The trip has no Origin or Destination."
        return out
    import geo_distance, geo_usage
    route = db.get(models.CustomerDestination, trip.customer_destination_id) if trip.customer_destination_id else None
    o_pin = _pin(trip.origin_lat, trip.origin_lon) or (_pin(route.origin_lat, route.origin_lon) if route else None)
    d_pin = _pin(trip.destination_lat, trip.destination_lon) or (_pin(route.destination_lat, route.destination_lon) if route else None)
    o_state = trip.origin_state or (route.origin_state if route else None)
    d_state = trip.destination_state or (route.destination_state if route else None)
    try:
        if user is not None:
            with geo_usage.as_user(user):
                r = geo_distance.road_distance(trip.origin, o_state, trip.destination, d_state, o_pin, d_pin)
        else:
            r = geo_distance.road_distance(trip.origin, o_state, trip.destination, d_state, o_pin, d_pin)
    except geo_distance.GeoError as e:
        out["api_error"] = str(e)
        return out
    except Exception:  # offline / unexpected answer: the report still prints
        out["api_error"] = "The map service couldn't be reached."
        return out
    out.update(api_km=r["km"] * n if r["km"] else r["km"], api_minutes=r.get("minutes"), api_sure=bool(r.get("sure")),
               api_warnings=r.get("warnings") or [])
    if entered and r["km"]:
        out["difference_km"] = round((entered - r["km"]) * n, 1)
        out["difference_pct"] = round((entered - r["km"]) * 100 / r["km"], 1)
    return out


def _in_trip(db: Session, trip: models.Trip) -> dict:
    from routers.maintenance_requests import _status
    reqs = (db.query(models.MaintenanceRequest)
            .filter(models.MaintenanceRequest.kind == IN_TRIP, models.MaintenanceRequest.trip_id == trip.id)
            .order_by(models.MaintenanceRequest.id).all())
    live = [r for r in reqs if r.status in ("Approved", "Scheduled", "Pending")]
    status = _status(trip, len(live))
    rec_ids = [r.record_id for r in live if r.record_id]
    recs = {m.id: m for m in db.query(models.MaintenanceRecord).filter(models.MaintenanceRecord.id.in_(rec_ids or [0]))}
    items: dict[int, list] = {}
    for it in (db.query(models.MaintenanceRecordItem).filter(models.MaintenanceRecordItem.record_id.in_(rec_ids or [0]))
               .order_by(models.MaintenanceRecordItem.record_id, models.MaintenanceRecordItem.position)):
        items.setdefault(it.record_id, []).append({"repair_type": it.repair_type, "cost": _f(it.cost)})
    repairs = []
    for r in reqs:
        m = recs.get(r.record_id) if r.record_id else None
        p = r.payload or {}
        repairs.append({
            "status": "Recorded" if m is not None else r.status,
            "date": _iso(m.date) if m is not None else p.get("date"),
            "maintenance_type": (m.maintenance_type if m is not None else p.get("maintenance_type")) or "",
            "repair_type": (m.repair_type if m is not None else p.get("repair_type")) or "",
            "by": (m.maintenance_by if m is not None else p.get("maintenance_by")) or "",
            "location": (m.maintenance_location if m is not None else p.get("maintenance_location")) or "",
            "invoice_number": (m.invoice_number if m is not None else p.get("invoice_number")) or "",
            "cost": _f(m.cost) if m is not None else _f(p.get("cost")),
            "items": items.get(m.id, []) if m is not None else [],
            "entered_by": r.submitted_by_name or "",
            "entered_at": _iso(r.created_at),
            "rejected": r.status == "Rejected",
            "reject_reason": r.reject_reason or "",
            "rejected_by": r.decided_by_name if r.status == "Rejected" else "",
        })
    total = round(sum(x["cost"] for x in repairs if not x["rejected"] and x["status"] != "Cancelled"), 2)
    return {**status, "repairs": repairs, "total_cost": total}


def _invoice(db: Session, trip: models.Trip) -> dict:
    inv = trip.invoice
    if trip.invoice_waived:
        state = "waived"
    elif trip.is_invoiced and inv is not None:
        state = "invoiced"
    elif trip.invoice_required is False:
        state = "not_required"
    else:
        state = "pending"
    made = _work_by(db, trip, "Invoice generated", last=False) or _work_by(db, trip, "Combined invoice generated", last=False)
    waived = _work_by(db, trip, "Invoice waived")
    total = None
    if inv is not None and inv.services:
        # As the invoice prints it (lib/invoice-builder.ts): quantity x rate + GST, rounded to the rupee.
        lines = [s for s in inv.services if isinstance(s, dict)]
        base = [_f(s.get("quantity")) * _f(s.get("rate")) for s in lines]
        gst = [round(b * _f(s.get("gstRate")) / 100, 2) for b, s in zip(base, lines)]
        total = float(int(sum(base) + sum(gst) + 0.5)) or None
    return {
        "state": state,
        "invoice_no": inv.invoice_no if inv is not None else None,
        "invoice_date": _iso(inv.invoice_date) if inv is not None else None,
        "invoice_type": inv.invoice_type if inv is not None else None,
        "is_combined": bool(inv.is_combined) if inv is not None else False,
        "amount": total,
        "made_at": _iso(inv.created_at) if inv is not None else None,
        "made_by": made["who"] if made else None,
        "waived_reason": trip.invoice_waived_reason or ("Reason not recorded (waived before reasons were asked)"
                                                         if trip.invoice_waived else None),
        "waived_by": trip.invoice_waived_by or (waived["who"] if waived else None),
        "waived_at": _iso(trip.invoice_waived_at) or (waived["at"] if waived else None),
    }


def _verification(db: Session, trip: models.Trip, timeline: list[dict]) -> dict:
    steps = [e for e in timeline if e["what"] in ("Verification Confirmed", "Verification Rejected", "Trip Sheet Saved",
                                                  "Booking Edited", "Trip Updated")]
    # What happened after each rejection: the saves until the next decision.
    history, after = [], None
    for e in steps:
        if e["what"] == "Verification Rejected":
            after = {"rejected_by": e["who"], "rejected_at": e["at"], "fixes": [], "then": None}
            history.append(after)
        elif e["what"] == "Verification Confirmed":
            if after is not None and after["then"] is None:
                after["then"] = {"what": "Verified", "who": e["who"], "at": e["at"]}
                after = None
        elif after is not None:
            after["fixes"].append({"what": e["what"], "who": e["who"], "at": e["at"]})
    decisions = [e for e in timeline if e["what"] in ("Verification Confirmed", "Verification Rejected")]
    last = decisions[-1] if decisions else None
    audits = [e for e in timeline if e["kind"] == "audit"]
    return {
        "status": trip.verification_status or "pending",
        "rejection_reason": trip.verification_rejection_reason or "",
        "decided_by": last["who"] if last else None,
        "decided_at": last["at"] if last else None,
        "decisions": [{"what": e["what"], "who": e["who"], "role": e["role"], "at": e["at"]} for e in decisions],
        "rejections": history,
        "audit": [{"what": e["what"].replace("Audit: ", ""), "who": e["who"], "at": e["at"], "remark": e["remark"]}
                  for e in audits],
        "flagged": bool(getattr(trip, "flagged_for_recheck", False)),
    }


def _sheet_row(t: models.Trip, regs: dict) -> dict:
    s = t.sheet
    return {"id": t.id, "trip_id": t.trip_id, "category": t.trip_category or "", "origin": t.origin or "",
            "destination": t.destination or "",
            "approx_km": ((_f(t.approx_km) or _f(t.approx_trip_distance)) * legs(t.trip_category)) or None,
            "empty_km_before": _f(t.empty_km_before) or None, "truck": regs.get(t.vehicle_id or "", t.vehicle_id or ""),
            "start_km": _f(s.start_km) if s is not None else None, "end_km": _f(s.end_km) if s is not None else None,
            "sheet_km": _f(s.total_km) if s is not None else None, "has_sheet": s is not None}


def _journey(db: Session, trip: models.Trip) -> dict | None:
    import journey
    head = trip if takes_return(trip.trip_category) else journey.root(db, trip)
    if head is None:
        return None
    ms = journey.members(db, head)
    regs = _truck_regs(db, {m.vehicle_id for m in ms})
    rows = [_sheet_row(m, regs) for m in ms]
    home = journey.home_leg(db, head, ms[-1], allow_geo=False) if len(ms) > 1 else None
    planned = sum(p for _, p, _ in journey.shares(db, head, ms))
    return {
        "head": head.trip_id, "has_return": len(ms) > 1, "trips": rows,
        "home_km": home["km"] if home else None,
        "planned_km": round(planned, 1) if planned else None,
        "sheet_km": _f(head.sheet.total_km) if head.sheet is not None and _f(head.sheet.total_km) > 0 else None,
        "no_return_confirmed_by": getattr(head, "no_return_confirmed_by", None),
    }


def _pl(db: Session, trip: models.Trip) -> dict | None:
    """This trip's row of Trip Profitability (Advanced mode) for its day, with the
    empty running on its sheet."""
    from routers.pl_summary import TRIP_DAY
    import pl_compute
    if trip.sheet is None:
        return None
    day = (db.query(TRIP_DAY).select_from(models.TripSheet)
           .join(models.Trip, models.Trip.id == models.TripSheet.trip_id)
           .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.TripSheet.trip_id)
           .filter(models.TripSheet.trip_id == trip.id).scalar())
    if day is None:
        return None
    mode = "Advanced"
    try:
        res = pl_compute.compute(db, day, day, mode, search=trip.trip_id or "")
    except Exception:
        import logging
        logging.getLogger(__name__).exception("Trip Overview: P&L for %s failed", trip.trip_id)
        return None
    row = next((t for t in res["trips"] if t.get("trip_id") == trip.id), None)
    if row is None:
        return None
    m = row["money"]
    empties = [e for e in res.get("empties", []) if e.get("trip_id") == trip.id and e.get("kind") != "between"]
    e_km = round(sum(_f(e.get("km")) for e in empties), 1)
    e_cost = None
    if empties:
        vals = [e["money"].get("final_profit") for e in empties]
        e_cost = None if any(v is None for v in vals) else round(-sum(vals), 2)
    final = m.get("final_profit")
    return {
        "mode": mode, "day": day.isoformat(),
        "hire": _f(row.get("hire_amount")), "trip_expense": _f(row.get("total_expense")),
        "expense_lines": row.get("expense_lines") or {},
        "km": _f(row.get("total_km")), "km_source": row.get("km_source") or "", "sheet_km": _f(row.get("sheet_km")),
        "trip_profit": m.get("trip_profit"), "diesel_rate": m.get("diesel_rate"), "diesel": m.get("diesel"),
        "cost_per_km": m.get("cost_per_km"), "truck_expenses": m.get("truck_expenses"),
        "split": m.get("split"), "split_rates": m.get("split_rates"),
        "final_profit": final,
        "result": None if final is None else ("Profit" if final > 0 else "Loss" if final < 0 else "Break-even"),
        "empty_km": e_km or None, "empty_cost": e_cost,
        "excluded": bool(row.get("excluded_from_totals")),
    }


def _value(v):
    if v is None:
        return None
    if isinstance(v, (date, datetime)):
        return v.isoformat()
    if isinstance(v, (int, float, bool, str, list, dict)):
        return v
    return str(v)   # Decimal and the like


def _columns(obj) -> dict | None:
    if obj is None:
        return None
    return {c.name: _value(getattr(obj, c.name)) for c in obj.__table__.columns if c.name not in ("id", "version")}


def _names(db: Session, trip: models.Trip) -> dict:
    driver = (db.query(models.Driver.name).filter(models.Driver.driver_id == trip.driver_id).scalar()
              if trip.driver_id else None)
    customer = trip.customer.name if getattr(trip, "customer", None) is not None else None
    if not customer and trip.use_custom_customer:      # "Use Custom Input": typed, no account
        customer = trip.custom_customer_name
    return {"driver": driver or "", "customer": customer or trip.shipper_consignee or "",
            "truck": _truck_regs(db, {trip.vehicle_id}).get(trip.vehicle_id or "", trip.vehicle_id or "")}


def _sheet_diesel_litres(sh) -> float:
    entries = sh.diesel_entries if isinstance(sh.diesel_entries, list) else []
    litres = sum(_f(e.get("litres")) for e in entries if isinstance(e, dict))
    return litres or _f(sh.diesel_litres)


def _benchmark(db: Session, trip: models.Trip) -> dict | None:
    """The same route (Origin and Destination, same category) over the 6 months
    before this trip: what such trips usually earn, spend and run."""
    if not (trip.origin and trip.destination):
        return None
    day = trip.scheduled_date or date.today()
    since = date.fromordinal(day.toordinal() - 183)
    rows = (db.query(models.TripSheet, models.Trip)
            .join(models.Trip, models.Trip.id == models.TripSheet.trip_id)
            .filter(models.Trip.deleted_at.is_(None), models.Trip.id != trip.id,
                    func.upper(func.trim(models.Trip.origin)) == trip.origin.strip().upper(),
                    func.upper(func.trim(models.Trip.destination)) == trip.destination.strip().upper(),
                    models.Trip.trip_category == trip.trip_category,
                    models.Trip.scheduled_date >= since, models.Trip.scheduled_date <= day)
            .all())
    if not rows:
        return {"count": 0, "since": since.isoformat()}

    def avg(vals):
        vals = [v for v in vals if v > 0]
        return round(sum(vals) / len(vals), 1) if vals else None
    sheets = [sh for sh, _ in rows]
    km = [_f(sh.total_km) for sh in sheets]
    litres = [_sheet_diesel_litres(sh) for sh in sheets]
    mileage = [k / l for k, l in zip(km, litres) if k > 0 and l > 0]
    return {
        "count": len(rows), "since": since.isoformat(),
        "hire": avg([_f(sh.hire_amount) for sh in sheets]),
        "trip_expense": avg([_f(sh.total_expense) for sh in sheets]),
        "km": avg(km), "litres": avg(litres),
        "mileage": round(sum(mileage) / len(mileage), 2) if mileage else None,
        "approx_km": avg([(_f(t.approx_km) or _f(t.approx_trip_distance)) * legs(t.trip_category) for _, t in rows]),
    }


def _neighbours(db: Session, trip: models.Trip) -> dict:
    """The same truck's trip sheet just before and just after this one (by km):
    does the odometer carry on, and how far did the truck run between them?"""
    sh = trip.sheet
    vid = ((sh.vehicle_id if sh is not None else None) or trip.vehicle_id or "").strip()
    if sh is None or not vid or _f(sh.start_km) <= 0:
        return {"before": None, "after": None}
    base = (db.query(models.TripSheet, models.Trip).join(models.Trip, models.Trip.id == models.TripSheet.trip_id)
            .filter(models.Trip.deleted_at.is_(None), models.TripSheet.vehicle_id == vid, models.TripSheet.id != sh.id))
    before = (base.filter(models.TripSheet.end_km <= sh.start_km, models.TripSheet.end_km > 0)
              .order_by(models.TripSheet.end_km.desc()).first())
    after = (base.filter(models.TripSheet.start_km >= sh.end_km)
             .order_by(models.TripSheet.start_km).first())

    def row(x, gap):
        if x is None:
            return None
        s2, t2 = x
        return {"trip_id": t2.trip_id, "origin": t2.origin or "", "destination": t2.destination or "",
                "start_km": _f(s2.start_km), "end_km": _f(s2.end_km), "gap_km": round(gap, 1)}
    return {"before": row(before, _f(sh.start_km) - _f(before[0].end_km)) if before else None,
            "after": row(after, _f(after[0].start_km) - _f(sh.end_km)) if after else None}


def _truck(db: Session, trip: models.Trip) -> dict | None:
    vid = trip.vehicle_id
    t = db.query(models.Truck).filter(models.Truck.truck_id == vid).first() if vid else None
    if t is None:
        return None
    return {"registration": t.registration_number, "make": t.manufacturer or "", "model": t.model_name or "",
            "type": t.truck_type or "", "tyres": t.tyre_layout or "", "branch": t.branch_registered_to or "",
            "year": t.year_of_manufacture or ""}


# --------------------------------------------------------------------------- all

def collect(db: Session, trip: models.Trip, user=None, with_api_km: bool = True) -> dict:
    timeline = _timeline(db, trip)
    created = next((e for e in timeline if e["what"] == "Booking Created"), None)
    if created is None:   # older trips: the work log may still say who booked it
        w = _work_by(db, trip, "Trip booked", last=False)
        if w:
            created = {"at": w["at"], "who": w["who"], "role": None}
    regs = _truck_regs(db, {trip.vehicle_id})
    collected = _work_by(db, trip, "Trip sheet collected")
    received = _work_by(db, trip, "Trip sheet received")
    return {
        "trip": {"id": trip.id, "trip_id": trip.trip_id, "status": trip.status or "", "category": trip.trip_category or "",
                 "origin": trip.origin or "", "destination": trip.destination or "",
                 "truck": regs.get(trip.vehicle_id or "", trip.vehicle_id or ""),
                 "has_closure": trip.closure is not None, "has_sheet": trip.sheet is not None,
                 "has_invoice": trip.invoice is not None},
        "booking": {"created_at": (created or {}).get("at") or _iso(trip.created_at),
                    "created_by": (created or {}).get("who"), "created_role": (created or {}).get("role")},
        "timeline": timeline,
        # Every saved value, as stored: the report labels the ones each form shows.
        "fields": {"trip": _columns(trip), "closure": _columns(trip.closure), "sheet": _columns(trip.sheet)},
        "names": _names(db, trip),
        "truck": _truck(db, trip),
        "benchmark": _benchmark(db, trip),
        "neighbours": _neighbours(db, trip),
        "km": _km(db, trip, user, with_api_km),
        "sheet_handover": {
            "collected": bool(trip.trip_sheet_collected),
            "collected_at": _iso(trip.trip_sheet_collected_at) if trip.trip_sheet_collected else None,
            "collected_by": (trip.trip_sheet_collected_by or (collected or {}).get("who")) if trip.trip_sheet_collected else None,
            "received": bool(trip.trip_sheet_received),
            "received_at": _iso(trip.trip_sheet_received_at) if trip.trip_sheet_received else None,
            "received_by": (trip.trip_sheet_received_by or (received or {}).get("who")) if trip.trip_sheet_received else None,
        },
        "in_trip": _in_trip(db, trip),
        "verification": _verification(db, trip, timeline),
        "invoice": _invoice(db, trip),
        "journey": _journey(db, trip),
        "pl": _pl(db, trip),
    }
