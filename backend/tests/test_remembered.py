"""Remembered entries: the shared Maintenance Location list (2026-12-08)."""
import models
from world import tag


def test_a_shared_list_of_maintenance_locations(api, api_as, db):
    a, b = f"PYTEST YARD {tag()}", f"Pytest Garage {tag()}"
    try:
        rows = api.post("/remembered/maintenance_location", json={"values": [a, "  ", b, b.upper()]})
        values = [r["value"] for r in rows]
        assert values.index(b) < values.index(a) or values.index(a) < values.index(b)    # both in
        assert b.upper() not in values                                                    # no repeat, ignoring case
        # Typed again: moves to the top, still once.
        rows = api.post("/remembered/maintenance_location", json={"values": [a]})
        assert rows[0]["value"] == a and [r["value"] for r in rows].count(a) == 1
        # Shared: another role sees it and can remove it.
        seen = api_as("Maintenance").get("/remembered/maintenance_location")
        gone = next(r for r in seen if r["value"] == a)
        api_as("Maintenance").delete(f"/remembered/maintenance_location/{gone['id']}", expect=204)
        assert a not in [r["value"] for r in api.get("/remembered/maintenance_location")]
        api.delete(f"/remembered/maintenance_location/{gone['id']}", expect=404)        # already gone
        api.get("/remembered/anything_else", expect=404)
    finally:
        db.query(models.RememberedEntry).filter(models.RememberedEntry.value.in_([a, b])).delete(synchronize_session=False)
        db.commit()
