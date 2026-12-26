"""What Claude may do in the ERP: the app's own endpoints, looked up from the
routes themselves, so names, fields and checks are always the ERP's.

A new endpoint in one of AREAS is available without further work. Anything else
is closed until its first path segment is added here (tests/test_mcp_changes.py
fails while a new one is in neither list)."""
import inspect
import re
from dataclasses import dataclass

from fastapi.dependencies.utils import get_flat_dependant
from fastapi.openapi.utils import get_openapi
from fastapi.routing import APIRoute

AREAS = frozenset("""
attendance branches celebrations cfs-yard compliance-records customers default-batta-rates deletion-approvals
document-movements drivers edit-approvals events finance id-forge maintenance maintenance-categories maintenance-jobs
maintenance-requests notices party-halt payment-requests pl-summary places remembered repair-types running-cost
sac-codes settings staff todos trip-expense-rates trips trucks tyre-fitment tyre-inventory tyre-layout-type-config
tyre-range-config tyre-remark-presets vendor-categories vendors""".split())

CLOSED = {
    "auth": "signing in", "oauth": "signing in", "mcp": "this connector", "driver-app": "the drivers' own app",
    "chat": "private messages", "notes": "private notes", "files": "file uploads", "activity": "page tracking",
    "usage": "page tracking", "notifications": "each person's own bell", "room-summon": "calling people to a room",
    "snap": "a phone photographing a trip's papers",
    "ai-fill": "the staff's own form filling", "ai-chat": "the staff's own assistant",
}
# Security switches, and a way round SIGN_IN_FIELDS (a request carries free-form changes; an Admin edits directly).
_CLOSED_ACTIONS = {"PUT /settings/device-lock", "POST /settings/device-lock/reset-all", "POST /edit-approvals"}

# Who can sign in, and as what, is only changed in the ERP. Passwords never go through a chat.
SIGN_IN_FIELDS = re.compile(r"password|passcode|^username$|software_?designation|token|device_hash", re.I)

# New people get a random password nobody knows; an Admin sets up their login in the ERP.
RANDOM_PASSWORD = {"POST /drivers", "POST /staff"}

# Saves that replace the whole record though they aren't PUT/PATCH.
_REPLACING = {"POST /trips/{trip_id}/sheet", "POST /trips/{trip_id}/close"}
# Where such a record is read, when it isn't the same path.
READ_AT = {"POST /trips/{trip_id}/close": "/trips/{trip_id}/closure"}
# Fields the ERP reads together with others: an edit without them would reset them
# (schemas.TripBase._clear_billing_for_shifting).
_TOGETHER = {"PUT /trips/{trip_id}": (
    "trip_category", "is_batta_applicable", "is_billing_applicable", "bill_to", "payment_type", "customer_cash_advance",
    "customer_fuel_advance_amount", "customer_fuel_advance_litres")}
# Asked for by the page's form, not by the endpoint: Claude must give them, or null if the Admin has no value.
MUST_STATE = {"POST /trips": tuple("""
booking_created_date scheduled_date trip_category movement_category customer_id shipper_consignee cargo_classification
container_specification driver_id vehicle_id origin destination transport_hire_amount driver_compensation_type
driver_advance_amount driver_advance_payment_method""".split())}

NOTES = {
    "POST /trips": (
        "Books a trip; the driver sees it in the driver app at once. trip_id, booking_reference_no, assigned_date and status are filled in for you: "
        "leave them out. driver_id and vehicle_id are the codes (driver_id, truck_id), not the numeric id. prepare_change checks that the "
        "customer, route, driver, truck, container and the truck's last journey belong together, and fills in the route's id, km, price and the default "
        "batta where you send null. Routes are under GET /customers/{customer_id}/destinations; use_custom_route=true for a one-off. Never guess a driver, "
        "truck, amount or container size."),
    "POST /trips/{trip_id}/sheet": "Call start_trip_sheet first: it gives the trip to compare with, the boxes and the steps. The booking's own values are filled in for you.",
    "POST /drivers": "Take driver_id from GET /drivers/next-id. The login (username and password) isn't set here: tell the Admin to set it in the ERP.",
    "POST /staff": "The login (username, password) and role aren't set here: tell the Admin to set them in the ERP.",
    "PUT /trips/{trip_id}": "trip_id in `path` is the numeric id, not the TRP- code. Send only the fields to change.",
    "DELETE /trips/{trip_id}": "Moves the trip to Deleted Trips, where it can be restored. A reason is required.",
}


