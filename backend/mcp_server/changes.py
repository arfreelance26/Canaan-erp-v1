"""Changing the ERP from Claude, in two steps.

    prepare_change   checks the values, shows the record as it is and what would
                     change, and keeps the change ready (table mcp_changes)
    apply_change     saves exactly what was prepared, once, within 15 minutes

Saving goes through the ERP's own endpoint (erp.Erp.send), so its checks,
history and live updates are the ones of the page. Offered only on connections
that may change things (grants.Admin.can_write)."""
import asyncio
import json
import logging
import re
import secrets
from datetime import timedelta
from typing import Any, Literal
from zoneinfo import ZoneInfo
from datetime import datetime

from pydantic import Field
from sqlalchemy import func
from starlette.concurrency import run_in_threadpool

import models
from database import SessionLocal
from mcp_server import config, links, relations
from mcp_server.catalogue import AREAS, CLOSED, MUST_STATE, NOTES, RANDOM_PASSWORD, READ_AT, SIGN_IN_FIELDS, Action, actions, resolve, segment, sendable
from mcp_server.erp import Erp, ErpBroke, ErpError
from mcp_server.grants import now
from mcp_server.shaping import HIDDEN, paged, private, scrub, without_numbers
from mcp_server.tools import Args, Paging, Text, Tool, _one_of, _tidy

_log = logging.getLogger("canaan.mcp")

WRITE_TOOLS: dict[str, Tool] = {}


def _tool(title: str, args: type[Args], *, saves: bool = False):
    def add(fn):
        WRITE_TOOLS[fn.__name__] = Tool(fn.__name__, title, " ".join((fn.__doc__ or "").split()), args, fn, saves)
        return fn
    return add


# ── Finding an action ───────────────────────────────────────────────────────

class FindArgs(Paging):
    search: Text = Field("", description="Words in the action's name, path or description, e.g. 'trip delete', 'vendor', 'fuel log'.")
    area: _one_of(sorted(AREAS)) | None = None
    kind: Literal["read", "change"] | None = None


@_tool("Find an ERP action", FindArgs)
async def find_actions(erp: Erp, args: FindArgs) -> dict:
    """Lists what can be read or changed in the ERP: create, edit, delete, restore, approve, close, verify and so on, for every department.
    Use it first when no other tool covers the request, then describe_action."""
    words = args.search.lower().split()
    rows = []
    for a in actions(erp.app).values():
        text = f"{a.key} {a.title} {a.about}".lower()
        if args.area in (None, segment(a.path)) and args.kind in (None, "change" if a.changes else "read") and all(w in text for w in words):
            rows.append({"action": a.key, "title": a.title, "about": a.about, **({"cannot_be_undone": True} if a.forever else {})})
    return paged(rows, args, not_available_here=CLOSED)


class ActionArgs(Args):
    action: str = Field(max_length=200, description="As given by find_actions, e.g. 'PUT /trips/{trip_id}'.")


def _action(erp: Erp, key: str) -> Action:
    found = actions(erp.app).get(" ".join(key.split()))
    if found is None:
        raise ErpError("There is no such action here. Look it up with find_actions.")
    return found


@_tool("How an ERP action works", ActionArgs)
async def describe_action(erp: Erp, args: ActionArgs) -> dict:
    """The values an action takes: `path`, `query` and `body`, with types and allowed choices, and what to know before using it."""
    a = _action(erp, args.action)
    path, query = a.params()
    schema, defs, _ = a.body()
    body = resolve(schema, defs) if schema else {}
    fields = sendable(schema, defs)
    out = {"action": a.key, "title": a.title, "about": a.about,
           "path": [p.name for p in path],
           "query": {q.name: {"required": q.required, "type": _type_name(q)} for q in query}}
    if a.changes:
        out |= {"body": fields, "required": [f for f in body.get("required", []) if f in fields],
                "definitions": _used(fields, defs), "cannot_be_undone": a.forever}
        if MUST_STATE.get(a.key):
            out["must_be_stated"] = list(MUST_STATE[a.key])
        if a.replaces:
            out["replaces"] = "Saves the whole record: a field you leave out keeps its present value where the ERP shows it; a list you send replaces the whole list."
    if a.key in NOTES:
        out["notes"] = NOTES[a.key]
    return _tidy(out)


