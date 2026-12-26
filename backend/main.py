import asyncio
import json
import logging
import secrets
import os
import hashlib
import re
import time

# Configure file + console logging before anything else emits a log line.
# Disabled for now — pending verification with the client. Re-enable to write
# rotating logs to backend/logs/erp.log (see logging_config.py).
# from logging_config import setup_logging
# setup_logging()

_log = logging.getLogger("canaan.app")

# ---------------------------------------------------------------------------
# Redact session tokens out of the WebSocket connection log line.
#
# The frontend authenticates its realtime connection as `GET /ws?token=<jwt>`
# (a WebSocket handshake can't carry an Authorization header from a browser),
# and uvicorn's own access/error loggers print the full request target —
# including that query string — for every connect/reconnect. Canaan Chat
# reconnects on every tab open and network blip, so without this a valid,
# still-live session token was landing in plaintext in the server log on a
# very regular basis; anyone with log access could hijack that session until
# it expired. This applies unconditionally, independent of whether the
# app's own structured logging (logging_config.setup_logging) is enabled,
# because uvicorn's default handlers emit the line before that ever runs.
# ---------------------------------------------------------------------------
class _RedactTokenFilter(logging.Filter):
    _TOKEN_RE = re.compile(r'([?&]token=)[^&\s"\']+')

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str) and "token=" in record.msg:
            record.msg = self._TOKEN_RE.sub(r"\1[redacted]", record.msg)
        if record.args:
            record.args = tuple(
                self._TOKEN_RE.sub(r"\1[redacted]", a) if isinstance(a, str) and "token=" in a else a
                for a in record.args
            )
        return True


_token_filter = _RedactTokenFilter()
for _logger_name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
    logging.getLogger(_logger_name).addFilter(_token_filter)

from fastapi import Depends, FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from sqlalchemy.exc import OperationalError
from fastapi.middleware.cors import CORSMiddleware
from starlette.concurrency import iterate_in_threadpool
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, DataError
from database import engine, Base
from security import get_current_user, require_roles, decode_token, SECRET_KEY, ALGORITHM, IS_PRODUCTION
from jose import jwt, JWTError
import models  # noqa: F401 — ensure all models are registered before create_all
from websocket_manager import manager as ws_manager, set_event_loop, ensure_event_loop

from routers import trucks, drivers, staff, customers, vendors, vendor_categories, trips, attendance, maintenance, finance, dashboard, files, auth, branches, repair_types, sac_codes, pl_summary, exports, edit_approvals, notifications, trip_expense_rates, backup, settings, running_cost, tyre_range_config, deletion_approvals, tyre_layout_type_config, chat, payment_requests, default_batta, maintenance_categories, usage_analytics

# Everything from here to the end of this file that changes the schema or data
# runs while this process holds a MySQL named lock. When several app processes
# start at the same moment (Passenger spawning workers right after a deploy,
# or `uvicorn --workers N`), they would otherwise race on the same ALTERs: one
# crashes with "table already exists", others deadlock. With the lock they take
# turns; whoever comes second finds every step already done. The lock belongs
# to this connection, so it's freed even if this process dies mid-way.
# GET_LOCK returns 0 after the timeout; startup then goes ahead as before.
_MIGRATION_LOCK = "canaan_startup_migrations"
_migration_lock_conn = engine.connect()
_migration_lock_conn.execute(text("SELECT GET_LOCK(:n, 600)"), {"n": _MIGRATION_LOCK})

Base.metadata.create_all(bind=engine)

# Every startup replays each ENUM's whole history of MODIFY statements, oldest
# (narrowest) first. On a MySQL/MariaDB server NOT in strict mode — as on the
# production cPanel host — narrowing an ENUM silently rewrites every row whose
# value isn't in the new list to '' (strict mode refuses instead, which is why
# local dev never saw it). That is how deletion/edit approval requests for
# trips, drivers, trucks, etc. lost their type in production. This guard skips
# any ENUM change that would drop a value the table still holds, so a re-run of
# an old, narrower definition can never erase data again — whatever the mode.
# The value list is read quote by quote: a value may hold brackets itself
# ('IMPORT TRIP (OUTSTATION)'), so stopping at the first ")" cut the list short
# and skipped the change (2026-12-10).
_ENUM_MODIFY_RE = re.compile(r"ALTER TABLE\s+`?(\w+)`?\s+MODIFY COLUMN\s+`?(\w+)`?\s+ENUM\(((?:\s*'(?:[^']|'')*'\s*,?)+)\)", re.I | re.S)
_ENUM_VALUE_RE = re.compile(r"'((?:[^']|'')*)'")


def _enum_change_drops_data(conn, stmt: str) -> bool:
    m = _ENUM_MODIFY_RE.search(stmt)
    if not m:
        return False
    table, column, raw = m.groups()
    allowed = {v.replace("''", "'") for v in _ENUM_VALUE_RE.findall(raw)}
    try:
        present = [r[0] for r in conn.execute(text(f"SELECT DISTINCT `{column}` FROM `{table}`"))]
    except Exception:
        return False  # table/column not there yet — let the statement run as before
    return any(v not in (None, "") and v not in allowed for v in present)


# ── Start-up: skip what's already in place (2026-12-10) ─────────────────────
# Every start (the host restarts the app after it sits idle) re-ran all ~430
# statements. Besides taking seconds, a "MODIFY COLUMN" that changes nothing
# still takes the table's exclusive lock: it waits behind any request in
# progress, and every other query on that table then queues behind it, so the
# whole app looked dead to everyone for as long as that request ran. Now each
# statement is checked against the database's own description of its tables
# and skipped only when it is certain it would change nothing. Anything this
# can't read for certain runs exactly as before.
_INT_TYPES = {"tinyint", "smallint", "mediumint", "int", "bigint"}
_TYPE_ALIAS = {"integer": "int", "bool": "tinyint(1)", "boolean": "tinyint(1)"}


class _SchemaNow:
    """What the database holds right now: columns, indexes, constraints."""

    def __init__(self):
        self.cols: dict | None = None

    def load(self):
        with engine.connect() as conn:
            self.cols = {(t.lower(), c.lower()): (ct, nul, d) for t, c, ct, nul, d in conn.execute(text(
                "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT "
                "FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()"))}
            self.indexes = {(t.lower(), i.lower()) for t, i in conn.execute(text(
                "SELECT TABLE_NAME, INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()"))}
            self.constraints = {(t.lower(), c.lower()) for t, c in conn.execute(text(
                "SELECT TABLE_NAME, CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE()"))}
        self.tables = {t for t, _ in self.cols}

    def forget(self):
        """A statement changed something: read it all again before the next check."""
        self.cols = None

    def ready(self):
        if self.cols is None:
            self.load()
        return self


def _norm_type(raw: str) -> str | None:
    raw = raw.strip()
    m = re.fullmatch(r"ENUM\(((?:\s*'(?:[^']|'')*'\s*,?)+)\)", raw, re.I | re.S)
    if m:
        return "enum(" + ",".join(f"'{v}'" for v in _ENUM_VALUE_RE.findall(m.group(1))) + ")"
    m = re.fullmatch(r"(\w+)\s*(\(\s*\d+\s*(?:,\s*\d+\s*)?\))?", raw)
    if not m:
        return None
    name = _TYPE_ALIAS.get(m.group(1).lower(), m.group(1).lower())
    size = re.sub(r"\s", "", m.group(2) or "")
    return name if name in _INT_TYPES else name + size


def _same_type(want: str, have: str) -> bool:
    have = have.lower() if not have.lower().startswith("enum(") else "enum(" + have[5:]
    if want.split("(")[0] in _INT_TYPES:     # int(11) and int are the same column
        return have.split("(")[0] == want.split("(")[0] and "unsigned" not in have
    return want == have


def _modify_changes_nothing(stmt: str, now: _SchemaNow) -> bool:
    m = re.fullmatch(r"\s*ALTER TABLE\s+`?(\w+)`?\s+MODIFY COLUMN\s+`?(\w+)`?\s+(.+?)\s*", stmt, re.I | re.S)
    if not m:
        return False
    table, column, spec = m.group(1).lower(), m.group(2).lower(), m.group(3)
    have = now.cols.get((table, column))
    if have is None:
        return False
    # The type, then only NOT NULL / NULL / DEFAULT <value>; anything else -> run it.
    m = re.fullmatch(r"(ENUM\((?:\s*'(?:[^']|'')*'\s*,?)+\)|\w+\s*(?:\(\s*\d+\s*(?:,\s*\d+\s*)?\))?)"
                     r"(\s+NOT NULL|\s+NULL)?(?:\s+DEFAULT\s+('(?:[^']|'')*'|NULL|-?\d+(?:\.\d+)?))?", spec.strip(), re.I | re.S)
    if not m:
        return False
    want_type = _norm_type(m.group(1))
    if want_type is None or not _same_type(want_type, have[0]):
        return False
    if (have[1] == "NO") != bool(m.group(2) and "NOT" in m.group(2).upper()):
        return False
    want_default = m.group(3)
    if want_default is None or want_default.upper() == "NULL":
        want_default = None
    elif want_default.startswith("'"):
        want_default = want_default[1:-1].replace("''", "'")
    have_default = have[2]
    if isinstance(have_default, str) and have_default.startswith("'") and have_default.endswith("'"):
        have_default = have_default[1:-1].replace("''", "'")      # MariaDB keeps the quotes
    if have_default == "NULL":
        have_default = None
    return want_default == have_default


def _already_in_place(stmt: str, now: _SchemaNow) -> bool:
    """True only when the statement certainly would change nothing."""
    s = " ".join(stmt.split())
    try:
        m = re.fullmatch(r"ALTER TABLE `?(\w+)`? ADD COLUMN `?(\w+)`? (?!.*,\s*ADD\s).*", s, re.I)
        if m:
            return (m.group(1).lower(), m.group(2).lower()) in now.cols
        if re.match(r"ALTER TABLE \S+ MODIFY COLUMN ", s, re.I):
            return _modify_changes_nothing(stmt, now)
        m = re.fullmatch(r"CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?`?(\w+)`? ON `?(\w+)`? ?\(.*", s, re.I)
        if m:
            return (m.group(2).lower(), m.group(1).lower()) in now.indexes
        m = re.fullmatch(r"ALTER TABLE `?(\w+)`? ADD (?:UNIQUE )?(?:INDEX|KEY) `?(\w+)`? ?\(.*", s, re.I)
        if m:
            return (m.group(1).lower(), m.group(2).lower()) in now.indexes
        m = re.fullmatch(r"ALTER TABLE `?(\w+)`? ADD CONSTRAINT `?(\w+)`? .*", s, re.I)
        if m:
            return (m.group(1).lower(), m.group(2).lower()) in now.constraints
        m = re.fullmatch(r"ALTER TABLE `?(\w+)`? DROP INDEX `?(\w+)`?", s, re.I)
        if m:
            return (m.group(1).lower(), m.group(2).lower()) not in now.indexes
        m = re.fullmatch(r"ALTER TABLE `?(\w+)`? DROP COLUMN `?(\w+)`?", s, re.I)
        if m:
            return (m.group(1).lower(), m.group(2).lower()) not in now.cols
        m = re.fullmatch(r"DROP TABLE IF EXISTS `?(\w+)`?", s, re.I)
        if m:
            return m.group(1).lower() not in now.tables
    except Exception:
        return False
    return False    # data fixes (UPDATE …) and anything else: run as before


def _target(stmt: str) -> tuple[str, str, str] | None:
    """(kind, table, name) of a column/index statement, for _undone_later."""
    s = " ".join(stmt.split())
    for kind, pat in (("modify", r"ALTER TABLE `?(\w+)`? MODIFY COLUMN `?(\w+)`? .*"),
                      ("add_col", r"ALTER TABLE `?(\w+)`? ADD COLUMN `?(\w+)`? .*"),
                      ("drop_col", r"ALTER TABLE `?(\w+)`? DROP COLUMN `?(\w+)`?"),
                      ("add_ix", r"ALTER TABLE `?(\w+)`? ADD (?:UNIQUE )?(?:INDEX|KEY) `?(\w+)`? ?\(.*"),
                      ("drop_ix", r"ALTER TABLE `?(\w+)`? DROP INDEX `?(\w+)`?")):
        m = re.fullmatch(pat, s, re.I)
        if m:
            return kind, m.group(1).lower(), m.group(2).lower()
    return None


def _undone_later(i: int, stmts, now: _SchemaNow) -> bool:
    """The list keeps a column's whole history: an older definition, then the
    newest further down (or an index added, then dropped again). When the
    newest is already in place, the older step would only be undone again a
    moment later. Since the column holds only values its newest definition
    allows, the steps in between have nothing left to do — but running them
    rebuilt whole tables (trips twice) on every start."""
    t = _target(stmts[i])
    if t is None:
        return False
    kind, table, name = t
    later = [(j, _target(stmts[j])) for j in range(i + 1, len(stmts))]
    if kind == "modify":
        last = [j for j, u in later if u == ("modify", table, name)]
        return bool(last) and _modify_changes_nothing(stmts[last[-1]], now)
    if kind == "add_ix":
        return (table, name) not in now.indexes and any(u == ("drop_ix", table, name) for _, u in later)
    if kind == "add_col":
        return (table, name) not in now.cols and any(u == ("drop_col", table, name) for _, u in later)
    return False


