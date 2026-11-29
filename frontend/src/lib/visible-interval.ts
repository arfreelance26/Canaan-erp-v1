/**
 * setInterval that rests while the tab is hidden: no fetching or work for a
 * screen nobody is looking at. If a tick came due while hidden, it runs once
 * the moment the tab is shown again, so what the user sees is never older than
 * with a plain setInterval. Returns the stop function (use it as the cleanup).
 */
export function setVisibleInterval(fn: () => void, ms: number): () => void {
  let missed = false;
  const hidden = () => document.visibilityState === "hidden";
  const id = window.setInterval(() => {
    if (hidden()) {
      missed = true;
      return;
    }
    fn();
  }, ms);
  const onShow = () => {
    if (hidden() || !missed) return;
    missed = false;
    fn();
  };
  document.addEventListener("visibilitychange", onShow);
  return () => {
    window.clearInterval(id);
    document.removeEventListener("visibilitychange", onShow);
  };
}

/** Run `fn` when the browser is idle (after the current frame is drawn), so a
 *  DOM read in it doesn't force a layout in the middle of an animation. */
export function whenIdle(fn: () => void, timeout = 300): () => void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (w.requestIdleCallback) {
    const id = w.requestIdleCallback(fn, { timeout });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = window.setTimeout(fn, 50);
  return () => window.clearTimeout(id);
}
