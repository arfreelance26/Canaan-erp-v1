"""Live updates over /ws: what open pages are told, so that they needn't ask.
The browser's side is frontend/src/lib/realtime.ts and live-refresh.ts."""
import json
import time

import pytest

import websocket_manager as ws


@pytest.fixture()
def told(monkeypatch):
    """What the server would push: [(who or "all", event, payload)]."""
    out = []
    monkeypatch.setattr(ws.manager, "emit_soon", lambda kind, payload=None: out.append(("all", kind, payload or {})))

    async def to_users(ids, kind, payload=None):
        out.append((tuple(ids), kind, payload or {}))
    monkeypatch.setattr(ws.manager, "send_to_users", to_users)
    return out


def soon(found, seconds=3):
    """Pushes from a worker thread are handed to the server's loop: a moment later."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if found():
            return True
        time.sleep(0.02)
    return False


def token(headers):
    return headers["Authorization"].split()[1]


def heard(sock, kind, tries=30):
    """The next event of this kind; others' events in between are passed over."""
    for _ in range(tries):
        event = json.loads(sock.receive_text())
        if event["type"] == kind:
            return event
    raise AssertionError(f"no {kind}")


def test_a_save_reaches_an_open_page(client, api, auth):
    with client.websocket_connect(f"/ws?token={token(auth('Accounts'))}") as sock:
        sock.send_text("ping")
        assert heard(sock, "pong")
        note = api.post("/notes", json={"title": "live", "body": "x"})
        while heard(sock, "data_changed")["payload"]["resource"] != "notes":
            pass                                    # an earlier test's save, told a moment late
    api.delete(f"/notes/{note['id']}", expect=(200, 204))


def test_a_bad_token_is_refused(client):
    from starlette.websockets import WebSocketDisconnect
    with pytest.raises(WebSocketDisconnect) as refused:
        with client.websocket_connect("/ws?token=nonsense") as sock:
            sock.receive_text()
    assert refused.value.code == 1008


def test_the_built_in_admin_is_reached_but_not_listed(client, builtin_admin_headers):
    with client.websocket_connect(f"/ws?token={token(builtin_admin_headers)}") as sock:
        sock.send_text("ping")
        heard(sock, "pong")
        assert ws.manager.is_online(ws.ADMIN_LOGIN) and ws.ADMIN_LOGIN not in ws.manager.online_user_ids()
        ws.emit_to_users([ws.ADMIN_LOGIN], "activity_updated", {})
        assert heard(sock, "activity_updated")


def test_chat_reaches_the_persons_other_screens(api_as, staff, told):
    a, b = api_as("Maintenance"), api_as("Accounts")
    me = staff["Maintenance"].id
    conv = a.post("/chat/conversations/direct", json={"staff_id": staff["Accounts"].id})
    told.clear()
    a.post(f"/chat/conversations/{conv['id']}/messages", json={"content_type": "text", "text": "hello"})
    assert soon(lambda: ((me,), "chat_synced", {}) in told)
    told.clear()
    a.get("/chat/conversations")
    a.post(f"/chat/conversations/{conv['id']}/typing", json={"typing": True})
    a.post("/chat/conversations/99999999/messages", json={"content_type": "text", "text": "x"}, expect=(403, 404))
    time.sleep(0.2)
    assert not [t for t in told if t[1] == "chat_synced"]              # nothing of theirs changed
    # Accounts isn't in the conversation of a payment note, but its page and badge show it.
    told.clear()
    note = a.post(f"/chat/conversations/{conv['id']}/messages", json={"content_type": "payment", "amount": 10, "note": "tea", "text": ""})
    payments = ("all", "data_changed", {"resource": "payment-requests", "path": "/payment-requests"})
    assert soon(lambda: payments in told)
    told.clear()
    b.post(f"/chat/messages/{note['id']}/payment-status", json={"status": "approved"})
    assert soon(lambda: payments in told)


def test_what_the_server_does_by_itself_is_announced(client, told, monkeypatch):
    import audit
    import event_reminder_worker as clock
    audit.record_audit("test.live", detail="secret detail")
    assert soon(lambda: ("all", "audit_updated", {}) in told)           # that something happened, not what

    class Stop(BaseException):
        pass
    turns = iter([None, None])

    def sleep(_):
        if next(turns, Stop) is Stop:
            raise Stop
    now = iter([0, clock.CLOCK_SECONDS - 1, clock.CLOCK_SECONDS])

    class Time:
        time = staticmethod(lambda: next(now))
    Time.sleep = staticmethod(sleep)
    monkeypatch.setattr(clock, "time", Time)
    monkeypatch.setattr(clock, "_tick", lambda: None)
    told.clear()
    with pytest.raises(Stop):
        clock._loop()
    monkeypatch.undo()
    assert soon(lambda: len([t for t in told if t[2].get("resource") == "clock"]) == 1)     # once a quarter hour


def test_the_assistants_questions_dont_reload_everyones_pages(client, auth, told):
    client.post("/ai-chat/turn", headers=auth("Admin"), json={})
    assert not [t for t in told if t[1] == "data_changed"]
