"""Connect → Document Movement → View, and Reports Center's Document Movement
Report (2026-12-09). Registered as the "docmove" kind in resource_report.py, so
the Excel writer, preview and PDF are shared.

Movements are picked by their date sent. Everyone sees the movements they sent
or received; Admin sees all — the same as the page.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date

from sqlalchemy import or_
from sqlalchemy.orm import Session, selectinload

import models
import resource_report as rr
from maintenance_report import _iso, _period_label, _sheet_names
from resource_report import box, clean, table

STATUS = {"sent": "Waiting for receiver", "received": "With receiver", "returning": "Being returned",
          "returned": "Returned", "kept": "Handed over"}
STATUS_TONE = {"sent": "warn", "received": None, "returning": "warn", "returned": "good", "kept": None}


def _dt(v) -> str:
    return v.strftime("%d-%m-%Y %I:%M %p") if v else ""


def _late(m, today: date) -> bool:
    return bool(m.needs_return and m.expected_return and m.status in ("sent", "received") and m.expected_return < today)


def _docmove(db: Session, search: str, today: date, role: str = "", opts: dict | None = None) -> dict:
    o = opts or {}
    start, end, me = o.get("start"), o.get("end"), o.get("user_id")
    D = models.DocumentMovement
    q = db.query(D).options(selectinload(D.items)).filter(D.deleted_at.is_(None))
    if role != "Admin":
        q = q.filter(or_(D.sender_id == me, D.receiver_id == me))
    if start:
        q = q.filter(D.sent_date >= start)
    if end:
        q = q.filter(D.sent_date <= end)
    term = (search or "").strip().lower()
    rows = []
    for m in q.order_by(D.sent_date.desc(), D.id.desc()).all():
        hay = " ".join([f"DM-{m.id:04d}", m.reason or "", m.sender_name or "", m.receiver_name or "", m.truck_reg or "",
                        *[f"{i.name} {i.doc_number}" for i in m.items]]).lower()
        if not term or term in hay:
            rows.append(m)

    def status_cell(m):
        if _late(m, today):
            return {"v": f"{STATUS[m.status]} · LATE", "tone": "bad"}
        tone = STATUS_TONE.get(m.status)
        return {"v": STATUS.get(m.status, m.status), "tone": tone} if tone else STATUS.get(m.status, m.status)

    def docs(m):
        return ", ".join(f"{i.name} ({i.doc_number})" for i in m.items)

    # A sheet per person who received documents: what they got and what they still hold.
    by_receiver = defaultdict(list)
    for m in rows:
        by_receiver[m.receiver_name].append(m)
    people = sorted(by_receiver, key=lambda n: (-len(by_receiver[n]), n))
    sheets = dict(zip(people, _sheet_names([clean(n) or "Unknown" for n in people])))

    every = [[f"DM-{m.id:04d}", _iso(m.sent_date), docs(m), clean(m.reason), clean(m.sender_name),
              {"v": clean(m.receiver_name), "link": sheets[m.receiver_name]}, clean(m.truck_reg),
              _iso(m.expected_return) if m.needs_return else "Not coming back", status_cell(m),
              _dt(m.received_at), _dt(m.handed_back_at), _dt(m.returned_at), clean(m.hand_back_note)] for m in rows]
    late = [m for m in rows if _late(m, today)]
    out_now = [m for m in rows if m.status in ("sent", "received", "returning")]
    per_doc = defaultdict(int)
    for m in rows:
        for i in m.items:
            per_doc[i.name] += 1

    person_rows = []
    totals = defaultdict(lambda: [0, 0, 0, 0])            # sent, received, holding now, late
    for m in rows:
        totals[m.sender_name][0] += 1
        totals[m.receiver_name][1] += 1
        if m.status == "received":
            totals[m.receiver_name][2] += 1
        if _late(m, today):
            totals[m.receiver_name][3] += 1
    for name, (s, r, h, l) in sorted(totals.items(), key=lambda kv: (-kv[1][2], kv[0])):
        cell = {"v": clean(name), "link": sheets[name]} if name in sheets else clean(name)
        person_rows.append([cell, s, r, h, {"v": l, "tone": "bad"} if l else 0])

    items = []
    for name in people:
        ms = by_receiver[name]
        holding = [m for m in ms if m.status == "received"]
        n_late = sum(1 for m in ms if _late(m, today))
        items.append({
            "sheet": sheets[name], "title": clean(name), "subtitle": f"{len(ms)} movements received · newest first",
            "boxes": [box("DOCUMENTS WITH THEM", [("Movements received", len(ms), "num"),
                                                  ("Holding now", len(holding), "num", "warn" if holding else None),
                                                  ("Late", n_late, "num", "bad" if n_late else None)])],
            "tables": [table("MOVEMENTS", [("ID", "text"), ("Date sent", "date"), ("Documents", "text"), ("Reason", "text"),
                                           ("From", "text"), ("Back by", "text"), ("Status", "text"), ("Got it", "text", False),
                                           ("Handed back", "text", False), ("Returned", "text", False)],
                             [[f"DM-{m.id:04d}", _iso(m.sent_date), docs(m), clean(m.reason), clean(m.sender_name),
                               _iso(m.expected_return) if m.needs_return else "Not coming back", status_cell(m),
                               _dt(m.received_at), _dt(m.handed_back_at), _dt(m.returned_at)] for m in ms])],
        })

    n_docs = sum(len(m.items) for m in rows)
    return {
        "period": {"start": _iso(start), "end": _iso(end), "label": _period_label(start, end) if start or end else "All time"},
        "kpis": [
            {"label": "Movements", "value": str(len(rows)), "note": f"{n_docs} documents"},
            {"label": "Out now", "value": str(len(out_now)), "note": "not back yet or not confirmed"},
            {"label": "Late", "value": str(len(late)), "tone": "bad" if late else None, "note": "past the date they should be back"},
            {"label": "Returned", "value": str(sum(1 for m in rows if m.status == "returned"))},
            {"label": "Handed over for good", "value": str(sum(1 for m in rows if m.status == "kept"))},
        ],
        "tables": [
            table("LATE — past the date they should be back", [("ID", "text"), ("Documents", "text"), ("With", "text"), ("From", "text"),
                                                              ("Back by", "date"), ("Days late", "num")],
                  [[f"DM-{m.id:04d}", docs(m), clean(m.receiver_name), clean(m.sender_name), _iso(m.expected_return),
                    {"v": (today - m.expected_return).days, "tone": "bad"}] for m in late]),
            table("EVERY MOVEMENT — newest first, click a name to open their sheet",
                  [("ID", "text"), ("Date sent", "date"), ("Documents", "text"), ("Reason", "text"), ("From", "text"), ("To", "link"),
                   ("Truck", "text"), ("Back by", "text"), ("Status", "text"), ("Got it", "text", False),
                   ("Handed back", "text", False), ("Returned", "text", False), ("Hand-back note", "text", False)], every),
            table("BY PERSON", [("Person", "link"), ("Sent", "num"), ("Received", "num"), ("Holding now", "num"), ("Late", "num")],
                  person_rows),
            table("BY DOCUMENT", [("Document", "text"), ("Times moved", "num")],
                  [[k, v] for k, v in sorted(per_doc.items(), key=lambda kv: (-kv[1], kv[0]))]),
        ],
        "notes": [
            "Movements are picked by their date sent. Deleted movements are left out.",
            "Late: the documents should be back by now but the receiver hasn't handed them back (or hasn't confirmed getting them).",
            "Holding now: the receiver confirmed they got the documents and hasn't handed them back yet.",
            "Admin sees every movement; everyone else sees the ones they sent or received, as on the page.",
        ],
        "items": items,
    }


rr.KINDS["docmove"] = (_docmove, "Document Movement", "Document Movement")
rr.KIND_ROLES["docmove"] = ("Admin", "Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance",
                            "Trip Sheet Register", "Yard Supervisor", "Yard Coordinator")
rr.WITH_OPTS = tuple(dict.fromkeys(rr.WITH_OPTS + ("docmove",)))
