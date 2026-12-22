"""Our Facilities (resources/facilities) — the CFS / Yard lists: who may manage
them, a non-Admin rename only under an approved Edit Approval, deletions through
Deletion Approvals, and the Edit History log (routers/cfs_yard.py)."""
import pytest

from world import tag


def _entry(api, kind="CFS"):
    return api.post("/cfs-yard", json={"kind": kind, "name": f"Pytest {kind} {tag()}"})


@pytest.mark.parametrize("role,ok", [("Commercial Manager", True), ("Assistant Commercial Manager", True),
                                     ("Accounts", False), ("Maintenance", False), ("Trip Sheet Register", False)])
def test_who_can_add(api_as, role, ok):
    api_as(role).post("/cfs-yard", json={"kind": "YARD", "name": f"Pytest Yard {tag()}"}, expect=201 if ok else 403)


def test_anyone_signed_in_can_read_the_lists(api, api_as):
    """The Assign Trip form picks from them, whoever is booking."""
    e = _entry(api)
    assert any(x["id"] == e["id"] for x in api_as("Accounts").get("/cfs-yard"))


def test_a_managers_rename_needs_an_approved_edit_request(api, api_as):
    e = _entry(api)
    cm = api_as("Commercial Manager")
    res = cm.put(f"/cfs-yard/{e['id']}", json={"name": e["name"] + " X"}, expect=403)
    assert "approval" in res["detail"]

    req = cm.post("/edit-approvals", json={"resource_type": "CfsYardEntry", "resource_id": e["id"],
                                           "resource_name": e["name"], "action": "Edit", "reason": "Spelling"})
    api.patch(f"/edit-approvals/{req['id']}/approve", json={})
    renamed = cm.put(f"/cfs-yard/{e['id']}", json={"name": e["name"] + " X"})
    assert renamed["name"] == e["name"] + " X"
    # The approval is used up: a second rename needs a new request.
    cm.put(f"/cfs-yard/{e['id']}", json={"name": e["name"] + " Y"}, expect=403)


def test_only_admin_deletes_directly(api, api_as):
    e = _entry(api)
    api_as("Commercial Manager").delete(f"/cfs-yard/{e['id']}", expect=403)
    api.delete(f"/cfs-yard/{e['id']}")


def test_edit_history(api, api_as):
    e = _entry(api, "YARD")
    api.put(f"/cfs-yard/{e['id']}", json={"name": e["name"] + " New"})
    api.delete(f"/cfs-yard/{e['id']}")
    api.post(f"/cfs-yard/{e['id']}/restore")
    api.delete(f"/cfs-yard/{e['id']}")
    api.delete(f"/cfs-yard/{e['id']}/permanent")

    mine = [x for x in api.get("/cfs-yard/edit-events") if x["name"].startswith(e["name"])]
    assert [x["event"] for x in reversed(mine)] == ["Created", "Edited", "Deleted", "Restored", "Deleted", "Permanently Deleted"]
    assert any(x["detail"] == f"Renamed from {e['name']}" for x in mine)
    assert all(x["entry_id"] is None for x in mine)          # permanently deleted: link cleared, history kept
    assert all(x["kind"] == "YARD" for x in mine)

    api_as("Commercial Manager").get("/cfs-yard/edit-events", expect=403)   # Admin only


def test_address_is_optional_and_editable(api):
    e = _entry(api)
    assert e["address"] is None
    a = api.post("/cfs-yard", json={"kind": "YARD", "name": f"Pytest Yard {tag()}", "address": "  12 Harbour Rd, Tuticorin  "})
    assert a["address"] == "12 Harbour Rd, Tuticorin"

    changed = api.put(f"/cfs-yard/{a['id']}", json={"address": "14 Harbour Rd"})
    assert changed["address"] == "14 Harbour Rd" and changed["name"] == a["name"]
    assert api.put(f"/cfs-yard/{a['id']}", json={"name": a["name"]})["address"] == "14 Harbour Rd"   # left out = kept
    assert api.put(f"/cfs-yard/{a['id']}", json={"address": ""})["address"] is None                  # blank clears

    details = [x["detail"] for x in api.get("/cfs-yard/edit-events") if x["entry_id"] == a["id"]]
    assert "Address changed" in details and "Address removed" in details
    api.post("/cfs-yard", json={"kind": "CFS", "name": f"Pytest {tag()}", "address": "x" * 501}, expect=400)


