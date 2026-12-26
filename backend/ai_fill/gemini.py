"""Requests to Google's Gemini: `read` (text and pictures in, JSON of a given shape
out: form filling) and `converse` (one turn of the assistant's chat, ai_chat/).

Plain HTTPS (the Interactions API): Google's own Python package needs a newer
Pydantic than this backend runs. The key is GEMINI_API_KEY in backend/.env and
never reaches the browser. store=false: Google keeps no conversation for us.

Settings (backend/.env): GEMINI_API_KEY, GEMINI_ENABLED (0 switches it off),
GEMINI_MODEL, GEMINI_DAILY_READS, GEMINI_DAILY_CHATS."""
from __future__ import annotations

import base64
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from http.client import HTTPException
from typing import Callable, Iterable, Iterator

_log = logging.getLogger("canaan.ai")

URL = "https://generativelanguage.googleapis.com/v1beta/interactions"
API_REVISION = "2026-05-20"
DEFAULT_MODEL = "gemini-3.8-flash"
TIMEOUT_S = 90                 # for the whole reading, a second try included
MAX_OUTPUT_TOKENS = 16_000     # thinking counts too
MAX_CHAT_TOKENS = 4_000
MAX_WORK_TOKENS = 10_000       # an Admin's chat: a whole trip sheet can be in one call
HOURLY_READS = 40              # one person; normal use never comes close
HOURLY_INVOICES = 150          # one person; Accounts can do a day's invoices in one go
HOURLY_CHATS = 60              # one person; a question takes 1 to 5 requests
HOURLY_ADMIN_CHATS = 200       # a booking takes 5 to 10
_slots = threading.BoundedSemaphore(3)      # slow calls mustn't take every worker


class AiError(Exception):
    """A plain-language reason nothing was read (shown to the user)."""


@dataclass
class Reading:
    data: dict
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
    millis: int = 0


@dataclass
class Picture:
    data: bytes
    mime: str = "image/jpeg"
    name: str = ""
    size: int = field(init=False)

    def __post_init__(self):
        self.size = len(self.data)


@dataclass
class Turn:
    """What the model answered: its steps exactly as sent (they go back with the next request)."""
    steps: list[dict]
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
    millis: int = 0


def model() -> str:
    return (os.getenv("GEMINI_MODEL") or "").strip() or DEFAULT_MODEL


def _limit(name: str, usual: int) -> int:
    try:
        return max(0, int(os.getenv(name) or usual))
    except ValueError:
        return usual


def daily_reads() -> int:
    return _limit("GEMINI_DAILY_READS", 300)


def daily_chats() -> int:
    return _limit("GEMINI_DAILY_CHATS", 1000)


def enabled() -> bool:
    return bool((os.getenv("GEMINI_API_KEY") or "").strip()) and (os.getenv("GEMINI_ENABLED") or "1").strip() != "0"


def read(system: str, text: str, pictures: list[Picture], schema: dict, *, thinking: str = "low") -> Reading:
    """What the text and pictures say, in the shape of `schema`. AiError if it couldn't be read."""
    if not enabled():
        raise AiError("Reading with AI isn't switched on. Fill in the form by hand.")
    body = {
        "model": model(), "system_instruction": system, "store": False,
        "generation_config": {"thinking_level": thinking, "max_output_tokens": MAX_OUTPUT_TOKENS},
        "response_format": {"type": "text", "mime_type": "application/json", "schema": schema},
        "input": [{"type": "text", "text": text},
                  *({"type": "image", "mime_type": p.mime, "data": base64.b64encode(p.data).decode(), "resolution": "high"} for p in pictures)],
    }
    began = time.monotonic()
    with _slot():
        reply = _ask(body, began + TIMEOUT_S, " Fill in the form by hand for now.", _post)
    return Reading(data=_json(reply), **_used(body, reply, began))


def converse(system: str, steps: list[dict], tools: list[dict], *, working: bool = False) -> Iterator[str | Turn]:
    """The next turn of a chat: the answer's words as they are written, then the whole Turn (an
    answer, or function calls to be run first). `steps` is the whole conversation.
    `working`: it does things in the ERP, which needs more thought and longer calls than a question."""
    if not enabled():
        raise AiError("The assistant isn't switched on yet.")
    body = {
        "model": model(), "system_instruction": system, "store": False, "stream": True,
        # Thinking costs as much as the answer. Only the Lite models have a level below "low".
        "generation_config": {"thinking_level": "minimal" if "lite" in model() and not working else "low",
                              "max_output_tokens": MAX_WORK_TOKENS if working else MAX_CHAT_TOKENS},
        "input": steps, **({"tools": tools} if tools else {}),
    }
    began = time.monotonic()
    building, ended = _Steps(), {}
    with _slot(), closing(_ask(body, began + TIMEOUT_S, "", _open)) as answer:
        try:
            for event in _events(answer):
                if event.get("event_type") == "interaction.completed":
                    ended = event.get("interaction") or {}
                elif event.get("event_type") == "error":
                    ended = {"status": "failed", "errors": event.get("error")}
                    break
                elif words := building.add(event):
                    yield words
                if time.monotonic() > began + TIMEOUT_S:
                    ended = {"status": "too slow"}
                    break
        except (OSError, HTTPException, ValueError) as exc:
            _log.warning("Gemini's answer broke off: %s", type(exc).__name__)
            raise AiError("The answer broke off. Try asking again.") from exc
    answered = building.done()
    calls = any(s.get("type") == "function_call" for s in answered)
    if ended.get("status") not in ("completed", "requires_action") or not (calls or _text({"steps": answered}).strip()):
        _log.warning("Gemini chat ended as %s: %s", ended.get("status"), str(ended.get("errors"))[:300])
        raise AiError("The assistant couldn't finish this answer. Try asking again, in a simpler way.")
    yield Turn(steps=answered, **_used(body, ended, began))


