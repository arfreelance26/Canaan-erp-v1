"use client";

import { useEffect, useRef } from "react";
import { onRevalidated } from "@/lib/api-cache";
import { setLiveRefresh, type LiveRefreshOptions } from "@/lib/live-refresh";

/** Pages poll no faster than this while the live connection is down. */
const MIN_OFFLINE_MS = 3_500;

/**
 * Keeps a page current: `callback` runs when anyone saves something, after the live
 * connection comes back from a drop, and when a background check of the cache found
 * newer data. No polling while connected; `offlineMs` is how often it checks while
 * the connection is down (see lib/live-refresh.ts). Never while the person is typing.
 */
export function useAutoRefresh(callback: () => void, offlineMs: number = 5000) {
  const saved = useLatest(callback);
  useLiveRefresh(callback, Math.max(MIN_OFFLINE_MS, offlineMs), PAGE);
  useEffect(() => {
    let missed = false;
    const run = () => {
      if (document.visibilityState === "hidden") missed = true;
      else saved.current();
    };
    const onShow = () => {
      if (!missed || document.visibilityState === "hidden") return;
      missed = false;
      saved.current();
    };
    const stop = onRevalidated(run);
    document.addEventListener("visibilitychange", onShow);
    return () => { stop(); document.removeEventListener("visibilitychange", onShow); };
  }, [saved]);
}
const PAGE: LiveRefreshOptions = { waitWhileEditing: true };

/** setLiveRefresh as a hook. `options` are read once, when it mounts. */
export function useLiveRefresh(callback: () => void, offlineMs: number, options?: LiveRefreshOptions) {
  const saved = useLatest(callback);
  const chosen = useRef(options);
  useEffect(() => setLiveRefresh(() => saved.current(), offlineMs, chosen.current), [offlineMs, saved]);
}

function useLatest(callback: () => void) {
  const saved = useRef(callback);
  useEffect(() => { saved.current = callback; }, [callback]);
  return saved;
}
