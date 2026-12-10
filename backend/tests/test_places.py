"""Assign Trip, typed places: the state list, the place search (India Post list,
spelling slips, everyday names, one state only), Admin adding a place, and a
trip saving its places' states and pins (used for the km)."""
from world import fresh_trip, tag


def _names(rows):
    return [r["name"] for r in rows]


def test_every_state_and_union_territory(api):
    states = api.get("/places/states")
    assert len(states) == 36 and "TAMIL NADU" in states and "LADAKH" in states


def test_search_finds_the_place_first(api):
    r = api.get("/places/search?state=TAMIL NADU&q=coimbat")
    assert r[0]["name"] == "COIMBATORE" and r[0]["kind"] == "district" and r[0]["lat"]


def test_spelling_slips_and_everyday_names(api):
    assert "TUTICORIN" in _names(api.get("/places/search?state=TAMIL NADU&q=tuticorn"))
    assert "TIRUPPUR" in _names(api.get("/places/search?state=Tamil Nadu&q=tirupur"))
    cochin = api.get("/places/search?state=KERALA&q=cochin")[0]
    assert cochin["name"] == "COCHIN" and cochin["district"] == "ERNAKULAM" and cochin["lat"]


def test_only_the_chosen_state(api):
    assert not any(r["district"] == "TIRUPPUR" for r in api.get("/places/search?state=KERALA&q=tiruppur"))
    api.get("/places/search?state=NARNIA&q=x", expect=422)


def test_admin_adds_a_missing_place(api, api_as):
    name = f"PYTEST NAGAR {tag()}"
    added = api.post("/places", json={"name": name.lower(), "state": "tamil nadu", "lat": 8.8, "lon": 78.1})
    assert added["name"] == name and added["state"] == "TAMIL NADU"
    assert api.get(f"/places/search?state=TAMIL NADU&q={name}")[0]["kind"] == "added"
    api.post("/places", json={"name": name, "state": "TAMIL NADU"}, expect=409)
    api_as("Commercial Manager").post("/places", json={"name": "X Y", "state": "KERALA"}, expect=403)


def test_a_trip_keeps_its_places(api, world):
    t = fresh_trip(api, world, use_custom_route=True, origin="TIRUPPUR", destination="ERNAKULAM",
                   origin_state="Tamil Nadu", destination_state="kerala",
                   origin_lat=10.73, origin_lon=77.34, destination_lat=9.97,        # half a pin: dropped
                   origin_typed=False, destination_typed=True)
    assert t["origin_state"] == "TAMIL NADU" and t["destination_state"] == "KERALA"
    assert float(t["origin_lat"]) == 10.73 and t["destination_lat"] is None
    assert t["origin_typed"] is False and t["destination_typed"] is True


def test_the_empty_run_uses_the_pins(api, api_as, world, monkeypatch):
    import geo_distance
    out = fresh_trip(api, world, trip_category="OUTSTATION", origin="TUTICORIN", destination="COIMBATORE",
                     destination_state="TAMIL NADU", destination_lat=11.0, destination_lon=76.96)
    seen = {}

    def fake(oa, os_, da, ds, op, dp):
        seen.update(o=(oa, os_, op), d=(da, ds, dp))
        return {"km": 55.2, "sure": True, "warnings": []}
    monkeypatch.setattr(geo_distance, "road_distance", fake)
    res = api_as("Commercial Manager").post("/trips/empty-run-km", json={
        "from_trip_id": out["id"], "origin": "TIRUPPUR", "origin_state": "TAMIL NADU",
        "origin_lat": 10.73, "origin_lon": 77.34})
    assert res["km"] == 55.2
    assert seen["o"] == ("COIMBATORE", "TAMIL NADU", (11.0, 76.96))
    assert seen["d"] == ("TIRUPPUR", "TAMIL NADU", (10.73, 77.34))


def test_search_by_pin_code(api):
    """2026-12-08: a PIN code finds its places - in the state, anywhere in India for
    a full one (no state needed: the place carries its state), or by its start."""
    r = api.get("/places/search?state=TAMIL NADU&q=628251")
    assert r and all(x["pincode"] == "628251" and x["state"] == "TAMIL NADU" for x in r)
    assert "SAWYERPURAM" in _names(r)
    assert _names(api.get("/places/search?q=628251")) == _names(r)                    # no state picked
    kerala = api.get("/places/search?state=TAMIL NADU&q=682002")                      # another state's PIN
    assert kerala and all(x["state"] == "KERALA" for x in kerala)
    part = api.get("/places/search?state=TAMIL NADU&q=6282")
    assert part and all(x["pincode"].startswith("6282") for x in part)
    assert api.get("/places/search?q=000000") == []
    assert api.get("/places/search?q=999999") == []                                   # India Post's TEST OFFICE
    api.get("/places/search?q=tuticorin", expect=422)                                 # a name still needs the state
