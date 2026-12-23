"""Claude connector: who can connect, and everything that ends a connection."""
from datetime import timedelta

import pytest

import models
from mcp_helpers import BASE, CLAUDE, PASSWORD, Claude, new_admin
from mcp_server import grants


@pytest.fixture()
def admin(db):
    return new_admin(db)


def _change(db, person, **values):
    db.query(models.Staff).filter(models.Staff.id == person.id).update(values)
    db.commit()


def _grant(db, person):
    db.expire_all()
    db.rollback()
    return db.query(models.McpGrant).filter(models.McpGrant.staff_id == person.id).order_by(models.McpGrant.id.desc()).first()


# ── Switch and discovery ────────────────────────────────────────────────────

@pytest.mark.parametrize("env", [{"MCP_ENABLED": "0"}, {"MCP_PUBLIC_URL": ""}, {"MCP_PUBLIC_URL": "https://x.test/path"},
                                 {"MCP_PUBLIC_URL": "ftp://x.test"}])
def test_everything_is_off_unless_switched_on_properly(plain_client, monkeypatch, env):
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    for method, path in (("GET", "/.well-known/oauth-protected-resource"), ("GET", "/.well-known/oauth-authorization-server"),
                         ("GET", "/oauth/authorize"), ("POST", "/oauth/register"), ("POST", "/oauth/token"), ("POST", "/mcp")):
        assert plain_client.request(method, path).status_code == 404, path


def test_plain_http_is_refused_in_production(monkeypatch):
    from mcp_server import config
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setenv("MCP_PUBLIC_URL", "http://erp.example.com")
    assert not config.enabled()


def test_discovery_leads_from_the_401_to_the_sign_in(client):
    res = client.post("/mcp", json={})
    assert res.status_code == 401
    assert f'resource_metadata="{BASE}/.well-known/oauth-protected-resource/mcp"' in res.headers["www-authenticate"]
    for path in ("/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"):
        info = client.get(path).json()
        assert info["resource"] == f"{BASE}/mcp" and info["authorization_servers"] == [BASE]
    server = client.get("/.well-known/oauth-authorization-server").json()
    assert server["issuer"] == BASE and server["code_challenge_methods_supported"] == ["S256"]


def test_get_and_delete_are_not_offered(client):
    assert client.get("/mcp").status_code == 405 and client.delete("/mcp").status_code == 405


# ── Registration ────────────────────────────────────────────────────────────

@pytest.mark.parametrize("uri", [
    "https://evil.example/api/mcp/auth_callback", "https://claude.ai.evil.example/api/mcp/auth_callback",
    "https://claude.ai/other", "http://claude.ai/api/mcp/auth_callback", "http://localhost.evil.example/callback",
    "http://localhost:80@evil.example/callback", "http://user@localhost/callback", "https://localhost/callback",
    "http://localhost:1/callback?x=1", "http://localhost:99999/callback", "http://localhost:1/a/b/callback", "http://localhost:1/other", "javascript:alert(1)", 5, ""])
def test_only_claudes_own_addresses_can_register(client, uri):
    assert client.post("/oauth/register", json={"redirect_uris": [uri]}).status_code == 400


@pytest.mark.parametrize("body", [b"[]", b"x", b"{}", b'{"redirect_uris": []}', b'{"redirect_uris": "x"}'])
def test_bad_registrations_are_refused(client, body):
    assert client.post("/oauth/register", content=body).status_code == 400


def test_a_huge_body_is_refused(client):
    assert client.post("/oauth/register", content=b"x" * 70_000).status_code == 413


def test_the_apps_name_is_shown_as_text(client):
    app = Claude(client)
    res = client.post("/oauth/register", json={"client_name": "<script>alert(1)</script>", "redirect_uris": [CLAUDE]})
    app.client_id = res.json()["client_id"]
    page = client.get("/oauth/authorize", params=app.request(state='"><script>x</script>'))
    assert page.status_code == 200 and "<script" not in page.text and "&lt;script&gt;" in page.text
    assert "frame-ancestors 'none'" in page.headers["content-security-policy"] and page.headers["x-frame-options"] == "DENY"


# ── The sign-in page ────────────────────────────────────────────────────────

def test_an_unknown_app_or_address_is_never_redirected(client):
    app = Claude(client).register()
    changed = app.client_id[:-1] + ("0" if app.client_id[-1] != "0" else "1")
    for wrong in ({"client_id": changed}, {"client_id": "é.é"}, {"client_id": None}, {"redirect_uri": "https://evil.example/cb"}, {"redirect_uri": None}):
        res = client.get("/oauth/authorize", params=app.request(**wrong), follow_redirects=False)
        assert res.status_code == 400 and "location" not in res.headers, wrong


@pytest.mark.parametrize("wrong, error", [
    ({"response_type": "token"}, "unsupported_response_type"), ({"code_challenge": None}, "invalid_request"),
    ({"code_challenge_method": "plain"}, "invalid_request"), ({"resource": "https://other.test/mcp"}, "invalid_target")])
