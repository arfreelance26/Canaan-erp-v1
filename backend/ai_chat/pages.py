"""Which roles have which page, as the menu does (frontend/src/lib/nav-config.ts;
tests/test_ai_chat_roles.py compares them). The chat's look-ups (role_tools.py) and
edits (role_edits.py) each name their pages: only roles with one get them."""
from security import has_role

MANAGERS = ("Commercial Manager", "Assistant Commercial Manager")

PAGE_ROLES: dict[str, tuple[str, ...]] = {
    "/trips/assign": MANAGERS,
    "/trips/assign-drivers": MANAGERS,
    "/trips/current": MANAGERS,
    "/trips/history": (*MANAGERS, "Accounts"),
    "/trips/sheet-collection": ("Yard Supervisor",),
    "/trips/reconciliation": ("Trip Sheet Register",),
    "/trips/verification": ("Accounts",),
    "/resources/customers": (*MANAGERS, "Accounts"),
    "/resources/drivers": MANAGERS,
    "/resources/fleet": MANAGERS,
    "/resources/facilities": MANAGERS,
    "/resources/vendors": ("Maintenance",),
    "/attendance/drivers": MANAGERS,
    "/admin/default-batta": MANAGERS,
    "/finance/customer-detention": ("Accounts",),
    "/finance/documents": ("Accounts",),
    "/finance/driver-compensation": ("Accounts",),
    "/finance/emi-tracking": ("Accounts",),
    "/maintenance/compliance": ("Accounts",),
    "/maintenance/fuel-history": ("Maintenance", "Trip Sheet Register"),
    "/maintenance/history": ("Maintenance",),
    "/maintenance/active": ("Maintenance",),
    "/maintenance/tyre-inventory": ("Maintenance",),
}


def opens(role: str, *pages: str) -> bool:
    return any(has_role(role, PAGE_ROLES[p]) for p in pages)
