"""Cleans up Our Customers → Destinations so every route reads From → To in
one standard form, before route distances are filled in (fill_route_distances.py)
and the empty-run checks are run.

Run it from the backend folder (it uses the .env's database):

    python scripts/clean_customer_destinations.py            # check only: lists every change, saves nothing
    python scripts/clean_customer_destinations.py --apply    # make the changes

What it fixes:
  old format   routes with no From / To address, only the older "destination
               name" (175 of them, all with prices): the name becomes the To,
               the From becomes TUTICORIN (where their trips start; a name
               typed as "CHENNAI TO SALEM" gives From CHENNAI, To SALEM). The
               name is cleared unless it says more than the To (e.g.
               "TUTICORIN LOCAL 20"), so it keeps showing as the route's label.
  "X TO Y"     a whole route typed into the To ("CHENNAI TO ERODE"): To = ERODE,
               From = CHENNAI when the From is empty or already CHENNAI.
  states       one spelling: the form's list (TAMIL NADU, KARNATAKA...);
               "TAMILNADU", "Tamil Nadu", "KARNATAKKA"... and empty ones filled.
  places       one spelling for the same town (BANGLORE / BENGLORE → BENGALURU,
               TIRUPUR → TIRUPPUR, TRICHY / TIRUCHI → TIRUCHIRAPPALLI...);
               spaces and capitals tidied.
  wrong state  a town checked by hand (BENGALURU, PUDUCHERRY, KARAIKAL, COCHIN...)
               gets its real state. Other towns' states are never changed by
               guess (the place list misses real towns like HOSUR); a town the
               list has only in another state is listed for a person.
  no From      a newer route with a To but no From takes the place its trips
               start from most, else TUTICORIN.
  LONDON       Raj Tradres' route to LONDON, UK is deleted (no trips, no price).
  SSV TRANS    "S S V TRANS" (no trips) is merged into "SSV TRANS": its routes
               and prices move across and it goes to Deleted Customers
               (restorable there).

It never touches trips: their From / To are what was written on the day.
Price rows keep a copy of their route's label; it is re-synced, as the app
does when a route is edited. Every changed route gets an Edit History line.
Anything it cannot settle (unknown place, CFS / yard names that need a map pin,
missing cargo details, two routes left identical) is listed for a person.

Every route is written to a CSV (route_cleanup_<date>_<time>.csv): before,
after, and notes.
"""
import argparse
import csv
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from database import SessionLocal  # noqa: E402
import models  # noqa: E402
import places  # noqa: E402

DEFAULT_ORIGIN = "TUTICORIN"
DEFAULT_STATE = "TAMIL NADU"

# Same town, different spellings -> (the spelling to keep, its state or None).
SPELLING = {
    "BANGLORE": ("BENGALURU", "KARNATAKA"), "BENGLORE": ("BENGALURU", "KARNATAKA"),
    "BANGALORE": ("BENGALURU", "KARNATAKA"), "BENGALURU": ("BENGALURU", "KARNATAKA"),
    "DENKANIIKOTTAI": ("DENKANIKOTTAI", None),
    "MADANAPALLI": ("MADANAPALLE", "ANDHRA PRADESH"), "MADANAPALLE": ("MADANAPALLE", "ANDHRA PRADESH"),
    "RAJAPALAIYAM": ("RAJAPALAYAM", None),
    "TIRUPUR": ("TIRUPPUR", None),
    "TIRUCHI": ("TIRUCHIRAPPALLI", None), "TRICHY": ("TIRUCHIRAPPALLI", None),
    "DINDUKAL": ("DINDIGUL", None),
    "DALMIYAPURAM": ("DALMIAPURAM", None),
    "PUDUKOTTAI": ("PUDUKKOTTAI", None),
    "CHINNAMANUR": ("CHINNAMANNUR", None),
    "CHAMRAJANAGAR": ("CHAMARAJANAGAR", "KARNATAKA"), "CHAMARAJANAGAR": ("CHAMARAJANAGAR", "KARNATAKA"),
    "PONDICHERRY": ("PUDUCHERRY", "PUDUCHERRY"), "PUDUCHERRY": ("PUDUCHERRY", "PUDUCHERRY"),
    "PABANASAM": ("PAPANASAM", None),
    "NAGAIPATTINAM": ("NAGAPATTINAM", None),
    "COCHIN, KL": ("COCHIN", "KERALA"), "COCHIN": ("COCHIN", "KERALA"),
    "SREENIVASA WHAREHOUSE": ("SREENIVASA WAREHOUSE", None),
    "HYDERABAD": ("HYDERABAD", "TELANGANA"),
    "HOSKOTE": ("HOSKOTE", "KARNATAKA"), "BIDADI": ("BIDADI", "KARNATAKA"), "JIGANI": ("JIGANI", "KARNATAKA"),
    "HAROHALLI": ("HAROHALLI", "KARNATAKA"), "BOMMASANDRA": ("BOMMASANDRA", "KARNATAKA"),
    "MALUR": ("MALUR", "KARNATAKA"), "KOPPAL": ("KOPPAL", "KARNATAKA"), "NANJANGUD": ("NANJANGUD", "KARNATAKA"),
    "DODDABALLAPURA": ("DODDABALLAPURA", "KARNATAKA"),
    "KARAIKAL": ("KARAIKAL", "PUDUCHERRY"),
    "KANNUR": ("KANNUR", "KERALA"),
    # Tamil Nadu towns the place list files only under a namesake elsewhere.
    "HOSUR": ("HOSUR", "TAMIL NADU"),
}
# Not towns: yards / CFSs / godowns. Kept as typed; they need a pin on the map.
FACILITY = re.compile(r"\b(CFS|TERMINAL|GODOWN|WAREHOUSE|WHAREHOUSE|YARD|PORT|ICD)\b")
SEARCH_STATES = ["TAMIL NADU", "KARNATAKA", "KERALA", "ANDHRA PRADESH", "PUDUCHERRY", "TELANGANA"]


