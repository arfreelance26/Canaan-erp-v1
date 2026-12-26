import { RECONNECTED, isRealtimeConnected, subscribeRealtime } from "@/lib/realtime";
import { BACKGROUND_RESOURCES } from "@/lib/same";

/**
 * Keeps something on screen current from the live connection, without polling.
 *
 * `refresh` runs when the server says something changed, and once after the
 * connection comes back from a drop. Only while the connection is down does it run
 * every `offlineMs` instead, so nothing freezes on a bad network. A hidden tab
 * waits, and catches up when it is shown.
 */
export type LiveRefreshOptions = {
  /** Only these resources (the first part of an API path: "trips", "events"). Left out: any change. [] : none. */
  only?: string[];
  /** Live events of its own that also mean a refresh ("chat_message"). */
  on?: string[];
  /** Wait while the person is typing or choosing in a field, so a reload can't disturb it. */
  waitWhileEditing?: boolean;
  /** At least this long between two refreshes, however many changes arrive. */
  gapMs?: number;
};

/** "Time has passed" from the server, every 15 minutes (event_reminder_worker.py), for
 *  what changes by the clock alone: a new day, a document now overdue. */
const CLOCK = "clock";
/** Everyone gets CLOCK at the same moment: spread the requests out. */
const CLOCK_SPREAD_MS = 20_000;
const SETTLE_MS = 300;        // several saves at once are one refresh
const GAP_MS = 1_500;
const EDITING_RETRY_MS = 300;

const hidden = () => document.visibilityState === "hidden";

export function setLiveRefresh(refresh: () => void, offlineMs: number, { only, on = [], waitWhileEditing = false, gapMs = GAP_MS }: LiveRefreshOptions = {}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dueAt = Infinity;
  let lastRun = 0;
  let missed = false;

  const run = () => {
    timer = undefined;
    dueAt = Infinity;
    if (hidden()) { missed = true; return; }
    if (waitWhileEditing && isUserEditing()) { schedule(EDITING_RETRY_MS); return; }
    lastRun = Date.now();
    refresh();
  };
  const schedule = (delay: number) => {
    const at = Math.max(Date.now() + delay, lastRun + gapMs);
    if (at >= dueAt) return;                    // one is coming sooner
    clearTimeout(timer);
    dueAt = at;
    timer = setTimeout(run, at - Date.now());
  };

  const unsubscribe = subscribeRealtime(({ type, payload }) => {
    if (type === RECONNECTED || on.includes(type)) return schedule(SETTLE_MS);
    if (type !== "data_changed") return;
    const resource = String(payload.resource ?? "");
    if (resource === CLOCK) return schedule(SETTLE_MS + Math.random() * CLOCK_SPREAD_MS);
    if (only ? only.includes(resource) : !BACKGROUND_RESOURCES.has(resource)) schedule(SETTLE_MS);
  });
  const offline = offlineMs > 0 ? setInterval(() => { if (!isRealtimeConnected()) schedule(0); }, offlineMs) : undefined;
  const onShow = () => {
    if (hidden() || !missed) return;
    missed = false;
    schedule(0);
  };
  document.addEventListener("visibilitychange", onShow);
  return () => {
    clearTimeout(timer);
    clearInterval(offline);
    unsubscribe();
    document.removeEventListener("visibilitychange", onShow);
  };
}

/**
 * True when focus is in an editable field (text input, textarea, select, or any
 * contenteditable/combobox), meaning the user is mid-entry and a background
 * refresh must be deferred so their input isn't lost.
 */
export function isUserEditing(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    // Ignore non-editable inputs (buttons, checkboxes) — they hold no typed text.
    if (tag === "INPUT") {
      const type = (el as HTMLInputElement).type;
      if (type === "button" || type === "submit" || type === "reset" || type === "checkbox" || type === "radio") {
        return false;
      }
    }
    return true;
  }
  if (el.isContentEditable) return true;
  // Radix / shadcn selects and comboboxes render a focused role element while open.
  const role = el.getAttribute("role");
  if (role === "combobox" || role === "textbox" || role === "searchbox") return true;
  return false;
}
