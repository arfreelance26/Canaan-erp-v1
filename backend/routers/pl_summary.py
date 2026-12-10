from datetime import date as date_type
from typing import Literal, Optional
from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from sqlalchemy import func, text
from sqlalchemy.orm import Session
from sqlalchemy.exc import OperationalError
from database import get_db, engine
import models
from compliance_cost import document_periods, share_in_range
from emi_alloc import emi_gaps, loan_window

# The trip sheet's expense lines, in the order the sheet shows them. Their
# sum is total_expense (calcTripExpenses + halt pay on the trip sheet).
TRIP_EXPENSE_LINES = (
    "driver_pay", "halt_pay", "toll_charges", "port_pass_expense", "weight_sheet_expense",
    "mamol_expense", "claimable_mamol_expense", "traffic_rto_expense", "lift_on_off_expense",
    "crane_operator_expense", "parking_expense", "other_expenses",
)

# The day a trip counts on: when it was completed, not when its sheet was typed
# in (a September trip entered on 1 October belongs to September). The entry
# date only stands in for a sheet with no completed date recorded.
TRIP_DAY = func.coalesce(
    models.TripSheet.trip_completed_date,
    models.TripClosure.trip_completed_date,
    models.TripSheet.trip_sheet_date,
)

# compliance_cost doc key → the P&L's document_breakdown key (unchanged for the frontend).
DOC_BREAKDOWN_KEYS = {
    "rc": "rc", "fc": "fc", "road_tax": "road_tax", "insurance": "insurance",
    "national_permit": "national_permit", "local_permit": "local_permit",
    "pollution_cert": "pollution_certificate",
}


def _net_hire(sheet, trip_meta) -> float:
    """Revenue for one trip sheet, net of any commission owed on that trip's route.

    Hire Amount (excluding Commission Amount) = TripSheet.hire_amount − the
    originating Trip's transport_commission_amount. trip_meta may be None if
    the sheet's trip couldn't be resolved (e.g. deleted trip) — treat as 0 commission.
    """
    hire = float(sheet.hire_amount or 0)
    commission = float(trip_meta.transport_commission_amount or 0) if trip_meta else 0.0
    return hire - commission


def _ensure_emi_finance_columns() -> None:
    """Add monthly_finance_cost / daily_finance_cost to emi_records if absent.

    Runs at module import time so a uvicorn --reload picks it up immediately,
    and also called defensively inside the endpoint on OperationalError.
    Each ALTER TABLE is in its own connection so a 'Duplicate column' error
    on the second column never blocks the first.
    """
    for col, defn in [
        ("monthly_finance_cost", "DECIMAL(10,2) NOT NULL DEFAULT 0"),
        ("daily_finance_cost",   "DECIMAL(10,4) NOT NULL DEFAULT 0"),
    ]:
        try:
            with engine.begin() as _conn:
                _conn.execute(text(f"ALTER TABLE emi_records ADD COLUMN {col} {defn}"))
        except Exception:
            pass


_ensure_emi_finance_columns()

router = APIRouter(prefix="/pl-summary", tags=["P&L Summary"])
# The Trip Breakdown window is also opened from Auditor Pages → Vehicle
# Record, so it has its own (wider) access rule — see main.py.
breakdown_router = APIRouter(prefix="/pl-summary", tags=["P&L Summary"])


# ── Cost calculators ──────────────────────────────────────────────────────────

def _emi_share(
    emi_amount,
    emi_start: Optional[date_type],
    emi_end: Optional[date_type],
    start: date_type,
    end: date_type,
) -> float:
    """A monthly EMI's share of [start, end]: one instalment per calendar month
    the loan runs (a 31-day month isn't 31/30 of an EMI); a month only partly
    inside counts by its own days. See emi_alloc.py."""
    from emi_alloc import emi_for_period
    return emi_for_period(emi_amount, emi_start, emi_end, start, end)


# ── Endpoint ──────────────────────────────────────────────────────────────────

