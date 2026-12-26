"""The assistant's chat (ai_chat/).

    /turn                  one request to the AI: its answer, or tools to run first
    /tool                  runs one of the person's tools, as them
    /changes/{id}/save     an Admin pressed Save on a change it prepared

An Admin has the connector's tools (ai_chat/connector.py), everyone else the
look-ups of their role (ai_chat/role_tools.py). Which it is comes from the
database on every call, never from what the browser sends."""
import json
import logging
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Iterator

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

import models
from ai_chat import connector, role_edits, role_tools, tools
from ai_fill import gemini
from audit import record_audit
from database import SessionLocal, get_db
from mcp_server import grants
from mcp_server.erp import Erp, ErpError
from mcp_server.shaping import scrub
from security import TokenUser, get_current_user, has_role

_log = logging.getLogger("canaan.ai")

router = APIRouter(prefix="/ai-chat", tags=["AI assistant"])

STEP_TYPES = {"user_input", "model_output", "thought", "function_call", "function_result"}
MAX_SIZE = 150_000          # characters of the whole conversation, look-up results included
MAX_PICTURES, MAX_PICTURE_SIZE = 8, 3_000_000          # characters of base64, each
PICTURE_TYPES = {"image/jpeg", "image/png", "image/webp"}
_PAGE = re.compile(r"/[a-z0-9/-]{0,80}")


class TurnIn(BaseModel):
    steps: list[dict] = Field(..., min_length=1, max_length=80)          # the conversation, in Gemini's own shape
    pages: dict[str, str] = Field(default_factory=dict)                  # address -> name of the pages they can open


class ToolIn(BaseModel):
    name: str = Field(..., max_length=60)
    arguments: dict = Field(default_factory=dict)


def enabled() -> bool:
    return gemini.enabled() and (os.getenv("GEMINI_CHAT") or "1").strip() != "0"


def _within_limits(db: Session, user: TokenUser, most: int) -> None:
    if not enabled():
        raise HTTPException(503, "The assistant isn't switched on yet.")
    R, now = models.AiRead, datetime.now(timezone.utc).replace(tzinfo=None)
    if db.query(R.id).filter(R.kind == "chat", R.staff_id == user.id, R.staff_name == user.name, R.created_at > now - timedelta(hours=1)).count() >= most:
        raise HTTPException(429, "You've asked a lot in the last hour. Wait a little, then ask again.")
    if db.query(R.id).filter(R.kind == "chat", R.created_at > now - timedelta(days=1)).count() >= gemini.daily_chats():
        raise HTTPException(429, "The assistant has reached today's limit. Try again tomorrow.")


def person_signed_in(user: TokenUser = Depends(get_current_user)) -> role_tools.Person:
    """Their role as the database has it now, not as it was when they logged in."""
    with SessionLocal() as db:
        person = role_tools.person_signed_in(db, user.id)
    if person is None:
        raise HTTPException(403, "The assistant needs your own staff login. Log out and log in again.")
    return person


