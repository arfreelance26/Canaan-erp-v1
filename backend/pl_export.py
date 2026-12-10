"""Profitability → View → Excel: an easy-to-read audit report.

Sheets
  Summary        the big numbers + one trip worked out line by line
  Trips          one row per trip, read left to right like a bill:
                 Hire − Trip Expenses − Diesel − EMI − Tyres − Maintenance −
                 Documents = Profit after all costs
  Trip Expenses  every trip-sheet expense line, with a check that they add up
  Trucks         one row per truck for the period (actual bills / EMI / documents)
  Rates          each truck's per-km rates — every per-km cost above looks its
                 rate up here, so a wrong rate is fixed in one place
  Maintenance    every repair bill behind the Trucks sheet's maintenance
  EMI            every loan behind the Trucks sheet's EMI: the full instalments,
                 what's counted, and why any part isn't (emi_alloc.emi_gaps)

Money cells are live Excel formulas (click one to see how it's worked out).
Built to be sorted and filtered: plain numbers (the ₹ is in the column
headings, not the cells), real dates, each sheet's TOTAL row below its list
(after a blank row, so sorting never moves it) and no merged cells.
openpyxl can't store a formula's result, so every value is also worked out
here: it feeds the in-app preview, and the numbers match the Profitability
page exactly (same Cost/KM, same per-km parts — see running_cost.py).

A search narrows the report the way it narrows the page: only the matching
trips, and only their trucks on Trucks / Rates (each trip's costs look their
rates up there, so a truck can't be dropped while its trips stay listed).
"""
import re
from collections import Counter
from datetime import date, datetime
from io import BytesIO
from zoneinfo import ZoneInfo

from openpyxl import Workbook
from openpyxl.formatting.rule import CellIsRule, FormulaRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from sqlalchemy.orm import Session

import models
import pl_km

IST = ZoneInfo("Asia/Kolkata")

# ── Look ─────────────────────────────────────────────────────────────────────
NAVY = "1B2B5E"
FILL = {
    "trip": "DCE6F2", "in": "E2EFDA", "out": "FCE4D6", "result": NAVY,
    "info": "EDEDED", "docs": "FFF2CC", "total": "F2F2F2", "review": "F2F2F2",
}
# Plain numbers — the ₹ is in each column's heading, so Excel sorts them as numbers.
MONEY = "#,##0.00;[Red]-#,##0.00"
KM = "#,##0"
RATE = "0.00"
DATE = "dd-mm-yyyy"
THIN = Side(style="thin", color="BFBFBF")


def _fill(hex_):
    return PatternFill("solid", start_color=hex_, end_color=hex_)


def _show(v, fmt=None) -> str:
    """How a value looks in the preview (same formats as the file)."""
    if v is None or v == "":
        return ""
    if isinstance(v, date):
        return v.strftime("%d-%m-%Y")
    if isinstance(v, (int, float)):
        if fmt == MONEY:
            return f"{'-' if v < 0 else ''}{abs(v):,.2f}"
        if fmt == KM:
            return f"{v:,.0f}"
        if fmt == RATE:
            return f"{v:.2f}"
        return f"{v:,.2f}" if isinstance(v, float) else str(v)
    return str(v)


class Sheet:
    """Writes cells (value or formula) and keeps the matching preview grid."""

    def __init__(self, wb: Workbook, title: str):
        self.ws = wb.create_sheet(title)
        self.grid: dict[int, dict[int, str]] = {}
        # The worked-out number behind each cell (a formula cell holds only text).
        self.values: dict[tuple[int, int], float] = {}

    def put(self, r, c, value=None, formula=None, fmt=None, bold=False, fill=None, color=None, wrap=False, size=None):
        cell = self.ws.cell(row=r, column=c, value=formula if formula else value)
        if not formula and isinstance(value, str) and value[:1] in ("=", "+", "-", "@"):
            # Typed text (a customer name, a remark…) must never run as a formula.
            cell.data_type = "s"
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            self.values[(r, c)] = float(value)
        if fmt:
            cell.number_format = fmt
        if bold or color or size:
            cell.font = Font(bold=bold, color=color, size=size or 11)
        if fill:
            cell.fill = _fill(fill)
        if wrap:
            cell.alignment = Alignment(wrap_text=True, vertical="top")
        self.grid.setdefault(r, {})[c] = _show(value, fmt)
        return cell

    def value(self, r, c) -> float:
        return self.values.get((r, c), 0.0)

    def widths(self, widths):
        for i, w in enumerate(widths, start=1):
            self.ws.column_dimensions[get_column_letter(i)].width = w

    def header(self, r, labels):
        for c, label in enumerate(labels, start=1):
            cell = self.put(r, c, label, bold=True, fill=NAVY, color="FFFFFF")
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        self.ws.row_dimensions[r].height = 30

    def groups(self, r, spans):
        """spans: [(first col, last col, label, fill key)] — the coloured band above the headers."""
        for c1, c2, label, key in spans:
            dark = key == "result"
            for c in range(c1, c2 + 1):
                self.ws.cell(row=r, column=c).fill = _fill(FILL[key])
            cell = self.ws.cell(row=r, column=c1, value=label)
            cell.font = Font(bold=True, color="FFFFFF" if dark else "1F2937")
            # Not merged across the span — a merged cell stops Excel's Sort.
            cell.alignment = Alignment(horizontal="left")

    def preview(self, name, first_row=1):
        if not self.grid:
            return {"name": name, "rows": []}
        last_r = max(self.grid)
        last_c = max(max(cols) for cols in self.grid.values())
        rows = [[self.grid.get(r, {}).get(c, "") for c in range(1, last_c + 1)] for r in range(first_row, last_r + 1)]
        return {"name": name, "rows": rows}


EXPENSE_LINES = [
    ("driver_pay", "Driver Pay / Batta"), ("halt_pay", "Halt Pay"), ("toll_charges", "Toll"),
    ("port_pass_expense", "Port Pass"), ("weight_sheet_expense", "Weight Sheet"), ("mamol_expense", "Mamol"),
    ("claimable_mamol_expense", "Claimable Mamol"), ("traffic_rto_expense", "Traffic / RTO"),
    ("lift_on_off_expense", "Lift On/Off"), ("crane_operator_expense", "Crane Operator"),
    ("parking_expense", "Parking"), ("other_expenses", "Other"),
]
DOCS = [("rc", "RC"), ("fc", "FC"), ("road_tax", "Road Tax"), ("insurance", "Insurance"),
        ("national_permit", "National Permit"), ("local_permit", "Local Permit"),
        ("pollution_certificate", "Pollution Cert.")]

# Rates sheet columns (VLOOKUP index): A Truck ID … C Diesel, D AdBlue, E EMI,
# F Tyres, G Maintenance, H Documents.
RATE_COL = {"diesel": 3, "adblue": 4, "emi": 5, "tyre": 6, "maintenance": 7, "compliance": 8}
RATE_KEYS = tuple(RATE_COL)
# Trips' steady ₹/km for these parts come from emi_alloc (the trip's month), not the Rates sheet.
FIXED_PARTS = {"emi": "emi", "compliance": "documents", "maintenance": "maintenance"}
# Truck Expenses on the Trips sheet — every Cost/KM part except diesel, with
# its column there and how a note names it.
TRIP_PARTS = ((12, "adblue", "AdBlue"), (13, "emi", "EMI"), (14, "tyre", "Tyres"),
              (15, "maintenance", "Maintenance"), (16, "compliance", "Documents"))


# Why part of a loan's EMI isn't charged in this report (emi_alloc.emi_gaps reasons) — as on the page and the PDF.
GAP_WHY = {
    "future": "those days haven't come yet; it's charged as they pass",
    "outside": "those days are outside the dates picked",
    "loan_start": "the loan hadn't started yet",
    "loan_end": "the loan had already ended",
    "sold": "the truck had left the fleet",
}


def _span(frm: str, to: str) -> str:
    """'9–30 Nov' / '30 Oct – 2 Nov'."""
    a, b = date.fromisoformat(frm), date.fromisoformat(to)
    if a == b:
        return a.strftime("%d %b").lstrip("0")
    if (a.year, a.month) == (b.year, b.month):
        return f"{a.day}–{b.strftime('%d %b').lstrip('0')}"
    return f"{a.strftime('%d %b').lstrip('0')} – {b.strftime('%d %b').lstrip('0')}"


def _lookup(km_ref, truck_ref, part):
    return f"{km_ref}*VLOOKUP({truck_ref},Rates!$A:$H,{RATE_COL[part]},FALSE)"


def _d(s: str | None) -> str:
    return f"{s[8:10]}-{s[5:7]}-{s[:4]}" if s else ""


def _date(s: str | None):
    """A real Excel date (sorts by date) from "YYYY-MM-DD"; None when missing."""
    try:
        return date.fromisoformat(s[:10]) if s else None
    except ValueError:
        return None


