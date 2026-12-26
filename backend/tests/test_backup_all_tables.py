"""routers/backup.py: the SQL and Excel backups cover every table (2026-12-07 -
the old hand-kept list missed 70: Edit History, chat, notes, Default Batta...),
chat message bodies go into the SQL, and a required file column is written
empty so its row still restores (the file itself is in the files ZIP)."""
import io

from openpyxl import load_workbook

import models
from routers import backup as B


def test_every_table_is_in_both_backups(api):
    # Every table but the saved map lookups (geo_cache, left out 2026-12-25).
    names = {t.name for t in models.Base.metadata.sorted_tables} - B.SKIP_TABLES
    sql = api.get("/backup/sql").content.decode("utf-8")
    for n in names:
        assert f"-- Table: {n}\n" in sql, n
    assert "-- Table: geo_cache" not in sql
    assert sql.rstrip().endswith("SET FOREIGN_KEY_CHECKS = 1;")
    sheets = load_workbook(io.BytesIO(api.get("/backup/excel").content), read_only=True).sheetnames
    assert len(sheets) == len(set(s.lower() for s in sheets)) == len(names)
    assert "geo_cache" not in sheets


def test_sql_rows_are_written(api, db, truck):
    """Rows come out batch by batch, one INSERT each, with the row count after."""
    sql = api.get("/backup/sql").content.decode("utf-8")
    block = sql.split("-- Table: trucks\n", 1)[1].split("\n\n", 1)[0]
    inserts = [l for l in block.splitlines() if l.startswith("INSERT INTO `trucks`")]
    assert inserts and block.splitlines()[-1] == f"-- ({len(inserts)} rows)"
    assert truck.truck_id in block


def test_excel_cell_never_too_long():
    long = "x" * 40000
    out = B._serialize_xlsx(long)
    assert len(out) == B.EXCEL_CELL_MAX and out.endswith("\u2026")
    assert B._serialize_xlsx("a\x01b") == "ab"   # a character Excel refuses is dropped
    assert B._serialize_xlsx({"k": 1}) == '{"k": 1}'


def test_parents_come_before_children():
    order = [t.name for t in B.all_tables()]
    assert order.index("trips") < order.index("trip_sheets") < order.index("trip_edit_events") or \
        order.index("trips") < order.index("trip_edit_events")
    assert order.index("staff") < order.index("chat_messages")


def test_binary_columns():
    t = models.Base.metadata.tables
    chat = [c.name for c in B._sql_columns(t["chat_messages"])]
    assert "ciphertext" in chat and "paid_proof_ciphertext" not in chat   # body kept, proof file in the ZIP
    assert "data" in [c.name for c in B._sql_columns(t["maintenance_proofs"])]   # required: written empty
    assert "photo_blob" not in [c.name for c in B._sql_columns(t["trucks"])]
    assert "ciphertext" not in B._file_columns(t["chat_messages"])
    assert {x.name for x in B.file_tables()} >= {"trucks", "notice_images", "party_halt_recoveries", "chat_messages"}
    assert B._serialize_sql(b"\x01\xff") == "X'01ff'" and B._serialize_sql(b"") == "''"


def test_files_zip_has_compliance_file(api, db, truck):
    import zipfile
    rec = models.TruckComplianceRecord(truck_id=truck.id, doc_type="rc", kind="Renewal",
                                       file_blob=b"%PDF-pytest", file_name="pytest.pdf")
    db.add(rec)
    db.commit()
    z = zipfile.ZipFile(io.BytesIO(api.get("/backup/files").content))
    name = f"truck_compliance_records/{rec.id}/file_blob__pytest.pdf"
    assert name in z.namelist() and z.read(name) == b"%PDF-pytest"


def test_a_big_table_is_never_held_in_memory(api, db, tmp_path):
    """Built in memory, the backup outgrew the server and could not be downloaded (2026-12-25)."""
    import tracemalloc
    from sqlalchemy import text
    db.execute(text("INSERT INTO audit_logs (created_at, event, detail) "
                    "WITH RECURSIVE n AS (SELECT 1 i UNION ALL SELECT i + 1 FROM n WHERE i < 900) "
                    "SELECT NOW(), 'pytest.big', REPEAT('x', 40000) FROM n"))
    db.commit()
    try:
        out = tmp_path / "all.sql"
        tracemalloc.start()
        B.write_sql(db, str(out))
        peak = tracemalloc.get_traced_memory()[1]
        assert out.stat().st_size > 36_000_000 and peak < 30_000_000
    finally:
        tracemalloc.stop()
        db.execute(text("DELETE FROM audit_logs WHERE event = 'pytest.big'"))
        db.commit()
