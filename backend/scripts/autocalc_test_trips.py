"""Trip Sheet -> "Auto Calculate" (Start KM / End KM), tested on the real app
and left in the database for checking on screen.

The button lives in the browser (TripSheetDialog.tsx -> autoCalculate). This
script does exactly what it does - the same two server calls (the truck's last
sheet: /trips/{id}/sheet/km-check; the journey: /trips/{id}/linked) and the same
sums - then saves the sheet with those readings, as a user pressing the button
and Save would:

    Start KM = End KM of the truck's last sheet
               (+ the empty run before it, for a Return Trip that keeps its own km)
    End KM   = Start KM + the km this sheet covers
               (Outstation: the whole journey; anything else: its Approx KM)
    No button on a Return Trip whose km are on its Outstation trip's sheet.

    python scripts/autocalc_test_trips.py            # create + check (from the backend folder)
    python scripts/flow_test_trips.py --cleanup      # removes these too

Every truck starts with a hand-typed opening sheet (a Local trip on the 1st),
like a real truck's last reading. Distances come from flow_test_trips.ROAD (no
map credits).
"""
from __future__ import annotations

import os
import secrets
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import flow_test_trips as F  # noqa: E402  (also sets up the backend path + httpx fix)
from flow_test_trips import D  # noqa: E402


class AutoCalc:
    """The Trip Sheet's Auto Calculate, step for step."""

    def __init__(self, api):
        self.api = api

    def press(self, t):
        """{"start", "end", "from", "run", "journey"} - or {"error"} / {"no_button"}."""
        trip = self.api.get(f"/trips/{t['id']}")
        linked = self.api.get(f"/trips/{t['id']}/linked")
        cat = trip["trip_category"]
        if cat == "RETURN TRIP" and linked.get("km_on_head"):
            return {"no_button": True}
        approx = float(trip.get("approx_km") or 0) or float(trip.get("approx_trip_distance") or 0)
        if approx <= 0:
            return {"error": "This trip has no Approx KM."}
        r = self.api.post(f"/trips/{t['id']}/sheet/km-check", json={
            "vehicle_id": trip["vehicle_id"], "trip_scheduled_date": trip["scheduled_date"],
            "start_km": None, "end_km": None, "lookup_distance": False, "km_basis": None})
        existing = self.api.get(f"/trips/{t['id']}/sheet")
        if not existing and r.get("missing"):
            return {"error": "Can't auto calculate yet: " + ", ".join(m["trip_code"] for m in r["missing"]) + " has no sheet"}
        prev = r.get("previous")
        if not prev or not prev.get("end_km"):
            return {"error": "This truck has no earlier trip sheet with an End KM."}
        empty = float(trip.get("empty_km_before") or 0) if (
            cat == "RETURN TRIP" and trip.get("return_of_trip_code") and trip["return_of_trip_code"] == prev["trip_code"]) else 0
        start = round(prev["end_km"] + empty, 2)
        plan = linked.get("planned") if cat == "OUTSTATION" else None
        run = (plan or {}).get("km") or approx
        return {"start": start, "end": round(start + run, 2), "from": prev["trip_code"], "run": run,
                "empty": empty, "journey": (plan or {}).get("text")}


def save(f, t, start, end):
    return f.api.post(f"/trips/{t['id']}/sheet", json={
        "trip_sheet_no": f"TS-{t['trip_id']}", "trip_sheet_date": D(t["_day"]), "trip_completed_date": D(t["_day"]),
        "trip_scheduled_date": D(t["_day"]), "vehicle_id": t["vehicle_id"], "driver_id": t["driver_id"],
        "from_location": t["origin"], "to_location": t["destination"], "start_km": start, "end_km": end,
        "hire_amount": t["_hire"], "driver_pay": 1500, "toll_charges": 800})


def fmt(v):
    return f"{v:,.0f}"