@router.get("")
def get_pl_summary(
    start_date: date_type = Query(...),
    end_date: date_type = Query(...),
    truck_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """Return per-truck P&L breakdown for the given date range.

    Revenue  = sum of hire_amount from trip_sheets (TRIP_DAY in range),
               net of each trip's transport_commission_amount (see _net_hire)
    Cost     = trip_expenses + maintenance + EMI share + document amortisation share
    Net P&L  = Revenue - Cost

    Each trip_row is enriched with customer_name, trip_category, cargo_classification,
    and container_specification (joined from trips and customers tables) to support
    client-side profitability filtering.

    Costs over time (EMI, document share, maintenance) stop at today: a period
    reaching into the future (e.g. "This Year") never charges months that
    haven't happened yet.
    """
    cost_end = min(end_date, date_type.today())
    trucks_q = db.query(models.Truck).filter(models.Truck.deleted_at.is_(None))
    if truck_id:
        trucks_q = trucks_q.filter(models.Truck.truck_id == truck_id)
    trucks = trucks_q.all()

    # ── Pre-load related data ──────────────────────────────────────────────

    emi_by_reg: dict = {}
    try:
        emi_records = db.query(models.EmiRecord).all()
    except OperationalError as _exc:
        if "monthly_finance_cost" in str(_exc) or "daily_finance_cost" in str(_exc):
            db.rollback()
            _ensure_emi_finance_columns()
            emi_records = db.query(models.EmiRecord).all()
        else:
            raise
    for e in emi_records:
        # .upper() matches running_cost.py's EMI-matching normalization — without
        # it, a registration typed with different casing between EmiRecord and
        # Truck silently drops that EMI from this page's Net P&L (shows "No
        # active loan") while the Running Cost Calculator still finds it.
        reg = (e.truck_registration or "").strip().upper()
        emi_by_reg.setdefault(reg, []).append(e)

    maint_by_truck: dict = {}
    for m in (
        db.query(models.MaintenanceRecord)
        .filter(
            models.MaintenanceRecord.date >= start_date,
            models.MaintenanceRecord.date <= cost_end,
        )
        .all()
    ):
        maint_by_truck.setdefault(m.truck_id, []).append(m)

    sheets_by_vehicle: dict = {}
    trip_days: dict = {}
    for s, trip_day in (
        db.query(models.TripSheet, TRIP_DAY)
        .join(models.Trip, models.Trip.id == models.TripSheet.trip_id)
        .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.TripSheet.trip_id)
        .filter(
            TRIP_DAY >= start_date,
            TRIP_DAY <= end_date,
            models.Trip.deleted_at.is_(None),
        )
        .all()
    ):
        trip_days[s.id] = trip_day
        vid = (s.vehicle_id or "").strip()
        sheets_by_vehicle.setdefault(vid, []).append(s)

    # ── Pre-load Trip metadata for filter enrichment ───────────────────────
    # Batch-load all Trip rows for sheets in the period (avoids N+1 queries)
    all_trip_ids = {
        s.trip_id
        for sheets in sheets_by_vehicle.values()
        for s in sheets
        if s.trip_id
    }
    trips_meta: dict = {}
    if all_trip_ids:
        for t in db.query(models.Trip).filter(models.Trip.id.in_(list(all_trip_ids))).all():
            trips_meta[t.id] = t

    # Each trip's km for P&L (its Approx KM / route km) and the empty running
    # left on each sheet (pl_km.py).
    import pl_km
    km_plan = pl_km.build(db, [s for ss in sheets_by_vehicle.values() for s in ss], trips_meta)
    empties_by_sheet = {e["sheet_id"]: e for e in km_plan.empties}
    # Km between each sheet and the truck's sheet before it (trip_km.gaps_by_trip):
    # the odometer ran them, no sheet holds them - the truck counts them.
    import trip_km
    # Each gap belongs to the trip AFTER it - the empty run to that trip's pickup,
    # dated on its day (decided 2026-11-26) - with the two places it ran between.
    # Only gaps ending at one of the period's sheets are read (below, per counted
    # sheet): the trucks' gaps from every other period aren't given places.
    sheet_gap_of = {g["to_id"]: g for g in trip_km.gaps_by_trip(db, [v for v in sheets_by_vehicle if v]).values()
                    if g["to_id"] in trips_meta}
    _place_ids = {i for g in sheet_gap_of.values() for i in (g["from_id"], g["to_id"])} - set(trips_meta)
    _places = {t.id: t for t in db.query(models.Trip).filter(models.Trip.id.in_(list(_place_ids) or [0])).all()}
    import journey
    # Their sheets in one query (read below for each gap's places; one by one was ~760 queries a year).
    journey.preload_sheets(db, [t for i in {i for g in sheet_gap_of.values() for i in (g["from_id"], g["to_id"])}
                                for t in (trips_meta.get(i) or _places.get(i),)])
    for g in sheet_gap_of.values():
        a = trips_meta.get(g["from_id"]) or _places.get(g["from_id"])
        b = trips_meta.get(g["to_id"]) or _places.get(g["to_id"])
        g["from_place"] = ((a.sheet.to_location if a is not None and a.sheet is not None else None)
                           or (a.destination if a is not None else "") or "")
        g["to_place"] = ((b.sheet.from_location if b is not None and b.sheet is not None else None)
                         or (b.origin if b is not None else "") or "")
    # Diesel bought in the period (Fuel History), per truck - checked against the estimate.
    fuel_bought: dict[int, dict] = {}
    for tid, amount, litres, fills in (
        db.query(models.FuelLog.truck_id,
                 func.sum(func.coalesce(models.FuelLog.total_cost, models.FuelLog.litres * models.FuelLog.price_per_litre)),
                 func.sum(models.FuelLog.litres), func.count(models.FuelLog.id))
        .filter(models.FuelLog.date >= start_date, models.FuelLog.date <= end_date)
        .group_by(models.FuelLog.truck_id).all()
    ):
        fuel_bought[tid] = {"amount": float(amount or 0), "litres": float(litres or 0), "fills": int(fills or 0)}

    # Batch-load Customer names for those trips
    cust_ids = {t.customer_id for t in trips_meta.values() if t.customer_id}
    customers_meta: dict = {}
    if cust_ids:
        for c in db.query(models.Customer).filter(models.Customer.id.in_(list(cust_ids))).all():
            customers_meta[c.id] = c

    # ── Per-truck calculation ──────────────────────────────────────────────

    active_ids = {t.truck_id for t in trucks}
    removed_q = db.query(models.Truck).filter(
        models.Truck.deleted_at.isnot(None),
        models.Truck.truck_id.in_([v for v in sheets_by_vehicle if v and v not in active_ids] or [""]),
    )
    if truck_id:
        removed_q = removed_q.filter(models.Truck.truck_id == truck_id)
    trucks = list(trucks) + removed_q.all()

    doc_periods = document_periods(db, {t.id for t in trucks})

    results = []
    for truck in trucks:
        # A sold/deleted truck stops costing (EMI, documents, maintenance) the
        # day it left the fleet.
        t_cost_end = cost_end
        if truck.deleted_at is not None:
            t_cost_end = min(cost_end, truck.deleted_at.date())
        truck_maint = [m for m in maint_by_truck.get(truck.id, []) if m.date <= t_cost_end]

        # Document amortisation — every period each document was held (first
        # entry + renewals), spread from its start to its expiry; the part
        # inside the report's dates is charged. See compliance_cost.py.
        doc_breakdown = {key: 0.0 for key in DOC_BREAKDOWN_KEYS.values()}
        for period in doc_periods.get(truck.id, []):
            key = DOC_BREAKDOWN_KEYS[period.doc]
            doc_breakdown[key] = round(doc_breakdown[key] + share_in_range(period, start_date, t_cost_end), 2)
        total_doc_share = round(sum(doc_breakdown.values()), 2)

        # EMI share for period
        emi_total = 0.0
        emi_details = []
        for e in emi_by_reg.get((truck.registration_number or "").strip().upper(), []):
            loan_start, loan_end = loan_window(e)
            share = _emi_share(e.emi_amount, loan_start, loan_end, start_date, t_cost_end)
            # Why it may be less than the full instalments — said on the page.
            gaps = emi_gaps(e.emi_amount, loan_start, loan_end, start_date, end_date, date_type.today(),
                            truck.deleted_at.date() if truck.deleted_at is not None else None)
            if share > 0 or gaps["full"] > 0:
                emi_total += share
                monthly_fc = float(e.monthly_finance_cost or 0)
                daily_fc   = float(e.daily_finance_cost or 0)
                # Pro-rate monthly_finance_cost over the period overlap (same day-fraction logic)
                period_fc  = round(_emi_share(monthly_fc, loan_start, loan_end, start_date, t_cost_end), 2)
                emi_details.append({
                    "emi_name":             e.emi_name,
                    "bank_name":            e.bank_name or "",
                    "monthly_emi":          float(e.emi_amount or 0),
                    "share_for_period":     round(share, 2),
                    # One instalment per month the period touches, and every
                    # part not counted with its reason (emi_alloc.emi_gaps).
                    "full_for_period":      gaps["full"],
                    "uncounted":            gaps["segments"],
                    "loan_start":           loan_start.isoformat() if e.emi_start_date else None,
                    "loan_end":             loan_end.isoformat() if loan_end.year < 9999 else None,
                    "monthly_finance_cost": monthly_fc,
                    "daily_finance_cost":   daily_fc,
                    "period_finance_cost":  period_fc,
                })
        emi_total = round(emi_total, 2)

        # Maintenance cost in period
        maintenance_total = round(
            sum(float(m.cost or 0) for m in truck_maint), 2
        )

        # Trip revenue and expenses — a trip an Auditor has flagged for
        # rechecking (Booking Sheet / Trip Sheet data suspected incorrect) is
        # excluded from every money/km total below, the same way a RETURN
        # TRIP's batta is excluded from Net Payable elsewhere in the app: still
        # shown in trip_rows (with flagged_for_recheck / excluded_from_totals
        # set) so nothing looks like it silently vanished, just not trusted
        # for a total until the recheck is resolved. Nothing here is stored —
        # this is a live filter, so the trip flows straight back into every
        # total the moment it's resolved, with no separate sync step.
        truck_sheets = sheets_by_vehicle.get((truck.truck_id or "").strip(), [])
        truck_sheets_sorted = sorted(truck_sheets, key=lambda s: trip_days[s.id])

        def _is_flagged(s):
            tm = trips_meta.get(s.trip_id) if s.trip_id else None
            return bool(tm and tm.flagged_for_recheck)

        counted_sheets = [s for s in truck_sheets_sorted if not _is_flagged(s)]
        flagged_trip_count = len(truck_sheets_sorted) - len(counted_sheets)
        hire_total = round(sum(_net_hire(s, trips_meta.get(s.trip_id) if s.trip_id else None) for s in counted_sheets), 2)
        trip_expense_total = round(sum(float(s.total_expense or 0) for s in counted_sheets), 2)
        # The truck's real km: its sheets' odometer km (trips' loaded km + empty
        # running) + the km between its sheets (up to SHEET_GAP_MAX_KM each).
        sheet_km_total = round(sum(float(s.total_km or 0) for s in counted_sheets), 1)
        gap_rows, overlap_rows = [], []
        for s in counted_sheets:
            g = sheet_gap_of.get(s.trip_id)
            if g is None or abs(g["km"]) < 0.5:
                continue
            row = {**g, "trip_id": s.trip_id, "trip_date": trip_days[s.id].isoformat(), "excluded_from_totals": False}
            if g["km"] < 0:
                overlap_rows.append(row)
            elif g["km"] <= trip_km.SHEET_GAP_MAX_KM:
                gap_rows.append(row)
        gap_km = round(sum(g["km"] for g in gap_rows), 1)
        total_km = round(sheet_km_total + gap_km, 1)

        total_cost = round(trip_expense_total + maintenance_total + emi_total + total_doc_share, 2)
        net_pl = round(hire_total - total_cost, 2)

        # Per-trip detail rows — enriched with Trip metadata for client-side filtering
        trip_rows = []
        for s in truck_sheets_sorted:
            trip_meta = trips_meta.get(s.trip_id) if s.trip_id else None
            cust_name = ""
            if trip_meta and trip_meta.customer_id:
                cust = customers_meta.get(trip_meta.customer_id)
                cust_name = cust.name if cust else ""

            # Canonical enum fields from Trip; fall back to TripSheet plain-string
            # fields for trips where the enum columns were not populated.
            trip_cat = str(trip_meta.trip_category or "").strip() if trip_meta else ""
            if not trip_cat:
                trip_cat = str(s.trip_type or "").strip()

            container_spec = str(trip_meta.container_specification or "").strip() if trip_meta else ""
            if not container_spec:
                container_spec = str(s.container_type or "").strip()

            cargo_class = str(trip_meta.cargo_classification or "").strip() if trip_meta else ""
            is_flagged = bool(trip_meta and trip_meta.flagged_for_recheck)

            trip_rows.append({
                "trip_id":                  s.trip_id,
                "trip_code":                trip_meta.trip_id if trip_meta else "",   # TRP-1490
                "trip_date":                trip_days[s.id].isoformat(),
                "trip_sheet_date":          s.trip_sheet_date.isoformat() if s.trip_sheet_date else None,
                "trip_sheet_no":            s.trip_sheet_no or "",
                "booking_reference_no":     s.booking_reference_no or "",
                "from_location":            s.from_location or "",
                "to_location":              s.to_location or "",
                "hire_amount":              _net_hire(s, trip_meta),
                "total_expense":            float(s.total_expense or 0),
                # Every line that makes up total_expense (the trip sheet's own
                # sum) — Profitability's Excel lists them for audit.
                "expense_lines": {k: float(getattr(s, k) or 0) for k in TRIP_EXPENSE_LINES},
                # The km this trip is charged for: its loaded distance (Approx
                # KM, else the route's, else - "sheet" - the sheet's own km).
                # What the sheet ran beyond that is in empty_rows (pl_km.py).
                "total_km":                 km_plan.trips.get(s.trip_id, {}).get("km", float(s.total_km or 0)),
                "km_source":                km_plan.trips.get(s.trip_id, {}).get("source", "sheet"),
                # Set when the sheet ran less than planned: the trip is charged the
                # sheet's km, this is the Approx KM / route km it would have been.
                "planned_km":               km_plan.trips.get(s.trip_id, {}).get("planned_km"),
                # An Approx KM / route km not trusted (a typo: pl_km.distrust).
                "km_ignored":               km_plan.ignored.get(s.trip_id),
                "sheet_km":                 float(s.total_km or 0),
                # Under review by an Auditor (Booking Sheet / Trip Sheet data
                # suspected incorrect) — shown here for context, but its
                # hire/expense/km figures above are NOT included in this
                # truck's totals until the recheck is resolved.
                "flagged_for_recheck":      is_flagged,
                "flagged_remark":           trip_meta.flagged_remark if (trip_meta and is_flagged) else None,
                "excluded_from_totals":     is_flagged,
                # Joined from trips + customers — used for client-side profitability filters
                "customer_name":            cust_name,
                "trip_category":            trip_cat,
                "cargo_classification":     cargo_class,
                "container_specification":  container_spec,
                "container_numbers":        _container_numbers(trip_meta, s),
            })

        # Empty running on this truck's sheets: the sheet's km beyond its trips'
        # loaded km, costed on its own line (dated as the sheet).
        empty_rows = []
        for s in truck_sheets_sorted:
            e = empties_by_sheet.get(s.id)
            if e is None or (e["km"] <= 0 and not e["short"]):
                continue
            empty_rows.append({**e, "trip_date": trip_days[s.id].isoformat(), "excluded_from_totals": _is_flagged(s)})

        # Maintenance detail rows
        maint_rows = [
            {
                "date":             m.date.isoformat() if m.date else None,
                "maintenance_type": m.maintenance_type or "",
                "repair_type":      m.repair_type or "",
                "description":      m.description or "",
                "cost":             float(m.cost or 0),
            }
            for m in sorted(truck_maint, key=lambda m: m.date or date_type.min)
        ]

        results.append({
            "truck_id":            truck.truck_id,
            "registration_number": truck.registration_number,
            # "Sold" / "Deleted" for a truck no longer in the fleet (shown only
            # because it ran trips in the period), else None.
            "disposal":            (truck.disposal_type or "Deleted") if truck.deleted_at is not None else None,
            "trip_count":          len(truck_sheets_sorted),
            "flagged_trip_count":  flagged_trip_count,
            "total_hire_amount":   hire_total,
            "trip_expenses":       trip_expense_total,
            "maintenance_expenses": maintenance_total,
            "emi_share":           emi_total,
            "document_share":      total_doc_share,
            "document_breakdown":  doc_breakdown,
            "emi_details":         emi_details,
            "total_cost":          total_cost,
            "net_pl":              net_pl,
            "total_km":            total_km,
            "sheet_km":            sheet_km_total,
            "gap_km":              gap_km,
            "gap_rows":            gap_rows,
            "overlap_rows":        overlap_rows,
            "fuel_bought":         fuel_bought.get(truck.id, {"amount": 0.0, "litres": 0.0, "fills": 0}),
            "revenue_per_km":      round(hire_total / total_km, 2) if total_km > 0 else 0,
            "maintenance_count":   len(maint_rows),
            "trip_rows":           trip_rows,
            "empty_rows":          empty_rows,
            "maintenance_rows":    maint_rows,
        })

    return results


