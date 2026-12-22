"""2026-12-21: Trip Sheet Register has Truck's Adblue History - its View History
and Enter Log, and the page's View report - like Truck's Fuel History."""
from datetime import date

from world import create_truck


def test_trip_sheet_register_can_enter_and_view_adblue_logs(api, api_as):
    t = create_truck(api)
    tsr = api_as("Trip Sheet Register")
    log = tsr.post("/maintenance/adblue-logs", json={"truck_id": t["id"], "date": date.today().isoformat(),
                                                    "odometer": 1000, "litres": 20, "price_per_litre": 80, "total_cost": 1600}, expect=201)
    assert any(r["id"] == log["id"] for r in tsr.get(f"/maintenance/adblue-logs?truck_id={t['id']}"))
    tsr.get("/maintenance/adblue-stats/all")
    tsr.get("/maintenance/driver-adblue-fills")
    tsr.get("/exports/resource-report/preview", params={"kind": "adblue"})
    tsr.put(f"/maintenance/adblue-logs/{log['id']}", json={"litres": 5}, expect=403)   # edits stay Admin (or a request)
