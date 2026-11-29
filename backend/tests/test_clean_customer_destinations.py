"""scripts/clean_customer_destinations.py: every route made From -> To in one
standard form - check mode saves nothing, --apply fixes, a second run finds
nothing left; prices stay on their routes with their label in step; trips are
never touched; what it can't settle is listed for a person."""
import csv
import os
import sys
from decimal import Decimal

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import clean_customer_destinations as C  # noqa: E402
from world import tag  # noqa: E402

COMBO = {"cargo_classification": "IMPORT", "container_type": "20 FEET", "weight_in_tons": "NORMAL"}


def test_reading_a_route():
    assert C.split_route("chennai  to  salem") == ("CHENNAI", "SALEM")
    assert C.split_route("TUTICORIN LOCAL 20") == (None, "TUTICORIN")
    assert C.split_route("TOTTIYAM") == (None, "TOTTIYAM")             # "TO" inside a word isn't a route
    assert C.fix_place("BANGLORE", "TAMIL NADU")[:2] == ("BENGALURU", "KARNATAKA")
    assert C.fix_place("TIRUPUR", "TAMIL NADU")[:2] == ("TIRUPPUR", "TAMIL NADU")
    assert C.fix_place("HOSUR", "TAMIL NADU")[:2] == ("HOSUR", "TAMIL NADU")
    assert C.fix_place("CONCOR CFS", "TAMIL NADU")[2] == ["CONCOR CFS is a yard / CFS / godown: needs a map pin"]


def _trip(**kw):
    """A bare trip row: every required column filled, the given ones as given."""
    import datetime
    import sqlalchemy as sa
    import models as M
    vals = {}
    for col in M.Trip.__table__.columns:
        if col.nullable or col.primary_key or col.default is not None or col.server_default is not None:
            continue
        t = col.type
        vals[col.name] = (t.enums[0] if isinstance(t, sa.Enum) else
                          datetime.date.today() if isinstance(t, (sa.Date, sa.DateTime)) else
                          0 if isinstance(t, (sa.Integer, sa.Numeric, sa.Boolean)) else f"PYT-{tag()}")
    return M.Trip(**{**vals, **kw})


def _read(path):
    rows = list(csv.DictReader(open(path, encoding="utf-8-sig")))
    return {r["id"]: r for r in rows if r["action"] != "REVIEW"}, [r for r in rows if r["action"] == "REVIEW"]


