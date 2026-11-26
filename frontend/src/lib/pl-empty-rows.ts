/**
 * Empty runs as rows among the trips — shared by the Profitability page
 * (Trip Profitability, "Include empty runs") and its PDF report, so both list
 * them the same way:
 *  - a sheet's empty run is split into its legs (splitEmpty), each leg's km and
 *    cost its share of the run's by km;
 *  - each row sits where it was run: a leg to a Return Trip's pickup and a run
 *    between two sheets just before that trip, "back to base / not explained"
 *    just after the journey's last trip (placeEmpties).
 */
import type { PlEmptyRun } from "@/lib/api";

/** One row of an empty run; a sheet's run split by leg keeps the whole run for its window. */
export type EmptyPiece = PlEmptyRun & { whole?: PlEmptyRun };

export type TripOrEmpty<T> = { kind: "trip"; t: T } | { kind: "empty"; x: EmptyPiece };

/** The page's "Include empty runs" tick (remembered per browser). */
export const INCLUDE_EMPTY_KEY = "canaan.pl.includeEmpty";

export function readIncludeEmpty(): boolean {
  try { return localStorage.getItem(INCLUDE_EMPTY_KEY) === "1"; } catch { return false; }
}

/** A sheet's empty run, one row per leg (each leg's km and cost its share of
 *  the run's, so the rows still add up to the run). */
export function splitEmpty(x: PlEmptyRun): EmptyPiece[] {
  if (x.kind !== "sheet" || x.legs.length < 1) return [x];
  if (x.legs.length === 1 && !x.legs[0].before) return [x];
  const total = x.legs.reduce((a, l) => a + l.km, 0);
  if (total <= 0) return [x];
  const part = (v: number | null, f: number) => (v == null ? null : v * f);
  return x.legs.map((l) => {
    const f = l.km / total;
    return {
      ...x, legs: [l], km: Math.round(x.km * f * 10) / 10,
      diesel: part(x.diesel, f), truckExpenses: part(x.truckExpenses, f), finalProfit: part(x.finalProfit, f),
      whole: x,
    };
  });
}

/** An empty run's legs for a Route column: a between-sheets run is one leg. */
export function emptyLegs(x: PlEmptyRun): { from: string; to: string; km: number }[] {
  if (x.kind === "between") return [{ from: x.from, to: x.to, km: x.km }];
  return x.legs.length ? x.legs : [{ from: x.to, to: "", km: x.km }];
}

/** Trips in date order (oldest- or newest-first) with each empty run placed
 *  where it was run. Rows read in time order: oldest-first a run that happened
 *  before a trip sits above it, newest-first below it. */
export function placeEmpties<T extends { tripCode: string }>(sorted: T[], empties: PlEmptyRun[], dir: "asc" | "desc"): TripOrEmpty<T>[] {
  const ex = empties.filter((x) => x.km > 0).flatMap(splitEmpty);
  const pos = new Map<string, number>();
  sorted.forEach((t, i) => { if (t.tripCode) pos.set(t.tripCode, i); });
  const after = new Map<number, EmptyPiece[]>();
  const before = new Map<number, EmptyPiece[]>();
  const loose: EmptyPiece[] = [];
  const place = (i: number, x: EmptyPiece, ranBefore: boolean) => {
    const m = ranBefore === (dir === "asc") ? before : after;
    m.set(i, [...(m.get(i) ?? []), x]);
  };
  for (const x of ex) {
    // Between two sheets, or a leg to a Return Trip's pickup: just before that trip.
    const next = x.kind === "between" ? x.trips[1] : x.legs[0]?.before ?? null;
    if (next != null) {
      const i = pos.get(next);
      if (i == null) loose.push(x); else place(i, x, true);
      continue;
    }
    // Back to base / not explained: just after the journey's last trip.
    const at = x.trips.map((c) => pos.get(c)).filter((v): v is number => v != null);
    if (!at.length) { loose.push(x); continue; }
    place(dir === "asc" ? Math.max(...at) : Math.min(...at), x, false);
  }
  const out: TripOrEmpty<T>[] = [];
  sorted.forEach((t, i) => {
    (before.get(i) ?? []).forEach((x) => out.push({ kind: "empty", x }));
    out.push({ kind: "trip", t });
    (after.get(i) ?? []).forEach((x) => out.push({ kind: "empty", x }));
  });
  return [...out, ...loose.map((x): TripOrEmpty<T> => ({ kind: "empty", x }))];
}