# Trip sheet expense lines, in the order Trip Sheet shows them. They add up to
# the sheet's Total Expense (calcTripExpenses + company halt pay on the frontend).
_TRIP_EXPENSE_LINES = (
    ("driver_pay", "Driver Batta"),
    ("halt_pay", "Company Halt Pay"),
    ("port_pass_expense", "Port Pass"),
    ("weight_sheet_expense", "Weight Sheet"),
    ("mamol_expense", "Mamol"),
    ("claimable_mamol_expense", "Claimable Mamol"),
    ("traffic_rto_expense", "Traffic / RTO / Police"),
    ("lift_on_off_expense", "Lift On / Off"),
    ("crane_operator_expense", "Crane Operator"),
    ("parking_expense", "Parking"),
    ("toll_charges", "Toll Charges"),
    ("other_expenses", "Other Expenses"),
)


@breakdown_router.get("/trip-breakdown/{trip_id}")
def get_trip_breakdown(trip_id: int, db: Session = Depends(get_db)):
    """Everything behind one Trip Profitability row, for its "Trip Breakdown"
    window: hire (and any commission taken off it), the trip sheet's itemised
    expenses, the km, and the truck's Cost/KM in each mode with its parts and
    sources. Uses the same numbers as the table, so the window always adds up
    to what the row shows."""
    from fastapi import HTTPException
    from routers.running_cost import truck_cost_detail

    trip = db.get(models.Trip, trip_id)
    if not trip or not trip.sheet:
        raise HTTPException(404, "Trip sheet not found")
    s = trip.sheet
    truck = db.query(models.Truck).filter(models.Truck.truck_id == (s.vehicle_id or "").strip()).first()

    gross_hire = float(s.hire_amount or 0)
    commission = float(trip.transport_commission_amount or 0)
    items = [{"label": label, "amount": float(getattr(s, col) or 0)} for col, label in _TRIP_EXPENSE_LINES]
    items = [i for i in items if i["amount"]]
    total_expense = float(s.total_expense or 0)
    diff = round(total_expense - sum(i["amount"] for i in items), 2)
    if abs(diff) >= 0.01:
        items.append({"label": "Other (as saved on the trip sheet)", "amount": diff})

    customer = db.get(models.Customer, trip.customer_id) if trip.customer_id else None
    plk = _pl_km(db, trip, s)
    return {
        "trip_id": trip.id,
        "trip_code": trip.trip_id,
        "trip_sheet_no": s.trip_sheet_no or "",
        "truck_id": s.vehicle_id or "",
        "registration_number": truck.registration_number if truck else "",
        "customer_name": (trip.custom_customer_name if trip.use_custom_customer else (customer.name if customer else "")) or "",
        "from_location": s.from_location or "",
        "to_location": s.to_location or "",
        "hire": {"gross": gross_hire, "commission": commission, "net": gross_hire - commission},
        "expenses": {"total": total_expense, "items": items},
        # total: the km P&L charges this trip (its Approx KM / route km, else
        # the sheet's); sheet: what the sheet's odometer ran (pl_km.py).
        "km": {
            "start": float(s.start_km or 0), "end": float(s.end_km or 0),
            "total": plk["km"], "source": plk["source"], "planned": plk.get("planned_km"),
            "sheet": float(s.total_km or 0),
        },
        "flagged_for_recheck": bool(trip.flagged_for_recheck),
        "flagged_remark": trip.flagged_remark if trip.flagged_for_recheck else None,
        "cost": truck_cost_detail(db, truck) if truck else None,
        # The truck's EMI, documents and normal km for the trip's month: the
        # table charges this trip km × (cost ÷ normal km) for those two.
        "fixed_month": _trip_fixed_month(db, trip, s),
        # The diesel price that month, the truck's mileage then and (Advanced)
        # its tyres then — what Basic / Advanced charge this trip's diesel and tyres at.
        "running_month": _trip_running_month(db, s),
    }