def _type_name(field) -> str:
    kind = field.field_info.annotation
    return getattr(kind, "__name__", str(kind)).replace("typing.", "")


def _used(fields: dict, defs: dict) -> dict:
    """The shared definitions these fields refer to, however deep."""
    out, todo = {}, [fields]
    while todo:
        for name in re.findall(r'"#/components/schemas/([^"]+)"', json.dumps(todo.pop())):
            if name not in out:
                out[name] = defs[name]
                todo.append(defs[name])
    return out


# ── Checking the values ─────────────────────────────────────────────────────

Values = dict[str, Any]


def _check(fields, given: Values, where: str) -> Values:
    """Path or query values, checked as FastAPI would."""
    known = {f.alias: f for f in fields}
    if unknown := [k for k in given if k not in known]:
        raise ErpError(f"{where}: unknown {', '.join(unknown)}. It takes: {', '.join(known) or 'nothing'}.")
    for name, field in known.items():
        if name not in given:
            if field.required:
                raise ErpError(f"{where}: {name} is needed.")
            continue
        value = str(given[name]) if not isinstance(given[name], (list, bool)) else given[name]
        _, errors = field.validate(value, {}, loc=(where, name))
        if errors:
            raise ErpError(f"{where}.{name}: {errors[0]['msg']}")
    return given


def _fill_path(a: Action, given: Values) -> str:
    path_fields, _ = a.params()
    _check(path_fields, given, "path")
    path = a.path
    for name, value in given.items():
        text = str(value)
        # One segment only: a value must not lead to another endpoint.
        if not text or text in (".", "..") or re.search(r"[/\\?#%\x00-\x1f]", text):
            raise ErpError(f"path.{name}: this value can't be used here.")
        path = re.sub(r"\{" + re.escape(name) + r"(:\w+)?\}", lambda _m: text, path)
    return path


def _problems(value, schema: dict, defs: dict, at: str = "body") -> list[str]:
    """Fields that don't exist (the ERP would silently ignore them) or are closed."""
    schema = resolve(schema, defs)
    if isinstance(value, list):
        return [p for i, v in enumerate(value) for p in _problems(v, schema.get("items", {}), defs, f"{at}[{i}]")]
    if isinstance(value, str) and HIDDEN in value:
        return [f"{at}: part of this value was hidden from you. Leave the field out, or ask the Admin for the whole value"]
    if not isinstance(value, dict):
        return []
    out, fields = [], schema.get("properties")
    for key, inner in value.items():
        if SIGN_IN_FIELDS.search(str(key)):
            out.append(f"{at}.{key}: sign-in details (username, password, role) are only changed in the ERP")
        elif fields and key not in fields:
            out.append(f"{at}.{key}: no such field")
        elif fields:
            out += _problems(inner, fields[key], defs, f"{at}.{key}")
        else:
            out += _problems(inner, {}, defs, f"{at}.{key}")
    return out


def _validate(a: Action, body: Values) -> None:
    # A form's values arrive as text, as they will at the endpoint.
    schema, defs, form = a.body()
    sent = {k: str(v) for k, v in body.items() if v is not None} if form else body
    if form:
        missing = [f for f in resolve(schema, defs).get("required", []) if f not in sent]
        if missing:
            raise ErpError(f"Please correct: body needs {', '.join(missing)}")
        return
    _, errors = a.route.body_field.validate(sent, {}, loc=("body",))
    if errors:
        errors = errors if isinstance(errors, list) else [errors]
        raise ErpError("Please correct: " + "; ".join(f"{'.'.join(map(str, e['loc']))}: {e['msg'].removeprefix('Value error, ')}" for e in errors[:8]))


