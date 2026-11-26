"""The Outstation / Return Trip flow, tested end to end on the real app and left
in the database for checking on screen.

Creates (through the app's own API, the same calls the screens make) a test
customer, four test trucks with their drivers, and their trips - booked,
completed, closed and given trip sheets - then checks what every page is fed:
the trips' links, the planned km, Profitability (each trip's km, the empty
running), Journey Profitability and Trip Breakdown. Prints a report and leaves
everything there to look at in the ERP.

    python scripts/flow_test_trips.py              # create + check (from the backend folder)
    python scripts/flow_test_trips.py --cleanup    # remove what earlier runs created (--cleanup 6EED: one run)

Everything it creates is marked: trips FLOW-..., trucks TN99FT..., drivers
"Flow Test Driver ...", customer "FLOW TEST CUSTOMER ...". The map (Geoapify)
is not called: distances come from a fixed table below, so no credits are used.

Scenarios (one truck each):
  1  Two Outstation trips, Return Trips booked out of order: out1, out2 (marked
     "no Return Trip" for out1 when booked), then out2's Return Trip, then
     out1's - each must slot in after its own trip.
  2  No Return Trip: an Outstation trip on its own (trip + empty run back), and
     the next Outstation trip booked after it ("came back empty").
  3  Tuticorin -> Coimbatore, then a Return load Tiruppur -> Madurai: the empty
     runs Coimbatore -> Tiruppur and Madurai -> Tuticorin.
  4  One Outstation trip and two Return Trips: the second can't take the
     Outstation trip again; it chains after the first Return Trip.
"""
from __future__ import annotations

import argparse
import os
import secrets
import sys
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.dirname(HERE)
sys.path.insert(0, BACKEND)
os.chdir(BACKEND)

# The installed starlette passes app= to httpx.Client, which this httpx no longer takes.
import httpx  # noqa: E402

_orig_init = httpx.Client.__init__


def _init(self, *args, app=None, **kwargs):
    _orig_init(self, *args, **kwargs)


httpx.Client.__init__ = _init

MONTH = date(2026, 11, 1)
D = lambda d: MONTH.replace(day=d).isoformat()   # noqa: E731

# Road km for the map lookups (both ways). Real-ish truck distances.
ROAD = {
    ("TUTICORIN", "COIMBATORE"): 373, ("COIMBATORE", "TIRUPPUR"): 55, ("TIRUPPUR", "MADURAI"): 172,
    ("MADURAI", "TUTICORIN"): 145, ("TUTICORIN", "NAMAKKAL"): 330, ("TUTICORIN", "CHENNAI"): 600,
    ("NAMAKKAL", "COIMBATORE"): 165, ("COIMBATORE", "MADURAI"): 215, ("CHENNAI", "COIMBATORE"): 505,
}


class Report:
    def __init__(self):
        self.ok = self.bad = 0
        self.lines: list[str] = []

    def head(self, text):
        self.lines.append("")
        self.lines.append(text)
        self.lines.append("-" * len(text))
        print("\n" + text + "\n" + "-" * len(text))

    def note(self, text):
        self.lines.append("   " + text)
        print("   " + text)

    def check(self, what, cond, got=None):
        mark = "PASS" if cond else "FAIL"
        if cond:
            self.ok += 1
        else:
            self.bad += 1
        line = f" [{mark}] {what}" + ("" if cond or got is None else f"   (got: {got})")
        self.lines.append(line)
        print(line)
        return cond


class Api:
    def __init__(self, client, token):
        self.c, self.h = client, {"Authorization": f"Bearer {token}"}

    def call(self, method, url, expect=None, **kw):
        r = self.c.request(method, url, headers=self.h, **kw)
        ok = 200 <= r.status_code < 300 if expect is None else r.status_code == expect
        if not ok:
            raise RuntimeError(f"{method} {url} -> {r.status_code}: {r.text[:500]}")
        return r.json() if r.content and "json" in r.headers.get("content-type", "") else r

    def get(self, url, **kw):
        return self.call("GET", url, **kw)

    def post(self, url, **kw):
        return self.call("POST", url, **kw)

    def put(self, url, **kw):
        return self.call("PUT", url, **kw)

    def patch(self, url, **kw):
        return self.call("PATCH", url, **kw)


