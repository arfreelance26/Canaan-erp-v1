"use client";

/**
 * Stale-While-Revalidate (SWR) cache for GET API requests.
 *
 * Why: on slow connections the app blocked on every `Promise.all([...list()])`
 * before it could paint, and every WebSocket/autorefresh tick re-hit the
 * network (and therefore the DB) even when nothing had changed. This layer:
 *
 *   1. Serves a persisted cache instantly (localStorage) so pages paint
 *      immediately after a reload, even offline / on a slow link.
 *   2. Skips the network entirely inside a short "fresh" window — the biggest
 *      win for "don't hit the DB all the time": rapid refetches within
 *      FRESH_MS return the cached value with zero requests.
 *   3. De-duplicates concurrent identical GETs into a single in-flight request.
 *   4. Revalidates stale entries in the background and, when the data actually
 *      changed, notifies subscribers (useAutoRefresh) to re-render with fresh data.
 *   5. Invalidates affected entries on any mutation (POST/PUT/PATCH/DELETE).
 */

type Entry = { data: unknown; ts: number };

const LS_PREFIX = "canaan_cache:";

// Within this window a GET is served from cache with NO network call at all.
// Keep it short so realtime feel is preserved while killing redundant bursts.
export const FRESH_MS = 12_000;
// Beyond this, a persisted entry is considered too old to show and is fetched fresh.
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Cap how many entries we persist to avoid blowing the localStorage quota.
const MAX_LS_ENTRIES = 120;

const mem = new Map<string, Entry>();
// The JSON of what mem holds (so a refresh is compared without re-serialising
// the old value) and when each key was last written to localStorage.
const jsonOf = new Map<string, string>();
const savedAt = new Map<string, number>();
// Unchanged data is re-saved to localStorage at most this often (only its time
// moves on): writing a multi-MB list there blocks the screen on every refresh.
const RESAVE_MS = 5 * 60 * 1000;
// Unchanged data keeps handing out the same object for up to this long, then
// a fresh copy once. Pages that show time-based labels from it ("Overdue",
// "Expiring soon", "today / yesterday") re-rendered on every refresh before
// (each one built new objects); this keeps them current to within a minute
// while sparing the re-render on every few-second refresh.
export const STABLE_MS = 60 * 1000;
const handedOutAt = new Map<string, number>();
const inflight = new Map<string, Promise<unknown>>();
const revalListeners = new Set<() => void>();
// Per-resource write counter ("/trips" -> n), bumped on every invalidation. A
// GET records it when it starts; if it changed by the time the response lands,
// the response may predate the write and must not be cached.
const generations = new Map<string, number>();

/** Top-level resource segment of a path: "/trips/12/collect-sheet" -> "/trips". */
function resourceOf(path: string) {
  return "/" + (path.replace(/^\//, "").split(/[/?]/)[0] ?? "");
}

/** Current write generation for the resource `path` belongs to. */
export function cacheGeneration(path: string): number {
  return generations.get(resourceOf(path)) ?? 0;
}

function lsKey(key: string) {
  return LS_PREFIX + key;
}

function readLS(key: string): Entry | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = pendingLS.get(key) ?? window.localStorage.getItem(lsKey(key));
    return raw ? (JSON.parse(raw) as Entry) : null;
  } catch {
    return null;
  }
}

// Writes waiting for the browser to be idle (key → text). localStorage writes
// block the screen (the trip list alone is ~2.6 MB), so they're made between
// frames, never in the middle of a click, a scroll or typing. A newer write to
// the same key replaces the waiting one, and an invalidation drops it.
const pendingLS = new Map<string, string>();
// Texts this long didn't fit even after making room: don't evict everything
// else again for a write that can't succeed (key → failed length).
const tooBig = new Map<string, number>();
let flushScheduled = false;

function writeLS(key: string, entry: Entry, json?: string) {
  if (typeof window === "undefined") return;
  // Same text JSON.stringify(entry) gives, without serialising the data twice.
  const text = json !== undefined ? `{"data":${json},"ts":${entry.ts}}` : JSON.stringify(entry);
  savedAt.set(key, entry.ts);
  pendingLS.set(key, text);
  scheduleFlush();
}

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
  if (w.requestIdleCallback) w.requestIdleCallback(flushLS, { timeout: 2000 });
  else window.setTimeout(flushLS, 200);
}

/** Make the waiting writes now (also when the page is being hidden or closed). */
export function flushLS() {
  flushScheduled = false;
  if (typeof window === "undefined") return;
  for (const [key, text] of Array.from(pendingLS)) {
    pendingLS.delete(key);
    if (text.length >= (tooBig.get(key) ?? Infinity)) continue;
    try {
      window.localStorage.setItem(lsKey(key), text);
    } catch {
      // Quota hit — evict the oldest half of our cache entries and retry once.
      evictOldest();
      try {
        window.localStorage.setItem(lsKey(key), text);
        tooBig.delete(key);
      } catch {
        /* give up silently; in-memory cache still works. */
        tooBig.set(key, text.length);
      }
    }
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushLS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushLS(); });
}

