"""Turns an endpoint's reply into an answer for Claude: only the fields asked
for, no personal or bank details, one page at a time, small enough to be read
whole. Never rounds, adds up or fills in a figure."""
import json
import re

from mcp_server.config import MAX_RESULT_CHARS

# Second line of defence: each tool already names the fields it returns.
# (A GSTIN contains the business's PAN.) Matched anywhere in a field's name, in any reply, at any depth.
_PRIVATE = re.compile(
    r"aadha?ar|password|passcode|secret|token|username|licen[cs]e_(number|no)|account_(number|no)|ifsc|loan_(number|no)|"
    r"bank_|^pan(_|$)|gstin|gst_(number|no)|^latitude$|^longitude$|(^|_)esi(_|$)|form_11|phone|mobile|contact|email|address|birth|(^|_)lat$|(^|_)lon$|"
    r"device|photo|avatar|_url$|file_name|^href$|^link$", re.I)


class TooLarge(Exception):
    pass


def private(field: str) -> bool:
    return bool(_PRIVATE.search(re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", field)))      # accountNumber as account_number


HIDDEN = "(hidden)"
# Personal numbers inside free text, such as "Phone: 98... -> 97..." in an edit history:
# GSTIN / PAN / IFSC / Aadhaar / mobile / bank account.
_NUMBERS = re.compile(
    r"\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]\b|\b[A-Z]{5}\d{4}[A-Z]\b|\b[A-Z]{4}0[A-Z\d]{6}\b|"
    r"\b\d{4}[ -]?\d{4}[ -]?\d{4}\b|(?<![\w.])(?:\+?91[ -]?)?[6-9]\d{4}[ -]?\d{5}\b(?!\.)|\b\d{11,18}\b", re.I)


def without_numbers(value):
    """The same data with personal numbers blanked wherever they appear in text.
    For the general read tools, whose fields aren't picked one by one."""
    if isinstance(value, dict):
        return {k: without_numbers(v) for k, v in value.items()}
    if isinstance(value, list):
        return [without_numbers(v) for v in value]
    return _NUMBERS.sub(HIDDEN, value) if isinstance(value, str) else value


def scrub(value):
    """The same data without private fields."""
    if isinstance(value, dict):
        return {k: scrub(v) for k, v in value.items() if not private(str(k))}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    return value


def pick(row: dict, fields: str) -> dict:
    """The named fields (space-separated) that the row has; "money.net" reaches one
    level in and comes back as money_net."""
    out = {}
    for field in fields.split():
        outer, _, inner = field.partition(".")
        if inner:
            if isinstance(row.get(outer), dict) and inner in row[outer]:
                out[f"{outer}_{inner}"] = row[outer][inner]
        elif outer in row:
            out[outer] = row[outer]
    return out


def filled(row: dict) -> dict:
    """Without the fields nobody filled in (null or empty text); 0 and false stay."""
    return {k: v for k, v in row.items() if v is not None and v != "" and v != []}


def search_rows(rows: list[dict], text: str, fields: str) -> list[dict]:
    q = (text or "").strip().lower()
    return [r for r in rows if q in " ".join(str(r.get(f) or "") for f in fields.split()).lower()] if q else rows


def paged(rows: list[dict], args, **extra) -> dict:
    """One page of rows; `extra` (totals, notes) covers ALL rows, not the page."""
    page = rows[args.offset:args.offset + args.limit]
    return {**extra, "page": _page(len(rows), args.offset, len(page)), "rows": page}


def _page(total: int, offset: int, returned: int) -> dict:
    more = offset + returned < total
    return {"total_rows": total, "offset": offset, "returned": returned, "next_offset": offset + returned if more else None}


def _dump(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def to_text(answer: dict, most: int = MAX_RESULT_CHARS, shape=lambda answer: answer) -> str:
    """The answer as JSON text. A page too long to be read whole is shortened,
    and says so through its next_offset; nothing is cut off silently.
    `shape` may write the same data more briefly."""
    answer = scrub(answer)
    text = _dump(shape(answer))
    while len(text) > most:
        rows = answer.get("rows")
        if not isinstance(rows, list) or len(rows) <= 1 or "page" not in answer:
            raise TooLarge
        rows = rows[:len(rows) // 2]
        page = answer["page"]
        answer = {**answer, "page": _page(page["total_rows"], page["offset"], len(rows)), "rows": rows}
        text = _dump(shape(answer))
    return text