def test_map_pin_set_moved_and_removed(api):
    e = api.post("/cfs-yard", json={"kind": "CFS", "name": f"Pytest CFS {tag()}", "lat": 8.7642, "lon": 78.1348})
    assert (e["lat"], e["lon"]) == (8.7642, 78.1348)
    moved = api.put(f"/cfs-yard/{e['id']}", json={"name": e["name"], "lat": 8.77, "lon": 78.14})
    assert (moved["lat"], moved["lon"]) == (8.77, 78.14)
    kept = api.put(f"/cfs-yard/{e['id']}", json={"name": e["name"], "address": "Harbour Rd"})
    assert (kept["lat"], kept["lon"]) == (8.77, 78.14)                     # left out = kept
    gone = api.put(f"/cfs-yard/{e['id']}", json={"lat": None, "lon": None})
    assert gone["lat"] is None and gone["lon"] is None

    details = [x["detail"] for x in api.get("/cfs-yard/edit-events") if x["entry_id"] == e["id"]]
    assert "Location moved" in details and "Location removed" in details
    api.post("/cfs-yard", json={"kind": "CFS", "name": f"Pytest {tag()}", "lat": 8.7}, expect=400)            # half a pin
    api.post("/cfs-yard", json={"kind": "CFS", "name": f"Pytest {tag()}", "lat": 51.5, "lon": -0.1}, expect=400)  # not India


def test_distance_between_two_facilities(api, api_as, monkeypatch):
    import geo_distance
    a = api.post("/cfs-yard", json={"kind": "CFS", "name": f"Pytest CFS {tag()}", "lat": 8.76, "lon": 78.13})
    b = api.post("/cfs-yard", json={"kind": "YARD", "name": f"Pytest Yard {tag()}"})
    res = api.post("/cfs-yard/distance", json={"from_id": a["id"], "to_id": b["id"]}, expect=422)
    assert "no map pin" in res["detail"]

    api.put(f"/cfs-yard/{b['id']}", json={"lat": 8.80, "lon": 78.15})
    seen = {}

    def fake(oa, os_, da, ds, op, dp):
        seen["pins"] = (op, dp)
        return {"km": 6.4, "minutes": 14}
    monkeypatch.setattr(geo_distance, "road_distance", fake)
    r = api_as("Commercial Manager").post("/cfs-yard/distance", json={"from_id": a["id"], "to_id": b["id"]})
    assert r["km"] == 6.4 and seen["pins"] == ((8.76, 78.13), (8.80, 78.15))
    api_as("Accounts").post("/cfs-yard/distance", json={"from_id": a["id"], "to_id": b["id"]}, expect=403)


def test_an_approved_deletion_request_is_logged(api, api_as):
    e = _entry(api)
    req = api_as("Commercial Manager").post("/deletion-approvals", json={
        "resource_type": "CfsYardEntry", "resource_id": e["id"], "resource_name": e["name"], "reason": "Closed down"})
    api.put(f"/deletion-approvals/{req['id']}/approve", json={})
    events = [x for x in api.get("/cfs-yard/edit-events") if x["entry_id"] == e["id"]]
    assert events[0]["event"] == "Deleted" and "Deletion requested by" in events[0]["detail"]


def test_a_pin_is_saved_with_its_place_name(api, api_as, monkeypatch):
    """The form shows what the map calls the pinned spot instead of a bare "Pinned"."""
    import geo_distance
    names = {(8.76, 78.13): "Harbour Estate, Thoothukudi", (8.8, 78.15): "Port Area, Thoothukudi"}
    monkeypatch.setattr(geo_distance, "place_name", lambda lat, lon: {"name": names.get((lat, lon), ""), "state": ""})
    e = api.post("/cfs-yard", json={"kind": "CFS", "name": f"Pytest CFS {tag()}", "lat": 8.76, "lon": 78.13})
    assert e["pin_label"] == "Harbour Estate, Thoothukudi"
    assert api.put(f"/cfs-yard/{e['id']}", json={"lat": 8.8, "lon": 78.15})["pin_label"] == "Port Area, Thoothukudi"
    assert api.put(f"/cfs-yard/{e['id']}", json={"lat": None, "lon": None})["pin_label"] is None
    assert _entry(api)["pin_label"] is None                                  # no pin, no name

    # A pin saved before names were kept (or when the map had no answer) gets it once.
    monkeypatch.setattr(geo_distance, "place_name", lambda lat, lon: {"name": "", "state": ""})
    old = api.post("/cfs-yard", json={"kind": "YARD", "name": f"Pytest Yard {tag()}", "lat": 8.76, "lon": 78.13})
    assert old["pin_label"] is None
    monkeypatch.setattr(geo_distance, "place_name", lambda lat, lon: {"name": "Harbour Estate, Thoothukudi", "state": ""})
    filled = api_as("Commercial Manager").post(f"/cfs-yard/{old['id']}/pin-label")
    assert filled["pin_label"] == "Harbour Estate, Thoothukudi" and filled["version"] == old["version"]
    api_as("Accounts").post(f"/cfs-yard/{old['id']}/pin-label", expect=403)