/** An entry's time, read off the end of its text ({"data":…,"ts":N}) rather
 *  than parsing megabytes of data just to sort by age. */
function storedTs(raw: string | null): number {
  if (!raw) return 0;
  const m = /"ts":(\d+)\}\s*$/.exec(raw.slice(-40));
  if (m) return Number(m[1]);
  try {
    return (JSON.parse(raw) as Entry).ts ?? 0;
  } catch {
    return 0;
  }
}

function evictOldest() {
  if (typeof window === "undefined") return;
  const entries: Array<{ k: string; ts: number }> = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = window.localStorage.key(i);
    if (!k || !k.startsWith(LS_PREFIX)) continue;
    entries.push({ k, ts: storedTs(window.localStorage.getItem(k)) });
  }
  entries.sort((a, b) => a.ts - b.ts);
  const removeCount = Math.max(entries.length - Math.floor(MAX_LS_ENTRIES / 2), Math.ceil(entries.length / 2));
  for (let i = 0; i < removeCount; i++) window.localStorage.removeItem(entries[i].k);
}

/** Retrieve a cached entry (in-memory first, then persisted). Returns null if absent/expired. */
export function cacheGet(key: string): Entry | null {
  let entry = mem.get(key);
  if (!entry) {
    const persisted = readLS(key);
    if (persisted) {
      mem.set(key, persisted);
      savedAt.set(key, persisted.ts);
      entry = persisted;
    }
  }
  if (!entry) return null;
  if (Date.now() - entry.ts > MAX_AGE_MS) return null;
  return entry;
}

/** Store a fresh response. Returns whether it changed, and the value to hand
 *  out: when nothing changed that is the value already cached, the very same
 *  object, so pages see the same data, their memos hold and React skips the
 *  re-render (a new copy of the same 1,700 trips re-rendered whole tables). */
export function cacheStore(key: string, data: unknown, text?: string): { changed: boolean; data: unknown } {
  const prev = mem.get(key);
  // The server's own response text when given: comparing it costs next to
  // nothing, where serialising 1,700 trips again took a noticeable moment.
  const json = text ?? JSON.stringify(data) ?? "null";
  const prevJson = prev ? (jsonOf.get(key) ?? JSON.stringify(prev.data)) : undefined;
  const changed = prevJson !== json;
  const now = Date.now();
  const keep = !changed && !!prev && now - (handedOutAt.get(key) ?? 0) < STABLE_MS;
  if (!keep) handedOutAt.set(key, now);
  const entry: Entry = { data: keep ? prev!.data : data, ts: now };
  mem.set(key, entry);
  jsonOf.set(key, json);
  if (changed || now - (savedAt.get(key) ?? 0) >= RESAVE_MS) writeLS(key, entry, json);
  return { changed, data: entry.data };
}

/**
 * A refresh whose response text is exactly what is cached: hand back the
 * cached value (and mark it fresh) without parsing the text at all. Parsing
 * an unchanged 2.6 MB trip list took 25-40 ms of the main thread on every
 * refresh; comparing the text is a fraction of that. Undefined when the text
 * differs, or when the cached value has been handed out for STABLE_MS (then
 * the caller parses as before, so a fresh copy still goes out once a minute).
 */
export function cacheReuse(key: string, text: string): { data: unknown } | undefined {
  const prev = mem.get(key);
  if (!prev || jsonOf.get(key) !== text) return undefined;
  const now = Date.now();
  if (now - (handedOutAt.get(key) ?? 0) >= STABLE_MS) return undefined;
  const entry: Entry = { data: prev.data, ts: now };
  mem.set(key, entry);
  if (now - (savedAt.get(key) ?? 0) >= RESAVE_MS) writeLS(key, entry, text);
  return { data: prev.data };
}

/** Store a value; returns true if the value actually changed vs. what was cached. */
export function cacheSet(key: string, data: unknown): boolean {
  return cacheStore(key, data).changed;
}

// One converted copy per cached response and converter: the same raw list
// gives back the same converted list, so a refresh that changed nothing
// doesn't rebuild every row (and re-render every table) for nothing.
const converted = new WeakMap<object, Map<unknown, unknown>>();

/** `list.map(fn)`, remembered for this exact list and fn. */
export function mapList<I, O>(list: I[], fn: (item: I, index: number, all: I[]) => O): O[] {
  if (!Array.isArray(list)) return (list as unknown as I[]).map(fn);  // same error as before on a bad response
  return convertOnce(list, fn, () => list.map(fn));
}

/** `fn(value)`, remembered for this exact value and fn. */
export function convert<I, O>(value: I, fn: (value: I) => O): O {
  if (value === null || typeof value !== "object") return fn(value);
  return convertOnce(value as object, fn, () => fn(value));
}