# ── The record as it is now ─────────────────────────────────────────────────

async def _present(erp: Erp, a: Action, path_values: Values) -> dict | None:
    """The record the action is about, read through the ERP's own GET endpoints;
    None if the ERP has no page for it."""
    known = actions(erp.app)
    template = a.path
    while "{" in template:
        whole = known.get(f"GET {template}")
        if whole and not [q for q in whole.params()[1] if q.required]:
            try:
                found = await erp.get(_put(template, path_values))
            except ErpError:
                found = None
            if isinstance(found, dict):
                return found
        head, _, last = template.rpartition("/")
        listing = known.get(f"GET {head}")
        if last.startswith("{") and listing and not [q for q in listing.params()[1] if q.required]:
            wanted = str(path_values.get(last.strip("{}")))
            try:
                rows = await erp.get(_put(head, path_values))
            except ErpError:
                rows = None
            if isinstance(rows, dict):
                rows = next((v for v in rows.values() if isinstance(v, list)), None)
            for row in rows if isinstance(rows, list) else []:
                if isinstance(row, dict) and str(row.get("id")) == wanted:
                    return row
        if last.startswith("{"):
            return None                 # a parent isn't the record; don't pass it off as one
        template = head
    if a.method == "PUT" and (single := known.get(f"GET {a.path}")) and not [q for q in single.params()[1] if q.required]:
        found = await erp.get(a.path)
        return found if isinstance(found, dict) else None
    return None


def _put(template: str, values: Values) -> str:
    return re.sub(r"\{(\w+)(?::\w+)?\}", lambda m: str(values[m[1]]), template)


async def _itself(erp: Erp, a: Action, path_values: Values, present: dict | None) -> dict | None:
    """The very record that `body` describes: what it can be compared with and
    completed from. None for a create, and for steps such as /trips/{id}/verify."""
    if a.method in ("PUT", "PATCH"):
        return present
    if not a.replaces:
        return None
    # A trip's sheet or closure: its own values, never the trip's. None the first time.
    try:
        found = await erp.get(_put(READ_AT.get(a.key, a.path), path_values))
    except ErpBroke:
        raise
    except ErpError:                    # 404: there is none yet
        return None
    return found if isinstance(found, dict) else None


def _same(x, y) -> bool:
    if x in (None, "") and y in (None, ""):
        return True
    if isinstance(x, bool) or isinstance(y, bool) or not isinstance(x, (int, float, str)) or not isinstance(y, (int, float, str)):
        return x == y
    try:
        return float(x) == float(y)     # "1500.00" and 1500
    except ValueError:
        return str(x) == str(y)


_NAMES = re.compile(r"^(id|name|code|title|status|registration_number|booking_reference_no|date|amount)$|_(name|code|number|id|date|status)$")


def _card(record: dict) -> dict:
    """Enough to recognise the record by."""
    plain = {k: v for k, v in without_numbers(scrub(record)).items() if v not in (None, "") and not isinstance(v, (dict, list))}
    named = {k: v for k, v in plain.items() if _NAMES.search(k)}
    return dict(list((named or plain).items())[:20])


# ── Prepare ─────────────────────────────────────────────────────────────────

class ReadArgs(ActionArgs, Paging):
    path: Values = Field(default_factory=dict, description="Values for the {names} in the action's path.")
    query: Values = Field(default_factory=dict, description="Query values, as in describe_action.")
    search: Text = Field("", description="Only rows containing this text.")
    fields: list[str] = Field(default_factory=list, max_length=60, description="Only these fields of each row, e.g. ['id','trip_id','status'].")


