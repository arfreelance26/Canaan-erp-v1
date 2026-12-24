"""Claude connector: the messages, and that each answer equals the ERP's own."""
import json
import re

import pytest

import models
from mcp_helpers import Claude, new_admin
from mcp_server import protocol, shaping
from mcp_server.changes import WRITE_TOOLS
from mcp_server.tools import TOOLS

YEAR = {"date_from": "2026-01-01", "date_to": "2026-12-31"}
RANGE = "from_date=2026-01-01&to_date=2026-12-31"


@pytest.fixture(scope="module")
def claude(client, app):
    from database import SessionLocal
    with SessionLocal() as s:
        return Claude(client).connect(new_admin(s).username)


# ── Messages ────────────────────────────────────────────────────────────────

def test_a_client_that_opens_with_initialize(claude):
    for asked, answered in (("2025-06-18", "2025-06-18"), ("2025-11-25", "2025-11-25"), ("2024-11-05", "2025-11-25")):
        r = claude.rpc("initialize", {"protocolVersion": asked, "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}).json()["result"]
        assert r["protocolVersion"] == answered and r["capabilities"] == {"tools": {}} and r["instructions"]
    note = claude.rpc("notifications/initialized", request_id=None)
    assert note.status_code == 202 and note.content == b""
    assert claude.rpc("ping").json()["result"] == {}
    assert claude.rpc("resources/list").json()["error"]["code"] == -32601


def test_a_client_that_sends_the_version_each_time(claude):
    found = claude.modern("server/discover").json()["result"]
    assert "2026-07-28" in found["supportedVersions"] and found["resultType"] == "complete"
    listed = claude.modern("tools/list").json()["result"]
    assert [t["name"] for t in listed["tools"]] == [*TOOLS, *WRITE_TOOLS] and listed["ttlMs"] and listed["cacheScope"] == "private"
    called = claude.modern("tools/call", {"name": "list_trucks", "arguments": {"limit": 1}})
    assert called.status_code == 200 and called.json()["result"]["isError"] is False
    assert claude.modern("tools/call", {"name": "list_trucks", "arguments": {}}, {"Mcp-Name": "=?base64?bGlzdF90cnVja3M=?="}).status_code == 200
    missing = claude.modern("prompts/list")
    assert missing.status_code == 404 and missing.json()["error"]["code"] == -32601


@pytest.mark.parametrize("headers, code", [
    ({"Mcp-Method": "tools/call"}, -32020), ({"MCP-Protocol-Version": "2025-11-25"}, -32020)])
def test_headers_must_match_the_message(claude, headers, code):
    res = claude.modern("tools/list", headers=headers)
    assert res.status_code == 400 and res.json()["error"]["code"] == code


def test_the_tool_name_header_must_match(claude):
    res = claude.modern("tools/call", {"name": "list_trucks", "arguments": {}}, {"Mcp-Name": "list_staff"})
    assert res.status_code == 400 and res.json()["error"]["code"] == -32020


def test_unknown_versions_and_missing_details(claude):
    res = claude.rpc("tools/list", headers={"MCP-Protocol-Version": "2030-01-01"})
    assert res.status_code == 400 and res.json()["error"]["code"] == -32022 and res.json()["error"]["data"]["supported"]
    res = claude.rpc("tools/list", headers={"MCP-Protocol-Version": "2026-07-28"})
    assert res.status_code == 400 and res.json()["error"]["code"] == -32602


@pytest.mark.parametrize("body", [b"", b"{", b"[]", b'"x"', b'{"jsonrpc":"2.0","id":1}', b'{"jsonrpc":"2.0","id":true,"method":"ping"}',
                                  b'{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}', b"[" * 50_000])
def test_malformed_messages(claude, body):
    res = claude.http.post("/mcp", content=body, headers={"Authorization": f"Bearer {claude.access}"})
    assert res.status_code == 400 and "error" in res.json()


def test_origin_and_size(claude, monkeypatch):
    assert claude.rpc("ping", headers={"Origin": "https://evil.example"}).status_code == 403
    assert claude.rpc("ping", headers={"Origin": "https://claude.ai"}).status_code == 200
    assert claude.http.post("/mcp", content=b" " * 70_000, headers={"Authorization": f"Bearer {claude.access}"}).status_code == 413


# ── The catalogue ───────────────────────────────────────────────────────────

def test_every_tool_is_described_and_only_one_saves(claude):
    for t in claude.rpc("tools/list").json()["result"]["tools"]:
        assert re.fullmatch(r"[a-z_]{1,64}", t["name"]) and len(t["description"]) > 25 and t["title"]
        saves = t["name"] == "apply_change"           # the only one that touches the ERP
        assert t["annotations"]["readOnlyHint"] is not saves and t["annotations"]["destructiveHint"] is saves
        schema = t["inputSchema"]
        assert schema["type"] == "object" and schema["additionalProperties"] is False
        assert '"null"' not in json.dumps(schema)


SAMPLES = {
    "search_trips": YEAR, "trip_totals": YEAR, "trip_profit": YEAR, "truck_profit": YEAR, "journey_profit": YEAR,
    "customer_profit": {**YEAR, "include_routes": True}, "fuel_report": {**YEAR, "include_fills": True},
    "maintenance_report": {**YEAR, "include_records": True}, "attendance_report": {**YEAR, "category": "driver", "include_days": True},
    "approvals": {"kind": "edit"},
}
NO_ARGS = set(TOOLS) - set(SAMPLES) - {"get_trip", "driver_pay", "customer_routes", "suggest_driver"}


@pytest.mark.parametrize("name", sorted([*SAMPLES, *NO_ARGS]))
def test_each_tool_answers_within_the_limit(claude, world, name):
    res = claude.rpc("tools/call", {"name": name, "arguments": SAMPLES.get(name, {})}).json()["result"]
    assert res["isError"] is False, res["content"][0]["text"]
    assert len(res["content"][0]["text"]) <= 50_000


@pytest.mark.parametrize("kind", ["leave", "edit", "deletion", "maintenance", "pending", "flagged", "verified"])
def test_every_approval_kind_answers(claude, api, kind):
    rep = api.get(f"/exports/approvals-report/preview?kind={kind}")["report"]
    got = claude.tool("approvals", kind=kind, limit=1)
    assert got["page"]["total_rows"] == sum(len(g["rows"]) for g in rep["groups"]) and got["statuses"] == rep["statuses"]


def test_tools_about_one_record(claude, api, world):
    trip = claude.tool("get_trip", trip_id=world.trip["trip_id"])
    page = api.get(f"/exports/trip-overview?trip={world.trip['trip_id']}&api_km=false")
    assert trip["trip"] == page["trip"] and trip["pl"] == page["pl"] and trip["invoice"] == page["invoice"]
    pay = claude.tool("driver_pay", driver_id=world.driver["driver_id"], **YEAR)
    page = api.get(f"/finance/compensation/salary-statement?driver_id={world.driver['driver_id']}&{RANGE}")
    assert pay["net_payable"] == page["net_payable"] and "rows" not in pay["parts"][0]
    routes = claude.tool("customer_routes", customer_id=world.customer["id"])
    assert len(routes["destinations"]) == len(api.get(f"/customers/{world.customer['id']}/destinations"))


# ── The figures ─────────────────────────────────────────────────────────────

def _all_rows(claude, name, **args):
    rows, offset = [], 0
    while offset is not None:
        got = claude.tool(name, offset=offset, limit=100, **args)
        assert got["page"]["returned"] == len(got["rows"])
        rows += got["rows"]
        offset = got["page"]["next_offset"]
    assert len(rows) == got["page"]["total_rows"]
    return rows, got


def test_trip_figures_equal_the_trip_report(claude, api, world):
    rep = api.get(f"/exports/trip-report/preview?{RANGE}")["report"]
    rows, got = _all_rows(claude, "search_trips", **YEAR)
    assert got["totals"] == rep["totals"] and len(rows) == rep["totals"]["trips"]
    assert len({r["trip_id"] for r in rows}) == len(rows), "a page repeated or skipped a trip"
    assert round(sum(r["hire"] or 0 for r in rows if r["stage"] != "Cancelled"), 2) == pytest.approx(rep["totals"]["hire"])
    left, _ = _all_rows(claude, "search_trips", only_uninvoiced=True, **YEAR)
    assert len(left) == rep["totals"]["to_invoice"]
    customers, got = _all_rows(claude, "trip_totals", **YEAR)
    assert sum(c["trips"] for c in customers) == rep["totals"]["counted"]
    assert sum(c["trips"] for c in got["by_category"]) == rep["totals"]["trips"]


@pytest.mark.parametrize("mode", ["Advanced", "Basic", "Manual"])
def test_profit_equals_profitability(claude, api, world, mode):
    page = api.get(f"/pl-summary/computed?start_date=2026-01-01&end_date=2026-12-31&mode={mode}")
    rows, got = _all_rows(claude, "trip_profit", mode=mode, **YEAR)
    assert got["totals"] == page["trip_totals"]
    assert {r["trip_code"]: r["money_final_profit"] for r in rows} == {t["trip_code"]: t["money"]["final_profit"] for t in page["trips"]}
    trucks, got = _all_rows(claude, "truck_profit", mode=mode, **YEAR)
    assert got["totals"] == page["truck_totals"]
    assert {t["truck_id"]: t["money_net"] for t in trucks} == {t["truck_id"]: t["money"]["net"] for t in page["trucks"]}
    j = api.get(f"/pl-summary/journeys?start_date=2026-01-01&end_date=2026-12-31&mode={mode}")
    rows, got = _all_rows(claude, "journey_profit", mode=mode, **YEAR)
    assert got["totals"]["final"] == j["totals"]["final"] and len(rows) == len(j["journeys"])


def test_profit_order_puts_unknown_last(claude, world):
    for sort, reverse in (("lowest_profit", False), ("highest_profit", True)):
        rows, _ = _all_rows(claude, "trip_profit", sort=sort, **YEAR)
        values = [r["money_final_profit"] for r in rows]
        known = [v for v in values if v is not None]
        assert known == sorted(known, reverse=reverse) and values[:len(known)] == known


def test_customer_profit_equals_the_page(claude, api, world):
    page = api.get("/trips/customer-profitability?date_from=2026-01-01&date_to=2026-12-31")
    rows, _ = _all_rows(claude, "customer_profit", **YEAR)
    assert [(r["customer_name"], r["total_profit"], r["truck_cost"]) for r in rows] == \
           [(c["customer_name"], c["total_profit"], c["truck_cost"]["Advanced"]) for c in page]


@pytest.mark.parametrize("name, path, args", [
    ("fuel_report", "fuel-report", {}), ("maintenance_report", "maintenance-report", {}),
    ("attendance_report", "attendance-report", {"category": "driver"}), ("attendance_report", "attendance-report", {"category": "staff"})])
def test_report_totals_equal_the_reports(claude, api, world, name, path, args):
    extra = "".join(f"&{k}={v}" for k, v in args.items())
    rep = api.get(f"/exports/{path}/preview?{RANGE}{extra}")["report"]
    rows, got = _all_rows(claude, name, **YEAR, **args)
    assert got["totals"] == rep["totals"] and len(rows) == len(rep.get("trucks") or rep.get("people"))


@pytest.mark.parametrize("name, path", [("list_trucks", "/trucks"), ("list_drivers", "/drivers"), ("list_staff", "/staff"), ("list_customers", "/customers"),
                                        ("list_vendors", "/vendors"), ("tyres", "/tyre-inventory"), ("truck_documents", "/maintenance/compliance"),
                                        ("missing_proofs", "/documents/missing"), ("maintenance_jobs", "/maintenance-jobs"), ("loans", "/finance/emi")])
def test_lists_are_complete(claude, api, world, name, path):
    rows, _ = _all_rows(claude, name)
    assert len(rows) == len(api.get(path))


def test_party_halt_and_expiry(claude, api, world):
    page = api.get("/party-halt")
    rows, got = _all_rows(claude, "party_halt")
    assert got["overall_totals"] == page["totals"] and len(rows) == len(page["rows"])
    unpaid, _ = _all_rows(claude, "party_halt", status="Not billed")
    assert len(unpaid) == sum(r["status"] == "Not billed" for r in page["rows"])
    items = api.get("/notifications/document-expiry")["items"]
    assert claude.tool("expiring_documents")["page"]["total_rows"] == len(items)


# ── Privacy and mistakes ────────────────────────────────────────────────────

def _keys(value):
    if isinstance(value, dict):
        for k, v in value.items():
            yield k
            yield from _keys(v)
    elif isinstance(value, list):
        for v in value:
            yield from _keys(v)


def test_no_personal_or_bank_details(claude, db, world):
    driver = db.query(models.Driver).filter(models.Driver.driver_id == world.driver["driver_id"]).first()
    before = (driver.aadhaar_number, driver.pan_number, driver.account_number, driver.contact_number, driver.address)
    secrets_ = ("987654321098", "QQQPQ9999Q", "55500011122233", "9333300000", "77 Hidden Street")
    driver.aadhaar_number, driver.pan_number, driver.account_number, driver.contact_number, driver.address = secrets_
    db.commit()
    try:
        texts = [json.dumps(claude.tool(n, **SAMPLES.get(n, {}))) for n in [*SAMPLES, *NO_ARGS]]
        texts += [json.dumps(claude.tool("get_trip", trip_id=world.trip["trip_id"])),
                  json.dumps(claude.tool("list_drivers", search=driver.driver_id)),
                  json.dumps(claude.tool("driver_pay", driver_id=driver.driver_id, include_rows=True, **YEAR))]
        texts.append(json.dumps(claude.tool("suggest_driver", scheduled_date="2026-12-01", container_specification="20 FT CONTAINER", branch=world.branch["name"])))
        for text in texts:
            assert not any(s in text for s in secrets_)
            assert not [k for k in _keys(json.loads(text)) if shaping.private(k)]
    finally:
        driver.aadhaar_number, driver.pan_number, driver.account_number, driver.contact_number, driver.address = before
        db.commit()


@pytest.mark.parametrize("name, args, says", [
    ("search_trips", {}, "give a period"), ("search_trips", {"date_from": "2026-01-01"}, "both date_from"),
    ("search_trips", {"date_from": "2026-02-01", "date_to": "2026-01-01"}, "after"),
    ("trip_profit", {"date_from": "2020-01-01", "date_to": "2026-01-01"}, "one year"), ("trip_profit", {}, "date_from"),
    ("search_trips", {**YEAR, "stage": "Done"}, "must be one of"), ("search_trips", {**YEAR, "category": "X"}, "must be one of"),
    ("list_trucks", {"limit": 5000}, "limit"), ("list_trucks", {"made_up": 1}, "made_up"), ("list_trucks", [], "arguments"),
    ("get_trip", {"trip_id": "TRP-NOPE"}, "TRP-NOPE was found"), ("driver_pay", {"driver_id": "NOPE", **YEAR}, "Driver not found")])
def test_mistakes_are_explained(claude, name, args, says):
    res = claude.rpc("tools/call", {"name": name, "arguments": args}).json()["result"]
    assert res["isError"] is True and says in res["content"][0]["text"]


def test_an_unknown_tool(claude):
    assert claude.rpc("tools/call", {"name": "delete_everything", "arguments": {}}).json()["error"]["code"] == -32602


def test_a_crash_says_nothing_about_the_inside(claude, monkeypatch):
    from mcp_server.erp import Erp

    async def broken(self, *_):
        raise RuntimeError("SELECT secret FROM staff")
    monkeypatch.setattr(Erp, "_call", broken)
    assert "SELECT" not in claude.tool("list_trucks", failed=True)


def test_a_slow_answer_is_given_up(claude, monkeypatch):
    import asyncio
    from mcp_server import config
    from mcp_server.erp import Erp

    async def slow(self, *_):
        await asyncio.sleep(5)
    monkeypatch.setattr(Erp, "_call", slow)
    monkeypatch.setattr(config, "TOOL_TIMEOUT_SECONDS", 0.05)
    assert "too long" in claude.tool("list_trucks", failed=True)


def test_long_pages_are_shortened_openly():
    rows = [{"n": i, "text": "x" * 1000} for i in range(100)]
    text = shaping.to_text({"page": {"total_rows": 300, "offset": 100, "returned": 100, "next_offset": 200}, "rows": rows})
    got = json.loads(text)
    assert len(text) <= 50_000 and got["page"]["returned"] == len(got["rows"]) < 100
    assert got["page"]["next_offset"] == 100 + len(got["rows"])
    with pytest.raises(shaping.TooLarge):
        shaping.to_text({"rows": ["x" * 60_000]})


def test_nothing_is_written_and_calls_are_audited(claude, db, world, monkeypatch):
    """A question leaves only its audit rows: no broadcast, no Activity Log entry."""
    import activity_tracker
    import main
    seen = []
    monkeypatch.setattr(activity_tracker, "record_request", lambda *a, **k: seen.append(a))
    monkeypatch.setattr(main.ws_manager, "emit_soon", lambda *a, **k: seen.append(a))
    claude.tool("list_trucks", search="audit-me")
    assert seen == []
    db.rollback()
    row = db.query(models.AuditLog).filter(models.AuditLog.event == "mcp.tool").order_by(models.AuditLog.id.desc()).first()
    assert row.resource == "list_trucks" and "audit-me" in row.detail and row.actor_role == "Admin" and row.outcome == "success"


def test_instructions_name_real_tools():
    assert {"search_trips", "trip_totals"} <= set(TOOLS)
    assert "search_trips" in protocol.INSTRUCTIONS
