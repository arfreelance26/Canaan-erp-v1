"""Reads the ERP through its own GET endpoints, in this process, as the Admin
who connected. The figures Claude gets are therefore the ones the pages show,
and each endpoint's own access checks still run."""
import asyncio
import json
from urllib.parse import urlencode

from mcp_server.grants import Admin
from security import create_access_token

# Marks these calls in the request scope, so the Activity Log doesn't count them
# as the Admin opening pages (main.activity_tracking). A client can't set it.
INTERNAL_CALL = "canaan.mcp_internal"


class ErpError(Exception):
    """An endpoint refused the request; the message is safe to show."""


class Erp:
    def __init__(self, app, admin: Admin):
        self._app = app
        # Never leaves this process: the caller's own connector token isn't an
        # ERP login and isn't passed on.
        self._token = create_access_token(user_id=admin.id, name=admin.name, role=admin.role,
                                          staff_id=admin.staff_id, token_version=admin.token_version)

    async def get(self, path: str, **params):
        """The endpoint's JSON. Parameters that are None are left out."""
        query = urlencode({k: v for k, v in params.items() if v is not None})
        status, body = await self._call(path, query)
        try:
            data = json.loads(body) if body else None
        except ValueError:
            data = None
        if 200 <= status < 300:
            return data
        detail = data.get("detail") if isinstance(data, dict) else None
        if status < 500 and isinstance(detail, str):
            raise ErpError(detail)
        if status == 422:
            raise ErpError("The ERP didn't accept one of the values.")
        raise ErpError("The ERP couldn't answer this just now. Try again in a moment.")

    async def _call(self, path: str, query: str) -> tuple[int, bytes]:
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
            "method": "GET", "scheme": "http", "path": path, "raw_path": path.encode(), "root_path": "",
            "query_string": query.encode(), "client": ("127.0.0.1", 0), "server": ("127.0.0.1", 80),
            "headers": [(b"host", b"127.0.0.1"), (b"authorization", f"Bearer {self._token}".encode())],
            INTERNAL_CALL: True,
        }
        status, chunks, asked, done = 500, [], False, asyncio.Event()

        async def receive():
            nonlocal asked
            if not asked:
                asked = True
                return {"type": "http.request", "body": b"", "more_body": False}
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

        await self._app(scope, receive, send)
        return status, b"".join(chunks)
