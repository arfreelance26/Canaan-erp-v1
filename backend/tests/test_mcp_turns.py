"""Claude connector: which driver and truck should take a trip, and why (mcp_server/turns.py)."""
from datetime import date, timedelta

import pytest

import models
from mcp_helpers import Claude, new_admin
from mcp_server import turns
from test_mcp_changes import TODAY, booking, prepare, world  # noqa: F401 — world is a fixture
from world import create_driver, create_truck, tag

RUNS = date.fromisoformat(TODAY)


@pytest.fixture(scope="module")
def claude(client, app):
    from database import SessionLocal
    with SessionLocal() as s:
        admin = new_admin(s)
    return Claude(client).connect(admin.username)


@pytest.fixture()
def crew(api, db):
    """A branch of its own with three 20 FT pairs: one earned little, one the middle, one a lot."""
    branch = f"TURN {tag()}"
    db.add(models.Branch(name=branch))
    db.commit()
    out = {"branch": branch}
    for name, amounts in (("low", [500, 500]), ("mid", [2000, 2000]), ("high", [4500, 4500])):
        truck, driver = create_truck(api, truck_type="20 FT RIGID", branch_registered_to=branch), create_driver(api)
        api.post("/drivers/assignments", json={"driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"]})
        for i, amount in enumerate(amounts):
            db.add(past(driver, truck, amount, 5 + i))
        out[name] = (truck, driver)
    db.commit()
    return out


def past(driver, truck, amount, days_ago, **extra):
    t = tag()
    return models.Trip(**{"trip_id": f"T-{t}", "booking_reference_no": f"B-{t}", "booking_created_date": RUNS - timedelta(days=days_ago), "status": "Completed",
                          "scheduled_date": RUNS - timedelta(days=days_ago), "driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"],
                          "driver_advance_amount": amount, "origin": "A", "destination": "B", **extra})


def suggest(claude, crew, failed=False, **extra):
    return claude.tool("suggest_driver", failed, scheduled_date=TODAY, **{"container_specification": "20 FT CONTAINER", "branch": crew["branch"], **extra})


def order(crew, answer):
    names = {crew[k][1]["driver_id"]: k for k in ("low", "mid", "high")}
    return [names[s["driver_id"]] for s in answer["suggestions"]]


def test_a_well_paid_trip_goes_to_who_earned_least(claude, crew):
    said = suggest(claude, crew, batta=4000)
    assert order(crew, said) == ["low", "mid", "high"] and said["trip"]["counts_as"] == "well-paid"
    first = said["suggestions"][0]
    assert first["vehicle_id"] == crew["low"][0]["truck_id"] and "₹1,000 batta in 30 available days" in first["reason"]
    assert "below the average" in first["reason"] and "due a well-paid trip" in first["reason"] and first["last_trip"]


def test_a_low_paid_trip_goes_to_who_earned_most(claude, crew):
    said = suggest(claude, crew, batta=600)
    assert order(crew, said) == ["high", "mid", "low"] and "low-paid trip is due" in said["suggestions"][0]["reason"]


def test_batta_not_known(claude, crew, db, world):
    said = suggest(claude, crew)
    assert said["trip"]["batta"] is None and "not known" in said["trip"]["batta_from"] and order(crew, said)[0] == "low"
    db.add(past(crew["mid"][1], crew["mid"][0], 700, 3, customer_destination_id=world.destination["id"]))
    db.commit()
    said = suggest(claude, crew, customer_destination_id=world.destination["id"])
    assert said["trip"]["batta"] == 700 and "last trips on this route" in said["trip"]["batta_from"] and said["trip"]["counts_as"] == "low-paid"


def test_leave_days_dont_count_against_a_driver(claude, crew, db):
    """Half a month of leave with the same batta is twice the pay a day."""
    for i in range(1, 16):
        db.add(models.DriverAttendance(driver_id=crew["mid"][1]["driver_id"], date=RUNS - timedelta(days=i), status="Leave"))
    db.commit()
    reasons = {s["driver_id"]: s["reason"] for s in suggest(claude, crew, batta=4000)["suggestions"]}
    assert "in 15 available days (₹267 a day)" in reasons[crew["mid"][1]["driver_id"]]


def test_who_isnt_free_is_named_with_the_reason(claude, crew, db):
    low, mid, high = (crew[k][1] for k in ("low", "mid", "high"))
    trip = past(low, crew["low"][0], 900, 0, status="Started")
    db.add_all([trip, models.DriverAttendance(driver_id=mid["driver_id"], date=RUNS, status="On Leave")])
    db.get(models.Driver, high["id"]).license_expiry_date = RUNS - timedelta(days=1)
    db.commit()
    try:
        said = suggest(claude, crew, batta=4000)
        why = {n["driver"]: n["why"] for n in said["not_free"]}
        assert not said["suggestions"] and trip.trip_id in why[low["name"]] and "On Leave" in why[mid["name"]] and "licence expired" in why[high["name"]]
    finally:
        db.delete(trip)
        db.commit()


def test_truck_size_and_branch(claude, crew):
    assert not suggest(claude, crew, container_specification="40 FT CONTAINER")["suggestions"]
    assert "Which branch" in suggest(claude, crew, True, branch=None) and crew["branch"] in suggest(claude, crew, True, branch="NOWHERE")


def test_a_new_driver_counts_as_average(claude, crew, db):
    db.get(models.Driver, crew["low"][1]["id"]).date_of_joining = RUNS - timedelta(days=3)
    db.commit()
    said = suggest(claude, crew, batta=4000)
    assert "counted as average" in next(s["reason"] for s in said["suggestions"] if s["driver_id"] == crew["low"][1]["driver_id"])
    assert order(crew, said)[0] == "mid"


def test_the_acting_driver_record_is_never_suggested(claude, crew, db):
    db.get(models.Driver, crew["low"][1]["id"]).name = "Acting Driver"
    db.commit()
    said = suggest(claude, crew, batta=4000)
    assert order(crew, said) == ["mid", "high"] and "no named driver" in said["not_free"][0]["why"]


def test_a_booking_says_whose_turn_is_skipped(claude, crew, world):
    def book(who):
        truck, driver = crew[who]
        return prepare(claude, "POST /trips", body=booking(world, truck, driver, container_specification="20 FT CONTAINER", driver_advance_amount=4000,
                                                           driver_compensation_type="CUSTOM"))
    skipped = book("high")
    warning = next(w for w in skipped["warnings"] if "By turn" in w)
    assert crew["low"][1]["name"] in warning and crew["high"][1]["name"] in warning and "more than their share" in warning
    fair = book("low")
    assert not any("By turn" in w for w in fair["warnings"]) and "follows the turn" in fair["related"]["whose turn"]


def test_rupees():
    assert [turns._rupees(v) for v in (0, 950, 1000, 123456, 12345678)] == ["₹0", "₹950", "₹1,000", "₹1,23,456", "₹1,23,45,678"]
