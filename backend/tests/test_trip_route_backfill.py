"""main._backfill_trip_route_links: an unlinked trip is linked to its
customer's route only when exactly one route fits it - and an Export from
Tuticorin is never linked to a Chennai route that reads like its own."""
from test_clean_customer_destinations import COMBO, _trip
from world import tag

EXPORT = {**COMBO, "cargo_classification": "EXPORT"}


def test_an_export_is_not_linked_to_another_ports_route(db, world):
    import main
    import models as M
    cust = M.Customer(name=f"PYTEST EXPORTER {tag()}")
    db.add(cust)
    db.flush()
    chennai = M.CustomerDestination(customer_id=cust.id, origin_address="CHENNAI", origin_state="TAMIL NADU",
                                    destination_address="ERODE", destination_state="TAMIL NADU", **EXPORT)
    db.add(chennai)
    db.flush()
    spec = main._CONTAINER_TYPE_TO_SPEC.get(EXPORT["container_type"], "")
    common = dict(customer_id=cust.id, cargo_classification="EXPORT", container_specification=spec,
                  cargo_weight=EXPORT["weight_in_tons"], trip_category="OUTSTATION", use_custom_route=False)
    tut = _trip(origin="TUTICORIN", destination="ERODE", **common)
    db.add(tut)
    db.commit()

    main._backfill_trip_route_links()
    db.rollback()
    assert db.get(M.Trip, tut.id).customer_destination_id is None      # TRP-1852: Chennai's km, wrongly

    # Its own Tuticorin route: linked.
    own = M.CustomerDestination(customer_id=cust.id, origin_address="TUTICORIN", origin_state="TAMIL NADU",
                                destination_address="ERODE", destination_state="TAMIL NADU", **EXPORT)
    db.add(own)
    db.commit()
    main._backfill_trip_route_links()
    db.rollback()
    assert db.get(M.Trip, tut.id).customer_destination_id == own.id