def test_other_bad_requests_go_back_to_claude(client, wrong, error):
    app = Claude(client).register()
    res = client.get("/oauth/authorize", params=app.request(**wrong), follow_redirects=False)
    assert res.status_code == 303 and f"error={error}" in res.headers["location"] and "iss=" in res.headers["location"]


def test_cancel_goes_back_without_a_code(client, admin):
    app = Claude(client).register()
    where = app.sign_in(admin.username, decision="deny").headers["location"]
    assert "error=access_denied" in where and "code=" not in where


def test_claude_code_on_this_computer_may_use_any_port(client, admin):
    app = Claude(client, "http://localhost:51000/callback").register()
    app.redirect = "http://localhost:52999/other/callback"
    assert client.get("/oauth/authorize", params=app.request()).status_code == 400
    app.redirect = "http://localhost:52999/callback"
    assert "an app on this computer" in client.get("/oauth/authorize", params=app.request()).text
    app.keep(app.exchange(app.code(admin.username)))
    assert app.works()


def test_wrong_password_and_missing_fields(client, admin):
    app = Claude(client).register()
    assert app.sign_in(admin.username, "wrong").status_code == 401
    assert app.sign_in(admin.username, "பிழை").status_code == 401
    assert app.sign_in("", "").status_code == 400


def test_repeated_wrong_passwords_lock_the_sign_in(client, admin):
    from routers.auth import _failed_attempts
    app = Claude(client).register()
    assert [app.sign_in(admin.username, "wrong").status_code for _ in range(5)] == [401] * 5
    assert app.sign_in(admin.username).status_code == 429
    _failed_attempts.clear()


@pytest.mark.parametrize("role", ["Commercial Manager", "Assistant Commercial Manager", "Accounts", "Maintenance",
                                  "Trip Sheet Register", "Yard Supervisor", "Auditor", "Yard Coordinator"])
def test_only_an_admin_can_connect(client, db, role):
    person = new_admin(db, role)
    res = Claude(client).register().sign_in(person.username)
    assert res.status_code == 403 and "Only Admin accounts" in res.text
    assert _grant(db, person) is None


def test_the_built_in_admin_can_connect(client, monkeypatch):
    from routers import auth
    monkeypatch.setattr(auth, "ADMIN_PASSWORD", "Built-in-Passw0rd")
    app = Claude(client).connect(auth.ADMIN_USERNAME, "Built-in-Passw0rd")
    assert app.works()
    monkeypatch.setattr(auth, "ADMIN_PASSWORD", "Another-Passw0rd")
    assert not app.works()


def test_the_device_lock_holds_here_too(client, db, admin, monkeypatch):
    import settings_store
    from routers import auth
    monkeypatch.setattr(settings_store, "device_lock_enabled", lambda _db: True)
    app = Claude(client).register()
    assert app.sign_in(admin.username).status_code == 403
    _change(db, admin, device_hash=auth.serialize_devices([{"h": auth.hash_device_token("my-browser"), "kind": "web"}]))
    assert app.sign_in(admin.username, cookies={auth.DEVICE_COOKIE: "another"}).status_code == 403
    assert app.sign_in(admin.username, cookies={auth.DEVICE_COOKIE: "my-browser"}).status_code == 303


# ── Codes and tokens ────────────────────────────────────────────────────────

@pytest.mark.parametrize("wrong", [{"code_verifier": "a" * 60}, {"code_verifier": ""}, {"redirect_uri": "http://localhost/callback"},
                                   {"client_id": "x"}, {"code": "x"}])
def test_a_code_needs_its_own_app_address_and_verifier(client, admin, wrong):
    app = Claude(client).register()
    res = app.exchange(app.code(admin.username), **wrong)
    assert res.status_code == 400 and res.json()["error"] == "invalid_grant"


def test_a_code_expires(client, db, admin):
    app = Claude(client).register()
    code = app.code(admin.username)
    _grant(db, admin).code_expires_at = grants.now() - timedelta(seconds=1)
    db.commit()
    assert app.exchange(code).status_code == 400


def test_a_code_used_twice_ends_the_connection(client, admin):
    app = Claude(client).register()
    code = app.code(admin.username)
    app.keep(app.exchange(code))
    assert app.exchange(code).status_code == 400
    assert not app.works() and app.refresh().status_code == 400


@pytest.mark.parametrize("data, error", [({}, "invalid_request"), ({"grant_type": "password"}, "unsupported_grant_type"),
                                         ({"grant_type": "refresh_token", "resource": "https://other.test"}, "invalid_target")])
def test_other_token_requests_are_refused(client, data, error):
    res = client.post("/oauth/token", data=data)
    assert res.status_code == 400 and res.json()["error"] == error


def test_refreshing_changes_both_tokens(client, admin):
    app = Claude(client).connect(admin.username)
    old_access, old_refresh = app.access, app.refresh_token
    app.keep(app.refresh())
    assert app.access != old_access and app.refresh_token != old_refresh and app.works()


def test_a_refresh_repeated_after_a_lost_reply_gives_the_same_pair(client, admin):
    app = Claude(client).connect(admin.username)
    first, again = app.refresh(), app.refresh()
    assert again.status_code == 200 and first.json()["refresh_token"] == again.json()["refresh_token"]


