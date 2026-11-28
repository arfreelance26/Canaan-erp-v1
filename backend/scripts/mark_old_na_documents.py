"""Marks documents as Not Applicable where staff typed a note like "NO NP" or
"NO NATIONAL PERMIT" in the document's number box (before Not Applicable existed).

For each one: the document is marked Not Applicable (reason "Marked from old
note: <the note>", by "Admin (old note)"), the note is cleared from the number
box, and it's logged in Compliance & Renewals → Edit History. Only documents
with no expiry date are touched — a truck that has a real date keeps it.

Run it on the server, from the backend folder (it uses the server's .env, the
same database as the app), after restarting the backend once:

    python scripts/mark_old_na_documents.py            # check only: lists them, saves nothing
    python scripts/mark_old_na_documents.py --apply    # mark them

Running it again finds nothing more to mark.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

# doc key → (number column, date column, history label)
NUMBERED = {
    "road_tax": ("road_tax_number", "road_tax_date", "Road Tax"),
    "national_permit": ("national_permit_number", "national_permit_date", "National Permit"),
    "local_permit": ("local_permit_number", "local_permit_date", "Local Permit"),
    "pollution_cert": ("pollution_certificate_number", "pollution_certificate_date", "Pollution Certificate"),
}
# "NO NP", "NO NATIONAL PERMIT", "NA", "N/A", "NIL", "NOT APPLICABLE", "NOT REQUIRED"
NA_NOTE = re.compile(r"^\s*(NO\b.*|N\s*/?\s*A\.?|NIL|NOT\s+(APPLICABLE|REQUIRED|AVAILABLE).*)\s*$", re.I)


def is_na_note(text) -> bool:
    return bool(text) and bool(NA_NOTE.match(str(text)))


def find(db) -> list[tuple]:
    import models
    out = []
    for t in db.query(models.Truck).filter(models.Truck.deleted_at.is_(None)).order_by(models.Truck.truck_id):
        for key, (num_col, date_col, label) in NUMBERED.items():
            note = getattr(t, num_col)
            if is_na_note(note) and getattr(t, date_col) is None and not t.doc_not_applicable(key):
                out.append((t, key, num_col, label, note))
    return out


def mark(db, apply: bool) -> list[dict]:
    import models
    rows = []
    now = datetime.now(timezone.utc)
    for t, key, num_col, label, note in find(db):
        rows.append({"truck": t.registration_number, "document": label, "note": note})
        if not apply:
            continue
        reason = f"Marked from old note: {note.strip()}"
        marks = dict(t.docs_not_applicable or {})
        marks[key] = {"reason": reason, "by": "Admin (old note)", "at": now.isoformat()}
        t.docs_not_applicable = marks
        setattr(t, num_col, None)
        t.version = (t.version or 1) + 1
        db.add(models.ComplianceUpdateHistory(
            truck_id=t.id, document_type=label, updated_at=now, updated_by_name="Admin (old note)",
            action="Not Applicable", note=reason,
        ))
    if apply:
        db.commit()
    return rows


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="mark them (without it, only lists them)")
    args = ap.parse_args()
    from database import SessionLocal
    db = SessionLocal()
    try:
        rows = mark(db, args.apply)
    finally:
        db.close()
    if not rows:
        print("Nothing to mark.")
        return
    for r in rows:
        print(f"{r['truck']} | {r['document']} | note: {r['note']}")
    print(f"\n{len(rows)} document(s)" + (" marked Not Applicable." if args.apply else ". Run again with --apply to mark them."))


if __name__ == "__main__":
    main()
