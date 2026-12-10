"""Journey Profitability: P&L per journey instead of per trip.

A journey is an Outstation trip and the Return Loads attached after it
(journey.py). Every other trip (an Outstation trip with no Return Load, Local
trips, the rest) is a journey of one trip.

The money is Profitability's own (pl_compute.compute): each trip's hire,
expenses, diesel and truck expenses on its loaded km (Approx KM), plus the
Empty running on its sheet (pl_km.py), added up per journey. So a journey's km
are its sheet's real km (the trips' loaded km + the empty running) and the
numbers always agree with Profitability.

Km between sheets (trip_km.gaps_by_trip): the odometer ran them, no sheet holds
them. Each is charged to the journey of the trip AFTER it - inside a journey
(its trips on separate sheets) or the run from the truck's last trip to this
journey's pickup - the same rule as Profitability (both tabs, since 2026-11-28),
so every km a truck ran belongs to a journey and the totals tie.

Period: a journey counts in the period its head trip (the Outstation trip, or
the one trip) was completed in, the same day Profitability uses (TRIP_DAY).
Its Return Loads come with it, even when they were completed later.
"""
from __future__ import annotations

from datetime import date

from sqlalchemy.orm import Session

import journey
from categories import is_outstation, takes_return
import models
import pl_compute


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _days(db: Session, trip_ids: set[int]) -> dict[int, date]:
    """The day each trip counts on (its completed date), for trips with a sheet."""
    from routers.pl_summary import TRIP_DAY
    if not trip_ids:
        return {}
    rows = (db.query(models.TripSheet.trip_id, TRIP_DAY)
            .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.TripSheet.trip_id)
            .filter(models.TripSheet.trip_id.in_(list(trip_ids))).all())
    return {tid: d for tid, d in rows if d is not None}


def _expense_lines(row: dict) -> list[dict]:
    """The trip sheet's expense lines with an amount, as Trip Breakdown lists them
    (plus anything in its total the lines don't explain)."""
    from routers.pl_summary import _TRIP_EXPENSE_LINES
    have = row.get("expense_lines") or {}
    items = [{"label": label, "amount": _f(have.get(col))} for col, label in _TRIP_EXPENSE_LINES if _f(have.get(col))]
    diff = round(_f(row.get("total_expense")) - sum(i["amount"] for i in items), 2)
    if abs(diff) >= 0.01:
        items.append({"label": "Other (as saved on the trip sheet)", "amount": diff})
    return items


def _plus(a, b):
    """a + b, where b may be missing (no empty running) - None stays None."""
    return None if a is None else a + (b or 0)


def _sum(rows: list[dict], key) -> float | None:
    """Sum of a money figure, or None when any trip lacks it."""
    vals = [key(r) for r in rows]
    return None if any(v is None for v in vals) else sum(vals)


def split_alone(db: Session, head: models.Trip, km: float, allow_geo: bool = False) -> dict | None:
    """An Outstation trip with no Return Load: its sheet km (there and back)
    split into the trip itself (the route's one-way km) and the empty run after
    it - back to base, or to the next Outstation trip's pickup - as the rest of
    the sheet km. None when the one-way km isn't known (allow_geo: measure it on
    the map now; a sure answer is kept on the customer's route)."""
    import trip_km
    if not takes_return(head.trip_category) or km <= 0:
        return None
    ow = trip_km._one_way_km(db, head, allow_geo=allow_geo)
    if not ow or ow["km"] <= 0:
        return None
    import pl_km
    if pl_km.distrust(float(ow["km"]), km):       # a typo (e.g. the hire typed into Approx KM)
        return None
    one = min(float(ow["km"]), km)
    nxt = journey.after(db, head)
    nxt = nxt if nxt is not None and nxt.trip_category != "RETURN TRIP" else None
    return {"trip_km": one, "empty_km": round(km - one, 2), "why": "next" if nxt is not None else "back",
            "from": head.destination or "", "to": (nxt.origin if nxt is not None else head.origin) or "",
            "source": ow["source"], "sure": bool(ow.get("sure", True)), "detail": ow["detail"]}


