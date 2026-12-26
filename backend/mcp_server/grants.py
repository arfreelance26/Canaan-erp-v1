"""One Admin's connection to Claude: its one-time code, access and refresh
tokens, and every reason it stops working (table mcp_grants).

Tokens are signed, not stored: the row only says which generation is current.
Refreshing moves to the next generation. The refresh token of an older one is
refused and ends the connection (someone else may hold a copy), except for a
minute after the change, when the same new pair is handed out again because the
first reply may have been lost on the way."""
import base64
import calendar
import hashlib
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

import models
from mcp_server import config
from mcp_server.signing import matches, sign
from security import has_role

BUILTIN, STAFF = "builtin", "staff"


class InvalidGrant(Exception):
    """The code or refresh token can't be used; the Admin has to sign in again."""


@dataclass(frozen=True)
class Admin:
    """Who a request runs as."""
    grant_id: int
    id: int
    name: str
    role: str
    staff_id: str | None
    token_version: int
    client_name: str
    can_write: bool = False


def now() -> datetime:
    """UTC without tzinfo or microseconds, as MySQL keeps it."""
    return datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)


def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


# ── Is this still an Admin? ─────────────────────────────────────────────────

def _staff_row(db: Session, staff_id: int):
    S = models.Staff              # only these columns: the row also carries photos
    return db.query(S.id, S.name, S.staff_id, S.software_designation, S.token_version,
                    S.frozen_at, S.deleted_at, S.password_hash).filter(S.id == staff_id).first()


def admin_signed_in(db: Session, staff_id: int | None) -> Admin | None:
    """The Admin using the ERP itself (ai_chat/connector.py): no connection to Claude, so grant 0."""
    row = _staff_row(db, staff_id) if staff_id is not None else None
    if row is None or row.deleted_at is not None or row.frozen_at is not None or not has_role(row.software_designation, "Admin"):
        return None
    return Admin(grant_id=0, id=row.id, name=row.name, role=row.software_designation, staff_id=row.staff_id,
                 token_version=int(row.token_version or 0), client_name="ERP chat", can_write=True)


def _credential(login_kind: str, password_hash: str | None) -> str:
    """Changes when the password that was used to connect changes."""
    from routers.auth import ADMIN_PASSWORD
    return sign("credential", login_kind, (ADMIN_PASSWORD if login_kind == BUILTIN else password_hash) or "")


def _why_not(grant: models.McpGrant, row) -> str | None:
    if row is None or row.deleted_at is not None:
        return "account removed"
    if row.frozen_at is not None:
        return "account frozen"
    if not has_role(row.software_designation, "Admin"):
        return "no longer an Admin"
    if int(row.token_version or 0) != grant.token_version:
        return "logged out by an Admin"
    if grant.credential_fp != _credential(grant.login_kind, row.password_hash):
        return "password changed"
    return None


def _revoke(grant: models.McpGrant, reason: str) -> None:
    grant.revoked_at, grant.revoked_reason = now(), reason


def _live_admin(db: Session, grant: models.McpGrant) -> Admin | None:
    """The Admin behind a grant, checked against the staff table as it is now.
    None (and the grant is ended for good) once they may no longer use it."""
    if grant.revoked_at is not None or now() >= grant.expires_at:
        return None
    row = _staff_row(db, grant.staff_id)
    reason = _why_not(grant, row)
    if reason:
        _revoke(grant, reason)
        db.commit()
        return None
    return Admin(grant.id, row.id, row.name, row.software_designation, row.staff_id,
                 int(row.token_version or 0), grant.client_name, _can_write(grant))


def _can_write(grant: models.McpGrant) -> bool:
    """Agreed to when connecting, and still switched on."""
    return bool(grant.can_write) and config.write_enabled()


# ── Tokens ──────────────────────────────────────────────────────────────────

def _access_token(grant: models.McpGrant) -> str:
    exp = calendar.timegm(grant.access_expires_at.timetuple())
    return f"cgi_at_{grant.public_id}_{grant.generation}_{exp}_" \
           f"{sign('access', config.resource_url(), grant.public_id, grant.generation, exp)}"


def _refresh_token(grant: models.McpGrant) -> str:
    return f"cgi_rt_{grant.public_id}_{grant.generation}_" \
           f"{sign('refresh', config.resource_url(), grant.public_id, grant.generation)}"


_ACCESS = re.compile(r"cgi_at_([0-9a-f]{32})_(\d{1,9})_(\d{1,12})_([0-9a-f]{64})", re.ASCII)
_REFRESH = re.compile(r"cgi_rt_([0-9a-f]{32})_(\d{1,9})_([0-9a-f]{64})", re.ASCII)


def _parse_access(token: str) -> tuple[str, int, int] | None:
    m = _ACCESS.fullmatch(token or "")
    if not m or not matches(m[4], "access", config.resource_url(), m[1], m[2], m[3]):
        return None
    return m[1], int(m[2]), int(m[3])


def _parse_refresh(token: str) -> tuple[str, int] | None:
    m = _REFRESH.fullmatch(token or "")
    if not m or not matches(m[3], "refresh", config.resource_url(), m[1], m[2]):
        return None
    return m[1], int(m[2])


def _next_generation(grant: models.McpGrant) -> None:
    at = now()
    grant.generation += 1
    grant.rotated_at = at
    grant.access_expires_at = min(at + timedelta(seconds=config.ACCESS_SECONDS), grant.expires_at)
    grant.refresh_expires_at = min(at + timedelta(days=config.REFRESH_IDLE_DAYS), grant.expires_at)


