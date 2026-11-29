"""Two server-side parts of the 2026-11-29 performance pass:

- API replies are gzipped for browsers that accept it (the trip list is
  ~2.6 MB of JSON, ~5% of that compressed); stored files are not.
- Background pings (/activity, /usage) are not broadcast as "data_changed":
  no page shows them live, and each broadcast made every open page refetch.
"""


def test_json_replies_are_gzipped(client, auth):
    res = client.get("/trucks", headers={**auth("Admin"), "Accept-Encoding": "gzip"})
    assert res.status_code == 200
    if len(res.content) >= 2048:        # below that it isn't worth compressing
        assert res.headers.get("content-encoding") == "gzip"
    assert isinstance(res.json(), list)  # and it still reads as JSON


def test_without_gzip_the_reply_is_plain(plain_client, auth):
    res = plain_client.get("/trucks", headers={**auth("Admin"), "Accept-Encoding": "identity"})
    assert res.status_code == 200
    assert "content-encoding" not in res.headers
    assert isinstance(res.json(), list)


def test_stored_files_are_not_gzipped(plain_client, auth):
    res = plain_client.get("/files/truck/0/photo", headers={**auth("Admin"), "Accept-Encoding": "gzip"})
    assert "content-encoding" not in res.headers


def test_background_pings_are_not_broadcast(api, monkeypatch):
    import main
    sent = []
    monkeypatch.setattr(main.ws_manager, "emit_soon", lambda kind, payload=None: sent.append((kind, payload)))
    api.post("/activity/batch", json={"events": [{"kind": "view", "route": "/trips/history"}]})
    api.post("/usage/heartbeat", json={"module": "Dashboard", "active_seconds": 5, "idle_seconds": 0})
    assert not [p for k, p in sent if k == "data_changed" and p and p.get("resource") in ("activity", "usage")]
    # A real change still is.
    note = api.post("/notes", json={"title": "perf pass", "body": "x"})
    assert ("data_changed", {"resource": "notes", "path": "/notes"}) in sent
    api.delete(f"/notes/{note['id']}", expect=(200, 204))
