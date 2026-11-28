"""Yard Coordinator = Yard Supervisor + Maintenance: everything either role can
do, a Yard Coordinator can do; nothing more (security.ROLE_INCLUDES)."""
import secrets


def test_role_includes():
    from security import has_role, roles_of
    assert roles_of("Yard Coordinator") == {"Yard Coordinator", "Yard Supervisor", "Maintenance"}
    assert roles_of("Maintenance") == {"Maintenance"}
    assert has_role("Yard Coordinator", ("Maintenance",)) and has_role("Yard Coordinator", "Yard Supervisor")
    assert not has_role("Yard Coordinator", ("Accounts", "Admin"))
    assert not has_role("Yard Supervisor", ("Maintenance",))


def test_yard_coordinator_opens_both_roles_pages_and_nothing_more(api_as):
    yc = api_as("Yard Coordinator")
    yc.get("/tyre-inventory/deleted-ids")                       # Maintenance only
    yc.get("/trips/pending-audit")                              # Yard Supervisor (and Accounts / Trip Sheet Register)
    yc.post("/repair-types", json={"name": f"PT YC {secrets.token_hex(3)}"})   # Yard Supervisor's repair list
    for role in ("Accounts", "Trip Sheet Register"):
        api_as(role).get("/tyre-inventory/deleted-ids", expect=403)
    yc.get("/maintenance-requests/in-trip-resent", expect=403)   # Accounts only
    yc.post("/compliance-records/truck/1/insurance/undo-renewal", data={"reason": "x"}, expect=403)  # Admin only


def test_yard_coordinator_gets_both_roles_notifications(api_as, db):
    import models
    tag = secrets.token_hex(3)
    for role in ("Yard Supervisor", "Maintenance", "Accounts"):
        db.add(models.Notification(event_type="pytest", title=f"PT {tag} {role}", target_roles=role))
    db.commit()
    seen = {n["title"] for n in api_as("Yard Coordinator").get("/notifications") if tag in n["title"]}
    assert seen == {f"PT {tag} Yard Supervisor", f"PT {tag} Maintenance"}
