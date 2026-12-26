"use client";

import { cacheExpireAll, cacheInvalidate } from "@/lib/api-cache";

/**
 * The one live connection (WebSocket) of this browser tab. Everything live goes
 * through it: useWebSocketEvent, useAutoRefresh, setLiveRefresh.
 *
 * It never gives up: after a drop it tries again, soon at first and then at most
 * once a minute, and at once when the network or the tab comes back. A line that
 * died without closing (laptop sleep, Wi-Fi change) is found by a ping without an
 * answer. After a drop, listeners get RECONNECTED, since what happened meanwhile
 * was missed.
 */

type Payload = Record<string, unknown>;
type RealtimeEvent = { type: string; payload: Payload };
type Listener = (event: RealtimeEvent) => void;

/** Not from the server: the connection is back after a drop, so catch up. */
export const RECONNECTED = "reconnected";

const WS_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:8000").replace(/\/$/, "").replace(/^http/, "ws") + "/ws";
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** Up for less than this, it wasn't really up: keep waiting longer between tries. */
const STEADY_MS = 10_000;
const OPEN_TIMEOUT_MS = 15_000;
const PING_EVERY_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;

const listeners = new Set<Listener>();
let socket: WebSocket | null = null;
let token: string | null = null;
let tries = 0;
let openedAt = 0;
/** Something may have been missed: set by a drop, or when the first try failed. */
let missed = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let openTimer: ReturnType<typeof setTimeout> | undefined;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let pongTimer: ReturnType<typeof setTimeout> | undefined;
let pingSentAt = 0;
let pongWaiters: { resolve: (ms: number) => void; reject: (e: Error) => void }[] = [];

function tell(event: RealtimeEvent) {
  for (const fn of Array.from(listeners)) {
    try {
      fn(event);
    } catch {
      /* one bad listener shouldn't break the rest */
    }
  }
}

/** Lets go of the socket without waiting for its close: on a dead line that takes minutes. */
function drop() {
  clearTimeout(openTimer);
  clearTimeout(pongTimer);
  clearInterval(pingTimer);
  pongTimer = undefined;
  const old = socket;
  socket = null;
  if (old) {
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    old.close();
  }
  const waiting = pongWaiters;
  pongWaiters = [];
  waiting.forEach((w) => w.reject(new Error("The live connection dropped.")));
}

function lost() {
  tries = openedAt && Date.now() - openedAt > STEADY_MS ? 0 : tries + 1;
  openedAt = 0;
  missed = true;
  drop();
  if (!token) return;
  clearTimeout(retryTimer);
  // Spread out, so a server restart isn't followed by everyone at the same moment.
  const wait = Math.min(RETRY_MIN_MS * 2 ** tries, RETRY_MAX_MS);
  retryTimer = setTimeout(connect, wait * (0.5 + Math.random() / 2));
}

function ping() {
  if (socket?.readyState !== WebSocket.OPEN || pongTimer) return;
  pingSentAt = performance.now();
  pongTimer = setTimeout(lost, PONG_TIMEOUT_MS);
  socket.send("ping");
}

function received(raw: string) {
  let event: RealtimeEvent;
  try {
    event = JSON.parse(raw) as RealtimeEvent;
  } catch {
    return;
  }
  if (event.type === "pong") {
    clearTimeout(pongTimer);
    pongTimer = undefined;
    const ms = Math.round(performance.now() - pingSentAt);
    const waiting = pongWaiters;
    pongWaiters = [];
    waiting.forEach((w) => w.resolve(ms));
    return;
  }
  // Someone saved something. Forget this browser's copy of it, and have the rest
  // checked again when next read (closing a trip also changes its truck), before
  // any page reloads.
  const resource = event.payload?.resource;
  if (event.type === "data_changed" && typeof resource === "string" && resource) {
    cacheInvalidate(`/${resource}`);
    cacheExpireAll();
  }
  tell({ type: event.type, payload: event.payload ?? {} });
}

function connect() {
  clearTimeout(retryTimer);
  if (typeof window === "undefined" || !token || socket) return;
  let ws: WebSocket;
  try {
    ws = new WebSocket(`${WS_URL}?token=${encodeURIComponent(token)}`);
  } catch {
    lost();
    return;
  }
  socket = ws;
  openTimer = setTimeout(lost, OPEN_TIMEOUT_MS);
  ws.onopen = () => {
    clearTimeout(openTimer);
    openedAt = Date.now();
    pingTimer = setInterval(ping, PING_EVERY_MS);
    if (!missed) return;
    missed = false;
    cacheExpireAll();
    tell({ type: RECONNECTED, payload: {} });
  };
  ws.onmessage = (e) => received(String(e.data));
  ws.onclose = lost;
}

/** The network or the tab is back: check the line now, or try again without waiting. */
function wake() {
  if (!token || document.visibilityState === "hidden") return;
  if (socket) ping();
  else connect();
}

if (typeof window !== "undefined") {
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", wake);
}

/** Connects as the signed-in person; null signs out. A renewed login replaces the
 *  connection, because the server closes it when its token runs out. */
export function setRealtimeToken(next: string | null): void {
  if (next === token) return;
  // Someone else's session has nothing to catch up on; a renewed one has the moment in between.
  missed = !!token && !!next;
  token = next;
  tries = 0;
  openedAt = 0;
  clearTimeout(retryTimer);
  drop();
  connect();
}

/** Listen to every live event. Returns the function that stops it. */
export function subscribeRealtime(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** True while the live connection is open. */
export function isRealtimeConnected(): boolean {
  return socket?.readyState === WebSocket.OPEN;
}

/** How long the server takes to answer over the live connection, in ms. */
export function measureRealtime(): Promise<number> {
  return new Promise((resolve, reject) => {
    if (!isRealtimeConnected()) return reject(new Error("Not connected."));
    pongWaiters.push({ resolve, reject });
    ping();
  });
}