def test_an_old_refresh_token_ends_the_connection(client, db, admin):
    app = Claude(client).connect(admin.username)
    stolen = app.refresh_token
    app.keep(app.refresh())
    _grant(db, admin).rotated_at = grants.now() - timedelta(minutes=5)
    db.commit()
    assert app.refresh(stolen).json()["error"] == "invalid_grant"
    assert not app.works() and app.refresh().status_code == 400


def test_access_runs_out(client, db, admin, monkeypatch):
    app = Claude(client).connect(admin.username)
    real = grants.now
    monkeypatch.setattr(grants, "now", lambda: real() + timedelta(minutes=61))
    assert not app.works()
    app.keep(app.refresh())
    assert app.works()
    monkeypatch.setattr(grants, "now", lambda: real() + timedelta(days=32))
    assert app.refresh().status_code == 400


def test_even_a_busy_connection_ends_after_90_days(client, admin, monkeypatch):
    app = Claude(client).connect(admin.username)
    real = grants.now
    for day in (25, 50, 75, 89):
        monkeypatch.setattr(grants, "now", lambda d=day: real() + timedelta(days=d))
        app.keep(app.refresh())
    monkeypatch.setattr(grants, "now", lambda: real() + timedelta(days=90, minutes=1))
    assert app.refresh().status_code == 400 and not app.works()


def test_tampered_tokens_are_refused(client, admin):
    app = Claude(client).connect(admin.username)
    head, pid, gen, exp, mac = app.access.rsplit("_", 4)
    for bad in (f"{head}_{pid}_{gen}_{int(exp) + 9999}_{mac}", f"{head}_{pid}_{int(gen) + 1}_{exp}_{mac}", app.access[:-1], app.refresh_token, "x"):
        res = app.rpc("tools/list", access=bad)
        assert res.status_code == 401 and 'error="invalid_token"' in res.headers["www-authenticate"]


def test_tokens_for_another_address_are_refused(client, admin, monkeypatch):
    app = Claude(client).connect(admin.username)
    monkeypatch.setenv("MCP_PUBLIC_URL", "https://moved.test")
    assert not app.works()


def test_connector_and_erp_logins_are_not_interchangeable(client, admin, auth):
    app = Claude(client).connect(admin.username)
    for token in (app.access, app.refresh_token):
        assert client.get("/trucks", headers={"Authorization": f"Bearer {token}"}).status_code == 401
    assert client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"}, headers=auth("Admin")).status_code == 401
    assert client.post(f"/mcp?access_token={app.access}", json={}).status_code == 401


# ── What cuts an Admin off ──────────────────────────────────────────────────

@pytest.mark.parametrize("change", [
    {"software_designation": "Accounts"}, {"frozen_at": grants.now()}, {"deleted_at": grants.now()},
    {"token_version": 1}, {"password_hash": "changed"}], ids=lambda c: next(iter(c)))
def test_losing_the_right_ends_the_connection_at_once_and_for_good(client, db, admin, change):
    app = Claude(client).connect(admin.username)
    before = {k: getattr(admin, k) for k in change}
    assert app.works()
    _change(db, admin, **change)
    assert not app.works() and app.refresh().status_code == 400
    _change(db, admin, **before)
    assert not app.works(), "putting it back must not bring the connection back"


def test_losing_the_right_between_sign_in_and_exchange(client, db, admin):
    app = Claude(client).register()
    code = app.code(admin.username)
    _change(db, admin, software_designation="Accounts")
    assert app.exchange(code).status_code == 400


def test_force_logout_ends_it(client, api, admin):
    app = Claude(client).connect(admin.username)
    api.post(f"/staff/{admin.id}/force-logout")
    assert not app.works()


def test_disconnecting(client, admin):
    app = Claude(client).connect(admin.username)
    assert client.post("/oauth/revoke", data={"token": app.refresh_token, "client_id": "someone-else"}).status_code == 200
    assert app.works()
    assert client.post("/oauth/revoke", data={"token": app.refresh_token, "client_id": app.client_id}).status_code == 200
    assert not app.works()
    assert client.post("/oauth/revoke", data={"token": "unknown"}).status_code == 200


def test_connecting_and_refusals_are_audited(client, db, admin):
    Claude(client).connect(admin.username)
    other = new_admin(db, "Accounts")
    Claude(client).register().sign_in(other.username)
    db.rollback()
    A = models.AuditLog
    assert db.query(A).filter(A.event == "mcp.connect", A.actor_id == admin.id, A.outcome == "success").count() == 1
    assert db.query(A).filter(A.event == "mcp.connect", A.actor_id == other.id, A.outcome == "denied").count() == 1


def test_no_token_or_code_is_stored(client, db, admin):
    app = Claude(client).register()
    code = app.code(admin.username)
    app.keep(app.exchange(code))
    g = _grant(db, admin)
    stored = " ".join(str(getattr(g, c.name)) for c in g.__table__.columns)
    assert not any(secret in stored for secret in (code, app.access, app.refresh_token, PASSWORD))