def tidy(s):
    return re.sub(r"\s+", " ", (s or "").strip()).upper()


_index = {}


def found_in(state, name):
    """True when the place list has this name (any spelling of it) in that state."""
    if state not in _index:
        _index[state] = {e["_s"] for e in places._load(state)} | {e["_n"] for e in places._load(state)}
    return places.sound(name) in _index[state] or places.norm(name) in _index[state]


def fix_place(name, state):
    """(name, state, notes) with the spelling and state settled where we can."""
    notes = []
    name = tidy(name)
    if not name:
        return name, state, notes
    if name in SPELLING:
        new, st = SPELLING[name]
        if new != name:
            notes.append(f"spelling {name} -> {new}")
        name = new
        if st and st != state:
            notes.append(f"state {state or '(empty)'} -> {st} for {name}")
            state = st
        return name, state, notes
    if FACILITY.search(name):
        notes.append(f"{name} is a yard / CFS / godown: needs a map pin")
        return name, state, notes
    if state and found_in(state, name):
        return name, state, notes
    homes = [s for s in SEARCH_STATES if found_in(s, name)]
    if not state and len(homes) == 1:
        notes.append(f"state (empty) -> {homes[0]} for {name}")
        state = homes[0]
    elif homes:
        notes.append(f"CHECK STATE: {name} is marked {state or '(empty)'}; the place list has it in {', '.join(homes)}")
    else:
        notes.append(f"{name} not in the place list (the map may still find it)")
    return name, state, notes


