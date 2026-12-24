"""Filling a trip sheet from its paper: what Claude needs beside the photo.

The photo is read by Claude itself, in the conversation (or the one the driver
sent from the app, below). This gives what the paper is checked against and
which box each line goes in; saving is prepare_change / apply_change as ever."""
import base64

from pydantic import Field
from starlette.concurrency import run_in_threadpool

import trip_km
from database import SessionLocal
from mcp_server import relations
from mcp_server.changes import SHEET, _tool
from mcp_server.erp import Erp, ErpError
from mcp_server.shaping import scrub
from mcp_server.tools import Args

PHOTO_SIDE = 1600           # px: handwriting stays readable, the answer stays small

HOW = """\
1. Compare the paper with `trip`: truck number, driver, date, container, places. If any differs or can't be read, stop and ask the Admin whether it is the right trip.
2. Read each line of `boxes` from the paper. A blank line, or one you can't read for certain, is null: name it to the Admin and ask. Never work out or guess a figure, and never take one from `driver_app` or `usual_amounts` unless the Admin agrees.
3. If the paper gives its own total, add up what you read and say whether it agrees.
4. diesel_entries is a list of {date, odometer, litres, costPerLitre, totalCost, fuelStation}; if a fill is also under driver_app.diesel_fills, add its driverFillId.
5. prepare_change with action 'POST /trips/{trip_id}/sheet', path {trip_id: trip.id} and every box in the body. The booking's own values, dates, batta and advances are filled in for you: leave them out.
6. A new sheet is entered only after its paper is received. If `receiving` says it isn't yet, the same save first marks it as delivered and received, then saves the figures: tell the Admin so.
7. Show the Admin a table of what you read and what will be saved, with the warnings, and wait for their yes."""


class SheetArgs(Args):
    trip: str = Field(min_length=1, max_length=40, description="The trip ID (TRP-3051), or its booking reference (CGI/...).")
    driver_photo: bool = Field(False, description="True to also get the trip sheet photo the driver sent from the app. Use it when the Admin gave no photo.")


@_tool("Start a trip sheet from its photo", SheetArgs)
async def start_trip_sheet(erp: Erp, args: SheetArgs) -> dict:
    """Use this first when the Admin gives a photo of a trip sheet, or asks to fill in or correct one. Saves nothing. Gives the trip to compare
    the photo with, which box each line of the paper goes in (with the Tamil names), what the driver entered in the app, the sheet as it is now,
    and the steps to follow."""
    found, photo = await run_in_threadpool(_look, args.trip, args.driver_photo)
    saved = await erp.get(f"/trips/{found['trip']['id']}/sheet")
    if saved:
        found["already_saved"] = scrub({k: saved.get(k) for k in relations.FROM_PAPER})
    if photo:
        found["_image"] = photo
    return found


def _look(given: str, want_photo: bool) -> tuple[dict, str | None]:
    with SessionLocal() as db:
        trip = relations.find_trip(db, given)
        if trip is None:
            raise ErpError(f"There is no trip {given}. Check the trip ID with the Admin.")
        app = relations.app_figures(db, trip)
        out = {"trip": relations.identity(db, trip), "action": SHEET, "boxes": relations.FROM_PAPER, "driver_app": app,
               "receiving": {"delivered": bool(trip.trip_sheet_collected), "received": bool(trip.trip_sheet_received)},
               "usual_amounts": relations.sheet_defaults(db), "steps": HOW}
        if trip.closure is None:
            out["not_yet"] = f"This trip is {trip.status} and not closed yet. Its Close Trip comes before the trip sheet."
        elif trip.sheet is None and (missing := trip_km.missing_sheets(db, trip, trip.vehicle_id, trip.scheduled_date)):
            out["earlier_first"] = trip_km.missing_message(missing)
        photo = None
        if want_photo:
            from routers.trips import _driver_end_reading
            row = _driver_end_reading(db, trip.id, "sheet")
            if row is None or not row.photo:
                raise ErpError("The driver sent no trip sheet photo for this trip. Ask the Admin for one.")
            photo = _small(row.photo)
        return out, photo


def _small(data: bytes) -> str:
    """The photo as base64 JPEG, turned upright and no larger than needed."""
    import pymupdf
    try:
        with pymupdf.open(stream=data) as doc:
            page, own = doc[0], pymupdf.Pixmap(data)
            # The page is measured in points, which depend on the photo's dpi tag: go by its own pixels.
            zoom = min(max(own.width, own.height), PHOTO_SIDE) / max(page.rect.width, page.rect.height)
            jpeg = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False).tobytes("jpeg", jpg_quality=80)
    except Exception:  # noqa: BLE001 — a broken or odd file
        raise ErpError("The driver's photo can't be opened here. Look at it in the ERP, or ask the Admin for one.")
    return base64.b64encode(jpeg).decode()