def _run_schema_migrations():
    """Idempotent ALTER TABLE migrations that create_all cannot handle (enum changes)."""
    migrations = [
        # Ensure bill_to exists before modifying its type (ADD is idempotent; MODIFY fails on missing column)
        "ALTER TABLE trips ADD COLUMN bill_to ENUM('CUSTOMER','CONSIGNEE','SELF/CGI')",
        "ALTER TABLE trip_closures ADD COLUMN bill_to ENUM('CUSTOMER','CONSIGNEE','SELF/CGI')",
        "ALTER TABLE trips MODIFY COLUMN bill_to ENUM('CUSTOMER','CONSIGNEE','SELF/CGI')",
        "ALTER TABLE trip_closures MODIFY COLUMN bill_to ENUM('CUSTOMER','CONSIGNEE','SELF/CGI')",
        "ALTER TABLE emi_records ADD COLUMN cost_per_month DECIMAL(10,2) DEFAULT 0",
        # Optimistic-locking version columns — trips (already existed)
        "ALTER TABLE trip_closures ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE trip_sheets ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE trip_invoices ADD COLUMN version INT NOT NULL DEFAULT 1",
        # Optimistic-locking version columns — all mutable entities
        "ALTER TABLE trucks ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE drivers ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE staff ADD COLUMN version INT NOT NULL DEFAULT 1",
        # Preferred name — what greetings call them; NULL = worked out from the name
        "ALTER TABLE staff ADD COLUMN preferred_name VARCHAR(60) DEFAULT NULL",
        # Device lock — comma-separated SHA-256(s) of the bound device token(s); NULL = unbound
        "ALTER TABLE staff ADD COLUMN device_hash VARCHAR(64) DEFAULT NULL",
        # Widen to hold multiple hashes (admins may bind several devices)
        "ALTER TABLE staff MODIFY COLUMN device_hash VARCHAR(1024) DEFAULT NULL",
        "ALTER TABLE customers ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE vendors ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE branches ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE maintenance_records ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE fuel_logs ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE tyre_inventory ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE emi_records ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE emi_records ADD COLUMN monthly_finance_cost DECIMAL(10,2) NOT NULL DEFAULT 0",
        "ALTER TABLE emi_records ADD COLUMN daily_finance_cost DECIMAL(10,4) NOT NULL DEFAULT 0",
        "ALTER TABLE recurring_payments ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE repair_types ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE sac_codes ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE sac_codes DROP INDEX code",
        # Trips marked "No In-Trip Repair"
        "ALTER TABLE trips ADD COLUMN no_in_trip_repair BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE trips ADD COLUMN no_in_trip_repair_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN no_in_trip_repair_at DATETIME NULL",
        # A trip's in-trip repairs marked complete → verified as one set
        "ALTER TABLE trips ADD COLUMN in_trip_state VARCHAR(12) NULL",
        "ALTER TABLE trips ADD COLUMN in_trip_completed_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN in_trip_completed_at DATETIME NULL",
        "ALTER TABLE trips ADD COLUMN in_trip_decided_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN in_trip_decided_at DATETIME NULL",
        "ALTER TABLE trips ADD COLUMN in_trip_return_reason TEXT NULL",
        "ALTER TABLE trips ADD COLUMN in_trip_returned_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN in_trip_returned_at DATETIME NULL",
        "ALTER TABLE trips ADD COLUMN invoice_waived_reason TEXT NULL",
        "ALTER TABLE trips ADD COLUMN invoice_waived_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN invoice_waived_at DATETIME NULL",
        "ALTER TABLE trips ADD COLUMN trip_sheet_collected_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN trip_sheet_received_by VARCHAR(100) NULL",
        "ALTER TABLE trip_edit_events ADD COLUMN changes JSON NULL",
        # Maintenance Approvals — in-trip repairs (recorded straight away, a notice to check)
        "ALTER TABLE maintenance_requests ADD COLUMN kind VARCHAR(20) NULL",
        "ALTER TABLE maintenance_requests ADD COLUMN seen_at DATETIME NULL",
        "ALTER TABLE maintenance_requests ADD COLUMN seen_by_name VARCHAR(100) NULL",
        # Yard Staff workflow
        "ALTER TABLE trips ADD COLUMN trip_sheet_collected BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE trips ADD COLUMN trip_sheet_collected_at DATETIME NULL",
        # Trip Sheet Register receive-confirmation workflow
        "ALTER TABLE trips ADD COLUMN trip_sheet_received BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE trips ADD COLUMN trip_sheet_received_at DATETIME NULL",
        # Reconciliation → Reject Sheet: back to Sheet Collection with the reason
        "ALTER TABLE trips ADD COLUMN trip_sheet_rejected BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE trips ADD COLUMN trip_sheet_reject_reason TEXT NULL",
        "ALTER TABLE trips ADD COLUMN trip_sheet_rejected_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN trip_sheet_rejected_at DATETIME NULL",
        # Reject & Return (2026-12-25): shown on Completed Trips until closed again.
        "ALTER TABLE trips ADD COLUMN returned_reason TEXT NULL",
        "ALTER TABLE trips ADD COLUMN returned_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN returned_at DATETIME NULL",
        # Trip category — ensure column exists before modifying enum
        "ALTER TABLE trips ADD COLUMN trip_category ENUM('LOCAL','LOCAL CFS','OUTSTATION','SHIFTING','RETURN TRIP')",
        # Outstation split into Import / Export trips (2026-12-07) - OUTSTATION kept for old trips.
        # Never list a narrower ENUM here again: on production's non-strict MySQL it blanks the dropped values.
        "ALTER TABLE trips MODIFY COLUMN trip_category ENUM('LOCAL','LOCAL CFS','OUTSTATION','IMPORT TRIP (OUTSTATION)','EXPORT TRIP (OUTSTATION)','SHIFTING','RETURN TRIP')",
        # RETURN TRIP invoicing flag
        "ALTER TABLE trips ADD COLUMN invoice_required BOOLEAN NOT NULL DEFAULT TRUE",
        # Open Load cargo — rate per ton for hire amount calculation
        "ALTER TABLE trips ADD COLUMN rate_per_ton DECIMAL(10,2) NULL",
        # trip_papers: the full picture behind a cut photo, and who changed the cut (2026-12-25)
        "ALTER TABLE trip_papers ADD COLUMN original_path VARCHAR(200) NULL",
        "ALTER TABLE trip_papers ADD COLUMN corners VARCHAR(200) NULL",
        "ALTER TABLE trip_papers ADD COLUMN edited_by VARCHAR(100) NULL",
        "ALTER TABLE trip_papers ADD COLUMN edited_at DATETIME NULL",
        # SAC code expense linkage — maps a SAC code to a trip expense field for invoice auto-fill
        "ALTER TABLE sac_codes ADD COLUMN linked_expense VARCHAR(200) NULL",
        # trips — columns added via one-off scripts, consolidated here for fresh DBs
        "ALTER TABLE trips ADD COLUMN driver_change_remark TEXT NULL",
        "ALTER TABLE trips ADD COLUMN booking_instructions TEXT NULL",
        "ALTER TABLE trips ADD COLUMN verification_status ENUM('pending','verified','flagged') DEFAULT 'pending'",
        "ALTER TABLE trips ADD COLUMN is_invoiced BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE trips ADD COLUMN container_number_1 VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN container_number_2 VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN cargo_reference VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN release_order_reference VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN driver_advance DECIMAL(10,2) NULL",
        "ALTER TABLE trips ADD COLUMN customer_fuel_advance_amount DECIMAL(10,2) DEFAULT 0",
        "ALTER TABLE trips ADD COLUMN customer_fuel_advance_litres DECIMAL(10,2) DEFAULT 0",
        "ALTER TABLE trips ADD COLUMN transport_crossing_amount DECIMAL(10,2) DEFAULT 0",
        # branches — halt day fees split into 20ft / 40ft rates
        "ALTER TABLE branches ADD COLUMN halt_day_fee_20ft DECIMAL(10,2) DEFAULT 0",
        "ALTER TABLE branches ADD COLUMN halt_day_fee_40ft DECIMAL(10,2) DEFAULT 0",
        # Customer (party) halt fees — start as a copy of the existing (Company) fees.
        "ALTER TABLE branches ADD COLUMN party_halt_fee_20ft DECIMAL(10,2) NULL",
        "ALTER TABLE branches ADD COLUMN party_halt_fee_40ft DECIMAL(10,2) NULL",
        "UPDATE branches SET party_halt_fee_20ft = halt_day_fee_20ft WHERE party_halt_fee_20ft IS NULL",
        "UPDATE branches SET party_halt_fee_40ft = halt_day_fee_40ft WHERE party_halt_fee_40ft IS NULL",
        # 2 X 20 and Open Load fees — start as the 20FT fees (what they used until now).
        "ALTER TABLE branches ADD COLUMN halt_day_fee_2x20 DECIMAL(10,2) NULL",
        "ALTER TABLE branches ADD COLUMN halt_day_fee_open_load DECIMAL(10,2) NULL",
        "ALTER TABLE branches ADD COLUMN party_halt_fee_2x20 DECIMAL(10,2) NULL",
        "ALTER TABLE branches ADD COLUMN party_halt_fee_open_load DECIMAL(10,2) NULL",
        "UPDATE branches SET halt_day_fee_2x20 = halt_day_fee_20ft WHERE halt_day_fee_2x20 IS NULL",
        "UPDATE branches SET halt_day_fee_open_load = halt_day_fee_20ft WHERE halt_day_fee_open_load IS NULL",
        "UPDATE branches SET party_halt_fee_2x20 = party_halt_fee_20ft WHERE party_halt_fee_2x20 IS NULL",
        "UPDATE branches SET party_halt_fee_open_load = party_halt_fee_20ft WHERE party_halt_fee_open_load IS NULL",
        "ALTER TABLE trip_closures ADD COLUMN company_halt_pay DECIMAL(10,2) NULL",
        "ALTER TABLE trip_closures ADD COLUMN party_halt_pay DECIMAL(10,2) NULL",
        # trip_sheets — container columns and major_repairs JSON
        "ALTER TABLE trip_sheets ADD COLUMN container_number_1 VARCHAR(100) NULL",
        "ALTER TABLE trip_sheets ADD COLUMN container_number_2 VARCHAR(100) NULL",
        "ALTER TABLE trip_sheets ADD COLUMN major_repairs JSON NULL",
        # trip_closures — halt remarks and additional driver advance
        "ALTER TABLE trip_closures ADD COLUMN halt_remarks TEXT NULL",
        "ALTER TABLE trip_closures ADD COLUMN additional_driver_advance DECIMAL(10,2) NULL",
        # Edit Approval Requests — expand resource_type to include BookingSheet + TripSheet
        "ALTER TABLE edit_approval_requests MODIFY COLUMN resource_type ENUM('Customer','Vendor','BookingSheet','TripSheet','TripData') NOT NULL",
        "ALTER TABLE edit_approval_requests MODIFY COLUMN action ENUM('Edit','Delete') NOT NULL",
        "ALTER TABLE edit_approval_requests MODIFY COLUMN status ENUM('Pending','Approved','Rejected') NOT NULL DEFAULT 'Pending'",
        # Driver attendance — expand status enum with driver-specific statuses
        "ALTER TABLE driver_attendance MODIFY COLUMN status ENUM('Present','Absent','On Leave','Not Marked','On Trip','On Halt','Leave','On Workshop') NOT NULL DEFAULT 'Not Marked'",
        # tyre_fitment_records — removal remark text (required before removal is confirmed)
        "ALTER TABLE tyre_fitment_records ADD COLUMN removal_remark VARCHAR(500) NULL",
        # trip_sheets — rate per ton for open load hire amount calculation
        "ALTER TABLE trip_sheets ADD COLUMN rate_per_ton DECIMAL(10,2) NULL",
        # trips — add RETURN TRIP to cargo_classification enum
        "ALTER TABLE trips MODIFY COLUMN cargo_classification ENUM('IMPORT','EXPORT','EMPTY','CFS LADEN','OPEN LOAD','COASTAL','RETURN TRIP')",
        # open load hire type: Ton Based (weight × rate) vs Fixed (user-entered amount)
        "ALTER TABLE trips ADD COLUMN open_load_hire_type ENUM('Ton Based','Fixed') NULL",
        "ALTER TABLE trip_sheets ADD COLUMN open_load_hire_type ENUM('Ton Based','Fixed') NULL",
        # Performance indexes. Plain CREATE INDEX: MySQL 8 has no IF NOT EXISTS
        # for indexes, so the IF NOT EXISTS form these were first written in
        # failed (silently, like every step here) and the trips table never got
        # them. A re-run fails with "duplicate key name" and is skipped.
        "CREATE INDEX idx_trips_status ON trips (status)",
        "CREATE INDEX idx_trips_driver_id ON trips (driver_id)",
        "CREATE INDEX idx_trips_vehicle_id ON trips (vehicle_id)",
        "CREATE INDEX idx_trips_assigned_date ON trips (assigned_date)",
        # The next six (MariaDB syntax) also never ran on MySQL; left as they
        # are because each column already has its foreign-key index.
        "CREATE INDEX IF NOT EXISTS idx_maintenance_truck_type ON maintenance_records (truck_id, maintenance_type)",
        "CREATE INDEX IF NOT EXISTS idx_fuel_logs_truck_id ON fuel_logs (truck_id)",
        "CREATE INDEX IF NOT EXISTS idx_tyre_fitment_truck_id ON tyre_fitment_records (truck_id)",
        "CREATE INDEX IF NOT EXISTS idx_customer_pricing_customer_id ON customer_pricing (customer_id)",
        "CREATE INDEX IF NOT EXISTS idx_customer_origins_customer_id ON customer_origins (customer_id)",
        "CREATE INDEX IF NOT EXISTS idx_customer_destinations_customer_id ON customer_destinations (customer_id)",
        # Leave requests — who filed it (scopes the Leave Requests page to the user) and who decided it
        "ALTER TABLE leave_requests ADD COLUMN submitted_by INT NULL",
        "ALTER TABLE leave_requests ADD COLUMN decided_at DATETIME NULL",
        "ALTER TABLE leave_requests ADD COLUMN decided_by_name VARCHAR(100) NULL",
        # Delete request workflow — add Trip to resource_type enum + admin_note column
        "ALTER TABLE edit_approval_requests MODIFY COLUMN resource_type ENUM('Customer','Vendor','BookingSheet','TripSheet','TripData','Trip') NOT NULL",
        "ALTER TABLE edit_approval_requests ADD COLUMN admin_note TEXT NULL",
        # Fuel log edit requests — add FuelLog resource type + proposed_changes JSON column
        "ALTER TABLE edit_approval_requests MODIFY COLUMN resource_type ENUM('Customer','Vendor','BookingSheet','TripSheet','TripData','Trip','FuelLog') NOT NULL",
        "ALTER TABLE edit_approval_requests ADD COLUMN proposed_changes JSON NULL",
        # Approximate KM entered by Commercial Manager at assignment (used for ±10% variance check in trip sheet)
        "ALTER TABLE trips ADD COLUMN approx_km DECIMAL(10,2) NULL",
        # Lift-on amount and remarks (0 for COASTAL, manual for SHIFTING/EMPTY/OPEN, rate-table for others)
        "ALTER TABLE trips ADD COLUMN lift_on_amount DECIMAL(10,2) NULL",
        "ALTER TABLE trips ADD COLUMN lift_on_remarks TEXT NULL",
        # CHA (Customs House Agent) name — auto-filled as CGI when customer is Self
        "ALTER TABLE trips ADD COLUMN cha_name VARCHAR(200) NULL",
        # Flagged for re-checking by Docs staff — trip stays pending until unflagged
        "ALTER TABLE trips ADD COLUMN flagged_for_recheck BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE trips ADD COLUMN flagged_remark TEXT NULL",
        # Auditor recheck workflow: corrected-and-returned sub-state (see TripRecheckEvent for history)
        "ALTER TABLE trips ADD COLUMN recheck_returned BOOLEAN NOT NULL DEFAULT FALSE",
        # Terminal "closed, verified by Audit" state — see models.py for the full state machine
        "ALTER TABLE trips ADD COLUMN audit_verified BOOLEAN NOT NULL DEFAULT FALSE",
        # Flag for Re-Verification — a user sends a verified trip back to the Auditor
        "ALTER TABLE trips ADD COLUMN reverification_remark TEXT NULL",
        "ALTER TABLE trips ADD COLUMN reverification_by VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN reverification_at DATETIME NULL",
        "ALTER TABLE trip_recheck_events MODIFY COLUMN event ENUM('Flagged','Returned for Review','Verified','Verification Undone','Flagged for Re-Verification') NOT NULL",
        # Advance paid to driver verification by Yard Supervisor
        "ALTER TABLE trips ADD COLUMN advance_verified TINYINT(1) NULL",
        "ALTER TABLE trips ADD COLUMN advance_verification_remark TEXT NULL",
        "ALTER TABLE trips ADD COLUMN advance_corrected_amount DECIMAL(10,2) NULL",
        # Diesel entry in trip sheet
        "ALTER TABLE trip_sheets ADD COLUMN diesel_litres DECIMAL(10,2) NULL",
        "ALTER TABLE trip_sheets ADD COLUMN diesel_rate DECIMAL(10,2) NULL",
        "ALTER TABLE trip_sheets ADD COLUMN diesel_total DECIMAL(10,2) NULL",
        "ALTER TABLE trip_sheets ADD COLUMN diesel_remarks TEXT NULL",
        "ALTER TABLE trip_sheets ADD COLUMN km_variance_remark TEXT NULL",
        # Verification rejection — Accounts rejects trip sheet back to Docs with a reason
        "ALTER TABLE trips ADD COLUMN verification_rejection_reason TEXT NULL",
        "ALTER TABLE trips MODIFY COLUMN verification_status ENUM('pending','verified','flagged','rejected') DEFAULT 'pending'",
        # Multiple diesel entries per trip sheet (replaces single diesel_litres/rate/total)
        "ALTER TABLE trip_sheets ADD COLUMN diesel_entries JSON NULL",
        # Container number format enforcement: exactly 4 letters + 7 digits (e.g. TWCU2081370)
        # MODIFY will silently fail (caught below) if existing rows have non-conforming values —
        # Pydantic validation in TripBase.validate_container_number covers all new writes.
        "ALTER TABLE trips MODIFY COLUMN container_number VARCHAR(11) NULL",
        "ALTER TABLE trips MODIFY COLUMN container_number_1 VARCHAR(11) NULL",
        "ALTER TABLE trips MODIFY COLUMN container_number_2 VARCHAR(11) NULL",
        # Approx distance from customer destination master → stored on trip for carry-forward
        "ALTER TABLE customer_destinations ADD COLUMN destination_name VARCHAR(200) NULL",
        "ALTER TABLE customer_destinations ADD COLUMN approx_distance_km DECIMAL(8,2) NULL",
        "ALTER TABLE customer_destinations ADD COLUMN origin_state VARCHAR(100) NULL",
        "ALTER TABLE customer_destinations ADD COLUMN origin_address VARCHAR(500) NULL",
        # Pinned on the map (Pick on map) + where the km came from
        "ALTER TABLE customer_destinations ADD COLUMN origin_lat DECIMAL(9,6) NULL",
        "ALTER TABLE customer_destinations ADD COLUMN origin_lon DECIMAL(9,6) NULL",
        "ALTER TABLE customer_destinations ADD COLUMN destination_lat DECIMAL(9,6) NULL",
        "ALTER TABLE customer_destinations ADD COLUMN destination_lon DECIMAL(9,6) NULL",
        "ALTER TABLE customer_destinations ADD COLUMN distance_source VARCHAR(20) NULL",
        # When the route was added (Verify Trip's "New route" alert); older routes stay empty
        "ALTER TABLE customer_destinations ADD COLUMN created_at DATETIME NULL",
        "ALTER TABLE trips ADD COLUMN approx_trip_distance DECIMAL(8,2) NULL",
        # User who entered/last modified a fuel log (ERP staff name, not the system marker)
        "ALTER TABLE fuel_logs ADD COLUMN entered_by_name VARCHAR(100) NULL",
        # Source of the fuel log entry: 'Manual Log' or 'Trip Sheet-{trip_id}'
        "ALTER TABLE fuel_logs ADD COLUMN source VARCHAR(200) NULL",
        # Invoice type this SAC code should auto-populate into when generating an invoice
        "ALTER TABLE sac_codes ADD COLUMN auto_populate_invoice_type VARCHAR(50) NULL",
        # branches — driver halt day compensation percentage
        "ALTER TABLE branches ADD COLUMN driver_halt_day_percentage DECIMAL(5,2) DEFAULT 0",
        # LR (Lorry Receipt / Consignment Note) fields on trips
        "ALTER TABLE trips ADD COLUMN lr_consignor TEXT NULL",
        "ALTER TABLE trips ADD COLUMN lr_consignee TEXT NULL",
        "ALTER TABLE trips ADD COLUMN lr_ref_no VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN lr_description_of_goods TEXT NULL",
        "ALTER TABLE trips ADD COLUMN lr_invoice_no VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN lr_sb_be_no VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN lr_seal_no_packages VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN lr_tare VARCHAR(50) NULL",
        "ALTER TABLE trips ADD COLUMN lr_weight VARCHAR(50) NULL",
        "ALTER TABLE trips ADD COLUMN lr_value VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN lr_to_pay TINYINT(1) DEFAULT 0 NULL",
        "ALTER TABLE trips ADD COLUMN lr_to_be_billed TINYINT(1) DEFAULT 0 NULL",
        "ALTER TABLE trips ADD COLUMN lr_saved_at DATETIME NULL",
        # trip_expense_rates — Admin-configurable default expense rate sets
        "ALTER TABLE trip_expense_rates ADD COLUMN version INT NOT NULL DEFAULT 1",
        "ALTER TABLE trip_expense_rates ADD COLUMN port_pass_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE trip_expense_rates ADD COLUMN weight_sheet_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE trip_expense_rates ADD COLUMN mamol_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE trip_expense_rates ADD COLUMN claimable_mamol_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE trip_expense_rates ADD COLUMN traffic_rto_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE trip_expense_rates ADD COLUMN lift_on_off_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE trip_expense_rates ADD COLUMN crane_operator_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE trip_expense_rates ADD COLUMN parking_expense_auto TINYINT(1) NOT NULL DEFAULT 0",
        # maintenance_records — link to trip sheet for sync on save
        "ALTER TABLE maintenance_records ADD COLUMN trip_id INT NULL",
        "ALTER TABLE maintenance_records ADD CONSTRAINT fk_maintenance_trip_id FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE SET NULL",
        # Initial Disbursed Advance — tracks the actual amount sent to driver when it differs from Driver Advance
        "ALTER TABLE trips ADD COLUMN initial_disbursed_advance DECIMAL(10,2) NULL",
        # Staff attendance — close-shift time (IST, "HH:MM AM/PM")
        "ALTER TABLE staff_attendance ADD COLUMN check_out_time VARCHAR(20) NULL",
        "ALTER TABLE staff_attendance ADD COLUMN admin_override TINYINT(1) NOT NULL DEFAULT 0",
        # "This Trip Only" branch reassignment — see routers/trucks.py branch-change endpoint
        "ALTER TABLE trucks ADD COLUMN temp_branch_original VARCHAR(200) NULL",
        "ALTER TABLE trucks ADD COLUMN temp_branch_trip_id VARCHAR(100) NULL",
        # NOTE: BLOB widening (MEDIUMBLOB → LONGBLOB for the 25 MB upload limit) is handled
        # by the guarded _widen_blob_columns() step below, NOT here — a blob-type change forces
        # a full table copy, so it must run once (only when needed), never on every restart.
        "ALTER TABLE trips MODIFY COLUMN trip_id VARCHAR(100) NOT NULL",
        "ALTER TABLE trip_closures ADD COLUMN closure_remarks TEXT NULL",
        # Driver name snapshot stored on trip at assignment time
        "ALTER TABLE trips ADD COLUMN driver_name VARCHAR(200) NULL",
        # Driver attendance remarks — late entry flag (set when non-admin marks attendance past the 2-day window)
        "ALTER TABLE driver_attendance_remarks ADD COLUMN is_late_entry TINYINT(1) NOT NULL DEFAULT 0",
        # Edit approvals — store who approved so requestors can see the approver's name
        "ALTER TABLE edit_approval_requests ADD COLUMN approved_by_name VARCHAR(100) NULL",
        # Trip sheet — individual driver advance breakdown (base + additional), separate from the computed total
        "ALTER TABLE trip_sheets ADD COLUMN driver_advance DECIMAL(10,2) NULL",
        "ALTER TABLE trip_sheets ADD COLUMN additional_driver_advance DECIMAL(10,2) NULL",
        # maintenance_records — who entered / source of entry (Web / App)
        "ALTER TABLE maintenance_records ADD COLUMN entered_by_name VARCHAR(100) NULL",
        "ALTER TABLE maintenance_records ADD COLUMN source VARCHAR(200) NULL",
        # deletion_approval_requests — expand resource_type to include MaintenanceRecord
        "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type ENUM('FuelLog','MaintenanceRecord') NOT NULL",

        # tyre_range_configs — base cost per tyre type and derived cost per km
        "ALTER TABLE tyre_range_configs ADD COLUMN base_tyre_cost DECIMAL(12,2) NULL",
        "ALTER TABLE tyre_range_configs ADD COLUMN base_cost_per_km DECIMAL(10,4) NULL",
        # trips — invoice waiver flag (verified trips where invoicing is intentionally skipped)
        "ALTER TABLE trips ADD COLUMN invoice_waived TINYINT(1) NOT NULL DEFAULT 0",
        # tyre_inventory — repair_cost field removed from UI and schema
        "ALTER TABLE tyre_inventory DROP COLUMN repair_cost",
        # trucks — adblue_consumption removed (AdBlue is now logged as maintenance).
        "ALTER TABLE trucks DROP COLUMN adblue_consumption",
        # emi_records — cost per km derived from EMI amount and expected km
        "ALTER TABLE emi_records ADD COLUMN emi_cost_per_km DECIMAL(10,6) NOT NULL DEFAULT 0",
        # branches — cleaner batta daily fee
        "ALTER TABLE branches ADD COLUMN cleaner_batta_fee DECIMAL(10,2) DEFAULT 0",
        # Cleaner Batta Fee per container type — every type starts at the branch's
        # single fee, and each past fee in the history likewise.
        "ALTER TABLE branches ADD COLUMN cleaner_batta_fee_20ft DECIMAL(10,2) NULL",
        "ALTER TABLE branches ADD COLUMN cleaner_batta_fee_40ft DECIMAL(10,2) NULL",
        "ALTER TABLE branches ADD COLUMN cleaner_batta_fee_2x20 DECIMAL(10,2) NULL",
        "ALTER TABLE branches ADD COLUMN cleaner_batta_fee_open_load DECIMAL(10,2) NULL",
        "UPDATE branches SET cleaner_batta_fee_20ft = cleaner_batta_fee WHERE cleaner_batta_fee_20ft IS NULL",
        "UPDATE branches SET cleaner_batta_fee_40ft = cleaner_batta_fee WHERE cleaner_batta_fee_40ft IS NULL",
        "UPDATE branches SET cleaner_batta_fee_2x20 = cleaner_batta_fee WHERE cleaner_batta_fee_2x20 IS NULL",
        "UPDATE branches SET cleaner_batta_fee_open_load = cleaner_batta_fee WHERE cleaner_batta_fee_open_load IS NULL",
        "ALTER TABLE branch_cleaner_batta_fee_history ADD COLUMN cleaner_batta_fee_20ft DECIMAL(10,2) NULL",
        "ALTER TABLE branch_cleaner_batta_fee_history ADD COLUMN cleaner_batta_fee_40ft DECIMAL(10,2) NULL",
        "ALTER TABLE branch_cleaner_batta_fee_history ADD COLUMN cleaner_batta_fee_2x20 DECIMAL(10,2) NULL",
        "ALTER TABLE branch_cleaner_batta_fee_history ADD COLUMN cleaner_batta_fee_open_load DECIMAL(10,2) NULL",
        "UPDATE branch_cleaner_batta_fee_history SET cleaner_batta_fee_20ft = cleaner_batta_fee WHERE cleaner_batta_fee_20ft IS NULL",
        "UPDATE branch_cleaner_batta_fee_history SET cleaner_batta_fee_40ft = cleaner_batta_fee WHERE cleaner_batta_fee_40ft IS NULL",
        "UPDATE branch_cleaner_batta_fee_history SET cleaner_batta_fee_2x20 = cleaner_batta_fee WHERE cleaner_batta_fee_2x20 IS NULL",
        "UPDATE branch_cleaner_batta_fee_history SET cleaner_batta_fee_open_load = cleaner_batta_fee WHERE cleaner_batta_fee_open_load IS NULL",
        # driver_attendance — vehicle type picked when marking the day
        "ALTER TABLE driver_attendance ADD COLUMN container_specification VARCHAR(30) NULL",
        # driver_attendance — advance paid when marking the day On Workshop
        "ALTER TABLE driver_attendance ADD COLUMN workshop_advance DECIMAL(10,2) NULL",
        # branches — On Workshop batta daily fee
        "ALTER TABLE branches ADD COLUMN workshop_batta_fee DECIMAL(10,2) DEFAULT 0",
        # running_cost_truck_cost_per_km — the five parts of each saved Cost/Km
        "ALTER TABLE running_cost_truck_cost_per_km ADD COLUMN emi_per_km DECIMAL(12,6) NULL",
        "ALTER TABLE running_cost_truck_cost_per_km ADD COLUMN fuel_per_km DECIMAL(12,6) NULL",
        "ALTER TABLE running_cost_truck_cost_per_km ADD COLUMN tyre_per_km DECIMAL(12,6) NULL",
        "ALTER TABLE running_cost_truck_cost_per_km ADD COLUMN maintenance_per_km DECIMAL(12,6) NULL",
        "ALTER TABLE running_cost_truck_cost_per_km ADD COLUMN compliance_per_km DECIMAL(12,6) NULL",
        # tyre_inventory — cost per km derived from cost / range_km
        "ALTER TABLE tyre_inventory ADD COLUMN cost_per_km DECIMAL(10,6) NULL",
        # trip_sheets — driver compensation type (Normal / FIXED), carried from trip assignment
        "ALTER TABLE trip_sheets ADD COLUMN driver_compensation_type VARCHAR(50) NULL",
        # staff — token_version for JWT invalidation (force-logout / revoke all sessions)
        "ALTER TABLE staff ADD COLUMN token_version INT NOT NULL DEFAULT 0",
        # trips — RETURN TRIP driver batta already paid beforehand by default; this flag lets
        # the Commercial Manager mark it as still owed, so it counts toward Net Payable
        "ALTER TABLE trips ADD COLUMN is_batta_applicable TINYINT(1) NOT NULL DEFAULT 0",
        # trips — soft-delete marker so a deleted trip can be restored from the
        # "Deleted Trips" page instead of being gone forever
        "ALTER TABLE trips ADD COLUMN deleted_at DATETIME NULL",
        # deletion_approval_requests — non-Admin trip deletion requests (see trips/history
        # page) now go through this same system instead of edit_approval_requests, so
        # "Deleted Trips" has one consistent, admin-reviewable audit trail across all
        # deletable resource types.
        "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type ENUM('FuelLog','MaintenanceRecord','Trip') NOT NULL",
        # chat_messages.reply_to_id — the column has existed since replies shipped, but the
        # self-referential FK the model declares (ON DELETE SET NULL) was never actually
        # added to the DB. Low-risk in practice (a reply is only ever created within the same
        # conversation as its parent, so both are always removed together by the conversation's
        # own CASCADE), but the constraint should exist to match models.py and catch anything
        # that could otherwise leave a dangling reply_to_id.
        "ALTER TABLE chat_messages ADD CONSTRAINT fk_chat_message_reply_to "
        "FOREIGN KEY (reply_to_id) REFERENCES chat_messages(id) ON DELETE SET NULL",
        # New role: Auditor. Widen both role-list enums that mirror staff.software_designation
        # (see the historical role-rename block below for why these two columns are kept in sync).
        "ALTER TABLE staff MODIFY COLUMN software_designation "
        "ENUM('Admin','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Trip Sheet Register','Yard Supervisor','Auditor') "
        "NOT NULL DEFAULT 'Trip Sheet Register'",
        "ALTER TABLE leave_requests MODIFY COLUMN category "
        "ENUM('Driver','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Trip Sheet Register','Yard Supervisor','Auditor') "
        "NOT NULL",
        # Truck Maintenance — Update Record dialog: date -> start/end date pair,
        # plus compliance/location/performed-by fields. `date` itself is kept as
        # "Maintenance Start Date" (still the field every date-range query filters
        # on — pl_summary, exports, alerts); `description` is kept as "Remarks".
        "ALTER TABLE maintenance_records ADD COLUMN maintenance_end_date DATE NULL",
        "ALTER TABLE maintenance_records ADD COLUMN compliant ENUM('Yes','No') NULL",
        "ALTER TABLE maintenance_records ADD COLUMN maintenance_location VARCHAR(200) NULL",
        "ALTER TABLE maintenance_records ADD COLUMN maintenance_by VARCHAR(200) NULL",
        # Compliant was briefly a Yes/No enum; widened to free text per follow-up request.
        "ALTER TABLE maintenance_records MODIFY COLUMN compliant TEXT NULL",
        # Driver soft-delete — "Our Drivers" -> Delete used to hard-delete the row,
        # which cascade-destroyed attendance and (via an ORM-only delete-orphan
        # cascade) compensation/batta history. Now it only sets this flag.
        "ALTER TABLE drivers ADD COLUMN deleted_at DATETIME NULL",
        "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type ENUM('FuelLog','MaintenanceRecord','Trip','Driver') NOT NULL",
        # "To Be Paid" payment type — verifying a trip billed this way auto-waives
        # its invoice, same as SHIFTING (see routers/trips.py verify_trip).
        "ALTER TABLE trips MODIFY COLUMN payment_type ENUM('Credit','Cash','Fuel','To Be Paid')",
        # Cargo Classification / Container Type / Cargo Weight moved from
        # CustomerPricing to CustomerDestination — a destination is now 1:1
        # with a single cargo/container/weight combo. The old columns stay on
        # customer_pricing (see backfill below) until the data is copied
        # forward, then get dropped.
        "ALTER TABLE customer_destinations ADD COLUMN cargo_classification ENUM('IMPORT','EXPORT','CFS LADEN','EMPTY','OPEN LOAD','COASTAL') NULL",
        "ALTER TABLE customer_destinations ADD COLUMN container_type ENUM('20 FEET','40 FEET','2 X 20 FEET','OPEN LOAD') NULL",
        "ALTER TABLE customer_destinations ADD COLUMN weight_in_tons ENUM('NORMAL','Up to 20 Tons','Between 20 - 25 Tons','Between 25-28 Tons','Between 28-30 Tons') NULL",
        # Backfill: only where a (customer, destination label) pair had exactly
        # ONE customer_pricing row — an unambiguous 1:1 copy. Where a destination
        # had multiple pricing rows (different cargo/container/weight combos for
        # the same place — the exact ambiguity this migration exists to remove
        # going forward), this is intentionally left NULL rather than guessing
        # which combo "wins": that data isn't lost, it's still readable on the
        # old customer_pricing columns (kept, just no longer used by the app)
        # until someone splits it into separate destination rows via the UI.
        "UPDATE customer_destinations d "
        "JOIN customer_pricing p ON p.customer_id = d.customer_id "
        "  AND p.customer_destination = COALESCE(d.destination_name, d.destination_address) "
        "JOIN (SELECT customer_id, customer_destination FROM customer_pricing "
        "      GROUP BY customer_id, customer_destination HAVING COUNT(*) = 1) uniq "
        "  ON uniq.customer_id = p.customer_id AND uniq.customer_destination = p.customer_destination "
        "SET d.cargo_classification = p.cargo_classification, "
        "    d.container_type = p.container_type, "
        "    d.weight_in_tons = p.weight_in_tons "
        "WHERE d.cargo_classification IS NULL",
        "ALTER TABLE customer_pricing ADD COLUMN commission_amount DECIMAL(10,2) NULL",
        "ALTER TABLE customer_pricing ADD COLUMN remarks VARCHAR(500) NULL",
        "ALTER TABLE trips ADD COLUMN transport_commission_amount DECIMAL(10,2) NULL",
        # Edit-approval workflow (previously Customer/Vendor only, gated to the
        # "Trip Sheet Register" role) now also covers Driver and Truck edits,
        # gated to every non-Admin role — see resources/drivers & resources/fleet pages.
        "ALTER TABLE edit_approval_requests MODIFY COLUMN resource_type "
        "ENUM('Customer','Vendor','BookingSheet','TripSheet','TripData','Trip','FuelLog','Driver','Truck') NOT NULL",
        # Maintenance record edit requests (Truck Maintenance → Edit, non-Admins)
        "ALTER TABLE edit_approval_requests MODIFY COLUMN resource_type "
        "ENUM('Customer','Vendor','BookingSheet','TripSheet','TripData','Trip','FuelLog','Driver','Truck','MaintenanceRecord') NOT NULL",
        # Driver Compensation Type gains DEFAULT (fetched from Default Batta
        # Management by branch/trip category/container type) and CUSTOM
        # (freely editable) alongside Normal — FIXED is retired below.
        "ALTER TABLE trips MODIFY COLUMN driver_compensation_type ENUM('Normal','FIXED','DEFAULT','CUSTOM')",
        # FIXED retired entirely — it meant a freely-editable prefilled amount,
        # which is exactly what CUSTOM now is. Backfill existing rows before
        # narrowing the enum so no row is left holding a now-invalid value.
        "UPDATE trips SET driver_compensation_type = 'CUSTOM' WHERE driver_compensation_type = 'FIXED'",
        "ALTER TABLE trips MODIFY COLUMN driver_compensation_type ENUM('Normal','DEFAULT','CUSTOM')",
        # Truck soft-delete — "Our Fleet" -> Delete used to hard-delete the row,
        # which cascade-destroyed fuel/adblue/maintenance logs, tyre fitments,
        # compliance history, and branch history. Now it only sets this flag.
        "ALTER TABLE trucks ADD COLUMN deleted_at DATETIME NULL",
        # Truck form → Vehicle Images (identity image reuses photo_blob).
        "ALTER TABLE trucks ADD COLUMN front_view_file_name VARCHAR(255) NULL",
        "ALTER TABLE trucks ADD COLUMN front_view_blob LONGBLOB NULL",
        "ALTER TABLE trucks ADD COLUMN rear_view_file_name VARCHAR(255) NULL",
        "ALTER TABLE trucks ADD COLUMN rear_view_blob LONGBLOB NULL",
        "ALTER TABLE trucks ADD COLUMN left_view_file_name VARCHAR(255) NULL",
        "ALTER TABLE trucks ADD COLUMN left_view_blob LONGBLOB NULL",
        "ALTER TABLE trucks ADD COLUMN right_view_file_name VARCHAR(255) NULL",
        "ALTER TABLE trucks ADD COLUMN right_view_blob LONGBLOB NULL",
        # Compliance & Renewals → Edit History: corrections / undone renewals.
        "ALTER TABLE compliance_update_history ADD COLUMN action VARCHAR(30) NULL",
        # Running Cost Calculator → Manual tyre quantities, now kept on the server.
        "ALTER TABLE running_cost_config ADD COLUMN tyre_cost_config_qty JSON NULL",
        "ALTER TABLE compliance_update_history ADD COLUMN note TEXT NULL",
        "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type ENUM('FuelLog','MaintenanceRecord','Trip','Driver','Truck') NOT NULL",
        # Staff soft-delete — "Our Staff" -> Delete used to hard-delete the row.
        # Now it only sets this flag, so attendance, payment/compensation history,
        # and chat all keep resolving the staff member instead of going orphaned.
        "ALTER TABLE staff ADD COLUMN deleted_at DATETIME NULL",
        "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type ENUM('FuelLog','MaintenanceRecord','Trip','Driver','Truck','Staff') NOT NULL",
        # Customer/Vendor soft-delete — "Our Customers"/"Our Vendors" -> Delete used
        # to hard-delete the row (cascade-destroying a customer's origins,
        # destinations, pricing, and final-pricing rows). Now it only sets this flag.
        "ALTER TABLE customers ADD COLUMN deleted_at DATETIME NULL",
        "ALTER TABLE vendors ADD COLUMN deleted_at DATETIME NULL",
        "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type ENUM('FuelLog','MaintenanceRecord','Trip','Driver','Truck','Staff','Customer','Vendor') NOT NULL",
        # emi_records — Auto-Debit Date: the calendar date the bank actually debits
        # the EMI, distinct from emi_payment_date (a day-of-month reminder).
        "ALTER TABLE emi_records ADD COLUMN auto_debit_date DATE NULL",
        # tyre_fitment_records — who performed each fit/removal, for the
        # "View Truck History" log (Tyre Rotation / Removal / Attachment).
        "ALTER TABLE tyre_fitment_records ADD COLUMN fitted_by_name VARCHAR(100) NULL",
        "ALTER TABLE tyre_fitment_records ADD COLUMN removed_by_name VARCHAR(100) NULL",
        # tyre_fitment_records — remark captured when a tyre is attached
        # (mirrors removal_remark), so "View Truck History" has something
        # real to show for Attachment rows too.
        "ALTER TABLE tyre_fitment_records ADD COLUMN fitted_remark VARCHAR(500) NULL",
        # trips — SHIFTING trips aren't billed to a customer by default, so
        # Payment & Advances stays locked; this flag lets a specific shifting
        # trip be marked billable instead, unlocking that section.
        "ALTER TABLE trips ADD COLUMN is_billing_applicable TINYINT(1) NOT NULL DEFAULT 1",
        # edit_approval_requests — set when the staff member actually saves an
        # edit under this approval, distinguishing "approved but unused" from
        # "approved and acted on" (Trip Reconciliation Completed/Pending split).
        "ALTER TABLE edit_approval_requests ADD COLUMN used_at DATETIME NULL",
        # final_customer_pricing — the route this final price applies to, so a
        # customer can't end up with several conflicting final amounts for the
        # same route (a unique index enforces one row per customer+route below).
        "ALTER TABLE final_customer_pricing ADD COLUMN customer_destination VARCHAR(200) NULL",
        "ALTER TABLE final_customer_pricing ADD UNIQUE INDEX uq_final_pricing_customer_destination (customer_id, customer_destination)",
        # Completes the migration started above (see the big comment on
        # customer_destinations.cargo_classification etc.): CustomerPricing and
        # FinalCustomerPricing were still matching routes by a free-text label,
        # so two destinations sharing the same address text but a different
        # container type (e.g. two "CHENNAI TO HOSUR" rows, one 20FT one 40FT)
        # could never both get a price — the second was invisibly treated as
        # "already priced" the moment the first got a rate. Both now key off
        # the actual CustomerDestination row via a real FK.
        "ALTER TABLE customer_pricing ADD COLUMN customer_destination_id INT NULL",
        "ALTER TABLE customer_pricing ADD CONSTRAINT fk_customer_pricing_destination "
        "FOREIGN KEY (customer_destination_id) REFERENCES customer_destinations (id) ON DELETE SET NULL",
        "ALTER TABLE final_customer_pricing ADD COLUMN customer_destination_id INT NULL",
        "ALTER TABLE final_customer_pricing ADD CONSTRAINT fk_final_pricing_destination "
        "FOREIGN KEY (customer_destination_id) REFERENCES customer_destinations (id) ON DELETE SET NULL",
        # Swap the old text-based uniqueness for id-based — same reasoning as
        # the FK above; drop only succeeds once (idempotent via the try/except
        # around every statement in this list).
        "ALTER TABLE final_customer_pricing DROP INDEX uq_final_pricing_customer_destination",
        "ALTER TABLE final_customer_pricing ADD UNIQUE INDEX uq_final_pricing_customer_destination_id (customer_id, customer_destination_id)",
        # Backfill: only where a (customer, destination label) pair matches
        # exactly ONE customer_destinations row — an unambiguous link. Where
        # the label matches several destinations (the exact ambiguity this
        # migration removes going forward), this is intentionally left NULL
        # rather than guessing which route the historical price was really
        # for — editing that pricing row in the UI lets it be re-linked.
        "UPDATE customer_pricing p "
        "JOIN (SELECT customer_id, COALESCE(destination_name, destination_address) AS label, "
        "             MIN(id) AS only_id, COUNT(*) AS n "
        "      FROM customer_destinations GROUP BY customer_id, label) d "
        "  ON d.customer_id = p.customer_id AND d.label = p.customer_destination AND d.n = 1 "
        "SET p.customer_destination_id = d.only_id "
        "WHERE p.customer_destination_id IS NULL",
        "UPDATE final_customer_pricing p "
        "JOIN (SELECT customer_id, COALESCE(destination_name, destination_address) AS label, "
        "             MIN(id) AS only_id, COUNT(*) AS n "
        "      FROM customer_destinations GROUP BY customer_id, label) d "
        "  ON d.customer_id = p.customer_id AND d.label = p.customer_destination AND d.n = 1 "
        "SET p.customer_destination_id = d.only_id "
        "WHERE p.customer_destination_id IS NULL",
        # maintenance_base_config — removed entirely. Confirmed unused: nothing
        # ever read this value except the "Set Base Maintenance Cost" button on
        # Truck Maintenance echoing its own saved number back to the admin who
        # set it. Every real maintenance Cost/Km figure in the app (Running
        # Cost Calculator, Cost-Per-KM Ranking, P&L) comes from actual
        # MaintenanceRecord history, not this.
        "DROP TABLE IF EXISTS maintenance_base_config",
        # Combined invoices: several trips billed under one shared invoice_no
        # (see generate_combined_invoice). This flag — not invoice_no equality —
        # is the source of truth for "is this trip part of a combined invoice",
        # since some legacy trips happen to share an old-format invoice_no by
        # accident and must never be mistaken for a real combined invoice.
        "ALTER TABLE trip_invoices ADD COLUMN is_combined BOOLEAN NOT NULL DEFAULT FALSE",
        # Dedicated passport-size identity photo for staff, distinct from the
        # existing profile photo (photo_blob).
        "ALTER TABLE staff ADD COLUMN identity_image_url TEXT",
        "ALTER TABLE staff ADD COLUMN identity_image_blob LONGBLOB",
        # Soft delete for Tyre Inventory, recoverable via the new "Tyre Archive" page.
        "ALTER TABLE tyre_inventory ADD COLUMN deleted_at DATETIME NULL",
        "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type "
        "ENUM('FuelLog','MaintenanceRecord','Trip','Driver','Truck','Staff','Customer','Vendor','TyreInventory') NOT NULL",
        # "Repair Type" on a maintenance record — populated from the selected
        # Maintenance Type category's repair types (see maintenance_categories.py).
        "ALTER TABLE maintenance_records ADD COLUMN repair_type VARCHAR(200) NULL",
        # Trip soft-delete/restore now gets logged in Trip Edit History too,
        # same as every other soft-deletable entity; and the Sheet Collection /
        # Reconciliation steps (trips._log_sheet_event).
        "ALTER TABLE trip_edit_events MODIFY COLUMN event "
        "ENUM('Booking Created','Booking Edited','Trip Sheet Saved','Trip Updated',"
        "'Trip Closed','Verification Confirmed','Verification Rejected',"
        "'Trip Deleted','Trip Restored',"
        "'Sheet Delivered','Sheet Delivery Undone','Sheet Received','Sheet Rejected','Sheet Not Received','Sheet Reported Missing','Advance Checked','LR Saved','Resubmitted for Verification','Trip Returned') NOT NULL",
        # Staff Attendance Edit History: Admin closing / resuming someone else's shift.
        "ALTER TABLE staff_attendance_edit_events MODIFY COLUMN event "
        "ENUM('Attendance Marked','Attendance Updated','Shift Closed','Shift Resumed') NOT NULL",
        # Why a save needed a reason (Admin saving a trip sheet over a skipped trip)
        "ALTER TABLE trip_edit_events ADD COLUMN remark VARCHAR(300) NULL",
        # Our Customers Edit History: every change (details, pricing, final pricing,
        # routes, origins, permanent delete) with before → after, and the customer's
        # name kept so the history outlives a permanent delete.
        "ALTER TABLE customer_edit_events ADD COLUMN details TEXT NULL",
        "ALTER TABLE customer_edit_events ADD COLUMN customer_name VARCHAR(200) NULL",
        # Truck documents marked Not Applicable by Admin (with the reason)
        "ALTER TABLE trucks ADD COLUMN docs_not_applicable JSON NULL",
        # New role: Yard Coordinator (= Yard Supervisor + Maintenance, security.ROLE_INCLUDES).
        # Widens both role-list enums that mirror staff.software_designation.
        "ALTER TABLE staff MODIFY COLUMN software_designation "
        "ENUM('Admin','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Trip Sheet Register','Yard Supervisor','Auditor','Yard Coordinator') "
        "NOT NULL DEFAULT 'Trip Sheet Register'",
        "ALTER TABLE leave_requests MODIFY COLUMN category "
        "ENUM('Driver','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Trip Sheet Register','Yard Supervisor','Auditor','Yard Coordinator') "
        "NOT NULL",
        "ALTER TABLE customer_edit_events MODIFY COLUMN event ENUM('Customer Created','Customer Edited','Customer Deleted','Customer Restored','Customer Permanently Deleted','Pricing Added','Pricing Edited','Pricing Deleted','Final Pricing Added','Final Pricing Edited','Final Pricing Deleted','Route Added','Route Edited','Route Deleted','Origin Added','Origin Deleted') NOT NULL",
        # Outstation sheets: km counted one way (a Return Trip follows) or both ways
        "ALTER TABLE trip_sheets ADD COLUMN km_basis VARCHAR(10) NULL",
        "ALTER TABLE trip_sheets ADD COLUMN km_auto VARCHAR(10) NULL",
        "ALTER TABLE cfs_yard_entries ADD COLUMN address VARCHAR(500) NULL",
        "ALTER TABLE cfs_yard_entries ADD COLUMN lat DECIMAL(9,6) NULL",
        "ALTER TABLE cfs_yard_entries ADD COLUMN lon DECIMAL(9,6) NULL",
        "ALTER TABLE cfs_yard_entries ADD COLUMN pin_label VARCHAR(300) NULL",
        "ALTER TABLE cfs_yard_entries ADD COLUMN pincode VARCHAR(10) NULL",
        # Maintenance Hub: Create Maintenance Record's Maintenance Start Date (2026-12-08)
        "ALTER TABLE maintenance_jobs ADD COLUMN start_date DATE NULL",
        # Record ID number, apart from the row id (records made before it keep their number)
        "ALTER TABLE maintenance_jobs ADD COLUMN code_no INT NULL",
        "UPDATE maintenance_jobs SET code_no = id WHERE code_no IS NULL",
        "CREATE UNIQUE INDEX uq_maintenance_jobs_code_no ON maintenance_jobs (code_no)",
        "ALTER TABLE maintenance_jobs ADD COLUMN updated_by VARCHAR(200) NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN started_at DATETIME NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN started_by VARCHAR(200) NULL",
        # Close Maintenance (2026-12-08)
        "ALTER TABLE maintenance_jobs ADD COLUMN end_date DATE NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN end_odometer INT NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN closing_remark TEXT NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN closed_at DATETIME NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN closed_by VARCHAR(200) NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN request_id INT NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN sent_at DATETIME NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN sent_by VARCHAR(200) NULL",
        # Close (work done) and Enter Bill (costs) split, 2026-12-09. Default 0:
        # records closed before the split already have their costs.
        "ALTER TABLE maintenance_jobs ADD COLUMN bill_pending BOOLEAN NOT NULL DEFAULT 0",
        "ALTER TABLE maintenance_jobs ADD COLUMN bill_at DATETIME NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN bill_by VARCHAR(200) NULL",
        # Reopen a rejected record (back to Active), 2026-12-09.
        "ALTER TABLE maintenance_jobs ADD COLUMN reopened_at DATETIME NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN reopened_by VARCHAR(200) NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN notes_from DATE NULL",
        "ALTER TABLE maintenance_job_lines ADD COLUMN actual_cost DECIMAL(12,2) NULL",
        "ALTER TABLE maintenance_job_lines ADD COLUMN not_done TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE maintenance_job_lines ADD COLUMN added_at_close TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE maintenance_job_lines ADD COLUMN added_at_bill TINYINT(1) NOT NULL DEFAULT 0",
        "ALTER TABLE maintenance_job_lines ADD COLUMN over_reason TEXT NULL",
        "ALTER TABLE maintenance_job_lines ADD COLUMN invoice_number VARCHAR(100) NULL",
        "ALTER TABLE maintenance_job_lines ADD COLUMN invoice_date DATE NULL",
        "ALTER TABLE maintenance_job_lines ADD COLUMN bill_received_date DATE NULL",
        "ALTER TABLE maintenance_job_lines ADD COLUMN maintenance_type VARCHAR(100) NULL",
        "ALTER TABLE maintenance_record_items ADD COLUMN maintenance_type VARCHAR(100) NULL",
        "ALTER TABLE maintenance_record_items ADD COLUMN bill_received_date DATE NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN deleted_at DATETIME NULL",
        "ALTER TABLE maintenance_jobs ADD COLUMN deleted_by VARCHAR(200) NULL",
        "CREATE INDEX ix_maintenance_jobs_deleted_at ON maintenance_jobs (deleted_at)",
        # Shared drop-down lists: "newest first" order (a table made before it had none)
        "ALTER TABLE remembered_entries ADD COLUMN seq INT NOT NULL DEFAULT 0",
        "CREATE INDEX ix_remembered_entries_seq ON remembered_entries (seq)",
        "ALTER TABLE trips ADD COLUMN approx_km_source VARCHAR(20) NULL",
        "ALTER TABLE trips ADD COLUMN approx_km_by VARCHAR(120) NULL",
        "ALTER TABLE trips ADD COLUMN return_of_trip_id INT NULL",
        # Declared on the model (index=True) but the column was added by an
        # ALTER without it: every "the Return Trip after this one" lookup read
        # the whole trips table (9 ms each, 580 of them on Journey Profitability).
        # Must come after the ADD COLUMN above, or a DB from 1.76 or older only
        # gets the index on its second start.
        "CREATE INDEX ix_trips_return_of_trip_id ON trips (return_of_trip_id)",
        "ALTER TABLE trips ADD COLUMN no_return_confirmed_by VARCHAR(120) NULL",
        "ALTER TABLE trips ADD COLUMN journey_home_from VARCHAR(200) NULL",
        "ALTER TABLE trips ADD COLUMN journey_home_to VARCHAR(200) NULL",
        "ALTER TABLE trips ADD COLUMN journey_home_km DECIMAL(10,2) NULL",
        "ALTER TABLE trips ADD COLUMN no_return_confirmed_at DATETIME NULL",
        "ALTER TABLE trips ADD COLUMN origin_state VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN destination_state VARCHAR(100) NULL",
        "ALTER TABLE trips ADD COLUMN origin_lat DECIMAL(9,6) NULL",
        "ALTER TABLE trips ADD COLUMN origin_lon DECIMAL(9,6) NULL",
        "ALTER TABLE trips ADD COLUMN destination_lat DECIMAL(9,6) NULL",
        "ALTER TABLE trips ADD COLUMN destination_lon DECIMAL(9,6) NULL",
        "ALTER TABLE trips ADD COLUMN origin_typed BOOLEAN NULL",
        "ALTER TABLE trips ADD COLUMN destination_typed BOOLEAN NULL",
        "ALTER TABLE trips ADD COLUMN empty_km_before DECIMAL(10,2) NULL",
        "ALTER TABLE trips ADD COLUMN empty_km_source VARCHAR(20) NULL",
        "ALTER TABLE trips ADD COLUMN empty_km_by VARCHAR(120) NULL",
        # Event Management — "Mark as Completed" (any participant) moves a meeting
        # from Upcoming into the History tab (own history for everyone, all-users
        # history for Admin).
        "ALTER TABLE events ADD COLUMN completed_at DATETIME NULL",
        "ALTER TABLE events ADD COLUMN completed_by INT NULL",
        "ALTER TABLE events ADD COLUMN completed_by_name VARCHAR(100) NULL",
        # Plain CREATE INDEX (MySQL 8 has no IF NOT EXISTS for indexes); a re-run
        # fails with "duplicate key name" and is skipped like every other step.
        "CREATE INDEX ix_event_completed_at ON events (completed_at)",
        # Invite inbox — every browser polls the last few minutes of room_summons.
        "CREATE INDEX ix_room_summon_created ON room_summons (created_at)",
        # Admin presence ("last seen"): one index lookup per person instead of
        # scanning every per-minute read row (activity.presence).
        "CREATE INDEX ix_activity_minute_user_last ON activity_minutes (user_key, last_at)",
        # Maintenance By → Vendor is now a real link to the vendor (Our Vendors →
        # View Record), not just the name typed into maintenance_by.
        "ALTER TABLE maintenance_records ADD COLUMN maintenance_by_type VARCHAR(12) NULL",
        "ALTER TABLE maintenance_records ADD COLUMN vendor_id INT NULL",
        "ALTER TABLE maintenance_records ADD CONSTRAINT fk_maintenance_vendor FOREIGN KEY (vendor_id) REFERENCES vendors (id) ON DELETE SET NULL",
        "CREATE INDEX ix_maintenance_records_vendor_id ON maintenance_records (vendor_id)",
        # Activity Log — per-employee timeline/drill-down filters by user_name.
        "CREATE INDEX ix_activity_name_time ON activity_events (user_name, created_at)",
        # Maintenance reminders ("Notify me when this is due again").
        "ALTER TABLE maintenance_records ADD COLUMN remind_at_odometer INT NULL",
        "ALTER TABLE maintenance_records ADD COLUMN remind_soon_sent_at DATETIME NULL",
        "ALTER TABLE maintenance_records ADD COLUMN remind_due_sent_at DATETIME NULL",
        "ALTER TABLE maintenance_records ADD COLUMN invoice_number VARCHAR(100) NULL",
        "ALTER TABLE maintenance_records ADD COLUMN invoice_date DATE NULL",
        # Repair Type can hold several repairs now ("Clutch Plate, Brake Pads").
        "ALTER TABLE maintenance_records MODIFY COLUMN repair_type VARCHAR(1000) NULL",
        # Tyre Inventory — Maintenance By (Vendor / Individual) and Invoice Number.
        "ALTER TABLE tyre_inventory ADD COLUMN maintenance_by VARCHAR(200) NULL",
        "ALTER TABLE tyre_inventory ADD COLUMN maintenance_by_type VARCHAR(12) NULL",
        "ALTER TABLE tyre_inventory ADD COLUMN vendor_id INT NULL",
        "ALTER TABLE tyre_inventory ADD CONSTRAINT fk_tyre_inventory_vendor FOREIGN KEY (vendor_id) REFERENCES vendors (id) ON DELETE SET NULL",
        "CREATE INDEX ix_tyre_inventory_vendor_id ON tyre_inventory (vendor_id)",
        "ALTER TABLE tyre_inventory ADD COLUMN invoice_number VARCHAR(100) NULL",
        # Retread → Move to Inventory: Vendor/Individual, invoice and proof per retread
        "ALTER TABLE tyre_movement_events ADD COLUMN retread_by_type VARCHAR(12) NULL",
        "ALTER TABLE tyre_movement_events ADD COLUMN vendor_id INT NULL",
        "ALTER TABLE tyre_movement_events ADD CONSTRAINT fk_tyre_movement_vendor FOREIGN KEY (vendor_id) REFERENCES vendors (id) ON DELETE SET NULL",
        "CREATE INDEX ix_tyre_movement_events_vendor_id ON tyre_movement_events (vendor_id)",
        "ALTER TABLE tyre_movement_events ADD COLUMN invoice_number VARCHAR(100) NULL",
        "ALTER TABLE tyre_movement_events ADD COLUMN invoice_date DATE NULL",
        "ALTER TABLE tyre_movement_events ADD COLUMN proof_file_name VARCHAR(255) NULL",
        "ALTER TABLE tyre_movement_events ADD COLUMN proof_size_bytes INT NULL",
        "ALTER TABLE tyre_movement_events ADD COLUMN proof_data LONGBLOB NULL",
        "ALTER TABLE tyre_movement_events ADD COLUMN proof_uploaded_by VARCHAR(100) NULL",
        # Our Vendors / Customer List: the picture (Shuffle / No Characters)
        "ALTER TABLE customers ADD COLUMN avatar_style VARCHAR(20) NULL",
        "ALTER TABLE customers ADD COLUMN avatar_seed VARCHAR(40) NULL",
        "ALTER TABLE vendors ADD COLUMN avatar_style VARCHAR(20) NULL",
        "ALTER TABLE vendors ADD COLUMN avatar_seed VARCHAR(40) NULL",
        # Customer Detention: who marked it paid, and an optional proof
        "ALTER TABLE party_halt_recoveries ADD COLUMN marked_by_id INT NULL",
        "ALTER TABLE party_halt_recoveries ADD COLUMN proof_file_name VARCHAR(255) NULL",
        "ALTER TABLE party_halt_recoveries ADD COLUMN proof_size_bytes INT NULL",
        "ALTER TABLE party_halt_recoveries ADD COLUMN proof_data LONGBLOB NULL",
        # Freeze Account (Our Staff)
        "ALTER TABLE staff ADD COLUMN frozen_at DATETIME NULL",
        "ALTER TABLE staff ADD COLUMN frozen_by_name VARCHAR(100) NULL",
        "ALTER TABLE staff ADD COLUMN frozen_reason TEXT NULL",
        # AdBlue is a Cost/KM part again (from Truck's AdBlue History); Manual
        # has its old per-truck AdBlue inputs back.
        "ALTER TABLE running_cost_truck_metrics ADD COLUMN adblue_consume_l_per_km DECIMAL(10,6) NULL",
        "ALTER TABLE running_cost_truck_metrics ADD COLUMN adblue_manufacturer_id INT NULL",
        "ALTER TABLE running_cost_truck_metrics ADD COLUMN adblue_per_km DECIMAL(10,6) NULL",
        "ALTER TABLE running_cost_truck_cost_per_km ADD COLUMN adblue_per_km DECIMAL(12,6) NULL",
        "ALTER TABLE tyre_inventory ADD COLUMN invoice_date DATE NULL",
        "ALTER TABLE tyre_inventory ADD COLUMN proof_file_name VARCHAR(255) NULL",
        "ALTER TABLE tyre_inventory ADD COLUMN proof_size_bytes INT NULL",
        "ALTER TABLE tyre_inventory ADD COLUMN proof_data LONGBLOB NULL",
        # mcp_grants — connected with leave to change things (Claude connector)
        "ALTER TABLE mcp_grants ADD COLUMN can_write TINYINT(1) NOT NULL DEFAULT 0",
    ]
    # Role rename detection must happen BEFORE the enum is expanded: if the column
    # definition already contains 'Yard Staff', the previous intermediate rename
    # (Staff → 'Trip Sheet Coordinator') already ran on this DB.
    _was_intermediate = False
    _rename_done = False
    with engine.connect() as conn:
        try:
            coltype = conn.execute(text(
                "SELECT COLUMN_TYPE FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'staff' "
                "AND COLUMN_NAME = 'software_designation'"
            )).scalar() or ""
            _was_intermediate = "Yard Staff" in coltype
            # Already in final state: has the new role names and none of the old ones.
            # Skip the whole rename block so production restarts never touch data.
            _rename_done = (
                "Trip Sheet Register" in coltype
                and "'Staff'" not in coltype
                and "Trip Sheet Coordinator" not in coltype
            )
        except Exception:
            pass

    if not _rename_done:
        migrations += [
        # Role rename, step 1: expand enums to hold every historical + final value at once
        # (old 'Trip Sheet Coordinator' → 'Yard Staff', old 'Staff' → 'Trip Sheet Register')
        "ALTER TABLE staff MODIFY COLUMN software_designation ENUM('Admin','Fleet Manager','Finance Manager','Tyre Manager','Staff','Trip Sheet Coordinator','Yard Staff','Trip Sheet Register') NOT NULL DEFAULT 'Staff'",
        "ALTER TABLE leave_requests MODIFY COLUMN category ENUM('Driver','Fleet Manager','Tyre Manager','Staff','Trip Sheet Coordinator','Yard Staff','Trip Sheet Register') NOT NULL",
    ]
    # Each statement gets its own connection+commit so a failed ALTER TABLE
    # (e.g. duplicate column) cannot poison subsequent migrations.
    now = _SchemaNow()
    for i, stmt in enumerate(migrations):
        try:
            if _already_in_place(stmt, now.ready()) or _undone_later(i, [*migrations, *_STAFF_HISTORY_DDL], now):
                continue
        except Exception:
            pass        # couldn't read the tables: run it, as before
        try:
            with engine.begin() as conn:
                if _enum_change_drops_data(conn, stmt):
                    continue
                conn.execute(text(stmt))
        except Exception:
            pass
        finally:
            now.forget()

    if not _rename_done:
        # Role rename, step 2: data migration. Must be state-aware because a DB may
        # already have run the intermediate rename (Staff → 'Trip Sheet Coordinator'),
        # in which case remaining 'Trip Sheet Coordinator' rows are ex-Staff, not yard people.
        _rename_map_fresh = [  # DB still on original names
            ("Trip Sheet Coordinator", "Yard Staff"),
            ("Staff", "Trip Sheet Register"),
        ]
        _rename_map_intermediate = [  # DB already ran the previous rename
            ("Trip Sheet Coordinator", "Trip Sheet Register"),
        ]
        rename_map = _rename_map_intermediate if _was_intermediate else _rename_map_fresh
        with engine.connect() as conn:
            for table, col in (("staff", "software_designation"), ("leave_requests", "category")):
                for old, new in rename_map:
                    try:
                        conn.execute(text(
                            f"UPDATE {table} SET {col} = :new WHERE {col} = :old"
                        ), {"new": new, "old": old})
                    except Exception:
                        pass
            # Repair rows blanked by an earlier enum truncation (value not in enum → '')
            for table, col, fallback in (
                ("staff", "software_designation", "Trip Sheet Register"),
                ("leave_requests", "category", "Trip Sheet Register"),
            ):
                try:
                    conn.execute(text(
                        f"UPDATE {table} SET {col} = :fb WHERE {col} = ''"
                    ), {"fb": fallback})
                except Exception:
                    pass
            conn.commit()

        # Role rename, step 3: finalize enums to only the round-1 names
        # (round-2 migration below will update further to the final names)
        _final_enums = [
            "ALTER TABLE staff MODIFY COLUMN software_designation ENUM('Admin','Fleet Manager','Finance Manager','Tyre Manager','Trip Sheet Register','Yard Staff') NOT NULL DEFAULT 'Trip Sheet Register'",
            "ALTER TABLE leave_requests MODIFY COLUMN category ENUM('Driver','Fleet Manager','Tyre Manager','Trip Sheet Register','Yard Staff') NOT NULL",
        ]
        with engine.connect() as conn:
            for stmt in _final_enums:
                try:
                    conn.execute(text(stmt))
                except Exception:
                    pass
            conn.commit()

    # ── Role rename round 2 ──────────────────────────────────────────────────
    # Fleet Manager → Commercial Manager / Assistant Commercial Manager
    # Finance Manager → Accounts
    # Tyre Manager → Maintenance
    # Yard Staff → Yard Supervisor
    _r2_done = False
    with engine.connect() as conn:
        try:
            coltype2 = conn.execute(text(
                "SELECT COLUMN_TYPE FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'staff' "
                "AND COLUMN_NAME = 'software_designation'"
            )).scalar() or ""
            _r2_done = "'Commercial Manager'" in coltype2 and "'Fleet Manager'" not in coltype2
        except Exception:
            pass

    if not _r2_done:
        _r2_expand = [
            "ALTER TABLE staff MODIFY COLUMN software_designation ENUM('Admin','Fleet Manager','Finance Manager','Tyre Manager','Trip Sheet Register','Yard Staff','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Yard Supervisor') NOT NULL DEFAULT 'Trip Sheet Register'",
            "ALTER TABLE leave_requests MODIFY COLUMN category ENUM('Driver','Fleet Manager','Finance Manager','Tyre Manager','Trip Sheet Register','Yard Staff','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Yard Supervisor') NOT NULL",
        ]
        with engine.connect() as conn:
            for stmt in _r2_expand:
                try:
                    conn.execute(text(stmt))
                except Exception:
                    pass
            conn.commit()

        _r2_renames = [
            ("Fleet Manager",    "Commercial Manager"),
            ("Finance Manager",  "Accounts"),
            ("Tyre Manager",     "Maintenance"),
            ("Yard Staff",       "Yard Supervisor"),
        ]
        with engine.connect() as conn:
            for table, col in (("staff", "software_designation"), ("leave_requests", "category")):
                for old, new in _r2_renames:
                    try:
                        conn.execute(text(f"UPDATE {table} SET {col} = :new WHERE {col} = :old"), {"new": new, "old": old})
                    except Exception:
                        pass
            conn.commit()

        _r2_final = [
            "ALTER TABLE staff MODIFY COLUMN software_designation ENUM('Admin','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Trip Sheet Register','Yard Supervisor') NOT NULL DEFAULT 'Trip Sheet Register'",
            "ALTER TABLE leave_requests MODIFY COLUMN category ENUM('Driver','Commercial Manager','Assistant Commercial Manager','Accounts','Maintenance','Trip Sheet Register','Yard Supervisor') NOT NULL",
        ]
        with engine.connect() as conn:
            for stmt in _r2_final:
                try:
                    conn.execute(text(stmt))
                except Exception:
                    pass
            conn.commit()

