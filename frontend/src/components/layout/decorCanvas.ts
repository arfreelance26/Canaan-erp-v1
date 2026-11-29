"use client";

import { useEffect, type RefObject } from "react";

// The falling snow / gold glitter (Snowfall) and the rising balloons (Balloons)
// are drawn on a canvas every frame. Drawing them on the page's main thread
// meant that thread woke up 60 times a second for decor, competing with typing,
// scrolling and table updates, and it kept every CSS animation on the page
// being serviced each frame too. Here the canvas is handed to a small
// background worker (OffscreenCanvas), so the snow and balloons move on their
// own thread and the page stays free. Browsers without OffscreenCanvas (or if
// the worker can't start) run the very same drawing code on the main thread,
// as before.

export type DecorKind = "snow" | "balloons";

type Msg =
  | { type: "init"; canvas: HTMLCanvasElement | OffscreenCanvas; kind: DecorKind; count: number; glitter: boolean; dark: boolean; hidden: boolean; dpr: number; w: number; h: number }
  | { type: "size"; w: number; h: number }
  | { type: "dark"; dark: boolean }
  | { type: "hidden"; hidden: boolean }
  | { type: "stop" };

type Raf = (cb: (now: number) => void) => number;

/**
 * The drawing program. It must stay self-contained (no imports, no outside
 * names, plain ES2017) because its source text is also what runs in the worker.
 * The motion and look are the same as the old in-component loops.
 */
