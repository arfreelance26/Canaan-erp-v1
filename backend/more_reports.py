"""Designed reports added 2026-12-09, in the Resource Hub report shape
(registered as kinds in resource_report.py, so the Excel writer, preview and
PDF are shared):

  hub_assign       Maintenance Hub → Assign Maintenance: records waiting to start
  hub_active       Active Maintenance: work in progress, a sheet per record with its daily notes
  hub_resolved     Resolved Maintenance: bills, approvals, quote against actual
  hub_intrip       In Trip Maintenance: trips with in-trip repairs and where they stand
  leave_requests   Leave Requests (Admin: all; others: the ones they filed)
  proof_documents  Proof and Documents, and the costs still without a proof
  security_log     Security Log (Admin)
  usage            SW Usage Analytics (Admin)
  facilities       Our Facilities (CFS / yards) and their change log
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone

from sqlalchemy.orm import Session, selectinload

import models
import resource_report as rr
from maintenance_report import _iso, _period_label, _sheet_names
from resource_report import box, clean, table

IST = timezone(timedelta(hours=5, minutes=30))


def _label(start, end) -> str:
    return _period_label(start, end) if start or end else "All time"


def _period(start, end) -> dict:
    return {"start": _iso(start), "end": _iso(end), "label": _label(start, end)}


def _in(d, start, end) -> bool:
    if isinstance(d, datetime):
        d = (d.replace(tzinfo=timezone.utc) if d.tzinfo is None else d).astimezone(IST).date()
    if d is None:
        return not (start or end)
    return (not start or d >= start) and (not end or d <= end)


def _dt(v) -> str:
    if not v:
        return ""
    if v.tzinfo is None:
        v = v.replace(tzinfo=timezone.utc)
    return v.astimezone(IST).strftime("%d-%m-%Y %I:%M %p")


def _match(term: str, *parts) -> bool:
    return not term or term in " ".join(clean(p) for p in parts).lower()


def _money(v) -> float:
    return float(v) if v is not None else 0.0


def _hours(seconds) -> float:
    return round((seconds or 0) / 3600, 2)


# ── Maintenance Hub ──────────────────────────────────────────────────────────

def _code(j) -> str:
    return f"MNT-{(j.code_no or j.id):04d}"


def _jobs(db: Session, status: str, term: str):
    J = models.MaintenanceJob
    rows = (db.query(J).options(selectinload(J.lines), selectinload(J.logs), selectinload(J.truck), selectinload(J.request))
            .filter(J.status == status, J.deleted_at.is_(None)).order_by(J.record_date.desc(), J.id.desc()).all())
    out = []
    for j in rows:
        reg = j.truck.registration_number if j.truck else ""
        if _match(term, _code(j), reg, j.truck.truck_id if j.truck else "", j.maintenance_type, j.remarks,
                  *[f"{l.repair_type} {l.maintenance_location or ''} {l.maintenance_by or ''}" for l in j.lines]):
            out.append(j)
    return out


def _reg(j) -> str:
    return clean(j.truck.registration_number) if j.truck else ""


def _repairs(j, done_only=False) -> str:
    return ", ".join(l.repair_type for l in j.lines if not (done_only and l.not_done))


def _quote(j) -> float:
    return sum(_money(l.quoted_cost) for l in j.lines if not l.added_at_close and not l.added_at_bill)


def _actual(j) -> float:
    return sum(_money(l.actual_cost) for l in j.lines if not l.not_done)


def _by_truck(jobs, value) -> list:
    t = defaultdict(lambda: [0, 0.0])
    for j in jobs:
        t[_reg(j) or "—"][0] += 1
        t[_reg(j) or "—"][1] += value(j)
    return [[k, v[0], v[1]] for k, v in sorted(t.items(), key=lambda kv: (-kv[1][0], kv[0]))]


def _hub_assign(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    jobs = [j for j in _jobs(db, "Assigned", search.lower()) if _in(j.record_date, start, end)]
    rows = []
    for j in jobs:
        wait = (today - j.record_date).days
        rows.append([_code(j), _iso(j.record_date), _reg(j), clean(j.maintenance_type), _repairs(j), _quote(j),
                     ", ".join(sorted({clean(l.maintenance_location) for l in j.lines if l.maintenance_location})),
                     ", ".join(sorted({clean(l.maintenance_by) for l in j.lines if l.maintenance_by})),
                     {"v": wait, "tone": "bad" if wait > 7 else "warn" if wait > 2 else None}, clean(j.created_by), clean(j.remarks)])
    types = Counter(clean(j.maintenance_type) for j in jobs)
    oldest = max(((today - j.record_date).days for j in jobs), default=0)
    return {
        "period": _period(start, end),
        "kpis": [{"label": "Waiting to start", "value": str(len(jobs)), "note": f"{len({j.truck_id for j in jobs})} trucks"},
                 {"label": "Quoted", "value": f"₹{sum(_quote(j) for j in jobs):,.0f}"},
                 {"label": "Longest wait", "value": f"{oldest} days", "tone": "bad" if oldest > 7 else None}],
        "tables": [
            table("EVERY RECORD WAITING TO START — newest first",
                  [("Record", "text"), ("Record date", "date"), ("Truck", "text"), ("Maintenance type", "text"), ("Repairs", "text"),
                   ("Quote (₹)", "money"), ("Location", "text"), ("Done by", "text"), ("Days waiting", "num"),
                   ("Created by", "text", False), ("Remarks", "text", False)], rows,
                  total=["TOTAL", "", f"{len(rows)} records", "", "", sum(r[5] for r in rows), "", "", None, "", ""]),
            table("BY TRUCK", [("Truck", "text"), ("Records", "num"), ("Quote (₹)", "money")], _by_truck(jobs, _quote)),
            table("BY MAINTENANCE TYPE", [("Maintenance type", "text"), ("Records", "num")], [[k, v] for k, v in types.most_common()]),
        ],
        "notes": ["Records on Assign Maintenance (not started yet), picked by their record date.",
                  "Days waiting counts from the record date to today; over 7 days is red.",
                  "Quote is the total of each repair's quoted cost."],
        "items": [],
    }


def _hub_active(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    jobs = [j for j in _jobs(db, "Active", search.lower()) if _in(j.start_date or j.record_date, start, end)]
    names = _sheet_names([_code(j) for j in jobs])
    rows, items = [], []
    for j, sheet in zip(jobs, names):
        began = j.start_date or j.record_date
        days = (today - began).days
        logs = sorted(j.logs, key=lambda l: (l.log_date, l.id), reverse=True)
        last = logs[0].log_date if logs else None
        today_note = any(l.log_date == today for l in logs)
        rows.append([{"v": _code(j), "link": sheet}, _reg(j), clean(j.maintenance_type), _repairs(j), _iso(began),
                     {"v": days, "tone": "bad" if days > 14 else "warn" if days > 7 else None}, _quote(j), len(logs),
                     _iso(last), {"v": "Yes" if today_note else "No", "tone": None if today_note else "warn"}, clean(j.started_by)])
        items.append({
            "sheet": sheet, "title": f"{_code(j)} · {_reg(j)}",
            "subtitle": f"{clean(j.maintenance_type)} · started {began.strftime('%d-%m-%Y')} · {days} days in progress",
            "boxes": [box("THE WORK", [("Truck", _reg(j)), ("Odometer in", f"{j.odometer:,} km"), ("Repairs", _repairs(j)),
                                       ("Quote (₹)", _quote(j), "money"), ("Started by", clean(j.started_by)),
                                       ("Complaint", clean(j.compliant) or "—"), ("Remarks", clean(j.remarks))])],
            "tables": [
                table("REPAIRS", [("Repair", "text"), ("Quote (₹)", "money"), ("Location", "text"), ("Done by", "text")],
                      [[l.repair_type, _money(l.quoted_cost), clean(l.maintenance_location), clean(l.maintenance_by)] for l in j.lines]),
                table("DAILY NOTES — newest first", [("Day", "date"), ("Note", "text"), ("Written by", "text"), ("Late", "text"),
                                                    ("Edited by", "text", False)],
                      [[_iso(l.log_date), clean(l.note), clean(l.written_by), "Yes" if l.late else "", clean(l.edited_by)] for l in logs]),
            ],
        })
    missing = sum(1 for r in rows if r[9]["v"] == "No")
    return {
        "period": _period(start, end),
        "kpis": [{"label": "In progress", "value": str(len(jobs)), "note": f"{len({j.truck_id for j in jobs})} trucks"},
                 {"label": "Quoted", "value": f"₹{sum(_quote(j) for j in jobs):,.0f}"},
                 {"label": "No note today", "value": str(missing), "tone": "warn" if missing else None},
                 {"label": "Longest running", "value": f"{max((r[5]['v'] for r in rows), default=0)} days"}],
        "tables": [
            table("WORK IN PROGRESS — click a record to open its notes",
                  [("Record", "link"), ("Truck", "text"), ("Maintenance type", "text"), ("Repairs", "text"), ("Started", "date"),
                   ("Days in progress", "num"), ("Quote (₹)", "money"), ("Notes", "num"), ("Last note", "date"),
                   ("Note today", "text"), ("Started by", "text", False)], rows,
                  total=["TOTAL", f"{len(rows)} records", "", "", None, None, sum(r[6] for r in rows), sum(r[7] for r in rows), None, "", ""]),
            table("BY TRUCK", [("Truck", "text"), ("Records", "num"), ("Quote (₹)", "money")], _by_truck(jobs, _quote)),
        ],
        "notes": ["Records on Active Maintenance, picked by their start date.",
                  "Days in progress counts from the start date to today; over 7 days is amber, over 14 red.",
                  "Note today: whether today's daily note is written (it's asked for every day the work is open)."],
        "items": items,
    }


def _stage(j) -> tuple[str, str | None]:
    req = j.request
    if j.bill_pending or not j.bill_at:
        return "Bill to enter", "warn"
    if not j.sent_at or req is None:
        return "Ready to send", "warn"
    if req.status == "Approved":
        return "Approved", "good"
    if req.status == "Rejected":
        return "Rejected", "bad"
    return "Waiting for approval", None


def _hub_resolved(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    jobs = [j for j in _jobs(db, "Resolved", search.lower()) if _in(j.end_date or j.record_date, start, end)]
    rows, lines, stages = [], [], Counter()
    for j in jobs:
        st, tone = _stage(j)
        stages[st] += 1
        q, a = _quote(j), _actual(j)
        rows.append([_code(j), _reg(j), clean(j.maintenance_type), _repairs(j, done_only=True), _iso(j.end_date), q,
                     a if j.bill_at else None, (a - q) if j.bill_at else None, {"v": st, "tone": tone},
                     _dt(j.sent_at), _dt(j.request.decided_at) if j.request else "",
                     clean(j.request.reject_reason) if j.request and j.request.status == "Rejected" else ""])
        for l in j.lines:
            if l.not_done:
                lines.append([_code(j), _reg(j), l.repair_type, _money(l.quoted_cost), None, None, {"v": "Not done", "tone": "warn"},
                              "", None, None, ""])
                continue
            quote = _money(l.quoted_cost)
            diff = (_money(l.actual_cost) - quote) if l.actual_cost is not None else None
            over = diff is not None and quote and diff > 0.1 * quote
            lines.append([_code(j), _reg(j), l.repair_type, quote,
                          _money(l.actual_cost) if l.actual_cost is not None else None,
                          {"v": diff, "tone": "bad"} if over else diff,
                          "Found at close" if l.added_at_close else "Added at bill" if l.added_at_bill else "Planned",
                          clean(l.invoice_number), _iso(l.invoice_date), _iso(l.bill_received_date), clean(l.maintenance_by)])
    billed = [j for j in jobs if j.bill_at]
    return {
        "period": _period(start, end),
        "kpis": [{"label": "Resolved", "value": str(len(jobs))},
                 {"label": "Bills to enter", "value": str(stages["Bill to enter"]), "tone": "warn" if stages["Bill to enter"] else None},
                 {"label": "Waiting for approval", "value": str(stages["Waiting for approval"])},
                 {"label": "Rejected", "value": str(stages["Rejected"]), "tone": "bad" if stages["Rejected"] else None},
                 {"label": "Actual cost (billed)", "value": f"₹{sum(_actual(j) for j in billed):,.0f}",
                  "note": f"quoted ₹{sum(_quote(j) for j in billed):,.0f}"}],
        "tables": [
            table("EVERY RESOLVED RECORD", [("Record", "text"), ("Truck", "text"), ("Maintenance type", "text"), ("Repairs done", "text"),
                                            ("End date", "date"), ("Quote (₹)", "money"), ("Actual (₹)", "money"), ("Difference (₹)", "money"),
                                            ("Stage", "text"), ("Sent", "text", False), ("Decided", "text", False), ("Why rejected", "text", False)],
                  rows, total=["TOTAL", f"{len(rows)} records", "", "", None, sum(r[5] for r in rows),
                               sum(r[6] or 0 for r in rows), sum(r[7] or 0 for r in rows), "", "", "", ""]),
            table("BY STAGE", [("Stage", "text"), ("Records", "num")],
                  [[s, stages[s]] for s in ("Bill to enter", "Ready to send", "Waiting for approval", "Approved", "Rejected") if stages[s]]),
            table("REPAIRS — QUOTE AGAINST ACTUAL", [("Record", "text"), ("Truck", "text"), ("Repair", "text"), ("Quote (₹)", "money"),
                                                    ("Actual (₹)", "money"), ("Difference (₹)", "money"), ("How it came", "text"),
                                                    ("Invoice", "text"), ("Invoice date", "date"), ("Bill received", "date"),
                                                    ("Done by", "text", False)], lines),
        ],
        "notes": ["Records on Resolved Maintenance, picked by their end date.",
                  "Stage: Bill to enter → Ready to send → Waiting for approval → Approved or Rejected.",
                  "A repair's difference is red when it's more than 10% over its quote (it needs a reason).",
                  "Quote leaves out repairs found at close or added at the bill; they have no quote."],
        "items": [],
    }


IN_TRIP = "IN-TRIP REPAIR"
STATE = {"repairs": ("Being entered", "warn"), "complete": ("Waiting for verification", None), "verified": ("Verified", "good"),
         "returned": ("Sent back", "bad")}


def _req_cost(req) -> tuple[str, float | None]:
    p = req.payload or {}
    items = p.get("items") or []
    if items:
        costs = [i.get("cost") for i in items]
        total = sum(float(c) for c in costs if c is not None) if any(c is not None for c in costs) else None
        return ", ".join(clean(i.get("repair_type")) for i in items), total
    c = p.get("cost")
    return clean(p.get("maintenance_type")), float(c) if c is not None else None


def _hub_intrip(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    term = search.lower()
    R, T = models.MaintenanceRequest, models.Trip
    reqs = (db.query(R).filter(R.kind == IN_TRIP, R.trip_id.isnot(None), R.status.in_(("Approved", "Scheduled", "Pending", "Rejected")))
            .order_by(R.created_at).all())
    by_trip = defaultdict(list)
    for r in reqs:
        by_trip[r.trip_id].append(r)
    trips = (db.query(T).filter(T.deleted_at.is_(None))
             .filter((T.id.in_(list(by_trip) or [0])) | T.in_trip_state.isnot(None) | T.no_in_trip_repair.is_(True)).all())
    regs = dict(db.query(models.Truck.truck_id, models.Truck.registration_number).all())
    rows, repair_rows, states = [], [], Counter()
    for t in sorted(trips, key=lambda t: (t.scheduled_date or t.assigned_date or date.min, t.id), reverse=True):
        when = t.scheduled_date or t.assigned_date
        reg = regs.get(t.vehicle_id) or clean(t.vehicle_id)
        if not _in(when, start, end) or not _match(term, t.trip_id, reg, t.vehicle_id, t.driver_name, t.origin, t.destination):
            continue
        live = [r for r in by_trip.get(t.id, []) if r.status != "Rejected"]
        cost = sum(_req_cost(r)[1] or 0 for r in live)
        if live:
            st, tone = STATE.get(t.in_trip_state or "repairs", ("—", None))
        elif t.in_trip_state:
            st, tone = {"complete": ("No expenses · waiting for verification", None), "verified": ("No expenses · verified", "good"),
                        "returned": ("Sent back", "bad")}.get(t.in_trip_state, ("—", None))
        elif t.no_in_trip_repair:
            st, tone = "No repair", None
        else:
            continue
        states[st] += 1
        rows.append([t.trip_id, _iso(when), reg, clean(t.driver_name), f"{clean(t.origin)} → {clean(t.destination)}", len(live), cost,
                     {"v": st, "tone": tone}, clean(t.in_trip_completed_by), clean(t.in_trip_decided_by), clean(t.in_trip_return_reason)])
        for r in by_trip.get(t.id, []):
            what, c = _req_cost(r)
            label = {"Approved": "Recorded", "Scheduled": "Cost later", "Pending": "Pending", "Rejected": "Rejected"}[r.status]
            repair_rows.append([t.trip_id, reg, _dt(r.created_at), what, c,
                                {"v": label, "tone": "bad" if r.status == "Rejected" else "warn" if r.status == "Scheduled" else None},
                                clean(r.submitted_by_name), clean(r.reject_reason)])
    waiting = sum(v for k, v in states.items() if "waiting" in k.lower())
    return {
        "period": _period(start, end),
        "kpis": [{"label": "Trips", "value": str(len(rows)), "note": f"{sum(r[5] for r in rows)} in-trip repairs"},
                 {"label": "In-trip cost", "value": f"₹{sum(r[6] for r in rows):,.0f}"},
                 {"label": "Waiting for verification", "value": str(waiting)},
                 {"label": "Sent back", "value": str(states["Sent back"]), "tone": "bad" if states["Sent back"] else None}],
        "tables": [
            table("TRIPS — newest first", [("Trip", "text"), ("Trip date", "date"), ("Truck", "text"), ("Driver", "text"), ("Route", "text"),
                                           ("Repairs", "num"), ("Cost (₹)", "money"), ("Status", "text"), ("Sent by", "text", False),
                                           ("Verified by", "text", False), ("Sent back because", "text", False)],
                  rows, total=["TOTAL", None, f"{len(rows)} trips", "", "", sum(r[5] for r in rows), sum(r[6] for r in rows), "", "", "", ""]),
            table("BY STATUS", [("Status", "text"), ("Trips", "num")], [[k, v] for k, v in states.most_common()]),
            table("EVERY IN-TRIP REPAIR", [("Trip", "text"), ("Truck", "text"), ("Entered", "text"), ("Repair", "text"), ("Cost (₹)", "money"),
                                           ("Status", "text"), ("Entered by", "text"), ("Why rejected", "text", False)], repair_rows),
        ],
        "notes": ["Trips with in-trip repairs, or marked as having none, picked by their trip date.",
                  "Cost is the repairs that stand (rejected ones left out). Cost later: entered without a cost yet.",
                  "Status follows In Trip Maintenance: being entered → waiting for verification → verified, or sent back to fix."],
        "items": [],
    }


# ── Leave Requests ───────────────────────────────────────────────────────────

def _leave_requests(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    from routers.attendance import leave_mine_filter
    from security import TokenUser
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    L = models.LeaveRequest
    q = db.query(L)
    if role != "Admin":
        q = leave_mine_filter(q, TokenUser(id=o.get("user_id"), name=o.get("user_name") or "", role=role, staff_id=None))
    if start:
        q = q.filter(L.from_date >= start)
    if end:
        q = q.filter(L.from_date <= end)
    term = search.lower()
    reqs = [r for r in q.order_by(L.from_date.desc(), L.id.desc()).all()
            if _match(term, r.applicant_name, r.applicant_code, r.category, r.reason, r.status)]
    tone = {"Approved": "good", "Rejected": "bad", "Pending": "warn"}

    def days(r):
        return (r.to_date - r.from_date).days + 1

    rows = [[r.applicant_name, clean(r.applicant_code), r.category, _iso(r.from_date), _iso(r.to_date), days(r), clean(r.reason),
             {"v": r.status, "tone": tone.get(r.status)}, _dt(r.applied_at), clean(r.decided_by_name), _dt(r.decided_at)] for r in reqs]
    people = defaultdict(lambda: [0, 0, 0, 0])
    for r in reqs:
        p = people[(r.applicant_name, r.category)]
        p[0] += 1
        p[1] += days(r) if r.status == "Approved" else 0
        p[2] += r.status == "Pending"
        p[3] += r.status == "Rejected"
    st = Counter(r.status for r in reqs)
    return {
        "period": _period(start, end),
        "kpis": [{"label": "Requests", "value": str(len(reqs)), "note": f"{sum(days(r) for r in reqs)} days asked"},
                 {"label": "Approved", "value": str(st["Approved"]), "note": f"{sum(days(r) for r in reqs if r.status == 'Approved')} days"},
                 {"label": "Pending", "value": str(st["Pending"]), "tone": "warn" if st["Pending"] else None},
                 {"label": "Rejected", "value": str(st["Rejected"])}],
        "tables": [
            table("EVERY REQUEST — newest first", [("Name", "text"), ("Code", "text"), ("Category", "text"), ("From", "date"), ("To", "date"),
                                                   ("Days", "num"), ("Reason", "text"), ("Status", "text"), ("Applied", "text", False),
                                                   ("Decided by", "text"), ("Decided", "text", False)],
                  rows, total=["TOTAL", "", f"{len(rows)} requests", None, None, sum(r[5] for r in rows), "", "", "", "", ""]),
            table("BY PERSON", [("Name", "text"), ("Category", "text"), ("Requests", "num"), ("Days approved", "num"), ("Pending", "num"),
                                ("Rejected", "num")],
                  [[k[0], k[1], *v] for k, v in sorted(people.items(), key=lambda kv: (-kv[1][1], kv[0][0]))]),
        ],
        "notes": ["Requests are picked by their first day of leave. Days count both ends.",
                  "Admin sees every request; everyone else sees the ones they filed, as on the page."],
        "items": [],
    }


# ── Proof and Documents ──────────────────────────────────────────────────────

def _proof_documents(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    from routers.documents import _allowed, collect, missing_proofs
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    cats = _allowed(role)
    term = search.lower()

    def keep(r):
        d = (r.get("date") or "")[:10]
        d = date.fromisoformat(d) if d else None
        return _in(d, start, end) and _match(term, r["category_label"], r["title"], r["truck_id"], r["registration_number"],
                                             r["party"], r["invoice_number"], r["file_name"], r["uploaded_by"])

    docs = [r for r in collect(db, cats) if keep(r)]
    missing = [r for r in missing_proofs(db, cats) if keep(r)]
    by_type = defaultdict(lambda: [0, 0.0, 0])
    for r in docs:
        t = by_type[r["category_label"]]
        t[0] += 1
        t[1] += r["amount"] or 0
        t[2] += r["size_bytes"] or 0

    def row(r, gone=False):
        return [(r["date"] or "")[:10] or None, r["category_label"], clean(r["title"]), clean(r["registration_number"]),
                clean(r["party"]), clean(r["invoice_number"]), r["amount"],
                {"v": "missing", "tone": "bad"} if gone else clean(r["file_name"]), clean(r["uploaded_by"]), clean(r["ref"])]

    cols = [("Date", "date"), ("Type", "text"), ("Document", "text"), ("Truck", "text"), ("Vendor / person", "text"),
            ("Invoice / doc no.", "text"), ("Amount (₹)", "money"), ("File", "text"), ("Uploaded by", "text", False), ("Belongs to", "text", False)]
    return {
        "period": _period(start, end),
        "kpis": [{"label": "Documents", "value": str(len(docs)), "note": f"{len(by_type)} types"},
                 {"label": "Amount covered", "value": f"₹{sum(r['amount'] or 0 for r in docs):,.0f}"},
                 {"label": "Costs without a proof", "value": str(len(missing)), "tone": "bad" if missing else None,
                  "note": f"₹{sum(r['amount'] or 0 for r in missing):,.0f}"}],
        "tables": [
            table("BY TYPE", [("Type", "text"), ("Documents", "num"), ("Amount (₹)", "money"), ("Size (MB)", "num")],
                  [[k, v[0], v[1], round(v[2] / 1048576, 1)] for k, v in sorted(by_type.items(), key=lambda kv: -kv[1][0])],
                  total=["TOTAL", len(docs), sum(r["amount"] or 0 for r in docs), None]),
            table("COSTS STILL WITHOUT A PROOF", cols, [row(r, True) for r in missing]),
            table("EVERY DOCUMENT — newest first", cols, [row(r) for r in docs]),
        ],
        "notes": ["Every proof of payment and document in the app, picked by its date — the files stay where they were attached.",
                  "Costs still without a proof: costs entered with no bill or proof of payment uploaded yet.",
                  "Personal ID documents (Aadhaar, licence) are listed for Admin only."],
        "items": [],
    }


# ── Security Log ─────────────────────────────────────────────────────────────

def _bounds(start, end):
    lo = datetime.combine(start, datetime.min.time(), IST).astimezone(timezone.utc).replace(tzinfo=None) if start else None
    hi = datetime.combine(end + timedelta(days=1), datetime.min.time(), IST).astimezone(timezone.utc).replace(tzinfo=None) if end else None
    return lo, hi


def _security_log(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    A = models.AuditLog
    lo, hi = _bounds(start, end)
    q = db.query(A)
    if lo:
        q = q.filter(A.created_at >= lo)
    if hi:
        q = q.filter(A.created_at < hi)
    term = search.lower()
    logs = [a for a in q.order_by(A.id.desc()).limit(20000).all()
            if _match(term, a.event, a.outcome, a.actor_name, a.actor_role, a.resource, a.ip_address, a.detail)]
    failed = [a for a in logs if a.outcome != "success"]
    events = defaultdict(lambda: [0, 0])
    people = defaultdict(lambda: [0, 0, set(), None])
    for a in logs:
        events[a.event][0 if a.outcome == "success" else 1] += 1
        p = people[(clean(a.actor_name) or "Unknown", clean(a.actor_role))]
        p[0 if a.outcome == "success" else 1] += 1
        if a.ip_address:
            p[2].add(a.ip_address)
        p[3] = p[3] or a.created_at

    def row(a):
        return [_dt(a.created_at), a.event, {"v": a.outcome, "tone": None if a.outcome == "success" else "bad"}, clean(a.actor_name),
                clean(a.actor_role), clean(a.resource), clean(a.ip_address), clean(a.detail)]

    cols = [("When", "text"), ("Event", "text"), ("Outcome", "text"), ("Who", "text"), ("Role", "text"), ("Resource", "text"),
            ("IP address", "text"), ("Detail", "text", False)]
    return {
        "period": _period(start, end),
        "kpis": [{"label": "Events", "value": f"{len(logs):,}"},
                 {"label": "Failed or blocked", "value": str(len(failed)), "tone": "bad" if failed else None},
                 {"label": "People", "value": str(len(people))},
                 {"label": "IP addresses", "value": str(len({a.ip_address for a in logs if a.ip_address}))}],
        "tables": [
            table("FAILED OR BLOCKED — newest first", cols, [row(a) for a in failed[:1000]]),
            table("BY EVENT", [("Event", "text"), ("Succeeded", "num"), ("Failed", "num")],
                  [[k, v[0], {"v": v[1], "tone": "bad"} if v[1] else 0] for k, v in sorted(events.items(), key=lambda kv: -sum(kv[1]))]),
            table("BY PERSON", [("Who", "text"), ("Role", "text"), ("Events", "num"), ("Failed", "num"), ("IP addresses", "num"), ("Last seen", "text")],
                  [[k[0], k[1], v[0] + v[1], v[1], len(v[2]), _dt(v[3])] for k, v in sorted(people.items(), key=lambda kv: -(kv[1][0] + kv[1][1]))]),
            table(f"EVERY EVENT — newest first{' (latest 3,000)' if len(logs) > 3000 else ''}", cols, [row(a) for a in logs[:3000]]),
        ],
        "notes": ["The Security Log: logins, failed logins, privileged actions, document downloads, deletes and backups.",
                  "Failed or blocked: anything whose outcome isn't success (a wrong password, a blocked device, a refused action).",
                  "The full list stops at the latest 3,000 events; the counts cover them all."],
        "items": [],
    }


# ── SW Usage Analytics ───────────────────────────────────────────────────────

def _utc(d):
    return d.replace(tzinfo=timezone.utc) if d is not None and d.tzinfo is None else d


def _usage(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    import usage_actions
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    S = models.UsageSession
    lo, hi = _bounds(start, end)
    q = db.query(S)
    if lo:
        q = q.filter(S.login_at >= lo)
    if hi:
        q = q.filter(S.login_at < hi)
    term = search.lower()
    sessions = [s for s in q.all() if _match(term, s.staff_name, s.staff_role)]
    actions = usage_actions.count_actions_by_actor(db, _utc(lo), _utc(hi))
    people = {}
    for s in sessions:
        p = people.setdefault(s.staff_id, {"name": s.staff_name, "role": s.staff_role, "active": 0, "idle": 0, "login": 0,
                                           "n": 0, "last": None, "days": set()})
        p["active"] += s.total_active_seconds or 0
        p["idle"] += s.total_idle_seconds or 0
        ended = s.logout_at or s.last_heartbeat_at
        p["login"] += max(int((ended - s.login_at).total_seconds()), 0) if ended and s.login_at else 0
        p["n"] += 1
        if s.last_heartbeat_at and (p["last"] is None or s.last_heartbeat_at > p["last"]):
            p["last"] = s.last_heartbeat_at
        p["days"].add(_utc(s.login_at).astimezone(IST).date())
    ids = [s.id for s in sessions]
    names = {s.id: s.staff_name for s in sessions}
    mods = defaultdict(lambda: [0, 0, 0, set()])
    for i in range(0, len(ids), 1000):
        for m in db.query(models.ModuleUsage).filter(models.ModuleUsage.session_id.in_(ids[i:i + 1000])):
            b = mods[m.module]
            b[0] += m.active_seconds or 0
            b[1] += m.idle_seconds or 0
            b[2] += m.visit_count or 0
            b[3].add(names.get(m.session_id))
    rows = [[p["name"], clean(p["role"]), len(p["days"]), p["n"], _hours(p["active"]), _hours(p["idle"]), _hours(p["login"]),
             actions.get(p["name"], 0), _dt(p["last"])] for p in sorted(people.values(), key=lambda p: -p["active"])]
    return {
        "period": _period(start, end),
        "kpis": [{"label": "People", "value": str(len(people))},
                 {"label": "Active hours", "value": f"{_hours(sum(p['active'] for p in people.values())):,.1f}"},
                 {"label": "Sessions", "value": str(len(sessions))},
                 {"label": "Actions", "value": f"{sum(r[7] for r in rows):,}"}],
        "tables": [
            table("BY PERSON — most active first", [("Name", "text"), ("Role", "text"), ("Days used", "num"), ("Sessions", "num"),
                                                    ("Active hours", "num"), ("Idle hours", "num"), ("Logged-in hours", "num"),
                                                    ("Actions", "num"), ("Last seen", "text")],
                  rows, total=["TOTAL", "", None, sum(r[3] for r in rows), sum(r[4] for r in rows), sum(r[5] for r in rows),
                               sum(r[6] for r in rows), sum(r[7] for r in rows), ""]),
            table("BY MODULE — most used first", [("Module", "text"), ("Active hours", "num"), ("Idle hours", "num"), ("Visits", "num"),
                                                  ("People", "num")],
                  [[k, _hours(v[0]), _hours(v[1]), v[2], len(v[3] - {None})] for k, v in sorted(mods.items(), key=lambda kv: -kv[1][0])]),
        ],
        "notes": ["Sessions are picked by their login time. Active: the app in use; idle: open but untouched.",
                  "Actions: the changes each person made (the Activity Log's count).",
                  "Modules follow the sidebar's sections."],
        "items": [],
    }


# ── Our Facilities ───────────────────────────────────────────────────────────

def _facilities(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    o = opts or {}
    start, end = o.get("start"), o.get("end")
    term = search.lower()
    E = models.CfsYardEntry
    entries = [e for e in db.query(E).filter(E.deleted_at.is_(None)).order_by(E.kind, E.name).all()
               if _match(term, e.kind, e.name, e.address, e.pincode, e.pin_label)]
    rows = [[e.kind, e.name, clean(e.address), clean(e.pincode), "Yes" if e.lat is not None else {"v": "No pin", "tone": "warn"},
             clean(e.pin_label)] for e in entries]
    V = models.CfsYardEditEvent
    lo, hi = _bounds(start, end)
    q = db.query(V)
    if lo:
        q = q.filter(V.created_at >= lo)
    if hi:
        q = q.filter(V.created_at < hi)
    events = [v for v in q.order_by(V.id.desc()).limit(3000).all() if _match(term, v.kind, v.name, v.event, v.detail, v.actor_name)]
    kinds = Counter(e.kind for e in entries)
    return {
        "period": _period(start, end),
        "kpis": [{"label": "Facilities", "value": str(len(entries))},
                 {"label": "CFS", "value": str(kinds["CFS"])}, {"label": "Yards", "value": str(kinds["YARD"])},
                 {"label": "Fuel stations", "value": str(kinds["FUEL"])},
                 {"label": "Without a map pin", "value": str(sum(1 for e in entries if e.lat is None))}],
        "tables": [
            table("EVERY FACILITY", [("Type", "text"), ("Name", "text"), ("Address", "text"), ("Pincode", "text"), ("Map pin", "text"),
                                     ("Pin place", "text", False)], rows),
            table("CHANGES IN THE PERIOD — newest first", [("When", "text"), ("Type", "text"), ("Name", "text"), ("Change", "text"),
                                                           ("Detail", "text"), ("By", "text")],
                  [[_dt(v.created_at), v.kind, v.name, v.event, clean(v.detail), clean(v.actor_name)] for v in events]),
        ],
        "notes": ["Every CFS and yard on Our Facilities today; the period picks only the changes listed.",
                  "A map pin lets the app work out distances to the facility."],
        "items": [],
    }


ALL = ("Admin", "Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance", "Trip Sheet Register",
       "Yard Supervisor", "Auditor", "Yard Coordinator")
KINDS = {
    "hub_assign": (_hub_assign, "Assign Maintenance", ("Admin", "Maintenance")),
    "hub_active": (_hub_active, "Active Maintenance", ("Admin", "Maintenance")),
    "hub_resolved": (_hub_resolved, "Resolved Maintenance", ("Admin", "Maintenance")),
    "hub_intrip": (_hub_intrip, "In Trip Maintenance", ("Admin", "Maintenance", "Accounts")),
    "leave_requests": (_leave_requests, "Leave Requests", ALL),
    "proof_documents": (_proof_documents, "Proof and Documents", ("Admin", "Accounts")),
    "security_log": (_security_log, "Security Log", ("Admin",)),
    "usage": (_usage, "SW Usage Analytics", ("Admin",)),
    "facilities": (_facilities, "Our Facilities", ("Admin", "Commercial Manager", "Assistant Commercial Manager")),
}
rr.KINDS.update({k: (fn, title, title) for k, (fn, title, _) in KINDS.items()})
rr.KIND_ROLES.update({k: roles for k, (_, _, roles) in KINDS.items()})
rr.WITH_OPTS = tuple(dict.fromkeys(rr.WITH_OPTS + tuple(KINDS)))