def _pl_km(db: Session, trip, sheet) -> dict:
    import pl_km
    return pl_km.loaded_km(db, [trip.id]).get(trip.id) or {"km": float(sheet.total_km or 0), "source": "sheet"}


def _trip_day(db: Session, sheet):
    return db.query(TRIP_DAY).select_from(models.TripSheet).join(models.Trip, models.Trip.id == models.TripSheet.trip_id)         .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.TripSheet.trip_id)         .filter(models.TripSheet.id == sheet.id).scalar()


def _trip_running_month(db: Session, sheet) -> dict | None:
    import emi_alloc
    day, vid = _trip_day(db, sheet), (sheet.vehicle_id or "").strip()
    if not day or not vid:
        return None
    month = emi_alloc.trip_month(day)
    return emi_alloc.month_running_costs(db, {(vid, month)}).get((vid, month))


def _trip_fixed_month(db: Session, trip, sheet) -> dict | None:
    import emi_alloc
    day = db.query(TRIP_DAY).select_from(models.TripSheet).join(models.Trip, models.Trip.id == models.TripSheet.trip_id) \
        .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.TripSheet.trip_id) \
        .filter(models.TripSheet.id == sheet.id).scalar()
    vid = (sheet.vehicle_id or "").strip()
    if not day or not vid:
        return None
    month = emi_alloc.trip_month(day)
    return emi_alloc.month_rates(db, {(vid, month)}).get((vid, month))