@router.get("/status")
def status(db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    return {"enabled": enabled(), "connector": grants.admin_signed_in(db, user.id) is not None}


def _without_pictures(steps: list[dict]) -> list[dict]:
    """The same steps with each picture's data taken out, for measuring. 422 for a picture Google wouldn't take."""
    count, out = 0, []
    for step in steps:
        step = dict(step)
        for part in ("content", "result"):
            if not isinstance(step.get(part), list):
                continue
            items = []
            for item in step[part]:
                if isinstance(item, dict) and item.get("type") == "image":
                    count += 1
                    data = item.get("data")
                    if count > MAX_PICTURES or item.get("mime_type") not in PICTURE_TYPES or not isinstance(data, str) or len(data) > MAX_PICTURE_SIZE:
                        raise HTTPException(422, f"These photos can't be read. Give at most {MAX_PICTURES}, as JPG, PNG or WEBP.")
                    item = {**item, "data": ""}
                items.append(item)
            step[part] = items
        out.append(step)
    return out


@router.post("/turn")
def turn(body: TurnIn, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user), person: role_tools.Person = Depends(person_signed_in)):
    """The assistant's next steps: its answer as it's written, or tools to run and send back."""
    working = has_role(person.role, "Admin")
    _within_limits(db, user, gemini.HOURLY_ADMIN_CHATS if working else gemini.HOURLY_CHATS)
    if any(s.get("type") not in STEP_TYPES for s in body.steps) or body.steps[-1]["type"] not in ("user_input", "function_result"):
        raise HTTPException(422, "This conversation can't be continued. Start a new one.")
    if len(json.dumps(_without_pictures(body.steps), ensure_ascii=False)) > MAX_SIZE:
        raise HTTPException(413, "This conversation has become too long. Start a new one.")
    if working:
        asked = gemini.converse(connector.system(person.role), body.steps, connector.tools(), working=True)
    else:
        pages = {href: label[:60] for href, label in list(body.pages.items())[:120] if _PAGE.fullmatch(href)}
        asked = gemini.converse(tools.system(person.role, role_tools.names_for(person.role)), body.steps, role_tools.tools_for(person.role, pages))

    # Written down before Google is asked, so every request counts, and the
    # database isn't held while waiting for the answer.
    row = models.AiRead(kind="chat", status="reading", staff_id=user.id, staff_name=user.name, staff_role=user.role)
    db.add(row)
    db.commit()
    row_id = row.id
    db.commit()
    return StreamingResponse(_lines(row_id, asked), media_type="application/x-ndjson", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


def _lines(row_id: int, turn: Iterator[str | gemini.Turn]) -> Iterator[str]:
    """One JSON object a line: {"text"} for each piece of the answer as it's written,
    then {"steps"} (everything, to be sent back next time) or {"error"}."""
    line = lambda **said: json.dumps(said, ensure_ascii=False) + "\n"
    kept: dict = {"status": "failed", "problem": "stopped"}
    try:
        for part in turn:
            if isinstance(part, str):
                yield line(text=part)
                continue
            kept = {"status": "done", "model": part.model, "input_tokens": part.input_tokens,
                    "output_tokens": part.output_tokens, "millis": part.millis}
            yield line(steps=part.steps)
    except gemini.AiError as exc:
        kept["problem"] = str(exc)[:300]
        yield line(error=str(exc))
    except Exception:
        _log.exception("the assistant's answer failed")
        kept["problem"] = "unexpected error"
        yield line(error="Something went wrong on our side. Please try again.")
    finally:
        turn.close()
        with SessionLocal() as db:       # its own session: the request's may be closed by now
            db.query(models.AiRead).filter(models.AiRead.id == row_id).update(kept)
            db.commit()


# ── Tools ───────────────────────────────────────────────────────────────────

@router.post("/tool")
async def tool(body: ToolIn, request: Request, person: role_tools.Person = Depends(person_signed_in)):
    """Runs one of this person's tools as them. Never saves: a change is only prepared here."""
    if not enabled():
        raise HTTPException(409, "The assistant isn't switched on yet.")
    if has_role(person.role, "Admin"):
        admin = await run_in_threadpool(_admin, person.id)
        reply = await connector.run(Erp(request.app, admin), body.name, body.arguments)
    else:
        reply = await role_tools.run(Erp(request.app, person), body.name, body.arguments)
    outcome = "denied" if reply.pop("denied", False) else "failure" if reply["failed"] else "success"
    await run_in_threadpool(record_audit, "ai_chat.tool", outcome=outcome, request=request, actor_id=person.id, actor_name=person.name,
                            actor_role=person.role, resource=body.name,
                            detail=json.dumps(scrub(connector.given(None, body.arguments)), ensure_ascii=False, default=str)[:4000])
    return reply


def _admin(staff_id: int) -> grants.Admin:
    with SessionLocal() as db:
        admin = grants.admin_signed_in(db, staff_id)
    if admin is None:
        raise HTTPException(403, "Only an Admin's assistant can do this.")
    return admin


# ── Changes ──────────────────────────────────────────────────────

@router.post("/changes/{change_id}/save")
async def save_change(change_id: str, request: Request, person: role_tools.Person = Depends(person_signed_in)):
    """Saves a change exactly as this person was shown it, once. What their role may change is checked again."""
    if not enabled():
        raise HTTPException(409, "The assistant isn't switched on yet.")
    if not re.fullmatch(r"[0-9a-f]{16}", change_id):
        raise HTTPException(404, "There is no such prepared change.")
    problem, reply = None, None
    try:
        if has_role(person.role, "Admin"):
            reply = await connector.save(Erp(request.app, await run_in_threadpool(_admin, person.id)), change_id)
        else:
            reply = await role_edits.save(Erp(request.app, person), change_id)
    except ErpError as exc:
        problem = str(exc)
    await run_in_threadpool(record_audit, "ai_chat.save", outcome="failure" if problem else "success", request=request,
                            actor_id=person.id, actor_name=person.name, actor_role=person.role, resource=change_id, detail=problem)
    if problem:
        raise HTTPException(409, problem)
    return reply
