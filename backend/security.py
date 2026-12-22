"""
JWT auth + role-based access control.

Every router (except /auth/login and /) requires a valid Bearer token.
Tokens are signed with SECRET_KEY from .env and expire after
ACCESS_TOKEN_EXPIRE_HOURS (default 12h).
"""
import hashlib
import json
import os
import re
import secrets
import warnings
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from dotenv import load_dotenv
from fastapi import Depends, HTTPException, Request
from jose import JWTError, jwt

load_dotenv()

# APP_ENV controls fail-closed behaviour. In production we refuse to run with an
# ephemeral signing key (that would silently invalidate every session on each
# restart and, worse, allow a race where a predictable key is used).
APP_ENV = os.getenv("APP_ENV", "development").strip().lower()
IS_PRODUCTION = APP_ENV in ("production", "prod")

SECRET_KEY = os.getenv("SECRET_KEY")
if not SECRET_KEY:
    if IS_PRODUCTION:
        raise RuntimeError(
            "SECRET_KEY is not set and APP_ENV=production. Refusing to start with an "
            "insecure ephemeral signing key. Generate one with:  "
            "python -c \"import secrets; print(secrets.token_hex(32))\"  and set it in the environment."
        )
    # Dev only: random per-process key. Tokens survive within a run but all users
    # must re-login after a restart. Set SECRET_KEY in .env for production.
    SECRET_KEY = secrets.token_hex(32)
    warnings.warn(
        "SECRET_KEY is not set — using a temporary random key (development mode). "
        "All sessions will be invalidated on every backend restart."
    )
elif len(SECRET_KEY) < 32:
    # A short signing key materially weakens HS256; block it everywhere.
    raise RuntimeError("SECRET_KEY must be at least 32 characters. Generate with secrets.token_hex(32).")

ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_HOURS = int(os.getenv("ACCESS_TOKEN_EXPIRE_HOURS", "12"))
# A login is renewed while it's being used (POST /auth/refresh), so someone
# working past the 12 hours isn't thrown out mid-entry; this many days after
# they last typed their password they must log in again (2026-12-10).
SESSION_MAX_DAYS = int(os.getenv("SESSION_MAX_DAYS", "7"))

# ---------------------------------------------------------------------------
# Device lock. Each staff account binds to the first machine it logs in from
# via an httpOnly cookie; the DB stores only the SHA-256 of the raw token.
# Toggle with DEVICE_LOCK_ENABLED in .env (true/false, default true). When
# disabled, login skips binding entirely — no cookie is set and no account is
# ever locked out, but existing device_hash values in the DB are left untouched.
# ---------------------------------------------------------------------------
DEVICE_LOCK_ENABLED = os.getenv("DEVICE_LOCK_ENABLED", "true").strip().lower() in ("1", "true", "yes", "on")
DEVICE_COOKIE = "app_device"
DEVICE_HEADER = "X-Device-Id"     # native clients (mobile) send their device id here
DEVICE_MAX_AGE = 365 * 24 * 3600   # 1 year in seconds

# Regular staff are locked to a single device. Admins legitimately use several
# clients (desktop web + mobile app), so they get a configurable allowance:
# ADMIN_DEVICE_LIMIT devices may bind; the (N+1)th is rejected until an Admin
# resets the binding. Default 2 (one web browser + one mobile app).
STAFF_DEVICE_LIMIT = 1
try:
    ADMIN_DEVICE_LIMIT = max(1, int(os.getenv("ADMIN_DEVICE_LIMIT", "2")))
except ValueError:
    ADMIN_DEVICE_LIMIT = 2


def new_device_token() -> str:
    """64-char hex token stored client-side in the httpOnly cookie."""
    return secrets.token_hex(32)


def hash_device_token(token: str) -> str:
    """SHA-256 of the raw token — the only value persisted in the DB."""
    return hashlib.sha256(token.encode()).hexdigest()


def parse_devices(stored: str | None) -> list[dict]:
    """Parse the device_hash column into a list of device dicts.

    New format is a JSON array of {"h": <sha256>, "kind": "web|mobile", "at": iso}.
    Legacy values (comma-separated bare hashes) are still read and treated as
    unknown-kind devices with no bind date, so existing bindings keep working."""
    if not stored:
        return []
    s = stored.strip()
    if s.startswith("["):
        try:
            data = json.loads(s)
        except ValueError:
            return []
        out = []
        for d in data:
            if isinstance(d, dict) and d.get("h"):
                out.append({"h": str(d["h"]), "kind": d.get("kind") or "unknown",
                            "os": d.get("os"), "at": d.get("at")})
        return out
    return [{"h": h, "kind": "unknown", "os": None, "at": None}
            for h in (part.strip() for part in s.split(",")) if h]


