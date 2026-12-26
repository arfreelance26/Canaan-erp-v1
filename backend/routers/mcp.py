"""Claude connector: HTTP endpoints (see backend/mcp_server for the parts).

    /.well-known/...     tells Claude where to sign in
    /oauth/register      Claude introduces itself
    /oauth/authorize     the Admin signs in and agrees
    /oauth/token         code -> tokens, and renewing them
    /oauth/revoke        disconnect
    /mcp                 the questions

Admin accounts only: checked at sign-in, at every renewal and on every call.
Everything answers 404 unless MCP_ENABLED=1. Sign-ins, refusals and each tool
call go to audit_logs."""
import json
import re
from urllib.parse import parse_qsl, urlencode

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool

import settings_store
from audit import record_audit
from database import SessionLocal
from mcp_server import clients, config, grants, protocol
from mcp_server.erp import Erp
from mcp_server.shaping import scrub
from mcp_server.pages import error_page, return_page, sign_in_page
from security import has_role


def _only_when_enabled() -> None:
    if not config.enabled():
        raise HTTPException(404, "Not Found")


router = APIRouter(tags=["Claude connector"], dependencies=[Depends(_only_when_enabled)])


async def _body(request: Request) -> bytes:
    """The request body, refused as soon as it passes the limit."""
    data = b""
    async for chunk in request.stream():
        data += chunk
        if len(data) > config.MAX_BODY_BYTES:
            raise HTTPException(413, "Request too large.")
    return data


async def _form(request: Request) -> dict[str, str]:
    try:
        pairs = parse_qsl((await _body(request)).decode(), keep_blank_values=True, max_num_fields=30)
    except ValueError:
        return {}
    fields = dict(pairs)
    return fields if len(fields) == len(pairs) else {}        # a repeated field is refused (RFC 6749 §3.1)


def _in_session(work, *args, **kwargs):
    with SessionLocal() as db:
        return work(db, *args, **kwargs)


# ── Discovery ───────────────────────────────────────────────────────────────

@router.get("/.well-known/oauth-protected-resource")
@router.get("/.well-known/oauth-protected-resource/mcp")
async def protected_resource():
    return {
        "resource": config.resource_url(), "authorization_servers": [config.base_url()],
        "scopes_supported": [*config.scope(config.write_enabled()).split()], "bearer_methods_supported": ["header"], "resource_name": config.SERVER_TITLE,
    }


@router.get("/.well-known/oauth-authorization-server")
async def authorization_server():
    base = config.base_url()
    return {
        "issuer": base,
        "authorization_endpoint": f"{base}/oauth/authorize", "token_endpoint": f"{base}/oauth/token",
        "registration_endpoint": f"{base}/oauth/register", "revocation_endpoint": f"{base}/oauth/revoke",
        "response_types_supported": ["code"], "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"], "revocation_endpoint_auth_methods_supported": ["none"],
        "scopes_supported": [*config.scope(config.write_enabled()).split()], "authorization_response_iss_parameter_supported": True,
    }


@router.post("/oauth/register", status_code=201)
async def register(request: Request):
    try:
        data = json.loads(await _body(request))
        if not isinstance(data, dict):
            raise ValueError
    except ValueError:
        return JSONResponse({"error": "invalid_client_metadata", "error_description": "Send a JSON object."}, 400)
    try:
        client = clients.register(data.get("client_name"), data.get("redirect_uris"))
    except clients.ClientError as exc:
        return JSONResponse({"error": "invalid_redirect_uri", "error_description": str(exc)}, 400)
    return JSONResponse({
        "client_id": client.id, "client_name": client.name, "redirect_uris": list(client.redirect_uris),
        "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
        "token_endpoint_auth_method": "none", "scope": config.scope(config.write_enabled()),
    }, 201)


# ── Signing in ──────────────────────────────────────────────────────────────

_REQUEST_FIELDS = ("response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource")


def _return_to(redirect_uri: str, state: str | None, **result) -> Response:
    query = {**result, "iss": config.base_url(), **({"state": state} if state else {})}
    return return_page(f"{redirect_uri}?{urlencode(query)}")


