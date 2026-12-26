"""The tools Claude sees. Each reads one or two of the ERP's existing GET
endpoints and picks the fields worth showing; none works out a figure of its
own, so an answer always equals the page it comes from.

To add one: an argument class, an `async def` that returns a dict, and @tool.
Only GET endpoints here; changes go through changes.py."""
from dataclasses import dataclass
from datetime import date
from typing import Annotated, Awaitable, Callable, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

import trip_report as _trip_report
from mcp_server.erp import Erp
from mcp_server.shaping import filled, paged, pick, search_rows

MAX_DAYS = 366


# ── Arguments ───────────────────────────────────────────────────────────────

def _one_of(values):
    """Text limited to `values`, shown to Claude as a list of choices."""
    values = list(values)

    def check(v: str) -> str:
        if v not in values:
            raise ValueError(f"must be one of: {', '.join(values)}")
        return v
    return Annotated[str, AfterValidator(check), Field(json_schema_extra={"enum": values})]


Category = _one_of(code for code, _ in _trip_report.CATEGORIES)
Stage = _one_of(_trip_report.CARDS)
Mode = Literal["Advanced", "Basic", "Manual"]
Text = Annotated[str, Field(max_length=100)]


class Args(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Paging(Args):
    limit: int = Field(50, ge=1, le=100, description="Rows per page.")
    offset: int = Field(0, ge=0, description="Rows to skip; use next_offset from the last page.")


def _check_period(start: date | None, end: date | None) -> None:
    if (start is None) != (end is None):
        raise ValueError("give both date_from and date_to, or neither")
    if start and end and start > end:
        raise ValueError("date_from is after date_to")
    if start and end and (end - start).days > MAX_DAYS:
        raise ValueError("the period can be at most one year; ask year by year")


class Period(Args):
    date_from: date = Field(description="First day, YYYY-MM-DD, included.")
    date_to: date = Field(description="Last day, YYYY-MM-DD, included.")

    @model_validator(mode="after")
    def _period(self):
        _check_period(self.date_from, self.date_to)
        return self


class OptionalPeriod(Args):
    date_from: date | None = Field(None, description="First day, YYYY-MM-DD, included. Give both dates or neither.")
    date_to: date | None = Field(None, description="Last day, YYYY-MM-DD, included.")

    @model_validator(mode="after")
    def _period(self):
        _check_period(self.date_from, self.date_to)
        return self


# ── Registry ────────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Tool:
    name: str
    title: str
    description: str
    args: type[Args]
    run: Callable[[Erp, Args], Awaitable[dict]]
    saves: bool = False                # changes the ERP: Claude's app asks the person first


TOOLS: dict[str, Tool] = {}


def tool(title: str, args: type[Args] = Args):
    """Registers a function; its docstring is what Claude reads."""
    def add(fn):
        TOOLS[fn.__name__] = Tool(fn.__name__, title, " ".join((fn.__doc__ or "").split()), args, fn)
        return fn
    return add


def _tidy(node):
    """Pydantic's schema without the noise: no titles, no null alternatives."""
    if isinstance(node, list):
        return [_tidy(n) for n in node]
    if not isinstance(node, dict):
        return node
    node = {k: v for k, v in node.items() if not (k == "title" and isinstance(v, str))}
    options = [o for o in node.get("anyOf", []) if o != {"type": "null"}]
    if len(options) == 1:
        node = {**{k: v for k, v in node.items() if k != "anyOf"}, **options[0]}
    if node.get("default", 0) is None:
        node.pop("default")
    return {k: ({name: _tidy(p) for name, p in v.items()} if k == "properties" else _tidy(v)) for k, v in node.items()}


def describe(t: Tool) -> dict:
    """The tool as tools/list gives it."""
    schema = _tidy(t.args.model_json_schema())
    schema.pop("description", None)
    return {
        "name": t.name, "title": t.title, "description": t.description,
        "inputSchema": {"type": "object", "properties": {}, **schema},
        "annotations": {"title": t.title, "readOnlyHint": not t.saves, "destructiveHint": t.saves,
                        "idempotentHint": True, "openWorldHint": False},
    }


def _rows_of(report: dict, key: str = "groups") -> list[dict]:
    return [r for g in report[key] for r in g["rows"]]


# ── Overview ────────────────────────────────────────────────────────────────

@tool("Company snapshot")
async def company_snapshot(erp: Erp, args: Args) -> dict:
    """What is going on right now in every department: trucks on the road, staff
    present, drivers at work, today's counts against yesterday's, the latest entry in
    each department and departments that have gone quiet. Same as the Quick Summary
    page. Start here for "how are things today"."""
    return await erp.get("/quick-summary")


@tool("Daily summary")
async def daily_summary(erp: Erp, args: Args) -> dict:
    """The morning summary, rebuilt with the data as it stands now: headline, points
    needing attention and key counts for the day named in it."""
    return await erp.get("/daily-summary/live")


# ── Trips ───────────────────────────────────────────────────────────────────

class TripFilters(OptionalPeriod):
    search: Text = Field("", description="Part of a trip ID, booking reference, customer, driver, truck number, container, origin or destination.")
    category: Category | None = Field(None, description="Trip category.")
    stage: Stage = Field("All", description="Trip History's stage card. Completed includes the invoiced ones. Current means on the road.")

    @model_validator(mode="after")
    def _narrow_enough(self):
        if self.date_from is None and not self.search.strip():
            raise ValueError("give a period (date_from and date_to), a search text, or both")
        return self


class SearchTrips(TripFilters, Paging):
    only_uninvoiced: bool = Field(False, description="Only trips not yet invoiced and not waived (Cancelled and Shifting trips left out, as in the ERP's To Invoice figure).")


async def _trips(erp: Erp, a: TripFilters) -> dict:
    data = await erp.get("/exports/trip-report/preview", from_date=a.date_from, to_date=a.date_to,
                         search=a.search.strip(), trip_category=a.category, card=a.stage)
    return data["report"]


@tool("Find trips", SearchTrips)
async def search_trips(erp: Erp, args: SearchTrips) -> dict:
    """Lists trips, newest first, by SCHEDULED date and other filters. Each has customer,
    route, truck, driver, container, stage, km, hire, expense, hire minus expense
    (`summary`) and invoice state. hire, expense and km are null until the trip
    sheet is entered. `totals` covers every trip matching the period, search, category
    and stage, not just this page (only_uninvoiced doesn't change it)."""
    rep = await _trips(erp, args)
    rows = _rows_of(rep, "by_category")
    if args.only_uninvoiced:
        rows = [r for r in rows if not (r["cancelled"] or r["invoiced"] or r["waived"]) and r["category"] != "SHIFTING"]
    rows.sort(key=lambda r: (r["date"] or "", r["trip_id"] or ""), reverse=True)
    fields = "trip_id date category stage under_review customer origin destination container driver truck km hire expense summary invoice"
    return paged([pick(r, fields) for r in rows], args, period=rep["period"]["label"], totals=rep["totals"])


class TripTotals(TripFilters, Paging):
    pass


@tool("Trip totals", TripTotals)
async def trip_totals(erp: Erp, args: TripTotals) -> dict:
    """Trip counts, km, hire, expenses, invoiced and still-to-invoice amounts for a
    period by SCHEDULED date: overall, per category, top routes, and one row per
    customer (highest hire first). Use this for "how many trips" and "how much is left to
    invoice". For profit after diesel and truck costs use the profit tools."""
    rep = await _trips(erp, args)
    customers = sorted(rep["customers"], key=lambda c: -(c["hire"] or 0))
    return paged(customers, args, period=rep["period"]["label"], totals=rep["totals"],
                 by_category=[{"category": c["code"], "label": c["label"], **c["totals"]} for c in rep["by_category"]],
                 top_routes=rep["top_routes"], rows_are="customers")


class GetTrip(Args):
    trip_id: str = Field(min_length=1, max_length=40, description="The trip's ID, e.g. TRP-1587.")


@tool("Trip details", GetTrip)
async def get_trip(erp: Erp, args: GetTrip) -> dict:
    """Everything about one trip: booking, driver and truck, km, trip sheet expenses,
    in-trip repairs, verification, invoice, linked return loads, its history and its
    profit. Fields nobody filled in are left out."""
    # api_km=false: the page's map distance is a paid lookup.
    data = await erp.get("/exports/trip-overview", trip=args.trip_id.strip(), api_km="false")
    data["fields"] = {part: filled(values) if values else None for part, values in data["fields"].items()}
    km = data.get("km") or {}
    data["km"] = {k: v for k, v in km.items() if not k.startswith(("api_", "difference_"))}
    return data


# ── Profit ──────────────────────────────────────────────────────────────────

class ProfitArgs(Period, Paging):
    mode: Mode = Field("Advanced", description="How truck cost per km is worked out, as on the Profitability page. Advanced is that page's usual choice.")
    search: Text = Field("", description="Part of a trip ID, truck number, customer or place.")


class SortedProfitArgs(ProfitArgs):
    sort: Literal["newest", "lowest_profit", "highest_profit"] = Field("newest", description="Order of the rows. Rows whose profit can't be worked out come last.")


def _ranked(rows: list[dict], sort: str, profit, day) -> list[dict]:
    if sort == "newest":
        return sorted(rows, key=lambda r: r.get(day) or "", reverse=True)
    sign = 1 if sort == "lowest_profit" else -1
    return sorted(rows, key=lambda r: (profit(r) is None, sign * (profit(r) or 0)))


async def _profit(erp: Erp, a: ProfitArgs) -> dict:
    return await erp.get("/pl-summary/computed", start_date=a.date_from, end_date=a.date_to, mode=a.mode, search=a.search.strip())


@tool("Trip profitability", SortedProfitArgs)
async def trip_profit(erp: Erp, args: SortedProfitArgs) -> dict:
    """Profit per trip, as on Profitability's Trips tab, for trips COMPLETED in the period.
    trip_profit = hire (less commission) - trip expenses. gross = trip_profit - diesel.
    final_profit = trip_profit - all truck costs per km (diesel included). null means
    a cost isn't known, not zero. Trips with excluded_from_totals (flagged for recheck) are not in the
    totals. trip_totals covers every matching trip; its final_after_empty also takes off
    empty running."""
    d = await _profit(erp, args)
    rows = _ranked(d["trips"], args.sort, lambda r: r["money"]["final_profit"], "trip_date")
    fields = ("trip_code trip_date registration_number customer_name from_location to_location trip_category total_km km_source "
              "hire_amount total_expense trip_profit money.diesel money.gross money.truck_expenses money.final_profit "
              "excluded_from_totals flagged_remark")
    health = pick(d["data_health"], "sheet_km_trips no_km_trips no_diesel_trips no_diesel_trucks documents_without_cost short_sheets sheet_gaps km_ignored fuel_off_trucks")
    return paged([pick(r, fields) for r in rows], args, mode=d["mode"], totals=d["trip_totals"], data_gaps=health)


@tool("Truck profitability", SortedProfitArgs)
async def truck_profit(erp: Erp, args: SortedProfitArgs) -> dict:
    """Profit per truck, as on Profitability's Trucks tab. Counts the period's actual
    maintenance bills, full EMI and document share, so its net differs from the
    sum of trip final profits; totals.why_differ explains the difference.
    money_incomplete means a cost is missing for that truck. Order "newest" keeps the page's order."""
    d = await _profit(erp, args)
    rows = d["trucks"] if args.sort == "newest" else _ranked(d["trucks"], args.sort, lambda r: r["money"]["net"], "")
    fields = ("truck_id registration_number disposal trip_count flagged_trip_count total_km total_hire_amount trip_expenses "
              "maintenance_expenses emi_share document_share money.trip_profit money.diesel money.gross money.running "
              "money.fixed money.net money.incomplete")
    return paged([pick(r, fields) for r in rows], args, mode=d["mode"], totals=d["truck_totals"])


class JourneyArgs(SortedProfitArgs):
    only_with_return_loads: bool = Field(False, description="Only outstation trips that have return loads.")


@tool("Journey profitability", JourneyArgs)
async def journey_profit(erp: Erp, args: JourneyArgs) -> dict:
    """Profit per journey: an outstation trip together with its return loads and the
    empty km around them, as on Journey Profitability. A journey counts in the period its first
    trip was completed."""
    d = await erp.get("/pl-summary/journeys", start_date=args.date_from, end_date=args.date_to, mode=args.mode,
                      search=args.search.strip(), only_journeys="true" if args.only_with_return_loads else "false")
    rows = _ranked(d["journeys"], args.sort, lambda r: r["final_profit"], "trip_date")
    fields = ("trip_code category trip_date end_date registration_number trips km empty_km gap_km hire trip_expenses trip_profit "
              "diesel truck_expenses final_profit profit_per_km margin_pct complete excluded_from_totals flags")
    shown = [{**pick(r, fields), "legs": [pick(leg, "trip_code customer_name from to km hire final_profit") for leg in r["legs"]]}
             for r in rows]
    totals = {k: v for k, v in d["totals"].items() if not isinstance(v, list)}
    return paged(shown, args, mode=d["mode"], totals=totals)


class CustomerProfitArgs(Period, Paging):
    mode: Mode = Field("Advanced", description="How truck cost per km is worked out, as on the Profitability page.")
    search: Text = Field("", description="Part of the customer's name.")
    include_routes: bool = Field(False, description="Add each customer's routes.")


@tool("Customer profitability", CustomerProfitArgs)
async def customer_profit(erp: Erp, args: CustomerProfitArgs) -> dict:
    """Profit per customer for trips COMPLETED in the period, highest trip profit first.
    total_profit = revenue - trip expenses. Gross profit = total_profit - diesel. Final profit =
    total_profit - truck_cost (truck_cost already includes diesel). diesel_missing and cost_missing count
    trips whose cost isn't known: say so when they aren't 0."""
    data = await erp.get("/trips/customer-profitability", date_from=args.date_from, date_to=args.date_to)

    def row(r: dict, fields: str) -> dict:
        return {**pick(r, fields), **{k: r[k][args.mode] for k in ("diesel", "diesel_missing", "truck_cost", "cost_missing")}}
    rows = [{**row(c, "customer_id customer_name trip_count flagged_trip_count total_revenue total_expense total_profit profit_margin_pct total_km"),
             **({"routes": [row(r, "route trip_count revenue expense profit margin_pct avg_km") for r in c["routes"]]} if args.include_routes else {})}
            for c in search_rows(data, args.search, "customer_name")]
    return paged(rows, args, mode=args.mode)


class RunningCostArgs(Paging):
    search: Text = Field("", description="Part of a truck number or ID.")
    mode: Mode = Field("Advanced", description="Which of the Running Cost Calculator's methods.")


@tool("Truck cost per km", RunningCostArgs)
async def truck_cost_per_km(erp: Erp, args: RunningCostArgs) -> dict:
    """Each truck's current cost per km in rupees, split into EMI, diesel (fuel), AdBlue, tyres,
    maintenance and documents (compliance). null means it isn't known yet."""
    data = await erp.get("/running-cost/cost-parts-all")
    trucks = {t["truck_id"]: t["registration_number"] for t in await erp.get("/trucks")}
    rows = [{"truck_id": tid, "registration_number": trucks.get(tid), **parts} for tid, parts in (data.get(args.mode) or {}).items()]
    return paged(search_rows(rows, args.search, "truck_id registration_number"), args, mode=args.mode)


# ── Fuel and maintenance ────────────────────────────────────────────────────

class FuelArgs(Period, Paging):
    search: Text = Field("", description="Part of a truck number or ID.")
    include_fills: bool = Field(False, description="Add every fill of each truck; search for one truck first.")


@tool("Fuel report", FuelArgs)
async def fuel_report(erp: Erp, args: FuelArgs) -> dict:
    """Diesel fills per truck in a period: litres, cost, average price, mileage (km per litre) against
    the truck's normal mileage, and fills that look wrong (checks). Also totals and fuel stations."""
    rep = (await erp.get("/exports/fuel-report/preview", from_date=args.date_from, to_date=args.date_to, search=args.search.strip()))["report"]
    fields = "truck_id registration status odometer fills litres cost avg_price mileage normal_mileage checks last_fill days_since"
    rows = [{**pick(t, fields), **({"fill_rows": t["rows"]} if args.include_fills else {})} for t in rep["trucks"]]
    return paged(rows, args, period=rep["period"]["label"], totals=rep["totals"], stations=rep["stations"][:15])


class MaintenanceArgs(Period, Paging):
    search: Text = Field("", description="Part of a truck number or ID.")
    kind: Literal["maintenance", "in-trip"] | None = Field(None, description="Only workshop maintenance, or only repairs done during a trip.")
    include_records: bool = Field(False, description="Add every repair of each truck; search for one truck first.")


@tool("Maintenance report", MaintenanceArgs)
async def maintenance_report(erp: Erp, args: MaintenanceArgs) -> dict:
    """Maintenance cost per truck in a period (by the bill's invoice date): repairs, cost, last service, next
    reminder, plus totals by repair type and vendor and what is overdue."""
    rep = (await erp.get("/exports/maintenance-report/preview", from_date=args.date_from, to_date=args.date_to,
                         search=args.search.strip(), kind=args.kind))["report"]
    fields = "truck_id registration status odometer records repairs cost normal_monthly last_service days_since next_reminder top_repair"
    rows = [{**pick(t, fields), **({"record_rows": t["rows"], "waiting": t["waiting"]} if args.include_records else {})} for t in rep["trucks"]]
    rows.sort(key=lambda r: -(r["cost"] or 0))
    return paged(rows, args, period=rep["period"]["label"], totals=rep["totals"], by_type=rep["by_type"], vendors=rep["vendors"][:15])


class MaintenanceJobsArgs(Paging):
    status: Annotated[str, Field(max_length=30)] | None = Field(None, description="Only jobs with this status, e.g. Active or Resolved. Leave out to see all.")


@tool("Maintenance Hub jobs", MaintenanceJobsArgs)
async def maintenance_jobs(erp: Erp, args: MaintenanceJobsArgs) -> dict:
    """Jobs in the Maintenance Hub, newest first: truck, work, quoted and actual cost, dates, and bills still to be entered."""
    rows = await erp.get("/maintenance-jobs", status=args.status)
    fields = ("code status registration_number record_date maintenance_type repair_type remarks quoted_total costs_missing actual_total "
              "bill_pending start_date end_date closing_remark request_status reject_reason created_by")
    lines = "repair_type maintenance_type quoted_cost actual_cost not_done maintenance_by"
    return paged([{**pick(r, fields), "lines": [pick(l, lines) for l in r["lines"]]} for r in rows], args)


class TyreArgs(Paging):
    search: Text = Field("", description="Part of a tyre number, brand, size or type.")
    condition: Annotated[str, Field(max_length=50)] | None = Field(None, description="Only this condition, e.g. New.")


@tool("Tyre inventory", TyreArgs)
async def tyres(erp: Erp, args: TyreArgs) -> dict:
    """Tyres with brand, size, km run (range_km), purchase and retread cost, condition. `counts` gives how many
    are fitted, in stock, waiting for retread and discarded, and how many per brand, for the whole inventory."""
    rows = search_rows(await erp.get("/tyre-inventory"), args.search, "tyre_number brand size tyre_type")
    if args.condition:
        rows = [r for r in rows if (r["condition"] or "").lower() == args.condition.strip().lower()]
    fields = ("tyre_number brand tyre_type size condition range_km cost cost_per_km purchase_date retread_count retread_cost "
              "retread_flagged_at discarded_at discard_reason sold_with_truck_at")
    return paged([pick(r, fields) for r in rows], args, counts=await erp.get("/exports/tyre-report-counts"))


# ── People ──────────────────────────────────────────────────────────────────

class AttendanceArgs(Period, Paging):
    category: Literal["driver", "staff"]
    search: Text = Field("", description="Part of the person's name or ID.")
    include_days: bool = Field(False, description="Add each person's day-by-day record; search for one person first.")


@tool("Attendance report", AttendanceArgs)
async def attendance_report(erp: Erp, args: AttendanceArgs) -> dict:
    """Attendance of drivers or office staff in a period: days per status, days on duty and rate for each person, plus totals and holidays."""
    rep = (await erp.get("/exports/attendance-report/preview", category=args.category, from_date=args.date_from,
                         to_date=args.date_to, search=args.search.strip()))["report"]
    rows = [{**pick(p, "code name role left counts on_duty days rate auto_closed"),
             **({"day_rows": [filled(pick(d, "date status holiday check_in check_out hours note")) for d in p["rows"]]} if args.include_days else {})}
            for p in rep["people"]]
    return paged(rows, args, period=rep["period"]["label"], totals=rep["totals"],
                 **pick(rep, "calendar_days counted_days off_days holidays period_open"))


class DriverPayArgs(Period):
    driver_id: str = Field(min_length=1, max_length=40, description="The driver's ID, e.g. CGI-D0001 (see list_drivers).")
    include_rows: bool = Field(False, description="Add the trips and days behind each part.")


@tool("Driver pay", DriverPayArgs)
async def driver_pay(erp: Erp, args: DriverPayArgs) -> dict:
    """One driver's net payable for a period, as on Driver Compensation's Salary Record: trip pay, halt, cleaner and
    workshop batta, less advances. sign shows whether a part adds or takes off."""
    d = await erp.get("/finance/compensation/salary-statement", driver_id=args.driver_id.strip(), from_date=args.date_from, to_date=args.date_to)
    if not args.include_rows:
        d["parts"] = [{k: v for k, v in p.items() if k != "rows"} for p in d["parts"]]
    return d


class ListArgs(Paging):
    search: Text = Field("", description="Part of the name or ID.")


@tool("Drivers", ListArgs)
async def list_drivers(erp: Erp, args: ListArgs) -> dict:
    """Drivers with their ID, joining date and licence expiry. Personal and bank details aren't available here."""
    rows = search_rows(await erp.get("/drivers"), args.search, "name driver_id")
    return paged([pick(r, "driver_id name date_of_joining license_expiry_date") for r in rows], args)


@tool("Staff", ListArgs)
async def list_staff(erp: Erp, args: ListArgs) -> dict:
    """Office staff with department, designation, ERP role and whether the account is frozen. Personal details aren't available here."""
    rows = search_rows(await erp.get("/staff"), args.search, "name staff_id department designation")
    return paged([pick(r, "staff_id name department designation software_designation branch date_of_joining frozen_at frozen_reason") for r in rows], args)


# ── Fleet, customers, vendors ───────────────────────────────────────────────

@tool("Trucks", ListArgs)
async def list_trucks(erp: Erp, args: ListArgs) -> dict:
    """The fleet: registration, make, model, type, tyre layout, branch, year, odometer and document expiry dates; disposal_type is
    set for sold trucks. Search by registration number, ID, make or model."""
    rows = search_rows(await erp.get("/trucks"), args.search, "truck_id registration_number manufacturer model_name")
    fields = ("truck_id registration_number manufacturer model_name truck_type tyre_layout branch_registered_to year_of_manufacture "
              "odometer fuel_capacity rc_validity_date fc_expiry_date road_tax_date insurance_expiry_date national_permit_date "
              "local_permit_date pollution_certificate_date docs_not_applicable disposal_type sold_date")
    return paged([pick(r, fields) for r in rows], args)


@tool("Customers", ListArgs)
async def list_customers(erp: Erp, args: ListArgs) -> dict:
    """Customers and their type. `id` is what customer_routes needs."""
    rows = search_rows(await erp.get("/customers"), args.search, "name")
    return paged([pick(r, "id name customer_type is_gta applicable_for_e_invoice") for r in rows], args)


class CustomerRoutesArgs(Args):
    customer_id: int = Field(ge=1, description="The customer's id from list_customers.")


@tool("Customer routes and prices", CustomerRoutesArgs)
async def customer_routes(erp: Erp, args: CustomerRoutesArgs) -> dict:
    """One customer's saved destinations and agreed final prices."""
    base = f"/customers/{args.customer_id}"
    return {"destinations": [filled(r) for r in await erp.get(f"{base}/destinations")],
            "final_pricing": [filled(r) for r in await erp.get(f"{base}/final-pricing")]}


@tool("Vendors", ListArgs)
async def list_vendors(erp: Erp, args: ListArgs) -> dict:
    """Vendors and what they supply (category)."""
    rows = search_rows(await erp.get("/vendors"), args.search, "name category")
    return paged([pick(r, "id name category") for r in rows], args)


# ── Documents, money owed, approvals ────────────────────────────────────────

class ExpiringArgs(Paging):
    group: Literal["truck", "driver"] | None = Field(None, description="Only truck documents, or only driving licences.")


@tool("Documents expiring", ExpiringArgs)
async def expiring_documents(erp: Erp, args: ExpiringArgs) -> dict:
    """Truck documents and driving licences already expired or inside their reminder window, most overdue first. Negative days_left means expired."""
    items = (await erp.get("/notifications/document-expiry"))["items"]
    rows = [pick(r, "group entity truck_code label due_date days_left severity") for r in items if args.group in (None, r["group"])]
    return paged(rows, args)


class TruckDocumentArgs(Paging):
    search: Text = Field("", description="Part of a truck number, a document name or a status.")


@tool("Truck document status", TruckDocumentArgs)
async def truck_documents(erp: Erp, args: TruckDocumentArgs) -> dict:
    """Every truck document with its expiry date and status, as on Compliance & Renewals."""
    rows = search_rows(await erp.get("/maintenance/compliance"), args.search, "registration_number document status")
    return paged([pick(r, "registration_number document expiry_date status") for r in rows], args)


class MissingProofArgs(Paging):
    search: Text = Field("", description="Part of a truck number, party, title or category.")


@tool("Missing proofs", MissingProofArgs)
async def missing_proofs(erp: Erp, args: MissingProofArgs) -> dict:
    """Records whose bill or document file was never uploaded. `by_category` counts all the matching ones."""
    rows = search_rows(await erp.get("/documents/missing"), args.search, "registration_number party title category_label")
    counts: dict[str, int] = {}
    for r in rows:
        counts[r["category_label"]] = counts.get(r["category_label"], 0) + 1
    return paged([pick(r, "category_label date title registration_number party invoice_number amount") for r in rows], args,
                 by_category=[{"category": label, "records": n} for label, n in sorted(counts.items(), key=lambda kv: -kv[1])])


class PartyHaltArgs(OptionalPeriod, Paging):
    status: Literal["Not billed", "Missed on invoice", "Billed", "Paid", "Invoice waived"] | None = None
    search: Text = Field("", description="Part of a trip ID, customer or invoice number.")


@tool("Party halt (detention) dues", PartyHaltArgs)
async def party_halt(erp: Erp, args: PartyHaltArgs) -> dict:
    """Detention charges owed by customers, trip by trip: amount, invoice and payment. Dates filter on the trip's completed date.
    overall_totals is for ALL trips, whatever the filters."""
    data = await erp.get("/party-halt")
    rows = [r for r in search_rows(data["rows"], args.search, "trip_id customer invoice_no")
            if args.status in (None, r["status"])
            and (args.date_from is None or (r["completed_date"] and str(args.date_from) <= r["completed_date"] <= str(args.date_to)))]
    fields = "trip_id customer completed_date party_days amount status invoice_no invoice_date billed_amount paid_on paid_amount paid_note"
    return paged([pick(r, fields) for r in rows], args, overall_totals=data["totals"])


@tool("Loans and recurring payments", Paging)
async def loans(erp: Erp, args: Paging) -> dict:
    """Truck loans (EMI) with amount, dates and monthly cost, and other recurring payments. Loan and bank account numbers aren't available here."""
    fields = "emi_name truck_registration loan_amount emi_amount emi_start_date emi_end_date tenure_months auto_debit_date cost_per_month monthly_finance_cost"
    return paged([pick(r, fields) for r in await erp.get("/finance/emi")], args,
                 recurring_payments=await erp.get("/finance/recurring-payments"))


class ApprovalArgs(OptionalPeriod, Paging):
    kind: Literal["leave", "edit", "deletion", "maintenance", "pending", "flagged", "verified"] = Field(
        description="leave, edit, deletion and maintenance are approval requests. pending, flagged and verified are trips in the audit.")
    status: Annotated[str, Field(max_length=60)] | None = Field(None, description="Only rows with this status, spelled as in `statuses`.")
    search: Text = ""


@tool("Approvals and audit", ApprovalArgs)
async def approvals(erp: Erp, args: ApprovalArgs) -> dict:
    """Approval requests (who asked, for what, why, who decided and when), or trips waiting for, flagged by or passed by the audit.
    `statuses` counts every matching row before the status filter."""
    rep = (await erp.get("/exports/approvals-report/preview", kind=args.kind, from_date=args.date_from, to_date=args.date_to,
                         search=args.search.strip()))["report"]
    rows = [filled(r) for r in _rows_of(rep) if not args.status or (r.get("status") or "").lower() == args.status.strip().lower()]
    return paged(rows, args, title=rep["title"], period=rep["period"]["label"], statuses=rep["statuses"], notes=rep["notes"],
                 columns={c["key"]: c["label"] for c in rep["columns"]})