def fake_map():
    """Every map lookup answers from ROAD (no Geoapify calls, no credits)."""
    import geo_distance

    def norm(s):
        return " ".join((s or "").replace(",", " ").split()).upper()

    def road_distance(o_addr, o_state=None, d_addr=None, d_state=None, o_pin=None, d_pin=None, *a, **k):
        o, d = norm(o_addr), norm(d_addr)
        km = ROAD.get((o, d)) or ROAD.get((d, o))
        if km is None:
            raise geo_distance.GeoError(f"{o} -> {d} isn't in the test's distance table")
        return {"km": float(km), "sure": True, "warnings": [], "source": "test table"}
    geo_distance.road_distance = road_distance


def setup(api, db, tag, rep, labels="ABCD"):
    """A customer, four trucks (Manual running costs copied from a real truck)
    and their drivers."""
    import models
    donor = (db.query(models.RunningCostTruckMetrics).join(models.Truck, models.Truck.id == models.RunningCostTruckMetrics.truck_id)
             .filter(models.RunningCostTruckMetrics.mode == "Manual", models.RunningCostTruckMetrics.mileage.isnot(None),
                     models.Truck.deleted_at.is_(None)).first())
    donor_truck = db.get(models.Truck, donor.truck_id) if donor else None
    cust = api.post("/customers", json={"name": f"FLOW TEST CUSTOMER {tag}", "customer_type": "Shipping"})
    api.post(f"/customers/{cust['id']}/origins", json={"origin_name": "TUTICORIN"})
    trucks = []
    for i, label in enumerate(labels, start=1):
        reg = f"TN99FT{tag[:4]}{i}"
        truck = api.post("/trucks", json={
            "truck_id": api.get("/trucks/next-id")["truck_id"], "registration_number": reg,
            "manufacturer": "Tata", "model_name": "Signa 4825", "truck_type": "40 FT ARTICULATED",
            "tyre_layout": (donor_truck.tyre_layout if donor_truck else None) or "10+1",
            "odometer_during_purchase": 10000 * i})
        driver = api.post("/drivers", json={
            "driver_id": api.get("/drivers/next-id")["driver_id"], "name": f"Flow Test Driver {label} {tag}",
            "password": "Flow#" + secrets.token_hex(6),
            "contact_number": "97" + str(secrets.randbelow(90_000_000) + 10_000_000)})
        api.post("/drivers/assignments", json={"driver_id": driver["driver_id"], "vehicle_id": truck["truck_id"]})
        if donor is not None:
            db.rollback()                     # see the truck the API just saved (fresh snapshot)
            t = db.query(models.Truck).filter(models.Truck.truck_id == truck["truck_id"]).first()
            db.add(models.RunningCostTruckMetrics(
                mode="Manual", truck_id=t.id, emi_amount=donor.emi_amount, mileage=donor.mileage, tyre_type=donor.tyre_type,
                tyre_per_km=donor.tyre_per_km, maintenance_per_km=donor.maintenance_per_km,
                compliance_cost_per_year=donor.compliance_cost_per_year,
                adblue_consume_l_per_km=donor.adblue_consume_l_per_km, adblue_manufacturer_id=donor.adblue_manufacturer_id,
                adblue_per_km=donor.adblue_per_km))
            db.commit()
        trucks.append({"truck": truck, "driver": driver, "label": label})
        rep.note(f"Truck {label}: {truck['truck_id']} ({reg}), driver {driver['name']} ({driver['driver_id']})")
    if donor is None:
        rep.note("No truck has Manual running costs saved, so Profitability can't price these trips (hire/expenses still show).")
    else:
        rep.note(f"Running costs (Manual mode) copied from {donor_truck.truck_id} - view Profitability in Manual mode.")
    return cust, trucks