def _chat_column_exists(conn, table: str, column: str) -> bool:
    return bool(conn.execute(text(
        "SELECT COUNT(*) FROM information_schema.COLUMNS "
        "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = :c"
    ), {"t": table, "c": column}).scalar())


def _keep_customer_history():
    """customer_edit_events outlives a permanent customer delete: drop its old
    ON DELETE CASCADE foreign key to customers (once; nothing to do after)."""
    try:
        with engine.connect() as conn:
            fk = conn.execute(text(
                "SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_edit_events' "
                "AND COLUMN_NAME = 'customer_id' AND REFERENCED_TABLE_NAME = 'customers'"
            )).scalar()
            if fk:
                conn.execute(text(f"ALTER TABLE customer_edit_events DROP FOREIGN KEY `{fk}`"))
                conn.commit()
    except Exception as e:
        print(f"customer_edit_events foreign key not dropped: {e}")


def _run_chat_migrations():
    """Canaan Chat schema, applied idempotently on top of create_all.

    create_all builds the three chat tables on a fresh database but never alters
    existing ones, so this handles installations that already carry an earlier
    draft of the chat schema — which stored message bodies in a plaintext `body`
    TEXT column. That column is migrated into the encrypted `ciphertext` envelope
    and then dropped, so no readable message text is left behind in the database.

    Everything here is in-place and re-runnable. There is deliberately no DROP
    TABLE: a startup path must never be able to destroy a populated table.
    """
    with engine.connect() as conn:
        # -- 1. Add the current columns (ignored when already present) ---------
        additive = [
            "ALTER TABLE chat_conversations ADD COLUMN kind ENUM('direct','group') NOT NULL DEFAULT 'direct'",
            "ALTER TABLE chat_conversations ADD COLUMN title VARCHAR(150) NULL",
            "ALTER TABLE chat_conversations ADD COLUMN direct_key VARCHAR(64) NULL",
            "ALTER TABLE chat_conversations ADD COLUMN last_message_at DATETIME NULL",
            "ALTER TABLE chat_conversations ADD COLUMN updated_at DATETIME NULL",
            # Snapshot of created_by's name at creation time — created_by itself goes
            # NULL if that staff member is later hard-deleted from "Our Staff"; this
            # keeps "who created it" readable regardless.
            "ALTER TABLE chat_conversations ADD COLUMN created_by_name VARCHAR(100) NULL",
            # Group icon — groups only, added once photo upload shipped.
            "ALTER TABLE chat_conversations ADD COLUMN photo_url VARCHAR(255) NULL",
            "ALTER TABLE chat_conversations ADD COLUMN photo_blob LONGBLOB NULL",
            "ALTER TABLE chat_participants ADD COLUMN role ENUM('member','admin') NOT NULL DEFAULT 'member'",
            "ALTER TABLE chat_participants ADD COLUMN last_read_message_id INT NOT NULL DEFAULT 0",
            "ALTER TABLE chat_participants ADD COLUMN muted BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE chat_participants ADD COLUMN left_at DATETIME NULL",
            # Nullable for now: it is backfilled below, then tightened to NOT NULL.
            "ALTER TABLE chat_messages ADD COLUMN ciphertext MEDIUMBLOB NULL",
            "ALTER TABLE chat_messages ADD COLUMN content_type VARCHAR(20) NOT NULL DEFAULT 'text'",
            "ALTER TABLE chat_messages ADD COLUMN reply_to_id INT NULL",
            # Snapshot of the sender's name at send time — see chat_conversations.created_by_name above.
            "ALTER TABLE chat_messages ADD COLUMN sender_name VARCHAR(100) NULL",
            # Voice notes — mime type + duration, added once WhatsApp-style recording shipped.
            "ALTER TABLE chat_messages ADD COLUMN media_mime VARCHAR(100) NULL",
            "ALTER TABLE chat_messages ADD COLUMN media_duration_ms INT NULL",
            # Images/files — original filename + byte size, added once attachments shipped.
            "ALTER TABLE chat_messages ADD COLUMN media_filename VARCHAR(255) NULL",
            "ALTER TABLE chat_messages ADD COLUMN media_size INT NULL",
            # Payment notes — approve/reject decision, added once that workflow shipped.
            "ALTER TABLE chat_messages ADD COLUMN payment_status VARCHAR(20) NULL",
            "ALTER TABLE chat_messages ADD COLUMN payment_decided_by INT NULL",
            "ALTER TABLE chat_messages ADD COLUMN payment_decided_by_name VARCHAR(100) NULL",
            "ALTER TABLE chat_messages ADD COLUMN payment_decided_at DATETIME NULL",
            # Finance's second-stage decision, added once the Payment Requests page shipped.
            "ALTER TABLE chat_messages ADD COLUMN finance_status VARCHAR(20) NULL",
            "ALTER TABLE chat_messages ADD COLUMN finance_decided_by INT NULL",
            "ALTER TABLE chat_messages ADD COLUMN finance_decided_by_name VARCHAR(100) NULL",
            "ALTER TABLE chat_messages ADD COLUMN finance_decided_at DATETIME NULL",
            # "Mark as Paid" — a separate, later action from "Approve for Payment"
            # above, added once the Unpaid/Paid split shipped.
            "ALTER TABLE chat_messages ADD COLUMN paid_by INT NULL",
            "ALTER TABLE chat_messages ADD COLUMN paid_by_name VARCHAR(100) NULL",
            "ALTER TABLE chat_messages ADD COLUMN paid_at DATETIME NULL",
            # Proof-of-payment photo, required to mark a request paid.
            "ALTER TABLE chat_messages ADD COLUMN paid_proof_ciphertext LONGBLOB NULL",
            "ALTER TABLE chat_messages ADD COLUMN paid_proof_mime VARCHAR(100) NULL",
            "ALTER TABLE chat_messages ADD COLUMN edited_at DATETIME NULL",
            "ALTER TABLE chat_messages ADD COLUMN deleted_at DATETIME NULL",
        ]
        for stmt in additive:
            try:
                conn.execute(text(stmt))
            except Exception:
                pass
        conn.commit()

        # Backfill: any payment note created before this migration added
        # payment_status (i.e. while the feature was cosmetic-only, before the
        # approve/reject workflow shipped) would otherwise sit permanently
        # un-actionable — neither party could ever decide it, since the UI's
        # "pending" check would never match a NULL. One run, then a no-op.
        try:
            conn.execute(text(
                "UPDATE chat_messages SET payment_status = 'pending' "
                "WHERE content_type = 'payment' AND payment_status IS NULL AND deleted_at IS NULL"
            ))
            conn.commit()
        except Exception:
            conn.rollback()

        # Backfill name snapshots for rows written before these columns existed,
        # from whichever staff records are still alive today. One-shot and
        # best-effort: a staff member already deleted before this backfill runs
        # is unrecoverable (there was never anywhere the name could have come
        # from), but going forward every new row is written with its snapshot
        # already in place (see routers/chat.py, routers/payment_requests.py).
        backfill_snapshots = [
            "UPDATE chat_conversations c JOIN staff s ON s.id = c.created_by "
            "SET c.created_by_name = s.name WHERE c.created_by_name IS NULL",
            "UPDATE chat_messages m JOIN staff s ON s.id = m.sender_id "
            "SET m.sender_name = s.name WHERE m.sender_name IS NULL",
            "UPDATE chat_messages m JOIN staff s ON s.id = m.payment_decided_by "
            "SET m.payment_decided_by_name = s.name WHERE m.payment_decided_by_name IS NULL",
            "UPDATE chat_messages m JOIN staff s ON s.id = m.finance_decided_by "
            "SET m.finance_decided_by_name = s.name WHERE m.finance_decided_by_name IS NULL",
            "UPDATE chat_messages m JOIN staff s ON s.id = m.paid_by "
            "SET m.paid_by_name = s.name WHERE m.paid_by_name IS NULL",
        ]
        for stmt in backfill_snapshots:
            try:
                conn.execute(text(stmt))
                conn.commit()
            except Exception:
                conn.rollback()

        # -- 2. Carry legacy values across before the old columns go ----------
        if _chat_column_exists(conn, "chat_conversations", "is_group"):
            try:
                conn.execute(text(
                    "UPDATE chat_conversations SET kind = IF(is_group = 1, 'group', 'direct')"
                ))
            except Exception:
                pass
        if _chat_column_exists(conn, "chat_conversations", "name"):
            try:
                conn.execute(text(
                    "UPDATE chat_conversations SET title = name WHERE title IS NULL"
                ))
            except Exception:
                pass
        conn.commit()

        # Encrypt any plaintext bodies from the earlier draft schema. Done in
        # Python because only the app holds the key. Batched so a large table
        # cannot exhaust memory.
        if _chat_column_exists(conn, "chat_messages", "body"):
            from chat_crypto import encrypt_message
            while True:
                rows = conn.execute(text(
                    "SELECT id, conversation_id, sender_id, body FROM chat_messages "
                    "WHERE ciphertext IS NULL AND body IS NOT NULL LIMIT 500"
                )).fetchall()
                if not rows:
                    break
                for msg_id, conv_id, sender_id, body in rows:
                    try:
                        envelope = encrypt_message(
                            body or "", conversation_id=conv_id, sender_id=sender_id
                        )
                    except Exception:
                        continue
                    conn.execute(
                        text("UPDATE chat_messages SET ciphertext = :ct WHERE id = :id"),
                        {"ct": envelope, "id": msg_id},
                    )
                conn.commit()
            _log.info("Canaan Chat: migrated legacy plaintext message bodies to encrypted storage.")

        # Any row still without a body (shouldn't happen) gets an empty envelope
        # so the NOT NULL tightening below cannot fail.
        try:
            from chat_crypto import encrypt_message
            orphans = conn.execute(text(
                "SELECT id, conversation_id, sender_id FROM chat_messages WHERE ciphertext IS NULL"
            )).fetchall()
            for msg_id, conv_id, sender_id in orphans:
                conn.execute(
                    text("UPDATE chat_messages SET ciphertext = :ct WHERE id = :id"),
                    {"ct": encrypt_message("", conversation_id=conv_id, sender_id=sender_id), "id": msg_id},
                )
            conn.commit()
        except Exception:
            pass

        # -- 3. Retire the legacy columns -------------------------------------
        for table, column in (
            ("chat_messages", "body"),          # plaintext — must not survive
            ("chat_conversations", "is_group"),
            ("chat_conversations", "name"),
        ):
            if _chat_column_exists(conn, table, column):
                try:
                    conn.execute(text(f"ALTER TABLE {table} DROP COLUMN {column}"))
                except Exception:
                    pass
        conn.commit()

        # -- 4. Constraints and indexes ---------------------------------------
        # A deleted staff member must not take their messages out of everyone
        # else's threads, so sender_id becomes nullable with ON DELETE SET NULL
        # (the earlier draft had NOT NULL + ON DELETE CASCADE).
        try:
            fk = conn.execute(text(
                "SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_messages' "
                "AND COLUMN_NAME = 'sender_id' AND REFERENCED_TABLE_NAME = 'staff'"
            )).scalar()
            if fk:
                conn.execute(text(f"ALTER TABLE chat_messages DROP FOREIGN KEY `{fk}`"))
            conn.execute(text("ALTER TABLE chat_messages MODIFY COLUMN sender_id INT NULL"))
            conn.execute(text(
                "ALTER TABLE chat_messages ADD CONSTRAINT fk_chat_message_sender "
                "FOREIGN KEY (sender_id) REFERENCES staff (id) ON DELETE SET NULL"
            ))
            conn.commit()
        except Exception:
            conn.rollback()

        final = [
            # Widening MEDIUMBLOB -> LONGBLOB is safe on a populated table: MySQL
            # copies every existing byte unchanged, no truncation. Needed so a
            # 25 MB attachment (the app-wide upload standard) fits the envelope.
            "ALTER TABLE chat_messages MODIFY COLUMN ciphertext LONGBLOB NOT NULL",
            "ALTER TABLE chat_participants MODIFY COLUMN last_read_message_id INT NOT NULL DEFAULT 0",
            # Indexes behind the two hot paths (conversation list, history paging).
            "CREATE INDEX ix_chat_message_conv_id ON chat_messages (conversation_id, id)",
            "CREATE INDEX ix_chat_participant_staff ON chat_participants (staff_id, conversation_id)",
            "CREATE INDEX ix_chat_conversations_last_message_at ON chat_conversations (last_message_at)",
            # Makes "open a DM with X" idempotent under concurrent requests.
            "CREATE UNIQUE INDEX uq_chat_direct_key ON chat_conversations (direct_key)",
            "ALTER TABLE chat_participants ADD CONSTRAINT uq_chat_participant UNIQUE (conversation_id, staff_id)",
            # A deleted staff member must not strand a payment note's decision
            # metadata pointing at a nonexistent row — same ON DELETE SET NULL
            # rule already applied to sender_id above.
            "ALTER TABLE chat_messages ADD CONSTRAINT fk_chat_message_payment_decided_by "
            "FOREIGN KEY (payment_decided_by) REFERENCES staff (id) ON DELETE SET NULL",
            "ALTER TABLE chat_messages ADD CONSTRAINT fk_chat_message_finance_decided_by "
            "FOREIGN KEY (finance_decided_by) REFERENCES staff (id) ON DELETE SET NULL",
            "ALTER TABLE chat_messages ADD CONSTRAINT fk_chat_message_paid_by "
            "FOREIGN KEY (paid_by) REFERENCES staff (id) ON DELETE SET NULL",
        ]
        for stmt in final:
            try:
                conn.execute(text(stmt))
            except Exception:
                pass
        conn.commit()