def serialize_devices(devices: list[dict]) -> str | None:
    """Serialise the device list back to the JSON column value (None if empty)."""
    return json.dumps(devices, separators=(",", ":")) if devices else None

# ---------------------------------------------------------------------------
# Password policy (enforced when staff/driver passwords are set or changed)
# ---------------------------------------------------------------------------
MIN_PASSWORD_LENGTH = int(os.getenv("MIN_PASSWORD_LENGTH", "10"))

# A small denylist of obviously weak passwords. A full breach-corpus check
# (HaveIBeenPwned k-anonymity range API) is the enterprise upgrade path.
_WEAK_PASSWORDS = {
    "password", "password1", "password123", "admin", "admin123", "administrator",
    "12345678", "123456789", "1234567890", "qwerty", "qwertyuiop", "letmein",
    "welcome", "welcome1", "changeme", "canaan", "canaan123", "erp12345",
}


def validate_password_strength(password: str) -> None:
    # Password policy (LOW-2) disabled until confirmed with client — uncomment to re-enable
    # if password is None or len(password) < MIN_PASSWORD_LENGTH:
    #     raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters long.")
    # if password.strip().lower() in _WEAK_PASSWORDS:
    #     raise ValueError("This password is too common. Choose a stronger, unique password.")
    # if not re.search(r"[a-z]", password) or not re.search(r"[A-Z]", password):
    #     raise ValueError("Password must contain both uppercase and lowercase letters.")
    # if not re.search(r"\d", password):
    #     raise ValueError("Password must contain at least one number.")
    # if not re.search(r"[^A-Za-z0-9]", password):
    #     raise ValueError("Password must contain at least one symbol.")
    pass


# A role that also holds other roles' pages and permissions: a Yard
# Coordinator counts as a Yard Supervisor AND as Maintenance everywhere a role
# is checked (frontend lib/roles.ts ROLE_INCLUDES mirrors this). Anything later
# given to either role reaches the Yard Coordinator too.
ROLE_INCLUDES: dict[str, tuple[str, ...]] = {
    "Yard Coordinator": ("Yard Supervisor", "Maintenance"),
}


def roles_of(role: str | None) -> set[str]:
    """The role itself plus every role it includes."""
    return {role or "", *ROLE_INCLUDES.get(role or "", ())}


def has_role(user_or_role, roles) -> bool:
    """Is this user (or role name) one of `roles`, counting included roles?
    Use instead of `user.role in (...)`. Admin is NOT added here — callers that
    let Admin through list it (require_roles adds it itself)."""
    role = user_or_role if isinstance(user_or_role, str) or user_or_role is None else user_or_role.role
    if isinstance(roles, str):
        roles = (roles,)
    return bool(roles_of(role) & set(roles))


@dataclass
class TokenUser:
    id: int | None
    name: str
    role: str
    staff_id: str | None

    @property
    def roles(self) -> set[str]:
        return roles_of(self.role)


def create_access_token(*, user_id: int | None, name: str, role: str, staff_id: str | None, token_version: int = 0,
                        login_at: int | None = None, sid: str | None = None) -> str:
    """login_at / sid: kept from the first token when a login is renewed (see
    SESSION_MAX_DAYS); a new login starts both afresh."""
    now = datetime.now(timezone.utc)
    payload = {
        "login_at": login_at if login_at is not None else int(now.timestamp()),   # when the password was typed
        "sid": sid or secrets.token_hex(16),     # the login, shared by its renewed tokens; logout ends them all
        "sub": str(user_id) if user_id is not None else "admin",
        "name": name,
        "role": role,
        "staff_id": staff_id,
        "tv": token_version,  # token_version — must match Staff.token_version or the token is rejected
        "iat": now,
        "jti": secrets.token_hex(16),  # unique token id — enables future server-side revocation
        "exp": now + timedelta(hours=ACCESS_TOKEN_EXPIRE_HOURS),
    }
    return jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)


def decode_token(token: str) -> dict:
    """Decode & verify a JWT, honouring the revocation denylist. Raises JWTError if invalid.

    Shared by the HTTP dependency, the WebSocket handler, and file downloads so
    every entry point enforces the same signature/expiry/revocation checks.
    """
    payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    # A driver app login (routers/driver_app.py) is signed with the same key
    # but never opens the ERP: its "sub" is a driver's row id, which would
    # otherwise be read as the staff member with that id.
    if payload.get("kind") == "driver":
        raise JWTError("Driver app login.")
    jti = payload.get("jti")
    if jti and is_token_revoked(jti):
        raise JWTError("Token has been revoked.")
    sid = payload.get("sid")
    if sid and is_token_revoked(sid):          # logged out: every renewed copy ends too
        raise JWTError("Token has been revoked.")
    return payload