def _same_resource(value: str | None) -> bool:
    return value is None or value.rstrip("/") in (config.resource_url(), config.base_url())


def _check_request(fields: dict[str, str]):
    """(client, None) or (None, the reply). Until the return address is known to be
    Claude's, problems are shown here and nobody is sent anywhere."""
    try:
        client = clients.load(fields.get("client_id", ""))
    except ValueError:
        return None, error_page("The app asking to connect isn't known to this ERP.")
    redirect = fields.get("redirect_uri", "")
    if not clients.redirect_matches(client, redirect):
        return None, error_page("The app gave a return address that isn't its own.")
    state, error = fields.get("state"), None
    if fields.get("response_type") != "code":
        error = ("unsupported_response_type", "Only response_type=code is supported.")
    elif fields.get("code_challenge_method") != "S256" or not re.fullmatch(r"[A-Za-z0-9_-]{43}", fields.get("code_challenge", "")):
        error = ("invalid_request", "PKCE with S256 is required.")
    elif not _same_resource(fields.get("resource")):
        error = ("invalid_target", "Unknown resource.")
    if error:
        return None, _return_to(redirect, state, error=error[0], error_description=error[1])
    return client, None


@router.get("/oauth/authorize")
async def authorize_page(request: Request):
    pairs = request.query_params.multi_items()
    fields = {k: v for k, v in pairs if k in _REQUEST_FIELDS}
    if len(fields) != sum(k in _REQUEST_FIELDS for k, _ in pairs):
        return error_page("The request to connect is malformed.")
    client, reply = _check_request(fields)
    return reply or sign_in_page(client, fields)


def _sign_in(db, request: Request, client: clients.Client, fields: dict[str, str], params: dict[str, str]) -> Response:
    from routers.auth import check_credentials
    username, password = fields.get("username", "").strip(), fields.get("password", "")
    if not username or not password:
        return sign_in_page(client, params, "Enter your username and password.", 400)
    try:
        person, builtin = check_credentials(db, request, username, password)
    except HTTPException as exc:
        return sign_in_page(client, params, str(exc.detail), exc.status_code)

    def refuse(message: str, why: str) -> Response:
        record_audit("mcp.connect", outcome="denied", request=request, actor_id=person.id, actor_name=person.name,
                     actor_role=person.software_designation, resource=client.name, detail=why)
        return sign_in_page(client, params, message, 403)

    if not has_role(person.software_designation, "Admin"):
        return refuse("Only Admin accounts can connect Claude.", "not an Admin")
    if not builtin and settings_store.device_lock_enabled(db) and not _known_device(request, person):
        return refuse("Log in to the ERP in this browser first, then connect again.", "device not registered")

    code = grants.start(db, staff_pk=person.id, login_kind=grants.BUILTIN if builtin else grants.STAFF,
                        client_id=client.id, client_name=client.name, redirect_uri=params["redirect_uri"],
                        code_challenge=params["code_challenge"], can_write=config.write_enabled())
    return _return_to(params["redirect_uri"], params.get("state"), code=code)


def _known_device(request: Request, person) -> bool:
    """The device lock holds here too. This page never registers a device: the
    ERP login does, and its cookie is on this same address."""
    from routers.auth import DEVICE_COOKIE, hash_device_token, parse_devices
    token = (request.cookies.get(DEVICE_COOKIE) or "").strip()
    return bool(token) and hash_device_token(token) in {d["h"] for d in parse_devices(person.device_hash)}


@router.post("/oauth/authorize")
async def authorize(request: Request):
    fields = await _form(request)
    params = {k: fields[k] for k in _REQUEST_FIELDS if k in fields}
    client, reply = _check_request(params)
    if reply:
        return reply
    if fields.get("decision") != "allow":
        return _return_to(params["redirect_uri"], params.get("state"), error="access_denied")
    return await run_in_threadpool(_in_session, _sign_in, request, client, fields, params)


# ── Tokens ──────────────────────────────────────────────────────────────────

