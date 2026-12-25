"""The rest of a job for several containers: after the first trip is booked, the
others are booked the same way, each on its own truck.

Copied from the first trip: customer, route, cargo, line, booking number, price,
dates and billing. Not copied: the truck, driver and containers, and money the
customer already paid. Each trip goes through the checks and the save that the
Assign Trip page uses."""
from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.orm import Session

import models
import schemas
from ai_fill import booking, words as w
from mcp_server import relations

COPIED = ("booking_created_date", "scheduled_date", "trip_category", "movement_category", "customer_id", "shipper_consignee", "cargo_classification",
          "container_specification", "cargo_reference", "release_order_reference", "cargo_weight", "origin", "destination", "origin_state",
          "destination_state", "origin_lat", "origin_lon", "destination_lat", "destination_lon", "origin_typed", "destination_typed", "shipping_line",
          "vessel_name", "bill_to", "payment_type", "driver_compensation_type", "driver_advance_amount", "driver_advance_payment_method",
          "driver_advance", "is_billing_applicable", "open_load_hire_type", "rate_per_ton", "transport_hire_amount",
          "transport_commission_amount", "approx_km", "approx_km_source", "approx_trip_distance", "lift_on_amount",
          "lift_on_remarks", "cha_name", "booking_instructions", "invoice_required", "use_yard_cfs", "use_custom_route", "customer_destination_id",
          "use_custom_customer", "custom_customer_name")


def plan(db: Session, booked: list[models.Trip], rows: list[dict]) -> list[dict]:
    """For each row {vehicle_id, container_number, container_number_2}: the trip it would be, and what stands in its way.
    `booked`: the job's trips so far; the others are copied from the first."""
    first = booked[0]
    everyone = {p["vehicle_id"]: p for p in booking.pairs(db)}
    like = {k: relations._plain(getattr(first, k)) for k in COPIED}
    branch = db.query(models.Truck.branch_registered_to).filter(models.Truck.truck_id == first.vehicle_id).scalar()
    both, used, out = first.container_specification == booking.SPEC["2x20"], set(), []
    boxes = {n for t in booked for n in (t.container_number, t.container_number_1, t.container_number_2) if n}
    for row in rows:
        problems, warnings, body = [], [], dict(like)
        pair = everyone.get(row["vehicle_id"])
        if pair is None or not pair["driver_id"]:
            out.append({"row": row, "body": None, "problems": ["Pick a truck that has a driver."], "warnings": []})
            continue
        if pair["vehicle_id"] in used:
            problems.append(f"{pair['truck']} is picked twice.")
        used.add(pair["vehicle_id"])
        body |= {"vehicle_id": pair["vehicle_id"], "driver_id": pair["driver_id"]}
        if body["driver_compensation_type"] == "DEFAULT":
            body["driver_advance_amount"] = None                 # this truck's own branch rate, filled by the check below
        elif pair["branch"] != branch:
            problems.append("This truck is from another branch, so its batta differs. Book it in the form.")
        given = [x for x in (row.get("container_number"), row.get("container_number_2")) if x]
        numbers = [w.container(x) for x in given]
        for text, number in zip(given, numbers):
            if number is None:
                problems.append(f"{text} isn't a container number (4 letters and 7 digits).")
            elif number in boxes:
                problems.append(f"{number} is already used in this job.")
            elif not w.check_digit_ok(number):
                warnings.append(f"The check digit of {number} is wrong: it is probably mistyped.")
            boxes.add(number)
        body |= dict(zip(("container_number_1", "container_number_2") if both else ("container_number",), numbers))
        found = relations.booking(db, body)
        body |= {k: v for k, v in found.filled.items() if body.get(k) in (None, "")}
        out.append({"row": row, "pair": pair, "body": body, "problems": problems + found.problems, "warnings": warnings + found.warnings})
    return out


def save(db: Session, body: dict, user) -> dict:
    """Books one, exactly as the Assign Trip page does. HTTPException with the ERP's own reason if it's refused."""
    from mcp_server.changes import _new_trip_code
    from routers.trips import create_trip, next_booking_reference
    booked = relations._day(body["booking_created_date"]) or relations.today()
    given = {**body, "booking_created_date": booked, "trip_id": _new_trip_code(), "status": "Assigned", "assigned_date": relations.today(),
             "booking_reference_no": next_booking_reference(db, booked)}
    try:
        payload = schemas.TripCreate(**given)
    except ValueError as exc:
        raise HTTPException(422, "One of the values can't be used. Book this one in the form.") from exc
    return create_trip(payload, db, user)
