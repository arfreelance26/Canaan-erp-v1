"""The assistant's chat (ai_chat/): one request per turn. Look-ups are run by the
browser between turns, through the ERP's own endpoints and that person's login."""
import json
import os
import re
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

import models
from ai_chat import tools
from ai_fill import gemini
from database import get_db
from security import TokenUser, get_current_user

router = APIRouter(prefix="/ai-chat", tags=["AI assistant"])

STEP_TYPES = {"user_input", "model_output", "thought", "function_call", "function_result"}
MAX_SIZE = 400_000          # characters of the whole conversation, look-up results included
_PAGE = re.compile(r"/[a-z0-9/-]{0,80}")


class TurnIn(BaseModel):
    steps: list[dict] = Field(..., min_length=1, max_length=80)          # the conversation, in Gemini's own shape
    tools: list[str] = Field(default_factory=list, max_length=30)        # look-ups this person's role has
    pages: dict[str, str] = Field(default_factory=dict)                  # address -> name of the pages they can open


def enabled() -> bool:
    return gemini.enabled() and (os.getenv("GEMINI_CHAT") or "1").strip() != "0"


def _within_limits(db: Session, user: TokenUser) -> None:
    if not enabled():
        raise HTTPException(503, "The assistant isn't switched on yet.")
    R, now = models.AiRead, datetime.now(timezone.utc).replace(tzinfo=None)
    if db.query(R.id).filter(R.kind == "chat", R.staff_id == user.id, R.staff_name == user.name, R.created_at > now - timedelta(hours=1)).count() >= gemini.HOURLY_CHATS:
        raise HTTPException(429, "You've asked a lot in the last hour. Wait a little, then ask again.")
    if db.query(R.id).filter(R.kind == "chat", R.created_at > now - timedelta(days=1)).count() >= gemini.daily_chats():
        raise HTTPException(429, "The assistant has reached today's limit. Try again tomorrow.")


@router.get("/status")
def status():
    return {"enabled": enabled()}


@router.post("/turn")
def turn(body: TurnIn, db: Session = Depends(get_db), user: TokenUser = Depends(get_current_user)):
    """The assistant's next steps: its answer, or look-ups to run and send back."""
    _within_limits(db, user)
    if any(s.get("type") not in STEP_TYPES for s in body.steps) or body.steps[-1]["type"] not in ("user_input", "function_result"):
        raise HTTPException(422, "This conversation can't be continued. Start a new one.")
    if len(json.dumps(body.steps, ensure_ascii=False)) > MAX_SIZE:
        raise HTTPException(413, "This conversation has become too long. Start a new one.")
    pages = {href: label[:60] for href, label in list(body.pages.items())[:120] if _PAGE.fullmatch(href)}

    # Written down before Google is asked, so every request counts, and the
    # database isn't held while waiting for the answer.
    row = models.AiRead(kind="chat", status="reading", staff_id=user.id, staff_name=user.name, staff_role=user.role)
    db.add(row)
    db.commit()
    row_id = row.id
    db.commit()
    kept: dict = {"status": "failed", "problem": "unexpected error"}
    try:
        answer = gemini.converse(tools.system(user.role), body.steps, tools.tools_for(body.tools, pages))
        kept = {"status": "done", "model": answer.model, "input_tokens": answer.input_tokens,
                "output_tokens": answer.output_tokens, "millis": answer.millis}
        return {"steps": answer.steps}
    except gemini.AiError as exc:
        kept["problem"] = str(exc)[:300]
        raise HTTPException(502, str(exc))
    finally:
        db.query(models.AiRead).filter(models.AiRead.id == row_id).update(kept)
        db.commit()