class Flow:
    def __init__(self, api, tag, cust):
        self.api, self.tag, self.cust, self.n = api, tag, cust, 0

    def book(self, tr, category, origin, dest, day, approx, hire, **extra):
        self.n += 1
        code = f"FLOW-{self.tag}-{self.n:02d}"
        body = {
            "trip_id": code, "booking_reference_no": f"BK-{code}", "status": "Assigned",
            "assigned_date": D(day), "booking_created_date": D(day), "scheduled_date": D(day),
            "trip_category": category, "movement_category": "Own Fleet", "customer_id": self.cust["id"],
            "cargo_classification": "IMPORT", "container_specification": "40 FT CONTAINER",
            "container_number": "FLTU" + str(secrets.randbelow(9_000_000) + 1_000_000),
            "origin": origin, "destination": dest, "origin_state": "Tamil Nadu", "destination_state": "Tamil Nadu",
            "driver_id": tr["driver"]["driver_id"], "vehicle_id": tr["truck"]["truck_id"],
            "bill_to": "CUSTOMER", "payment_type": "Credit",
            "approx_km": approx, "approx_km_source": "typed",
            "hire_amount": hire, **extra,
        }
        t = self.api.post("/trips", json=body)
        t["_hire"], t["_day"] = hire, day
        return t

    def finish(self, t):
        """Completed and closed (Booking Sheet)."""
        self.api.patch(f"/trips/{t['id']}/status", json={"status": "Completed"})
        self.api.post(f"/trips/{t['id']}/close", json={
            "trip_completed_date": D(t["_day"]), "hire_amount": t["_hire"], "billing_amount": t["_hire"],
            "payment_type": "Credit", "closure_remarks": "Flow test"})
        return t

    def sheet(self, t, start=None, end=None, toll=800, batta=1500):
        return self.api.post(f"/trips/{t['id']}/sheet", json={
            "trip_sheet_no": f"TS-{t['trip_id']}", "trip_sheet_date": D(t["_day"]), "trip_completed_date": D(t["_day"]),
            "vehicle_id": t["vehicle_id"], "driver_id": t["driver_id"],
            "from_location": t["origin"], "to_location": t["destination"],
            "start_km": start, "end_km": end, "hire_amount": t["_hire"],
            "driver_pay": batta, "toll_charges": toll})


def pl(api, search):
    from urllib.parse import urlencode
    return api.get("/pl-summary/computed?" + urlencode({"start_date": D(1), "end_date": D(30), "mode": "Manual", "search": search}))


def journeys(api, search):
    from urllib.parse import urlencode
    return api.get("/pl-summary/journeys?" + urlencode({"start_date": D(1), "end_date": D(30), "mode": "Manual", "search": search}))


def km_of(data, t):
    row = next((x for x in data["trips"] if x["trip_id"] == t["id"]), None)
    return (row["total_km"], row["km_source"]) if row else (None, None)


def empty_of(data, t):
    return [x["km"] for x in data["empties"] if x["trip_id"] == t["id"]]


def money(v):
    return "-" if v is None else f"Rs {v:,.0f}"


def show_pl(rep, data, trips, truck_id):
    rows = [x for x in data["trips"] if x["truck_id"] == truck_id]
    for x in sorted(rows, key=lambda r: (r["trip_date"], r["trip_code"])):
        m = x["money"]
        rep.note(f"Profitability row {x['trip_code']}: {x['total_km']:,.0f} km ({x['km_source']}), hire {money(x['hire_amount'])}, "
                 f"expenses {money(x['total_expense'])}, diesel {money(m['diesel'])}, final {money(m['final_profit'])}")
    for e in [e for e in data["empties"] if e["truck_id"] == truck_id]:
        rep.note(f"Empty running on {e['trip_code']}'s sheet: {e['sheet_km']:,.0f} - {e['loaded_km']:,.0f} = {e['km']:,.0f} km, "
                 f"cost {money(-(e['money']['final_profit'] or 0))}")


