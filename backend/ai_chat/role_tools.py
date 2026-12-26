"""The look-ups of everyone's chat but an Admin's (connector.py), and who has each.

The access control of the chat is here, on the server:

- pages.PAGE_ROLES says which roles have which page. A look-up names the pages that show its records; only roles with one get it.
  It is checked when the AI is told what it has, and again on every call, with
  the role the database holds at that moment.
- Each look-up gives only the fields it lists. Many of the ERP's own endpoints
  answer anyone who is logged in and leave the hiding to the page, so what they
  return is never passed on whole. Figures some roles don't see on that page
  (invoices, final prices, hire) are left out for them here.

They run as the person signed in, so an endpoint's own refusal still counts, and
they only read. What a role can change is in role_edits.py. To add one: an argument class, an `async def`, and @look_up."""
from dataclasses import dataclass
from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import Field
from sqlalchemy import func
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

import models
from ai_chat import role_edits
from ai_chat.connector import MAX_RESULT, briefly, described, given
from ai_chat.pages import opens
from ai_chat.tools import FILL_BOOKING, FILL_INVOICE, FILL_SHEET, IST, form_tools
from database import SessionLocal
from mcp_server import protocol
from mcp_server import tools as shared
from mcp_server.erp import Erp, ErpError
from mcp_server.grants import _staff_row
from mcp_server.shaping import filled, paged, pick, scrub, search_rows, to_text
from mcp_server.tools import Args, ListArgs, Paging, Text, Tool, TripFilters
from security import has_role

@dataclass(frozen=True)
class Person:
    """Who is signed in, as the database has them now."""
    id: int
    name: str
    role: str
    staff_id: str | None
    token_version: int
    can_write: bool = False
    grant_id: int = 0               # no connection to Claude: the ERP's own chat


def person_signed_in(db: Session, staff_id: int | None) -> Person | None:
    row = _staff_row(db, staff_id) if staff_id is not None else None
    if row is None or row.deleted_at is not None or row.frozen_at is not None:
        return None
    return Person(row.id, row.name, row.software_designation or "", row.staff_id, int(row.token_version or 0))


# ── Registry ────────────────────────────────────────────────────────────────

LOOK_UPS: dict[str, Tool] = {}
_PAGES: dict[str, tuple[str, ...]] = {}


def look_up(title: str, args: type[Args], *pages: str):
    """Registers a function; its docstring is what the AI reads."""
    def add(fn):
        LOOK_UPS[fn.__name__] = Tool(fn.__name__, title, " ".join((fn.__doc__ or "").split()), args, fn)
        _PAGES[fn.__name__] = pages
        return fn
    return add


def _same_as_connector(name: str, *pages: str) -> None:
    """One of the connector's own tools: it already names its fields, and all of them are on these pages."""
    LOOK_UPS[name], _PAGES[name] = shared.TOOLS[name], pages


def look_ups_for(role: str) -> dict[str, Tool]:
    return {name: t for name, t in LOOK_UPS.items() if opens(role, *_PAGES[name])}


# ── Trips ───────────────────────────────────────────────────────────────────

_ACTIVE = ("Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded")


@look_up("Pending work", Args, "/trips/assign", "/trips/sheet-collection", "/trips/reconciliation", "/trips/verification")
async def get_pending_work(erp: Erp, args: Args) -> dict:
    """How many trips wait at this person's own step now."""
    counts = await erp.get("/trips/ai-counts")
    role, fields = erp.admin.role, []
    if opens(role, "/trips/assign"):
        overview = await erp.get("/dashboard/overview")
        counts |= pick(overview, "trip_status_counts completed_pending_closure")
        fields += ["active", "trip_status_counts", "completed_pending_closure"]
    if opens(role, "/trips/sheet-collection"):
        fields += ["pending_sheet_collection"]
    if opens(role, "/trips/reconciliation"):
        fields += ["pending_reconciliation"]
    if opens(role, "/trips/verification"):
        fields += ["pending_verification", "pending_invoice"]
    return {f: counts.get(f) for f in fields}


_BILLING = ("invoiced", "invoiced_hire", "to_invoice", "to_invoice_hire", "waived")


async def _report(erp: Erp, args: TripFilters) -> tuple[dict, bool]:
    """Trip History's report, and whether this role sees its invoice columns."""
    return await shared._trips(erp, args), opens(erp.admin.role, "/trips/verification")


def _sums(totals: dict, billing: bool) -> dict:
    return pick(totals, "trips cancelled with_sheet without_sheet km hire expense stages" + (" " + " ".join(_BILLING) if billing else ""))


class TripRows(TripFilters, Paging):
    pass


