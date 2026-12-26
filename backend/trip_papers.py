"""Trip papers on disk (2026-12-25): photos of a trip's paper Trip Sheet,
diesel bills and other bills, taken with Snap To Fill. The files live in a
folder on the server, one sub-folder per trip; the trip_papers table keeps only
their details. Kept out of the database so it (and the SQL backup) stays small;
the Files ZIP backup carries them.

The folder is TRIP_PAPERS_DIR from backend/.env, else backend/storage/trip_papers.
On the live server, keep this folder when uploading a new backend version (or
point TRIP_PAPERS_DIR at a folder outside the app).
"""
import os
import shutil
import uuid

from dotenv import load_dotenv

load_dotenv()

KINDS = ("sheet", "diesel", "other")
KIND_LABELS = {"sheet": "Actual Trip Sheet", "diesel": "Diesel bill", "other": "Other bill"}
EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}


def papers_dir() -> str:
    default = os.path.join(os.path.dirname(os.path.abspath(__file__)), "storage", "trip_papers")
    return os.path.abspath(os.environ.get("TRIP_PAPERS_DIR") or default)


def _full(rel: str) -> str:
    """The file's full path; refuses anything that would leave the folder."""
    root = papers_dir()
    full = os.path.abspath(os.path.join(root, rel))
    if os.path.commonpath([root, full]) != root or full == root:
        raise ValueError("Bad trip paper path")
    return full


def save(trip_id: int, data: bytes, mime: str) -> str:
    """Writes the photo (whole or not at all) and returns its path inside the folder."""
    rel = f"{int(trip_id)}/{uuid.uuid4().hex}{EXT.get(mime, '.jpg')}"
    full = _full(rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    tmp = full + ".part"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, full)
    return rel


def read(rel: str) -> bytes | None:
    try:
        with open(_full(rel), "rb") as f:
            return f.read()
    except (OSError, ValueError):
        return None


def full_path(rel: str) -> str | None:
    """The full path when the file is there (for streaming it into a backup)."""
    try:
        p = _full(rel)
    except ValueError:
        return None
    return p if os.path.isfile(p) else None


def remove(rel: str) -> None:
    try:
        os.remove(_full(rel))
    except (OSError, ValueError):
        pass


def remove_trip(trip_id: int) -> None:
    """A trip deleted for good: its folder goes too (its rows go with the trip)."""
    try:
        shutil.rmtree(_full(str(int(trip_id))), ignore_errors=True)
    except ValueError:
        pass
