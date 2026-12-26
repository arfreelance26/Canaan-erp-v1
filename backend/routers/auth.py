import os
import secrets
import time
from collections import defaultdict

from fastapi import APIRouter, Cookie, Depends, HTTPException, Query, Request, Response
from sqlalchemy.orm import Session
from sqlalchemy import func
from passlib.context import CryptContext
from pydantic import BaseModel
from database import get_db
from security import (
    create_access_token, decode_token, revoke_token, get_current_user, IS_PRODUCTION, TokenUser, SESSION_MAX_DAYS,
    DEVICE_COOKIE, DEVICE_HEADER, DEVICE_MAX_AGE, new_device_token, hash_device_token,
    parse_devices, serialize_devices,
)
from datetime import datetime, timezone
import settings_store
from audit import record_audit
import models

router = APIRouter(prefix="/auth", tags=["Auth"])
pwd_ctx = CryptContext(schemes=["bcrypt"], deprecated="auto")

ADMIN_USERNAME = os.getenv("ADMIN_USERNAME", "admin@canaan.com")
ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD")

# HIGH-3: fail-closed startup check — disabled until confirmed with client
# if IS_PRODUCTION and (not ADMIN_PASSWORD or len(ADMIN_PASSWORD) < 10):
#     raise RuntimeError(
#         "ADMIN_PASSWORD is not set (or is too weak) and APP_ENV=production. "
#         "Refusing to start with an insecure built-in admin credential. "
#         "Set a strong ADMIN_PASSWORD (>= 10 chars) in the environment."
#     )

# ---------------------------------------------------------------------------
# Brute-force protection. Counts failures per (IP + username) so that:
#   - an attacker cannot lock out a legitimate user by spamming their username
#     from elsewhere (each source IP has its own counter), and
#   - credential-stuffing from one IP across many usernames is still throttled.
# In-memory (single-worker uvicorn). Move to Redis for horizontal scale — see
# SECURITY_PLAN.md MEDIUM-3.
# ---------------------------------------------------------------------------
MAX_ATTEMPTS = 5
LOCKOUT_SECONDS = 15 * 60
_failed_attempts: dict[str, list[float]] = defaultdict(list)


def _lockout_key(ip: str, username: str) -> str:
    return f"{ip}|{username.lower()}"


def _check_lockout(key: str):
    now = time.time()
    _failed_attempts[key] = [t for t in _failed_attempts[key] if now - t < LOCKOUT_SECONDS]
    if len(_failed_attempts[key]) >= MAX_ATTEMPTS:
        remaining = int(LOCKOUT_SECONDS - (now - _failed_attempts[key][0]))
        raise HTTPException(
            status_code=429,
            detail=f"Too many failed login attempts. Try again in {max(remaining // 60, 1)} minute(s).",
        )


def _record_failure(key: str):
    _failed_attempts[key].append(time.time())


def _clear_failures(key: str):
    _failed_attempts.pop(key, None)


class LoginRequest(BaseModel):
    username: str
    password: str


class LoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    id: int | None
    name: str
    email: str
    software_designation: str
    staff_id: str | None
    photo_url: str | None
    # What greetings call them; None = worked out from the name.
    preferred_name: str | None = None


def _activity_login(staff_id: int | None, name: str, role: str | None, request: Request, ok: bool) -> None:
    """Activity Log entry for a login attempt. Done here rather than in the
    request middleware because a login carries no token yet — this is the
    only place that knows who it is. An unknown username is still attributed
    to the name that was typed, never to "anonymous"."""
    try:
        import activity_tracker
        from audit import client_ip
        key = str(staff_id) if staff_id is not None else f"login:{(name or '').strip().lower()}"
        activity_tracker.record_login(key, name or "", staff_id, role, client_ip(request), ok)
    except Exception:
        pass