@_tool("Read any ERP record", ReadArgs)
async def read_record(erp: Erp, args: ReadArgs) -> dict:
    """Runs one of the ERP's read actions (GET ...) and gives its data, a page at a time. Use it to find a record's numeric id and present
    values before changing it. Personal, contact and bank details are left out."""
    a = _action(erp, args.action)
    if a.changes:
        raise ErpError("This action changes data. Use prepare_change.")
    data = await erp.send("GET", _fill_path(a, args.path), _check(a.params()[1], args.query, "query"))
    data = without_numbers(scrub(data))
    if not isinstance(data, list):
        return {"record": data if not isinstance(data, dict) or not args.fields else {k: data[k] for k in args.fields if k in data}}
    q = args.search.strip().lower()
    rows = [r for r in data if not q or q in json.dumps(r, ensure_ascii=False, default=str).lower()]
    if args.fields:
        rows = [{k: r[k] for k in args.fields if k in r} if isinstance(r, dict) else r for r in rows]
    return paged(rows, args)


class PrepareArgs(ActionArgs):
    path: Values = Field(default_factory=dict, description="Values for the {names} in the action's path.")
    query: Values = Field(default_factory=dict, description="Query values, if the action takes any.")
    body: Values = Field(default_factory=dict, description="The values to save. For an edit, only the fields to change.")


def _new_trip_code() -> str:
    """The next TRP- number, as the Assign Trip page makes it (frontend/src/lib/trip-data.ts generateTripId)."""
    with SessionLocal() as db:
        codes = [c for (c,) in db.query(models.Trip.trip_id)]
    top = max((int(m[1]) for m in (re.search(r"(\d+)$", c or "") for c in codes) if m), default=1049)
    return f"TRP-{top + 1}"


def _given_by_erp(action: str, body: Values) -> Values:
    """What the Assign Trip page fills in by itself. Worked out again when saving:
    someone else may have booked in between."""
    if action != "POST /trips":
        return body
    from routers.trips import next_booking_reference
    try:
        booked = datetime.strptime(str(body.get("booking_created_date")), "%Y-%m-%d").date()
    except ValueError:
        raise ErpError("body.booking_created_date: give the booking date as YYYY-MM-DD.")
    with SessionLocal() as db:
        reference = next_booking_reference(db, booked)
    return {**body, "trip_id": _new_trip_code(), "booking_reference_no": reference, "status": "Assigned",
            "assigned_date": datetime.now(ZoneInfo("Asia/Kolkata")).date().isoformat()}


def _with_password(action: str, body: Values | None) -> Values | None:
    return {**body, "password": secrets.token_urlsafe(24)} if action in RANDOM_PASSWORD else body