# Run by _run_staff_history_migrations; also read by _run_schema_migrations,
# whose older definitions of the same columns these replace (_undone_later).
_STAFF_HISTORY_DDL = (
    "ALTER TABLE tyre_inventory ADD COLUMN retread_flagged_at DATETIME NULL",
    "ALTER TABLE tyre_inventory ADD COLUMN retread_flagged_by VARCHAR(100) NULL",
    "ALTER TABLE tyre_inventory ADD COLUMN discarded_at DATETIME NULL",
    "ALTER TABLE tyre_inventory ADD COLUMN discarded_by VARCHAR(100) NULL",
    "ALTER TABLE tyre_inventory ADD COLUMN discard_reason TEXT NULL",
    "ALTER TABLE tyre_inventory ADD COLUMN sold_with_truck_at DATETIME NULL",
    "ALTER TABLE trucks ADD COLUMN disposal_type VARCHAR(10) NULL",
    "ALTER TABLE trucks ADD COLUMN sold_date DATE NULL",
    "ALTER TABLE trucks ADD COLUMN sold_odometer INT NULL",
    "ALTER TABLE trucks ADD COLUMN sold_note TEXT NULL",
    "ALTER TABLE trucks ADD COLUMN sold_by_name VARCHAR(100) NULL",
    "ALTER TABLE truck_edit_events MODIFY COLUMN event ENUM('Truck Created','Truck Edited','Truck Deleted',"
    "'Truck Restored','Truck Sold') NOT NULL",
    "ALTER TABLE tyre_movement_events MODIFY COLUMN event ENUM('Flagged for Retreading','Moved to Inventory',"
    "'Flagged as Discarded','Restored from Discard','Sold with Truck') NOT NULL",
    "ALTER TABLE staff_attendance ADD COLUMN auto_closed BOOLEAN NOT NULL DEFAULT 0",
    "ALTER TABLE staff_attendance ADD COLUMN closed_by VARCHAR(10) NULL",
    "ALTER TABLE trips ADD COLUMN use_yard_cfs BOOLEAN NOT NULL DEFAULT 0",
    "ALTER TABLE trips ADD COLUMN use_custom_route BOOLEAN NOT NULL DEFAULT 0",
    "ALTER TABLE trips ADD COLUMN customer_destination_id INT NULL",
    "ALTER TABLE trips ADD COLUMN use_custom_customer BOOLEAN NOT NULL DEFAULT 0",
    "ALTER TABLE trips ADD COLUMN custom_customer_name VARCHAR(200) NULL",
    "ALTER TABLE deletion_approval_requests MODIFY COLUMN resource_type "
    "ENUM('FuelLog','MaintenanceRecord','Trip','Driver','Truck','Staff','Customer','Vendor','TyreInventory','CfsYardEntry','AdBlueLog') NOT NULL",
    # (CfsYardEntry: Our Facilities — a non-Admin's CFS / Yard rename goes through Edit Approvals)
    "ALTER TABLE edit_approval_requests MODIFY COLUMN resource_type "
    "ENUM('Customer','Vendor','BookingSheet','TripSheet','TripData','Trip','FuelLog','Driver','Truck','MaintenanceRecord','AdBlueLog','CfsYardEntry') NOT NULL",
    "ALTER TABLE tyre_movement_events ADD COLUMN retread_done_by VARCHAR(200) NULL",
    "ALTER TABLE activity_minutes ADD COLUMN first_at DATETIME NULL",
    "ALTER TABLE activity_minutes ADD COLUMN last_at DATETIME NULL",
    "ALTER TABLE cfs_yard_entries ADD COLUMN deleted_at DATETIME NULL",
    "ALTER TABLE deletion_approval_requests ADD COLUMN requester_seen_at DATETIME NULL",
    "ALTER TABLE edit_approval_requests ADD COLUMN requester_seen_at DATETIME NULL",
    "ALTER TABLE maintenance_requests ADD COLUMN resubmit_count INT NOT NULL DEFAULT 0",
    "ALTER TABLE maintenance_requests ADD COLUMN previous_reject_reason TEXT NULL",
    "ALTER TABLE maintenance_requests ADD COLUMN resubmitted_at DATETIME NULL",
    # Diesel fill mileage check (fuel_check.py, 2026-12-09).
    "ALTER TABLE fuel_logs ADD COLUMN mileage_flag VARCHAR(10) NULL",
    "ALTER TABLE fuel_logs ADD COLUMN mileage_pct DECIMAL(6,1) NULL",
    "ALTER TABLE fuel_logs ADD COLUMN mileage_normal DECIMAL(6,2) NULL",
    "ALTER TABLE fuel_logs ADD COLUMN mileage_reason VARCHAR(300) NULL",
    "ALTER TABLE fuel_logs ADD COLUMN mileage_flag_by VARCHAR(100) NULL",
    # Driver app "Mark as Started" (2026-12-15).
    "ALTER TABLE trips ADD COLUMN driver_started_at DATETIME NULL",
    "ALTER TABLE trips ADD COLUMN driver_completed_at DATETIME NULL",
    # Driver app Start Trip: "Received Advance" (2026-12-20).
    "ALTER TABLE trips ADD COLUMN driver_received_advance DECIMAL(10,2) NULL",
    "ALTER TABLE trips ADD COLUMN driver_end_advance DECIMAL(10,2) NULL",
    # Driver app: On Halt days marked during the trip (2026-12-21).
    "ALTER TABLE trips ADD COLUMN driver_halt_days INT NULL",
    "ALTER TABLE trip_driver_readings ADD COLUMN km_check VARCHAR(8) NULL",
    "ALTER TABLE trip_driver_readings ADD COLUMN ref_km INT NULL",
    "ALTER TABLE trip_driver_expense_entries ADD COLUMN edits JSON NULL",
    # Driver app Fuel: the rupees on the diesel bill (2026-12-19).
    "ALTER TABLE driver_fuel_fills ADD COLUMN amount DECIMAL(10,2) NULL",
    # ...and the diesel rate per litre, typed before the odometer (2026-12-20).
    "ALTER TABLE driver_fuel_fills ADD COLUMN rate DECIMAL(8,2) NULL",
    # The office can correct a driver's fill, shown as "Edited by ..." (2026-12-20).
    "ALTER TABLE driver_fuel_fills ADD COLUMN edited_by VARCHAR(100) NULL",
    "ALTER TABLE driver_fuel_fills ADD COLUMN edited_at DATETIME NULL",
    "ALTER TABLE driver_fuel_fills ADD COLUMN driver_values JSON NULL",
    # The app's AdBlue tab sends its fills to the same table (2026-12-20).
    "ALTER TABLE driver_fuel_fills ADD COLUMN fluid VARCHAR(8) NOT NULL DEFAULT 'DIESEL'",
    "CREATE INDEX ix_driver_fuel_fills_fluid ON driver_fuel_fills (fluid)",
    # Our Facilities → Fuel Stations: the fuel log Fuel Station list (2026-12-20).
    "ALTER TABLE cfs_yard_entries MODIFY COLUMN kind ENUM('CFS','YARD','FUEL') NOT NULL",
    "ALTER TABLE cfs_yard_entries ADD COLUMN added_from VARCHAR(200) NULL",
)


