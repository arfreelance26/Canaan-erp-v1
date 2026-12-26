"""Connecting to the Claude connector as Claude does, for its tests."""
import base64
import hashlib
import secrets
from datetime import date
from urllib.parse import parse_qsl, urlsplit

BASE = "https://erp-backend.test"
CLAUDE = "https://claude.ai/api/mcp/auth_callback"
PASSWORD = "Pytest-Passw0rd!"


def new_admin(db, role="Admin", password=PASSWORD):
    import models
    from routers.auth import pwd_ctx
    tag = secrets.token_hex(4)
    person = models.Staff(staff_id=f"PM-{tag}", name=f"Mcp {role} {tag}", software_designation=role, department="QA",
                          designation="Tester", date_of_joining=date(2024, 1, 1), username=f"mcp.{tag}",
                          password_hash=pwd_ctx.hash(password), token_version=0)
    db.add(person)
    db.commit()
    db.refresh(person)
    return person


def way_back(res) -> str:
    """Where the page after signing in sends the browser. Not a redirect: see pages.return_page."""
    import re
    from html import unescape
    assert res.status_code == 200 and "location" not in res.headers, res.text[-600:]
    url = unescape(re.search(r'http-equiv="refresh" content="0;url=([^"]+)"', res.text)[1])
    assert f'<a href="{res.text.split("0;url=")[1].split(chr(34))[0]}">' in res.text          # and a link, should that fail
    return url


class Claude:
    """One app going through registration, sign-in and calls."""

    def __init__(self, client, redirect=CLAUDE):
        self.http, self.redirect = client, redirect
        self.verifier = secrets.token_urlsafe(48)
        self.client_id = self.access = self.refresh_token = None

    def register(self):
        res = self.http.post("/oauth/register", json={"client_name": "Claude", "redirect_uris": [self.redirect]})
        assert res.status_code == 201, res.text
        self.client_id = res.json()["client_id"]
        return self

    def request(self, **changes):
        challenge = base64.urlsafe_b64encode(hashlib.sha256(self.verifier.encode()).digest()).decode().rstrip("=")
        fields = {"response_type": "code", "client_id": self.client_id, "redirect_uri": self.redirect, "state": "st&1",
                  "code_challenge": challenge, "code_challenge_method": "S256", "scope": "erp.read", "resource": f"{BASE}/mcp", **changes}
        return {k: v for k, v in fields.items() if v is not None}

    def sign_in(self, username, password=PASSWORD, decision="allow", cookies=None, **changes):
        headers = {"Cookie": "; ".join(f"{k}={v}" for k, v in cookies.items())} if cookies else {}
        return self.http.post("/oauth/authorize", follow_redirects=False, headers=headers,
                              data={**self.request(**changes), "username": username, "password": password, "decision": decision})

    def code(self, username, password=PASSWORD):
        res = self.sign_in(username, password)
        url = way_back(res)
        assert url.startswith(self.redirect + "?")
        back = dict(parse_qsl(urlsplit(url).query))
        assert back["state"] == "st&1" and back["iss"] == BASE
        return back["code"]

    def exchange(self, code, /, **changes):
        return self.http.post("/oauth/token", data={
            "grant_type": "authorization_code", "code": code, "client_id": self.client_id, "redirect_uri": self.redirect,
            "code_verifier": self.verifier, "resource": f"{BASE}/mcp", **changes})

    def keep(self, res):
        assert res.status_code == 200, res.text
        self.access, self.refresh_token = res.json()["access_token"], res.json()["refresh_token"]
        return self

    def connect(self, username, password=PASSWORD):
        self.register()
        return self.keep(self.exchange(self.code(username, password)))

    def refresh(self, token=None):
        return self.http.post("/oauth/token", data={"grant_type": "refresh_token", "refresh_token": token or self.refresh_token,
                                                    "client_id": self.client_id})

    def rpc(self, method, params=None, headers=None, request_id=1, access=None):
        body = {"jsonrpc": "2.0", "method": method, **({"params": params} if params is not None else {})}
        if request_id is not None:
            body["id"] = request_id
        return self.http.post("/mcp", json=body, headers={"Authorization": f"Bearer {access or self.access}",
                              "Accept": "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25", **(headers or {})})

    def modern(self, method, params=None, headers=None):
        meta = {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}}
        named = {"Mcp-Name": params["name"]} if method == "tools/call" else {}
        return self.rpc(method, {**(params or {}), "_meta": meta},
                        {"MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, **named, **(headers or {})})

    def tool(self, name, failed=False, **arguments):
        import json
        res = self.rpc("tools/call", {"name": name, "arguments": arguments})
        assert res.status_code == 200, res.text
        result = res.json()["result"]
        text = result["content"][0]["text"]
        assert result["isError"] is failed, f"{name}: {text[:400]}"
        return text if failed else json.loads(text)

    def works(self):
        return self.rpc("tools/list").status_code == 200