@look_up("Find trips", TripRows, "/trips/history")
async def find_trips(erp: Erp, args: TripRows) -> dict:
    """Trips, newest first, by scheduled date, search, category or stage: customer, route, truck, driver, container, stage, km,
    hire and expense (null until the trip sheet is entered). `totals` covers every matching trip."""
    rep, billing = await _report(erp, args)
    rows = sorted(shared._rows_of(rep, "by_category"), key=lambda r: (r["date"] or "", r["trip_id"] or ""), reverse=True)
    fields = "trip_id date category stage customer origin destination container driver truck km hire expense" + (" invoice" if billing else "")
    return paged([pick(r, fields) for r in rows], args, totals=_sums(rep["totals"], billing))


@look_up("Trip totals", TripRows, "/trips/history")
async def trip_totals(erp: Erp, args: TripRows) -> dict:
    """Trip counts, km, hire and expenses for a period: overall, per category and per customer (highest hire first)."""
    rep, billing = await _report(erp, args)
    fields = "name trips hire expense" + (" invoiced_hire to_invoice_hire" if billing else "")
    return paged([pick(c, fields) for c in rep["customers"]], args, totals=_sums(rep["totals"], billing),
                 by_category=[{"category": c["label"], **pick(c["totals"], "trips km hire expense")} for c in rep["by_category"]],
                 rows_are="customers")


class OneTrip(Args):
    trip_id: str = Field(min_length=1, max_length=40, description="e.g. TRP-3152")


_BOOKING = ("trip_id status scheduled_date booking_reference_no booking_created_date trip_category movement_category shipper_consignee "
            "cargo_classification container_specification container_number container_number_1 container_number_2 cargo_weight origin destination "
            "shipping_line vessel_name cha_name driver_name truck_registration approx_km has_closure has_sheet trip_sheet_collected trip_sheet_received")
_ADVANCE = " driver_advance_amount driver_advance_payment_method"
_HIRE = " transport_hire_amount sheet_hire_amount"
_ACCOUNTS = " verification_status is_invoiced invoice_no invoice_waived bill_to payment_type"
_ASSIGNED = " bill_to payment_type driver_compensation_type customer_cash_advance customer_fuel_advance_amount booking_instructions"


def _trip_fields(role: str) -> str:
    return (_BOOKING + (_ADVANCE if opens(role, "/trips/assign", "/trips/sheet-collection", "/trips/reconciliation", "/trips/verification") else "")
            + (_HIRE if opens(role, "/trips/history", "/trips/reconciliation") else "")
            + (_ASSIGNED if opens(role, "/trips/assign") else "") + (_ACCOUNTS if opens(role, "/trips/verification") else ""))


@look_up("Trip details", OneTrip, "/trips/assign", "/trips/history", "/trips/sheet-collection", "/trips/reconciliation", "/trips/verification")
async def get_trip(erp: Erp, args: OneTrip) -> dict:
    """One trip's booking: customer, cargo, container, route, truck, driver, advance, and how far its paper sheet has got."""
    code = args.trip_id.strip().upper()
    found = next((t for t in await erp.get("/trips", search=code, limit=100) if str(t["trip_id"]).upper() == code), None)
    if found is None:
        raise ErpError(f"There is no trip {code}.")
    return {"trip": filled(pick(found, _trip_fields(erp.admin.role)))}


class TripList(Paging):
    search: Text = Field("", description="Trip ID, container, truck number, origin or destination.")
    status: Literal["Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded", "Completed", "Cancelled"] | None = None


@look_up("Trips", TripList, "/trips/sheet-collection", "/trips/reconciliation")
async def get_trips(erp: Erp, args: TripList) -> dict:
    """Trips, newest first, with truck, driver, route and how far the paper sheet has got."""
    search = args.search.strip()
    wanted = "".join(ch for ch in search.upper() if ch.isalnum())
    if wanted:                                      # the list is searched by the truck's own code, not its number
        search = await run_in_threadpool(_truck_code, wanted) or search
    rows = await erp.get("/trips", search=search or None, status=args.status, limit=args.limit, offset=args.offset)
    fields = "trip_id status scheduled_date shipper_consignee truck_registration driver_name container_number origin destination trip_sheet_collected trip_sheet_received has_sheet"
    fields += _HIRE if opens(erp.admin.role, "/trips/reconciliation") else ""
    return {"rows": [pick(r, fields) for r in rows], "more_may_exist": len(rows) == args.limit}


def _truck_code(number: str) -> str | None:
    with SessionLocal() as db:
        plain = func.replace(func.replace(models.Truck.registration_number, " ", ""), "-", "")
        return db.query(models.Truck.truck_id).filter(plain == number).limit(1).scalar()