# ---------------------------------------------------------------------------
# Token revocation (in-memory denylist). Backed by a process-local set; for a
# multi-worker/horizontal deployment move this to Redis (see SECURITY_PLAN.md
# MEDIUM-2). Sufficient for the single-worker uvicorn deployment in use today.
# ---------------------------------------------------------------------------
_revoked_jti: set[str] = set()


def revoke_token(jti: str) -> None:
    if jti:
        _revoked_jti.add(jti)


def is_token_revoked(jti: str) -> bool:
    return jti in _revoked_jti


def _credentials_error(detail: str = "Not authenticated. Please log in.") -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


def get_current_user(request: Request) -> TokenUser:
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        raise _credentials_error()
    token = auth.removeprefix("Bearer ").strip()
    try:
        payload = decode_token(token)
    except JWTError:
        raise _credentials_error("Session expired or invalid. Please log in again.")
    sub = payload.get("sub")
    user_id = int(sub) if sub and sub != "admin" else None

    # Token-version check — an Admin can "force logout" a user by bumping
    # Staff.token_version, which instantly invalidates every JWT they hold.
    # Lazy imports avoid a circular import at module load.
    if user_id is not None:
        from database import SessionLocal
        from models import Staff
        db = SessionLocal()
        try:
            row = db.query(Staff.token_version, Staff.frozen_at, Staff.deleted_at).filter(Staff.id == user_id).first()
        finally:
            db.close()
        if row is not None and row.deleted_at is not None:
            raise _credentials_error("This account was removed. Please contact the Admin.")
        if row is not None and row.frozen_at is not None:
            raise _credentials_error("Your account has been frozen. Please contact the Admin.")
        if row is not None and int(payload.get("tv", 0)) != int(row.token_version):
            raise _credentials_error("Your session was ended. Please log in again.")

    return TokenUser(
        id=user_id,
        name=payload.get("name", ""),
        role=payload.get("role", "Trip Sheet Register"),
        staff_id=payload.get("staff_id"),
    )


# Who sees the Pending Audit page (Admin always passes require_roles).
PENDING_AUDIT_ROLES = ("Accounts", "Yard Supervisor", "Trip Sheet Register")


def require_roles(*roles: str):
    """Dependency factory: allow only users whose role is in `roles`. Admin always passes."""
    allowed = set(roles) | {"Admin"}

    def checker(user: TokenUser = Depends(get_current_user)) -> TokenUser:
        if not has_role(user, allowed):
            raise HTTPException(
                status_code=403,
                detail=f"Your role ({user.role}) does not have permission for this action.",
            )
        return user

    return checker


# ---------------------------------------------------------------------------
# Chat owner-view — a separate, short-lived, read-only scope for the one Admin
# who holds the owner password (see routers/chat_owner_view.py). This token is
# never accepted as a normal Bearer token: it's sent in its own header, it
# carries no role/staff_id, and it's checked by require_owner_view alone.
# ---------------------------------------------------------------------------

def create_owner_view_token(staff_id: int, minutes: int = 30) -> tuple[str, datetime]:
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(minutes=minutes)
    payload = {
        "sub": str(staff_id), "typ": "chat_owner_view", "iat": now, "exp": expires_at,
        "jti": secrets.token_hex(16),  # lets lock_owner_view_token kill it the instant the dialog is closed
    }
    token = jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)
    return token, expires_at


def lock_owner_view_token(token: str) -> None:
    """Revoke an owner-view token immediately — called when the dialog is
    closed, so closing it is a real lock, not just hiding the UI for the rest
    of its 30-minute lifetime (reopening the dialog would otherwise skip the
    password prompt as long as the token hadn't expired yet)."""
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        return
    jti = payload.get("jti")
    if jti:
        revoke_token(jti)


def require_owner_view(request: Request, current_user: TokenUser = Depends(require_roles())) -> TokenUser:
    """Admin role + a valid, still-fresh, not-yet-locked owner-view token,
    bound to this same admin. Read-only gate for Canaan Chat's company-wide
    view."""
    token = request.headers.get("x-owner-view-token")
    if not token:
        raise HTTPException(401, "Owner view is locked. Enter the owner password.")
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        raise HTTPException(401, "Owner view session has expired. Enter the password again.")
    jti = payload.get("jti")
    if jti and is_token_revoked(jti):
        raise HTTPException(401, "Owner view was locked. Enter the password again.")
    if payload.get("typ") != "chat_owner_view" or str(payload.get("sub")) != str(current_user.id):
        raise HTTPException(401, "Owner view session has expired. Enter the password again.")
    return current_user
