"""Trip Profitability's journey rows (2026-12-09): every Import trip (and old
OUTSTATION trip) is shown as a journey - the trip, the Return Loads linked
after it, and the empty km of their own trip sheets (the way to each Return
Load's pickup and the way home) - judged as one row.

Why: an Import trip's sheet holds the whole journey's km. Judged trip by trip,
the Import trip looked fine, its way home sat in "Empty running" and its Return
Loads (0 km sheets) looked free. As one row, the journey carries all its km.

What stays as it was: the money of every trip and empty run (pl_compute), so
the Trucks tab, the Excel and the totals don't move. Only the grouping is new:
  - a trip row in a journey gets journey_id (the Import trip's id);
  - a sheet's empty run on a journey's own sheets, and km between two sheets of
    the same journey, get journey_id - they belong to the journey's row now,
    not to the Empty running line;
  - km between sheets that lead INTO a journey (the run to its first pickup)
    stay on the Empty running line.
Return Loads in another period than their Import trip stay their own rows
(each period keeps its own trips), marked with the journey they belong to.
A trip under review (or an empty run on its sheet) is left out of its
journey's money, as it's left out of the totals - the journey still counts
its other trips; only a journey whose trips are all under review is left out.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

import models
from categories import takes_return

RETURN = "RETURN TRIP"


def _f(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _sum(vals: list):
    return None if any(v is None for v in vals) else sum(vals)


def build(db: Session, all_trips: list[dict], all_runs: list[dict]) -> dict[int, dict]:
    """Marks the rows (journey_id) and returns {Import trip id: journey}.
    all_trips: every trip row of the period; all_runs: every empty run row
    (sheet and between). Money is read from the rows, not worked out again."""
    by_id = {t["trip_id"]: t for t in all_trips if t.get("trip_id")}
    heads = [t for t in all_trips if takes_return(t.get("trip_category") or "")]
    if not heads:
        return {}
    links: dict[int, models.Trip] = {
        t.return_of_trip_id: t for t in db.query(models.Trip)
        .filter(models.Trip.deleted_at.is_(None), models.Trip.status != "Cancelled",
                models.Trip.return_of_trip_id.isnot(None), models.Trip.trip_category == RETURN).all()}

    out: dict[int, dict] = {}
    for h in heads:
        chain, cur, seen = [], h["trip_id"], {h["trip_id"]}
        while len(chain) < 11:
            nxt = links.get(cur)
            if nxt is None or nxt.id in seen:
                break
            seen.add(nxt.id)
            chain.append(nxt)
            cur = nxt.id
        members = [h] + [by_id[m.id] for m in chain if m.id in by_id]
        outside = [m.trip_id for m in chain if m.id not in by_id]
        for m in members:
            m["journey_id"] = h["trip_id"]
        out[h["trip_id"]] = {"head": h, "members": members, "outside": outside, "runs": []}
    # A Return Load whose Import trip counts in another period: say whose it is.
    for t in all_trips:
        if t.get("trip_category") == RETURN and "journey_id" not in t:
            tr = db.get(models.Trip, t["trip_id"])
            hid = tr.return_of_trip_id if tr is not None else None
            seen = set()
            while hid and hid not in seen:
                seen.add(hid)
                p = db.get(models.Trip, hid)
                if p is None:
                    break
                if takes_return(p.trip_category or ""):
                    t["journey_of"] = p.trip_id
                    break
                hid = p.return_of_trip_id

    member_of = {m["trip_id"]: hid for hid, j in out.items() for m in j["members"]}
    code_of = {m["trip_code"]: hid for hid, j in out.items() for m in j["members"] if m.get("trip_code")}
    for x in all_runs:
        if x.get("kind") == "between":
            a, b = (x.get("trips") or [None, None])[:2]
            hid = code_of.get(a)
            if hid is not None and code_of.get(b) == hid:      # between two sheets of the same journey
                x["journey_id"] = hid
                out[hid]["runs"].append(x)
        else:
            hid = member_of.get(x.get("trip_id"))
            if hid is not None:                                # on one of the journey's own sheets
                x["journey_id"] = hid
                out[hid]["runs"].append(x)

    for hid, j in out.items():
        h = j["head"]
        # Trips under review are left out of the money (as of the totals);
        # they're still listed under the journey with their own flag.
        review = [m for m in j["members"] if m.get("excluded_from_totals")]
        ms = [m for m in j["members"] if not m.get("excluded_from_totals")] or j["members"]
        runs = [x for x in j["runs"] if not x.get("excluded_from_totals")]
        whole = len(review) == len(j["members"])
        # A Return Load whose sheet has no km (the Import trip's sheet holds the
        # journey's km): inside the journey it's its hire less its trip expenses,
        # its run being in the journey's km already. Only when the journey's own
        # km are known - a journey with no km at all still can't be judged.
        has_km = _f(h.get("total_km")) > 0
        rl = lambda m: m is not h and has_km and _f(m.get("total_km")) <= 0
        mm = [{**m["money"], "diesel": 0.0, "truck_expenses": 0.0, "final_profit": m["money"]["trip_profit"]}
              if rl(m) and m["money"]["final_profit"] is None else m["money"] for m in ms]
        j["zero_km"] = [m.get("trip_code") for m in j["members"] if rl(m)]
        rm = [x["money"] for x in runs]
        hire = sum(_f(m["hire_amount"]) for m in ms)
        texp = sum(_f(m["total_expense"]) for m in ms)
        diesel = _sum([m["diesel"] for m in mm] + [r["diesel"] for r in rm])
        truck = _sum([m["truck_expenses"] for m in mm] + [r["truck_expenses"] for r in rm])
        final = _sum([m["final_profit"] for m in mm] + [r["final_profit"] for r in rm])
        loaded = sum(_f(m.get("total_km")) for m in ms)
        empty = sum(_f(x["km"]) for x in runs)
        j.update({
            "trip_id": hid, "trip_code": h.get("trip_code") or "", "trip_date": h.get("trip_date"),
            "end_date": max((m.get("trip_date") or "" for m in j["members"]), default=h.get("trip_date")),
            "truck_id": h.get("truck_id"), "registration_number": h.get("registration_number") or "",
            "trip_ids": [m["trip_id"] for m in j["members"]], "trip_codes": [m.get("trip_code") or "" for m in j["members"]],
            "return_loads": len(j["members"]) - 1,
            "under_review": [m.get("trip_code") or "" for m in review],
            "km": loaded + empty, "loaded_km": loaded, "empty_km": empty,
            "hire": hire, "trip_expenses": texp,
            "money": {"trip_profit": hire - texp, "diesel": diesel,
                      "gross": hire - texp - diesel if diesel is not None else None,
                      "truck_expenses": truck, "final_profit": final},
            "excluded_from_totals": whole,
        })
    return out


def matches(j: dict, shown_ids: set[int]) -> bool:
    """A journey is listed when any of its trips is (a search can match a Return Load)."""
    return any(i in shown_ids for i in j["trip_ids"])


def row_totals(trips: list[dict], journeys: list[dict], runs: list[dict]) -> dict:
    """The table's rows - trips outside a journey, and journeys - counted and
    judged once each; the Empty running line is what's left outside journeys."""
    rows = [t for t in trips if "journey_id" not in t] + journeys
    counted = [r for r in rows if not r.get("excluded_from_totals")]
    judged = [r for r in counted if r["money"]["final_profit"] is not None]
    profitable = sum(1 for r in judged if r["money"]["final_profit"] >= 0)
    loose = [x for x in runs if "journey_id" not in x and not x.get("excluded_from_totals")]
    loose_judged = [x for x in loose if x["money"]["final_profit"] is not None]
    cost = -sum(x["money"]["final_profit"] for x in loose_judged)
    final = sum(r["money"]["final_profit"] for r in judged) if judged else None
    with_diesel = [r for r in counted if r["money"].get("diesel") is not None]
    return {
        "rows": len(rows), "counted": len(counted), "journeys": len(journeys),
        "journeys_with_return_loads": sum(1 for j in journeys if j["return_loads"] > 0),
        "judged": len(judged), "profitable": profitable, "non_profitable": len(judged) - profitable,
        "profitable_pct": round(profitable / len(judged) * 100) if judged else None,
        "non_profitable_pct": round((len(judged) - profitable) / len(judged) * 100) if judged else None,
        "unjudged": len(counted) - len(judged),
        "gross_rows": len(with_diesel),
        "diesel": sum(r["money"]["diesel"] for r in with_diesel),
        "gross": sum(r["money"]["gross"] for r in with_diesel),
        "truck_expenses": sum(r["money"]["truck_expenses"] or 0 for r in counted),
        "final": final,
        "empty": {"runs": len(loose), "km": sum(_f(x["km"]) for x in loose),
                  "diesel": sum(x["money"]["diesel"] or 0 for x in loose_judged),
                  "truck_expenses": sum(x["money"]["truck_expenses"] or 0 for x in loose_judged),
                  "cost": cost, "unjudged": len(loose) - len(loose_judged),
                  "loaded_km": sum(_f(r.get("total_km") if "total_km" in r else r.get("km")) for r in counted)},
        "final_after_empty": final - cost if final is not None else None,
    }


def out(j: dict) -> dict:
    """A journey as the page gets it (its trips are the trip rows with journey_id)."""
    return {k: j[k] for k in ("trip_id", "trip_code", "trip_date", "end_date", "truck_id", "registration_number",
                              "trip_ids", "trip_codes", "return_loads", "outside", "km", "loaded_km", "empty_km",
                              "hire", "trip_expenses", "money", "excluded_from_totals", "zero_km", "under_review")}
