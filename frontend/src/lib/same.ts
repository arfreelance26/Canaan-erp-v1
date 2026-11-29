import { STABLE_MS } from "./api-cache";

// When each kept value was first handed out: a value is kept for at most
// STABLE_MS, then replaced once, so anything worked out from the clock while
// rendering it ("Overdue", "2 days ago") still updates within a minute.
const keptSince = new WeakMap<object, number>();
function stillFresh(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  const since = keptSince.get(value);
  if (since === undefined) {
    keptSince.set(value, Date.now());
    return true;
  }
  return Date.now() - since < STABLE_MS;
}

/**
 * `next`, unless it holds exactly what `prev` already holds, then `prev`
 * itself (for up to a minute; see STABLE_MS). Use it in a state setter
 * (`setX((p) => sameOr(p, fresh))`) for data that is refetched on a timer: an
 * unchanged refetch then keeps the same object, so React skips the re-render
 * of everything that shows it.
 */
export function sameOr<T>(prev: T, next: T): T {
  if (prev === next) return prev;
  try {
    return JSON.stringify(prev) === JSON.stringify(next) && stillFresh(prev) ? prev : next;
  } catch {
    return next;
  }
}

/** Background pings (page views/clicks, worked time) broadcast as
 *  "data_changed" by older servers: nothing on screen depends on them. */
export const BACKGROUND_RESOURCES = new Set(["activity", "usage"]);

/**
 * `next`, unless it holds the very same items as `prev` in the same order,
 * then `prev`. Cheap (compares references, not contents): a filtered or
 * sliced copy of a cached list keeps its rows' objects while the list
 * hasn't changed, so an unchanged refresh keeps the old array and React
 * skips the re-render.
 */
export function sameList<T>(prev: T[], next: T[]): T[] {
  if (prev === next) return prev;
  if (prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) if (prev[i] !== next[i]) return next;
  return stillFresh(prev) ? prev : next;
}