def scenario_1(api, f, tr, rep):
    rep.head("Scenario 1 - two Outstation trips, their Return Trips booked out of order (truck A)")
    v = tr["truck"]["truck_id"]
    out1 = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 2, 373, 30000))
    c = api.get(f"/trips/return-candidate?vehicle_id={v}&scheduled_date={D(5)}")
    rep.check("Booking out2: the form finds out1 as the truck's last trip (asks 'no Return Trip?')",
              c and c["trip_code"] == out1["trip_id"], c)
    after = api.post("/trips/after-outstation-km", json={"from_trip_id": out1["id"], "origin": "TUTICORIN"})
    rep.check("Empty run before out2 = back to base, out1's own km (373)", after["case"] == "back" and after["km"] == 373, after)
    out2 = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "CHENNAI", 5, 600, 45000, return_of_trip_id=out1["id"],
                           empty_km_before=after["km"], empty_km_source="back"))
    rep.check("out1 is marked 'no Return Trip' when out2 is booked",
              bool(api.get(f"/trips/{out1['id']}")["no_return_confirmed_by"]))

    # out2's Return Trip first (dated after out2).
    c = api.get(f"/trips/return-candidate?vehicle_id={v}&scheduled_date={D(8)}")
    rep.check("Return Trip dated 8th: offered out2 (the trip just before)", c and c["trip_code"] == out2["trip_id"], c)
    ret2 = f.finish(f.book(tr, "RETURN TRIP", "CHENNAI", "TUTICORIN", 8, 600, 40000, return_of_trip_id=out2["id"],
                           empty_km_before=0, empty_km_source="same"))
    # Then out1's (dated between out1 and out2).
    c = api.get(f"/trips/return-candidate?vehicle_id={v}&scheduled_date={D(3)}")
    rep.check("Return Trip dated 3rd: offered out1, replacing its 'no Return Trip'",
              c and c["trip_code"] == out1["trip_id"] and (c.get("replaces") or {}).get("trip_code") == out2["trip_id"], c)
    opts = api.get(f"/trips/return-options?vehicle_id={v}&scheduled_date={D(3)}")
    rep.check("Pick list: out1 suggested; out2 left out (it has its Return Trip); ret2 (8th) offered with a date warning",
              any(o["trip_code"] == out1["trip_id"] and o["suggested"] for o in opts)
              and not any(o["trip_code"] == out2["trip_id"] for o in opts)
              and any(o["trip_code"] == ret2["trip_id"] and o["warning"] for o in opts),
              [(o["trip_code"], o["suggested"], o["warning"]) for o in opts])
    ret1 = f.finish(f.book(tr, "RETURN TRIP", "COIMBATORE", "TUTICORIN", 3, 373, 28000, return_of_trip_id=out1["id"],
                           empty_km_before=0, empty_km_source="same"))
    o2 = api.get(f"/trips/{out2['id']}")
    rep.check("out2 is unhooked from out1 (it just comes next now)", o2["return_of_trip_id"] is None, o2["return_of_trip_id"])
    rep.check("out1's 'no Return Trip' is cleared", api.get(f"/trips/{out1['id']}")["no_return_confirmed_by"] is None)
    l1, l2 = api.get(f"/trips/{out1['id']}/linked"), api.get(f"/trips/{out2['id']}/linked")
    rep.check("out1's journey: out1 -> its Return Trip", [a["trip_code"] for a in l1["after"]] == [ret1["trip_id"]], l1["after"])
    rep.check("out2's journey: out2 -> its Return Trip", [a["trip_code"] for a in l2["after"]] == [ret2["trip_id"]], l2["after"])
    rep.note(f"Planned km out1: {l1['planned']['text']} = {l1['planned']['km']:,.0f}")
    rep.note(f"Planned km out2: {l2['planned']['text']} = {l2['planned']['km']:,.0f}")

    # Sheets in date order: each Outstation sheet holds its whole journey.
    f.sheet(out1, 10000, 10746)
    s = f.sheet(ret1)
    rep.check("ret1's sheet keeps no km (they're on out1's sheet)", not float(s.get("total_km") or 0), s.get("total_km"))
    f.sheet(out2, 10746, 11950)
    f.sheet(ret2)
    data = pl(api, v)
    rep.check("Profitability: out1 373 km, ret1 373 km", km_of(data, out1)[0] == 373 and km_of(data, ret1)[0] == 373,
              (km_of(data, out1), km_of(data, ret1)))
    rep.check("Profitability: out2 600 km, ret2 600 km", km_of(data, out2)[0] == 600 and km_of(data, ret2)[0] == 600)
    rep.check("Empty running: none on out1's sheet (746 = 373 + 373), 4 km on out2's (1,204 - 1,200)",
              empty_of(data, out1) == [] and empty_of(data, out2) == [4], (empty_of(data, out1), empty_of(data, out2)))
    j = journeys(api, v)["journeys"]
    rep.check("Journey Profitability: 2 journeys of 2 trips each", sorted(x["trips"] for x in j) == [2, 2], [x["trips"] for x in j])
    show_pl(rep, data, [out1, ret1, out2, ret2], v)
    return out1