def check_credentials(db: Session, request: Request, username: str, password: str) -> tuple[models.Staff, bool]:
    """(the staff member, is it the built-in .env admin). Raises 401 / 403 / 429.
    The one password check, with its lockout and failure records: the ERP login
    and the Claude connector's sign-in (routers/mcp.py) both use it."""
    from audit import client_ip
    username = username.strip()
    ip = client_ip(request) or "unknown"
    lockout_key = _lockout_key(ip, username)
    _check_lockout(lockout_key)

    # Constant-time comparison for both fields. ADMIN_PASSWORD may be unset in dev;
    # `secrets.compare_digest` needs two non-empty strings, so guard on it. As bytes:
    # it raises on text with letters outside ASCII (é, த), which made a login fail with a 500.
    admin_user_ok = secrets.compare_digest(username.lower().encode(), ADMIN_USERNAME.lower().encode())
    admin_pass_ok = bool(ADMIN_PASSWORD) and secrets.compare_digest(password.encode(), ADMIN_PASSWORD.encode())
    if admin_user_ok and admin_pass_ok:
        _clear_failures(lockout_key)
        # Find or auto-create the Admin Staff record so attendance self-marking works
        admin_staff = (
            db.query(models.Staff)
            .filter(models.Staff.software_designation == "Admin", models.Staff.deleted_at.is_(None))
            .first()
        )
        if not admin_staff:
            # Check if the ADMIN staff_id slot is taken by a record with a different designation
            existing = db.query(models.Staff).filter(models.Staff.staff_id == "ADMIN").first()
            if existing:
                existing.software_designation = "Admin"
                existing.deleted_at = None       # the built-in admin's own record must stay live
                db.commit()
                db.refresh(existing)
                admin_staff = existing
            else:
                admin_staff = models.Staff(
                    staff_id="ADMIN",
                    name="Administrator",
                    software_designation="Admin",
                )
                db.add(admin_staff)
                db.commit()
                db.refresh(admin_staff)
        return admin_staff, True

    member = (
        db.query(models.Staff)
        .filter(models.Staff.username == username)
        .first()
    )
    # A deleted staff member can't log in (2026-12-10: a deleted Auditor still
    # could). Answered like a wrong password, so it doesn't reveal the account.
    if member is not None and member.deleted_at is not None:
        member = None
    if not member or not member.password_hash or not pwd_ctx.verify(password, member.password_hash):
        _record_failure(lockout_key)
        record_audit("login.failure", outcome="failure", request=request,
                     actor_name=username, detail="invalid credentials")
        if member:
            _activity_login(member.id, member.name, member.software_designation, request, ok=False)
        else:
            _activity_login(None, username, None, request, ok=False)
        raise HTTPException(status_code=401, detail="Invalid username or password")

    _clear_failures(lockout_key)

    if member.frozen_at is not None:
        record_audit("login.failure", outcome="failure", request=request,
                     actor_id=member.id, actor_name=member.name, detail="account frozen")
        _activity_login(member.id, member.name, member.software_designation, request, ok=False)
        raise HTTPException(status_code=403, detail="Your account has been frozen. Please contact the Admin.")

    return member, False