def compute(db: Session, start: date, end: date, mode: str, search: str = "", only_journeys: bool = False) -> dict:
    """only_journeys: just the Outstation trips with Return Loads (the totals follow)."""
    # Read-only: every Return Trip link read once for the whole pass (journey.after).
    import read_memo
    with journey.links_known(db), read_memo.one_pass(db):
        return _compute(db, start, end, mode, search, only_journeys)


def _compute(db: Session, start: date, end: date, mode: str, search: str, only_journeys: bool) -> dict:
    R = pl_compute.rates(db, mode)
    base = pl_compute.compute(db, start, end, mode, R=R, rounded=False)
    rows = {t["trip_id"]: t for t in base["trips"] if t.get("trip_id")}
    # Empty running per sheet, by the trip whose sheet ran it (Profitability's own rows).
    empties = {x["trip_id"]: x for x in base["empties"] if x.get("kind") != "between"}
    trips = {t.id: t for t in db.query(models.Trip).filter(models.Trip.id.in_(list(rows) or [0])).all()}

    # Every link at once (journey.members asks the database trip by trip).
    links = {t.return_of_trip_id: t for t in journey._live(db).filter(models.Trip.return_of_trip_id.isnot(None)).all()}
    # Their sheets and routes in two queries (read trip by trip below: ~1,300 queries a year).
    journey.preload_sheets(db, [*trips.values(), *links.values()])
    _route_ids = {t.customer_destination_id for t in [*trips.values(), *links.values()] if t.customer_destination_id}
    _routes_held = db.query(models.CustomerDestination).filter(models.CustomerDestination.id.in_(list(_route_ids) or [0])).all()  # noqa: F841 (kept alive: db.get finds them)

    def members(head: models.Trip) -> list[models.Trip]:
        out, cur, seen = [head], head, {head.id}
        while len(out) < 12:
            nxt = links.get(cur.id)
            if nxt is None or nxt.id in seen or nxt.trip_category != "RETURN TRIP":
                break
            seen.add(nxt.id)
            out.append(nxt)
            cur = nxt
        return out

    # Heads: every trip in the period except a Return Trip that belongs to a journey.
    heads: list[tuple[models.Trip, list[models.Trip]]] = []
    waiting: list[str] = []       # Return Loads whose Outstation trip has no sheet yet
    elsewhere: list[dict] = []    # Return Loads of this period counted with another period's journey
    for tid, row in sorted(rows.items(), key=lambda kv: (kv[1]["trip_date"], kv[0])):
        tr = trips.get(tid)
        if tr is None:
            continue
        if tr.trip_category == "RETURN TRIP":
            h = journey.root(db, tr)
            if h is not None:
                if h.sheet is None:
                    waiting.append(tr.trip_id)
                elif h.id not in rows:     # its Outstation trip counts in another period
                    elsewhere.append({"trip_code": tr.trip_id, "head_code": h.trip_id,
                                      "final_profit": row["money"]["final_profit"],
                                      "excluded": bool(row.get("excluded_from_totals"))})
                continue          # counted with its Outstation trip (this period's or another's)
        ms = members(tr) if takes_return(tr.trip_category) else [tr]
        heads.append((tr, ms))

    # Return Trips completed outside the period still belong to their journey here.
    missing = {m.id for _, ms in heads for m in ms if m.id not in rows}
    days = _days(db, missing)
    if days:
        lo, hi = min(days.values()), max(days.values())
        more = pl_compute.compute(db, min(lo, start), max(hi, end), mode, R=R, rounded=False)
        rows.update({t["trip_id"]: t for t in more["trips"] if t.get("trip_id") in days})
    from_outside = [{"trip_code": rows[i]["trip_code"], "final_profit": rows[i]["money"]["final_profit"],
                     "excluded": bool(rows[i].get("excluded_from_totals"))} for i in days if i in rows]

    # Km between sheets, each charged to the journey of the trip after it (as Profitability).
    import trip_km
    member_head = {m.trip_id: head.id for head, ms in heads for m in ms}
    head_codes = {head.id: {m.trip_id for m in ms} for head, ms in heads}
    by_code = {r["trip_code"]: r for r in rows.values() if r.get("trip_code")}
    # Profitability's own rows for them (places and money), so the two agree to the paisa.
    pl_gap = {(x["trips"][0], x["trips"][1]): x for x in base["empties"] if x.get("kind") == "between"}
    gaps_of: dict[int, list[dict]] = {}
    for g in trip_km.gaps_by_trip(db, {rows[h.id]["truck_id"] for h, _ in heads if h.id in rows}).values():
        hid = member_head.get(g["to_trip"])
        if hid is None or not (0 < g["km"] <= trip_km.SHEET_GAP_MAX_KM):
            continue
        to = by_code.get(g["to_trip"])
        same = pl_gap.get((g["from_trip"], g["to_trip"]))
        gaps_of.setdefault(hid, []).append({**g, "inside": g["from_trip"] in head_codes[hid],
                                            "from": same["from"] if same else "", "to": same["to"] if same else "",
                                            "trip_date": to["trip_date"] if to else None,
                                            "excluded": bool(to and to.get("excluded_from_totals")),
                                            "money": same["money"] if same else None})
    flat = [(hid, g) for hid, gs in gaps_of.items() for g in gs if g["money"] is None]
    for (hid, g), m in zip(flat, pl_compute.run_money(db, R, mode, [(g["truck_id"], g["trip_date"], g["km"]) for _, g in flat])):
        g["money"] = m

    cust_ids = {m.customer_id for _, ms in heads for m in ms if m.customer_id}
    customers = {c.id: c.name for c in db.query(models.Customer).filter(models.Customer.id.in_(list(cust_ids) or [0])).all()}

    q = (search or "").strip().lower()
    out = []
    for head, ms in heads:
        hrow = rows[head.id]
        mine = [rows[m.id] for m in ms if m.id in rows]
        if q and not any(pl_compute.trip_matches(q, r) for r in mine):
            continue
        legs = []
        for i, m in enumerate(ms):
            r = rows.get(m.id)
            money = r["money"] if r else None
            legs.append({
                "trip_db_id": m.id, "trip_code": m.trip_id, "category": m.trip_category,
                "customer_name": (r or {}).get("customer_name") or customers.get(m.customer_id) or "",
                "from": ((r or {}).get("from_location") or m.origin or ""),
                "to": ((r or {}).get("to_location") or m.destination or ""),
                "trip_date": r["trip_date"] if r else None,
                "has_sheet": r is not None,
                "empty_km_before": _f(m.empty_km_before) if i > 0 else None,
                "planned_km": None if (r or {}).get("km_ignored") else (_f(m.approx_km) or _f(m.approx_trip_distance) or None),
                "km_source": (r or {}).get("km_source"),
                "km_ignored": (r or {}).get("km_ignored"),
                "km": _f(r["total_km"]) if r else None,
                "hire": _f(r["hire_amount"]) if r else None,
                "trip_expenses": _f(r["total_expense"]) if r else None,
                "trip_profit": money["trip_profit"] if money else None,
                "diesel": money["diesel"] if money else None,
                "truck_expenses": money["truck_expenses"] if money else None,
                "final_profit": money["final_profit"] if money else None,
                # The truck's running cost per km for this trip, in this mode (Profitability's).
                # The trip sheet itself: hire as entered, any commission, and each expense line.
                "sheet_no": (r or {}).get("trip_sheet_no") or "",
                "hire_gross": _f(m.sheet.hire_amount) if r and m.sheet is not None else None,
                "commission": _f(m.transport_commission_amount) if r else None,
                "expense_lines": _expense_lines(r) if r else [],
                "cost_per_km": money["cost_per_km"] if money else None,
                "diesel_rate": money["diesel_rate"] if money else None,
                "split_rates": money["split_rates"] if money else None,
                "costs_include_diesel": bool(money and money["truck_expenses_include_diesel"]),
                "flagged": bool(r and r.get("excluded_from_totals")),
            })

        plan = journey.planned(db, head) if takes_return(head.trip_category) else None   # None without Approx KM or route km
        closing = None
        if plan:
            last = plan["legs"][-1]
            if last["kind"] == "empty" and last.get("why") in ("home", "back", "next"):
                closing = {"km": last["km"], "why": last["why"],
                           "from": last.get("from") or (ms[-1].destination or ""),
                           "to": last.get("to") or (head.origin or "")}
        empty_km = sum(l["km"] for l in plan["legs"] if l["kind"] == "empty") if plan else None

        # The empty running on this journey's sheet (Profitability's row), its money included.
        er = empties.get(head.id)
        em = er["money"] if er else None
        gs = gaps_of.get(head.id, [])
        gap_km = sum(g["km"] for g in gs)
        km = sum(_f(r["total_km"]) for r in mine) + (_f(er["km"]) if er else 0.0) + gap_km
        # No Return Trip: its sheet km as the trip + the empty run after it - as Profitability split it.
        sheet_km = sum(_f(r.get("sheet_km")) for r in mine)
        alone = split_alone(db, head, sheet_km) if len(ms) == 1 and mine and (hrow.get("km_source") != "sheet") else None
        if alone is not None:
            closing = {k: alone[k] for k in ("why", "from", "to")} | {"km": alone["empty_km"]}
        # Real empty km only (the sheets' empty running + the km between sheets), never planned:
        # known when every trip has its own loaded km (else the sheets' km are the trips').
        known = bool(mine) and all((r.get("km_source") or "sheet") != "sheet" for r in mine)
        empty_km = ((_f(er["km"]) if er else 0.0) + gap_km) if known else (gap_km or None)
        final = _sum(mine, lambda r: r["money"]["final_profit"]) if len(mine) == len(ms) else None
        if final is not None and em is not None:
            final = final + em["final_profit"] if em["final_profit"] is not None else None
        gap_final = _sum(gs, lambda g: g["money"]["final_profit"]) if gs else 0.0
        if final is not None:
            final = final + gap_final if gap_final is not None else None
        hire = sum(_f(r["hire_amount"]) for r in mine)
        texp = sum(_f(r["total_expense"]) for r in mine)
        flags = []
        for l in legs:
            if not l["has_sheet"]:
                flags.append(f"{l['trip_code']}: trip sheet not in yet")
            if l["flagged"]:
                flags.append(f"{l['trip_code']}: under review")
            if l.get("km_ignored"):
                flags.append(f"{l['trip_code']}: Approx KM {l['km_ignored']['km']:,.0f} ignored ({l['km_ignored']['why']})")
        if plan and km > 0 and plan["km"] > 0 and abs(km - plan["km"]) / plan["km"] > 0.15:
            flags.append(f"Sheet km {km:,.0f} vs planned {plan['km']:,.0f}")
        if mine and len(mine) == len(ms) and final is None:
            flags.append("Can't be judged: no km on the sheet, or no diesel rate for the truck")

        out.append({
            "head_trip_db_id": head.id, "trip_code": head.trip_id, "category": head.trip_category,
            "is_journey": len(ms) > 1,
            "trip_date": hrow["trip_date"],
            "end_date": max((r["trip_date"] for r in mine), default=hrow["trip_date"]),
            "truck_id": hrow["truck_id"], "registration_number": hrow.get("registration_number") or "",
            "trips": len(ms), "legs": legs, "closing": closing, "alone": alone,
            "km": km, "planned_km": plan["km"] if plan else None, "empty_km": empty_km,
            "hire": hire, "trip_expenses": texp, "trip_profit": hire - texp,
            "diesel": _plus(_plus(_sum(mine, lambda r: r["money"]["diesel"]), em and em["diesel"]),
                            _sum(gs, lambda g: g["money"]["diesel"])) if mine else None,
            "truck_expenses": _plus(_plus(_sum(mine, lambda r: r["money"]["truck_expenses"]), em and em["truck_expenses"]),
                                    _sum(gs, lambda g: g["money"]["truck_expenses"])) if mine else None,
            # Km between sheets charged to this journey: inside it (its trips on separate
            # sheets) or the run from the truck's last trip to its pickup.
            "gaps": [{"from_trip": g["from_trip"], "to_trip": g["to_trip"], "from_end_km": g["from_end_km"],
                      "to_start_km": g["to_start_km"], "km": g["km"], "inside": g["inside"],
                      "from": g["from"], "to": g["to"],
                      "diesel": g["money"]["diesel"], "truck_expenses": g["money"]["truck_expenses"],
                      "final_profit": g["money"]["final_profit"]} for g in gs],
            "gap_km": gap_km,
            # Profitability's Empty running row for this sheet (km, Diesel, Truck Expenses, cost).
            "empty_run": {"km": _f(er["km"]), "sheet_km": _f(er["sheet_km"]), "loaded_km": _f(er["loaded_km"]),
                          "diesel": em["diesel"], "truck_expenses": em["truck_expenses"],
                          "final_profit": em["final_profit"],
                          # Where it was run (pl_km._legs): to each Return Trip's pickup, then back to base.
                          "legs": er.get("legs") or []} if er else None,
            "km_sources": sorted({r.get("km_source") or "sheet" for r in mine}),
            "final_profit": final,
            "profit_per_km": final / km if final is not None and km > 0 else None,
            "margin_pct": final / hire * 100 if final is not None and hire > 0 else None,
            "complete": len(mine) == len(ms),
            "excluded_from_totals": any(l["flagged"] for l in legs),
            "flags": flags,
        })

    if only_journeys:
        out = [j for j in out if j["is_journey"]]
    counted = [j for j in out if not j["excluded_from_totals"]]
    judged = [j for j in counted if j["final_profit"] is not None]
    # Empty running: of the journeys whose empty km are known, the share of their km.
    with_empty = [j for j in counted if j["empty_km"] is not None and j["km"] > 0]
    empty_of = sum(j["km"] for j in with_empty)
    empty_total = sum(j["empty_km"] for j in with_empty)
    profitable = sum(1 for j in judged if j["final_profit"] >= 0)
    totals = {
        "journeys": len(out), "counted": len(counted), "flagged": len(out) - len(counted),
        "with_return_trips": sum(1 for j in out if j["is_journey"]),
        "trips": sum(j["trips"] for j in out),
        "hire": sum(j["hire"] for j in counted),
        "trip_expenses": sum(j["trip_expenses"] for j in counted),
        "trip_profit": sum(j["trip_profit"] for j in counted),
        "km": sum(j["km"] for j in counted),
        "final": sum(j["final_profit"] for j in judged) if judged else None,
        "judged": len(judged), "profitable": profitable, "non_profitable": len(judged) - profitable,
        "empty_of_km": empty_of, "empty_km": empty_total, "empty_journeys": len(with_empty),
        "empty_pct": round(empty_total / empty_of * 100, 1) if empty_of else None,
        "waiting_return_trips": waiting,
        "between_km": sum(j["gap_km"] for j in counted),
        "returns_elsewhere": elsewhere, "returns_from_outside": from_outside,
        "reconcile": None if (q or only_journeys) else _reconcile(base, judged, elsewhere, from_outside),
    }
    return {"mode": mode, "journeys": [_round(j) for j in out], "totals": _round(totals)}