ExportMode = Literal["Manual", "Basic", "Advanced"]


@router.get("/computed")
def get_pl_computed(
    start_date: date_type = Query(...),
    end_date: date_type = Query(...),
    mode: ExportMode = Query("Advanced"),
    search: str = Query("", max_length=100),
    db: Session = Depends(get_db),
):
    """The Profitability page's numbers, finished (pl_compute.py — the same
    figures the Excel uses): every trip's and truck's profit, the totals and
    the profitable / loss counts (after all costs). The page only displays them."""
    import pl_compute
    return pl_compute.compute(db, start_date, end_date, mode, search)


@router.get("/journeys")
def get_journey_profitability(
    start_date: date_type = Query(...),
    end_date: date_type = Query(...),
    mode: ExportMode = Query("Advanced"),
    search: str = Query("", max_length=100),
    only_journeys: bool = Query(False, description="Only Outstation trips with Return Loads"),
    db: Session = Depends(get_db),
):
    """Journey Profitability: an Outstation trip and its Return Loads as one
    row, every other trip as a journey of one (journey_pl.py). Counted in the
    period the head trip was completed in; the same money as Profitability."""
    import journey_pl
    return journey_pl.compute(db, start_date, end_date, mode, search, only_journeys=only_journeys)


@router.post("/journeys/{trip_id}/measure")
def measure_journey_trip(trip_id: int, db: Session = Depends(get_db)):
    """An Outstation trip with no Return Load whose route km aren't known yet:
    measure the one-way km on the map (kept on the customer's route when sure)
    and split its sheet km into the trip + the empty run after it."""
    import journey_pl
    from fastapi import HTTPException
    trip = db.get(models.Trip, trip_id)
    if trip is None or trip.deleted_at is not None:
        raise HTTPException(404, "Trip not found")
    km = float(trip.sheet.total_km or 0) if trip.sheet is not None else 0.0
    return {"alone": journey_pl.split_alone(db, trip, km, allow_geo=True)}


