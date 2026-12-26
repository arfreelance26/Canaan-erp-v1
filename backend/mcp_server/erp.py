"""Calls the ERP's own endpoints, in this process, as the Admin who connected.
The figures Claude gets are therefore the ones the pages show, a change goes
through the same checks, history and live updates as one made on a page, and
each endpoint's own access checks still run."""
import asyncio
import json
from urllib.parse import quote, urlencode

from mcp_server.grants import Admin
from security import create_access_token

# Marks these calls in the request scope, so the Activity Log doesn't count them
# as the Admin opening pages (main.activity_tracking). A client can't set it.
INTERNAL_CALL = "canaan.mcp_internal"


class ErpError(Exception):
    """An endpoint refused the request; the message is safe to show."""


class ErpBroke(ErpError):
    """It failed part-way: a change may or may not have been saved."""


class Erp:
    def __init__(self, app, admin: Admin):
        self.app = app
        self.admin = admin
        # Never leaves this process: the caller's own connector token isn't an
        # ERP login and isn't passed on.
        self._token = create_access_token(user_id=admin.id, name=admin.name, role=admin.role,
                                          staff_id=admin.staff_id, token_version=admin.token_version)

    async def get(self, path: str, **params):
        """The endpoint's JSON. Parameters that are None are left out."""
        return await self.send("GET", path, params)

    async def send(self, method: str, path: str, query: dict | None = None, body=None, *, form: bool = False):
        """The endpoint's JSON; ErpError with the ERP's own reason if it refused."""
        text = urlencode({k: v for k, v in (query or {}).items() if v is not None}, doseq=True)
        if body is None:
            data, kind = b"", None
        elif form:
            data, kind = urlencode({k: v for k, v in body.items() if v is not None}).encode(), b"application/x-www-form-urlencoded"
        else:
            data, kind = json.dumps(body, default=str).encode(), b"application/json"
        status, reply = await self._call(method, path, text, data, kind)
        try:
            answer = json.loads(reply) if reply else None
        except ValueError:                      # a file, or not text at all
            if 200 <= status < 300:
                raise ErpError("This gives a file, which can't be shown here. Open it in the ERP.")
            answer = None
        if 200 <= status < 300:
            return answer
        detail = answer.get("detail") if isinstance(answer, dict) else None
        if status < 500 and isinstance(detail, str):
            raise ErpError(detail)
        if status < 500 and isinstance(detail, dict) and isinstance(detail.get("message"), str):
            raise ErpError(detail["message"])
        if status == 422:
            wrong = [f"{'.'.join(map(str, d['loc'][1:]))}: {d['msg']}" for d in detail[:5]] if isinstance(detail, list) else []
            raise ErpError("The ERP didn't accept one of the values. " + "; ".join(wrong))
        if status < 500:
            raise ErpError(f"The ERP refused this ({status}).")
        raise ErpBroke("The ERP couldn't answer this just now. Try again in a moment.")

    async def _call(self, method: str, path: str, query: str, body: bytes, kind: bytes | None) -> tuple[int, bytes]:
        headers = [(b"host", b"127.0.0.1"), (b"authorization", f"Bearer {self._token}".encode())]
        if method != "GET":
            headers.append((b"content-length", str(len(body)).encode()))
        if kind:
            headers.append((b"content-type", kind))
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
            "method": method, "scheme": "http", "path": path, "raw_path": quote(path).encode(), "root_path": "",
            "query_string": query.encode(), "client": ("127.0.0.1", 0), "server": ("127.0.0.1", 80),
            "headers": headers,
            INTERNAL_CALL: method == "GET",     # a change is the Admin's work and is logged as such
        }
        status, chunks, asked, done = 500, [], False, asyncio.Event()

        async def receive():
            nonlocal asked
            if not asked:
                asked = True
                return {"type": "http.request", "body": body, "more_body": False}
            await done.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))
                if not message.get("more_body"):
                    done.set()

        await self.app(scope, receive, send)
        return status, b"".join(chunks)