@router.post("/login", response_model=LoginResponse)
def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    app_device: str | None = Cookie(default=None),
):
    member, builtin = check_credentials(db, request, payload.username, payload.password)
    if builtin:
        admin_staff = member
        token = create_access_token(user_id=admin_staff.id, name=admin_staff.name, role="Admin", staff_id=admin_staff.staff_id, token_version=admin_staff.token_version or 0)
        record_audit("login.success", request=request, actor_id=admin_staff.id,
                     actor_name=admin_staff.name, actor_role="Admin", detail="built-in admin")
        _activity_login(admin_staff.id, admin_staff.name, "Admin", request, ok=True)
        db.add(models.UsageSession(staff_id=admin_staff.id, staff_name=admin_staff.name, staff_role="Admin"))
        db.commit()
        return LoginResponse(
            access_token=token,
            id=admin_staff.id,
            name=admin_staff.name,
            email=ADMIN_USERNAME,
            software_designation="Admin",
            staff_id=admin_staff.staff_id,
            photo_url=admin_staff.photo_url,
            preferred_name=admin_staff.preferred_name,
        )

    # ── Device lock (staff only; hardcoded admin returned earlier and skips this) ──
    # Gated by DEVICE_LOCK_ENABLED in .env — when off, no binding/cookie/lockout.
    # Each account may bind up to N devices: regular staff N=1, Admins
    # N=ADMIN_DEVICE_LIMIT (they use the desktop web app AND the mobile app, which
    # are separate clients that cannot share a cookie). The device token is read
    # from the httpOnly cookie (web) or the X-Device-Id header (native mobile).
    if settings_store.device_lock_enabled(db):
        is_admin = (member.software_designation or "") == "Admin"
        limit = settings_store.admin_device_limit(db) if is_admin else settings_store.staff_device_limit(db)
        # Device token comes from the cookie (web) or the X-Device-Id header (mobile).
        if app_device:
            device_token, device_kind = app_device.strip(), "web"
        elif request.headers.get(DEVICE_HEADER):
            device_token, device_kind = request.headers.get(DEVICE_HEADER).strip(), "mobile"
        else:
            device_token, device_kind = "", "web"
        devices = parse_devices(member.device_hash)
        known = {d["h"] for d in devices}
        bind_cookie = False

        if device_token and hash_device_token(device_token) in known:
            pass  # already-bound device → allow
        elif len(devices) < limit:
            # Room for another device → bind this one.
            if not device_token:
                # Web first-visit with no id yet: mint one and set it as a cookie.
                device_token = new_device_token()
                bind_cookie = True
            device_os = (request.headers.get("X-Device-OS") or "").strip()[:40]
            devices.append({
                "h": hash_device_token(device_token),
                "kind": device_kind,
                "os": device_os or None,
                "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            })
            member.device_hash = serialize_devices(devices)
            db.commit()
        else:
            record_audit("login.failure", outcome="failure", request=request,
                         actor_id=member.id, actor_name=member.name, detail="device limit reached")
            _activity_login(member.id, member.name, member.software_designation, request, ok=False)
            raise HTTPException(
                status_code=403,
                detail=(
                    "This account is already active on the maximum number of devices "
                    f"({limit}). Ask an Admin to reset its device binding."
                ),
            )

        if bind_cookie:
            response.set_cookie(
                key=DEVICE_COOKIE,
                value=device_token,
                httponly=True,
                secure=IS_PRODUCTION,   # local HTTP dev sends over plain HTTP
                samesite="lax",
                path="/",
                max_age=DEVICE_MAX_AGE,
            )
    # ── End device lock ──────────────────────────────────────────────────────────

    role = member.software_designation or "Trip Sheet Register"
    token = create_access_token(user_id=member.id, name=member.name, role=role, staff_id=member.staff_id, token_version=member.token_version or 0)
    record_audit("login.success", request=request, actor_id=member.id,
                 actor_name=member.name, actor_role=role)
    _activity_login(member.id, member.name, role, request, ok=True)
    db.add(models.UsageSession(staff_id=member.id, staff_name=member.name, staff_role=role))
    db.commit()
    return LoginResponse(
        access_token=token,
        id=member.id,
        name=member.name,
        email=member.email or member.username or "",
        software_designation=role,
        staff_id=member.staff_id,
        photo_url=member.photo_url,
        preferred_name=member.preferred_name,
    )


@router.get("/audit-logs")
def get_audit_logs(
    skip: int = 0,
    limit: int = 50,
    event: str | None = None,
    user_filter: str | None = Query(default=None, alias="user"),
    ip_filter: str | None = Query(default=None, alias="ip"),
    date_from: str | None = Query(default=None),
    date_to: str | None = Query(default=None),
    db: Session = Depends(get_db),
    user: TokenUser = Depends(get_current_user),
):
    """Return paginated audit log entries. Admin only."""
    if user.role != "Admin":
        raise HTTPException(403, "Admin only")
    q = db.query(models.AuditLog).order_by(models.AuditLog.id.desc())
    if event:
        q = q.filter(models.AuditLog.event == event)
    if user_filter:
        q = q.filter(models.AuditLog.actor_name.ilike(f"%{user_filter}%"))
    if ip_filter:
        q = q.filter(models.AuditLog.ip_address.ilike(f"%{ip_filter}%"))
    if date_from:
        q = q.filter(func.date(models.AuditLog.created_at) >= date_from)
    if date_to:
        q = q.filter(func.date(models.AuditLog.created_at) <= date_to)
    total = q.count()
    rows = q.offset(skip).limit(limit).all()
    return {
        "total": total,
        "items": [
            {
                "id": r.id,
                "event": r.event,
                "outcome": r.outcome,
                "actor_name": r.actor_name,
                "actor_role": r.actor_role,
                "resource": r.resource,
                "ip_address": r.ip_address,
                "detail": r.detail,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in rows
        ],
    }


@router.get("/lockouts")
def get_lockouts(user: TokenUser = Depends(get_current_user)):
    """Return currently active login lockouts (IP + username). Admin only."""
    if user.role != "Admin":
        raise HTTPException(403, "Admin only")
    now = time.time()
    active = []
    for key, attempts in list(_failed_attempts.items()):
        recent = [t for t in attempts if now - t < LOCKOUT_SECONDS]
        if len(recent) >= MAX_ATTEMPTS:
            remaining_sec = int(LOCKOUT_SECONDS - (now - recent[0]))
            ip, username = key.split("|", 1)
            active.append({
                "ip_address": ip,
                "username": username,
                "failed_attempts": len(recent),
                "locked_until_seconds": max(remaining_sec, 0),
            })
    return {"items": active}


class ResetLockoutRequest(BaseModel):
    ip_address: str
    username: str


@router.post("/lockouts/reset", status_code=204)
def reset_lockout(payload: ResetLockoutRequest, request: Request, user: TokenUser = Depends(get_current_user)):
    """Admin manually clears a lockout for a specific IP + username pair."""
    if user.role != "Admin":
        raise HTTPException(403, "Admin only")
    key = _lockout_key(payload.ip_address, payload.username)
    _clear_failures(key)
    record_audit(
        "lockout.reset",
        request=request,
        actor_id=user.id,
        actor_name=user.name,
        actor_role=user.role,
        resource=f"{payload.ip_address}|{payload.username}",
        detail="admin manually cleared lockout",
    )


class RefreshResponse(BaseModel):
    access_token: str


@router.post("/refresh", response_model=RefreshResponse)
def refresh(request: Request, user: TokenUser = Depends(get_current_user)):
    """A fresh token for the same login while it's in use, so people working
    longer than the token's 12 hours aren't logged out mid-work. The current
    token must still be valid (not expired, frozen, revoked or force-logged-
    out: get_current_user checks all of these), and SESSION_MAX_DAYS after the
    password was typed it stops renewing. The old token is left to run out on
    its own: if this reply is lost on a weak connection, the page still has a
    working one and simply tries again later."""
    claims = decode_token(request.headers.get("Authorization", "").removeprefix("Bearer ").strip())
    login_at = int(claims.get("login_at") or claims.get("iat") or 0)
    if time.time() - login_at > SESSION_MAX_DAYS * 86400:
        raise HTTPException(status_code=401, detail="Please log in again.")
    return RefreshResponse(access_token=create_access_token(
        user_id=user.id, name=user.name, role=user.role, staff_id=user.staff_id,
        token_version=int(claims.get("tv", 0)), login_at=login_at, sid=claims.get("sid")))


@router.post("/logout", status_code=204)
def logout(request: Request, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """Server-side logout: add this token's jti to the revocation denylist so a
    stolen-but-not-yet-expired token cannot be reused after the user logs out."""
    auth = request.headers.get("Authorization", "")
    token = auth.removeprefix("Bearer ").strip()
    try:
        claims = decode_token(token)
        for key in ("jti", "sid"):       # sid: the tokens this login was renewed into
            if claims.get(key):
                revoke_token(claims[key])
    except Exception:  # noqa: BLE001 — logout is best-effort; already-invalid tokens are fine
        pass
    record_audit("logout", request=request, actor_id=user.id, actor_name=user.name, actor_role=user.role)
    if user.id is not None:
        session = (
            db.query(models.UsageSession)
            .filter(models.UsageSession.staff_id == user.id, models.UsageSession.logout_at.is_(None))
            .order_by(models.UsageSession.id.desc())
            .first()
        )
        if session:
            session.logout_at = datetime.now(timezone.utc)
            session.ended_reason = "logout"
            db.commit()
