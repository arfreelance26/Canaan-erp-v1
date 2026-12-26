"""The assistant's chat (routers/ai_chat.py). Google is never called."""
import json

import pytest

import models
from ai_fill import gemini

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
    assert who.get("/ai-chat/status") == {"enabled": True}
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
    assert sheet["parameters"]["required"] == ["trip"] and {"start_km", "toll_charges", "diesel"} <= set(sheet["parameters"]["properties"])


def test_what_is_refused(api_as, google, db, monkeypatch):
    who = api_as("Accounts")
    who.post("/ai-chat/turn", json={"steps": [{"type": "system"}]}, expect=422)
    who.post("/ai-chat/turn", json={"steps": [{"type": "user_input", "content": "x" * 400_001}]}, expect=413)
    for broken in (stream(status="failed"), ANSWER[:-5], [b'data: {"event_type": "error", "error": {"code": "gateway_timeout"}}\n'], [b"data: {half"]):
        google.answer = broken
        said = ask(who)[1][-1]
        assert "again" in said["error"] and "form" not in said["error"]
        assert last_row(db).status == "failed"
    assert gemini._slots._value == 3          # none left held
    monkeypatch.setattr(gemini, "daily_chats", lambda: 0)
    who.post("/ai-chat/turn", json={"steps": ASK}, expect=429)
    monkeypatch.setenv("GEMINI_CHAT", "0")
    assert who.get("/ai-chat/status") == {"enabled": False}
    who.post("/ai-chat/turn", json={"steps": ASK}, expect=503)