class _Steps:
    """Puts the model's steps back together from the pieces of a stream. They must go back to
    Google exactly as they were made, thought signatures included."""

    def __init__(self):
        self.steps: dict[int, dict] = {}
        self.arguments: dict[int, str] = {}

    def add(self, event: dict) -> str:
        """Takes one event in; returns the words of the answer it brought, if any."""
        kind, i = event.get("event_type"), event.get("index")
        if kind == "step.start":
            self.steps[i] = dict(event.get("step") or {})
            return _text({"steps": [self.steps[i]]})
        if kind != "step.delta" or i not in self.steps:
            return ""
        step, delta = self.steps[i], event.get("delta") or {}
        if delta.get("type") == "text":
            content = step["content"] = list(step.get("content") or [])
            if content and content[-1].get("type") == "text":
                content[-1] = {**content[-1], "text": (content[-1].get("text") or "") + (delta.get("text") or "")}
            else:
                content.append({"type": "text", "text": delta.get("text") or ""})
            return (delta.get("text") or "") if step.get("type") == "model_output" else ""
        if delta.get("type") == "thought_signature":
            step["signature"] = delta.get("signature") or ""
        elif delta.get("type") == "arguments_delta":
            self.arguments[i] = self.arguments.get(i, "") + (delta.get("arguments") or "")
        return ""

    def done(self) -> list[dict]:
        for i, said in self.arguments.items():
            try:
                self.steps[i]["arguments"] = json.loads(said) if said.strip() else {}
            except ValueError as exc:
                raise AiError("The assistant couldn't finish this answer. Try asking again, in a simpler way.") from exc
        return [self.steps[i] for i in sorted(self.steps)]


def _events(lines: Iterable[bytes]) -> Iterator[dict]:
    """The events of a server-sent stream ("data: {...}" lines, ended by "data: [DONE]")."""
    for line in lines:
        said = line.decode("utf-8").strip()
        if said == "data: [DONE]":
            return
        if said.startswith("data:"):
            yield json.loads(said[5:])


@contextmanager
def _slot():
    if not _slots.acquire(timeout=10):
        raise AiError("The AI is answering several people just now. Try again in a minute.")
    try:
        yield
    finally:
        _slots.release()


def _used(body: dict, reply: dict, began: float) -> dict:
    usage = reply.get("usage") or {}
    return {"model": body["model"], "input_tokens": int(usage.get("total_input_tokens") or 0),
            "output_tokens": int(usage.get("total_output_tokens") or 0) + int(usage.get("total_thought_tokens") or 0),
            "millis": int((time.monotonic() - began) * 1000)}


def _ask(body: dict, until: float, instead: str, send: Callable):
    """The request (`send` is _post or _open), tried once more when Google is only busy. `instead`: what the person can do without the AI."""
    for last in (False, True):
        try:
            return send(body, max(5.0, until - time.monotonic()))
        except urllib.error.HTTPError as exc:
            said = exc.read().decode("utf-8", "replace")[:500]
            _log.warning("Gemini answered %s: %s", exc.code, said)
            if exc.code in (401, 403):
                raise AiError(f"The assistant isn't available just now. Tell the Admin.{instead}") from exc
            if exc.code not in (408, 429, 500, 502, 503, 504):
                raise AiError(f"The AI couldn't take this request. Tell the Admin.{instead}") from exc
            if last or until - time.monotonic() < 15:
                raise AiError(f"The AI is busy just now. Try again in a minute.{instead}") from exc
            time.sleep(2)
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            _log.warning("Gemini couldn't be reached: %s", type(exc).__name__)
            raise AiError(f"The AI didn't answer. Try again in a minute.{instead}") from exc
    raise AssertionError("unreachable")


def _open(body: dict, timeout: float):
    """POST -> the answer, to be read as it arrives. Tests replace this and _post."""
    request = urllib.request.Request(URL, data=json.dumps(body).encode(), method="POST", headers={
        "Content-Type": "application/json", "Api-Revision": API_REVISION, "User-Agent": "erp-backend",
        "x-goog-api-key": (os.getenv("GEMINI_API_KEY") or "").strip()})
    return urllib.request.urlopen(request, timeout=timeout)


def _post(body: dict, timeout: float) -> dict:
    """POST -> JSON."""
    with _open(body, timeout) as answer:
        return json.loads(answer.read().decode("utf-8"))


def _text(reply: dict) -> str:
    return "".join(c.get("text") or "" for step in reply.get("steps") or [] if step.get("type") == "model_output"
                   for c in step.get("content") or [] if c.get("type") == "text")


def _json(reply: dict) -> dict:
    text = _text(reply)
    if reply.get("status") != "completed":
        _log.warning("Gemini reading ended as %s: %s", reply.get("status"), str(reply.get("errors"))[:300])
        raise AiError("The AI couldn't finish reading this. Try fewer or clearer pictures, or fill in the form by hand.")
    try:
        data = json.loads(text)
    except ValueError:
        data = None
    if not isinstance(data, dict):
        _log.warning("Gemini's reading wasn't the JSON asked for")
        raise AiError("The AI's reading couldn't be used. Try again, or fill in the form by hand.")
    return data
