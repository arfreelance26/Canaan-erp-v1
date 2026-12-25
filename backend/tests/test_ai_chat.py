"""The assistant's chat (routers/ai_chat.py). Google is never called."""
import pytest

import models
from ai_fill import gemini

ASK = [{"type": "user_input", "content": [{"type": "text", "text": "How many trips are pending?"}]}]


@pytest.fixture()
def google(monkeypatch):
    asked = []

    def post(body, timeout):
        asked.append(body)
        return post.answer
    post.answer = {"status": "completed", "steps": [{"type": "model_output", "content": [{"type": "text", "text": "Twelve."}]}],
                   "usage": {"total_input_tokens": 900, "total_output_tokens": 5}}
    post.asked = asked
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setattr(gemini, "_post", post)
    monkeypatch.setattr(gemini, "HOURLY_CHATS", 10_000)
    monkeypatch.setattr(gemini, "daily_chats", lambda: 10_000)
    return post


def test_a_question_is_answered_and_only_its_cost_is_kept(api_as, google, db):
    who = api_as("Yard Supervisor")
    assert who.get("/ai-chat/status") == {"enabled": True}
    r = who.post("/ai-chat/turn", json={"steps": ASK, "tools": ["get_pending_work", "not_a_tool"],
                                        "pages": {"/trips/sheet-collection": "Sheet Collection", "https://elsewhere.example": "x"}})
    assert r["steps"][0]["content"][0]["text"] == "Twelve."
    sent = google.asked[0]
    assert sent["store"] is False and "Yard Supervisor" in sent["system_instruction"]
    assert [t["name"] for t in sent["tools"]] == ["get_pending_work", "open_page"]
    assert sent["tools"][1]["parameters"]["properties"]["page"]["enum"] == ["/trips/sheet-collection"]
    row = db.query(models.AiRead).filter(models.AiRead.kind == "chat").order_by(models.AiRead.id.desc()).first()
    assert (row.status, row.input_tokens, row.source_text, row.said) == ("done", 900, None, None)


def test_a_look_up_is_asked_for_then_answered(api_as, google):
    call = {"type": "function_call", "id": "c1", "name": "get_pending_work", "arguments": {}, "signature": "s"}
    google.answer = {"status": "requires_action", "steps": [call]}
    who = api_as("Accounts")
    assert who.post("/ai-chat/turn", json={"steps": ASK, "tools": ["get_pending_work"]})["steps"] == [call]
    result = {"type": "function_result", "name": "get_pending_work", "call_id": "c1", "result": [{"type": "text", "text": "{}"}]}
    who.post("/ai-chat/turn", json={"steps": [*ASK, call, result], "tools": []})
    assert google.asked[-1]["input"][1] == call          # its own steps go back untouched


def test_what_is_refused(api_as, google, monkeypatch):
    who = api_as("Accounts")
    who.post("/ai-chat/turn", json={"steps": [{"type": "system"}]}, expect=422)
    who.post("/ai-chat/turn", json={"steps": [{"type": "user_input", "content": "x" * 400_001}]}, expect=413)
    google.answer = {"status": "failed", "steps": []}
    assert "form" not in who.post("/ai-chat/turn", json={"steps": ASK}, expect=502)["detail"]
    monkeypatch.setattr(gemini, "daily_chats", lambda: 0)
    who.post("/ai-chat/turn", json={"steps": ASK}, expect=429)
    monkeypatch.setenv("GEMINI_CHAT", "0")
    assert who.get("/ai-chat/status") == {"enabled": False}
    who.post("/ai-chat/turn", json={"steps": ASK}, expect=503)