@_tool("Prepare a change", PrepareArgs)
async def prepare_change(erp: Erp, args: PrepareArgs) -> dict:
    """Step 1 of every create, edit, delete or other change. Saves NOTHING in the ERP: it checks the values and returns the record as it is now
    and exactly what would change. Show that to the Admin in plain words and ask. Only after a clear yes, call apply_change with the change_id."""
    a = _action(erp, args.action)
    if not a.changes:
        raise ErpError("This action only reads. Use read_record.")
    path = _fill_path(a, args.path)
    query = _check(a.params()[1], args.query, "query")
    schema, defs, form = a.body()
    body = dict(args.body)
    if body and schema is None:
        raise ErpError("This action takes no body.")
    if schema and (wrong := _problems(body, schema, defs)):
        raise ErpError("Please correct: " + "; ".join(wrong[:8]))
    if unsaid := [f for f in MUST_STATE.get(a.key, ()) if f not in body]:
        raise ErpError(f"Ask the Admin for these, and send null only for what they leave empty: {', '.join(unsaid)}.")

    given = set(body)
    itself = await _itself(erp, a, args.path, present := await _present(erp, a, args.path))
    body = await run_in_threadpool(_given_by_erp, a.key, body)
    kept: list[str] = []
    if schema:
        body, kept, unknown = _complete(a, body, itself, resolve(schema, defs), sendable(schema, defs))
        if unknown:
            raise ErpError(f"This saves the whole record, and the present value of these isn't known. Give them too: {', '.join(unknown)}.")
        needed = resolve(schema, defs).get("required", [])
        if body or needed:
            _validate(a, _with_password(a.key, body))

    found = await run_in_threadpool(_related, a.key, args.path, query, body, {k: body[k] for k in given}, present, itself)
    if found.problems:
        raise ErpError("Not ready to save. " + " ".join(f"({i}) {p}" for i, p in enumerate(found.problems, 1)))
    if found.filled:
        body = {**body, **found.filled}
        kept = [f for f in kept if f not in found.filled]
        _validate(a, body)

    changes = []
    for field in body:
        if field in kept or field == "client_version":
            continue
        row = {"field": field, "to": body[field]}
        if itself is not None and field in itself:
            if _same(itself[field], body[field]):
                continue
            row = {"field": field, "from": HIDDEN if private(field) else without_numbers(scrub(itself[field])), "to": body[field]}
        changes.append(row)
    if itself is not None and given and not changes and not a.replaces:
        raise ErpError("Nothing to change: the record already has these values.")

    warnings = list(found.warnings)
    if a.forever:
        warnings.append("There is no restore for this in the ERP: once deleted it stays deleted.")
    if a.key == "POST /trips":
        warnings.append("The driver sees the trip in the driver app as soon as it is saved.")
    if present is None and "{" in a.path:
        warnings.append("The record couldn't be shown here first. Make sure the id is the right one.")
    empty = [f for f in MUST_STATE.get(a.key, ()) if body.get(f) in (None, "")]
    if a.replaces and itself is None:           # the first save: say what stays blank
        empty = [f for f in sendable(schema, defs) if body.get(f) in (None, "") and f != "client_version"]
    watched = {c["field"]: itself[c["field"]] for c in changes if "from" in c}
    change_id = await run_in_threadpool(_keep, erp.admin, a.key, {"path": path, "query": query, "body": body if schema else None, "form": form,
                                                                  "values": args.path, "watched": watched,
                                                                  "sent": {k: body[k] for k in given}, "before": _links_of(itself), "first": found.first})
    return {"saved": False, "change_id": change_id, "valid_for_minutes": config.CHANGE_MINUTES, "action": a.key, "title": a.title,
            **({"record": _card(present)} if present else {}), **({"related": found.related} if found.related else {}), "changes": changes,
            **({"filled_from_records": own} if (own := [f for f in found.filled if f not in given and body.get(f) not in (None, "")]) else {}),
            **({"done_first": [_STEPS[s] for s in found.first]} if found.first else {}),
            **({"left_empty": empty} if empty else {}), **({"query": query} if query else {}), "warnings": warnings,
            "next": "Show this to the Admin and ask. Call apply_change only after they agree to it."}


SHEET = "POST /trips/{trip_id}/sheet"


def _related(action: str, path: Values, query: Values, body: Values, given: Values, present: dict | None, itself: dict | None) -> relations.Findings:
    """Do the records this names belong together? (links.py for every action, relations.py for trips and trip sheets)"""
    with SessionLocal() as db:
        found = links.check(db, action, path, query, given, itself)
        if found.problems:
            return found
        if action == "POST /trips":
            more = relations.booking(db, body)
        elif action == SHEET:
            more = relations.sheet(db, int(path["trip_id"]), given, itself)
            more.filled |= {"diesel_entries": given["diesel_entries"]} if given.get("diesel_entries") else {}
        elif action == "PUT /trips/{trip_id}":
            more = relations.edited(db, int(path["trip_id"]), {**(present or {}), **body},
                                    {k for k in given if present is None or not _same(present.get(k), body[k])})
        else:
            return found
        more.warnings = found.warnings + more.warnings
        return more