def scenario_2(api, f, tr, rep):
    rep.head("Scenario 2 - no Return Trip (truck B)")
    v = tr["truck"]["truck_id"]
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "NAMAKKAL", 2, 330, 26000))
    f.sheet(out, 20000, 20710)
    l = api.get(f"/trips/{out['id']}/linked")
    rep.check("Planned: 330 there + 330 back to base", l["planned"]["km"] == 660, l["planned"]["text"])
    data = pl(api, v)
    rep.check("Profitability charges the trip its 330 km", km_of(data, out) == (330, "approx"), km_of(data, out))
    rep.check("Empty running 380 km (710 - 330): the way back", empty_of(data, out) == [380], empty_of(data, out))
    jr = [x for x in journeys(api, v)["journeys"] if x["head_trip_db_id"] == out["id"]][0]
    rep.check("Journey Profitability: a journey of one, trip 330 + empty return 380",
              jr["alone"] and jr["alone"]["trip_km"] == 330 and jr["empty_km"] == 380, (jr["alone"], jr["empty_km"]))
    # The next Outstation trip: "did the truck come back empty?" -> linked, empty run back to base.
    c = api.get(f"/trips/return-candidate?vehicle_id={v}&scheduled_date={D(6)}")
    after = api.post("/trips/after-outstation-km", json={"from_trip_id": out["id"], "origin": "TUTICORIN"})
    nxt = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 6, 373, 30000, return_of_trip_id=c["trip_db_id"],
                          empty_km_before=after["km"], empty_km_source="back"))
    rep.check("Next Outstation trip: linked after it as 'came back empty' (330 km back to base)",
              nxt["return_of_trip_code"] == out["trip_id"] and float(nxt["empty_km_before"]) == 330)
    f.sheet(nxt, 20710, 21456)
    data = pl(api, v)
    rep.check("Its own sheet: 373 km + 373 km empty back", km_of(data, nxt)[0] == 373 and empty_of(data, nxt) == [373],
              (km_of(data, nxt), empty_of(data, nxt)))
    show_pl(rep, data, [out, nxt], v)


