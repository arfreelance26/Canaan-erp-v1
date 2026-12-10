"""Insights → View: Trip Summary, Customer Profitability and the Running Cost
Calculator as designed reports, in the Resource Hub report shape (registered
as kinds in resource_report.py, so the Excel writer, preview and PDF are shared):

  tripsummary  Trip Summary — the page's trips (routers/trips.py _pnl_base):
               hire after commission, the trip sheet's expense, P&L, km; by
               category, month, customer and truck; a sheet per month and one
               of the loss-making trips
  custprofit   Customer Profitability — the page's own aggregation
               (get_customer_profitability) in a Cost/KM mode: Trip, Gross and
               Final Profit; a ranking and a sheet per customer
  runningcost  Running Cost — every truck's cost per km in a mode, each part
               with how it was worked out (the calculator's "How is this
               calculated?", routers/cost_explain.py)
  journeyprofit Journey Profitability — the page's journeys (journey_pl.py):
               a sheet per month with each journey and its parts underneath
               (trips, empty running, km between sheets), and how it ties to
               Profitability. opts["stage"] == "journeys": only the journeys
               with Return Loads.

opts["rtype"] carries the Cost/KM mode for custprofit and runningcost.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date

from sqlalchemy.orm import Session

import models
import pl_km
import resource_report as rr
from audit_report import _inr
from maintenance_report import _iso, _period_label, _sheet_names
from resource_report import box, clean, table
from categories import EXPORT_OUTSTATION, IMPORT_OUTSTATION, is_outstation

MODES = ("Advanced", "Basic", "Manual")
CATS = [IMPORT_OUTSTATION, EXPORT_OUTSTATION, "OUTSTATION", "LOCAL", "SHIFTING", "LOCAL CFS", "RETURN TRIP"]


def _label(start, end) -> str:
    return _period_label(start, end) if start or end else "All time"


def _tone(v) -> str | None:
    return "bad" if v is not None and v < 0 else None


# ── Trip Summary ─────────────────────────────────────────────────────────────

def _tripsummary(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    from routers.trips import _pnl_base, _PNL_HIRE, _PNL_EXPENSE  # noqa: F401  (the page's own query)
    o = opts or {}
    start, end, category = o.get("start"), o.get("end"), o.get("category") or ""
    q = _pnl_base(db, search or None, _iso(start), _iso(end))
    if category:
        q = q.filter(models.Trip.trip_category == category)
    pairs = q.all()
    regs = dict(db.query(models.Truck.truck_id, models.Truck.registration_number).all())
    drivers = dict(db.query(models.Driver.driver_id, models.Driver.name).all())
    customers = dict(db.query(models.Customer.id, models.Customer.name).all())

    import pl_km
    journey_km = pl_km.km_map(db)      # each trip's P&L km: its Approx KM / route km (pl_km.py)
    rows = []
    for t, s in pairs:
        hire = round(float(s.hire_amount or 0) - float(t.transport_commission_amount or 0), 2)
        exp = round(float(s.total_expense or 0), 2)
        rows.append({"t": t, "date": t.scheduled_date, "hire": hire, "exp": exp, "pnl": round(hire - exp, 2), "km": journey_km.get(t.id, float(s.total_km or 0)),
                     "truck": clean(regs.get(t.vehicle_id)) or clean(t.vehicle_id), "driver": clean(drivers.get(t.driver_id) or t.driver_name),
                     "customer": clean(customers.get(t.customer_id) or t.custom_customer_name or t.shipper_consignee) or "—",
                     "cat": t.trip_category or ""})
    rows.sort(key=lambda r: (r["date"] or date.min, r["pnl"]), reverse=True)

    def trip_row(r):
        return [r["t"].trip_id, _iso(r["date"]), rr.CAT.get(r["cat"], clean(r["cat"])), r["truck"], r["driver"], r["customer"],
                " → ".join(x for x in (clean(r["t"].origin), clean(r["t"].destination)) if x), r["km"], r["hire"], r["exp"],
                {"v": r["pnl"], "tone": _tone(r["pnl"])}]

    cols = [("Trip", "text"), ("Date", "date"), ("Category", "text"), ("Truck", "text"), ("Driver", "text", False), ("Customer", "text"),
            ("Route", "text"), ("Km", "km"), ("Hire (₹)", "money"), ("Expense (₹)", "money"), ("P&L (₹)", "money")]

    def tot(rs):
        return ["TOTAL", f"{len(rs)} trips", "", "", "", "", "", sum(r["km"] for r in rs), sum(r["hire"] for r in rs),
                sum(r["exp"] for r in rs), sum(r["pnl"] for r in rs)]

    months = defaultdict(list)
    for r in rows:
        months[r["date"].strftime("%Y-%m") if r["date"] else "No date"].append(r)
    month_keys = sorted(months, reverse=True)
    month_names = {k: (date.fromisoformat(k + "-01").strftime("%B %Y") if k != "No date" else k) for k in month_keys}
    losses = [r for r in rows if r["pnl"] < 0]
    sheets = _sheet_names([month_names[k] for k in month_keys] + ["Loss-making trips"])
    sheet_of = dict(zip(month_keys, sheets))

    items = []
    for k in month_keys:
        rs = months[k]
        p = sum(r["pnl"] for r in rs)
        items.append({"sheet": sheet_of[k], "title": month_names[k], "subtitle": f"{len(rs)} trips · newest first",
                      "boxes": [box("THIS MONTH", [("Trips", len(rs), "num"), ("Hire (₹)", sum(r["hire"] for r in rs), "money"),
                                                   ("Expense (₹)", sum(r["exp"] for r in rs), "money"),
                                                   ("Net P&L (₹)", p, "money", "bad" if p < 0 else "good"),
                                                   ("Km", sum(r["km"] for r in rs), "km"),
                                                   ("Loss-making trips", sum(1 for r in rs if r["pnl"] < 0), "num",
                                                    "bad" if any(r["pnl"] < 0 for r in rs) else None)])],
                      "tables": [table(month_names[k].upper(), cols, [trip_row(r) for r in rs], total=tot(rs))]})
    items.append({"sheet": sheets[-1], "title": "Loss-making trips", "subtitle": f"{len(losses)} trips where expense was more than hire · worst first",
                  "boxes": [], "tables": [table("LOSS-MAKING TRIPS", cols, [trip_row(r) for r in sorted(losses, key=lambda r: r["pnl"])],
                                                total=tot(losses))]})

    def group(key):
        g = defaultdict(lambda: [0, 0.0, 0.0, 0.0, 0.0])
        for r in rows:
            x = g[key(r)]
            x[0] += 1
            x[1] += r["hire"]
            x[2] += r["exp"]
            x[3] += r["pnl"]
            x[4] += r["km"]
        return g

    gcols = lambda first: [(first, "text"), ("Trips", "num"), ("Hire (₹)", "money"), ("Expense (₹)", "money"), ("P&L (₹)", "money"), ("Km", "km")]  # noqa: E731
    by_cat = group(lambda r: rr.CAT.get(r["cat"], r["cat"] or "—"))
    by_month = group(lambda r: r["date"].strftime("%Y-%m") if r["date"] else "No date")
    by_cust = group(lambda r: r["customer"])
    by_truck = group(lambda r: r["truck"] or "—")
    hire, exp, pnl = sum(r["hire"] for r in rows), sum(r["exp"] for r in rows), sum(r["pnl"] for r in rows)
    grow = lambda name, v: [name, v[0], v[1], v[2], {"v": v[3], "tone": _tone(v[3])}, v[4]]  # noqa: E731
    best = sorted(rows, key=lambda r: -r["pnl"])[:10]
    worst = sorted(rows, key=lambda r: r["pnl"])[:10]
    small = [("Trip", "text"), ("Date", "date"), ("Customer", "text"), ("Hire (₹)", "money"), ("P&L (₹)", "money")]
    filt = [rr.CAT.get(category, category)] if category else []
    return {
        "period": {"start": _iso(start), "end": _iso(end), "label": " · ".join([_label(start, end)] + filt)},
        "kpis": [{"label": "Trips", "value": str(len(rows)), "note": f"{sum(r['km'] for r in rows):,.0f} km"},
                 {"label": "Total Hire", "value": _inr(hire)},
                 {"label": "Total Expense", "value": _inr(exp)},
                 {"label": "Net P&L", "value": _inr(pnl), "tone": "bad" if pnl < 0 else "good" if pnl else None,
                  "note": f"{len(losses)} trips at a loss"}],
        "tables": [
            table("BY MONTH — click to open its sheet", gcols("Month"),
                  [[{"v": month_names[k], "link": sheet_of[k]}] + grow("", by_month[k])[1:] for k in month_keys],
                  total=["TOTAL", len(rows), hire, exp, pnl, sum(r["km"] for r in rows)]),
            table("BY CATEGORY", gcols("Category"), [grow(k, v) for k, v in sorted(by_cat.items(), key=lambda kv: -kv[1][0])]),
            table("BY CUSTOMER — top 15 by hire", gcols("Customer"),
                  [grow(k, v) for k, v in sorted(by_cust.items(), key=lambda kv: -kv[1][1])[:15]]),
            table("BY TRUCK — top 15 by hire", gcols("Truck"), [grow(k, v) for k, v in sorted(by_truck.items(), key=lambda kv: -kv[1][1])[:15]]),
            table("BEST 10 TRIPS", small, [[r["t"].trip_id, _iso(r["date"]), r["customer"], r["hire"], r["pnl"]] for r in best]),
            table("WORST 10 TRIPS", small, [[r["t"].trip_id, _iso(r["date"]), r["customer"], r["hire"], {"v": r["pnl"], "tone": _tone(r["pnl"])}]
                                            for r in worst]),
        ],
        "notes": ["The same trips and figures as the Trip Summary page: every trip with a trip sheet, dated by its scheduled date.",
                  "Hire = the trip sheet's hire after transport commission. Expense = the trip sheet's total expense. P&L = hire − expense.",
                  "P&L here is the trip's own profit; diesel, tyres, EMI and other truck costs are in the Profitability report."],
        "items": items,
    }


# ── Customer Profitability ───────────────────────────────────────────────────

def _levels(x: dict, mode: str) -> dict:
    """The page's three profit levels (Customer Profitability toView / its export)."""
    rev = x.get("revenue", x.get("total_revenue")) or 0
    trip = x.get("profit", x.get("total_profit")) or 0
    gross, final = trip - (x["diesel"][mode] or 0), trip - (x["truck_cost"][mode] or 0)
    pct = lambda v: round(v / rev * 100, 2) if rev > 0 else 0.0  # noqa: E731
    return {"rev": rev, "trip": round(trip, 2), "gross": round(gross, 2), "final": round(final, 2),
            "trip_pct": pct(trip), "gross_pct": pct(gross), "final_pct": pct(final),
            "incomplete": (x["cost_missing"][mode] or 0) or (x["diesel_missing"][mode] or 0)}