@dataclass(frozen=True)
class Action:
    key: str                      # "PUT /trips/{trip_id}"
    method: str
    route: APIRoute
    title: str
    about: str

    @property
    def path(self) -> str:
        return self.route.path

    @property
    def changes(self) -> bool:
        return self.method != "GET"

    @property
    def forever(self) -> bool:
        """Can't be taken back in the ERP."""
        return self.path.endswith("/permanent") or (self.method == "DELETE" and not self._soft)

    @property
    def _soft(self) -> bool:
        return "deleted_at" in _source(self.route)

    @property
    def replaces(self) -> bool:
        """Fields left out are emptied, not kept."""
        if self.key in _REPLACING:
            return True
        return self.method in ("PUT", "PATCH") and self.route.body_field is not None \
            and "exclude_unset" not in _source(self.route) and "fields_set" not in _source(self.route)

    @property
    def together(self) -> tuple[str, ...]:
        return _TOGETHER.get(self.key, ())

    def params(self):
        """(path fields, query fields) as FastAPI checks them."""
        flat = get_flat_dependant(self.route.dependant)
        return flat.path_params, flat.query_params

    def body(self) -> tuple[dict | None, dict, bool]:
        """(JSON schema of the body, the shared definitions, is it a form)."""
        return _body_schema(self.route, self.method)


def _source(route: APIRoute) -> str:
    try:
        return inspect.getsource(route.endpoint)
    except (OSError, TypeError):
        return ""


_schemas: dict[tuple[int, str], tuple[dict | None, dict, bool]] = {}


def _body_schema(route: APIRoute, method: str) -> tuple[dict | None, dict, bool]:
    key = (id(route), method)
    if key not in _schemas:
        _schemas[key] = _read_schema(route, method)
    return _schemas[key]


def _read_schema(route: APIRoute, method: str) -> tuple[dict | None, dict, bool]:
    spec = get_openapi(title="x", version="1", routes=[route])
    content = spec["paths"][route.path_format][method.lower()].get("requestBody", {}).get("content", {})
    defs = spec.get("components", {}).get("schemas", {})
    for kind, part in content.items():
        return part["schema"], defs, kind != "application/json"
    return None, defs, False


def resolve(schema: dict, defs: dict) -> dict:
    """The object behind $ref / allOf / Optional."""
    while True:
        if "$ref" in schema:
            schema = defs[schema["$ref"].rsplit("/", 1)[1]]
        elif len(schema.get("allOf", [])) == 1:
            schema = schema["allOf"][0]
        elif len(real := [o for o in schema.get("anyOf", []) if o.get("type") != "null"]) == 1:
            schema = real[0]
        else:
            return schema


def _usable(route: APIRoute, method: str) -> bool:
    if f"{method} {route.path}" in _CLOSED_ACTIONS or not route.include_in_schema:
        return False
    if method == "GET":
        return True
    schema, defs, _ = _body_schema(route, method)
    body = resolve(schema, defs) if schema else {}
    needed = set(body.get("required", [])) - ({"password"} if f"{method} {route.path}" in RANDOM_PASSWORD else set())
    # A file or a password that must be sent: only possible on the page.
    return not any(SIGN_IN_FIELDS.search(f) or _is_file(body["properties"][f], defs) for f in needed)


def _is_file(schema: dict, defs: dict) -> bool:
    return resolve(schema, defs).get("format") == "binary"


def sendable(schema: dict | None, defs: dict) -> dict[str, dict]:
    """The body's fields that Claude may send."""
    fields = resolve(schema, defs).get("properties", {}) if schema else {}
    return {k: v for k, v in fields.items() if not SIGN_IN_FIELDS.search(k) and not _is_file(v, defs)}


def segment(path: str) -> str:
    return path.strip("/").split("/", 1)[0]


_built: dict[int, dict[str, Action]] = {}


def actions(app) -> dict[str, Action]:
    """Every action, by key. Built on first use and kept: routes don't change while running."""
    if id(app) not in _built:
        import work_report
        names = work_report._ALL_NAMES
        found = {}
        for route in app.routes:
            if not isinstance(route, APIRoute) or segment(route.path) not in AREAS:
                continue
            for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
                key = f"{method} {route.path}"
                if key not in found and _usable(route, method):
                    about = " ".join((inspect.getdoc(route.endpoint) or "").split("\n\n")[0].split())[:300]
                    found[key] = Action(key, method, route, names.get(key) or route.name.replace("_", " ").capitalize(), about)
        _built[id(app)] = found
    return _built[id(app)]
