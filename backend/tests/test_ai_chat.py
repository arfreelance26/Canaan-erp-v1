"""The assistant's chat (routers/ai_chat.py). Google is never called."""
import json

import pytest

import models
from ai_chat import connector
from ai_chat.tools import OFF_TOPIC
from ai_fill import gemini
from mcp_server.changes import WRITE_TOOLS
from mcp_server.tools import TOOLS
from world import create_truck, tag

ASK = [{"type": "user_input", "content": [{"type": "text", "text": "How many trips are pending?"}]}]


def stream(*steps, status="completed"):
    """What Google sends: each step in pieces, then how it ended."""
    events = [{"event_type": "interaction.created", "interaction": {"status": "in_progress"}}]
    for i, (step, *deltas) in enumerate(steps):
        events += [{"event_type": "step.start", "index": i, "step": step}, *({"event_type": "step.delta", "index": i, "delta": d} for d in deltas),
                   {"event_type": "step.stop", "index": i}]
    events.append({"event_type": "interaction.completed", "interaction": {"status": status, "usage": {"total_input_tokens": 900, "total_output_tokens": 5}}})
    return [x for e in events for x in (f"event: {e['event_type']}\n".encode(), f"data: {json.dumps(e, ensure_ascii=False)}\n".encode(), b"\n")] + [b"event: done\n", b"data: [DONE]\n"]


THOUGHT = ({"type": "thought"}, {"type": "thought_signature", "signature": "sig"})
ANSWER = stream(THOUGHT, ({"type": "model_output"}, {"type": "text", "text": "**Twelve** "}, {"type": "text", "text": "trips, ₹0 due."}))


class Answer(list):
    closed = False

    def close(self):
        self.closed = True


@pytest.fixture()
def google(monkeypatch):
    def open_(body, timeout):
        open_.asked.append(body)
        open_.sent = Answer(open_.answer)
        return open_.sent
    open_.answer, open_.asked = ANSWER, []
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(gemini, "_open", open_)
    monkeypatch.setattr(gemini, "HOURLY_CHATS", 10_000)
    monkeypatch.setattr(gemini, "daily_chats", lambda: 10_000)
    return open_


def ask(who, **body):
    """The reply's headers and its lines."""
    r = who.client.post("/ai-chat/turn", headers=who.headers, json={"steps": ASK, **body})
    assert r.status_code == 200, r.text
    return r.headers, [json.loads(x) for x in r.text.split("\n") if x]


def last_row(db):
    db.rollback()
    return db.query(models.AiRead).filter(models.AiRead.kind == "chat").order_by(models.AiRead.id.desc()).first()


def test_an_answer_arrives_in_pieces_and_only_its_cost_is_kept(api_as, google, db):
    who = api_as("Yard Supervisor")
    assert who.get("/ai-chat/status") == {"enabled": True, "connector": False}
    headers, said = ask(who, tools=["get_pending_work", "not_a_tool"], pages={"/trips/sheet-collection": "Sheet Collection", "https://elsewhere.example": "x"})
    assert "content-encoding" not in headers          # compressed, it would arrive all at once
    assert said == [{"text": "**Twelve** "}, {"text": "trips, ₹0 due."}, {"steps": [
        {"type": "thought", "signature": "sig"}, {"type": "model_output", "content": [{"type": "text", "text": "**Twelve** trips, ₹0 due."}]}]}]
    sent = google.asked[0]
    assert sent["store"] is False and sent["stream"] is True and "Yard Supervisor" in sent["system_instruction"]
    assert [t["name"] for t in sent["tools"]] == ["get_pending_work", "open_page"]
    assert sent["tools"][1]["parameters"]["properties"]["page"]["enum"] == ["/trips/sheet-collection"]
    row = last_row(db)
    assert (row.status, row.input_tokens, row.source_text, row.said) == ("done", 900, None, None)
    assert google.sent.closed


def test_a_look_up_is_asked_for_then_answered(api_as, google):
    call = {"type": "function_call", "id": "c1", "name": "get_trips", "signature": "s"}
    google.answer = stream(THOUGHT, ({**call, "arguments": {}}, {"type": "arguments_delta", "arguments": '{"limit"'}, {"type": "arguments_delta", "arguments": ": 5}"}),
                           status="requires_action")
    who = api_as("Accounts")
    _, [reply] = ask(who, tools=["get_trips"])
    assert reply["steps"][1] == {**call, "arguments": {"limit": 5}}
    google.answer = ANSWER
    result = {"type": "function_result", "name": "get_trips", "call_id": "c1", "result": [{"type": "text", "text": "[]"}]}
    assert ask(who, steps=[*ASK, *reply["steps"], result])[1][-1]["steps"]
    assert google.asked[-1]["input"][1:3] == reply["steps"]          # its own steps go back untouched