def test_check_then_apply(db, world, tmp_path):
    import models as M
    t = tag()
    cust = M.Customer(name=f"PYTEST ROUTES {t}")
    db.add(cust)
    db.flush()

    def route(**kw):
        d = M.CustomerDestination(customer_id=cust.id, **{**COMBO, **kw})
        db.add(d)
        db.flush()
        return d

    old = route(destination_name="SALEM", destination_state="Tamil Nadu")
    old_route = route(destination_name="CHENNAI TO METTUR", destination_state="TAMILNADU", container_type="40 FEET")
    local = route(destination_name="TUTICORIN LOCAL 20", container_type="2 X 20 FEET")
    typed = route(origin_address="CHENNAI", origin_state="TAMILNADU",
                  destination_address="chennai to  erode", destination_state="TAMILNADU")
    blr = route(origin_address="TUTICORIN", origin_state="TAMIL NADU",
                destination_address="BANGLORE", destination_state="KARNATAKKA", weight_in_tons="Up to 20 Tons")
    clash = route(origin_address="MADURAI", origin_state="TAMIL NADU",
                  destination_address="CHENNAI TO SALEM", destination_state="TAMIL NADU", container_type="OPEN LOAD")
    london = route(destination_address="LONDON", destination_state="UK")
    for d, rate in ((old, 31500), (typed, 26000), (blr, 48000)):
        db.add(M.CustomerPricing(customer_id=cust.id, customer_destination_id=d.id,
                                 customer_destination=d.destination_name or d.destination_address, rate=rate))
    trip = _trip(customer_id=cust.id, customer_destination_id=typed.id, origin="CHENNAI",
                  destination="CHENNAI TO ERODE", destination_state="TAMILNADU")
    db.add(trip)
    db.commit()
    ids = {k: v.id for k, v in dict(old=old, old_route=old_route, local=local, typed=typed, blr=blr,
                                     clash=clash, london=london).items()}

    # Check only: nothing saved, but every change listed.
    assert C.main(["--csv", str(tmp_path / "check.csv")]) == 0
    db.rollback()   # a fresh read: the script saved in its own session
    assert db.get(M.CustomerDestination, ids["old"]).destination_address is None
    assert db.get(M.CustomerDestination, ids["london"]) is not None
    rows, review = _read(tmp_path / "check.csv")
    assert rows[str(ids["old"])]["action"] == "CHANGE"
    assert rows[str(ids["london"])]["action"] == "DELETE"

    # Apply.
    assert C.main(["--apply", "--csv", str(tmp_path / "apply.csv")]) == 0
    db.rollback()   # a fresh read: the script saved in its own session
    get = lambda k: db.get(M.CustomerDestination, ids[k])  # noqa: E731
    ends = lambda d: (d.origin_address, d.origin_state, d.destination_address, d.destination_state, d.destination_name)  # noqa: E731
    assert ends(get("old")) == ("TUTICORIN", "TAMIL NADU", "SALEM", "TAMIL NADU", None)
    assert ends(get("old_route")) == ("CHENNAI", "TAMIL NADU", "METTUR", "TAMIL NADU", None)
    assert ends(get("local")) == ("TUTICORIN", "TAMIL NADU", "TUTICORIN", "TAMIL NADU", "TUTICORIN LOCAL 20")
    assert ends(get("typed")) == ("CHENNAI", "TAMIL NADU", "ERODE", "TAMIL NADU", None)
    assert ends(get("blr")) == ("TUTICORIN", "TAMIL NADU", "BENGALURU", "KARNATAKA", None)
    assert get("clash").destination_address == "CHENNAI TO SALEM"      # From says MADURAI: left for a person
    assert get("london") is None

    # Prices stay on their routes, label in step; the rate untouched.
    prices = {p.customer_destination_id: p for p in db.query(M.CustomerPricing).filter_by(customer_id=cust.id)}
    assert (prices[ids["old"]].customer_destination, prices[ids["old"]].rate) == ("SALEM", Decimal("31500.00"))
    assert prices[ids["typed"]].customer_destination == "ERODE"
    assert prices[ids["blr"]].customer_destination == "BENGALURU"

    # The trip keeps what was written on the day.
    tr = db.get(M.Trip, trip.id)
    assert (tr.origin, tr.destination, tr.destination_state) == ("CHENNAI", "CHENNAI TO ERODE", "TAMILNADU")

    # Edit History: a line per changed route, and the deletion.
    events = db.query(M.CustomerEditEvent).filter_by(customer_id=cust.id, actor_name="Route clean-up").all()
    assert sum(e.event == "Route Edited" for e in events) == 5
    assert sum(e.event == "Route Deleted" for e in events) == 1
    assert any("Destination Address: chennai to  erode → ERODE" in (e.details or "") for e in events)

    # Listed for a person.
    _, review = _read(tmp_path / "apply.csv")
    mine = {(r["id"], r["notes"].split(" (")[0].split(":")[0]) for r in review if r["customer"] == cust.name}
    assert (str(ids["local"]), "From and To are both TUTICORIN") in mine
    assert any(i == str(ids["clash"]) for i, _ in mine)

    # A second run finds nothing left to change.
    assert C.main(["--csv", str(tmp_path / "again.csv")]) == 0
    rows, _ = _read(tmp_path / "again.csv")
    assert all(rows[str(i)]["action"] == "ok" for k, i in ids.items() if k != "london")


def test_ssv_merge(db, world, tmp_path):
    import models as M
    keep, drop = M.Customer(name="SSV TRANS"), M.Customer(name="S S V TRANS")
    db.add_all([keep, drop])
    db.flush()
    a = M.CustomerDestination(customer_id=keep.id, origin_address="TUTICORIN", origin_state="TAMIL NADU",
                              destination_address="VIRALIMALAI", destination_state="TAMIL NADU", **COMBO)
    b = M.CustomerDestination(customer_id=drop.id, destination_name="VIRALIMALAI",
                              destination_state="TAMIL NADU", **COMBO)
    db.add_all([a, b])
    db.flush()
    db.add(M.CustomerPricing(customer_id=drop.id, customer_destination_id=b.id, customer_destination="VIRALIMALAI", rate=29000))
    db.add(_trip(customer_id=keep.id, origin="TUTICORIN", destination="VIRALIMALAI"))
    db.commit()

    assert C.main(["--apply", "--csv", str(tmp_path / "apply.csv")]) == 0
    db.rollback()   # a fresh read: the script saved in its own session
    assert db.get(M.Customer, drop.id).deleted_at is not None          # restorable from Deleted Customers
    assert db.get(M.CustomerDestination, b.id).customer_id == keep.id
    assert db.query(M.CustomerPricing).filter_by(customer_destination_id=b.id).one().customer_id == keep.id
    _, review = _read(tmp_path / "apply.csv")
    assert any("identical" in r["notes"] and str(a.id) in r["notes"] and str(b.id) in r["notes"] for r in review)