def test_place_name_for_a_pin(api, monkeypatch):
    """Pick on map → an empty Address box gets what the map calls the spot."""
    import geo_distance
    monkeypatch.setattr(geo_distance, "place_name", lambda lat, lon: {"name": "Harbour Estate, Thoothukudi", "state": "TAMIL NADU"})
    assert api.get("/cfs-yard/place-name?lat=8.76&lon=78.13")["name"] == "Harbour Estate, Thoothukudi"
    api.get("/cfs-yard/place-name?lat=51.5&lon=-0.1", expect=400)          # not India


def test_a_pin_code_makes_a_facility_findable_by_pin(api):
    """2026-12-08 (the Canaan Yard, 628101): a facility's PIN code finds it in the place boxes."""
    name = f"PYTEST PIN YARD {tag()}"
    e = api.post("/cfs-yard", json={"kind": "YARD", "name": name, "pincode": "628101", "lat": 8.774154, "lon": 78.086434})
    assert e["pincode"] == "628101"
    hits = api.get("/places/search?q=628101")
    assert hits[0]["name"] == name and hits[0]["kind"] == "facility"          # ours first
    api.post("/cfs-yard", json={"kind": "YARD", "name": name + "X", "pincode": "62810"}, expect=400)
    e = api.put(f"/cfs-yard/{e['id']}", json={"name": name, "pincode": ""})
    assert e["pincode"] is None
    assert not any(h["name"] == name for h in api.get("/places/search?q=628101"))


def test_admin_adds_a_place_with_its_pin_code_and_spot(api, api_as, db):
    import models
    p = api.post("/places", json={"name": f"Pytest Place {tag()}", "state": "TAMIL NADU", "pincode": "628101",
                                  "lat": 8.77, "lon": 78.08}, expect=201)
    try:
        assert any(h["name"] == p["name"] and h["kind"] == "added" for h in api.get("/places/search?q=628101"))
    finally:
        db.query(models.Place).filter(models.Place.id == p["id"]).delete()
        db.commit()
    # A Google Maps link -> its spot (a full link: nothing opened).
    at = api.get("/places/map-link?url=" + "https://www.google.co.in/maps/search/8.774154,+78.086434?entry=tts")
    assert at == {"lat": 8.774154, "lon": 78.086434}
    at = api.get("/places/map-link?url=" + "https://www.google.com/maps/place/X/@8.7641,78.1348,17z")
    assert at == {"lat": 8.7641, "lon": 78.1348}
    api.get("/places/map-link?url=https://example.com/8.1,78.1", expect=422)
    api_as("Commercial Manager").get("/places/map-link?url=https://www.google.com/maps/@8.1,78.1,1z", expect=403)


def test_fuel_stations_are_the_fuel_log_list_and_never_a_trip_place(api, api_as):
    """Our Facilities → Fuel Stations (2026-12-20): the Fuel Station dropdown on
    fuel logs, kept out of the Assign Trip place boxes."""
    name = f"PYTEST FUEL {tag()}"
    e = api.post("/cfs-yard", json={"kind": "FUEL", "name": name, "pincode": "628102"}, expect=201)
    assert e["kind"] == "FUEL" and e["added_from"] is None
    assert name in api_as("Accounts").get("/maintenance/fuel-stations")
    assert not any(h["name"] == name.upper() for h in api.get("/places/search?q=628102"))
    api.delete(f"/cfs-yard/{e['id']}")
    assert name not in api.get("/maintenance/fuel-stations")


def test_a_new_name_in_a_fuel_log_joins_the_fuel_stations(api, db):
    from datetime import date
    import models
    from world import create_truck

    truck = create_truck(api)
    name = f"Pytest Pump {tag()}"

    def fill(odo, station):
        return api.post("/maintenance/fuel-logs", json={
            "truck_id": truck["id"], "date": date.today().isoformat(), "odometer": odo, "litres": 100,
            "price_per_litre": 100, "total_cost": 10000, "fuel_station": station})

    log = fill(10_000, f"  {name}  ")
    assert log["fuel_station"] == name
    entry = db.query(models.CfsYardEntry).filter_by(kind="FUEL", name=name).one()
    assert entry.added_from.startswith("Added from a fuel log by ")
    events = api.get("/cfs-yard/edit-events")
    assert any(v["entry_id"] == entry.id and v["event"] == "Created" and v["detail"] == "Added from a fuel log" for v in events)
    # The same name in other capitals is the same station: saved with the list's spelling, not added again.
    assert fill(10_400, name.upper())["fuel_station"] == name
    db.expire_all()
    assert db.query(models.CfsYardEntry).filter_by(kind="FUEL", name=name).count() == 1
    # Left blank: blank.
    assert fill(10_800, "  ")["fuel_station"] is None