def _run_staff_history_migrations():
    """Make sure historical records survive a staff member being hard-deleted
    from "Our Staff" (routers/staff.py's DELETE is a real DELETE, not a
    deactivation). Two independent fixes:

    1. staff_attendance.staff_id was ON DELETE CASCADE — deleting a staff row
       destroyed their entire attendance history outright. Switched to SET
       NULL, with a staff_name snapshot so the record still reads sensibly
       once staff_id is gone.
    2. compensation_transactions.person_id has no FK at all (shared between
       drivers and staff), so it was never at risk of being deleted or nulled
       — but it also never stored a name, so once the driver/staff record was
       later removed there was no way left to display who the transaction was
       for. Added person_name for the same reason.

    Idempotent and re-run on every startup, like _run_chat_migrations above.
    """
    with engine.connect() as conn:
        try:
            conn.execute(text("ALTER TABLE staff_attendance ADD COLUMN staff_name VARCHAR(100) NULL"))
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE compensation_transactions ADD COLUMN person_name VARCHAR(100) NULL"))
        except Exception:
            pass
        now = _SchemaNow()
        for i, ddl in enumerate(_STAFF_HISTORY_DDL):
            # Skip what's already in place (see _SchemaNow); unsure -> run it.
            try:
                if _already_in_place(ddl, now.ready()) or _undone_later(i, _STAFF_HISTORY_DDL, now):
                    continue
            except Exception:
                pass
            # Re-running is expected on every deploy; only "already exists" is ignored.
            if _enum_change_drops_data(conn, ddl):
                continue
            try:
                conn.execute(text(ddl))
            except Exception as exc:
                if "Duplicate column" not in str(exc):
                    raise
            finally:
                now.forget()
        # Index + FK for trips.customer_destination_id — "already exists" on
        # every later start, so each is tried on its own and failures ignored.
        for ddl in (
            "CREATE INDEX ix_trips_customer_destination_id ON trips (customer_destination_id)",
            "ALTER TABLE trips ADD CONSTRAINT fk_trips_customer_destination FOREIGN KEY (customer_destination_id) "
            "REFERENCES customer_destinations(id) ON DELETE SET NULL",
        ):
            try:
                conn.execute(text(ddl))
            except Exception:
                pass
        # cfs_yard_entries used to enforce (kind, name) uniqueness at the DB
        # level, which would block re-adding a name after it's soft-deleted
        # (restore/archive flow below) — dropped in favor of the app-level
        # check in routers/cfs_yard.py that already ignores deleted rows.
        try:
            conn.execute(text("ALTER TABLE cfs_yard_entries DROP INDEX uq_cfs_yard_kind_name"))
        except Exception:
            pass
        # Seed the shared Manage Tyres remark pills with the original defaults.
        # INSERT IGNORE skips anything already present, so re-running is safe.
        for scenario, texts in (
            ("Attachment", ["New Tyre Fitted", "Retreaded Tyre Reused", "Replacement", "Spare Fitted"]),
            ("Removal", ["Puncture", "Powder Work", "LHS to RHS to LHS", "Tyre Side Change", "Retreading",
                         "Tyre Busted", "Tyre Air Fault", "Tyre Side Wall Crack", "Speedometer Issue", "Tyre Rotation"]),
            ("Swap", ["Tyre Rotation", "LHS to RHS to LHS", "Tyre Side Change", "Wear Balancing", "Preventive Rotation"]),
        ):
            for remark in texts:
                conn.execute(text(
                    "INSERT IGNORE INTO tyre_remark_presets (scenario, `text`, created_by, created_at) "
                    "VALUES (:scenario, :remark, 'System', NOW())"
                ), {"scenario": scenario, "remark": remark})
        # Condition follows retread_count (0 = New, 1+ = Rethreaded). Idempotent.
        conn.execute(text(
            "UPDATE tyre_inventory SET `condition` = CASE WHEN retread_count > 0 THEN 'Rethreaded' ELSE 'New' END"
        ))
        # Seed cfs_yard_entries with the directory that used to be hardcoded in
        # lib/lane-places.ts — one-time. cfs_yard_entries has no unique
        # constraint on (kind, name) (dropped above to allow reusing a name
        # after a soft delete), so INSERT IGNORE can no longer dedupe this —
        # checked against existing (kind, name) pairs in Python instead.
        existing_cfs_yard_pairs = {
            (row[0], row[1].strip().lower())
            for row in conn.execute(text("SELECT kind, name FROM cfs_yard_entries")).fetchall()
        }
        for kind, names in (
            ("CFS", [
                "A.S. Shipping Agencies Pvt. Ltd. – CFS", "Central Warehousing Corporation – CFS",
                "Chola Logistiks Pvt. Ltd. – CFS", "Container Corporation of India Ltd. – CFS",
                "DahNay Tuticorin Terminal Pvt. Ltd. – CFS", "Diamond CFS Park",
                "DP World Multimodal Logistics Pvt. Ltd. – CFS", "Hari & Co. – CFS",
                "Indev Infra Pvt. Ltd. – CFS", "KSPS CFS Park Pvt. Ltd.",
                "Prompt Terminals Pvt. Ltd. – CFS", "Raja Agencies – CFS", "Sans CFS Ltd.",
                "SEC Services Pvt. Ltd. – CFS", "SICAL Multimodal & Rail Transport Ltd. – CFS",
                "St. John Freight Systems Ltd. – ICD Division", "Vilsons CFS",
            ]),
            ("YARD", [
                "St Anthony Empty Container Yard", "Sravan Yard (Maersk Yard)", "Zircon Marine 1",
                "Zircon Marine 2", "Zircon Marine 3", "Gloden Horn Container MSC Yard",
                "Gloden Horn Container CMCA Yard", "ACT Container Yard", "Blue Berkhs Container Yard",
                "Indu Bharat Container Yard", "Blue Ocean Yard", "Vilsons Container Yard",
                "Empezar Container Yard", "Dimaond Container Yard",
            ]),
        ):
            for name in names:
                key = (kind, name.strip().lower())
                if key in existing_cfs_yard_pairs:
                    continue
                conn.execute(text(
                    "INSERT INTO cfs_yard_entries (kind, name, version) VALUES (:kind, :name, 1)"
                ), {"kind": kind, "name": name})
                existing_cfs_yard_pairs.add(key)

        # Seed Vendor Categories — used to require running
        # scripts/add_vendor_categories.py by hand after every fresh deploy.
        # vendor_categories.name is UNIQUE, so INSERT IGNORE skips anything
        # already present (including anything since renamed), safe to re-run.
        for name in (
            "TYRE RETREADER", "ADBLUE VENDOR", "SPARES",
            "MECHANICAL & ELECTRICAL WORKSHOP", "TRANSPORT CONTRACTOR",
            "ACCIDENT WORK", "FC WORK", "TOLL", "ENGINE WORKSHOP",
        ):
            conn.execute(text(
                "INSERT IGNORE INTO vendor_categories (name, version, created_at, updated_at) "
                "VALUES (:name, 1, NOW(), NOW())"
            ), {"name": name})

        # Seed Maintenance Categories — used to require running
        # scripts/add_maintenance_categories.py by hand. Same UNIQUE-name
        # dedupe as Vendor Categories above.
        for name in (
            "ACCIDENT WORK", "AMC", "BRAKE SYSTEM", "CABIN", "CHASSIS & AXLE",
            "DIFFERENTIAL", "ELECTRICAL", "ENGINE", "FABRICATION & WELDING WORK",
            "FC WORK", "NEUMATIC", "STEERING UNIT", "SUSPENSION WORK", "TRANSVISION",
        ):
            conn.execute(text(
                "INSERT IGNORE INTO maintenance_categories (name, version, created_at, updated_at) "
                "VALUES (:name, 1, NOW(), NOW())"
            ), {"name": name})
        conn.commit()

        # Seed Maintenance Category Repairs under the categories just above —
        # used to require running scripts/add_maintenance_category_repairs.py
        # by hand. maintenance_category_repairs has no unique constraint on
        # name (repairs are only unique per category), so dedupe here against
        # existing (category_id, name) pairs instead of relying on INSERT IGNORE.
        category_ids_by_name = {
            row[0]: row[1]
            for row in conn.execute(text("SELECT name, id FROM maintenance_categories")).fetchall()
        }
        existing_repair_pairs = {
            (row[0], row[1].strip().lower())
            for row in conn.execute(text("SELECT category_id, name FROM maintenance_category_repairs")).fetchall()
        }
        for category_name, repair_names in (
            ("CABIN", ["Cabin Lift Jockey", "Cabin Front Shock Absorber", "Cabin Rear Shock Absorber", "First Axle Shock Absorber"]),
            ("ENGINE", ["Engine Oil Change – Local", "Engine Oil – Company Service", "Half Engine Work", "Full Engine Work", "Nozzle Work", "Diesel Feed Pump"]),
            ("TRANSVISION", ["Gearbox Work", "Propeller Shaft", "Oil Service", "Clutch Pedal", "Clutch Booster", "Clutch Work"]),
            ("DIFFERENTIAL", ["Crown & Pinion Work", "Axle Shaft", "Oil Service"]),
            ("NEUMATIC", ["Air Dryer", "Air Compressor", "Dual Brake Valve", "RG2 Valve", "Load Sensing Valve", "Distributor Valve", "Quick Release Valve", "Lift Axle Control Valve", "Air Hose", "Hose Crimping Work"]),
            ("SUSPENSION WORK", ["Pin & Bush Work", "Leaf Spring Work", "Cabin Shock Absorber", "Lift Axle Shock Absorber"]),
            ("STEERING UNIT", ["Power Steering Pump", "Steering Box", "Steering Column", "Oil Service"]),
            ("ELECTRICAL", ["New Starter Motor", "Starter Motor O/H", "New Alternator", "Alternator O/H", "Wiring Work", "Light Fitting Work", "Relay", "EDC Work", "New Electrical Line Installation"]),
            ("BRAKE SYSTEM", ["Brake Master Cylinder", "Brake Lining", "Brake Booster Cylinder", "Brake Pedal Cylinder"]),
            ("CHASSIS & AXLE", ["Chassis Bend Checkup", "Axle Work", "Hub Grease"]),
            ("ACCIDENT WORK", ["Major", "Minor"]),
            ("FABRICATION & WELDING WORK", ["Fabrication Work", "Welding Work"]),
            ("FC WORK", ["Water Service", "Painting Work", "RTO Work"]),
        ):
            cat_id = category_ids_by_name.get(category_name)
            if cat_id is None:
                continue
            for repair_name in repair_names:
                key = (cat_id, repair_name.strip().lower())
                if key in existing_repair_pairs:
                    continue
                conn.execute(text(
                    "INSERT INTO maintenance_category_repairs (category_id, name, version, created_at, updated_at) "
                    "VALUES (:cat_id, :name, 1, NOW(), NOW())"
                ), {"cat_id": cat_id, "name": repair_name})
                existing_repair_pairs.add(key)
        conn.commit()

        # Backfill names for rows written before these columns existed, from
        # whichever staff/driver records are still alive today (best-effort —
        # see the equivalent note in _run_chat_migrations).
        backfill = [
            "UPDATE staff_attendance a JOIN staff s ON s.id = a.staff_id "
            "SET a.staff_name = s.name WHERE a.staff_name IS NULL",
            "UPDATE compensation_transactions t JOIN staff s ON s.id = t.person_id "
            "SET t.person_name = s.name WHERE t.person_type = 'staff' AND t.person_name IS NULL",
            "UPDATE compensation_transactions t JOIN drivers d ON d.id = t.person_id "
            "SET t.person_name = d.name WHERE t.person_type = 'driver' AND t.person_name IS NULL",
        ]
        for stmt in backfill:
            try:
                conn.execute(text(stmt))
                conn.commit()
            except Exception:
                conn.rollback()

        # staff_attendance.staff_id: CASCADE -> SET NULL, and nullable so a
        # deleted staff member's rows survive instead of vanishing with them.
        try:
            fk = conn.execute(text(
                "SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE "
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'staff_attendance' "
                "AND COLUMN_NAME = 'staff_id' AND REFERENCED_TABLE_NAME = 'staff'"
            )).scalar()
            if fk:
                conn.execute(text(f"ALTER TABLE staff_attendance DROP FOREIGN KEY `{fk}`"))
            conn.execute(text("ALTER TABLE staff_attendance MODIFY COLUMN staff_id INT NULL"))
            conn.execute(text(
                "ALTER TABLE staff_attendance ADD CONSTRAINT fk_staff_attendance_staff "
                "FOREIGN KEY (staff_id) REFERENCES staff (id) ON DELETE SET NULL"
            ))
            conn.commit()
        except Exception:
            conn.rollback()


