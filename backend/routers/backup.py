"""
Full-database backup endpoints — Admin only.

GET /backup/excel  → multi-sheet .xlsx with every table as its own sheet
GET /backup/sql    → .sql file of INSERT statements that can restore all data
"""
import json
import os
import tempfile
import zipfile
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse, StreamingResponse
from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.utils import get_column_letter
from starlette.background import BackgroundTask
from sqlalchemy import LargeBinary, Text, select
from sqlalchemy.orm import Session

import models
from database import SessionLocal, get_db
from security import require_roles, TokenUser

router = APIRouter(prefix="/backup", tags=["Backup"])

ADMIN_ONLY = Depends(require_roles())  # Admin always passes in require_roles()

# Every table the app has, in foreign-key order (parents first) so the SQL file
# restores cleanly. Built from the models, so a new table is backed up on its own.
# (Until 2026-12-07 this was a hand-kept list of 55 models that had fallen behind:
# Edit History, chat, notes, Default Batta, holidays... were never backed up.)
def all_tables():
    return list(models.Base.metadata.sorted_tables)


# Left out of the SQL and Excel backups (2026-12-25): geo_cache is saved map
# lookups the ERP fetches again on its own. It was about half the SQL file
# (39 of 75 MB) and has values longer than an Excel cell can hold.
SKIP_TABLES = {"geo_cache"}


def data_tables():
    """The tables the SQL and Excel backups carry."""
    return [t for t in all_tables() if t.name not in SKIP_TABLES]


# Rows read from the database at a time: the backup never holds a whole table.
BATCH_ROWS = 1000
# The most characters one Excel cell can hold.
EXCEL_CELL_MAX = 32767


# Binary columns that are a record's own content, not an uploaded file: they go
# into the SQL backup (as hex). Chat message bodies are stored encrypted here.
CONTENT_BINARY = {("chat_messages", "ciphertext")}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _is_binary(col) -> bool:
    return isinstance(col.type, LargeBinary)


def _exportable_columns(table):
    """Columns for the spreadsheet: everything but binary (files / encrypted bodies)."""
    return [c for c in table.columns if not _is_binary(c)]


def _sql_columns(table):
    """Columns for the SQL file: everything but uploaded files. A file column that
    can't be empty is kept with an empty value (the file itself is in the files ZIP),
    so the row still restores."""
    return [c for c in table.columns
            if not _is_binary(c) or (table.name, c.name) in CONTENT_BINARY or not c.nullable]


def _file_columns(table):
    """Binary columns holding uploaded files (what the files ZIP carries)."""
    return [c.name for c in table.columns if _is_binary(c) and (table.name, c.name) not in CONTENT_BINARY]


# Blob column → the column that stores its original filename (mirror of files.py FILENAME_COL).
BLOB_FILENAME_COL: dict[str, str] = {
    "photo_blob":                        "photo_url",
    "aadhaar_blob":                      "aadhaar_file_name",
    "aadhar_document_blob":              "aadhar_file_name",
    "identity_image_blob":               "identity_image_url",
    "license_blob":                      "license_file_name",
    "rc_document_blob":                  "rc_document_url",
    "fc_document_blob":                  "fc_document_file_name",
    "road_tax_document_blob":            "road_tax_document_file_name",
    "insurance_document_proof_blob":     "insurance_document_proof_file_name",
    "national_permit_proof_blob":        "national_permit_proof_file_name",
    "local_permit_proof_blob":           "local_permit_proof_file_name",
    "pollution_certificate_blob":        "pollution_certificate_proof_file_name",
    "front_view_blob":                       "front_view_file_name",
    "rear_view_blob":                        "rear_view_file_name",
    "left_view_blob":                        "left_view_file_name",
    "right_view_blob":                       "right_view_file_name",
    "file_blob":                         "file_name",  # truck_compliance_records (past documents)
    "data":                              "file_name",  # maintenance_proofs (Proof of Payment)
    "proof_data":                        "proof_file_name",  # tyre_inventory (Proof of Payment/Invoice)
}

# Tables that hold uploaded files (folder name in the ZIP = table name):
# every table with a file column, found from the models.
def file_tables():
    return [t for t in all_tables() if _file_columns(t)]


def _safe_filename(name: str) -> str:
    """Strip directories and unsafe characters from a stored filename for ZIP entry use."""
    base = os.path.basename(str(name)).strip()
    keep = "".join(ch for ch in base if ch.isalnum() or ch in " ._-()")
    return keep or "file.bin"


def _serialize_xlsx(value: Any):
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, (datetime, date)):
        return value
    if isinstance(value, (dict, list)):
        value = json.dumps(value)
    if isinstance(value, str):
        # Characters Excel refuses, and text past what one cell can hold.
        value = ILLEGAL_CHARACTERS_RE.sub("", value)
        if len(value) > EXCEL_CELL_MAX:
            value = value[:EXCEL_CELL_MAX - 1] + "\u2026"
    return value