def _reconcile(base: dict, judged: list[dict], elsewhere: list[dict], from_outside: list[dict]) -> dict | None:
    """Journeys' Final Profit vs Profitability's (Trip tab, after empty running,
    which holds the km between sheets too): journeys = profitability + km between
    sheets charged differently (a gap before a Return Load counted with another
    period's journey) - Return Loads counted with another period's journey +
    Return Loads from another period + other."""
    pl = base["trip_totals"].get("final_after_empty")
    if pl is None or not judged:
        return None
    jf = sum(j["final_profit"] for j in judged)
    pl_between = sum(x["money"]["final_profit"] or 0 for x in base["empties"]
                     if x.get("kind") == "between" and not x.get("excluded_from_totals"))
    between = sum(g["final_profit"] or 0 for j in judged for g in j["gaps"]) - pl_between
    out_ = -sum(x["final_profit"] or 0 for x in elsewhere if not x["excluded"])
    in_ = sum(x["final_profit"] or 0 for x in from_outside if not x["excluded"])
    return {"profitability": pl, "between_sheets": between, "returns_elsewhere": out_, "returns_from_outside": in_,
            "other": jf - pl - between - out_ - in_, "journeys": jf}


_RATES = {"cost_per_km", "diesel_rate"}


def _round(d: dict) -> dict:
    out = {}
    for k, v in d.items():
        if isinstance(v, float):
            out[k] = round(v, 4) if k in _RATES else round(v, 2)
        elif k == "split_rates" and isinstance(v, dict):
            out[k] = {kk: (round(vv, 4) if isinstance(vv, float) else vv) for kk, vv in v.items()}
        elif isinstance(v, list):
            out[k] = [_round(x) if isinstance(x, dict) else x for x in v]
        elif isinstance(v, dict):
            out[k] = _round(v)
        else:
            out[k] = v
    return out
