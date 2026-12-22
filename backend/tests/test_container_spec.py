"""2026-12-21: every trip has a Container Specification. TRP-2928 was saved
without one (a 20 FT truck cleared its 40 FT pick), which hid its container
number on Trip History."""
import pytest

from world import fresh_trip


def test_a_new_trip_needs_a_container_specification(api, world):
    with pytest.raises(AssertionError, match="Pick the Container Specification"):
        fresh_trip(api, world, container_specification=None)
    with pytest.raises(AssertionError, match="422"):          # "" isn't a type at all
        fresh_trip(api, world, container_specification="")
    t = fresh_trip(api, world, container_specification="20 FT CONTAINER")
    assert t["container_specification"] == "20 FT CONTAINER"


def test_an_edit_cannot_clear_it(api, world):
    t = fresh_trip(api, world, container_specification="20 FT CONTAINER")
    base = {"trip_id": t["trip_id"], "booking_reference_no": t["booking_reference_no"]}
    with pytest.raises(AssertionError, match="Pick the Container Specification"):
        api.put(f"/trips/{t['id']}", json={**base, "container_specification": None})
    # Edits that leave it alone still save.
    ok = api.put(f"/trips/{t['id']}", json={**base, "shipping_line": "TEST LINE"})
    assert ok["container_specification"] == "20 FT CONTAINER"