export function decorProgram(listen: (fn: (m: Msg) => void) => void, raf: Raf, caf: (id: number) => void) {
  const BALLOON_COLORS = [
    // highlight, body, shade
    ["#fbe39a", "#e0a91b", "#a87a0c"],   // gold
    ["#ffc28f", "#f08a24", "#b85d0c"],   // orange
    ["#b3c2ff", "#4c6ef5", "#2c46b8"],   // blue
  ];
  let canvas: any = null;
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  let kind: DecorKind = "snow";
  let glitter = false, dark = false, hidden = false, stopped = false, running = false;
  let w = 0, h = 0, dpr = 1, raf_id = 0, last = 0;
  let flakes: { x: number; y: number; r: number; vy: number; phase: number; drift: number }[] = [];
  let balloons: { x: number; y: number; r: number; vy: number; phase: number; sway: number; c: number }[] = [];

  const resize = (nw: number, nh: number) => {
    const oldW = w;
    w = nw; h = nh;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    // The sidebar widens / narrows (collapse toggle): spread everything over
    // the new width at once instead of leaving it bunched on one side.
    if (oldW > 0 && w > 0 && oldW !== w) {
      for (let i = 0; i < flakes.length; i++) flakes[i].x *= w / oldW;
      for (let i = 0; i < balloons.length; i++) balloons[i].x *= w / oldW;
    }
  };

  const spawnBalloon = (anywhere: boolean) => {
    const r = 4.5 + Math.random() * 3.5;
    return {
      x: 8 + Math.random() * Math.max(w - 16, 1),
      y: anywhere ? Math.random() * h : h + r * 4 + Math.random() * 40,
      r, vy: 0.18 + Math.random() * 0.22,
      phase: Math.random() * Math.PI * 2, sway: 0.25 + Math.random() * 0.35,
      c: Math.floor(Math.random() * BALLOON_COLORS.length),
    };
  };

  const drawBalloon = (b: { x: number; y: number; r: number; phase: number; c: number }) => {
    const c = ctx!;
    const hi = BALLOON_COLORS[b.c][0], body = BALLOON_COLORS[b.c][1], shade = BALLOON_COLORS[b.c][2];
    const tilt = Math.sin(b.phase) * 0.12;
    c.save();
    c.translate(b.x, b.y);
    c.rotate(tilt);
    // string — a lazy S that trails below and swings opposite the tilt
    c.strokeStyle = "rgba(140,140,160,0.55)";
    c.lineWidth = 0.7;
    c.beginPath();
    c.moveTo(0, b.r * 1.2 + 1.5);
    c.bezierCurveTo(-b.r * 0.6, b.r * 2.2, b.r * 0.6, b.r * 3, -tilt * 20, b.r * 4.2);
    c.stroke();
    // knot
    c.fillStyle = shade;
    c.beginPath();
    c.moveTo(0, b.r * 1.15);
    c.lineTo(-1.6, b.r * 1.2 + 2);
    c.lineTo(1.6, b.r * 1.2 + 2);
    c.closePath();
    c.fill();
    // body
    const g = c.createRadialGradient(-b.r * 0.35, -b.r * 0.45, b.r * 0.15, 0, 0, b.r * 1.3);
    g.addColorStop(0, hi);
    g.addColorStop(0.55, body);
    g.addColorStop(1, shade);
    c.fillStyle = g;
    c.beginPath();
    c.ellipse(0, 0, b.r, b.r * 1.2, 0, 0, Math.PI * 2);
    c.fill();
    // shine
    c.fillStyle = "rgba(255,255,255,0.55)";
    c.beginPath();
    c.ellipse(-b.r * 0.38, -b.r * 0.45, b.r * 0.18, b.r * 0.32, -0.5, 0, Math.PI * 2);
    c.fill();
    c.restore();
  };

  const tick = (now: number) => {
    raf_id = raf(tick);
    // Move by real elapsed time (in 60fps-frame units), so a dropped frame
    // doesn't freeze the motion for a beat; capped so a long pause doesn't
    // teleport everything.
    const k = Math.min(now - last, 100) / 16.667;
    last = now;
    const c = ctx!;
    c.clearRect(0, 0, w, h);
    if (kind === "snow") {
      c.fillStyle = glitter
        ? (dark ? "rgba(243,217,139,0.9)" : "rgba(201,162,39,0.75)")
        : (dark ? "rgba(255,255,255,0.85)" : "rgba(148,170,210,0.75)");
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.y += f.vy * k;
        f.phase += 0.012 * k;
        f.x += Math.sin(f.phase) * f.drift * 0.35 * k;
        if (f.y - f.r > h) { f.y = -f.r; f.x = Math.random() * w; }
        c.beginPath();
        c.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        c.fill();
      }
    } else {
      for (let i = 0; i < balloons.length; i++) {
        const b = balloons[i];
        b.y -= b.vy * k;
        b.phase += 0.02 * k;
        b.x += Math.sin(b.phase) * b.sway * 0.4 * k;
        if (b.y + b.r * 5 < 0) balloons[i] = spawnBalloon(false);
        drawBalloon(balloons[i]);
      }
    }
  };

  // Hidden tab: no frames at all (not just skipped ones).
  const start = () => {
    if (running || hidden || stopped || !ctx) return;
    running = true;
    last = performance.now();
    raf_id = raf(tick);
  };
  const pause = () => {
    if (!running) return;
    running = false;
    caf(raf_id);
  };

  listen((m: Msg) => {
    if (m.type === "init") {
      canvas = m.canvas;
      ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("no 2d context");
      kind = m.kind; glitter = m.glitter; dark = m.dark; hidden = m.hidden; dpr = m.dpr;
      resize(m.w, m.h);
      if (kind === "snow") {
        flakes = [];
        for (let i = 0; i < m.count; i++) {
          flakes.push({
            x: Math.random() * w, y: Math.random() * h,
            r: 0.9 + Math.random() * 1.6, vy: 0.12 + Math.random() * 0.22,
            phase: Math.random() * Math.PI * 2, drift: 0.3 + Math.random() * 0.5,
          });
        }
      } else {
        balloons = [];
        for (let i = 0; i < m.count; i++) balloons.push(spawnBalloon(true));
      }
      start();
    } else if (m.type === "size") {
      if (ctx) resize(m.w, m.h);
    } else if (m.type === "dark") {
      dark = m.dark;
    } else if (m.type === "hidden") {
      hidden = m.hidden;
      if (hidden) pause(); else start();
    } else if (m.type === "stop") {
      stopped = true;
      pause();
    }
  });
}