# ── Booking: who and what is free ───────────────────────────────────────────

class Availability(Paging):
    search: Text = Field("", description="Part of a truck number, truck type, branch or driver's name.")
    only_free: bool = Field(True, description="False to also list those on a trip, with the trip.")


@look_up("Free trucks and drivers", Availability, "/trips/assign", "/trips/assign-drivers")
async def free_trucks_and_drivers(erp: Erp, args: Availability) -> dict:
    """Trucks with the driver assigned to each, and whether they are free for a new trip now. A truck with driver null has none assigned."""
    rows = search_rows(await run_in_threadpool(_availability), args.search, "truck truck_type branch driver driver_id")
    free = [r for r in rows if r["free"]]
    return paged(free if args.only_free else rows, args, free=len(free), on_a_trip=len(rows) - len(free))


def _availability() -> list[dict]:
    """As Assign Trips works it out: free = neither the truck nor its driver is on an unfinished trip."""
    T, D, A, R = models.Truck, models.Driver, models.DriverAssignment, models.Trip
    with SessionLocal() as db:
        busy: dict[str, str] = {}
        for code, driver, truck in db.query(R.trip_id, R.driver_id, R.vehicle_id).filter(R.status.in_(_ACTIVE), R.deleted_at.is_(None)):
            busy |= {f"d{driver}": code, f"t{truck}": code}
        drivers = {d.driver_id: d.name for d in db.query(D.driver_id, D.name).filter(D.deleted_at.is_(None))}
        driver_of = {a.vehicle_id: a.driver_id for a in db.query(A.driver_id, A.vehicle_id) if a.driver_id in drivers}
        trucks = db.query(T.truck_id, T.registration_number, T.truck_type, T.branch_registered_to).filter(T.deleted_at.is_(None), T.disposal_type.is_(None)).order_by(T.registration_number).all()
    rows = []
    for t in trucks:
        driver = driver_of.get(t.truck_id)
        trip = busy.get(f"t{t.truck_id}") or (busy.get(f"d{driver}") if driver else None)
        rows.append({"truck": t.registration_number, "truck_type": t.truck_type, "branch": t.branch_registered_to,
                     "driver": drivers.get(driver), "driver_id": driver, "free": trip is None, "on_trip": trip})
    return rows


# ── Customers, facilities, batta ────────────────────────────────────────────

@look_up("Customers", ListArgs, "/resources/customers")
async def list_customers(erp: Erp, args: ListArgs) -> dict:
    """Customers and their type. `id` is what customer_routes needs."""
    rows = search_rows(await erp.get("/customers"), args.search, "name")
    return paged([pick(r, "id name customer_type is_gta") for r in rows], args)


class RoutesOf(Paging):
    customer_id: int = Field(ge=1, description="The customer's id from list_customers.")
    search: Text = Field("", description="Part of a place.")


@look_up("Customer routes and prices", RoutesOf, "/resources/customers")
async def customer_routes(erp: Erp, args: RoutesOf) -> dict:
    """One customer's saved routes: from, to, cargo, container, weight, km and the customer price."""
    base = f"/customers/{args.customer_id}"
    prices = {p["customer_destination_id"]: p for p in await erp.get(f"{base}/pricing")}
    final = {p["customer_destination_id"]: p for p in await erp.get(f"{base}/final-pricing")} if opens(erp.admin.role, "/trips/verification") else {}
    rows = []
    for r in await erp.get(f"{base}/destinations"):
        price = prices.get(r["id"]) or {}
        rows.append({"route_id": r["id"], "from": r["origin_address"] or r["origin_state"], "to": r["destination_name"] or r["destination_address"],
                     "to_state": r["destination_state"], "cargo": r["cargo_classification"], "container": r["container_type"],
                     "weight": r["weight_in_tons"], "km": r["approx_distance_km"], "status": r["status"],
                     "price": price.get("rate"), "commission": price.get("commission_amount"),
                     **({"accounts_price": (final.get(r["id"]) or {}).get("accounts_hire_amount")} if final else {})})
    return paged(search_rows(rows, args.search, "from to to_state"), args)


@look_up("Facilities", ListArgs, "/resources/facilities")
async def list_facilities(erp: Erp, args: ListArgs) -> dict:
    """CFS, yards and other places of Our Facilities."""
    rows = search_rows(await erp.get("/cfs-yard"), args.search, "name kind address")
    return paged([{**pick(r, "name kind pincode"), "place": r.get("address")} for r in rows], args)