class Run:
    def __init__(self, api, f, rep):
        self.api, self.f, self.rep, self.ac = api, f, rep, AutoCalc(api)

    def opening(self, tr, km):
        """The truck's last reading before the test: a Local trip on the 1st, typed by hand."""
        t = self.f.finish(self.f.book(tr, "LOCAL", "TUTICORIN", "TUTICORIN", 1, 20, 4000))
        save(self.f, t, km, km + 20)
        self.rep.note(f"Opening sheet {t['trip_id']} (typed by hand): {fmt(km)} -> {fmt(km + 20)}")
        return t

    def fill(self, t, want_start, want_end, label):
        """Press Auto Calculate, check it, save the sheet, press it again on the saved sheet."""
        r = self.ac.press(t)
        if "start" not in r:
            return self.rep.check(f"{label}: Auto Calculate fills {fmt(want_start)} -> {fmt(want_end)}", False, r)
        how = f"from {r['from']}'s End KM" + (f" + {fmt(r['empty'])} empty" if r["empty"] else "") \
            + (f"; End = Start + {r['journey']}" if r["journey"] else f"; End = Start + Approx KM {fmt(r['run'])}")
        ok = self.rep.check(f"{label}: Start {fmt(r['start'])}, End {fmt(r['end'])}  ({how})",
                            r["start"] == want_start and r["end"] == want_end,
                            f"expected {fmt(want_start)} -> {fmt(want_end)}")
        save(self.f, t, r["start"], r["end"])
        again = self.ac.press(t)
        self.rep.check(f"{label}: pressed again on the saved sheet - same numbers (no 'Replace?')",
                       again.get("start") == r["start"] and again.get("end") == r["end"], again)
        return ok

    def no_button(self, t, label):
        r = self.ac.press(t)
        self.rep.check(f"{label}: no Auto Calculate button (its km are on the Outstation sheet)", r.get("no_button"), r)
        save(self.f, t, None, None)

    def refused(self, t, label, words):
        r = self.ac.press(t)
        self.rep.check(f"{label}: refused - \"{r.get('error')}\"", words in (r.get("error") or ""), r)


def case_1(run, tr):
    """Two Outstation trips, Return Trips booked out of order."""
    api, f, rep = run.api, run.f, run.rep
    rep.head("Case 1 - two Outstation trips, Return Trips booked out of order (truck A)")
    v = tr["truck"]["truck_id"]
    run.opening(tr, 10000)
    out1 = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 2, 373, 30000))
    after = api.post("/trips/after-outstation-km", json={"from_trip_id": out1["id"], "origin": "TUTICORIN"})
    out2 = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "CHENNAI", 5, 600, 45000, return_of_trip_id=out1["id"],
                           empty_km_before=after["km"], empty_km_source="back"))
    ret2 = f.finish(f.book(tr, "RETURN TRIP", "CHENNAI", "TUTICORIN", 8, 600, 40000, return_of_trip_id=out2["id"],
                           empty_km_before=0, empty_km_source="same"))
    ret1 = f.finish(f.book(tr, "RETURN TRIP", "COIMBATORE", "TUTICORIN", 3, 373, 28000, return_of_trip_id=out1["id"],
                           empty_km_before=0, empty_km_source="same"))
    run.refused(out2, f"{out2['trip_id']} (out2) before out1's sheet", "has no sheet")
    run.fill(out1, 10020, 10766, f"{out1['trip_id']} (out1, journey 373 + 373 back)")
    run.no_button(ret1, f"{ret1['trip_id']} (out1's Return Trip)")
    run.fill(out2, 10766, 11966, f"{out2['trip_id']} (out2, journey 600 + 600 back)")
    run.no_button(ret2, f"{ret2['trip_id']} (out2's Return Trip)")


def case_2(run, tr):
    """No Return Trip; the next Outstation trip back at base, then one picked up at the drop."""
    api, f, rep = run.api, run.f, run.rep
    rep.head("Case 2 - no Return Trip (truck B)")
    run.opening(tr, 20000)
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "NAMAKKAL", 2, 330, 26000))
    run.fill(out, 20020, 20680, f"{out['trip_id']} (Tuticorin -> Namakkal, nothing booked after: 330 there + 330 back)")
    after = api.post("/trips/after-outstation-km", json={"from_trip_id": out["id"], "origin": "TUTICORIN"})
    nxt = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 6, 373, 30000, return_of_trip_id=out["id"],
                          empty_km_before=after["km"], empty_km_source="back"))
    # The next one picks up right where nxt dropped (Coimbatore -> Madurai), no Return Trip.
    same = api.post("/trips/after-outstation-km", json={"from_trip_id": nxt["id"], "origin": "COIMBATORE"})
    third = f.finish(f.book(tr, "OUTSTATION", "COIMBATORE", "MADURAI", 9, 215, 20000, return_of_trip_id=nxt["id"],
                            empty_km_before=same["km"], empty_km_source="same"))
    rep.check("Booking the Coimbatore pickup after a Coimbatore drop: empty run 0 ('same place')",
              same["case"] == "same" and same["km"] == 0, same)
    run.fill(nxt, 20680, 21053, f"{nxt['trip_id']} (Tuticorin -> Coimbatore, next trip picks up there: 373 + 0)")
    run.fill(third, 21053, 21483, f"{third['trip_id']} (Coimbatore -> Madurai, nothing after: 215 + 215 back to Coimbatore)")
    rep.note("   Note: the truck really drives Madurai -> Tuticorin (145 km), not back to Coimbatore (215) - see findings.")