def scenario_3(api, f, tr, rep):
    rep.head("Scenario 3 - Tuticorin -> Coimbatore, Return load Tiruppur -> Madurai (truck C)")
    v = tr["truck"]["truck_id"]
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 3, 373, 30000))
    e = api.post("/trips/empty-run-km", json={"from_trip_id": out["id"], "origin": "TIRUPPUR"})
    rep.check("Assign Trip measures the empty run Coimbatore -> Tiruppur: 55 km", round(e["km"]) == 55, e)
    ret = f.finish(f.book(tr, "RETURN TRIP", "TIRUPPUR", "MADURAI", 5, 172, 18000, return_of_trip_id=out["id"],
                          empty_km_before=round(e["km"]), empty_km_source="map"))
    l = api.get(f"/trips/{out['id']}/linked")
    rep.check("The journey closes with Madurai -> Tuticorin 145 km empty back to base",
              l["planned"]["home"] and l["planned"]["home"]["km"] == 145 and l["planned"]["home"]["why"] == "home", l["planned"]["home"])
    rep.check("Planned journey: 373 + 55 empty + 172 + 145 empty = 745", l["planned"]["km"] == 745, l["planned"]["text"])
    rep.note(f"Trip Sheet of {out['trip_id']} shows: {l['planned']['text']}")
    f.sheet(out, 30000, 30745)
    f.sheet(ret)
    data = pl(api, v)
    rep.check("Profitability: Outstation 373 km, Return 172 km (their own)", km_of(data, out)[0] == 373 and km_of(data, ret)[0] == 172)
    rep.check("Empty running 200 km = 55 (to Tiruppur) + 145 (home)", empty_of(data, out) == [200], empty_of(data, out))
    bd = api.get(f"/pl-summary/trip-breakdown/{ret['id']}")["km"]
    rep.check("Trip Breakdown of the Return Trip: 172 km, from its Approx KM", bd["total"] == 172 and bd["source"] == "approx", bd)
    jr = [x for x in journeys(api, v)["journeys"] if x["head_trip_db_id"] == out["id"]][0]
    rep.check("Journey Profitability: one journey, 745 km of which 200 empty",
              jr["trips"] == 2 and jr["km"] == 745 and jr["empty_km"] == 200, (jr["trips"], jr["km"], jr["empty_km"]))
    show_pl(rep, data, [out, ret], v)


def scenario_4(api, f, tr, rep):
    rep.head("Scenario 4 - one Outstation trip, two Return Trips (truck D)")
    v = tr["truck"]["truck_id"]
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 4, 373, 30000))
    r1 = f.finish(f.book(tr, "RETURN TRIP", "TIRUPPUR", "MADURAI", 6, 172, 18000, return_of_trip_id=out["id"],
                         empty_km_before=55, empty_km_source="map"))
    r2 = f.book(tr, "RETURN TRIP", "MADURAI", "TUTICORIN", 7, 145, 12000)
    try:
        api.put(f"/trips/{r2['id']}", json={"trip_id": r2["trip_id"], "booking_reference_no": r2["booking_reference_no"],
                                            "return_of_trip_id": out["id"]}, expect=422)
        rep.check("Attaching the 2nd Return Trip to the Outstation trip again is refused ('already has a Return Trip')", True)
    except RuntimeError as ex:
        rep.check("Attaching the 2nd Return Trip to the Outstation trip again is refused", False, str(ex)[:120])
    c = api.get(f"/trips/return-candidate?vehicle_id={v}&trip_id={r2['id']}&scheduled_date={D(7)}")
    rep.check("The form offers the 1st Return Trip instead (a chain)", c and c["trip_code"] == r1["trip_id"], c)
    api.put(f"/trips/{r2['id']}", json={"trip_id": r2["trip_id"], "booking_reference_no": r2["booking_reference_no"],
                                        "return_of_trip_id": r1["id"], "empty_km_before": 0, "empty_km_source": "same"})
    f.finish(r2)
    l = api.get(f"/trips/{out['id']}/linked")
    rep.check("Journey: Outstation -> Return 1 -> Return 2", [a["trip_code"] for a in l["after"]] == [r1["trip_id"], r2["trip_id"]],
              l["after"])
    rep.check("Planned: 373 + 55 empty + 172 + 145 = 745 (ends at base, no run home)", l["planned"]["km"] == 745, l["planned"]["text"])
    f.sheet(out, 40000, 40745)
    f.sheet(r1)
    f.sheet(r2)
    data = pl(api, v)
    rep.check("Profitability: 373 / 172 / 145 km", [km_of(data, t)[0] for t in (out, r1, r2)] == [373, 172, 145],
              [km_of(data, t) for t in (out, r1, r2)])
    rep.check("Empty running 55 km (Coimbatore -> Tiruppur)", empty_of(data, out) == [55], empty_of(data, out))
    jr = [x for x in journeys(api, v)["journeys"] if x["head_trip_db_id"] == out["id"]][0]
    rep.check("Journey Profitability: one journey of 3 trips", jr["trips"] == 3, jr["trips"])
    show_pl(rep, data, [out, r1, r2], v)