/** The worker's start-up code: the program above, wired to the worker's messages. */
const workerSource = () =>
  `(${decorProgram.toString()})(` +
  `function (fn) { self.onmessage = function (e) { fn(e.data); }; },` +
  `self.requestAnimationFrame ? self.requestAnimationFrame.bind(self) : function (cb) { return setTimeout(function () { cb(performance.now()); }, 16); },` +
  `self.cancelAnimationFrame ? self.cancelAnimationFrame.bind(self) : clearTimeout);`;

// Built once per page load, shared by every Snowfall / Balloons.
let workerUrl: string | null = null;

const CANVAS_STYLE = "position:absolute;inset:0;width:100%;height:100%;display:block;will-change:transform";

/**
 * Fills `hostRef` (an absolutely-positioned, pointer-events-none box) with a
 * canvas of snow or balloons. A fresh canvas per run, so React re-running the
 * effect (new count, Strict Mode) never reuses a canvas already handed to a worker.
 */
export function useDecorCanvas(hostRef: RefObject<HTMLElement | null>, kind: DecorKind, count: number, glitter = false) {
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const isDark = () => document.documentElement.classList.contains("dark");
    let canvas: HTMLCanvasElement | null = null;
    let worker: Worker | null = null;
    let send: (m: Msg) => void = () => {};

    const freshCanvas = () => {
      if (canvas) canvas.remove();
      canvas = document.createElement("canvas");
      canvas.setAttribute("aria-hidden", "true");
      canvas.style.cssText = CANVAS_STYLE;
      host.appendChild(canvas);
      return canvas;
    };
    const initMsg = (c: HTMLCanvasElement | OffscreenCanvas): Msg => ({
      type: "init", canvas: c, kind, count, glitter, dark: isDark(), hidden: document.hidden, dpr,
      w: host.clientWidth, h: host.clientHeight,
    });
    const onMainThread = () => {
      if (worker) { worker.terminate(); worker = null; }
      const c = freshCanvas();
      let handler: ((m: Msg) => void) | null = null;
      decorProgram((fn) => { handler = fn; }, (cb) => requestAnimationFrame(cb), (id) => cancelAnimationFrame(id));
      send = (m) => { try { handler?.(m); } catch { /* decor only */ } };
      send(initMsg(c));
    };

    const c = freshCanvas();
    try {
      if (typeof OffscreenCanvas === "undefined" || typeof c.transferControlToOffscreen !== "function" || typeof Worker === "undefined") throw new Error("no offscreen");
      if (!workerUrl) workerUrl = URL.createObjectURL(new Blob([workerSource()], { type: "text/javascript" }));
      const w = new Worker(workerUrl);
      const off = c.transferControlToOffscreen();
      w.onerror = (e) => { e.preventDefault(); if (worker === w) onMainThread(); };
      w.postMessage(initMsg(off), [off]);
      worker = w;
      send = (m) => w.postMessage(m);
    } catch {
      onMainThread();
    }

    let lastW = host.clientWidth, lastH = host.clientHeight;
    const ro = new ResizeObserver(() => {
      const nw = host.clientWidth, nh = host.clientHeight;
      if (nw === lastW && nh === lastH) return;
      lastW = nw; lastH = nh;
      send({ type: "size", w: nw, h: nh });
    });
    ro.observe(host);
    const onVis = () => send({ type: "hidden", hidden: document.hidden });
    document.addEventListener("visibilitychange", onVis);
    // Light / dark switch — only the snow colour depends on it.
    const mo = kind === "snow" ? new MutationObserver(() => send({ type: "dark", dark: isDark() })) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      send({ type: "stop" });
      if (worker) worker.terminate();
      worker = null;
      ro.disconnect();
      mo?.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      if (canvas) canvas.remove();
    };
  }, [hostRef, kind, count, glitter]);
}
