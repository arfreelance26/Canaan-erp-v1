"""Assign Trip form: a route's km measured from the map for one trip
(POST /customers/routes/{id}/distance), saved on the route only when asked and
sure; where a trip's Approx KM came from (and who typed it); and the route form
not wiping a saved km."""
from world import tag


def _route(api, **extra):
    c = api.post("/customers", json={"name": f"Pytest Route Km {tag()}", "customer_type": "Transports"})
    body = {"destination_state": "TAMIL NADU", "destination_address": f"Pytest Dest {tag()}",
            "origin_state": "TAMIL NADU", "origin_address": "TUTICORIN", **extra}
    return api.post(f"/customers/{c['id']}/destinations", json=body)


def test_recalculate_measures_for_the_trip_only(api_as, monkeypatch):
    import geo_distance
    cm = api_as("Commercial Manager")
    r = _route(cm, approx_distance_km=120)
    monkeypatch.setattr(geo_distance, "road_distance", lambda *a: {"km": 131.4, "sure": True, "warnings": []})
    res = cm.post(f"/customers/routes/{r['id']}/distance")
    assert res["km"] == 131.4 and res["sure"] and res["saved"] is False
    saved = next(d for d in cm.get(f"/customers/{r['customer_id']}/destinations") if d["id"] == r["id"])
    assert float(saved["approx_distance_km"]) == 120


def test_also_update_our_customers_saves_it(api_as, monkeypatch):
    import geo_distance
    cm = api_as("Commercial Manager")
    r = _route(cm, origin_lat=8.76, origin_lon=78.13, destination_lat=9.92, destination_lon=78.12)
    seen = {}

    def fake(oa, os_, da, ds, op, dp):
        seen["pins"] = (op, dp)
        return {"km": 141.6, "sure": True, "warnings": []}
    monkeypatch.setattr(geo_distance, "road_distance", fake)
    res = cm.post(f"/customers/routes/{r['id']}/distance?save=true")
    assert res["km"] == 141.6 and res["saved"] is True
    assert seen["pins"] == ((8.76, 78.13), (9.92, 78.12))
    saved = next(d for d in cm.get(f"/customers/{r['customer_id']}/destinations") if d["id"] == r["id"])
    assert float(saved["approx_distance_km"]) == 142 and saved["distance_source"] == "map"


def test_a_rough_km_is_not_saved(api_as, monkeypatch):
    import geo_distance
    cm = api_as("Commercial Manager")
    r = _route(cm)
    monkeypatch.setattr(geo_distance, "road_distance",
                        lambda *a: {"km": 90.0, "sure": False, "warnings": ["Destination: not found exactly"]})
    res = cm.post(f"/customers/routes/{r['id']}/distance?save=true")
    assert res["sure"] is False and res["warnings"] and res["saved"] is False
    saved = next(d for d in cm.get(f"/customers/{r['customer_id']}/destinations") if d["id"] == r["id"])
    assert saved["approx_distance_km"] is None


def test_only_trip_bookers_measure(api_as):
    r = _route(api_as("Commercial Manager"), approx_distance_km=50)
    api_as("Accounts").post(f"/customers/routes/{r['id']}/distance", expect=403)
    api_as("Commercial Manager").post("/customers/routes/999999999/distance", expect=404)


def test_the_route_form_keeps_a_saved_km(api_as):
    cm = api_as("Commercial Manager")
    r = _route(cm, approx_distance_km=150, distance_source="map")
    body = {k: r[k] for k in ("origin_state", "origin_address", "destination_state", "destination_address")}
    # A form opened before the km was saved sends none: the km stays.
    same = cm.put(f"/customers/{r['customer_id']}/destinations/{r['id']}",
                  json={**body, "approx_distance_km": None, "distance_source": None})
    assert float(same["approx_distance_km"]) == 150
    # The place changed: the old km goes.
    moved = cm.put(f"/customers/{r['customer_id']}/destinations/{r['id']}",
                   json={**body, "destination_address": "Somewhere Else", "approx_distance_km": None, "distance_source": None})
    assert moved["approx_distance_km"] is None


def test_a_trip_says_where_its_km_came_from(api, world):
    from world import fresh_trip
    t = fresh_trip(api, world, approx_km=88, approx_km_source="typed", approx_km_by="Someone Else")
    assert t["approx_km_source"] == "typed"
    typed_by = t["approx_km_by"]
    assert typed_by and typed_by != "Someone Else"          # from the login, not the client
    keys = {"trip_id": t["trip_id"], "booking_reference_no": t["booking_reference_no"]}
    # Saved again with the same km: the name stays.
    again = api.put(f"/trips/{t['id']}", json={**keys, "approx_km": 88, "approx_km_source": "typed", "approx_km_by": None})
    assert again["approx_km_by"] == typed_by
    # Recalculated: no name.
    recalc = api.put(f"/trips/{t['id']}", json={**keys, "approx_km": 95, "approx_km_source": "recalculated"})
    assert recalc["approx_km_source"] == "recalculated" and recalc["approx_km_by"] is None
    # No km, no source.
    cleared = api.put(f"/trips/{t['id']}", json={**keys, "approx_km": None, "approx_km_source": "route"})
    assert cleared["approx_km_source"] is None
    api.put(f"/trips/{t['id']}", json={**keys, "approx_km_source": "made-up"}, expect=422)