def cleanup(db, tag=""):
    """Soft-delete what earlier runs created (trips, trucks, drivers, customers) - all, or one run's (tag)."""
    import models
    from datetime import datetime
    now = datetime.now()
    n = {}
    n["trips"] = db.query(models.Trip).filter(models.Trip.trip_id.like(f"FLOW-{tag}%"), models.Trip.deleted_at.is_(None)) \
        .update({"deleted_at": now}, synchronize_session=False)
    n["trucks"] = db.query(models.Truck).filter(models.Truck.registration_number.like(f"TN99FT{tag}%"), models.Truck.deleted_at.is_(None)) \
        .update({"deleted_at": now}, synchronize_session=False)
    n["drivers"] = db.query(models.Driver).filter(models.Driver.name.like(f"Flow Test Driver %{tag}"), models.Driver.deleted_at.is_(None)) \
        .update({"deleted_at": now}, synchronize_session=False)
    n["customers"] = db.query(models.Customer).filter(models.Customer.name.like(f"FLOW TEST CUSTOMER {tag}%"),
                                                     models.Customer.deleted_at.is_(None)) \
        .update({"deleted_at": now}, synchronize_session=False)
    db.commit()
    print("Removed (soft-deleted): " + ", ".join(f"{v} {k}" for k, v in n.items()))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--cleanup", nargs="?", const="", default=None, metavar="TAG",
                    help="remove what earlier runs created (all, or one run: e.g. --cleanup AC18)")
    a = ap.parse_args(argv)
    from dotenv import load_dotenv
    load_dotenv(os.path.join(BACKEND, ".env"))
    import database
    db = database.SessionLocal()
    try:
        if a.cleanup is not None:
            cleanup(db, a.cleanup.upper())
            return 0
        import main as app_main                    # (no startup event: background workers aren't started)
        from fastapi.testclient import TestClient
        from security import create_access_token
        fake_map()
        api = Api(TestClient(app_main.app, raise_server_exceptions=True),
                  create_access_token(user_id=None, name="Flow Test Script", role="Admin", staff_id=None))
        tag = secrets.token_hex(2).upper()
        rep = Report()
        rep.head(f"Flow test {tag} - test records in the database ({os.getenv('DB_NAME')} on {os.getenv('DB_HOST')})")
        cust, trucks = setup(api, db, tag, rep)
        f = Flow(api, tag, cust)
        for fn, tr in zip((scenario_1, scenario_2, scenario_3, scenario_4), trucks):
            try:
                fn(api, f, tr, rep)
            except Exception as ex:          # a broken step: report it, go on with the next scenario
                rep.check(f"{fn.__name__} ran to the end", False, f"{type(ex).__name__}: {str(ex)[:300]}")
        rep.head(f"Result: {rep.ok} passed, {rep.bad} failed")
        rep.note(f"Look them up in the ERP: search FLOW-{tag} (trips) or TN99FT{tag} (trucks); Profitability: November 2026, Manual mode.")
        out = os.path.join(BACKEND, f"flow_test_{tag}.txt")
        with open(out, "w", encoding="utf-8") as fh:
            fh.write("\n".join(rep.lines) + "\n")
        print(f"\nReport saved: {out}")
        return 0 if rep.bad == 0 else 1
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