_STEPS = {relations.DELIVER: "Mark the trip sheet as delivered", relations.RECEIVE: "Mark the trip sheet as received"}


def _to_receive(trip_id: int, agreed: list[str]) -> list[str]:
    """The receiving steps still open now. Someone may have done one meanwhile; one the Admin didn't see isn't done."""
    with SessionLocal() as db:
        left = relations.still_to_receive(db, trip_id)
    if set(left) - set(agreed):
        raise ErpError("The trip sheet's delivery was undone or rejected after this was prepared. Nothing was saved. Prepare it again.")
    return left


def _links_of(record: dict | None) -> dict:
    """Which records it named before the change, without its other values."""
    return {str(i): {name: value} for i, (name, _, value) in enumerate(links._values(record or {})) if name in links.FIELDS and value not in (None, "")}


def _still_related(action: str, request: dict) -> None:
    """Again just before saving: a truck may have been sold since."""
    with SessionLocal() as db:
        found = links.check(db, action, request["values"], request["query"], request["sent"], request["before"])
    if found.problems:
        raise ErpError(" ".join(found.problems))


# Sent along with a save but not part of the record.
_NOT_STORED = {"skip_reason"}


def _complete(a: Action, body: Values, present: dict | None, schema: dict, fields: dict) -> tuple[Values, list[str], list[str]]:
    """(body with what an edit must also carry, the fields added, those whose value isn't known).
    Added values are the record's own, so Claude neither sees nor retypes hidden ones."""
    body, kept, unknown = dict(body), [], []
    if present is None:
        # An edit that replaces everything, of something that can't be read here: nothing may be blanked unseen.
        if a.replaces and a.method in ("PUT", "PATCH"):
            unknown = [f for f in fields if f not in body and f != "client_version"]
        return body, kept, unknown
    if "client_version" in fields and "client_version" not in body and present.get("version") is not None:
        body["client_version"] = present["version"]        # the ERP refuses the save if someone edited meanwhile
    needed = set(fields) if a.replaces else set(schema.get("required", [])) | set(a.together)
    for field in fields:
        if field not in needed or field in body or field == "client_version":
            continue
        if field in present:
            body[field] = present[field]
            kept.append(field)
        elif field not in _NOT_STORED:
            unknown.append(field)
    return body, kept, unknown


def _keep(admin, action: str, request: dict) -> str:
    C, at = models.McpChange, now()
    with SessionLocal() as db:
        # Values prepared and never saved aren't kept beyond the day.
        db.query(C).filter(C.status == "prepared", C.expires_at < at - timedelta(days=1)).delete(synchronize_session=False)
        row = C(public_id=secrets.token_hex(8), grant_id=admin.grant_id, staff_id=admin.id, staff_name=admin.name, action=action,
                request=json.dumps(request, ensure_ascii=False, default=str), status="prepared", created_at=at,
                expires_at=at + timedelta(minutes=config.CHANGE_MINUTES))
        db.add(row)
        db.commit()
        return row.public_id


# ── Apply ───────────────────────────────────────────────────────────────────

class ApplyArgs(Args):
    change_id: str = Field(pattern=r"^[0-9a-f]{16}$", description="From prepare_change.")


_running: set[asyncio.Task] = set()


@_tool("Save a prepared change", ApplyArgs, saves=True)
async def apply_change(erp: Erp, args: ApplyArgs) -> dict:
    """Step 2: saves a prepared change in the live ERP, exactly as shown, once. Only after the Admin has seen that change and said yes to it
    in this conversation; an earlier yes to something else doesn't count. If it fails, tell the Admin the reason and prepare it again."""
    action, request = await run_in_threadpool(_claim, erp.admin, args.change_id)
    # Finishes and is recorded even if Claude stops waiting.
    task = asyncio.create_task(_save(erp, args.change_id, action, request))
    _running.add(task)
    task.add_done_callback(_running.discard)
    done, _ = await asyncio.wait({task}, timeout=config.TOOL_TIMEOUT_SECONDS - 10)
    if not done:
        raise ErpError("The ERP is still saving this. Don't repeat it: read the record in a minute to see whether it was saved.")
    return task.result()