def case_3(run, tr):
    """Tuticorin -> Coimbatore, Return load Tiruppur -> Madurai."""
    api, f, rep = run.api, run.f, run.rep
    rep.head("Case 3 - Tuticorin -> Coimbatore, Return load Tiruppur -> Madurai (truck C)")
    run.opening(tr, 30000)
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 3, 373, 30000))
    ret = f.finish(f.book(tr, "RETURN TRIP", "TIRUPPUR", "MADURAI", 5, 172, 18000, return_of_trip_id=out["id"],
                          empty_km_before=55, empty_km_source="map"))
    run.fill(out, 30020, 30765, f"{out['trip_id']} (journey 373 + 55 empty + 172 + 145 empty home)")
    run.no_button(ret, f"{ret['trip_id']} (Tiruppur -> Madurai)")
    nxt = f.finish(f.book(tr, "LOCAL", "TUTICORIN", "TUTICORIN", 7, 30, 5000))
    run.fill(nxt, 30765, 30795, f"{nxt['trip_id']} (next trip, a Local one: starts where the journey ended)")


def case_3b(run, tr):
    """The Outstation sheet saved before the Return Trip was booked."""
    api, f, rep = run.api, run.f, run.rep
    rep.head("Case 3b - the Outstation sheet was saved BEFORE the Return Trip was booked (truck E)")
    run.opening(tr, 50000)
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 3, 373, 30000))
    run.fill(out, 50020, 50766, f"{out['trip_id']} (no Return Trip yet: 373 + 373 back)")
    ret = f.finish(f.book(tr, "RETURN TRIP", "TIRUPPUR", "MADURAI", 5, 172, 18000, return_of_trip_id=out["id"],
                          empty_km_before=55, empty_km_source="map"))
    l = api.get(f"/trips/{out['id']}/linked")
    rep.check("Attaching the Return Trip afterwards: no 'journey changed' warning - the sheet (746) is within 15% of the new plan",
              not l.get("journey_changed") and abs(746 - l["planned"]["km"]) / l["planned"]["km"] <= 0.15, l.get("journey_changed"))
    rep.note(f"   Plan now: {l['planned']['text']} = {fmt(l['planned']['km'])} km.")
    run.no_button(ret, f"{ret['trip_id']} (its km count as on the Outstation sheet)")


def case_3c(run, tr):
    """The Outstation sheet typed one way (ends at the drop): the Return Trip keeps its own km."""
    api, f, rep = run.api, run.f, run.rep
    rep.head("Case 3c - Outstation sheet typed one way only, Return Trip carries its own km (truck F)")
    run.opening(tr, 60000)
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 3, 373, 30000))
    save(f, out, 60020, 60393)
    rep.note(f"{out['trip_id']} sheet typed by hand: 60,020 -> 60,393 (Tuticorin -> Coimbatore only)")
    ret = f.finish(f.book(tr, "RETURN TRIP", "TIRUPPUR", "MADURAI", 5, 172, 18000, return_of_trip_id=out["id"],
                          empty_km_before=55, empty_km_source="map"))
    run.fill(ret, 60448, 60620, f"{ret['trip_id']} (Return Trip: 60,393 + 55 empty to Tiruppur, then + 172)")
    nxt = f.finish(f.book(tr, "LOCAL", "TUTICORIN", "TUTICORIN", 7, 30, 5000))
    run.fill(nxt, 60620, 60650, f"{nxt['trip_id']} (next trip)")
    data = F.pl(api, tr["truck"]["truck_id"])
    gap = [e for e in data["empties"] if e["truck_id"] == tr["truck"]["truck_id"]]
    rep.note(f"   Empty running counted in Profitability for this truck: {sum(e['km'] for e in gap):,.0f} km "
             f"(the 55 km Coimbatore -> Tiruppur and 145 km Madurai -> home sit between sheets) - see findings.")


