"""Keyed hashes for the connector's tokens and client ids. The key is derived
from SECRET_KEY, so none of them can pass as an ERP login (or the other way
round), and changing SECRET_KEY ends every connection."""
import hashlib
import hmac

from security import SECRET_KEY

_KEY = hmac.new(SECRET_KEY.encode(), b"canaan-mcp-v1", hashlib.sha256).digest()


def sign(purpose: str, *parts) -> str:
    message = "\x1f".join([purpose, *map(str, parts)])
    return hmac.new(_KEY, message.encode(), hashlib.sha256).hexdigest()


def matches(signature: str, purpose: str, *parts) -> bool:
    return hmac.compare_digest(signature.encode(), sign(purpose, *parts).encode())