def test_filling_forms_is_offered_only_when_the_page_asks_for_it(api_as, google):
    who = api_as("Commercial Manager")
    ask(who, tools=["fill_booking"])
    ask(who, tools=["get_trips"])
    ask(who, tools=["fill_trip_sheet"])
    [offered], [other], [sheet] = (t["tools"] for t in google.asked)
    assert offered["name"] == "fill_booking" and offered["parameters"]["required"] == ["details"]
    assert other["name"] == "get_trips"
    told = [t["system_instruction"] for t in google.asked]
    assert ["Booking a trip:" in t for t in told] == [True, False, False] and ["Entering a trip sheet:" in t for t in told] == [False, False, True]
    assert all(OFF_TOPIC in t for t in told)
    assert sheet["parameters"]["required"] == ["trip"] and {"start_km", "toll_charges", "diesel"} <= set(sheet["parameters"]["properties"])


def test_what_is_refused(api_as, google, db, monkeypatch):
    who = api_as("Accounts")
    who.post("/ai-chat/turn", json={"steps": [{"type": "system"}]}, expect=422)
    who.post("/ai-chat/turn", json={"steps": [{"type": "user_input", "content": "x" * 150_001}]}, expect=413)
    for broken in (stream(status="failed"), ANSWER[:-5], [b'data: {"event_type": "error", "error": {"code": "gateway_timeout"}}\n'], [b"data: {half"]):
        google.answer = broken
        said = ask(who)[1][-1]
        assert "again" in said["error"] and "form" not in said["error"]
        assert last_row(db).status == "failed"
    assert gemini._slots._value == 3          # none left held
    monkeypatch.setattr(gemini, "daily_chats", lambda: 0)
    who.post("/ai-chat/turn", json={"steps": ASK}, expect=429)
    monkeypatch.setenv("GEMINI_CHAT", "0")
    assert who.get("/ai-chat/status") == {"enabled": False, "connector": False}
    who.post("/ai-chat/turn", json={"steps": ASK}, expect=503)


def test_the_same_refusal_on_both_sides():
    from pathlib import Path
    agent = Path(__file__).parents[2] / "frontend/src/lib/ai/erpAgent.ts"
    assert f'const OFF_TOPIC = "{OFF_TOPIC}";' in agent.read_text()


def test_thinking_is_as_cheap_as_the_model_allows(api_as, google, monkeypatch):
    who = api_as("Accounts")
    for name, level in (("gemini-3.5-flash-lite", "minimal"), ("gemini-3.8-flash", "low")):
        monkeypatch.setenv("GEMINI_MODEL", name)
        ask(who)
        assert google.asked[-1]["generation_config"]["thinking_level"] == level


# ── An Admin's chat: the Claude connector inside the ERP ────────────────────

def use(admin, name, failed=False, **arguments):
    reply = admin.post("/ai-chat/tool", json={"name": name, "arguments": arguments})
    assert reply["failed"] is failed, reply
    return reply


def prepared(admin, action, **parts):
    """As the AI sends it: path and body as JSON text."""
    return use(admin, "prepare_change", action=action, **{k: json.dumps(v) for k, v in parts.items()})


def changes_of(db, change_id):
    db.rollback()
    return db.query(models.McpChange).filter(models.McpChange.public_id == change_id).one()


def test_an_admin_has_the_connectors_tools_and_its_rules(api, google):
    assert api.get("/ai-chat/status") == {"enabled": True, "connector": True}
    ask(api, connector=True, tools=["get_trips"], pages={"/trips/assign": "Assign Trips"})
    sent = google.asked[0]
    assert {t["name"] for t in sent["tools"]} == {*TOOLS, *WRITE_TOOLS, "fill_booking"} - {"apply_change"}
    assert OFF_TOPIC in sent["system_instruction"] and "virtual admin" in sent["system_instruction"]
    assert "apply_change" not in json.dumps(sent) and "open_page" not in json.dumps(sent)
    assert len(json.dumps(sent["tools"], ensure_ascii=False)) < 23_000          # every request pays for these
    ask(api, connector=True)
    assert google.asked[1]["tools"] == sent["tools"]


@pytest.mark.parametrize("role", ["Commercial Manager", "Accounts", "Yard Supervisor", "Trip Sheet Register"])
def test_nobody_else_gets_them(api_as, google, role):
    who = api_as(role)
    ask(who, connector=True, tools=["get_trips"])
    assert [t["name"] for t in google.asked[0]["tools"]] == ["get_trips"]
    who.post("/ai-chat/tool", json={"name": "company_snapshot"}, expect=403)
    who.post("/ai-chat/changes/" + "0" * 16 + "/save", expect=403)


