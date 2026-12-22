"""2026-12-21: the Driver Batta is the same on the booking and the trip sheet.
The booking's "Driver Batta Amount" is trips.driver_advance_amount, the sheet's
is trip_sheets.driver_pay; a change on either side follows to the other, and
the sheet's totals are worked out again."""
from world import add_sheet, complete_and_close, fresh_trip


def _sheet_body(sheet, **changes):
    keep = {k: v for k, v in sheet.items() if k not in ("id", "trip_id", "version", "created_at", "updated_at")}
    return {**keep, "client_version": sheet["version"], **changes}


def test_booking_batta_follows_to_the_sheet_and_back(api, world, spec):
    trip = fresh_trip(api, world, driver_advance_amount=2000)
    complete_and_close(api, trip)
    sheet = add_sheet(api, trip)                                    # a save with no batta in it…
    assert float(api.get(f"/trips/{trip['id']}")["driver_advance_amount"]) == 2000   # …never zeroes the booking's
    sheet = api.post(f"/trips/{trip['id']}/sheet", json=_sheet_body(sheet, driver_pay=2000))  # as the browser seeds it
    assert float(sheet["driver_pay"]) == 2000
    total_before = float(sheet["total_expense"])

    # Booking edit (Edit Booking Sheet sends the whole trip): the sheet follows, totals too.
    fields = spec["components"]["schemas"]["TripBase"]["properties"]
    body = {k: v for k, v in api.get(f"/trips/{trip['id']}").items() if k in fields and k != "edit_context"}
    api.put(f"/trips/{trip['id']}", json={**body, "driver_advance_amount": 2500, "edit_context": "BookingSheet"})
    sheet2 = api.get(f"/trips/{trip['id']}/sheet")
    assert float(sheet2["driver_pay"]) == 2500
    assert float(sheet2["total_expense"]) == total_before + 500
    assert sheet2["version"] == sheet["version"] + 1               # an open copy of the sheet can't overwrite it

    # A booking save that doesn't touch the batta leaves the sheet alone.
    api.put(f"/trips/{trip['id']}", json={**body, "driver_advance_amount": 2500, "cha_name": "PYTEST CHA"})
    assert api.get(f"/trips/{trip['id']}/sheet")["version"] == sheet2["version"]

    # Corrected on the sheet (Trip Sheet, or Verify Trip's Driver Batta fix): the booking follows.
    sheet3 = api.post(f"/trips/{trip['id']}/sheet", json=_sheet_body(sheet2, driver_pay=2750))
    assert float(sheet3["driver_pay"]) == 2750
    assert float(api.get(f"/trips/{trip['id']}")["driver_advance_amount"]) == 2750

    # A sheet save that doesn't change the batta leaves the booking alone.
    api.post(f"/trips/{trip['id']}/sheet", json=_sheet_body(sheet3, remarks="pytest"))
    assert float(api.get(f"/trips/{trip['id']}")["driver_advance_amount"]) == 2750