def _container_numbers(trip, sheet) -> str:
    """The trip's container number(s) for the Excel: the booking's, else the
    sheet's. A 2 X 20 trip uses its two 2 X 20 fields, so an old single-container
    number left behind by a type change isn't listed as a third."""
    source = trip or sheet
    numbers = [source.container_number_1, source.container_number_2]
    if not trip or "2 X 20" not in str(trip.container_specification or "") or not any(numbers):
        numbers = [source.container_number, *numbers]
    return ", ".join(n.strip() for n in numbers if n and n.strip())


@router.get("/export")
def export_profitability(
    start_date: date_type = Query(...),
    end_date: date_type = Query(...),
    mode: ExportMode = Query("Advanced"),
    search: str = Query("", max_length=100),
    part: Literal["both", "trips", "trucks"] = Query("both", description="View's choice: Trip Profitability, Truck Profitability or both"),
    db: Session = Depends(get_db),
):
    """Profitability → View → Excel: the audit report (pl_export.py)."""
    import pl_export
    data, filename, _ = pl_export.build(db, start_date, end_date, mode, search, part)
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/export-preview")
def export_profitability_preview(
    start_date: date_type = Query(...),
    end_date: date_type = Query(...),
    mode: ExportMode = Query("Advanced"),
    search: str = Query("", max_length=100),
    part: Literal["both", "trips", "trucks"] = Query("both", description="View's choice: Trip Profitability, Truck Profitability or both"),
    db: Session = Depends(get_db),
):
    """What the export's sheets show (its formulas worked out), for the in-app
    preview — openpyxl can't store a formula's result in the file itself."""
    import pl_export
    _, filename, sheets = pl_export.build(db, start_date, end_date, mode, search, part)
    return {"filename": filename, "sheets": sheets}


@router.get("/first-trip-date")
def get_first_trip_date(db: Session = Depends(get_db)):
    """The earliest trip day on record — Truck Profitability warns when
    a period starts before it (costs then, but no recorded trips to pay them)."""
    first = (
        db.query(func.min(TRIP_DAY))
        .select_from(models.TripSheet)
        .join(models.Trip, models.Trip.id == models.TripSheet.trip_id)
        .outerjoin(models.TripClosure, models.TripClosure.trip_id == models.TripSheet.trip_id)
        .filter(models.Trip.deleted_at.is_(None))
        .scalar()
    )
    return {"first_trip_date": first.isoformat() if first else None}