@look_up("Default batta", Paging, "/admin/default-batta")
async def default_batta(erp: Erp, args: Paging) -> dict:
    """The default driver batta by branch, trip category and cargo."""
    branches = {b["id"]: b["name"] for b in await erp.get("/branches")}
    hidden = {"id", "branch_id", "updated_at"}
    return paged([{"branch": branches.get(r.get("branch_id")), **{k: v for k, v in r.items() if k not in hidden}} for r in await erp.get("/default-batta-rates")], args)


# ── Trucks and drivers ──────────────────────────────────────────────────────

_same_as_connector("list_drivers", "/resources/drivers")
_same_as_connector("list_trucks", "/resources/fleet")


class Documents(Paging):
    search: Text = Field("", description="Part of a truck number, a document name or a status.")
    within_days: Annotated[int, Field(ge=0, le=365)] | None = Field(None, description="Only those expired or expiring within this many days.")


@look_up("Truck documents", Documents, "/resources/fleet", "/maintenance/compliance")
async def truck_documents(erp: Erp, args: Documents) -> dict:
    """Truck documents (FC, permits, PUC, insurance, road tax) with expiry date, soonest first. Negative days_left: expired."""
    today = datetime.now(IST).date()
    rows = []
    for r in search_rows(await erp.get("/maintenance/compliance"), args.search, "registration_number document status"):
        left = (date.fromisoformat(str(r["expiry_date"])[:10]) - today).days if r.get("expiry_date") else None
        if args.within_days is None or (left is not None and left <= args.within_days):
            rows.append({**pick(r, "registration_number document expiry_date status"), "days_left": left})
    rows.sort(key=lambda r: (r["days_left"] is None, r["days_left"] or 0))
    return paged(rows, args)


class DriverDays(shared.Period, Paging):
    search: Text = Field("", description="Part of the driver's name or ID.")


@look_up("Driver attendance", DriverDays, "/attendance/drivers")
async def driver_attendance(erp: Erp, args: DriverDays) -> dict:
    """Drivers' attendance in a period: days on trip, on halt, on leave and in the workshop."""
    rows = await erp.get("/attendance/summary", **{"category": "driver", "from": args.date_from, "to": args.date_to})
    return paged([{k: v for k, v in r.items() if k != "id"} for r in search_rows(rows, args.search, "name code")], args)


# ── Diesel, maintenance, accounts: the pages of one role, whole ─────────────

_same_as_connector("fuel_report", "/maintenance/fuel-history")
_same_as_connector("maintenance_report", "/maintenance/history")
_same_as_connector("maintenance_jobs", "/maintenance/active")
_same_as_connector("tyres", "/maintenance/tyre-inventory")
_same_as_connector("list_vendors", "/resources/vendors")
_same_as_connector("party_halt", "/finance/customer-detention")
_same_as_connector("missing_proofs", "/finance/documents")
_same_as_connector("driver_pay", "/finance/driver-compensation")
_same_as_connector("loans", "/finance/emi-tracking")


# ── For the router ──────────────────────────────────────────────────────────

def _run_here(role: str) -> dict[str, Tool]:
    """The tools that run on the server: the look-ups and, if this role can change anything, its edits."""
    edits = role_edits.tool_for(role)
    return {**look_ups_for(role), **({role_edits.NAME: edits} if edits else {})}


def names_for(role: str) -> list[str]:
    """Every tool this role has, the ones that fill in a form included."""
    return [*_run_here(role), *([FILL_BOOKING["name"]] if opens(role, "/trips/assign") else []),
            *([FILL_SHEET["name"]] if opens(role, "/trips/reconciliation") else []),
            *([FILL_INVOICE["name"]] if opens(role, "/trips/verification") else [])]


def tools_for(role: str, pages: dict[str, str]) -> list[dict]:
    """In Gemini's shape, with `open_page` for the pages they can open."""
    return described(_run_here(role).values()) + form_tools(names_for(role), pages)


async def run(erp: Erp, name: str, arguments: dict) -> dict:
    """{text: for the AI, failed, rows?, change?: the card to show}. Asked again here whether this role has it: the AI's word isn't enough."""
    mine = _run_here(erp.admin.role)
    if name not in mine:
        return {"text": "This isn't in this person's role.", "failed": True, "denied": True}
    out: dict = {}

    def write(found: dict) -> str:
        if isinstance(found.get("rows"), list):
            out["rows"] = len(found["rows"])
        if name == role_edits.NAME:
            found.pop("next")
            out["change"] = scrub(found)
            found = {"shown_with_a_save_button": True, "saved": False, "title": found["title"], "warnings": found["warnings"]}
        return to_text(found, MAX_RESULT, briefly)

    text, failed, _ = await protocol.answer(name, given(mine[name], arguments), erp, write, mine)
    return {"text": text, "failed": failed, **({"denied": True} if text == role_edits.NOT_THEIRS else {}), **out}