def _custprofit(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    from routers.trips import get_customer_profitability
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    mode = o.get("rtype") if o.get("rtype") in MODES else "Advanced"
    term = (search or "").strip().lower()
    customers = [c for c in get_customer_profitability(date_from=start, date_to=end, db=db)
                 if not term or term in (c["customer_name"] or "").lower()]
    for c in customers:
        c["_l"] = _levels(c, mode)
    customers.sort(key=lambda c: -c["_l"]["final"])
    names = _sheet_names([clean(c["customer_name"]) or "Customer" for c in customers])
    sheet_of = {id(c): n for c, n in zip(customers, names)}

    def money(v):
        return {"v": v, "tone": _tone(v)}

    rank = []
    items = []
    for i, c in enumerate(customers, 1):
        L = c["_l"]
        rank.append([i, {"v": c["customer_name"] + (" (custom)" if c["is_custom"] else ""), "link": sheet_of[id(c)]}, c["trip_count"],
                     L["rev"], c["total_expense"], money(L["trip"]), money(L["gross"]), money(L["final"]),
                     {"v": L["final_pct"], "tone": _tone(L["final_pct"])},
                     {"v": f"{L['incomplete']} trips", "tone": "warn"} if L["incomplete"] else ""])
        route_rows = []
        for r in sorted(c["routes"], key=lambda r: -r["revenue"]):
            RL = _levels(r, mode)
            route_rows.append([r["route"], r["trip_count"], RL["rev"], r["expense"], money(RL["trip"]), money(RL["gross"]), money(RL["final"]),
                               RL["final_pct"], r["avg_km"]])
        trip_rows = []
        for t in c["recent_trips"]:
            d, tc = (t["diesel"] or {}).get(mode), (t["truck_cost"] or {}).get(mode)
            trip_rows.append([t["trip_id"], t["date"], t["route"], t["km"], t["revenue"], t["expense"], money(round(t["profit"], 2)),
                              money(round(t["profit"] - d, 2)) if d is not None else {"v": "no figure", "tone": "warn"},
                              money(round(t["profit"] - tc, 2)) if tc is not None else {"v": "no figure", "tone": "warn"},
                              {"v": "Flagged", "tone": "warn"} if t.get("flagged_for_recheck") else ""])
        items.append({
            "sheet": sheet_of[id(c)], "title": c["customer_name"] + (" (custom)" if c["is_custom"] else ""),
            "subtitle": f"Rank {i} of {len(customers)} by Final Profit · {c['trip_count']} trips · Cost/KM {mode}",
            "boxes": [
                box("TRIPS", [("Trips", c["trip_count"], "num"), ("Revenue (₹)", L["rev"], "money"), ("Expenses (₹)", c["total_expense"], "money"),
                              ("Km", c["total_km"], "km"), ("Routes", len(c["routes"]), "num"),
                              ("Flagged for recheck", c.get("flagged_trip_count") or 0, "num", "warn" if c.get("flagged_trip_count") else None)]),
                box("PROFIT", [("Trip Profit (₹)", L["trip"], "money", _tone(L["trip"])), ("  margin (%)", L["trip_pct"], "num"),
                               ("Gross Profit (₹)", L["gross"], "money", _tone(L["gross"])), ("  margin (%)", L["gross_pct"], "num"),
                               ("Final Profit (₹)", L["final"], "money", "bad" if L["final"] < 0 else "good"), ("  margin (%)", L["final_pct"], "num"),
                               ("Trips without a figure", L["incomplete"], "num", "warn" if L["incomplete"] else None)]),
            ],
            "tables": [
                table("ROUTES — most revenue first", [("Route", "text"), ("Trips", "num"), ("Revenue (₹)", "money"), ("Expenses (₹)", "money"),
                                                      ("Trip Profit (₹)", "money"), ("Gross Profit (₹)", "money"), ("Final Profit (₹)", "money"),
                                                      ("Final margin (%)", "num"), ("Avg km", "km")], route_rows),
                table(f"RECENT TRIPS — last {len(trip_rows)}", [("Trip", "text"), ("Date", "date"), ("Route", "text"), ("Km", "km"),
                                                                ("Revenue (₹)", "money"), ("Expenses (₹)", "money", False), ("Trip Profit (₹)", "money"),
                                                                ("Gross Profit (₹)", "money"), ("Final Profit (₹)", "money"), ("", "text", False)], trip_rows),
            ],
        })
    rev = sum(c["_l"]["rev"] for c in customers)
    tot = {k: sum(c["_l"][k] for c in customers) for k in ("trip", "gross", "final")}
    losing = [c for c in customers if c["_l"]["final"] < 0]
    over = [c for c in customers if c["_l"]["incomplete"]]
    pct = lambda v: f"{v / rev * 100:.1f}% margin" if rev else ""  # noqa: E731
    top_cols = [("Customer", "link"), ("Trips", "num"), ("Revenue (₹)", "money"), ("Final Profit (₹)", "money"), ("Final margin (%)", "num")]
    top_row = lambda c: [{"v": c["customer_name"], "link": sheet_of[id(c)]}, c["trip_count"], c["_l"]["rev"], money(c["_l"]["final"]), c["_l"]["final_pct"]]  # noqa: E731
    return {
        "period": {"start": _iso(start), "end": _iso(end), "label": f"{_label(start, end)} · Cost/KM {mode}"},
        "kpis": [{"label": "Revenue", "value": _inr(rev), "note": f"{len(customers)} customers, {sum(c['trip_count'] for c in customers)} trips"},
                 {"label": "Trip Profit", "value": _inr(tot["trip"]), "note": pct(tot["trip"])},
                 {"label": "Final Profit", "value": _inr(tot["final"]), "tone": "bad" if tot["final"] < 0 else "good", "note": pct(tot["final"])},
                 {"label": "Losing money", "value": str(len(losing)), "tone": "bad" if losing else None, "note": "customers below zero Final Profit"}],
        "tables": [
            table("EVERY CUSTOMER — by Final Profit, click a name to open its sheet",
                  [("Rank", "num"), ("Customer", "link"), ("Trips", "num"), ("Revenue (₹)", "money"), ("Expenses (₹)", "money"),
                   ("Trip Profit (₹)", "money"), ("Gross Profit (₹)", "money"), ("Final Profit (₹)", "money"), ("Final margin (%)", "num"),
                   ("Overstated", "text", False)],
                  rank, total=["", "TOTAL", sum(c["trip_count"] for c in customers), rev, sum(c["total_expense"] for c in customers),
                               tot["trip"], tot["gross"], tot["final"], None, ""]),
            table("MOST PROFITABLE — top 10", top_cols, [top_row(c) for c in customers[:10]]),
            table("LEAST PROFITABLE — bottom 10", top_cols, [top_row(c) for c in customers[-10:][::-1]] if len(customers) > 10 else []),
            table("PROFIT OVERSTATED — trips on trucks with no diesel or Cost/KM figure in this mode",
                  [("Customer", "link"), ("Trips without a figure", "num"), ("Final Profit (₹)", "money")],
                  [[{"v": c["customer_name"], "link": sheet_of[id(c)]}, c["_l"]["incomplete"], c["_l"]["final"]] for c in over]),
        ],
        "notes": [
            "The same figures as the Customer Profitability page. Trip Profit = hire (after commission) − the trip sheet's expenses. "
            "Gross Profit = Trip Profit − diesel (km × the truck's diesel cost per km). Final Profit = Trip Profit − km × the truck's "
            f"full Cost/KM (diesel, EMI, tyres, maintenance, documents), in {mode} mode.",
            "Trips on a truck with no diesel or Cost/KM figure in this mode count that cost as ₹0, so that customer's profit is "
            "overstated — listed above and marked on their sheet.",
            "Each customer's sheet lists their routes and their most recent trips.",
        ],
        "items": items,
    }


# ── Running Cost ─────────────────────────────────────────────────────────────

PART_ORDER = ["fuel", "adblue", "tyre", "maintenance", "compliance", "emi"]
PART_LABEL = {"fuel": "Diesel", "adblue": "AdBlue", "tyre": "Tyres", "maintenance": "Maintenance", "compliance": "Documents", "emi": "EMI"}


def _runningcost(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    """Every truck's cost per km in a mode, with the calculator's explanation of each part."""
    from routers.running_cost import explain_cost_per_km
    o = opts or {}
    mode = o.get("rtype") if o.get("rtype") in MODES else "Advanced"
    term = (search or "").strip().lower()
    trucks = [t for t in db.query(models.Truck).options(rr.slim(models.Truck)).filter(models.Truck.deleted_at.is_(None))
              .order_by(models.Truck.truck_id)
              if not term or term in (t.registration_number or "").lower() or term in (t.truck_id or "").lower()]
    explained = []
    for t in trucks:
        try:
            e = explain_cost_per_km(t.truck_id, mode, db)
        except Exception:  # noqa: BLE001 — one truck that can't be worked out never spoils the report
            e = {"total": None, "parts": [], "distance": {}, "note": "Couldn't be worked out."}
        explained.append((t, e))
    explained.sort(key=lambda x: -(x[1].get("total") or 0))
    names = _sheet_names([clean(t.registration_number) or t.truck_id for t, _ in explained])
    sheet_of = {t.truck_id: n for (t, _), n in zip(explained, names)}

    def part_map(e):
        return {p["key"]: p for p in e.get("parts", [])}

    all_rows, items, missing_rows = [], [], []
    sums, counted = defaultdict(float), defaultdict(int)
    for t, e in explained:
        pm = part_map(e)
        vals = [pm.get(k, {}).get("value") for k in PART_ORDER]
        gaps = [PART_LABEL[k] for k in PART_ORDER if pm.get(k, {}).get("value") is None]
        for k, v in zip(PART_ORDER, vals):
            if v is not None:
                sums[k] += v
                counted[k] += 1
        total = e.get("total")
        if gaps:
            missing_rows.append([{"v": clean(t.registration_number) or t.truck_id, "link": sheet_of[t.truck_id]}, ", ".join(gaps),
                                 total])
        all_rows.append([{"v": clean(t.registration_number) or t.truck_id, "link": sheet_of[t.truck_id]}, t.truck_id, clean(t.tyre_layout)]
                        + [round(v, 4) if v is not None else {"v": "—", "tone": "warn"} for v in vals]
                        + [round(total, 4) if total is not None else None])
        dist = e.get("distance") or {}
        tables = []
        for p in e.get("parts", []):
            inputs = [[i["label"], clean(i["value"]), clean(i.get("detail")), clean(i.get("source"))] for i in p.get("inputs", [])]
            head = f"{p['label'].upper()} — " + (f"₹{p['value']:.4f} a km" if p.get("value") is not None else "not worked out")
            if p.get("formula"):
                inputs.insert(0, ["How", p["formula"], "", ""])
            if p.get("missing"):
                inputs.insert(0, [{"v": "Missing", "tone": "warn"}, p["missing"], "", ""])
            tables.append(table(head, [("Figure", "text"), ("Value", "text"), ("Detail", "text", False), ("From", "text")], inputs))
            if p.get("table") and p["table"].get("rows"):
                tb = p["table"]
                foot = tb.get("footer")
                tables.append(table(f"  {tb.get('title') or p['label']}", [(c, "text") for c in tb["columns"]],
                                    [[clean(x) for x in row] for row in tb["rows"]], total=[clean(x) for x in foot] if foot else None))
        items.append({
            "sheet": sheet_of[t.truck_id], "title": clean(t.registration_number) or t.truck_id,
            "subtitle": f"{t.truck_id} · {clean(t.tyre_layout)} · Cost/KM {mode}" + (f" · {e['note']}" if e.get("note") else ""),
            "boxes": [
                box("COST PER KM", [(PART_LABEL[k], pm.get(k, {}).get("value"), "num", "warn" if pm.get(k, {}).get("value") is None else None)
                                    for k in PART_ORDER] + [("Total (₹ a km)", round(total, 4) if total is not None else None, "num")]),
                box("DISTANCE IT'S BASED ON", [("Normal km a month", dist.get("monthly_avg"), "km"), ("Km a day", dist.get("daily_avg"), "km"),
                                               ("Trips counted", dist.get("trips"), "num"),
                                               ("Trips without a sheet", dist.get("missing_sheets"), "num", "warn" if dist.get("missing_sheets") else None)]),
            ],
            "tables": tables,
        })
    totals = [t for t in (e.get("total") for _, e in explained) if t]
    avg = sum(totals) / len(totals) if totals else 0
    avg_rows = [[PART_LABEL[k], round(sums[k] / counted[k], 4) if counted[k] else None, counted[k]] for k in PART_ORDER]
    cols = [("Truck", "link"), ("Truck ID", "text"), ("Tyre layout", "text", False)] + [(f"{PART_LABEL[k]} (₹/km)", "num") for k in PART_ORDER] \
        + [("Total (₹/km)", "num")]
    return {
        "period": {"start": None, "end": None, "label": f"As of {today.strftime('%d-%m-%Y')} · {mode} mode"},
        "kpis": [{"label": "Fleet average", "value": f"₹{avg:.2f} a km", "note": f"{len(totals)} trucks with a figure"},
                 {"label": "Costliest", "value": f"₹{explained[0][1]['total']:.2f}" if totals else "—",
                  "note": clean(explained[0][0].registration_number) if totals else ""},
                 {"label": "Cheapest", "value": f"₹{min(totals):.2f}" if totals else "—"},
                 {"label": "With a part missing", "value": str(len(missing_rows)), "tone": "warn" if missing_rows else None,
                  "note": "their total is understated"}],
        "tables": [
            table("EVERY TRUCK — costliest first, click to see how each part was worked out", cols, all_rows),
            table("FLEET AVERAGE BY PART", [("Part", "text"), ("Average (₹/km)", "num"), ("Trucks with a figure", "num")], avg_rows),
            table("PARTS MISSING — the total leaves these out", [("Truck", "link"), ("Missing", "text"), ("Total (₹/km)", "num")], missing_rows),
        ],
        "notes": [
            f"The Running Cost Calculator's figures in {mode} mode. Each truck's sheet shows every part the way the calculator's "
            "\"How is this calculated?\" does: the formula, the figures behind it and where they come from.",
            "A part shown as — couldn't be worked out (e.g. no fuel fills, no EMI, no document costs), so the truck's total leaves it out.",
        ],
        "items": items,
    }


# ── Journey Profitability ────────────────────────────────────────────────────

def _journeyprofit(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    import journey_pl
    o = opts or {}
    start = o.get("start") or today.replace(day=1)
    end = o.get("end") or today
    mode = o.get("rtype") if o.get("rtype") in MODES else "Advanced"
    only = o.get("stage") == "journeys"
    data = journey_pl.compute(db, start, end, mode, search or "", only_journeys=only)
    J, T = data["journeys"], data["totals"]

    def money(v):
        return {"v": v, "tone": _tone(v)} if v is not None else "—"

    def val(v):
        return v if v is not None else "—"

    def kind_of(j):
        if j["is_journey"]:
            n = j["trips"] - 1
            return f"Outstation + {n} Return Load{'s' if n > 1 else ''}"
        return rr.CAT.get(j["category"], clean(j["category"]))

    def route(j):
        stops = [clean(j["legs"][0]["from"])] + [clean(l["to"]) for l in j["legs"]]
        return " → ".join(s for s in stops if s)

    def month_of(j):
        return (j["trip_date"] or "")[:7] or "No date"

    cols = [("Journey", "text"), ("Completed", "date"), ("Type", "text"), ("Truck", "text"), ("Route", "text"), ("Km", "km"),
            ("Empty km", "km"), ("Hire (₹)", "money"), ("Trip expenses (₹)", "money"), ("Diesel (₹)", "money"),
            ("Truck expenses (₹)", "money"), ("Final Profit (₹)", "money"), ("Per km (₹)", "num"), ("Margin %", "num"),
            ("Check", "text", False)]

    def jrow(j):
        return [j["trip_code"], j["trip_date"], kind_of(j), clean(j["registration_number"]) or j["truck_id"], route(j), j["km"],
                val(j["empty_km"]), j["hire"], j["trip_expenses"], val(j["diesel"]), val(j["truck_expenses"]),
                money(j["final_profit"]),
                round(j["profit_per_km"], 2) if j["profit_per_km"] is not None else "—",
                round(j["margin_pct"], 1) if j["margin_pct"] is not None else "—",
                {"v": "; ".join(j["flags"]), "tone": "warn"} if j["flags"] else ""]

    def tot(js):
        c = [j for j in js if not j["excluded_from_totals"]]
        fin = [j["final_profit"] for j in c if j["final_profit"] is not None]
        return ["TOTAL", f"{len(js)} journeys", "", "", "", sum(j["km"] for j in c), sum(j["empty_km"] or 0 for j in c),
                sum(j["hire"] for j in c), sum(j["trip_expenses"] for j in c), "", "", sum(fin) if fin else "—", "", "", ""]

    # A sheet per month (the head trip's completed month), each journey with its parts underneath.
    months: dict[str, list] = defaultdict(list)
    for j in J:
        months[month_of(j)].append(j)
    keys = sorted(months)
    names = {k: (date.fromisoformat(k + "-01").strftime("%B %Y") if k != "No date" else k) for k in keys}
    sheet_of = dict(zip(keys, _sheet_names([names[k] for k in keys])))
    part_cols = [("Journey", "text"), ("Part", "text"), ("Trip", "text"), ("Customer", "text"), ("From → To", "text"), ("Km", "km"),
                 ("Hire (₹)", "money"), ("Trip expenses (₹)", "money"), ("Diesel (₹)", "money"), ("Truck expenses (₹)", "money"),
                 ("Final Profit (₹)", "money")]
    items = []
    for k in keys:
        rows = []
        for j in months[k]:
            # In the order it was run, as the journey's window shows it: the run from
            # the truck's last trip, then each trip with the empty run to its pickup
            # just before it (on the sheet, or between sheets), then back to base.
            def gap_row(g):
                where = f"{clean(g['from'])} → {clean(g['to'])}" if g.get("from") or g.get("to") else                     f"End KM {g['from_end_km']:,.0f} → next Start KM {g['to_start_km']:,.0f}"
                return [j["trip_code"], "Km between sheets (inside the journey)" if g["inside"] else "Run from the truck's last trip",
                        f"{g['from_trip']} → {g['to_trip']}", "", where, g["km"], 0, 0,
                        val(g["diesel"]), val(g["truck_expenses"]), money(g["final_profit"])]

            def empty_row(p, label):
                return [j["trip_code"], label, "", "", pl_km.leg_text(p["leg"]) if p["leg"] else "",
                        round(p["km"], 1), 0, 0, val(p["diesel"]), val(p["truck_expenses"]), money(p["final_profit"])]

            er = j.get("empty_run")
            pieces = pl_km.split_legs({"km": er["km"], "legs": er.get("legs") or [], "kind": "sheet",
                                       "money": er}) if er and er["km"] > 0 else []
            before = {p["leg"]["before"]: p for p in pieces if p["leg"] and p["leg"].get("before")}
            for g in [g for g in j.get("gaps") or [] if not g["inside"]]:
                rows.append(gap_row(g))
            for l in j["legs"]:
                for g in [g for g in j.get("gaps") or [] if g["inside"] and g["to_trip"] == l["trip_code"]]:
                    rows.append(gap_row(g))
                if l["trip_code"] in before:
                    rows.append(empty_row(before[l["trip_code"]], "Empty run (on its sheet)"))
                rows.append([j["trip_code"], "Return Load" if l["category"] == "RETURN TRIP" else "Trip", l["trip_code"],
                             clean(l["customer_name"]), f"{clean(l['from'])} → {clean(l['to'])}", val(l["km"]), val(l["hire"]),
                             val(l["trip_expenses"]), val(l["diesel"]), val(l["truck_expenses"]), money(l["final_profit"])])
            for p in pieces:
                if not (p["leg"] and p["leg"].get("before") in before):
                    rows.append(empty_row(p, "Empty running (on its sheet)"))
            rows.append([f"{j['trip_code']} total", "", "", "", "", j["km"], j["hire"], j["trip_expenses"],
                         val(j["diesel"]), val(j["truck_expenses"]), money(j["final_profit"])])
        ms = months[k]
        fin = [j["final_profit"] for j in ms if j["final_profit"] is not None and not j["excluded_from_totals"]]
        items.append({"sheet": sheet_of[k], "title": names[k],
                      "subtitle": f"{len(ms)} journeys · each with its trips, empty running and km between sheets",
                      "boxes": [box("THIS MONTH", [("Journeys", len(ms), "num"),
                                                   ("With Return Loads", sum(1 for j in ms if j["is_journey"]), "num"),
                                                   ("Hire (₹)", sum(j["hire"] for j in ms if not j["excluded_from_totals"]), "money"),
                                                   ("Final Profit (₹)", sum(fin) if fin else "—", "money",
                                                    ("bad" if sum(fin) < 0 else "good") if fin else None)])],
                      "tables": [table("JOURNEYS", cols, [jrow(j) for j in ms], total=tot(ms)),
                                 table("EACH JOURNEY, PART BY PART", part_cols, rows)]})

    rc = T.get("reconcile")
    tie = []
    if rc:
        tie = [["Profitability (Trip Profitability): Final Profit after empty running", rc["profitability"]],
               ["+ Km between sheets counted with another period here (a gap before a Return Load of an earlier journey)", rc["between_sheets"]],
               ["− Return Loads of this period counted with an earlier period's journey", rc["returns_elsewhere"]],
               ["+ Return Loads of another period counted with this period's journeys", rc["returns_from_outside"]],
               ["Other (rounding)", rc["other"]],
               ["= Journey Profitability: Final Profit", rc["journeys"]]]
    judged = sorted([j for j in J if j["final_profit"] is not None], key=lambda j: -j["final_profit"])
    small = [("Journey", "link"), ("Type", "text"), ("Route", "text"), ("Final Profit (₹)", "money"), ("Per km (₹)", "num")]

    def srow(j):
        return [{"v": j["trip_code"], "link": sheet_of[month_of(j)]}, kind_of(j), route(j), money(j["final_profit"]),
                round(j["profit_per_km"], 2) if j["profit_per_km"] is not None else "—"]

    # With Return Trips against without, and each truck (the PDF's "What the journeys say").
    counted = [j for j in J if not j["excluded_from_totals"]]

    def empty_of(j):
        return float((j.get("empty_run") or {}).get("km") or 0) + float(j.get("gap_km") or 0)

    def km_of(j):
        return sum(float(l["km"] or 0) for l in j["legs"]) + empty_of(j)

    def group_row(name, js):
        jd = [j for j in js if j["final_profit"] is not None]
        fp = sum(j["final_profit"] for j in jd) if jd else None
        hj = sum(j["hire"] for j in jd)
        km, ek = sum(km_of(j) for j in js), sum(empty_of(j) for j in js)
        return [name, len(js), sum(j["hire"] for j in js), money(round(fp, 2) if fp is not None else None),
                money(round(fp / len(jd), 2)) if jd else "—",
                round(fp * 100 / hj, 1) if fp is not None and hj else "—", round(ek * 100 / km, 1) if km else "—"]

    groups = [("Outstation + Return Loads", [j for j in counted if j["is_journey"]]),
              ("Outstation, no Return Load", [j for j in counted if not j["is_journey"] and is_outstation(j["category"])])]
    if not only:
        groups.append(("Other trips (Local, CFS, Shifting)", [j for j in counted if not j["is_journey"] and not is_outstation(j["category"])]))
    by_type = [group_row(n, js) for n, js in groups if js]
    trucks: dict = {}
    for j in counted:
        trucks.setdefault(j["truck_id"], []).append(j)

    def truck_row(tid, js):
        r = group_row(clean(js[0].get("registration_number") or tid), js)
        km, ek = sum(km_of(j) for j in js), sum(empty_of(j) for j in js)
        return [r[0], tid, r[1], round(km), round(ek), r[2], r[3], r[5]]

    by_truck = sorted((truck_row(t, js) for t, js in trucks.items()),
                      key=lambda r: -(r[6]["v"] if isinstance(r[6], dict) else float("-inf")))

    fin = T.get("final")
    label = (f"{_label(start, end)} · {mode} mode" + (" · only journeys with Return Loads" if only else "")
             + (f' · "{search}"' if search else ""))
    tables = []
    if J:
        tables = [
            table("BY MONTH — click to open its sheet", [("Month", "link"), ("Journeys", "num"), ("Final Profit (₹)", "money")],
                  [[{"v": names[k], "link": sheet_of[k]}, len(months[k]),
                    money(sum(j["final_profit"] for j in months[k] if j["final_profit"] is not None and not j["excluded_from_totals"]))]
                   for k in keys]),
            *([table("HOW IT TIES TO PROFITABILITY", [("Line", "text"), ("Amount (₹)", "money")], tie)] if tie else []),
            table("WITH RETURN LOADS AGAINST WITHOUT", [("Journeys of", "text"), ("Journeys", "num"), ("Hire (₹)", "money"),
                                                         ("Final Profit (₹)", "money"), ("Profit per journey (₹)", "money"),
                                                         ("Margin (%)", "num"), ("Empty km (%)", "num")], by_type),
            table("BY TRUCK", [("Truck", "text"), ("Truck ID", "text"), ("Journeys", "num"), ("Km", "km"), ("Empty km", "km"),
                               ("Hire (₹)", "money"), ("Final Profit (₹)", "money"), ("Margin (%)", "num")], by_truck),
            table("BEST 10 JOURNEYS", small, [srow(j) for j in judged[:10]]),
            table("WORST 10 JOURNEYS", small, [srow(j) for j in judged[::-1][:10]]),
        ]
    notes = [
        "A journey is an Outstation trip and the Return Loads attached to it; every other trip is a journey of one.",
        "A journey counts in the month its Outstation trip was completed; its Return Loads come with it, even if they finished later.",
        "The money is Profitability's: each trip's hire, expenses and loaded km at the truck's rates, plus the empty running on its "
        "sheet, plus the km between one trip sheet's End KM and the truck's next Start KM, charged to the trip after them "
        "(the run to its pickup), as on Profitability.",
    ]
    if T.get("flagged"):
        notes.append(f"{T['flagged']} journey(s) with a trip under review are listed but left out of the totals.")
    return {
        "period": {"start": _iso(start), "end": _iso(end), "label": label},
        "kpis": [{"label": "Journeys", "value": str(T["journeys"]), "note": f"{T['with_return_trips']} with Return Loads · {T['trips']} trips"},
                 {"label": "Total Hire", "value": _inr(T["hire"])},
                 {"label": "Final Profit", "value": _inr(fin) if fin is not None else "—",
                  "tone": None if fin is None else ("bad" if fin < 0 else "good"),
                  "note": f"{T['profitable']} of {T['judged']} journeys profitable"},
                 {"label": "Empty running", "value": f"{T['empty_pct']}%" if T.get("empty_pct") is not None else "—",
                  "note": f"{T['empty_km']:,.0f} of {T['empty_of_km']:,.0f} km"}],
        "tables": tables,
        "notes": notes,
        "items": items,
    }


rr.KINDS.update({
    "journeyprofit": (_journeyprofit, "Journey Profitability", "Journey Profitability"),
    "tripsummary": (_tripsummary, "Trip Summary", "Trip Summary"),
    "custprofit": (_custprofit, "Customer Profitability", "Customer Profitability"),
    "runningcost": (_runningcost, "Running Cost", "Running Cost"),
})
rr.KIND_ROLES.update({"journeyprofit": ("Admin",), "tripsummary": ("Admin",), "custprofit": ("Admin",), "runningcost": ("Admin",)})
rr.WITH_OPTS = tuple(dict.fromkeys(rr.WITH_OPTS + ("journeyprofit", "tripsummary", "custprofit", "runningcost")))