def _rows(db: Session, columns):
    """A table's rows a batch at a time (a server-side cursor), not all at once."""
    return db.execute(select(*columns), execution_options={"yield_per": BATCH_ROWS})


def _serialize_sql(value: Any) -> str:
    """Return a SQL-literal string for a Python value."""
    if value is None:
        return "NULL"
    if isinstance(value, (bytes, bytearray, memoryview)):
        return "X'" + bytes(value).hex() + "'" if len(value) else "''"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime):
        return f"'{value.strftime('%Y-%m-%d %H:%M:%S')}'"
    if isinstance(value, date):
        return f"'{value.strftime('%Y-%m-%d')}'"
    # JSON columns (dict/list) — serialize as valid JSON, not Python repr, so MySQL restores cleanly
    if isinstance(value, (dict, list)):
        escaped = json.dumps(value).replace("\\", "\\\\").replace("'", "\\'")
        return f"'{escaped}'"
    # Strings / text — escape single quotes and backslashes
    escaped = str(value).replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"


# ---------------------------------------------------------------------------
# Excel backup
# ---------------------------------------------------------------------------

def write_excel(db: Session, path: str) -> None:
    """Write the multi-sheet .xlsx (one sheet per table) to a file on disk.
    Low-memory mode (2026-12-25): rows go straight to the file a batch at a time,
    so a large database no longer has to fit in the server's memory."""
    wb = Workbook(write_only=True)
    used: set[str] = set()
    for table in data_tables():
        columns = _exportable_columns(table)
        headers = [c.name.replace("_", " ").title() for c in columns]
        # Sheet name: max 31 chars, no forbidden chars, never twice (long names cut to the same 31)
        safe_name = "".join(ch for ch in table.name if ch not in ':\\/?*[]')[:31]
        n = 2
        while safe_name.lower() in used:
            tail = f"~{n}"
            safe_name = safe_name[:31 - len(tail)] + tail
            n += 1
        used.add(safe_name.lower())
        ws = wb.create_sheet(title=safe_name)
        for i, header in enumerate(headers, start=1):
            ws.column_dimensions[get_column_letter(i)].width = max(len(str(header)) + 2, 12)
        ws.append(headers)
        for r in _rows(db, columns):
            ws.append([_serialize_xlsx(v) for v in r])
    wb.save(path)


def build_excel_bytes(db: Session) -> bytes:
    """The .xlsx as bytes (the scheduled Drive backup job)."""
    fd, path = tempfile.mkstemp(suffix=".xlsx")
    os.close(fd)
    try:
        write_excel(db, path)
        with open(path, "rb") as f:
            return f.read()
    finally:
        os.remove(path)


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


@router.get("/excel")
def backup_excel(
    db: Session = Depends(get_db),
    _user: TokenUser = ADMIN_ONLY,
):
    """Download every table as a separate sheet in one .xlsx workbook. Built in a
    temporary file (not in memory), sent from there, then deleted."""
    ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    filename = f"canaan_erp_backup_{ts}.xlsx"
    fd, path = tempfile.mkstemp(suffix=".xlsx")
    os.close(fd)
    try:
        write_excel(db, path)
    except Exception:
        _remove(path)
        raise
    return FileResponse(
        path,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename=filename,
        background=BackgroundTask(_remove, path),
    )


# ---------------------------------------------------------------------------
# SQL backup
# ---------------------------------------------------------------------------

def iter_sql(db: Session):
    """The .sql dump of INSERT statements, a piece at a time (2026-12-25): sent
    as it is made instead of built whole in memory first. All tables are read in
    one transaction, so the file is one consistent moment."""
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    yield ("-- Canaan ERP — Full Database Backup\n"
           f"-- Generated: {ts}\n"
           "-- To restore: run this file against a fresh database after CREATE TABLE statements.\n"
           f"-- Not included: {', '.join(sorted(SKIP_TABLES))} (saved map lookups, fetched again on their own).\n"
           "\n"
           "SET FOREIGN_KEY_CHECKS = 0;\n"
           "SET NAMES utf8mb4;\n"
           "\n").encode("utf-8")

    for table in data_tables():
        table_name = table.name
        columns = _sql_columns(table)
        col_list = ", ".join(f"`{c.name}`" for c in columns)
        keep = [(table_name, c.name) in CONTENT_BINARY for c in columns]
        blank = [_is_binary(c) and not k for c, k in zip(columns, keep)]
        prefix = f"INSERT INTO `{table_name}` ({col_list}) VALUES ("

        yield f"-- Table: {table_name}\n".encode("utf-8")
        batch: list[str] = []
        count = 0
        for r in _rows(db, columns):
            values = ", ".join("''" if blank[i] else _serialize_sql(v) for i, v in enumerate(r))
            batch.append(f"{prefix}{values});\n")
            count += 1
            if len(batch) >= BATCH_ROWS:
                yield "".join(batch).encode("utf-8")
                batch = []
        if batch:
            yield "".join(batch).encode("utf-8")
        yield (f"-- ({count} rows)\n\n" if count else "-- (empty)\n\n").encode("utf-8")

    yield b"SET FOREIGN_KEY_CHECKS = 1;\n"


