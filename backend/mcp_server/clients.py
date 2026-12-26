"""App registration (RFC 7591). Claude registers itself before the first
sign-in. The client id it gets back carries its own details, signed, so this
public endpoint writes nothing to the database.

Only Claude's own return addresses are accepted: claude.ai / claude.com, and
Claude Code on the Admin's own computer (loopback)."""
import base64
import json
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from mcp_server.signing import matches, sign

CLAUDE_REDIRECTS = ("https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback")
LOOPBACK_HOSTS = ("localhost", "127.0.0.1")
# /callback, or /<id>/callback as newer MCP clients use.
LOOPBACK_PATH = re.compile(r"(/[A-Za-z0-9_-]{1,64})?/callback", re.ASCII)


class ClientError(ValueError):
    pass


@dataclass(frozen=True)
class Client:
    id: str
    name: str
    redirect_uris: tuple[str, ...]


def is_loopback(uri: str) -> bool:
    try:
        parts = urlsplit(uri)
        parts.port                    # raises on a bad port
    except ValueError:
        return False
    return (parts.scheme == "http" and parts.hostname in LOOPBACK_HOSTS and "@" not in parts.netloc
            and LOOPBACK_PATH.fullmatch(parts.path) is not None and not parts.query and not parts.fragment)


def is_allowed_redirect(uri: str) -> bool:
    return uri in CLAUDE_REDIRECTS or is_loopback(uri)


def register(name, redirect_uris) -> Client:
    if not isinstance(redirect_uris, list) or not 1 <= len(redirect_uris) <= 5:
        raise ClientError("redirect_uris must list 1 to 5 addresses.")
    for uri in redirect_uris:
        if not isinstance(uri, str) or len(uri) > 200 or not is_allowed_redirect(uri):
            raise ClientError("Only Claude's own return addresses can be registered.")
    clean = "".join(c for c in str(name or "") if c.isprintable()).strip()[:60] or "Claude"
    body = json.dumps({"n": clean, "r": redirect_uris}, separators=(",", ":"))
    payload = base64.urlsafe_b64encode(body.encode()).decode().rstrip("=")
    return Client(f"{payload}.{sign('client', payload)}", clean, tuple(redirect_uris))


def load(client_id: str) -> Client:
    payload, _, signature = (client_id or "").partition(".")
    if not payload or not matches(signature, "client", payload):
        raise ClientError("Unknown app.")
    data = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    return Client(client_id, data["n"], tuple(data["r"]))


def redirect_matches(client: Client, uri: str) -> bool:
    """Exact match, except that a loopback address may use any port (RFC 8252 §7.3)."""
    if uri in client.redirect_uris:
        return True
    def without_port(u: str) -> tuple:
        return urlsplit(u).hostname, urlsplit(u).path
    return is_loopback(uri) and any(is_loopback(r) and without_port(r) == without_port(uri) for r in client.redirect_uris)
