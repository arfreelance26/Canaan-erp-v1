"""Settings of the Claude connector. Read from the environment on each use, so
tests can switch them."""
import logging
import os
from urllib.parse import urlsplit

from security import IS_PRODUCTION

_log = logging.getLogger("canaan.mcp")

SERVER_NAME = "canaan-erp"
SERVER_TITLE = "Canaan ERP"
SERVER_VERSION = "1.1.0"
READ_SCOPE, WRITE_SCOPE = "erp.read", "erp.write"

CODE_SECONDS = 5 * 60                 # sign-in page -> token exchange
ACCESS_SECONDS = 60 * 60
REFRESH_IDLE_DAYS = 30                # unused this long: sign in again
GRANT_MAX_DAYS = 90                   # sign in again at least this often
REFRESH_RETRY_SECONDS = 60            # the same refresh repeated after a lost reply

CHANGE_MINUTES = 15                   # a prepared change waits this long for the Admin's yes

MAX_BODY_BYTES = 64 * 1024
MAX_RESULT_CHARS = 50_000             # Claude Code cuts results off at 25,000 tokens
TOOL_TIMEOUT_SECONDS = 90
MAX_PARALLEL_TOOLS = 3                # per process: reports mustn't crowd out the staff's pages


def base_url() -> str:
    """The backend's public address, e.g. https://erpbackend.example.com ("" if unusable)."""
    url = os.getenv("MCP_PUBLIC_URL", "").strip().rstrip("/")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.netloc or parts.path or parts.query or parts.fragment:
        return ""
    if IS_PRODUCTION and parts.scheme != "https" and parts.hostname not in ("localhost", "127.0.0.1", "testserver"):
        return ""
    return url


def resource_url() -> str:
    """The address typed into Claude. Tokens are only good for this one."""
    return f"{base_url()}/mcp"


def enabled() -> bool:
    if os.getenv("MCP_ENABLED", "0").strip() != "1":
        return False
    if not base_url():
        _log.error("MCP_ENABLED=1 but MCP_PUBLIC_URL is missing or isn't a plain https address: the Claude connector stays off.")
        return False
    return True


def write_enabled() -> bool:
    """May Claude also change things? A second switch, so reading can stay on without it."""
    return os.getenv("MCP_WRITE", "0").strip() == "1"


def scope(can_write: bool) -> str:
    return f"{READ_SCOPE} {WRITE_SCOPE}" if can_write else READ_SCOPE


def allowed_origins() -> set[str]:
    """Browser origins that may call /mcp. Claude's servers send none."""
    ours = {o.strip().rstrip("/") for o in os.getenv("CORS_ORIGINS", "").split(",") if o.strip() not in ("", "*")}
    return ours | {base_url(), "https://claude.ai", "https://claude.com"}