def _widen_blob_columns():
    """Widen document BLOB columns MEDIUMBLOB (16 MB) → LONGBLOB (up to 4 GB) so the
    standardized 25 MB upload limit is not truncated at the old ceiling.

    Safety properties (important because production already holds files):
    - MEDIUMBLOB → LONGBLOB is a *widening* conversion: MySQL copies every existing
      byte unchanged. There is no truncation and no corruption of stored files.
    - The columns stay NULL-able exactly as before (plain LONGBLOB, no NOT NULL added).
    - A blob-type change forces a full table copy, so this runs ONLY when a column is
      not already LONGBLOB. On a DB that's already widened it does nothing (no re-copy,
      no lock), making backend restarts cheap and safe.
    - Each column is handled independently in its own try/except; one failure never
      leaves the rest unwidened and never aborts startup.
    """
    blob_targets = [
        ("trucks",    "photo_blob"),
        ("trucks",    "rc_document_blob"),
        ("trucks",    "fc_document_blob"),
        ("trucks",    "road_tax_document_blob"),
        ("trucks",    "insurance_document_proof_blob"),
        ("trucks",    "national_permit_proof_blob"),
        ("trucks",    "local_permit_proof_blob"),
        ("trucks",    "pollution_certificate_blob"),
        ("drivers",   "photo_blob"),
        ("drivers",   "aadhaar_blob"),
        ("drivers",   "license_blob"),
        ("staff",     "photo_blob"),
        ("staff",     "aadhar_document_blob"),
        ("customers", "photo_blob"),
    ]
    with engine.connect() as conn:
        for table, column in blob_targets:
            try:
                current_type = conn.execute(text(
                    "SELECT DATA_TYPE FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = :c"
                ), {"t": table, "c": column}).scalar()
                # Column missing (fresh DB — create_all made it LONGBLOB already) or
                # already widened → skip. Only convert genuine narrower blob types.
                if current_type is None or current_type.lower() == "longblob":
                    continue
                conn.execute(text(f"ALTER TABLE `{table}` MODIFY COLUMN `{column}` LONGBLOB NULL"))
                conn.commit()
                print(f"[migration] widened {table}.{column} ({current_type} → longblob)")
            except Exception as e:
                # Never block startup; log and continue with the next column.
                print(f"[migration] skip widening {table}.{column}: {e}")


def _move_sheet_photos_to_disk():
    """Snap To Fill first kept photos in the database (trip_sheet_photos, local
    only, 2026-12-25). Now they are files on the server (trip_papers.py): move
    any left there into trip_papers as "Actual Trip Sheet", then drop the old
    table once it is empty."""
    try:
        from sqlalchemy import inspect as _inspect
        if "trip_sheet_photos" not in _inspect(engine).get_table_names():
            return
        import trip_papers
        from routers.files import _sniff_mime
        moved = 0
        with engine.connect() as conn:
            rows = conn.execute(text("SELECT id, trip_id, photo, taken_by, created_at FROM trip_sheet_photos ORDER BY id")).all()
            for pid, trip_id, photo, taken_by, created_at in rows:
                if photo:
                    mime = _sniff_mime(photo) or "image/jpeg"
                    rel = trip_papers.save(trip_id, photo, mime)
                    conn.execute(text(
                        "INSERT INTO trip_papers (trip_id, kind, file_path, file_size, mime, taken_by, created_at) "
                        "VALUES (:t, 'sheet', :p, :s, :m, :b, :c)"),
                        {"t": trip_id, "p": rel, "s": len(photo), "m": mime, "b": taken_by, "c": created_at})
                conn.execute(text("DELETE FROM trip_sheet_photos WHERE id = :i"), {"i": pid})
                conn.commit()
                moved += 1
            if not conn.execute(text("SELECT COUNT(*) FROM trip_sheet_photos")).scalar():
                conn.execute(text("DROP TABLE trip_sheet_photos"))
                conn.commit()
        if moved:
            print(f"[migration] moved {moved} Trip Sheet photo(s) from the database to {trip_papers.papers_dir()}")
    except Exception as e:
        print(f"[migration] skip moving Trip Sheet photos: {e}")


_run_schema_migrations()
_keep_customer_history()
_run_chat_migrations()
_run_staff_history_migrations()
_widen_blob_columns()
_move_sheet_photos_to_disk()


def _backfill_activity_anonymous():
    try:
        import activity_tracker
        fixed = activity_tracker.backfill_anonymous_logins()
        if fixed:
            print(f"[migration] activity log: attributed {fixed} previously-anonymous login/logout event(s)")
    except Exception as e:
        print(f"[migration] skip activity backfill: {e}")


_backfill_activity_anonymous()


def _backfill_maintenance_vendor_links():
    """Older maintenance records saved Maintenance By as plain text. Link each
    one to a vendor when its text matches exactly ONE vendor's name (ignoring
    case/spaces) — so it shows under Our Vendors → View Record. Ambiguous or
    unmatched records are left untouched rather than guessed. Only looks at
    records never linked or classified, so it's a cheap no-op once done."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        candidates = (
            db.query(models.MaintenanceRecord)
            .filter(models.MaintenanceRecord.vendor_id.is_(None),
                    models.MaintenanceRecord.maintenance_by_type.is_(None),
                    models.MaintenanceRecord.maintenance_by.isnot(None))
            .all()
        )
        if not candidates:
            return
        by_name: dict[str, list[int]] = {}
        for vid, name in db.query(models.Vendor.id, models.Vendor.name).filter(models.Vendor.deleted_at.is_(None)):
            by_name.setdefault(" ".join((name or "").split()).lower(), []).append(vid)
        linked = 0
        for r in candidates:
            ids = by_name.get(" ".join(r.maintenance_by.split()).lower(), [])
            if len(ids) == 1:
                r.vendor_id = ids[0]
                r.maintenance_by_type = "Vendor"
                linked += 1
        db.commit()
        if linked:
            print(f"[migration] maintenance records: linked {linked} to their vendor by name")
    except Exception as e:
        db.rollback()
        print(f"[migration] skip maintenance vendor backfill: {e}")
    finally:
        db.close()


_backfill_maintenance_vendor_links()


def _repair_blank_approval_types():
    """Repair approval requests whose resource_type was wiped to '' by the old
    ENUM-narrowing migrations (see _enum_change_drops_data). A row only gets a
    type back when exactly ONE candidate type has a record with that
    resource_id whose name matches the saved resource_name — otherwise it is
    left blank rather than guessed.

    Deletion requests that were marked Approved while blank never actually
    deleted anything (no branch matched ''), so the record is still live. Those
    are re-opened to Pending — with a note — for an Admin to approve again;
    nothing is deleted automatically here."""
    from database import SessionLocal

    def norm(v) -> str:
        return " ".join(str(v or "").split()).lower()

    def has(name: str, *keys) -> bool:
        return any(norm(k) and norm(k) in name for k in keys)

    def matches(db, rtype: str, rid: int, name: str):
        """(matched, record) for one candidate type."""
        if rtype == "Trip":
            r = db.get(models.Trip, rid)
            return bool(r) and (name in (norm(r.booking_reference_no), norm(r.trip_id)) or has(name, r.booking_reference_no)), r
        if rtype == "Driver":
            r = db.get(models.Driver, rid)
            return bool(r) and has(name, r.name, r.driver_id), r
        if rtype == "Truck":
            r = db.get(models.Truck, rid)
            return bool(r) and has(name, r.registration_number, r.truck_id), r
        if rtype == "Staff":
            r = db.get(models.Staff, rid)
            return bool(r) and has(name, r.name, r.staff_id), r
        if rtype == "Customer":
            r = db.get(models.Customer, rid)
            return bool(r) and has(name, r.name), r
        if rtype == "Vendor":
            r = db.get(models.Vendor, rid)
            return bool(r) and has(name, r.name), r
        if rtype == "TyreInventory":
            r = db.get(models.TyreInventory, rid)
            return bool(r) and has(name, r.tyre_number), r
        if rtype == "CfsYardEntry":
            r = db.get(models.CfsYardEntry, rid)
            return bool(r) and has(name, r.name), r
        if rtype == "FuelLog":
            r = db.get(models.FuelLog, rid)
            return bool(r) and name.startswith("fuel log"), r
        return False, None

    targets = (
        ("deletion_approval_requests",
         ("Trip", "Driver", "Truck", "Staff", "Customer", "Vendor", "TyreInventory", "CfsYardEntry")),
        ("edit_approval_requests", ("Trip", "FuelLog", "Driver", "Truck")),
    )
    db = SessionLocal()
    try:
        for table, candidates in targets:
            rows = db.execute(text(
                f"SELECT id, resource_id, resource_name, status FROM {table} "
                "WHERE resource_type = '' OR resource_type IS NULL"
            )).fetchall()
            fixed = reopened = 0
            unresolved = []
            for row_id, rid, rname, status in rows:
                name = norm(rname)
                hits = []
                for t in candidates:
                    ok, rec = matches(db, t, rid, name)
                    if ok:
                        hits.append((t, rec))
                if len(hits) != 1:
                    unresolved.append(row_id)
                    continue
                rtype, rec = hits[0]
                # Conditional updates: on production several app processes can
                # run this at the same moment — only the first one applies.
                res = db.execute(text(
                    f"UPDATE {table} SET resource_type = :t WHERE id = :i AND (resource_type = '' OR resource_type IS NULL)"
                ), {"t": rtype, "i": row_id})
                if not res.rowcount:
                    continue
                fixed += 1
                if (table == "deletion_approval_requests" and status == "Approved"
                        and getattr(rec, "deleted_at", "n/a") is None):
                    db.execute(text(
                        "UPDATE deletion_approval_requests SET status = 'Pending', approved_at = NULL, "
                        "admin_note = CONCAT(COALESCE(CONCAT(admin_note, ' — '), ''), :note, "
                        "COALESCE(CONCAT(' (first approved by ', approved_by_name, ')'), '')), "
                        "approved_by_name = NULL WHERE id = :i AND status = 'Approved'"
                    ), {"i": row_id, "note": "Re-opened automatically: an earlier approval didn't take effect "
                                            "because of a data bug. Please approve it again."})
                    reopened += 1
            db.commit()
            if fixed or unresolved:
                print(f"[migration] {table}: restored the type on {fixed} request(s), "
                      f"re-opened {reopened} approval(s) that never took effect"
                      + (f"; could not identify {len(unresolved)} (ids {unresolved[:20]})" if unresolved else ""))
    except Exception as e:
        db.rollback()
        print(f"[migration] skip approval type repair: {e}")
    finally:
        db.close()


_repair_blank_approval_types()


def _resync_pricing_route_labels():
    """Routes renamed before the destination-update endpoint re-synced labels
    left Customer Pricing / Final Customer Pricing showing the old route name.
    Copy the linked route's current label back onto them. A single UPDATE
    per table that touches nothing once the labels already agree."""
    total = 0
    try:
        with engine.begin() as conn:
            for table in ("customer_pricing", "final_customer_pricing"):
                total += conn.execute(text(
                    f"UPDATE `{table}` p JOIN customer_destinations d ON d.id = p.customer_destination_id "
                    "SET p.customer_destination = COALESCE(NULLIF(d.destination_name, ''), d.destination_address) "
                    "WHERE NOT (p.customer_destination <=> COALESCE(NULLIF(d.destination_name, ''), d.destination_address))"
                )).rowcount
    except Exception as e:
        print(f"[migration] pricing label re-sync skipped: {e}")
        return
    if total:
        print(f"[migration] re-synced the route name on {total} pricing row(s)")


_resync_pricing_route_labels()


_CONTAINER_TYPE_TO_SPEC = {
    "20 FEET": "20 FT CONTAINER",
    "40 FEET": "40 FT CONTAINER",
    "2 X 20 FEET": "2 X 20 FEET CONTAINERS",
    "OPEN LOAD": "OPEN LOAD CARGO",
}


def _backfill_trip_route_links():
    """Trips saved before trips.customer_destination_id existed only kept the
    route's text. Link each to its customer's route using the same test the
    trip form uses (origin, destination name, cargo, container, weight) — and
    only when exactly ONE route matches; ambiguous or unmatched trips stay
    unlinked rather than guessed. Only looks at unlinked trips, so it's a
    cheap no-op once done."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        trips = (
            db.query(models.Trip)
            .filter(models.Trip.customer_destination_id.is_(None),
                    models.Trip.customer_id.isnot(None),
                    models.Trip.use_custom_route.is_(False),
                    models.Trip.destination.isnot(None),
                    models.Trip.trip_category.notin_(["RETURN TRIP", "SHIFTING"]))
            .all()
        )
        if not trips:
            return
        routes_by_customer: dict[int, list] = {}
        for d in db.query(models.CustomerDestination).filter(
            models.CustomerDestination.customer_id.in_({t.customer_id for t in trips})
        ):
            routes_by_customer.setdefault(d.customer_id, []).append(d)

        def matches(t, d) -> bool:
            if not (d.origin_state and d.destination_state):
                return False  # not shown as an Available Route
            # Same label the trip form builds (destinationName ?? destinationAddress, then state).
            label = d.destination_name if d.destination_name is not None else d.destination_address
            if (label or d.destination_state) != t.destination:
                return False
            route_from = d.origin_address or d.origin_state
            if route_from != t.origin:
                # An Export's From is filled in as TUTICORIN by default, so a
                # different From still matches - but only when the trip names
                # it ("CHENNAI TO SALEM"): after the route clean-up a Chennai
                # route reads just "ERODE", and a Tuticorin export (TRP-1852)
                # was linked to it and charged Chennai's km.
                said = (t.destination or "").upper()
                if t.cargo_classification != "EXPORT" or not route_from or f"{route_from.upper()} TO" not in said:
                    return False
            if d.cargo_classification and d.cargo_classification != t.cargo_classification:
                return False
            if d.container_type and _CONTAINER_TYPE_TO_SPEC.get(d.container_type, "") != t.container_specification:
                return False
            if d.weight_in_tons and d.weight_in_tons != t.cargo_weight:
                return False
            return True

        linked = ambiguous = 0
        for t in trips:
            hits = [d for d in routes_by_customer.get(t.customer_id, []) if matches(t, d)]
            if len(hits) == 1:
                t.customer_destination_id = hits[0].id
                linked += 1
            elif len(hits) > 1:
                ambiguous += 1
        db.commit()
        if linked or ambiguous:
            print(f"[migration] trips: linked {linked} to their customer route; {ambiguous} matched several routes and were left unlinked")
    except Exception as e:
        db.rollback()
        print(f"[migration] trip route backfill skipped: {e}")
    finally:
        db.close()


_backfill_trip_route_links()