def build_sql_bytes(db: Session) -> bytes:
    """The whole .sql file as bytes (the scheduled Drive backup job)."""
    return b"".join(iter_sql(db))


def _stream_sql():
    # Its own session: it lives as long as the download, not the request handler.
    db = SessionLocal()
    try:
        yield from iter_sql(db)
    finally:
        db.close()


@router.get("/sql")
def backup_sql(
    _user: TokenUser = ADMIN_ONLY,
):
    """Download all data as SQL INSERT statements that can be replayed to restore
    the database. Sent while it is being made, so it starts at once and uses little memory."""
    ts_file = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    filename = f"canaan_erp_backup_{ts_file}.sql"
    return StreamingResponse(
        _stream_sql(),
        media_type="application/sql",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Files backup (ZIP)
# ---------------------------------------------------------------------------

def write_files_zip(db: Session, path: str) -> None:
    """Write a ZIP of every stored document/photo (with a MANIFEST.csv) to `path`:
    the BLOB columns, plus the trip paper photos kept as files on the server
    (Snap To Fill, under trip_papers/<trip id>/). Written to a file a little at
    a time, never whole in memory."""
    import trip_papers

    manifest = ["entity,record_id,field,filename,bytes"]

    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for table in file_tables():
            entity = table.name
            blob_cols = _file_columns(table)
            names = {col: BLOB_FILENAME_COL.get(col) for col in blob_cols}
            for col, nc in list(names.items()):
                if nc is None or nc not in table.columns.keys():
                    names[col] = None
            key = list(table.primary_key.columns)[0]     # id (trip_id on party_halt_recoveries)
            wanted = [key.label("_pk"), *[table.c[c] for c in blob_cols],
                      *[table.c[n] for n in {n for n in names.values() if n}]]
            for record in db.execute(select(*wanted), execution_options={"yield_per": 50}).mappings():
                pk = record["_pk"]
                for col in blob_cols:
                    data = record[col]
                    if not data:
                        continue  # no file stored in this column for this record
                    name_col = names[col]
                    original = (record[name_col] if name_col else None) or f"{col}.bin"
                    safe = _safe_filename(original)
                    # Prefix with the blob column so two fields sharing a filename never collide.
                    arcname = f"{entity}/{pk}/{col}__{safe}"
                    zf.writestr(arcname, data)
                    manifest.append(f"{entity},{pk},{col},{safe},{len(data)}")

        # Trip papers: files on the server, already JPEG/PNG (stored, not squeezed again).
        P = models.TripPaper
        for p in db.query(P).order_by(P.trip_id, P.id).yield_per(500):
            full = trip_papers.full_path(p.file_path)
            if not full:
                continue
            ext = trip_papers.EXT.get(p.mime, ".jpg")
            arcname = f"trip_papers/{p.trip_id}/{p.id}_{p.kind}{ext}"
            zf.write(full, arcname, compress_type=zipfile.ZIP_STORED)
            manifest.append(f"trip_papers,{p.trip_id},{p.kind},{p.id}_{p.kind}{ext},{p.file_size}")
        zf.writestr("MANIFEST.csv", "\n".join(manifest))


def build_files_zip_bytes(db: Session) -> bytes:
    """The files ZIP as bytes (the scheduled Drive backup job)."""
    fd, path = tempfile.mkstemp(suffix=".zip")
    os.close(fd)
    try:
        write_files_zip(db, path)
        with open(path, "rb") as f:
            return f.read()
    finally:
        os.remove(path)


@router.get("/files")
def backup_files(
    db: Session = Depends(get_db),
    _user: TokenUser = ADMIN_ONLY,
):
    """Download every stored document/photo (the BLOB columns excluded from the Excel/SQL
    backups) as a single ZIP. Files are foldered by entity and record id, and a MANIFEST.csv
    lists every file so a restore can be mapped back to its record."""
    ts_file = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    filename = f"canaan_erp_files_{ts_file}.zip"
    fd, path = tempfile.mkstemp(suffix=".zip")
    os.close(fd)
    try:
        write_files_zip(db, path)
    except Exception:
        _remove(path)
        raise
    return FileResponse(path, media_type="application/zip", filename=filename,
                        background=BackgroundTask(_remove, path))