def _claim(admin, change_id: str) -> tuple[str, dict]:
    """Takes the change for saving. The UPDATE lets only one call through, so a repeated call can't save twice."""
    C = models.McpChange
    with SessionLocal() as db:
        taken = db.query(C).filter(C.public_id == change_id, C.grant_id == admin.grant_id, C.staff_id == admin.id, C.status == "prepared", C.expires_at > now()) \
            .update({"status": "saving", "applied_at": now()}, synchronize_session=False)
        db.commit()
        row = db.query(C).filter(C.public_id == change_id, C.grant_id == admin.grant_id, C.staff_id == admin.id).first()
        if taken:
            return row.action, json.loads(row.request)
        if row is None:
            raise ErpError("There is no such prepared change. Prepare it first.")
        said = {"prepared": "It was prepared too long ago. Prepare it again.", "saved": "This change was already saved. Nothing was done now.",
                "saving": "This change is already being saved.", "failed": "This change was refused earlier. Prepare it again.",
                "unsure": "This was tried earlier and may have been saved. Read the record first."}
        raise ErpError(said[row.status])


def _finish(change_id: str, status: str, result: str) -> None:
    C = models.McpChange
    with SessionLocal() as db:
        row = db.query(C).filter(C.public_id == change_id).first()
        # Personal details typed for the ERP don't stay behind in this table.
        kept = json.loads(row.request)
        row.request = json.dumps({"path": kept["path"], "query": scrub(kept["query"]), "body": scrub(kept["body"])}, ensure_ascii=False)
        row.status, row.result = status, result[:1000]
        db.commit()


async def _save(erp: Erp, change_id: str, key: str, request: dict) -> dict:
    status, result, done = "unsure", "stopped part-way", []
    try:
        a, body = _action(erp, key), request["body"]
        if request["watched"]:
            current = await _itself(erp, a, request["values"], await _present(erp, a, request["values"])) or {}
            if moved := [f for f, was in request["watched"].items() if not _same(current.get(f), was)]:
                raise ErpError(f"Someone changed {', '.join(moved)} after this was prepared. Nothing was saved. Prepare it again.")
        await run_in_threadpool(_still_related, key, request)
        if key == "POST /trips":
            body = await run_in_threadpool(_given_by_erp, key, body)
        body = _with_password(key, body)
        if key == SHEET:
            for step in await run_in_threadpool(_to_receive, int(request["values"]["trip_id"]), request.get("first", [])):
                await erp.send("POST", f"/trips/{int(request['values']['trip_id'])}/{step}", {}, {"collected": True} if step == relations.DELIVER else None)
                done.append(_STEPS[step])
        answer = await erp.send(a.method, request["path"], request["query"], body, form=request["form"])
        status, result = "saved", "ok"
        # The save stands even if its reply is an odd shape.
        return {"saved": True, "action": key, "title": a.title, **({"done_first": done} if done else {}),
                **({"record": _card(answer)} if isinstance(answer, dict) else {})}
    except ErpBroke:
        result = "the ERP failed while saving"
        raise ErpError("The ERP failed while saving this. It may or may not have been saved: read the record before trying again.")
    except ErpError as exc:
        status, result = "failed", str(exc)
        # Said plainly: receiving stands even when the figures were refused.
        before = f" But this was done and stays: {'; '.join(done)}." if done else ""
        raise ErpError(f"Not saved. {exc}{before}")
    except Exception:  # noqa: BLE001 — the reason goes to the log, not to Claude
        _log.exception("MCP change %s failed", key)
        raise ErpError("Something went wrong while saving this. It may or may not have been saved: read the record before trying again.")
    finally:
        await run_in_threadpool(_finish, change_id, status, result)
