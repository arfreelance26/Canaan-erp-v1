"""scripts/fill_invoice_dates_from_remarks.py (2026-12-12): the bill date read
from old maintenance Remarks, and --apply fills only empty invoice dates."""
import os
import sys
from datetime import date, timedelta

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import fill_invoice_dates_from_remarks as S  # noqa: E402


def test_reads_the_bill_date():
    assert S.read_date("BILL NO. 1517 DT 02.10.2026") == (date(2026, 10, 2), "Sure", "")
    assert S.read_date("BILL NO. 1530DT 09.10.2026")[:2] == (date(2026, 10, 9), "Sure")
    assert S.read_date("BILL NO. CR/26-27/4568 T 29.09.2026.")[:2] == (date(2026, 9, 29), "Sure")
    assert S.read_date("INV. NO. PCR6482 DATED 23/06/26")[:2] == (date(2026, 6, 23), "Sure")
    assert S.read_date("BILL NO. CR/26-27/22.09.2026")[:2] == (date(2026, 9, 22), "Likely")
    assert S.read_date("PUNCTURE BILL")[0] is None
    assert S.read_date("dated 31.02.2026")[0] is None
    assert S.read_date("old 01.01.2026 new 05.01.2026")[2] == "Several dates, none marked DT"


def test_apply_fills_only_empty_dates(api, db, truck):
    import models
    start = date.today() - timedelta(days=5)
    mk = lambda **kw: models.MaintenanceRecord(truck_id=truck.id, date=start, odometer=1, maintenance_type="PT-Inv", cost=10, **kw)
    good = mk(description=f"BILL NO. 9 DT {start:%d.%m.%Y}")
    far = mk(description="INV DT 01.01.2020")
    kept = mk(description=f"BILL NO. 9 DT {start:%d.%m.%Y}", invoice_date=start - timedelta(days=1))
    db.add_all([good, far, kept])
    db.commit()
    try:
        out = os.path.join(os.path.dirname(__file__), "..")
        S.main(["--out", out])                      # check only: nothing saved
        db.commit()                                 # new snapshot: main() used its own session
        assert db.get(models.MaintenanceRecord, good.id).invoice_date is None
        S.main(["--apply", "--out", out])
        db.commit()                                 # new snapshot: main() used its own session
        assert db.get(models.MaintenanceRecord, good.id).invoice_date == start
        assert db.get(models.MaintenanceRecord, far.id).invoice_date is None          # too far from the start
        assert db.get(models.MaintenanceRecord, kept.id).invoice_date == start - timedelta(days=1)
        assert db.query(models.MaintenanceRecordEditEvent).filter_by(record_id=good.id, actor_name=S.SCRIPT_NAME).count() == 1
        (undo,) = [f for f in os.listdir(out) if f.startswith("invoice_dates_undo_")]
        body = open(os.path.join(out, undo), encoding="utf-8").read()
        assert f"WHERE id IN ({good.id})" in body and str(kept.id) not in body.split("IN (")[1].split(")")[0]
    finally:
        for f in os.listdir(out):
            if f.startswith(("invoice_dates_from_remarks_", "invoice_dates_undo_")):
                os.remove(os.path.join(out, f))
        for r in (good, far, kept):
            db.query(models.MaintenanceRecordEditEvent).filter_by(record_id=r.id).delete()
            db.delete(db.get(models.MaintenanceRecord, r.id))
        db.commit()