def split_route(text):
    """'CHENNAI TO SALEM' -> ('CHENNAI', 'SALEM'); 'TUTICORIN LOCAL 20' -> (None,
    'TUTICORIN'); anything else -> (None, text)."""
    t = tidy(text)
    m = re.match(r"^(.+?)\s+TO\s+(.+)$", t)
    if m:
        return m.group(1).strip(), m.group(2).strip()
    m = re.match(r"^(.+?)\s+LOCAL(\s|$)", t)
    return (None, m.group(1).strip()) if m else (None, t)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="save the changes (default: check only)")
    ap.add_argument("--csv", help="where to write the CSV (default: the backend folder)")
    args = ap.parse_args(argv)

    db = SessionLocal()
    M = models
    dests = db.query(M.CustomerDestination).order_by(M.CustomerDestination.id).all()
    names = {c.id: c.name for c in db.query(M.Customer).all()}
    rows, review = [], []
    seen = defaultdict(list)
    now = datetime.now(timezone.utc)

    # Where each route's trips start from most (for routes with no From).
    trip_from = defaultdict(Counter)
    for d_id, o in db.query(M.Trip.customer_destination_id, M.Trip.origin).filter(
            M.Trip.customer_destination_id.isnot(None)).all():
        if o:
            trip_from[d_id][tidy(o)] += 1

    # S S V TRANS -> SSV TRANS (done in step 3; known now so step 2 spots routes the merge doubles up).
    dup = [c for c in db.query(M.Customer).filter(M.Customer.deleted_at.is_(None)).all()
           if places.norm(c.name) == "SSVTRANS"]
    keep = drop = None
    if len(dup) == 2:
        keep = max(dup, key=lambda c: db.query(M.Trip).filter(M.Trip.customer_id == c.id).count())
        drop = next(c for c in dup if c.id != keep.id)
    owner = (lambda cid: keep.id if drop and cid == drop.id else cid)

    # 1. LONDON
    deleted = set()
    for d in dests:
        if tidy(d.destination_address) == "LONDON":
            used = db.query(M.Trip).filter(M.Trip.customer_destination_id == d.id).count()
            priced = db.query(M.CustomerPricing).filter(M.CustomerPricing.customer_destination_id == d.id).count()
            if used or priced:
                review.append((d.id, names.get(d.customer_id), "LONDON route has trips or prices: left alone"))
                continue
            rows.append({"id": d.id, "customer": names.get(d.customer_id), "action": "DELETE",
                         "before": f"{d.origin_address} -> {d.destination_address} ({d.destination_state})",
                         "after": "", "notes": "not a truck route"})
            deleted.add(d.id)
            if args.apply:
                db.add(M.CustomerEditEvent(customer_id=d.customer_id, customer_name=names.get(d.customer_id),
                                           event="Route Deleted", actor_name="Route clean-up", actor_role="System",
                                           details=f"{d.destination_address} · not a truck route"))
                db.delete(d)

    # 2. Every other route
    for d in dests:
        if d.id in deleted:
            continue
        before = {k: getattr(d, k) for k in ("destination_name", "origin_address", "origin_state",
                                              "destination_address", "destination_state")}
        notes = []
        name = tidy(d.destination_name)
        o_addr, d_addr = tidy(d.origin_address), tidy(d.destination_address)
        o_st, d_st = places.state_name(d.origin_state), places.state_name(d.destination_state)
        if (d.origin_state or "").strip() and not o_st:
            notes.append(f"origin state '{d.origin_state}' unknown")
        if (d.destination_state or "").strip() and not d_st:
            st2 = places.state_name(re.sub(r"K{2,}", "K", d.destination_state.upper()))
            if st2:
                d_st = st2
            else:
                notes.append(f"destination state '{d.destination_state}' unknown")

        old_format = not o_addr and not d_addr and name
        if old_format:
            frm, to = split_route(name)
            d_addr = to
            o_addr = frm or DEFAULT_ORIGIN
            notes.append("old format converted" + ("" if frm else f" (From set to {DEFAULT_ORIGIN})"))
        else:
            frm, to = split_route(d_addr)
            if frm:
                if not o_addr or places.sound(o_addr) == places.sound(frm):
                    o_addr, d_addr = o_addr or frm, to
                    notes.append(f"To '{before['destination_address']}' -> '{to}'")
                else:
                    review.append((d.id, names.get(d.customer_id),
                                   f"To '{d_addr}' names a route but From is {o_addr}: left alone"))
            if d_addr and not o_addr:
                top = trip_from[d.id].most_common(1)
                o_addr = top[0][0] if top else DEFAULT_ORIGIN
                notes.append(f"From was empty -> {o_addr}" + (" (its trips' start)" if top else ""))

        if o_addr and not o_st:
            o_st = DEFAULT_STATE if o_addr == DEFAULT_ORIGIN else None
        d_addr, d_st, n1 = fix_place(d_addr, d_st)
        o_addr, o_st, n2 = fix_place(o_addr, o_st)
        notes += n1 + n2
        if o_addr and not o_st:
            o_st = DEFAULT_STATE
            notes.append("origin state empty -> TAMIL NADU")
        if d_addr and not d_st:
            d_st = DEFAULT_STATE
            notes.append("destination state empty -> TAMIL NADU")
        if o_addr and d_addr and o_addr == d_addr:
            review.append((d.id, names.get(d.customer_id), f"From and To are both {d_addr} (a local run?)"))

        # The name stays only when it says more than the To.
        if name:
            frm_n, to_n = split_route(name)
            if fix_place(to_n, d_st)[0] == d_addr and " LOCAL" not in name:
                name = ""
            elif not old_format and fix_place(to_n, d_st)[0] != d_addr:
                review.append((d.id, names.get(d.customer_id), f"name says {name} but To is {d_addr}: which is right?"))
        for n in notes:
            if n.startswith("CHECK STATE"):
                review.append((d.id, names.get(d.customer_id), n[len("CHECK STATE: "):]))
        after = {"destination_name": name or None, "origin_address": o_addr or None, "origin_state": o_st,
                 "destination_address": d_addr or None, "destination_state": d_st}
        seen[(owner(d.customer_id), o_addr, d_addr, name, d.cargo_classification, d.container_type,
              d.weight_in_tons)].append(d.id)
        if any(c is None for c in (d.cargo_classification, d.container_type, d.weight_in_tons)):
            review.append((d.id, names.get(d.customer_id), "cargo / container / weight missing"))
        changed = [k for k in after if (before[k] or None) != after[k]]
        rows.append({"id": d.id, "customer": names.get(d.customer_id), "action": "CHANGE" if changed else "ok",
                     "before": f"{before['origin_address']} ({before['origin_state']}) -> {before['destination_address']} ({before['destination_state']}) [name {before['destination_name']}]",
                     "after": f"{o_addr} ({o_st}) -> {d_addr} ({d_st})" + (f" [name {name}]" if name else ""),
                     "notes": "; ".join(notes)})
        if changed and args.apply:
            label_before = (d.destination_name or d.destination_address or "(route)").strip()
            for k in changed:
                setattr(d, k, after[k])
            if {"origin_address", "destination_address", "origin_state", "destination_state"} & set(changed) \
                    and d.distance_source not in (None, "typed"):
                d.approx_distance_km = None   # measured for the old text; fill_route_distances redoes it
                d.distance_source = None
            label = d.destination_name or d.destination_address
            for model in (M.CustomerPricing, M.FinalCustomerPricing):
                db.query(model).filter(model.customer_destination_id == d.id).update(
                    {model.customer_destination: label}, synchronize_session=False)
            db.add(M.CustomerEditEvent(
                customer_id=d.customer_id, customer_name=names.get(d.customer_id), event="Route Edited",
                actor_name="Route clean-up", actor_role="System",
                details=" · ".join([label_before] + [f"{k.replace('_', ' ').title()}: {before[k] or '—'} → {after[k] or '—'}" for k in changed])))

    # 3. S S V TRANS -> SSV TRANS
    if drop:
        n_trips = db.query(M.Trip).filter(M.Trip.customer_id == drop.id).count()
        if n_trips:
            review.append((drop.id, drop.name, "has trips: not merged"))
        else:
            moved = db.query(M.CustomerDestination).filter(M.CustomerDestination.customer_id == drop.id).count()
            rows.append({"id": drop.id, "customer": drop.name, "action": "MERGE",
                         "before": f"{drop.name} (#{drop.id}, {moved} routes, 0 trips)",
                         "after": f"into {keep.name} (#{keep.id}); {drop.name} -> Deleted Customers", "notes": ""})
            if args.apply:
                for model in (M.CustomerDestination, M.CustomerPricing, M.FinalCustomerPricing, M.CustomerOrigin):
                    db.query(model).filter(model.customer_id == drop.id).update(
                        {model.customer_id: keep.id}, synchronize_session=False)
                drop.deleted_at = now
                db.add(M.CustomerEditEvent(customer_id=keep.id, customer_name=keep.name, event="Customer Edited",
                                           actor_name="Route clean-up", actor_role="System",
                                           details=f"Merged in {drop.name}: {moved} routes and their prices"))
                db.add(M.CustomerEditEvent(customer_id=drop.id, customer_name=drop.name, event="Customer Deleted",
                                           actor_name="Route clean-up", actor_role="System",
                                           details=f"Merged into {keep.name}"))

    # 4. Routes now identical (same customer, ends, name, cargo / container / weight).
    for k, ids in seen.items():
        if len(ids) > 1:
            review.append((ids[0], names.get(k[0]), f"routes {ids} are now identical ({k[1]} -> {k[2]}): pick one"))

    stamp = now.strftime("%Y%m%d_%H%M")
    out = args.csv or os.path.join(os.path.dirname(__file__), "..", f"route_cleanup_{stamp}.csv")
    with open(out, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=["id", "customer", "action", "before", "after", "notes"])
        w.writeheader()
        w.writerows(rows)
        for i, c, why in review:
            w.writerow({"id": i, "customer": c, "action": "REVIEW", "notes": why})

    if args.apply:
        db.commit()
    acts = Counter(r["action"] for r in rows)
    print(("SAVED" if args.apply else "CHECK ONLY (nothing saved)") + f": {len(rows)} rows, {dict(acts)}")
    print(f"for a person to look at: {len(review)}")
    print("CSV:", os.path.abspath(out))
    db.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
