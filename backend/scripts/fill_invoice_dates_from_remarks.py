"""Fills the empty Invoice Date of old maintenance records from the bill date
typed in their Remarks ("BILL NO. 1517 DT 02.10.2026").

Maintenance date pickers and reports go by the Invoice Date (2026-12-12); a
record without one falls back to its start date. Many old records have the
bill date only in Remarks, so this copies it into the Invoice Date.

The rule, per record with no invoice date (on the record or any repair):
  - a date written right after DT / DATED / DATE (also "1460DT 04.09.2026"
    and the typo "T 29.09.2026") is used -> "Sure";
  - otherwise, when Remarks hold exactly one date, that one -> "Likely";
  - several different dates with no DT, or none -> left alone, listed.
  A date more than 30 days before the work started or more than 120 days
  after it is listed for a person instead of filled.
An Invoice Date already filled is never changed. The record's repairs with
no invoice date get the same date (the bill covers the record).

Run it from the backend folder (it uses the server's .env, the same database
as the app):

    python scripts/fill_invoice_dates_from_remarks.py            # check only: lists them, saves nothing
    python scripts/fill_invoice_dates_from_remarks.py --apply    # save them

Every record checked goes to an Excel list (invoice_dates_from_remarks_<date>_<time>.xlsx);
every fill is written to the record's Edit History ("Invoice date script"),
and --apply also writes invoice_dates_undo_<date>_<time>.sql, which empties
exactly the dates it filled. It prints the database name first: check it.
Running it again finds nothing more to fill.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from datetime import date, datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

SCRIPT_NAME = "Invoice date script"
BEFORE_DAYS = 30      # a bill this long before the work started is suspicious
AFTER_DAYS = 120      # ... or this long after
# A look-ahead, so overlapping candidates are all tried: in "CR/26-27/22.09.2026"
# the invalid "26-27/22" mustn't hide the real "22.09.2026".
DATE_RE = re.compile(r"(?=(?<!\d)(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{4}|\d{2})(?!\d))")
# "DT", "DT.", "DATED", "DATE:", "D T", and the typo "T " just before the date.
LABEL_RE = re.compile(r"(?:(?<![A-Z])D\.?\s*T\.?|DATED|DATE|(?<![A-Z])T)\s*[:.\-]?\s*$", re.I)


def _parse(m: re.Match) -> date | None:
    d, mth, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if y < 100:
        y += 2000
    try:
        out = date(y, mth, d)
    except ValueError:
        return None
    return out if 2000 <= out.year <= date.today().year + 1 else None


def read_date(remarks: str | None) -> tuple[date | None, str, str]:
    """(date, how sure: "Sure" | "Likely" | "", why not when no date)."""
    text = remarks or ""
    found = [(m, _parse(m)) for m in DATE_RE.finditer(text)]
    if not found:
        return None, "", "No date in the remarks"
    labelled = [d for m, d in found if d and LABEL_RE.search(text[max(0, m.start() - 8):m.start()])]
    if labelled:
        if len(set(labelled)) == 1:
            return labelled[0], "Sure", ""
        return None, "", "Several bill dates"
    good = {d for _, d in found if d}
    if not good:
        return None, "", "The date in the remarks isn't a real date"
    if len(good) == 1:
        return next(iter(good)), "Likely", ""
    return None, "", "Several dates, none marked DT"


def find(db) -> list[dict]:
    """Every record with no invoice date at all, oldest first."""
    import models
    from sqlalchemy.orm import selectinload
    recs = (db.query(models.MaintenanceRecord).options(selectinload(models.MaintenanceRecord.items))
            .filter(models.MaintenanceRecord.invoice_date.is_(None))
            .order_by(models.MaintenanceRecord.date, models.MaintenanceRecord.id).all())
    regs = dict(db.query(models.Truck.id, models.Truck.registration_number))
    out = []
    for r in recs:
        if any(i.invoice_date for i in r.items):
            continue
        day, sure, why = read_date(r.description)
        fill = day is not None
        if fill and r.date:
            gap = (day - r.date).days
            if gap < -BEFORE_DAYS:
                fill, why = False, f"Bill date is {-gap} days before the work started"
            elif gap > AFTER_DAYS:
                fill, why = False, f"Bill date is {gap} days after the work started"
        out.append({"record": r, "truck": regs.get(r.truck_id, ""), "day": day, "sure": sure,
                    "fill": fill, "why": why})
    return out


def _write_list(rows: list[dict], path: str, applied: bool) -> None:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    wb = Workbook()
    ws = wb.active
    ws.title = "Invoice dates"
    head = ["Truck", "Start Date", "Maintenance Type", "Cost (Rs.)", "Remarks", "Date read", "How sure",
            "Saved" if applied else "Will fill", "Why not"]
    ws.append(head)
    for c in ws[1]:
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = PatternFill("solid", fgColor="1F3A68")
    for x in sorted(rows, key=lambda x: (not x["fill"], x["sure"] != "Sure", x["truck"], x["record"].date or date.min)):
        r = x["record"]
        ws.append([x["truck"], r.date, r.maintenance_type or "", float(r.cost or 0), (r.description or "").replace("\n", " "),
                   x["day"], x["sure"], "Yes" if x["fill"] else "No", x["why"]])
        if not x["fill"]:
            for c in ws[ws.max_row]:
                c.fill = PatternFill("solid", fgColor="FCE4D6")
    for row in ws.iter_rows(min_row=2):
        row[1].number_format = row[5].number_format = "DD-MM-YYYY"
        row[3].number_format = "#,##0.00"
        row[4].alignment = Alignment(wrap_text=True, vertical="top")
    for col, w in zip("ABCDEFGHI", (14, 12, 22, 12, 70, 12, 10, 10, 40)):
        ws.column_dimensions[col].width = w
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = ws.dimensions
    wb.save(path)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Fill empty maintenance Invoice Dates from the bill date in Remarks.")
    ap.add_argument("--apply", action="store_true", help="save (default: check only)")
    ap.add_argument("--out", default=os.getcwd(), help="folder for the Excel list (default: here)")
    a = ap.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass

    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(HERE), ".env"))
    import database
    import models
    from sqlalchemy import text
    db = database.SessionLocal()
    try:
        if not a.apply:     # check only: this one transaction can't write (no SESSION, so the pool stays clean)
            db.execute(text("SET TRANSACTION READ ONLY"))
        print(f"Database: {db.execute(text('SELECT DATABASE()')).scalar()}"
              f"{'' if a.apply else '  (check only)'}\n")
        rows = find(db)
        if not rows:
            print("Every maintenance record has an invoice date.")
            return 0
        ok = [x for x in rows if x["fill"]]
        left = [x for x in rows if not x["fill"]]
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        path = os.path.join(a.out, f"invoice_dates_from_remarks_{stamp}.xlsx")
        _write_list(rows, path, a.apply)
        sure = sum(1 for x in ok if x["sure"] == "Sure")
        print(f"{len(rows)} record(s) with no invoice date: {len(ok)} can be filled "
              f"({sure} sure, {len(ok) - sure} likely), {len(left)} left alone.")
        if not a.apply:
            print(f"\nCheck only - nothing saved. Listed in {path}\nRun again with --apply to save.")
            return 0
        for x in ok:
            r = x["record"]
            r.invoice_date = x["day"]
            r.version = (r.version or 1) + 1      # an open edit form sees the change
            for i in r.items:
                if i.invoice_date is None:
                    i.invoice_date = x["day"]
            db.add(models.MaintenanceRecordEditEvent(
                truck_id=r.truck_id, record_id=r.id, maintenance_type=(r.maintenance_type or "Maintenance")[:200],
                record_date=r.date, event="Record Edited", actor_name=SCRIPT_NAME, actor_role="Admin"))
        # An undo file first: running it puts these invoice dates back to empty.
        undo = os.path.join(a.out, f"invoice_dates_undo_{stamp}.sql")
        rec_ids = ",".join(str(x["record"].id) for x in ok)
        item_ids = ",".join(str(i.id) for x in ok for i in x["record"].items if i.invoice_date == x["day"])
        with open(undo, "w", encoding="utf-8") as fh:
            fh.write(f"-- Undo {SCRIPT_NAME} run {stamp}: empties the {len(ok)} invoice dates it filled.\n")
            fh.write(f"UPDATE maintenance_records SET invoice_date = NULL WHERE id IN ({rec_ids});\n")
            if item_ids:
                fh.write(f"UPDATE maintenance_record_items SET invoice_date = NULL WHERE id IN ({item_ids});\n")
            fh.write(f"DELETE FROM maintenance_record_edit_events WHERE actor_name = '{SCRIPT_NAME}' AND record_id IN ({rec_ids});\n")
        db.commit()
        print(f"\nFilled {len(ok)} invoice date(s). Listed in {path}\nTo undo: run {undo}")
        return 0
    finally:
        db.rollback()       # nothing left open
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