def _token_reply(grant: models.McpGrant) -> dict:
    return {
        "access_token": _access_token(grant), "token_type": "Bearer",
        "expires_in": max(int((grant.access_expires_at - now()).total_seconds()), 0),
        "refresh_token": _refresh_token(grant), "scope": config.scope(_can_write(grant)),
    }


# ── Steps ───────────────────────────────────────────────────────────────────

def start(db: Session, *, staff_pk: int, login_kind: str, client_id: str, client_name: str,
          redirect_uri: str, code_challenge: str, can_write: bool = False) -> str:
    """The Admin signed in and agreed: a new grant, and its one-time code."""
    at = now()
    G = models.McpGrant
    # Housekeeping: sign-ins never finished, and connections long over.
    db.query(G).filter(G.generation == 0, G.code_expires_at < at - timedelta(days=1)).delete(synchronize_session=False)
    db.query(G).filter(G.expires_at < at - timedelta(days=90)).delete(synchronize_session=False)
    row = _staff_row(db, staff_pk)
    code = secrets.token_urlsafe(32)
    db.add(G(
        public_id=secrets.token_hex(16), staff_id=row.id, staff_name=row.name, login_kind=login_kind,
        credential_fp=_credential(login_kind, row.password_hash), token_version=int(row.token_version or 0),
        client_id_hash=_sha256(client_id), client_name=client_name, redirect_uri=redirect_uri,
        code_hash=_sha256(code), code_challenge=code_challenge, can_write=can_write,
        code_expires_at=at + timedelta(seconds=config.CODE_SECONDS), generation=0,
        created_at=at, expires_at=at + timedelta(days=config.GRANT_MAX_DAYS),
    ))
    db.commit()
    return code


def exchange_code(db: Session, *, code: str, client_id: str, redirect_uri: str, verifier: str) -> tuple[dict, Admin]:
    grant = (db.query(models.McpGrant).filter(models.McpGrant.code_hash == _sha256(code or ""))
             .with_for_update().first())
    if grant is None or grant.client_id_hash != _sha256(client_id or ""):
        raise InvalidGrant("This sign-in code isn't valid.")
    if grant.generation > 0:                       # used twice: someone else may have seen it
        if grant.revoked_at is None:
            _revoke(grant, "sign-in code used twice")
            db.commit()
        raise InvalidGrant("This sign-in code was already used.")
    if now() >= grant.code_expires_at or grant.redirect_uri != redirect_uri:
        raise InvalidGrant("This sign-in code has expired or belongs to another address.")
    challenge = base64.urlsafe_b64encode(hashlib.sha256((verifier or "").encode()).digest()).decode().rstrip("=")
    if not re.fullmatch(r"[A-Za-z0-9\-._~]{43,128}", verifier or "") or not secrets.compare_digest(challenge, grant.code_challenge):
        raise InvalidGrant("The sign-in couldn't be verified.")
    admin = _live_admin(db, grant)
    if admin is None:
        raise InvalidGrant("This account can't use the connector.")
    _next_generation(grant)
    db.commit()
    return _token_reply(grant), admin


def refresh(db: Session, *, token: str, client_id: str) -> dict:
    parsed = _parse_refresh(token)
    if parsed is None:
        raise InvalidGrant("Unknown refresh token.")
    public_id, generation = parsed
    grant = db.query(models.McpGrant).filter(models.McpGrant.public_id == public_id).with_for_update().first()
    if grant is None or grant.client_id_hash != _sha256(client_id or ""):
        raise InvalidGrant("Unknown refresh token.")
    if _live_admin(db, grant) is None or now() >= grant.refresh_expires_at:
        raise InvalidGrant("This connection has ended. Please sign in again.")
    if generation == grant.generation:
        _next_generation(grant)
        db.commit()
    elif generation != grant.generation - 1 or now() - grant.rotated_at > timedelta(seconds=config.REFRESH_RETRY_SECONDS):
        _revoke(grant, "old refresh token reused")
        db.commit()
        raise InvalidGrant("This connection has ended. Please sign in again.")
    return _token_reply(grant)


def authenticate(db: Session, token: str) -> Admin | None:
    """The Admin behind an access token, or None."""
    parsed = _parse_access(token)
    if parsed is None:
        return None
    public_id, generation, exp = parsed
    if calendar.timegm(now().timetuple()) >= exp:
        return None
    grant = db.query(models.McpGrant).filter(models.McpGrant.public_id == public_id).first()
    if grant is None or generation > grant.generation:
        return None
    admin = _live_admin(db, grant)
    if admin and (grant.last_used_at is None or now() - grant.last_used_at > timedelta(minutes=5)):
        grant.last_used_at = now()
        db.commit()
    return admin


def revoke_by_token(db: Session, *, token: str, client_id: str) -> models.McpGrant | None:
    """Disconnect (RFC 7009): either token ends the whole connection."""
    parsed = _parse_refresh(token) or _parse_access(token)
    if parsed is None:
        return None
    grant = db.query(models.McpGrant).filter(models.McpGrant.public_id == parsed[0]).first()
    if grant is None or grant.revoked_at is not None:
        return None
    if client_id and grant.client_id_hash != _sha256(client_id):
        return None
    _revoke(grant, "disconnected")
    db.commit()
    return grant