def _release_drivers_of_removed_trucks():
    """Trucks deleted before deleting/selling released their driver left that
    driver assigned to a truck nobody can see — stuck, unassignable elsewhere.
    Unassign them (logged in the driver's assignment history). A no-op once done."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        rows = (
            db.query(models.DriverAssignment)
            .join(models.Truck, models.Truck.truck_id == models.DriverAssignment.vehicle_id)
            .filter(models.Truck.deleted_at.isnot(None))
            .all()
        )
        for a in rows:
            driver = db.query(models.Driver).filter(models.Driver.driver_id == a.driver_id).first()
            db.add(models.DriverAssignmentEditEvent(
                driver_id=a.driver_id, driver_name=driver.name if driver else a.driver_id, vehicle_id=None,
                event="Assignment Removed", actor_name="System (truck no longer in fleet)", actor_role=None,
            ))
            db.delete(a)
        db.commit()
        if rows:
            print(f"[migration] released {len(rows)} driver(s) still assigned to deleted/sold trucks")
    except Exception as e:
        db.rollback()
        print(f"[migration] driver release skipped: {e}")
    finally:
        db.close()


_release_drivers_of_removed_trucks()


def _drop_adblue_tables():
    """Manual AdBlue briefly used a typed km per litre; it's back to the old
    L/km + AdBlue Details inputs, so that column is dropped. A no-op once gone."""
    with engine.begin() as conn:
        for column in ("adblue_km_per_litre",):
            try:
                existed = conn.execute(text(
                    "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() "
                    "AND table_name = 'running_cost_truck_metrics' AND column_name = :c"
                ), {"c": column}).scalar()
                if existed:
                    conn.execute(text(f"ALTER TABLE running_cost_truck_metrics DROP COLUMN `{column}`"))
                    print(f"[migration] dropped running_cost_truck_metrics.{column}")
            except Exception as e:
                print(f"[migration] couldn't drop running_cost_truck_metrics.{column}: {e}")


_drop_adblue_tables()



def _seed_batta_fee_history():
    """Give every branch a starting Cleaner Batta / Workshop Batta Fee history
    entry (its fee now, effective from the beginning) so the Driver
    Compensation records always find a fee for any past day. Only touches
    branches with no history yet."""
    from database import SessionLocal
    from datetime import datetime as _dt
    from routers.branches import CLEANER_FEE_ATTRS
    for model, attrs, label in (
        (models.BranchCleanerBattaFeeHistory, CLEANER_FEE_ATTRS, "Cleaner Batta"),
        (models.BranchWorkshopBattaFeeHistory, ("workshop_batta_fee",), "Workshop Batta"),
    ):
        db = SessionLocal()
        try:
            have = {r[0] for r in db.query(model.branch_id).distinct()}
            added = 0
            for b in db.query(models.Branch).all():
                if b.id in have:
                    continue
                db.add(model(
                    branch_id=b.id, **{a: getattr(b, a) or 0 for a in attrs},
                    effective_from=_dt(2000, 1, 1), changed_by_name="System (starting fee)",
                ))
                added += 1
            db.commit()
            if added:
                print(f"[migration] seeded {label} Fee history for {added} branch(es)")
        except Exception as e:
            db.rollback()
            print(f"[migration] {label} fee history seed skipped: {e}")
        finally:
            db.close()


_seed_batta_fee_history()


def _seed_compliance_records():
    """Truck compliance history: give every truck (removed ones too) a "First
    entry" record for each document it already has, dated by that document's
    first ComplianceUpdateHistory entry. Only adds what's missing — safe on
    every restart. Files stay on the truck (the latest record's file lives there)."""
    from database import SessionLocal
    from routers.compliance_records import seed_first_entries
    db = SessionLocal()
    try:
        first_logged: dict[int, dict] = {}
        for h in (db.query(models.ComplianceUpdateHistory)
                  .filter(models.ComplianceUpdateHistory.action.is_(None))
                  .order_by(models.ComplianceUpdateHistory.updated_at)):
            first_logged.setdefault(h.truck_id, {}).setdefault(h.document_type, h.updated_at)
        added = 0
        for truck in db.query(models.Truck).all():
            added += seed_first_entries(db, truck, "System (existing data)", first_logged.get(truck.id))
        db.commit()
        if added:
            print(f"[migration] seeded {added} truck compliance record(s)")
    except Exception as e:
        db.rollback()
        print(f"[migration] compliance records seed skipped: {e}")
    finally:
        db.close()


_seed_compliance_records()


def _repair_emi_daily_finance_cost():
    """EMI Tracking: Daily Finance Cost is EMI ÷ 26 working days (and EMI Cost
    per Km (Basic) = that ÷ the layout's km/day), as the EMI form works it out.
    Older records were saved with an outdated formula (EMI ÷ tenure ÷ 26) and
    came out ~50× too small. Re-derives both for any record that's off — a
    no-op once they match, so it's safe on every restart."""
    from database import SessionLocal
    from cost_units import WORKING_DAYS_PER_MONTH
    db = SessionLocal()
    try:
        trucks = {(t.registration_number or "").strip().upper(): t for t in db.query(models.Truck)}
        kpd = {c.tyre_layout: float(c.km_per_day or 0) for c in db.query(models.TruckRunConfig)}
        fixed = 0
        for rec in db.query(models.EmiRecord).all():
            emi = float(rec.emi_amount or 0)
            daily = round(emi / WORKING_DAYS_PER_MONTH, 4) if emi > 0 else 0.0
            truck = trucks.get((rec.truck_registration or "").strip().upper())
            k = kpd.get(truck.tyre_layout or "", 0) if truck else 0
            per_km = round(daily / k, 6) if daily and k > 0 else float(rec.emi_cost_per_km or 0)
            if abs(float(rec.daily_finance_cost or 0) - daily) > 0.005 or abs(float(rec.emi_cost_per_km or 0) - per_km) > 1e-6:
                rec.daily_finance_cost = daily
                rec.emi_cost_per_km = per_km
                fixed += 1
        db.commit()
        if fixed:
            print(f"[migration] corrected Daily Finance Cost on {fixed} EMI record(s)")
    except Exception as e:
        db.rollback()
        print(f"[migration] EMI daily finance cost repair skipped: {e}")
    finally:
        db.close()


_repair_emi_daily_finance_cost()


def _repair_trip_recheck_state():
    """Auditor recheck state (flagged / returned / verified) must match the
    trip's latest recheck event. Trip edits used to write a stale copy of the
    flag back (fixed in update_trip), leaving some trips e.g. both Verified and
    Flagged — with Flag / Verify both locked. Re-derives the state from the
    history for trips that HAVE a history and don't match it; trips with no
    recheck events are left untouched. A no-op once consistent."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        events: dict[int, list] = {}
        for ev in db.query(models.TripRecheckEvent).order_by(models.TripRecheckEvent.created_at, models.TripRecheckEvent.id):
            events.setdefault(ev.trip_id, []).append(ev)
        fixed = []
        for trip in db.query(models.Trip).filter(models.Trip.id.in_(list(events))) if events else []:
            history = events[trip.id]
            last = history[-1].event
            last_flag = next((e for e in reversed(history) if e.event == "Flagged"), None)
            if last == "Verified":
                want = (False, False, True, None)
            elif last in ("Verification Undone", "Flagged for Re-Verification"):
                want = (False, False, False, None)
            elif last == "Returned for Review":
                want = (True, True, False, (last_flag.remark if last_flag else trip.flagged_remark))
            else:  # Flagged
                want = (True, False, False, history[-1].remark)
            have = (bool(trip.flagged_for_recheck), bool(trip.recheck_returned), bool(trip.audit_verified), trip.flagged_remark)
            if have[:3] != want[:3]:
                trip.flagged_for_recheck, trip.recheck_returned, trip.audit_verified, trip.flagged_remark = want
                fixed.append(trip.trip_id)
        db.commit()
        if fixed:
            print(f"[migration] restored the audit state of {len(fixed)} trip(s) from their recheck history: {', '.join(fixed[:20])}")
    except Exception as e:
        db.rollback()
        print(f"[migration] trip recheck state repair skipped: {e}")
    finally:
        db.close()


_repair_trip_recheck_state()


def _check_maintenance_reminders():
    """Raise any maintenance reminder a truck's odometer reached while the
    server was down."""
    from database import SessionLocal
    import maintenance_reminders
    db = SessionLocal()
    try:
        sent = maintenance_reminders.check_all(db)
        db.commit()
        if sent:
            print(f"[startup] raised {sent} maintenance reminder alert(s)")
    except Exception as e:
        db.rollback()
        print(f"[startup] maintenance reminder check skipped: {e}")
    finally:
        db.close()


_check_maintenance_reminders()


def _seed_odometer_from_purchase():
    """Trucks still at 0 km with a purchase odometer start from that reading
    (new trucks now do on creation). Only touches trucks with no reading."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        fixed = []
        for t in db.query(models.Truck).filter(
            (models.Truck.odometer.is_(None)) | (models.Truck.odometer == 0),
            models.Truck.odometer_during_purchase > 0,
        ):
            t.odometer = int(t.odometer_during_purchase)
            t.version = (t.version or 1) + 1
            fixed.append(t.registration_number or t.truck_id)
        db.commit()
        if fixed:
            print(f"[migration] set {len(fixed)} truck odometer(s) from their purchase reading: {', '.join(fixed)}")
    except Exception as e:
        db.rollback()
        print(f"[migration] odometer purchase seed skipped: {e}")
    finally:
        db.close()


_seed_odometer_from_purchase()

def _normalize_shipping_lines():
    """Normalise historical shipping_line typos/variants to canonical names."""
    rewrites = [
        ("CMACGM",      "CMA CGM"),
        ("HAPAG LLOYD",  "HAPAG-LLOYD"),
        ("HAPAG-LL0YD",  "HAPAG-LLOYD"),  # zero instead of O
        ("HAPAGLLOYD",   "HAPAG-LLOYD"),
        ("HAPAH LLOYD",  "HAPAG-LLOYD"),
    ]
    with engine.connect() as conn:
        for old, new in rewrites:
            try:
                conn.execute(
                    text("UPDATE trips SET shipping_line = :new WHERE shipping_line = :old"),
                    {"new": new, "old": old},
                )
            except Exception as e:
                print(f"[migration] shipping_line normalise '{old}' → '{new}': {e}")
        conn.commit()

_normalize_shipping_lines()

def _reset_all_device_locks():
    """One-shot bulk reset of every staff device binding, triggered from .env.

    Set RESET_ALL_DEVICE_LOCKS=true and restart to clear device_hash for all
    staff (everyone can then re-bind on their next login). Remember to set it
    back to false, otherwise every restart wipes all bindings again.
    """
    if os.getenv("RESET_ALL_DEVICE_LOCKS", "false").strip().lower() not in ("1", "true", "yes", "on"):
        return
    try:
        with engine.begin() as conn:
            result = conn.execute(text("UPDATE staff SET device_hash = NULL WHERE device_hash IS NOT NULL"))
        print(f"[device-lock] RESET_ALL_DEVICE_LOCKS=true → cleared {result.rowcount} device binding(s). "
              "Set RESET_ALL_DEVICE_LOCKS=false in .env so this does not repeat on the next restart.")
    except Exception as e:
        print(f"[device-lock] reset-all failed: {e}")

_reset_all_device_locks()

_DEFAULT_REPAIR_TYPES = [
    "Tyre Puncture", "Tyre Replacement", "Engine Oil Change", "Brake Repair",
    "Battery Replacement", "Clutch Repair", "Engine Repair", "Gearbox Repair",
    "Radiator / Cooling System Repair", "Suspension Repair",
]

def _seed_repair_types():
    from database import SessionLocal
    db = SessionLocal()
    try:
        if db.query(models.RepairType).count() == 0:
            db.add_all([models.RepairType(name=name, default_cost=0) for name in _DEFAULT_REPAIR_TYPES])
            db.commit()
    finally:
        db.close()

_seed_repair_types()

_DEFAULT_VENDOR_CATEGORIES = [
    "Tyre Seller", "Tyre Rethreader", "Tyre Worker", "Mechanic", "Tinker",
    "Dealer", "Painter", "Spares", "Others",
]

def _seed_vendor_categories():
    """One-time seed, run only while vendor_categories is empty. The category
    field used to be a free-type combobox, so this also carries over any
    category text already saved on existing vendors — otherwise those vendors'
    categories would vanish from the now-restricted dropdown on first load."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        if db.query(models.VendorCategory).count() == 0:
            existing = {
                name for (name,) in db.query(models.Vendor.category)
                .filter(models.Vendor.category.isnot(None), models.Vendor.category != "")
                .distinct()
            }
            names = list(dict.fromkeys(_DEFAULT_VENDOR_CATEGORIES + sorted(existing)))
            db.add_all([models.VendorCategory(name=name) for name in names])
            db.commit()
    finally:
        db.close()

_seed_vendor_categories()

def _backfill_emi_finance_fields():
    """One-time (idempotent — safe to run every startup) backfill for EMI
    records whose Daily Finance Cost / Monthly Finance Cost / EMI Cost per Km
    were never computed and saved. These three fields are 100% derived — the
    EMI form (EmiFormDialog) computes and persists them fresh on every save —
    but a record last saved before that computation existed (or never
    re-saved since, e.g. because a later-added required field like
    Auto-Debit Date was blank and silently blocked every save attempt) is
    left with them stuck at their DB default of 0, even though EMI Amount
    itself is correctly set. The Running Cost Calculator's Advanced mode
    reads these stored columns directly with no live fallback (by design),
    so a record stuck like this shows "NIL" there — even though other views
    (e.g. EMI Insights) mask the gap by computing the same numbers live and
    never actually reading the stored value, making it look like nothing is
    wrong.

    Mirrors EmiFormDialog's own formulas exactly:
      monthly_finance_cost = emi_amount / tenure_months   (if tenure set)
      daily_finance_cost   = emi_amount / 26               (26 working days)
      emi_cost_per_km      = daily_finance_cost / km_per_day  (truck's tyre
                              layout, from Admin -> Truck Run Config)

    Only fills in a field that is currently 0/blank — never overwrites an
    already-saved nonzero value, so this can never clobber a real figure.
    """
    from database import SessionLocal
    db = SessionLocal()
    try:
        trucks_by_reg = {
            (t.registration_number or "").strip().upper(): t.tyre_layout
            for t in db.query(models.Truck).all()
            if t.registration_number
        }
        km_per_day_by_layout = {
            rc.tyre_layout: float(rc.km_per_day or 0)
            for rc in db.query(models.TruckRunConfig).all()
        }

        updated = 0
        for rec in db.query(models.EmiRecord).all():
            emi_amount = float(rec.emi_amount or 0)
            if emi_amount <= 0:
                continue

            changed = False

            if not float(rec.monthly_finance_cost or 0):
                tenure = int(rec.tenure_months or 0)
                if tenure > 0:
                    rec.monthly_finance_cost = round(emi_amount / tenure, 2)
                    changed = True

            daily_finance_cost = float(rec.daily_finance_cost or 0)
            if not daily_finance_cost:
                daily_finance_cost = round(emi_amount / 26, 2)
                rec.daily_finance_cost = daily_finance_cost
                changed = True

            if not float(rec.emi_cost_per_km or 0):
                reg = (rec.truck_registration or "").strip().upper()
                tyre_layout = trucks_by_reg.get(reg)
                km_per_day = km_per_day_by_layout.get(tyre_layout, 0) if tyre_layout else 0
                if km_per_day > 0 and daily_finance_cost > 0:
                    rec.emi_cost_per_km = round(daily_finance_cost / km_per_day, 6)
                    changed = True

            if changed:
                updated += 1

        if updated:
            db.commit()
            print(f"[emi-backfill] Filled in missing finance-cost fields for {updated} EMI record(s).")
    except Exception as e:
        print(f"[emi-backfill] failed: {e}")
        db.rollback()
    finally:
        db.close()

_backfill_emi_finance_fields()

# In production, hide the interactive API explorer and schema so the full endpoint
# surface isn't published. These are only served in development.
app = FastAPI(
    title="Canaan ERP API",
    description="Backend for Canaan Global International — Fleet & Logistics ERP",
    version="1.0.0",
    docs_url=None if IS_PRODUCTION else "/docs",
    redoc_url=None if IS_PRODUCTION else "/redoc",
    openapi_url=None if IS_PRODUCTION else "/openapi.json",
)

def _ensure_background_workers() -> None:
    """Start this process's background loops if they aren't running. Each
    start() is a cheap no-op once its thread is alive, so this is safe to call
    on every request — which is what makes the workers run on Passenger even
    when neither the startup event nor the fork hook below gets them going."""
    import auto_close_worker
    auto_close_worker.start()
    import event_reminder_worker
    event_reminder_worker.start()
    import maintenance_log_reminder
    maintenance_log_reminder.start()
    # activity_tracker does NOT start a background thread — its flush/purge
    # instead piggyback on real request traffic (see flush_if_due() and the
    # activity_tracking middleware below), so it needs no startup call here
    # and no re-initialization after a Passenger fork.


@app.on_event("startup")
async def _startup():
    set_event_loop(asyncio.get_running_loop())
    _ensure_background_workers()

# Production (cPanel/Phusion Passenger, see passenger_asgi.py) spawns worker
# processes by forking a single preloaded template process ("smart spawning",
# Passenger's default). Python threads do not survive fork() — a background
# thread started before the fork (e.g. by the ASGI startup event above, if it
# happens to run in the template rather than per-worker) simply does not
# exist in the forked child, so auto_close_worker's shift-closing loop and
# event_reminder_worker's reminder loop would silently never run in that
# worker. Passenger's starting_worker_process hook exists specifically to
# re-initialize things like this after every fork — both .start() calls are
# idempotent (see their own _started guards), so calling them again here is
# always safe, whether or not the ASGI startup event also fired in this same
# process. A complete no-op outside Passenger (e.g. local `uvicorn main:app`
# dev) since phusion_passenger isn't importable there.
try:
    import phusion_passenger

    def _passenger_starting_worker_process(forked):
        _ensure_background_workers()

    phusion_passenger.on_event("starting_worker_process", _passenger_starting_worker_process)
except ImportError:
    pass

# HIGH-2: CORS origins come from the environment. Wildcard is allowed only when
# CORS_ORIGINS is literally "*" (development). Production must set the real origin(s).
_cors_env = os.getenv("CORS_ORIGINS", "*").strip()
if _cors_env == "*":
    _cors_origins = ["*"]
else:
    _cors_origins = [o.strip() for o in _cors_env.split(",") if o.strip()]

# The device-lock httpOnly cookie needs credentialed CORS. The spec forbids
# allow_credentials=True together with a wildcard origin, so it is enabled only
# when CORS_ORIGINS lists explicit origins (set CORS_ORIGINS in .env for dev too).
_allow_credentials = _cors_env != "*"

def _unexpected_error(request: Request, exc: Exception) -> JSONResponse:
    """Never leak exception type/stack to the client. The reference is shown to
    the user and written here, so a reported error can be found in the log."""
    reference = f"ERR-{secrets.token_hex(2).upper()}"
    _log.error("Unhandled error %s on %s %s", reference, request.method, request.url.path, exc_info=exc)
    return JSONResponse(
        status_code=500,
        content={"detail": f"Something went wrong on our side. Please try again. Reference: {reference}", "reference": reference},
    )


# Added before CORSMiddleware, so it runs inside it: the outermost error handler
# sits outside every middleware, its replies carry no CORS headers, and the
# browser reports them as "can't reach the server".
@app.middleware("http")
async def unexpected_errors(request: Request, call_next):
    try:
        return await call_next(request)
    except Exception as exc:
        return _unexpected_error(request, exc)


app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=_allow_credentials,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["ETag"],      # the page reads it to ask "changed since?" (_SameReply)
)


class _CompressJson:
    """gzip for API replies (when the browser accepts it, which they all do).
    The trip list alone is ~2.6 MB of JSON and pages fetch it on every refresh:
    compressed it's a tenth of that, which is seconds saved on a slow office or
    mobile link. Level 5: nearly the size of level 9 for far less CPU. Stored
    files (photos, documents: already compressed, and may be fetched in ranges),
    the live socket and the assistant's answer (compressing would hold its words
    back until the end) are passed through untouched."""

    _SKIP = ("/files", "/ws", "/ai-chat/turn")

    def __init__(self, app):
        from starlette.middleware.gzip import GZipMiddleware
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=2048, compresslevel=5)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and not scope.get("path", "").startswith(self._SKIP):
            await self.gzip(scope, receive, send)
        else:
            await self.app(scope, receive, send)


# Enable HSTS only when TLS is terminated end-to-end (set ENABLE_HSTS=1 in prod).
_ENABLE_HSTS = os.getenv("ENABLE_HSTS", "0") == "1"
# A conservative CSP for the JSON API. The Next.js frontend is served separately
# and ships its own CSP; this protects any HTML the API itself might return.
_API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"



@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=(), payment=()"
    response.headers["Cache-Control"] = response.headers.get("Cache-Control", "no-store")
    # File responses set their own CSP (sandbox); don't override those.
    response.headers.setdefault("Content-Security-Policy", _API_CSP)
    if _ENABLE_HSTS:
        response.headers["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains; preload"
    return response


_MUTATING_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
# Paths whose mutations should NOT trigger a broadcast (auth = login attempts, ws = n/a).
# /chat is exempt for two reasons: it pushes its own events to the participants'
# sockets only, and this middleware would otherwise broadcast the request path —
# leaking conversation ids to every connected client — and make every browser in
# the company refetch on each message sent.
# /activity and /usage are background pings (page views and clicks every 10 s,
# worked time every 5 min) from every open tab. No page refreshes on them (the
# Activity Log has its own "activity_updated" event), yet broadcasting them made
# every open page in the company refetch and re-render about once a second.
# /snap: a phone's photos are picked up by the one computer showing its QR code.
# /mcp and /oauth (Claude connector) change nothing a page shows, nor does /ai-chat:
# what either saves goes through the ERP's own endpoints, which announce it.
_REALTIME_EXEMPT_PREFIXES = ("/auth", "/ws", "/chat", "/activity", "/usage", "/snap", "/mcp", "/oauth", "/ai-chat")


@app.middleware("http")
async def realtime_broadcast(request: Request, call_next):
    """After any successful mutating request, notify all connected clients which
    resource changed so open pages can refetch instantly instead of polling."""
    response = await call_next(request)
    if (
        request.method in _MUTATING_METHODS
        and response.status_code < 400
        and not request.url.path.startswith(_REALTIME_EXEMPT_PREFIXES)
    ):
        # "/trips/12/collect-sheet" -> resource "trips"
        resource = request.url.path.strip("/").split("/", 1)[0]
        if resource:
            ws_manager.emit_soon("data_changed", {"resource": resource, "path": request.url.path})
    return response


# "/activity" — the Activity Log page's own live refresh would otherwise fill
# the log with "Admin loaded Activity Log ×N"; opening that page is still
# recorded as a normal page view by the browser tracker.
@app.middleware("http")
async def notes_request_size(request: Request, call_next):
    """Refuse oversized Notes / To-do writes before the body is read — FastAPI would
    otherwise load the whole request into memory before validation rejects
    it, so one multi-GB request could exhaust the server's RAM. Chunked
    bodies (no Content-Length) are refused for the same reason; browsers
    always send a length for these JSON requests."""
    path = request.url.path
    # Notice Board pictures are multipart and capped by the upload route itself.
    is_notice_image = path.startswith("/notices/") and path.rstrip("/").endswith("/images")
    if request.method in ("POST", "PATCH", "PUT") and path.startswith(("/notes", "/todos", "/notices")) and not is_notice_image:
        if path.startswith("/notices"):
            from routers.notices import MAX_REQUEST_BYTES
            too_large = "This notice is too large to post."
        elif path.startswith("/todos"):
            from routers.todos import MAX_REQUEST_BYTES
            too_large = "This task is too large to save."
        else:
            from routers.notes import MAX_REQUEST_BYTES
            too_large = "This note is too large to save."
        length = request.headers.get("content-length")
        if length is None:
            return JSONResponse(status_code=411, content={"detail": "Content-Length required."})
        try:
            too_big = int(length) > MAX_REQUEST_BYTES
        except ValueError:
            too_big = True
        if too_big:
            return JSONResponse(status_code=413, content={"detail": too_large})
    return await call_next(request)


# /auth/refresh: the page quietly renewing a login, not something a person did.
# /mcp, /oauth, /.well-known: the Claude connector keeps its own record (audit_logs).
_ACTIVITY_SKIP = ("/usage/heartbeat", "/activity", "/ws", "/auth/refresh", "/mcp", "/oauth", "/.well-known")


@app.middleware("http")
async def activity_tracking(request: Request, call_next):
    """Records every API request for the activity log. Bookkeeping only: it never
    fails the request or delays the response (see activity_tracker.py)."""
    import time as _time
    started = _time.perf_counter()
    try:
        # Never rely on the startup event or Passenger's fork hook having run —
        # neither for the background workers nor for the event loop that
        # emit()/emit_to_users() schedule WebSocket pushes on.
        ensure_event_loop()
        _ensure_background_workers()
    except Exception:
        pass
    response = await call_next(request)

    # Successful real work goes to the Staff Work Report. A create's record
    # name is only in the reply, so those replies are read here and put back.
    import work_report
    work = work_report.entry_for(request.method, request.scope.get("route"))
    if work and 200 <= response.status_code < 300:
        body = None
        if work[1].field:
            body = b"".join([chunk async for chunk in response.body_iterator])
            response.body_iterator = iterate_in_threadpool(iter([body]))
        try:
            import activity_tracker
            activity_tracker.record_work(work[0], work[1], request.path_params, body, request.headers.get("authorization"))
            for extra_key, extra in work_report.extra_work(work[0], dict(request.query_params)):
                activity_tracker.record_work(extra_key, extra, request.path_params, None, request.headers.get("authorization"))
        except Exception:
            _log.exception("recording work failed")

    # Piggyback activity_tracker's buffer flush/purge on real traffic — runs
    # as a BackgroundTask *after* this response has already gone out, so it
    # never adds latency here. Attached to every response (even requests this
    # middleware doesn't record below, e.g. "/") so the health-check ping the
    # Topbar's internet status pill sends every 10s is itself enough to keep flushing reliable even
    # on a quiet night with no other activity. flush_if_due() is a cheap
    # no-op on every call where a flush/purge isn't actually due yet.
    from starlette.background import BackgroundTask
    import activity_tracker
    response.background = BackgroundTask(activity_tracker.flush_if_due)

    path = request.url.path
    # CORS preflights carry no Authorization header by spec (the browser sends
    # them bare, before deciding whether the real request is even allowed), so
    # recording them always attributed a phantom "anonymous" event right next
    # to the real, correctly-attributed one for almost every authenticated call.
    # "/" is also excluded (exact match, not a prefix — "/" as a prefix would
    # match every route): it's the unauthenticated health check the Topbar's internet
    # status pill polls every 10s (3s while its panel is open), not a real person reading anything.
    # GET /files/... is just inline <img> serving (document previews) and is
    # skipped too — but POST/DELETE on that same prefix are real uploads and
    # deletions of someone's license/RC/Aadhaar, so those must still be tracked.
    files_get = request.method == "GET" and path.startswith("/files/")
    # Notes autosave PATCHes every second or so while someone types — one
    # "Saved changes" per keystroke burst would bury the rest of the log.
    # Creating and deleting a note is still recorded.
    note_autosave = request.method == "PATCH" and path.startswith("/notes/")
    # An emoji tap on a chat message isn't worth an Activity Log row.
    chat_reaction = request.method == "PUT" and path.startswith("/chat/messages/") and path.endswith("/reaction")
    if (request.method != "OPTIONS" and path != "/" and not files_get and not note_autosave
            and not chat_reaction and not path.startswith(_ACTIVITY_SKIP)
            and not request.scope.get(INTERNAL_CALL)):      # Claude reading, not the Admin opening pages
        try:
            import activity_tracker
            forwarded = request.headers.get("x-forwarded-for")
            ip = forwarded.split(",")[0].strip() if forwarded else (request.client.host if request.client else None)
            activity_tracker.record_request(
                request.method, path, response.status_code,
                (_time.perf_counter() - started) * 1000,
                request.headers.get("authorization"), ip,
            )
        except Exception:
            pass
    return response


# All business routers require a valid JWT (see security.py).
AUTH = [Depends(get_current_user)]
# Finance data additionally requires the Accounts (or Admin) role.
FINANCE = [Depends(require_roles("Accounts"))]


class _SameReply:
    """"Nothing changed" replies for the lists pages re-fetch on a timer.

    On this hosting pages can't get live updates, so open pages re-ask for
    their lists every few seconds: the trip list alone is 3.5 MB (about 160 KB
    sent compressed) every time, mostly unchanged. Each JSON reply to a GET now
    carries a fingerprint of its text (ETag). When the page asks again with the
    fingerprint of what it already has (If-None-Match) and the reply came out
    exactly the same, the server answers 304 with no body and the page keeps
    what it has. The reply is still built in full every time, so a page can
    never miss a change: any difference at all gives a new fingerprint and the
    whole reply (2026-12-10).
    """

    _SKIP = ("/files", "/ws")

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "GET" or scope.get("path", "").startswith(self._SKIP):
            return await self.app(scope, receive, send)
        asked = next((v.decode("latin-1") for k, v in scope["headers"] if k == b"if-none-match"), "")
        start, body = None, []

        async def hold(message):
            nonlocal start
            if message["type"] == "http.response.start":
                ctype = dict(message.get("headers", [])).get(b"content-type", b"")
                if message["status"] != 200 or not ctype.startswith(b"application/json"):
                    start = False                       # not a JSON list: pass it on untouched
                    return await send(message)
                start = message
                return None
            if start is False:
                return await send(message)
            body.append(message.get("body", b""))
            if message.get("more_body"):
                return None
            data = b"".join(body)
            tag = '"' + hashlib.blake2b(data, digest_size=16).hexdigest() + '"'
            headers = [(k, v) for k, v in start["headers"] if k != b"etag"] + [(b"etag", tag.encode())]
            # Hosting in front may mark it weak (W/) or add "-gzip"; it's the same reply.
            if tag[1:-1] in {t.strip().removeprefix("W/").strip('"').removesuffix("-gzip") for t in asked.split(",")}:
                headers = [(k, v) for k, v in headers if k not in (b"content-length", b"content-type")]
                await send({**start, "status": 304, "headers": headers})
                return await send({"type": "http.response.body", "body": b""})
            await send({**start, "headers": headers})
            await send({"type": "http.response.body", "body": data})

        await self.app(scope, receive, hold)


app.add_middleware(_SameReply)

# Added after every other middleware, so it is the outermost: the others (the
# work report reads each save's reply to name the record) see the plain reply,
# and only what leaves the server is compressed.
app.add_middleware(_CompressJson)

app.include_router(auth.router)                              # public: /auth/login
from routers import driver_app as _driver_app
app.include_router(_driver_app.router)                       # driver app: own login, own token kind
from routers import mcp as _mcp
from mcp_server.erp import INTERNAL_CALL
app.include_router(_mcp.router)                              # Claude connector: own Admin sign-in and tokens; 404 unless MCP_ENABLED=1
app.include_router(files.router)                             # GET public (img tags), POST guarded inside
from routers import compliance_records as _compliance_records
app.include_router(_compliance_records.router, dependencies=AUTH)
app.include_router(_compliance_records.file_router)         # GET file: public route (img/fetch with ?token), auth done inside
app.include_router(trucks.router, dependencies=AUTH)
app.include_router(drivers.router, dependencies=AUTH)
app.include_router(staff.router, dependencies=AUTH)
app.include_router(customers.router, dependencies=AUTH)
app.include_router(vendors.router, dependencies=AUTH)
app.include_router(vendor_categories.router, dependencies=AUTH)
app.include_router(trips.router, dependencies=AUTH)
from routers import snap as _snap
app.include_router(_snap.router, dependencies=AUTH)
app.include_router(_snap.phone_router)                       # a phone with a trip's QR code: no login, checked inside
app.include_router(attendance.router, dependencies=AUTH)
app.include_router(maintenance.router, dependencies=AUTH)
app.include_router(finance.insights_router)                  # role-gated inside (Accounts + Commercial Managers)
app.include_router(finance.router, dependencies=FINANCE)
app.include_router(dashboard.router, dependencies=AUTH)
app.include_router(branches.router, dependencies=AUTH)
app.include_router(repair_types.router, dependencies=AUTH)
app.include_router(sac_codes.router, dependencies=AUTH)
# Profitability and its Trip Breakdown show profit: Admin only (require_roles() = Admin).
app.include_router(pl_summary.router, dependencies=[Depends(require_roles())])
app.include_router(pl_summary.breakdown_router, dependencies=[Depends(require_roles())])
app.include_router(exports.router, dependencies=AUTH)
app.include_router(edit_approvals.router, dependencies=AUTH)
app.include_router(notifications.router, dependencies=AUTH)
app.include_router(trip_expense_rates.router, dependencies=AUTH)
app.include_router(backup.router, dependencies=AUTH)
app.include_router(settings.router, dependencies=AUTH)
app.include_router(running_cost.router, dependencies=AUTH)
from routers import cfs_yard
app.include_router(cfs_yard.router, dependencies=AUTH)
from routers import places as _places_router
app.include_router(_places_router.router, dependencies=AUTH)
app.include_router(tyre_range_config.router, dependencies=AUTH)
app.include_router(tyre_layout_type_config.router, dependencies=AUTH)
app.include_router(deletion_approvals.router, dependencies=AUTH)
app.include_router(payment_requests.router, dependencies=FINANCE)
app.include_router(chat.router, dependencies=AUTH)
from routers import chat_owner_view
app.include_router(chat_owner_view.router, dependencies=AUTH)
app.include_router(chat.photo_router)                         # GET group photo: public route, auth done inside (img tags)
app.include_router(default_batta.router, dependencies=AUTH)
app.include_router(maintenance_categories.router, dependencies=AUTH)
app.include_router(usage_analytics.router, dependencies=AUTH)
from routers import activity as _activity_router
app.include_router(_activity_router.router, dependencies=AUTH)
from routers import room_summon
app.include_router(room_summon.router, dependencies=AUTH)
from routers import events as _events_router
app.include_router(_events_router.router, dependencies=AUTH)
from routers import remembered as _remembered_router
from routers import maintenance_jobs as _maintenance_jobs_router
from routers import document_movements as _document_movements_router
app.include_router(_document_movements_router.router, dependencies=AUTH)
app.include_router(_maintenance_jobs_router.router, dependencies=AUTH)
app.include_router(_remembered_router.router, dependencies=AUTH)
from routers import notes as _notes_router
app.include_router(_notes_router.router, dependencies=AUTH)
from routers import notices as _notices_router
app.include_router(_notices_router.router, dependencies=AUTH)
from routers import celebrations as _celebrations_router
app.include_router(_celebrations_router.router, dependencies=AUTH)
from routers import id_forge as _id_forge_router
app.include_router(_id_forge_router.router, dependencies=AUTH)
from routers import maintenance_requests as _maintenance_requests_router
app.include_router(_maintenance_requests_router.router, dependencies=AUTH)
from routers import todos as _todos_router
app.include_router(_todos_router.router, dependencies=AUTH)
from routers import documents as _documents_router
app.include_router(_documents_router.router, dependencies=AUTH)
from routers import daily_summary as _daily_summary_router
app.include_router(_daily_summary_router.router, dependencies=AUTH)
from routers import quick_summary as _quick_summary_router
app.include_router(_quick_summary_router.router, dependencies=AUTH)
from routers import party_halt as _party_halt_router
app.include_router(_party_halt_router.router, dependencies=AUTH)
from routers import ai_fill as _ai_fill_router
app.include_router(_ai_fill_router.router, dependencies=AUTH)
from routers import ai_chat as _ai_chat_router
app.include_router(_ai_chat_router.router, dependencies=AUTH)


@app.exception_handler(IntegrityError)
async def sqlalchemy_integrity_exception_handler(request: Request, exc: IntegrityError):
    error_msg = str(exc.orig) if exc.orig else str(exc)

    duplicate_match = re.search(r"Duplicate entry '(.+?)' for key '([^']+)'", error_msg)
    if duplicate_match:
        value, key = duplicate_match.groups()
        field = key.split(".")[-1].replace("_", " ")
        field = re.sub(r"^(uq|idx|ix)[\s_]+", "", field).strip()
        return JSONResponse(
            status_code=409,
            content={"detail": f"'{value}' already exists for {field}. Please use a different value."},
        )

    if re.search(r"foreign key constraint fails", error_msg, re.IGNORECASE):
        return JSONResponse(
            status_code=409,
            content={"detail": "This record is referenced by other data and cannot be modified or deleted."},
        )

    # MEDIUM-5: don't echo raw DB error text to the client. Log it server-side.
    _log.warning("Unhandled IntegrityError on %s %s: %s", request.method, request.url.path, error_msg)
    return JSONResponse(
        status_code=400,
        content={"detail": "The request conflicts with existing data. Please review your input and try again."},
    )

@app.exception_handler(DataError)
async def sqlalchemy_data_exception_handler(request: Request, exc: DataError):
    error_msg = str(exc.orig) if exc.orig else str(exc)
    truncation = re.search(r"Data truncated for column '(\w+)'", error_msg)
    if truncation:
        col = truncation.group(1).replace("_", " ")
        return JSONResponse(
            status_code=422,
            content={"detail": f"Invalid value for '{col}'. The value is not allowed by the database."},
        )
    _log.warning("DataError on %s %s: %s", request.method, request.url.path, error_msg)
    return JSONResponse(status_code=422, content={"detail": "One or more values are invalid. Please check your input."})

@app.exception_handler(OperationalError)
async def sqlalchemy_operational_exception_handler(request: Request, exc: OperationalError):
    error_msg = str(exc.orig) if exc.orig else str(exc)
    _log.error("OperationalError on %s %s: %s", request.method, request.url.path, error_msg)
    return JSONResponse(
        status_code=503,
        content={"detail": "The service is temporarily unavailable. Please try again shortly."},
    )

@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    return _unexpected_error(request, exc)

@app.get("/", tags=["Health"])
async def health_check():
    # async: answered straight away on the server's main loop, not queued
    # behind page requests waiting for a worker thread, so the Topbar's
    # internet badge measures the connection, not how busy the server is.
    return {"status": "ok", "service": "Canaan ERP API"}


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket, token: str = ""):
    try:
        payload = decode_token(token)  # enforces signature, expiry AND revocation
    except JWTError:
        await websocket.close(code=1008)  # policy violation: bad/expired/revoked token
        return
    token_exp = payload.get("exp", 0)

    # Bind the socket to its authenticated user so chat can address events to
    # specific participants instead of broadcasting them to everyone.
    _sub = payload.get("sub")
    ws_user_id = int(_sub) if _sub and _sub != "admin" else None
    if ws_user_id is not None:
        from database import SessionLocal
        _db = SessionLocal()
        try:
            _row = _db.query(models.Staff.token_version, models.Staff.frozen_at).filter(models.Staff.id == ws_user_id).first()
        finally:
            _db.close()
        if _row is not None and (_row.frozen_at is not None or int(payload.get("tv", 0)) != int(_row.token_version)):
            await websocket.close(code=1008)  # frozen / sessions ended
            return

    # The built-in Admin login has no staff record: events for the Admins reach it as ADMIN_LOGIN.
    from websocket_manager import ADMIN_LOGIN
    address = ADMIN_LOGIN if _sub == "admin" else ws_user_id

    # Was this user already online (another tab/device) before this socket?
    # Only the *first* socket flips them online and the *last* one flips them
    # offline — so opening a second tab doesn't spam presence events.
    was_online = ws_user_id is not None and ws_manager.is_online(ws_user_id)
    # The loop serving this socket is the one pushes must be scheduled on.
    ensure_event_loop()
    if not await ws_manager.connect(websocket, user_id=address):
        return  # server at connection capacity
    if ws_user_id is not None and not was_online:
        await ws_manager.broadcast(
            "chat_presence", {"userId": ws_user_id, "online": True, "lastSeen": None}
        )
    try:
        while True:
            # Wake up at least every 60s to re-check token expiry even if idle
            try:
                msg = await asyncio.wait_for(websocket.receive_text(), timeout=60)
            except asyncio.TimeoutError:
                msg = None
            if token_exp and time.time() > token_exp:
                await websocket.close(code=4001)  # session expired — client should re-auth
                break
            if msg == "ping":
                await websocket.send_text('{"type":"pong"}')
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect(websocket)
        # If that was the user's last open socket, they've gone offline — stamp
        # a last-seen time and tell everyone so their green dot turns grey.
        if ws_user_id is not None and not ws_manager.is_online(ws_user_id):
            ws_manager.note_last_seen(ws_user_id)
            await ws_manager.broadcast(
                "chat_presence",
                {"userId": ws_user_id, "online": False, "lastSeen": time.time()},
            )


def _backfill_retread_vendors():
    """Retreads saved before the Vendor/Individual switch only have a name,
    always picked from Our Vendors: mark them Vendor and link the vendor when
    exactly one current vendor has that name (two vendors can share a name —
    then it stays unlinked, the name is kept). A no-op once done."""
    with engine.begin() as conn:
        try:
            rows = conn.execute(text(
                "SELECT id, retread_done_by FROM tyre_movement_events "
                "WHERE event = 'Moved to Inventory' AND retread_by_type IS NULL AND retread_done_by IS NOT NULL"
            )).fetchall()
            if not rows:
                return
            by_name: dict[str, list[int]] = {}
            for vid, name in conn.execute(text("SELECT id, name FROM vendors WHERE deleted_at IS NULL")).fetchall():
                by_name.setdefault((name or "").strip().upper(), []).append(vid)
            for eid, name in rows:
                match = by_name.get((name or "").strip().upper(), [])
                conn.execute(text("UPDATE tyre_movement_events SET retread_by_type = 'Vendor', vendor_id = :v WHERE id = :e"),
                             {"v": match[0] if len(match) == 1 else None, "e": eid})
            print(f"[migration] retread vendor backfill: {len(rows)} retread(s) marked Vendor")
        except Exception as e:
            print(f"[migration] retread vendor backfill skipped: {e}")


_backfill_retread_vendors()


def _clear_typed_route_km():
    """Once: drop the km typed by hand on customer routes (distance_source
    'typed', or none — routes from before the source was kept). Measured km
    ('map', 'address', 'auto') stay. The Assign Trip form measures the rest from
    the map the first time each route is used, and saves it on the route."""
    with engine.begin() as conn:
        try:
            if conn.execute(text("SELECT 1 FROM app_settings WHERE `key` = 'route_typed_km_cleared'")).first():
                return
            n = conn.execute(text(
                "UPDATE customer_destinations SET approx_distance_km = NULL, distance_source = NULL "
                "WHERE approx_distance_km IS NOT NULL AND (distance_source IS NULL OR distance_source = 'typed')"
            )).rowcount
            conn.execute(text("INSERT INTO app_settings (`key`, value, updated_at) VALUES ('route_typed_km_cleared', '1', UTC_TIMESTAMP())"))
            print(f"[migration] cleared the typed km on {n} customer route(s)")
        except Exception as e:
            print(f"[migration] clearing typed route km skipped: {e}")


_clear_typed_route_km()

# Last startup step: let the next process in (see _MIGRATION_LOCK above).
# Keep new startup migrations ABOVE this line.
_migration_lock_conn.execute(text("SELECT RELEASE_LOCK(:n)"), {"n": _MIGRATION_LOCK})
_migration_lock_conn.close()