def case_4(run, tr):
    """One Outstation trip, two Return Trips (a chain)."""
    api, f, rep = run.api, run.f, run.rep
    rep.head("Case 4 - one Outstation trip, two Return Trips (truck D)")
    run.opening(tr, 40000)
    out = f.finish(f.book(tr, "OUTSTATION", "TUTICORIN", "COIMBATORE", 4, 373, 30000))
    r1 = f.finish(f.book(tr, "RETURN TRIP", "TIRUPPUR", "MADURAI", 6, 172, 18000, return_of_trip_id=out["id"],
                         empty_km_before=55, empty_km_source="map"))
    r2 = f.finish(f.book(tr, "RETURN TRIP", "MADURAI", "TUTICORIN", 7, 145, 12000, return_of_trip_id=r1["id"],
                         empty_km_before=0, empty_km_source="same"))
    run.fill(out, 40020, 40765, f"{out['trip_id']} (journey 373 + 55 + 172 + 0 + 145, already home)")
    run.no_button(r1, f"{r1['trip_id']} (Return 1)")
    run.no_button(r2, f"{r2['trip_id']} (Return 2)")


def case_5(run, tr):
    """Other cases: two trips the same day; a trip with no Approx KM; a brand-new truck."""
    api, f, rep = run.api, run.f, run.rep
    rep.head("Case 5 - other cases (truck G)")
    t0 = f.finish(f.book(tr, "LOCAL", "TUTICORIN", "TUTICORIN", 2, 40, 5000))
    run.refused(t0, f"{t0['trip_id']} (first trip of a brand-new truck)", "no earlier trip sheet")
    save(f, t0, 70000, 70040)
    rep.note(f"{t0['trip_id']} typed by hand: 70,000 -> 70,040")
    a = f.finish(f.book(tr, "LOCAL", "TUTICORIN", "TUTICORIN", 10, 40, 5000))
    b = f.finish(f.book(tr, "LOCAL CFS", "TUTICORIN", "TUTICORIN", 10, 30, 4000))
    run.fill(a, 70040, 70080, f"{a['trip_id']} (1st Local trip on the 10th)")
    run.fill(b, 70080, 70110, f"{b['trip_id']} (2nd trip the SAME day: should start where the 1st ended)")
    c = f.finish(f.book(tr, "SHIFTING", "TUTICORIN", "TUTICORIN", 12, None, 3000, approx_km_source=None))
    run.refused(c, f"{c['trip_id']} (no Approx KM)", "no Approx KM")


def main() -> int:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(F.BACKEND, ".env"))
    import database
    import main as app_main
    from fastapi.testclient import TestClient
    from security import create_access_token
    F.fake_map()
    api = F.Api(TestClient(app_main.app, raise_server_exceptions=True),
                create_access_token(user_id=None, name="Auto Calculate Test", role="Admin", staff_id=None))
    db = database.SessionLocal()
    try:
        tag = "AC" + secrets.token_hex(1).upper()
        rep = F.Report()
        rep.head(f"Auto Calculate test {tag} ({os.getenv('DB_NAME')} on {os.getenv('DB_HOST')})")
        cust, trucks = F.setup(api, db, tag, rep, labels="ABCDEFG")
        f = F.Flow(api, tag, cust)
        run = Run(api, f, rep)
        by = dict(zip("ABCDEFG", trucks))
        for fn, lab in ((case_1, "A"), (case_2, "B"), (case_3, "C"), (case_3b, "E"), (case_3c, "F"), (case_4, "D"), (case_5, "G")):
            try:
                fn(run, by[lab])
            except Exception as ex:
                rep.check(f"{fn.__name__} ran to the end", False, f"{type(ex).__name__}: {str(ex)[:300]}")
        rep.head(f"Result: {rep.ok} passed, {rep.bad} failed")
        rep.note(f"In the ERP: search trips FLOW-{tag}, trucks TN99FT{tag}.")
        out = os.path.join(F.BACKEND, f"autocalc_test_{tag}.txt")
        with open(out, "w", encoding="utf-8") as fh:
            fh.write("\n".join(rep.lines) + "\n")
        print(f"\nReport saved: {out}")
        return 0 if rep.bad == 0 else 1
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