def _token_error(error: str, description: str) -> JSONResponse:
    return JSONResponse({"error": error, "error_description": description}, 400, headers={"Cache-Control": "no-store"})


@router.post("/oauth/token")
async def token(request: Request):
    f = await _form(request)
    kind, client_id = f.get("grant_type"), f.get("client_id", "")
    if kind not in ("authorization_code", "refresh_token"):
        return _token_error("unsupported_grant_type" if kind else "invalid_request", "Use authorization_code or refresh_token.")
    if not _same_resource(f.get("resource")):
        return _token_error("invalid_target", "Unknown resource.")
    try:
        if kind == "refresh_token":
            reply = await run_in_threadpool(_in_session, grants.refresh, token=f.get("refresh_token", ""), client_id=client_id)
        else:
            reply, admin = await run_in_threadpool(
                _in_session, grants.exchange_code, code=f.get("code", ""), client_id=client_id,
                redirect_uri=f.get("redirect_uri", ""), verifier=f.get("code_verifier", ""))
            await run_in_threadpool(record_audit, "mcp.connect", request=request, actor_id=admin.id, actor_name=admin.name,
                                    actor_role=admin.role, resource=admin.client_name, detail=f"connection {admin.grant_id}")
    except grants.InvalidGrant as exc:
        await run_in_threadpool(record_audit, "mcp.token", outcome="failure", request=request, detail=f"{kind}: {exc}")
        return _token_error("invalid_grant", str(exc))
    return JSONResponse(reply, headers={"Cache-Control": "no-store"})


@router.post("/oauth/revoke")
async def revoke(request: Request):
    """Always 200, as RFC 7009 asks: it doesn't say whether the token existed."""
    f = await _form(request)
    grant = await run_in_threadpool(_in_session, _revoke, f.get("token", ""), f.get("client_id", ""))
    if grant:
        await run_in_threadpool(record_audit, "mcp.disconnect", request=request, actor_id=grant[0], actor_name=grant[1],
                                actor_role="Admin", resource=grant[2])
    return Response(status_code=200)


def _revoke(db, value: str, client_id: str) -> tuple | None:
    grant = grants.revoke_by_token(db, token=value, client_id=client_id)
    return (grant.staff_id, grant.staff_name, grant.client_name) if grant else None


# ── The MCP endpoint ────────────────────────────────────────────────────────

def _please_sign_in(had_token: bool) -> JSONResponse:
    challenge = (f'Bearer resource_metadata="{config.base_url()}/.well-known/oauth-protected-resource/mcp", scope="{config.scope(config.write_enabled())}"'
                 + (', error="invalid_token"' if had_token else ""))
    return JSONResponse({"detail": "Sign in to the ERP as an Admin to use this."}, 401, headers={"WWW-Authenticate": challenge})


@router.post("/mcp")
async def mcp(request: Request):
    """Only POST: there are no event streams or sessions, so GET and DELETE are 405."""
    origin = request.headers.get("origin")
    if origin and origin.rstrip("/") not in config.allowed_origins():
        raise HTTPException(403, "This origin isn't allowed.")
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    admin = None
    if scheme.lower() == "bearer":
        admin = await run_in_threadpool(_in_session, grants.authenticate, value.strip())
    if admin is None:
        return _please_sign_in(bool(value))

    try:
        message = json.loads(await _body(request))
    except (ValueError, RecursionError):
        return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": protocol.PARSE_ERROR, "message": "Not valid JSON."}}, 400)
    reply = await protocol.handle(message, request.headers, Erp(request.app, admin))
    if reply.tool:
        asked = json.dumps(scrub(message["params"].get("arguments") or {}), ensure_ascii=False, default=str)[:4000]
        await run_in_threadpool(record_audit, "mcp.tool", outcome=reply.outcome, request=request, actor_id=admin.id,
                                actor_name=admin.name, actor_role=admin.role, resource=reply.tool,
                                detail=f"connection {admin.grant_id} {asked}")
    return Response(status_code=reply.status) if reply.body is None else JSONResponse(reply.body, reply.status)