def test_an_admin_no_longer_one_loses_them_at_once(client, app, db, google):
    from conftest import headers_for
    from mcp_helpers import new_admin
    person = new_admin(db)
    headers = headers_for(person)
    call = lambda: client.post("/ai-chat/tool", headers=headers, json={"name": "company_snapshot"}).status_code
    assert call() == 200
    person.software_designation = "Accounts"
    db.commit()
    assert call() == 403


def test_reading_is_brief_and_says_what_is_wrong(api, google, world):
    for _ in range(3):
        create_truck(api)
    reply = use(api, "list_trucks")
    said = json.loads(reply["text"])
    assert {"columns", "rows"} == set(said["rows"]) and len(said["rows"]["rows"]) == reply["rows"] == said["page"]["returned"] <= connector.USUAL_ROWS
    assert len(use(api, "describe_action", action="POST /trips")["text"]) < 6_000
    assert "date_from" in use(api, "trip_profit", failed=True)["text"]
    assert use(api, "no_such_tool", failed=True)
    assert "body" in use(api, "prepare_change", failed=True, action="POST /vendors", body="{not json")["text"]


def test_nothing_is_saved_until_the_admin_presses_save(api, google, db):
    name = f"Vendor {tag()}"
    reply = prepared(api, "POST /vendors", body={"name": name})
    card = reply["change"]
    assert {"field": "name", "to": name} in card["changes"]
    told = json.loads(reply["text"])
    assert told["saved"] is False and "changes" not in told and "change_id" not in told and "next" not in told
    count = lambda: (db.rollback(), db.query(models.Vendor).filter(models.Vendor.name == name).count())[1]
    assert count() == 0
    # The AI has no way to save, even if it asks.
    assert use(api, "apply_change", failed=True, change_id=card["change_id"]) and count() == 0
    done = api.post(f"/ai-chat/changes/{card['change_id']}/save")
    assert done["saved"] is True and count() == 1
    again = api.post(f"/ai-chat/changes/{card['change_id']}/save", expect=409)
    assert "already saved" in again["detail"] and count() == 1
    assert changes_of(db, card["change_id"]).status == "saved"
    api.post("/ai-chat/changes/nonsense/save", expect=404)


def test_a_new_trip_is_booked_on_its_form(api, google):
    for action in ("POST /trips", " POST  /trips "):
        reply = use(api, "prepare_change", failed=True, action=action, body="{}")
        assert "fill_booking" in reply["text"] and "change" not in reply
    assert "Reload" in use(api, "fill_booking", failed=True, details="x")["text"]
    ask(api, connector=True)
    assert "Booking a trip:" in google.asked[0]["system_instruction"]


def test_editing_and_deleting(api, google, db):
    truck = create_truck(api)
    path = {"truck_id": truck["id"]}
    card = prepared(api, "PUT /trucks/{truck_id}", path=path, body={"model_name": "CHAT 1"})["change"]
    [row] = card["changes"]
    assert row["field"] == "model_name" and row["from"] == "Signa 4825" and row["to"] == "CHAT 1" and "from" in row
    api.post(f"/ai-chat/changes/{card['change_id']}/save")
    assert api.get(f"/trucks/{truck['id']}")["model_name"] == "CHAT 1"
    vendor = api.post("/vendors", json={"name": f"Vendor {tag()}"})
    card = prepared(api, "DELETE /vendors/{vendor_id}", path={"vendor_id": vendor["id"]})["change"]
    assert vendor["id"] in {v["id"] for v in api.get("/vendors")}
    api.post(f"/ai-chat/changes/{card['change_id']}/save")
    assert vendor["id"] not in {v["id"] for v in api.get("/vendors")}


def test_a_prepared_change_is_only_its_own_admins(api, client, google, db):
    from conftest import headers_for
    from mcp_helpers import new_admin
    card = prepared(api, "POST /vendors", body={"name": f"Vendor {tag()}"})["change"]
    other = client.post(f"/ai-chat/changes/{card['change_id']}/save", headers=headers_for(new_admin(db)))
    assert other.status_code == 409 and "no such" in other.json()["detail"]
    assert changes_of(db, card["change_id"]).status == "prepared"


def test_photos_go_along_but_not_everything(api, google):
    picture = lambda **changes: [{"type": "user_input", "content": [{"type": "text", "text": "Read it"}, {"type": "image", "mime_type": "image/jpeg", "data": "A" * 400_000, **changes}]}]
    ask(api, connector=True, steps=picture())
    assert google.asked[0]["input"] == picture()
    for wrong in ({"mime_type": "image/svg+xml"}, {"data": "A" * 3_000_001}, {"data": None}):
        api.post("/ai-chat/turn", json={"steps": picture(**wrong), "connector": True}, expect=422)