function convertOnce<O>(value: object, fn: unknown, make: () => O): O {
  let byFn = converted.get(value);
  if (!byFn) converted.set(value, (byFn = new Map()));
  if (byFn.has(fn)) return byFn.get(fn) as O;
  const out = make();
  byFn.set(fn, out);
  return out;
}

/** Deduplicate concurrent identical GETs into one in-flight promise. */
export function dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const p: Promise<T> = fn().finally(() => {
    // Only clear our own slot — an invalidation may have replaced it already.
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/**
 * Invalidate cache entries touched by a mutation on `path`.
 * Clears everything sharing the top-level resource segment (e.g. a POST to
 * "/trips/123/status" drops all "/trips..." GETs) so the next read is fresh.
 */
export function cacheInvalidate(path: string) {
  const seg = resourceOf(path);
  dropWhere(seg, (k) => k === seg || k.startsWith(seg + "/") || k.startsWith(seg + "?"));
  // A change to anything that feeds a cost also drops the cost figures worked
  // out from it (they live under other resources, so the rule above misses them).
  // (The calculator's own saves — "running-cost" — count too: Manual figures
  // feed Profitability's Trip Breakdown.)
  if (COST_INPUT_RESOURCES.has(seg.slice(1)) || seg === "/running-cost") {
    for (const prefix of COST_DERIVED_PREFIXES) {
      if (prefix === seg || prefix.startsWith(seg + "/")) continue;  // already dropped above
      dropWhere(resourceOf(prefix), (k) => k === prefix || k.startsWith(prefix));
    }
  }
}

/** Resources (first path segment) whose changes feed Cost/KM: fuel logs and
 *  maintenance (/maintenance), EMI (/finance), tyres, trucks / run config /
 *  documents (/trucks, /compliance-records), trips and trip sheets (/trips),
 *  and approved deletions (/deletion-approvals deletes a trip, truck, fuel
 *  log or maintenance bill). */
export const COST_INPUT_RESOURCES = new Set([
  "trips", "maintenance", "finance", "trucks", "compliance-records", "deletion-approvals",
  "tyre-inventory", "tyre-fitment", "tyre-range-config", "tyre-layout-type-config",
]);

/** Cached figures worked out from those inputs. */
const COST_DERIVED_PREFIXES = [
  "/running-cost",               // Cost/KM (all modes), cost parts, monthly distance
  "/pl-summary",                 // Profitability + Trip Breakdown
  "/trips/route-insights",       // Customer Insights
  "/trucks/compliance-per",      // compliance per km / per day
  "/trucks/cost-per-km-ranking", // Assign Trip's truck ranking
  "/maintenance/cost-per",       // maintenance per km / per day
  "/maintenance/fuel-stats",     // mileage
  "/maintenance/trucks/",        // per-truck maintenance cost summary + fuel stats
];

function dropWhere(seg: string, drop: (k: string) => boolean) {
  generations.set(seg, (generations.get(seg) ?? 0) + 1);
  for (const k of Array.from(mem.keys())) if (drop(k)) { mem.delete(k); jsonOf.delete(k); savedAt.delete(k); handedOutAt.delete(k); }
  for (const k of Array.from(pendingLS.keys())) if (drop(k)) pendingLS.delete(k);
  // Forget in-flight GETs too: they started before this write, so a read made
  // after it must not join them and get pre-write data back.
  for (const k of Array.from(inflight.keys())) if (drop(k)) inflight.delete(k);
  if (typeof window !== "undefined") {
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const raw = window.localStorage.key(i);
      if (raw && raw.startsWith(LS_PREFIX) && drop(raw.slice(LS_PREFIX.length))) {
        window.localStorage.removeItem(raw);
      }
    }
  }
}

/** Nothing kept is trusted as current any more: it can still be shown at once, but
 *  each value is checked with the server when next read. For a change that may
 *  reach other records, and after the live connection was down. */
export function cacheExpireAll() {
  const old = Date.now() - FRESH_MS - 1;
  for (const entry of mem.values()) entry.ts = Math.min(entry.ts, old);
  // GETs under way started before the change: don't join them, nor keep their answer as fresh.
  for (const seg of new Set(Array.from(inflight.keys(), resourceOf))) generations.set(seg, (generations.get(seg) ?? 0) + 1);
  inflight.clear();
}

/** Wipe the entire cache (call on logout / user switch). */
export function cacheClear() {
  mem.clear();
  jsonOf.clear();
  savedAt.clear();
  pendingLS.clear();
  handedOutAt.clear();
  inflight.clear();
  if (typeof window === "undefined") return;
  for (let i = window.localStorage.length - 1; i >= 0; i--) {
    const k = window.localStorage.key(i);
    if (k && k.startsWith(LS_PREFIX)) window.localStorage.removeItem(k);
  }
}

/** Subscribe to background-revalidation events (data changed). Returns unsubscribe. */
export function onRevalidated(cb: () => void): () => void {
  revalListeners.add(cb);
  return () => revalListeners.delete(cb);
}

export function emitRevalidated() {
  revalListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* one bad listener shouldn't break the rest */
    }
  });
}