def _reg(s: str | None) -> str:
    """Registration with spaces, e.g. "TN69AA1256" → "TN69 AA 1256"; anything
    that doesn't look like a state-series number is returned unchanged."""
    raw = re.sub(r"[\s-]", "", (s or "").upper())
    m = re.fullmatch(r"([A-Z]{2})(\d{1,2})([A-Z]{0,3})(\d{1,4})", raw)
    if not m:
        return s or ""
    state, district, series, number = m.groups()
    return " ".join(p for p in (state + district, series, number) if p)


def _active_emi_regs(db: Session) -> set[str]:
    """Registrations with a running EMI (same rule as the Cost/KM EMI part), so
    a truck with no loan isn't reported as missing an EMI cost."""
    today = date.today()
    return {
        rec.truck_registration.strip().upper()
        for rec in db.query(models.EmiRecord).all()
        if rec.truck_registration and float(rec.emi_amount or 0) > 0
        and not (rec.emi_end_date and rec.emi_end_date < today)
    }


PARTS = {"both": "Profitability Report", "trips": "Trip Profitability Report", "trucks": "Truck Profitability Report"}


def build(db: Session, start: date, end: date, mode: str, search: str = "", part: str = "both"):
    """Returns (xlsx bytes, filename, preview sheets).

    part: "both" (the full report), "trips" (Trip Profitability: Summary's trip
    lines and one trip worked out, Trips, Trip Expenses, Rates) or "trucks"
    (Truck Profitability: Summary's truck lines, Trucks, Rates, Maintenance,
    EMI). Same figures either way — the halves never refer to each other's
    sheets (both look rates up on Rates), so a half drops the other's sheets
    cleanly and its Summary names the other half's total for the same period."""
    import pl_compute

    half = part if part in PARTS else "both"      # (not "part": the loops below reuse that name)
    show_trips, show_trucks = half != "trucks", half != "trips"

    # Every number comes from pl_compute — the same figures the page shows.
    # Full precision, so the preview equals what Excel's own formulas give.
    R = pl_compute.rates(db, mode)
    res = pl_compute.compute(db, start, end, mode, R=R, rounded=False)
    trucks, trips = res["trucks"], res["trips"]
    cpk, diesel_pk, parts = R["cpk"], R["diesel"], R["split"]
    search = (search or "").strip()
    q = search.lower()
    part_of_truck = False                           # a listed truck has trips that didn't match
    if q:
        all_trips = trips
        trips = [t for t in all_trips if pl_compute.trip_matches(q, t)]
        shown = Counter(t["truck_id"] for t in trips)
        trucks = [e for e in trucks if shown[e["truck_id"]] or pl_compute.truck_matches(q, e)]
        kept = {e["truck_id"] for e in trucks}
        part_of_truck = any(t["truck_id"] in kept and t not in trips for t in all_trips)

    # Journeys (pl_journeys.py): an Import trip, its Return Loads and its
    # sheets' empty km as one line - those with a listed trip.
    shown_ids = {t["trip_id"] for t in trips}
    journeys = [j for j in res.get("journeys") or [] if any(i in shown_ids for i in j["trip_ids"])]
    journey_code = {j["trip_id"]: j["trip_code"] for j in res.get("journeys") or []}

    wb = Workbook()
    wb.remove(wb.active)
    summary = Sheet(wb, "Summary")
    trip_s = Sheet(wb, "Trips")
    exp_s = Sheet(wb, "Trip Expenses")
    empty_s = Sheet(wb, "Empty Running")
    journey_s = Sheet(wb, "Journeys")
    truck_s = Sheet(wb, "Trucks")
    rate_s = Sheet(wb, "Rates")

    # ── Rates ────────────────────────────────────────────────────────────────
    rate_s.header(1, ["Truck ID", "Registration", "Diesel (₹/km)", "AdBlue (₹/km)", "EMI (₹/km, EMI ÷ normal km)", "Tyres (₹/km)",
                      "Maintenance (₹/km)", "Documents (₹/km)", "Total per km (₹)", "Cost/KM used (₹)", "Check",
                      "Where to fix a wrong rate"])
    rates: dict[str, dict] = {}
    where = f"Running Cost Calculator → {mode}"
    # EMI and documents aren't the calculator's per km here: each trip uses
    # a steady ₹/km for its month (emi_alloc.py). This sheet shows the
    # period's average — what the truck's counted trips carry ÷ their km.
    fixed_pk: dict[str, dict] = {}
    for tid in {t["truck_id"] for t in res["trips"]}:
        mine = [t for t in res["trips"] if t["truck_id"] == tid and not t.get("excluded_from_totals")
                and t["money"].get("fixed_month") is not None and float(t.get("total_km") or 0) > 0]
        k = sum(float(t["total_km"]) for t in mine)
        if mine:
            fixed_pk[tid] = {part: ((v / k) if (v := sum((t["money"]["split"] or {}).get(part) or 0 for t in mine)) and k else None)
                             for part in FIXED_PARTS}
    for i, e in enumerate(trucks):
        r = i + 2
        tid = e["truck_id"]
        p = parts.get(tid) or {}
        known = bool(p.get("parts_known"))
        rate = {"diesel": diesel_pk.get(tid), **{k: (p.get(k) if known else None) for k in RATE_KEYS if k != "diesel"}}
        used = cpk.get(tid)
        if known and tid in fixed_pk:
            for part, v in fixed_pk[tid].items():
                if used is not None:
                    used = used - (rate[part] or 0) + (v or 0)
                rate[part] = v
        # Diesel (and Advanced tyres) are worked out per month (emi_alloc.
        # month_running_costs): this sheet shows the period's average.
        tm = e["money"]
        if mode in ("Basic", "Advanced") and float(e.get("total_km") or 0) > 0:
            swaps = {"diesel": tm.get("diesel_rate")}
            if mode == "Advanced" and known:
                swaps["tyre"] = tm.get("tyre_rate")
            for part, v in swaps.items():
                if used is not None:
                    used = used - (rate[part] or 0) + (v or 0)
                rate[part] = v
        rates[tid] = {**rate, "known": known, "cpk": used}
        total = sum(v or 0 for v in rate.values())
        rate_s.put(r, 1, tid, bold=True)
        rate_s.put(r, 2, _reg(e.get("registration_number")))
        for k, c in RATE_COL.items():
            rate_s.put(r, c, rate[k], fmt=RATE)
        rate_s.put(r, 9, total, formula=f"=SUM(C{r}:H{r})", fmt=RATE)
        rate_s.put(r, 10, used, fmt=RATE)
        if used is None:
            rate_s.put(r, 11, "Not set", color="C00000", bold=True)
            rate_s.put(r, 12, f"Set it in {where}")
        else:
            ok = known and abs(total - used) < 0.0005
            rate_s.put(r, 11, "OK" if ok else "CHECK", formula=f'=IF(ABS(I{r}-J{r})<0.0005,"OK","CHECK")', bold=True)
            rate_s.put(r, 12, where if known else f"{where} — save the Manual tab to split the rates")
    rate_s.widths([12, 15, 13, 13, 13, 13, 14, 13, 14, 14, 9, 48])
    rate_s.ws.freeze_panes = "C2"
    n_r = len(trucks) + 1
    if trucks:
        rate_s.ws.conditional_formatting.add(f"K2:K{n_r}", CellIsRule(operator="equal", formula=['"OK"'], font=Font(color="00873C", bold=True)))
        rate_s.ws.conditional_formatting.add(f"K2:K{n_r}", CellIsRule(operator="equal", formula=['"CHECK"'], font=Font(color="C00000", bold=True)))

    # ── Trips ────────────────────────────────────────────────────────────────
    trip_s.groups(1, [(1, 8, "TRIP", "trip"), (9, 9, "MONEY IN", "in"), (10, 16, "MONEY OUT", "out"),
                      (17, 17, "RESULT", "result"), (18, 21, "INFO", "info")])
    trip_s.header(2, ["Trip ID", "Completed Date", "Truck ID", "Registration", "Customer", "Route", "Container No", "KM",
                      "Hire (₹)", "Trip Expenses (₹)", "Diesel (₹)", "AdBlue (₹)", "EMI (₹)", "Tyres (₹)",
                      "Maintenance (₹)", "Documents (₹)", "Profit after all costs (₹)", "Status", "Notes", "KM from",
                      "Journey"])
    # The list starts right under the headings; TOTAL sits below it after a
    # blank row, so sorting / filtering the list never moves the totals.
    first, last = 3, 2 + len(trips)
    tr_total = last + 2
    example = None
    active_emi = _active_emi_regs(db)
    for i, t in enumerate(trips):
        r = first + i
        tid = t["truck_id"]
        rt = rates.get(tid) or {}
        km = float(t.get("total_km") or 0)
        hire, texp = float(t["hire_amount"]), float(t["total_expense"])
        counted = not t.get("excluded_from_totals")
        notes = []
        if not counted:
            notes.append(f"Under audit review{': ' + t['flagged_remark'] if t.get('flagged_remark') else ''}")
        ign = t.get("km_ignored")
        if ign:
            notes.append(f"Its {ign['what']} ({float(ign['km']):,.0f} km) can't be right ({ign['why']}) - fix it on the booking")
        grey = None if counted else "808080"
        trip_s.put(r, 1, t.get("trip_code") or "—", bold=True, color=grey)
        trip_s.put(r, 2, _date(t.get("trip_date")), fmt=DATE, color=grey)
        trip_s.put(r, 3, tid, color=grey)
        trip_s.put(r, 4, _reg(t["registration_number"]), color=grey)
        trip_s.put(r, 5, t.get("customer_name") or "—", color=grey)
        route = f"{t.get('from_location')} → {t.get('to_location')}" if t.get("from_location") and t.get("to_location") else "—"
        trip_s.put(r, 6, route, color=grey)
        trip_s.put(r, 7, t.get("container_numbers") or "—", color=grey)
        trip_s.put(r, 8, km, fmt=KM, color=grey)
        trip_s.put(r, 9, hire, fmt=MONEY, color=grey)
        trip_s.put(r, 10, texp, fmt=MONEY, color=grey)

        m = t["money"]
        c = rt.get("cpk")
        d_rate = rt.get("diesel")
        diesel = m["diesel"] or 0.0
        dm = m.get("diesel_month")
        if dm is not None:
            # The trip's month's diesel price ÷ the truck's mileage then (not the Rates sheet's average).
            d_rate = dm["diesel_rate"]
            trip_s.put(r, 11, diesel, formula=f"=H{r}*{d_rate:.6f}" if d_rate else None, fmt=MONEY, color=grey)
        else:
            trip_s.put(r, 11, diesel, formula="=" + _lookup(f"H{r}", f"C{r}", "diesel"), fmt=MONEY, color=grey)
        missing = ["Diesel"] if d_rate is None else []
        profit = None
        if c is None or km <= 0:
            if c is None:
                notes.append(f"Profit not calculated: Cost/KM not available for {mode} mode")
        elif m["split"]:
            fm = m.get("fixed_month")
            for col, part, label in TRIP_PARTS:
                if part in FIXED_PARTS and fm is not None:
                    # A steady ₹/km for the trip's month (emi_alloc.py) — the
                    # month's own rate, not the Rates sheet's.
                    rate = fm["rate"][FIXED_PARTS[part]]
                    trip_s.put(r, col, m["split"][part] or 0.0, formula=f"=H{r}*{rate:.6f}" if rate else None, fmt=MONEY, color=grey)
                    continue
                if part == "tyre" and dm is not None and mode == "Advanced":
                    # Tyres fitted at the end of the trip's month.
                    rate = (m.get("split_rates") or {}).get("tyre")
                    trip_s.put(r, col, m["split"][part] or 0.0, formula=f"=H{r}*{rate:.6f}" if rate else None, fmt=MONEY, color=grey)
                    if rate is None:
                        missing.append(label)
                    continue
                trip_s.put(r, col, m["split"][part] or 0.0, formula="=" + _lookup(f"H{r}", f"C{r}", part), fmt=MONEY, color=grey)
                # (AdBlue not set is normal until a truck has 2 AdBlue fills — not noted.)
                if rt.get(part) is None and part != "adblue":
                    if part == "emi" and (t["registration_number"] or "").strip().upper() not in active_emi:
                        notes.append("No active EMI")
                    else:
                        missing.append(label)
            profit = m["final_profit"]
            trip_s.put(r, 17, profit, formula=f"=I{r}-J{r}-K{r}-L{r}-M{r}-N{r}-O{r}-P{r}", fmt=MONEY, bold=True, color=grey)
        elif m["final_profit"] is None:
            # Can't be judged (no diesel cost per km) — as on the page.
            notes.append("Profit not calculated: no diesel cost per km for this truck (needs 2+ fuel fills)")
        else:
            lump = m["truck_expenses"]
            profit = m["final_profit"]
            trip_s.put(r, 17, profit, formula=f"=I{r}-J{r}-K{r}-{lump:.6f}", fmt=MONEY, bold=True, color=grey)
            notes.append(f"Running costs of ₹{lump:,.2f} shown as one amount")
        if missing:
            notes.append(f"Not included yet: {', '.join(missing)}")
        trip_s.put(r, 18, "Counted" if counted else "Under review", color=grey)
        trip_s.put(r, 19, "; ".join(notes), color=grey)
        # Where the KM came from (pl_km.py): the trip's Approx KM, else its route's, else its sheet's.
        trip_s.put(r, 20, ("Route (Approx KM ignored)" if t.get("km_source") == "route" else "Trip sheet (Approx KM ignored)") if ign
                   else {"approx": "Approx KM", "route": "Route"}.get(t.get("km_source"), "Trip sheet"),
                   color="C00000" if ign else grey)
        if t.get("journey_id") is not None:
            trip_s.put(r, 21, journey_code.get(t["journey_id"], ""), color=grey)
        if not counted:
            for col in range(1, 22):
                trip_s.ws.cell(row=r, column=col).fill = _fill(FILL["review"])
        # The worked example: a counted trip with the most rates set (then the
        # most profitable) — a rate that isn't set shows as "counted as 0".
        if counted and profit is not None and rt.get("known") and d_rate is not None:
            score = (sum(rt.get(k) is not None for _, k, _ in TRIP_PARTS), km >= 100, profit)
            if example is None or score > example[0]:
                example = (score, r, profit, t, km, hire, texp, diesel, rt)

    # Totals (below the list) — counted trips only, as on the page.
    trip_s.put(tr_total, 1, "TOTAL (counted trips)", bold=True, fill=FILL["total"])
    for col in range(2, 22):
        trip_s.ws.cell(row=tr_total, column=col).fill = _fill(FILL["total"])
    counted_rows = [first + i for i, t in enumerate(trips) if not t.get("excluded_from_totals")]
    for col, fmt in ((8, KM), *((c, MONEY) for c in range(9, 18))):
        L = get_column_letter(col)
        total = sum(trip_s.value(rr, col) for rr in counted_rows)
        trip_s.put(tr_total, col, total, formula=f'=SUMIF($R${first}:$R${last},"Counted",{L}{first}:{L}{last})' if trips else None,
                   fmt=fmt, bold=True, fill=FILL["total"])
    trip_s.widths([11, 11, 11, 14, 24, 32, 26, 8, 13, 13, 12, 12, 12, 12, 13, 12, 17, 13, 55, 16, 11])
    trip_s.ws.freeze_panes = "B3"
    if trips:
        trip_s.ws.auto_filter.ref = f"A2:U{last}"
        rng = f"Q{first}:Q{last}"
        trip_s.ws.conditional_formatting.add(rng, FormulaRule(formula=[f'AND(ISNUMBER(Q{first}),Q{first}>=0)'], fill=_fill("E2EFDA"), font=Font(color="00612E", bold=True)))
        trip_s.ws.conditional_formatting.add(rng, CellIsRule(operator="lessThan", formula=["0"], fill=_fill("FDE2E1"), font=Font(color="C00000", bold=True)))

    # ── Trip Expenses ────────────────────────────────────────────────────────
    labels = [l for _, l in EXPENSE_LINES]
    exp_s.header(1, ["Trip ID", "Completed Date", "Truck ID", "Registration", *[f"{l} (₹)" for l in labels], "Lines Total (₹)",
                     "Trip Expenses on Trips sheet (₹)", "Check"])
    n_lines = len(EXPENSE_LINES)
    c_first = 5                                     # first expense-line column (after Registration)
    c_total, c_rec, c_chk = c_first + n_lines, c_first + 1 + n_lines, c_first + 2 + n_lines
    L1, Ln = get_column_letter(c_first), get_column_letter(c_first - 1 + n_lines)
    Lt, Lr = get_column_letter(c_total), get_column_letter(c_rec)
    e_first = 2
    for i, t in enumerate(trips):
        r = e_first + i
        exp_s.put(r, 1, t.get("trip_code") or "—", bold=True)
        exp_s.put(r, 2, _date(t.get("trip_date")), fmt=DATE)
        exp_s.put(r, 3, t["truck_id"])
        exp_s.put(r, 4, _reg(t.get("registration_number")) or "—")
        lines = [float((t.get("expense_lines") or {}).get(k) or 0) for k, _ in EXPENSE_LINES]
        for j, v in enumerate(lines):
            exp_s.put(r, c_first + j, v or None, fmt=MONEY)
        total = sum(lines)
        exp_s.put(r, c_total, total, formula=f"=SUM({L1}{r}:{Ln}{r})", fmt=MONEY, bold=True)
        exp_s.put(r, c_rec, float(t["total_expense"]), fmt=MONEY)
        ok = abs(total - float(t["total_expense"])) < 0.01
        exp_s.put(r, c_chk, "OK" if ok else "MISMATCH", formula=f'=IF(ABS({Lt}{r}-{Lr}{r})<0.01,"OK","MISMATCH")', bold=True)
    e_last = e_first + len(trips) - 1
    e_total = max(e_last, e_first - 1) + 2
    exp_s.put(e_total, 1, "TOTAL (all trips)", bold=True, fill=FILL["total"])
    for col in range(2, c_chk + 1):
        exp_s.ws.cell(row=e_total, column=col).fill = _fill(FILL["total"])
    for col in range(c_first, c_rec + 1):
        L = get_column_letter(col)
        exp_s.put(e_total, col, sum(exp_s.value(rr, col) for rr in range(e_first, e_last + 1)),
                  formula=f"=SUM({L}{e_first}:{L}{e_last})" if trips else None, fmt=MONEY, bold=True, fill=FILL["total"])
    exp_s.widths([11, 11, 11, 14, *[13] * n_lines, 14, 17, 11])
    exp_s.ws.freeze_panes = "E2"                    # Trip ID … Registration stay visible
    if trips:
        exp_s.ws.auto_filter.ref = f"A1:{get_column_letter(c_chk)}{e_last}"
        chk = f"{get_column_letter(c_chk)}{e_first}:{get_column_letter(c_chk)}{e_last}"
        exp_s.ws.conditional_formatting.add(chk, CellIsRule(operator="equal", formula=['"OK"'], font=Font(color="00873C", bold=True)))
        exp_s.ws.conditional_formatting.add(chk, CellIsRule(operator="equal", formula=['"MISMATCH"'], fill=_fill("FDE2E1"), font=Font(color="C00000", bold=True)))

    # ── Empty Running ────────────────────────────────────────────────────────
    # The km each sheet ran beyond its trips' loaded km (pl_km.py), costed at
    # the truck's per-km rates: no hire, no trip expenses.
    empties = res["empties"]
    if q:
        empties = [x for x in empties if pl_compute._matches(q, x["trip_code"], " ".join(x["trips"]), x["truck_id"],
                                                             x["registration_number"], x["from"], x["to"])]
    empty_s.header(1, ["Sheet of", "Completed Date", "Truck ID", "Registration", "Trips on the sheet", "Route",
                       "Sheet KM", "Trips' KM (Approx KM)", "Empty KM", "Diesel (₹)", "Other running costs (₹)",
                       "Empty running cost (₹)", "Status", "Journey"])
    # One line per leg, as the page shows it: a sheet's empty run split by where
    # it was run (pl_km.split_legs). Sheet KM / Trips' KM sit on its first line only.
    x_first = 2
    lines = [(x, p, j) for x in empties for j, p in enumerate(pl_km.split_legs(x))]
    for i, (x, p, j) in enumerate(lines):
        r = x_first + i
        ok = not x.get("excluded_from_totals")
        grey = None if ok else "808080"
        split = len(x.get("legs") or []) > 1 and x.get("kind") != "between"
        between = x.get("kind") == "between"
        empty_s.put(r, 1, f"Before {x['trips'][1]}" if between else x["trip_code"], bold=True, color=grey)
        empty_s.put(r, 2, _date(x.get("trip_date")), fmt=DATE, color=grey)
        empty_s.put(r, 3, x["truck_id"], color=grey)
        empty_s.put(r, 4, _reg(x["registration_number"]), color=grey)
        empty_s.put(r, 5, f"Between sheets: {x['trips'][0]} → {x['trips'][1]}" if between else ", ".join(x["trips"]), color=grey)
        empty_s.put(r, 6, f"{x['from'] or '?'} → {x['to'] or '?'}" if between
                    else pl_km.leg_text(p["leg"]) if p["leg"] else f"{x['to'] or '?'} → back / next pickup", color=grey)
        if j == 0:
            empty_s.put(r, 7, float(x["sheet_km"]), fmt=KM, color=grey)
            empty_s.put(r, 8, float(x["loaded_km"]), fmt=KM, color=grey)
        # A leg's km is its share of the sheet's (G - H on the sheet's first line).
        empty_s.put(r, 9, float(p["km"]), formula=None if split else f"=G{r}-H{r}", fmt=KM, color=grey)
        empty_s.put(r, 10, p["diesel"] or 0.0, fmt=MONEY, color=grey)
        empty_s.put(r, 11, p["truck_expenses"] or 0.0, fmt=MONEY, color=grey)
        cost = -p["final_profit"] if p["final_profit"] is not None else None
        empty_s.put(r, 12, cost, formula=f"=J{r}+K{r}" if cost is not None else None, fmt=MONEY, bold=True, color=grey)
        empty_s.put(r, 13, ("Counted" if cost is not None else "No rates") if ok else "Under review", color=grey)
        if x.get("journey_id") is not None:
            empty_s.put(r, 14, journey_code.get(x["journey_id"], ""), color=grey)
    x_last = x_first + len(lines) - 1
    x_total = max(x_last, x_first - 1) + 2
    empty_s.put(x_total, 1, "TOTAL (counted)", bold=True, fill=FILL["total"])
    for col in range(2, 15):
        empty_s.ws.cell(row=x_total, column=col).fill = _fill(FILL["total"])
    for col, fmt in ((9, KM), (10, MONEY), (11, MONEY), (12, MONEY)):
        L = get_column_letter(col)
        rows_ok = [x_first + i for i, (x, p, _) in enumerate(lines) if not x.get("excluded_from_totals")
                   and p["final_profit"] is not None]
        empty_s.put(x_total, col, sum(empty_s.value(rr, col) for rr in rows_ok),
                    formula=f'=SUMIF($M${x_first}:$M${x_last},"Counted",{L}{x_first}:{L}{x_last})' if lines else None,
                    fmt=fmt, bold=True, fill=FILL["total"])
    empty_s.widths([14, 11, 11, 14, 30, 40, 10, 12, 10, 12, 14, 15, 12, 11])
    empty_s.ws.freeze_panes = "B2"
    if lines:
        empty_s.ws.auto_filter.ref = f"A1:N{x_last}"

    # ── Journeys ─────────────────────────────────────────────────────────────
    # Each Import trip with its Return Loads and its own sheets' empty km
    # (pl_journeys.py): the Trips sheet's lines with this Journey, plus the
    # Empty Running lines with it. Same money, one line per journey.
    journey_s.header(1, ["Journey", "Completed Date", "Truck ID", "Registration", "Trips", "Route", "Loaded KM",
                         "Empty KM", "Total KM", "Hire (₹)", "Trip Expenses (₹)", "Trips' running costs (₹)",
                         "Empty running cost (₹)", "Profit after all costs (₹)", "Status", "Notes"])
    j_first = 2
    trip_row = {t["trip_id"]: first + i for i, t in enumerate(trips)}
    by_id = {t["trip_id"]: t for t in trips}
    for i, j in enumerate(journeys):
        r = j_first + i
        code = j["trip_code"]
        ok = not j.get("excluded_from_totals")
        grey = None if ok else "808080"
        mine = [by_id[x] for x in j["trip_ids"] if x in by_id]
        route = "; ".join(f"{t.get('from_location') or '?'} → {t.get('to_location') or '?'}" for t in mine)
        journey_s.put(r, 1, code, bold=True, color=grey)
        journey_s.put(r, 2, _date(j.get("trip_date")), fmt=DATE, color=grey)
        journey_s.put(r, 3, j["truck_id"], color=grey)
        journey_s.put(r, 4, _reg(j.get("registration_number")), color=grey)
        journey_s.put(r, 5, ", ".join(j["trip_codes"]), color=grey)
        journey_s.put(r, 6, route or "—", color=grey)
        journey_s.put(r, 7, float(j["loaded_km"]), fmt=KM, color=grey)
        journey_s.put(r, 8, float(j["empty_km"]), formula=f"=I{r}-G{r}", fmt=KM, color=grey)
        journey_s.put(r, 9, float(j["km"]), fmt=KM, color=grey)
        jm = j["money"]
        sumif = lambda sheet, col, last_row, start=first: (f"SUMIF({sheet}!$U${start}:$U${last_row},$A{r},{sheet}!{col}${start}:{col}${last_row})"
                                                          if sheet == "Trips" else
                                                          f"SUMIF('Empty Running'!$N${x_first}:$N${x_last},$A{r},'Empty Running'!{col}${x_first}:{col}${x_last})")
        journey_s.put(r, 10, float(j["hire"]), formula=f"={sumif('Trips', 'I', last)}" if trips else None, fmt=MONEY, color=grey)
        journey_s.put(r, 11, float(j["trip_expenses"]), formula=f"={sumif('Trips', 'J', last)}" if trips else None, fmt=MONEY, color=grey)
        notes = []
        if jm["final_profit"] is None:
            journey_s.put(r, 15, "Can't be judged" if ok else "Under review", color=grey)
            notes.append("A trip in it can't be judged (no km on its sheet, or no rates) - see the Trips sheet")
        else:
            run_cost = sum(-float(x["money"]["final_profit"] or 0) for x in res["empties"] if x.get("journey_id") == j["trip_id"])
            trips_cost = float(jm["trip_profit"]) - float(jm["final_profit"]) - run_cost
            # The trips' running costs are the Trips sheet's Diesel … Documents on its lines
            # (a Return Load with no km of its own has none: its run is in the empty km).
            sheet_cost = sum(trip_s.value(trip_row[x], c) for x in j["trip_ids"] if x in trip_row for c in range(11, 17))
            exact = abs(sheet_cost - trips_cost) < 0.01
            journey_s.put(r, 12, trips_cost, formula=("=" + "+".join(sumif("Trips", get_column_letter(c), last) for c in range(11, 17)))
                          if exact and trips else None, fmt=MONEY, color=grey)
            journey_s.put(r, 13, run_cost, formula=f"={sumif('Empty', 'L', x_last)}" if lines else None, fmt=MONEY, color=grey)
            journey_s.put(r, 14, float(jm["final_profit"]), formula=f"=J{r}-K{r}-L{r}-M{r}", fmt=MONEY, bold=True, color=grey)
            journey_s.put(r, 15, "Counted" if ok else "Under review", color=grey)
        if j.get("zero_km"):
            notes.append(f"{', '.join(j['zero_km'])}: no km of its own - its run is on {code}'s trip sheet (in the Empty KM)")
        if j.get("outside"):
            notes.append(f"{', '.join(j['outside'])} completed in another period - counted there")
        if not j["return_loads"]:
            notes.append("No Return Load: the Empty KM are the way back")
        journey_s.put(r, 16, "; ".join(notes), color=grey)
        if not ok:
            for col in range(1, 17):
                journey_s.ws.cell(row=r, column=col).fill = _fill(FILL["review"])
    j_last = j_first + len(journeys) - 1
    j_total = max(j_last, j_first - 1) + 2
    journey_s.put(j_total, 1, "TOTAL (counted journeys)", bold=True, fill=FILL["total"])
    for col in range(2, 17):
        journey_s.ws.cell(row=j_total, column=col).fill = _fill(FILL["total"])
    j_ok = [j_first + i for i, j in enumerate(journeys) if not j.get("excluded_from_totals") and j["money"]["final_profit"] is not None]
    for col, fmt in ((7, KM), (8, KM), (9, KM), (10, MONEY), (11, MONEY), (12, MONEY), (13, MONEY), (14, MONEY)):
        L = get_column_letter(col)
        journey_s.put(j_total, col, sum(journey_s.value(rr, col) for rr in j_ok),
                      formula=f'=SUMIF($O${j_first}:$O${j_last},"Counted",{L}{j_first}:{L}{j_last})' if journeys else None,
                      fmt=fmt, bold=True, fill=FILL["total"])
    if not journeys:
        journey_s.put(j_first, 1, "No Import trips in this report.", color="808080")
    journey_s.widths([11, 11, 11, 14, 24, 48, 10, 10, 10, 13, 13, 14, 14, 17, 13, 60])
    journey_s.ws.freeze_panes = "B2"
    if journeys:
        journey_s.ws.auto_filter.ref = f"A1:P{j_last}"
        rng = f"N{j_first}:N{j_last}"
        journey_s.ws.conditional_formatting.add(rng, FormulaRule(formula=[f'AND(ISNUMBER(N{j_first}),N{j_first}>=0)'], fill=_fill("E2EFDA"), font=Font(color="00612E", bold=True)))
        journey_s.ws.conditional_formatting.add(rng, CellIsRule(operator="lessThan", formula=["0"], fill=_fill("FDE2E1"), font=Font(color="C00000", bold=True)))

    # ── Trucks ───────────────────────────────────────────────────────────────
    n_docs = len(DOCS)
    truck_s.groups(1, [(1, 5, "TRUCK", "trip"), (6, 6, "MONEY IN", "in"), (7, 13, "MONEY OUT", "out"),
                       (14, 14, "RESULT", "result"), (15, 15, "EMI", "info"),
                       (16, 15 + n_docs, "DOCUMENTS — BREAKDOWN", "docs"),
                       (16 + n_docs, 16 + n_docs, "INFO", "info"),
                       (17 + n_docs, 22 + n_docs, "KM AND DIESEL CHECK", "trip")])
    truck_s.header(2, ["Truck ID", "Registration", "Status", "Trips", "KM", "Hire (₹)", "Trip Expenses (₹)",
                       "Diesel (₹)", "AdBlue (₹)", "Tyres (₹)", "Maintenance bills (₹)", "EMI counted (₹)", "Documents (₹)",
                       "Profit after all costs (₹)", "EMI full instalments (₹)", *[f"{l} (₹)" for _, l in DOCS], "Notes",
                       "Loaded KM (trips' own)", "Empty KM on the sheets", "KM between sheets", "Without a load (%)",
                       "Diesel bought (₹)", "Bought vs estimate (%)"])
    K0 = 17 + n_docs                                 # first KM / diesel check column
    D1, Dn = get_column_letter(16), get_column_letter(15 + n_docs)
    t_first, t_last = 3, 2 + len(trucks)
    t_total = t_last + 2
    for i, e in enumerate(trucks):
        r = t_first + i
        tid = e["truck_id"]
        rt = rates.get(tid) or {}
        km = float(e.get("total_km") or 0)
        hire, texp = float(e["total_hire_amount"]), float(e["trip_expenses"])
        maint, emi = float(e["maintenance_expenses"]), float(e["emi_share"])
        docs = {k: float((e.get("document_breakdown") or {}).get(k) or 0) for k, _ in DOCS}
        m = e["money"]
        diesel, tyres, adblue = m["diesel"] or 0.0, m["tyres"] or 0.0, m["adblue"] or 0.0
        doc_total = sum(docs.values())
        notes = []
        if rt.get("diesel") is None:
            notes.append("No diesel rate (counted as 0)")
        if rt.get("tyre") is None:
            notes.append("No tyre rate (counted as 0)")
        if int(e.get("flagged_trip_count") or 0):
            notes.append(f"{e['flagged_trip_count']} trip(s) under audit review — not counted")
        kp = m.get("km_parts") or {}
        fc = m.get("fuel_check") or {}
        if fc.get("off"):
            notes.append(f"Diesel bought is {fc['diff_pct']:+.1f}% off the estimate from its km - check the fuel entries, "
                         "the mileage or the trip sheets' km")
        # Less than the full EMI counted: how much isn't, and why (as on the page).
        emi_full = sum(float(d.get("full_for_period") or 0) for d in e.get("emi_details") or [])
        for d in e.get("emi_details") or []:
            for g in d.get("uncounted") or []:
                notes.append(f"EMI ₹{g['amount']:,.2f} for {_span(g['from'], g['to'])} not charged here (nothing missing) — {GAP_WHY[g['reason']]}")
        truck_s.put(r, 1, tid, bold=True)
        truck_s.put(r, 2, _reg(e.get("registration_number")))
        truck_s.put(r, 3, e.get("disposal") or "Active")
        truck_s.put(r, 4, int(e.get("trip_count") or 0))
        truck_s.put(r, 5, km, fmt=KM)
        truck_s.put(r, 6, hire, fmt=MONEY)
        truck_s.put(r, 7, texp, fmt=MONEY)
        month_rates = mode in ("Basic", "Advanced") and km > 0
        truck_s.put(r, 8, diesel, fmt=MONEY, formula=(f"=E{r}*{m['diesel_rate']:.6f}" if m.get("diesel_rate") else None)
                    if month_rates else "=" + _lookup(f"E{r}", f"A{r}", "diesel"))
        truck_s.put(r, 9, adblue, formula="=" + _lookup(f"E{r}", f"A{r}", "adblue"), fmt=MONEY)
        truck_s.put(r, 10, tyres, fmt=MONEY, formula=(f"=E{r}*{m['tyre_rate']:.6f}" if m.get("tyre_rate") else None)
                    if month_rates and mode == "Advanced" else "=" + _lookup(f"E{r}", f"A{r}", "tyre"))
        truck_s.put(r, 11, maint, fmt=MONEY)
        truck_s.put(r, 12, emi, fmt=MONEY)
        truck_s.put(r, 13, doc_total, formula=f"=SUM({D1}{r}:{Dn}{r})", fmt=MONEY)
        truck_s.put(r, 14, m["net"],
                    formula=f"=F{r}-G{r}-H{r}-I{r}-J{r}-K{r}-L{r}-M{r}", fmt=MONEY, bold=True)
        truck_s.put(r, 15, emi_full or None, fmt=MONEY)
        for j, (k, _) in enumerate(DOCS):
            truck_s.put(r, 16 + j, docs[k] or None, fmt=MONEY)
        truck_s.put(r, 16 + n_docs, "; ".join(notes))
        truck_s.put(r, K0, float(kp.get("loaded") or 0), fmt=KM)
        truck_s.put(r, K0 + 1, float(kp.get("empty") or 0), fmt=KM)
        truck_s.put(r, K0 + 2, float(kp.get("between") or 0), fmt=KM)
        E1, E2 = get_column_letter(K0 + 1), get_column_letter(K0 + 2)
        truck_s.put(r, K0 + 3, kp.get("empty_pct"), formula=f"=IF(E{r}>0,({E1}{r}+{E2}{r})/E{r}*100,\"\")" if km > 0 else None,
                    fmt="0.0")
        truck_s.put(r, K0 + 4, float(fc.get("bought") or 0) or None, fmt=MONEY)
        truck_s.put(r, K0 + 5, fc.get("diff_pct"), fmt="+0.0;-0.0;0.0",
                    color="C00000" if fc.get("off") else None, bold=bool(fc.get("off")))
    truck_s.put(t_total, 1, "TOTAL", bold=True, fill=FILL["total"])
    for col in range(2, K0 + 6):
        truck_s.ws.cell(row=t_total, column=col).fill = _fill(FILL["total"])
    for col in [4, 5, *range(6, 16 + n_docs), K0, K0 + 1, K0 + 2, K0 + 4]:
        L = get_column_letter(col)
        fmt = None if col == 4 else KM if col in (5, K0, K0 + 1, K0 + 2) else MONEY
        truck_s.put(t_total, col, sum(truck_s.value(rr, col) for rr in range(t_first, t_last + 1) if (rr, col) in truck_s.values),
                    formula=f"=SUM({L}{t_first}:{L}{t_last})" if trucks else None, fmt=fmt, bold=True, fill=FILL["total"])
    E1, E2 = get_column_letter(K0 + 1), get_column_letter(K0 + 2)
    km_all = truck_s.value(t_total, 5)
    truck_s.put(t_total, K0 + 3, (truck_s.value(t_total, K0 + 1) + truck_s.value(t_total, K0 + 2)) / km_all * 100 if km_all else None,
                formula=f"=IF(E{t_total}>0,({E1}{t_total}+{E2}{t_total})/E{t_total}*100,\"\")" if trucks else None,
                fmt="0.0", bold=True, fill=FILL["total"])
    if part_of_truck:
        truck_s.put(t_total + 2, 1, "Each truck's figures are for the whole period, including trips not matching "
                                    "the search — bills, EMI and documents can't be split by trip.", color="808080")
    truck_s.widths([11, 15, 9, 7, 9, 14, 14, 13, 12, 12, 14, 13, 12, 17, 15, *[12] * n_docs, 60, 12, 12, 12, 11, 13, 12])
    truck_s.ws.freeze_panes = "C3"
    if trucks:
        truck_s.ws.auto_filter.ref = f"A2:{get_column_letter(K0 + 5)}{t_last}"
        rng = f"N{t_first}:N{t_last}"
        truck_s.ws.conditional_formatting.add(rng, CellIsRule(operator="greaterThanOrEqual", formula=["0"], fill=_fill("E2EFDA"), font=Font(color="00612E", bold=True)))
        truck_s.ws.conditional_formatting.add(rng, CellIsRule(operator="lessThan", formula=["0"], fill=_fill("FDE2E1"), font=Font(color="C00000", bold=True)))

    # ── Summary ──────────────────────────────────────────────────────────────
    s = summary
    s.put(1, 1, PARTS[half], bold=True, size=16, color=NAVY)
    s.put(2, 1, f"{_d(start.isoformat())} to {_d(end.isoformat())}  ·  Cost mode: {mode}")
    s.put(3, 1, f"Downloaded {datetime.now(IST).strftime('%d-%m-%Y %I:%M %p')}", color="808080")
    if search:
        s.put(4, 1, f'Search: "{search}" (only matching trips are in this report)', bold=True, color="C00000")

    def tot(col):
        return trip_s.value(tr_total, col)

    n_counted = len(counted_rows)
    n_review = len(trips) - n_counted
    losses = sum(1 for rr in counted_rows if (rr, 17) in trip_s.values and trip_s.value(rr, 17) < 0)
    running = tot(13) + tot(14) + tot(15) + tot(16)
    r = 5
    big = [
        ] if not show_trips else [
        ("Trips", n_counted, f'=COUNTIF(Trips!$R${first}:$R${last},"Counted")', None),
        ("Trips under audit review (not counted)", n_review, f'=COUNTIF(Trips!$R${first}:$R${last},"Under review")', None),
        ("Hire (money in) (₹)", tot(9), f"=Trips!I{tr_total}", MONEY),
        ("Trip expenses (₹)", tot(10), f"=Trips!J{tr_total}", MONEY),
        ("Diesel (₹)", tot(11), f"=Trips!K{tr_total}", MONEY),
        ("AdBlue (₹)", tot(12), f"=Trips!L{tr_total}", MONEY),
        ("Running costs — EMI + Tyres + Maintenance + Documents (₹)", running, f"=SUM(Trips!M{tr_total}:P{tr_total})", MONEY),
        ("Profit after all costs (₹)", tot(17), f"=Trips!Q{tr_total}", MONEY),
        (f"− Empty running: km with no load, on the sheets beyond the trips' own and between sheets ({empty_s.value(x_total, 9):,.0f} km) (₹)",
         empty_s.value(x_total, 12), f"='Empty Running'!L{x_total}", MONEY),
        ("Final profit after empty running (₹)", tot(17) - empty_s.value(x_total, 12),
         f"=Trips!Q{tr_total}-'Empty Running'!L{x_total}", MONEY),
        ("Trips that made a loss", losses, f'=COUNTIFS(Trips!$Q${first}:$Q${last},"<0",Trips!$R${first}:$R${last},"Counted")', None),
        ("Journeys: Import trips with their Return Loads and way home (Journeys sheet)", len(j_ok),
         f'=COUNTIFS(Journeys!$O${j_first}:$O${j_last},"Counted",Journeys!$N${j_first}:$N${j_last},"<>")' if journeys else None, None),
        ("Journeys that made a loss", sum(1 for rr in j_ok if journey_s.value(rr, 14) < 0),
         f'=COUNTIFS(Journeys!$N${j_first}:$N${j_last},"<0",Journeys!$O${j_first}:$O${j_last},"Counted")' if journeys else None, None),
    ]
    if show_trips:
        s.put(r, 1, "TRIP PROFITABILITY — was each trip a good deal? (counted trips, steady costs per km)", bold=True, color="FFFFFF", fill=NAVY)
        s.put(r, 2, "", fill=NAVY)
        for j, (label, v, f, fmt) in enumerate(big):
            rr = r + 1 + j
            is_profit = label.startswith("Profit") or label.startswith("Final profit")
            s.put(rr, 1, label, bold=is_profit)
            s.put(rr, 2, v, formula=f if trips and f else None, fmt=fmt, bold=True,
                  color=("00612E" if (v or 0) >= 0 else "C00000") if is_profit else None)
        r = r + 1 + len(big) + 1

    def ttot(col):
        return truck_s.value(t_total, col)

    t_rows = range(t_first, t_last + 1)
    truck_lines = [
        ] if not show_trucks else [
        ("Trucks", len(trucks), None, None),
        ("Trucks with no trips (idle)", sum(1 for e in trucks if not e.get("trip_count")), None, None),
        ("Hire (money in) (₹)", ttot(6), f"=Trucks!F{t_total}", MONEY),
        ("Trip expenses (₹)", ttot(7), f"=Trucks!G{t_total}", MONEY),
        ("Diesel (₹)", ttot(8), f"=Trucks!H{t_total}", MONEY),
        ("AdBlue + Tyres (₹)", ttot(9) + ttot(10), f"=Trucks!I{t_total}+Trucks!J{t_total}", MONEY),
        ("Maintenance bills (₹)", ttot(11), f"=Trucks!K{t_total}", MONEY),
        ("EMI counted (₹)", ttot(12), f"=Trucks!L{t_total}", MONEY),
        ("Documents (₹)", ttot(13), f"=Trucks!M{t_total}", MONEY),
        ("Profit after all costs (₹)", ttot(14), f"=Trucks!N{t_total}", MONEY),
        ("Trucks that made a loss", sum(1 for rr in t_rows if truck_s.value(rr, 14) < 0),
         f'=COUNTIF(Trucks!$N${t_first}:$N${t_last},"<0")', None),
    ]
    if show_trucks:
        # Truck Profitability: the real bills, from the Trucks sheet's TOTAL row.
        s.put(r, 1, "TRUCK PROFITABILITY — what did each truck really make? (the real bills)", bold=True, color="FFFFFF", fill=NAVY)
        s.put(r, 2, "", fill=NAVY)
        for j, (label, v, f, fmt) in enumerate(truck_lines):
            rr = r + 1 + j
            is_profit = label.startswith("Profit")
            s.put(rr, 1, label, bold=is_profit)
            s.put(rr, 2, v, formula=f if trucks else None, fmt=fmt, bold=True,
                  color=("00612E" if (v or 0) >= 0 else "C00000") if is_profit else None)
        r = r + 1 + len(truck_lines) + 1

    # A half on its own names the other half's total for the same period (its own report).
    if half != "both":
        other = (("Truck Profitability for the same period — profit after all costs, the real bills (₹)", res["truck_totals"]["net"])
                 if half == "trips" else
                 ("Trip Profitability for the same period — profit after all costs, steady costs per km (₹)",
                  sum(t["money"]["final_profit"] for t in trips
                      if not t.get("excluded_from_totals") and t["money"].get("final_profit") is not None)))
        s.put(r, 1, "THE OTHER VIEW", bold=True, color="FFFFFF", fill=NAVY)
        s.put(r, 2, "", fill=NAVY)
        s.put(r + 1, 1, other[0], wrap=True)
        s.put(r + 1, 2, other[1], fmt=MONEY, bold=True)
        s.put(r + 2, 1, "Choose \"Both\" under View for one file with both, and why they differ.", color="808080")
        r += 4

    if show_trips:
        s.put(r, 1, "HOW ONE TRIP IS WORKED OUT", bold=True, color="FFFFFF", fill=NAVY)
        s.put(r, 2, "", fill=NAVY)
    if show_trips and example:
        _, er, profit, t, km, hire, texp, diesel, rt = example
        route = f"{t.get('from_location')} → {t.get('to_location')}"

        def per_km(part, label, col):
            rate = rt.get(part)
            fm = t["money"].get("fixed_month")
            if part in FIXED_PARTS and fm:
                rate = fm["rate"][FIXED_PARTS[part]]
                if rate is not None:
                    per = "its normal" if fm["mode"] == "Advanced" else "the km/day setting's"
                    month = date.fromisoformat(f"{fm['month']}-01").strftime("%b %Y")
                    whose = (f"the truck's normal maintenance (12-month average) ₹{fm['cost']['maintenance']:,.0f} a month"
                             if part == "maintenance"
                             else f"the truck's {label} for {month} ₹{fm['cost'][FIXED_PARTS[part]]:,.0f}")
                    how = f"{km:,.0f} km × ₹{rate:.2f} per km = {whose} ÷ {per} {fm['km']:,.0f} km a month"
                    return (f"− {label}  ({how})", km * rate, f"=Trips!{col}{er}", MONEY)
            how = f"{km:,.0f} km × ₹{rate:.2f} per km" if rate is not None else "no rate set — counted as 0"
            return (f"− {label}  ({how})", km * (rate or 0), f"=Trips!{col}{er}", MONEY)
        steps = [
            ("Trip", f"{t.get('trip_code')}  ·  {route}  ·  {km:,.0f} km", None, None),
            ("Hire (money in) (₹)", hire, f"=Trips!I{er}", MONEY),
            ("− Trip expenses (driver pay, toll, port pass, …)", texp, f"=Trips!J{er}", MONEY),
            (f"− Diesel  ({km:,.0f} km × ₹{t['money']['diesel_rate']:.2f} per km"
             + (f" = ₹{t['money']['diesel_month']['diesel_price']:.2f} a litre ÷ {t['money']['diesel_month']['mileage']:.2f} km/L"
                if t["money"].get("diesel_month") else "") + ")", diesel, f"=Trips!K{er}", MONEY),
            per_km("adblue", "AdBlue", "L"),
            per_km("emi", "EMI", "M"),
            per_km("tyre", "Tyres", "N"),
            per_km("maintenance", "Maintenance", "O"),
            per_km("compliance", "Documents", "P"),
            ("Profit after all costs (₹)", profit, f"=Trips!Q{er}", MONEY),
        ]
        for j, (label, v, f, fmt) in enumerate(steps):
            rr = r + 1 + j
            last_step = j == len(steps) - 1   # (a label starting "=" would become a formula)
            s.put(rr, 1, label, bold=last_step or j == 0)
            s.put(rr, 2, v, formula=f, fmt=fmt, bold=last_step)
            if last_step:
                s.ws.cell(row=rr, column=1).border = Border(top=THIN)
                s.ws.cell(row=rr, column=2).border = Border(top=THIN)
        r = r + 1 + len(steps)
    elif show_trips:
        s.put(r + 1, 1, "No counted trip in this period has its truck's rates set, so there's no example to show.")
        r += 2

    # Why the Trips and Trucks sheets end on different profits (no search only; the full report only).
    why = res["truck_totals"].get("why_differ") if half == "both" else None
    if why:
        r += 1
        s.put(r, 1, "WHY THE TRIPS AND TRUCKS SHEETS DIFFER", bold=True, color="FFFFFF", fill=NAVY)
        s.put(r, 2, "", fill=NAVY)
        idle = why["idle_trucks"]
        lines = [
            ("Trips: profit after all costs, at steady costs per km (₹)", why["trips_final"]),
            ("+ Empty running — the km the sheets ran beyond the trips' own, at the same rates (₹)", why["empty_running"]),
            ("+ Km between sheets — run between one trip sheet's End KM and the next one's Start KM, "
             "on no sheet, at the same rates (Empty run rows on the Trips side) (₹)", why.get("between_sheets", 0)),
            ("+ EMI — trips' steady share minus the instalments really due "
             f"(negative: EMI for idle days and quiet months{f'; {idle} truck(s) had no trips' if idle else ''}) (₹)", why["emi"]),
            ("+ Maintenance — trips' normal share minus this period's real bills "
             "(negative: repairs above normal) (₹)", why["maintenance"]),
            ("+ Documents — trips' steady share minus this period's real share (₹)", why["documents"]),
            (f"+ Trips not judged on their own — {why.get('unjudged_return_loads', 0)} Return Load(s) with no km, "
             "judged inside their journey (Journeys sheet), and trips with no km on the sheet or no rates "
             "(their hire less expenses) (₹)", why.get("unjudged", 0)),
            ("+ Other (₹)", why["other"]),
            ("= Trucks: net profit (₹)", res["truck_totals"]["net"]),
        ]
        for j, (label, v) in enumerate(lines):
            rr = r + 1 + j
            last_line = j == len(lines) - 1
            s.put(rr, 1, label, bold=last_line or j == 0, wrap=True)
            s.put(rr, 2, v, fmt=MONEY, bold=last_line or j == 0)
            if last_line:
                s.ws.cell(row=rr, column=1).border = Border(top=THIN)
                s.ws.cell(row=rr, column=2).border = Border(top=THIN)
        r = r + 1 + len(lines)

    # Worth knowing: a period that isn't over, and what in the data holds the figures back.
    today = date.today()
    worth = []
    if end > today >= start:
        days_all, days_so_far = (end - start).days + 1, (today - start).days + 1
        worth.append(f"The period isn't over: {days_so_far} of {days_all} days so far. On Trucks, EMI and other costs count "
                     f"only up to today ({_d(today.isoformat())}) — the EMI sheet shows what's left and why.")
    dh = res.get("data_health") or {}
    if dh.get("no_km_trips"):
        worth.append(f"{dh['no_km_trips']} trip(s) have no km on their trip sheet, so they can't be judged on Trips "
                     "(Trucks still counts their hire). Add the km on the trip sheets.")
    if dh.get("sheet_km_trips"):
        worth.append(f"{dh['sheet_km_trips']} trip(s) have no Approx KM and no km on their customer route, so they're "
                     "charged their trip sheet's km (Notes say which). Fill in the routes' Approx Distance.")
    if dh.get("short_sheets"):
        worth.append(f"{dh['short_sheets']} trip sheet(s) ran fewer km than their trips' Approx KM, so no empty running is "
                     "counted for them. Check their Start / End KM or the Approx KM.")
    if dh.get("sheet_gaps"):
        big = dh["sheet_gap_list"][0]
        worth.append(f"{dh['sheet_gaps']} gap(s) of over {dh['sheet_gap_min_km']:,.0f} km between one trip sheet's End KM and the "
                     f"truck's next Start KM - {dh['sheet_gap_km']:,.0f} km in all - are on no sheet: they are Empty run rows on the "
                     f"Empty Running sheet, charged to the trip after them (up to {dh.get('sheet_gap_max_km', 1500):,.0f} km each) (largest: {big['truck_id']}, {big['from_trip']} -> {big['to_trip']}, {big['km']:,.0f} km). "
                     "Check those sheets' Start / End KM.")
    if dh.get("km_ignored"):
        big = ", ".join(f"{x['trip_code']} ({x['km']:,.0f} km)" for x in dh["km_ignored_list"])
        worth.append(f"{dh['km_ignored']} trip(s) have an Approx KM that can't be right (over 3,000 km, or over 3 x what the "
                     f"trip sheet ran - often the hire typed into Approx KM), so they're charged the sheet's km instead "
                     f"(largest: {big}). Fix the Approx KM on the bookings.")
    if dh.get("fuel_off_trucks"):
        lst = ", ".join(f"{x['truck_id']} ({x['diff_pct']:+.1f}%)" for x in dh["fuel_off_list"] if x.get("diff_pct") is not None)
        worth.append(f"{dh['fuel_off_trucks']} truck(s) bought more than {dh['fuel_off_pct']}% more or less diesel than "
                     f"estimated from their km ({lst}). Check the fuel entries, the mileage or the trip sheets' km.")
    if dh.get("no_diesel_trips"):
        worth.append(f"{dh['no_diesel_trips']} trip(s) on {dh['no_diesel_trucks']} truck(s) can't be judged: no diesel cost per km "
                     "(the truck needs at least 2 fuel fills).")
    if dh.get("documents_without_cost"):
        worth.append(f"{dh['documents_without_cost']} document(s) have an expiry date but no cost entered, so they count as ₹0 "
                     "(Compliance & Renewals).")
    if worth:
        r += 1
        s.put(r, 1, "WORTH KNOWING", bold=True, color="FFFFFF", fill="C55A11")
        s.put(r, 2, "", fill="C55A11")
        for j, text in enumerate(worth):
            s.put(r + 1 + j, 1, f"{j + 1}.", bold=True)
            s.put(r + 1 + j, 2, text, wrap=True)
        r = r + 1 + len(worth)

    r += 1
    s.put(r, 1, "WHAT'S IN THIS FILE", bold=True, color="FFFFFF", fill=NAVY)
    s.put(r, 2, "", fill=NAVY)
    guide = [
        ("Trips", "One row per trip. Read it left to right: Hire − every cost = Profit."),
        ("Period", "A trip counts in the period it was completed, whenever its sheet was entered."),
        ("Sorting", "Every sheet can be sorted and filtered — amounts are plain numbers in ₹ (see each heading) "
                    "and each TOTAL row sits below its list, so sorting never moves it."),
        ("AdBlue", "Like diesel: the truck's AdBlue km per litre (from Truck's AdBlue History) and its "
                   "manufacturer's AdBlue price. ₹0 until a truck has at least 2 AdBlue fills."),
        ("Trip Expenses", "Every expense line of each trip sheet. Check says OK when they add up."),
        ("KM", "A trip's KM is its own loaded distance: its Approx KM, else its customer route's Approx Distance, "
               "else its trip sheet's km."),
        ("Empty Running", "What each trip sheet ran beyond its trips' KM (back to base, to the next pickup): "
                          "costed at the truck's per-km rates and taken off the trips' profit."),
        ("Journeys", "Each Import trip with the Return Loads linked after it and the empty km of its own trip sheets "
                     "(to each pickup and the way home), as one line - as Trip Profitability shows it. Its money is the "
                     "Trips sheet's lines with that Journey plus the Empty Running lines with it."),
        ("Trucks", "One row per truck for the whole period. Its KM are the odometer's: the km on its trip sheets plus "
                   "the km between them (one sheet's End KM to the next one's Start KM; Notes say how many). "
                   "Then the real bills — maintenance on the date the work was done, "
                   "one EMI instalment per month (a month cut by the dates, today, a loan's start/end or a sale is split "
                   "by days; Notes say what's left for other days and why), documents spread over the days they're valid."),
        ("Maintenance", "Every approved repair bill in the period, per truck — they add up to the Trucks sheet's maintenance."),
        ("EMI", "Every loan per truck: the full instalments for the months in the period, what's charged in this report, and why any part is left for other days (nothing is missing)."),
        ("Rates", "Each truck's average cost per km for the period (diesel and the steady EMI / maintenance / documents "
                  "rates vary by month, so each trip's own cell uses its month's rate)."),
        ("Tip", "Click any amount to see how it's worked out (it's a formula)."),
        ("Good to know", "Trips are judged at steady costs per km: maintenance at the truck's normal monthly bills, and EMI "
                         "and documents at that month's cost ÷ the truck's normal km a month. Trucks use the real bills and one "
                         "EMI instalment per month — so the two sheets' totals differ (EMI on idle days, repairs above normal), "
                         "and both are right. 'Why the sheets differ' above shows by how much."),
        ("Grey rows", "Trips under audit review — listed, but not counted until the review is done."),
    ]
    for j, (a, b) in enumerate(guide):
        s.put(r + 1 + j, 1, a, bold=True)
        s.put(r + 1 + j, 2, b, wrap=True)
    s.widths([58, 90])

    # ── Maintenance: every bill behind the Trucks sheet's maintenance ──────────
    maint_s = Sheet(wb, "Maintenance")
    maint_s.header(1, ["Truck ID", "Registration", "Date", "Maintenance Type", "Repairs", "Description", "Cost (₹)"])
    mr = 2
    for e in trucks:
        for m in e.get("maintenance_rows") or []:
            maint_s.put(mr, 1, e["truck_id"], bold=True)
            maint_s.put(mr, 2, _reg(e.get("registration_number")))
            maint_s.put(mr, 3, _date(m.get("date")), fmt=DATE)
            maint_s.put(mr, 4, m.get("maintenance_type") or "—")
            maint_s.put(mr, 5, m.get("repair_type") or "—")
            maint_s.put(mr, 6, m.get("description") or "", wrap=True)
            maint_s.put(mr, 7, float(m.get("cost") or 0), fmt=MONEY)
            mr += 1
    if mr == 2:
        maint_s.put(2, 1, "No maintenance bills in this period.", color="808080")
    else:
        m_total = mr + 1
        maint_s.put(m_total, 1, "TOTAL", bold=True, fill=FILL["total"])
        for col in range(2, 8):
            maint_s.ws.cell(row=m_total, column=col).fill = _fill(FILL["total"])
        maint_s.put(m_total, 7, sum(maint_s.value(rr, 7) for rr in range(2, mr)), formula=f"=SUM(G2:G{mr - 1})",
                    fmt=MONEY, bold=True, fill=FILL["total"])
        maint_s.ws.auto_filter.ref = f"A1:G{mr - 1}"
    maint_s.widths([11, 15, 12, 18, 30, 50, 14])
    maint_s.ws.freeze_panes = "C2"

    # ── EMI: every loan behind the Trucks sheet's EMI ───────────────────────────
    emi_s = Sheet(wb, "EMI")
    emi_s.header(1, ["Truck ID", "Registration", "Loan", "Bank", "Monthly EMI (₹)", "Full instalments (₹)",
                     "Charged in this report (₹)", "For days outside this report (₹)", "Why not charged here"])
    er_ = 2
    for e in trucks:
        for d in e.get("emi_details") or []:
            full, counted = float(d.get("full_for_period") or 0), float(d.get("share_for_period") or 0)
            why = "; ".join(f"₹{g['amount']:,.2f} for {_span(g['from'], g['to'])}: {GAP_WHY[g['reason']]}"
                            for g in d.get("uncounted") or [])
            emi_s.put(er_, 1, e["truck_id"], bold=True)
            emi_s.put(er_, 2, _reg(e.get("registration_number")))
            emi_s.put(er_, 3, d.get("emi_name") or "—")
            emi_s.put(er_, 4, d.get("bank_name") or "—")
            emi_s.put(er_, 5, float(d.get("monthly_emi") or 0), fmt=MONEY)
            emi_s.put(er_, 6, full, fmt=MONEY)
            emi_s.put(er_, 7, counted, fmt=MONEY)
            emi_s.put(er_, 8, full - counted, formula=f"=F{er_}-G{er_}", fmt=MONEY)
            emi_s.put(er_, 9, why or "—", wrap=True)
            er_ += 1
    if er_ == 2:
        emi_s.put(2, 1, "No loans for these trucks in this period.", color="808080")
    else:
        e_total = er_ + 1
        emi_s.put(e_total, 1, "TOTAL", bold=True, fill=FILL["total"])
        for col in range(2, 10):
            emi_s.ws.cell(row=e_total, column=col).fill = _fill(FILL["total"])
        for col in (6, 7, 8):
            L = get_column_letter(col)
            emi_s.put(e_total, col, sum(emi_s.value(rr, col) for rr in range(2, er_)), formula=f"=SUM({L}2:{L}{er_ - 1})",
                      fmt=MONEY, bold=True, fill=FILL["total"])
        emi_s.ws.auto_filter.ref = f"A1:I{er_ - 1}"
    emi_s.widths([11, 15, 26, 20, 15, 17, 14, 15, 70])
    emi_s.ws.freeze_panes = "C2"

    for sh in (trip_s, exp_s, empty_s, journey_s, truck_s, rate_s, maint_s, emi_s):
        sh.ws.sheet_view.zoomScale = 90
    dropped = {"trips": (truck_s, maint_s, emi_s), "trucks": (trip_s, exp_s, empty_s, journey_s)}.get(half, ())
    for sh in dropped:
        wb.remove(sh.ws)
    wb.calculation.fullCalcOnLoad = True

    buf = BytesIO()
    wb.save(buf)
    # (A header value: typed text goes through as letters and digits only.)
    tag = re.sub(r"[^A-Za-z0-9]+", "_", search).strip("_")[:40]
    prefix = {"both": "Profitability", "trips": "Trip_Profitability", "trucks": "Truck_Profitability"}[half]
    filename = f"{prefix}_{_d(start.isoformat())}_to_{_d(end.isoformat())}_{mode}{'_' + tag if tag else ''}.xlsx"
    preview = [summary.preview("Summary")]
    if show_trips:
        preview += [trip_s.preview("Trips", first_row=2), exp_s.preview("Trip Expenses"), empty_s.preview("Empty Running"),
                    journey_s.preview("Journeys")]
    if show_trucks:
        preview.append(truck_s.preview("Trucks", first_row=2))
    preview.append(rate_s.preview("Rates"))
    if show_trucks:
        preview += [maint_s.preview("Maintenance"), emi_s.preview("EMI")]
    return buf.getvalue(), filename, preview
