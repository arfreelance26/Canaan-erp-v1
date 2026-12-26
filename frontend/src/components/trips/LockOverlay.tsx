"use client";

import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { cn } from "@/lib/utils";
import type { Corners, TrackPhase } from "@/lib/doc-detect";

export type LockView = { corners: Corners | null; ok: boolean; phase: TrackPhase; progress: number; /** Locked, waiting for the button. */ held: boolean };
export type LockOverlayHandle = { show: (view: LockView | null) => void };

const RING = 30, CIRC = 2 * Math.PI * RING;
const GLIDE_MS = 100;    // a big move is shown in a few steps ...
const STEP_MS = 32;      // ... this far apart (each redraw covers the whole picture, so no more than needed)

/**
 * The outline over the camera picture: amber while a paper can't be used yet,
 * white once found, green when locked, with the ring that fills up to the photo.
 * It draws itself (no React render per frame), and only while something moves.
 */
export function LockOverlay({ video, flipped, ref }: {
  video: React.RefObject<HTMLVideoElement | null>;
  /** The picture is shown flipped: so is this, but not the ring and its number. */
  flipped: boolean;
  ref: Ref<LockOverlayHandle>;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const shade = useRef<SVGPathElement>(null);
  const line = useRef<SVGPolygonElement>(null);
  const dots = useRef<SVGGElement>(null);
  const ring = useRef<SVGGElement>(null);
  const arc = useRef<SVGCircleElement>(null);
  const one = useRef<SVGTextElement>(null);
  const api = useRef<LockOverlayHandle>({ show: () => {} });
  useImperativeHandle(ref, () => ({ show: (v) => api.current.show(v) }), []);

  useEffect(() => {
    const root = svg.current, v = video.current;
    if (!root || !v) return;
    let box = { w: 0, h: 0, ox: 0, oy: 0, vw: 0, vh: 0 };
    let from: Corners | null = null, now: Corners | null = null, to: Corners | null = null;
    let since = 0, timer = 0, look = "";

    // Where the picture sits in the viewfinder (it's letterboxed).
    const measure = () => {
      const w = root.clientWidth, h = root.clientHeight;
      if (!v.videoWidth || !w) return;
      const fit = Math.min(w / v.videoWidth, h / v.videoHeight), vw = v.videoWidth * fit, vh = v.videoHeight * fit;
      box = { w, h, vw, vh, ox: (w - vw) / 2, oy: (h - vh) / 2 };
      if (now) draw(now);
    };
    const draw = (c: Corners) => {
      const p = c.map(([x, y]) => [Math.round((box.ox + x * box.vw) * 10) / 10, Math.round((box.oy + y * box.vh) * 10) / 10]);
      line.current?.setAttribute("points", p.map((q) => q.join(",")).join(" "));
      shade.current?.setAttribute("d", `M0 0H${box.w}V${box.h}H0Z M${p.map((q) => q.join(" ")).join(" L")} Z`);
      p.forEach((q, i) => { const d = dots.current?.children[i]; d?.setAttribute("cx", String(q[0])); d?.setAttribute("cy", String(q[1])); });
      ring.current?.setAttribute("transform", `translate(${(p[0][0] + p[1][0] + p[2][0] + p[3][0]) / 4} ${(p[0][1] + p[1][1] + p[2][1] + p[3][1]) / 4})${flipped ? " scale(-1 1)" : ""}`);
    };
    const glide = () => {
      timer = 0;
      if (!to) return;
      const u = from ? Math.min(1, (performance.now() - since + STEP_MS) / GLIDE_MS) : 1;
      now = from ? to.map((q, i) => [from![i][0] + (q[0] - from![i][0]) * u, from![i][1] + (q[1] - from![i][1]) * u]) : to;
      draw(now);
      if (u < 1) timer = window.setTimeout(glide, STEP_MS);
    };

    api.current.show = (view) => {
      const c = view?.corners ?? null;
      if (!view || !c) {
        if (look !== "off") { root.style.visibility = "hidden"; look = "off"; }
        now = to = from = null;
        return;
      }
      if (!box.w) measure();
      const counting = view.phase === "count" || view.phase === "snap";
      const locked = view.ok && (view.held || view.phase === "lock" || counting);
      const next = `${view.ok}${locked}${view.held}${counting}${view.phase === "snap"}`;
      if (next !== look) {
        look = next;
        root.style.visibility = "visible";
        root.dataset.look = locked ? "locked" : view.ok ? "found" : "wait";
        if (shade.current) shade.current.style.display = view.ok ? "" : "none";
        if (ring.current) ring.current.style.display = locked && !view.held ? "" : "none";
        if (one.current) one.current.textContent = view.phase === "count" ? "1" : "";
      }
      if (locked && !view.held) arc.current?.setAttribute("stroke-dashoffset", String(CIRC * (1 - (counting ? 1 - view.progress : view.progress))));
      // Hardly moved: leave it be, nothing to redraw.
      const far = to ? Math.max(...c.map((q, i) => Math.hypot((q[0] - to![i][0]) * box.vw, (q[1] - to![i][1]) * box.vh))) : 1e3;
      if (far < 1.2) return;
      // A hand's small tremble: just put it there. A real move glides.
      from = now && far > 5 && far < Math.max(box.w, box.h) * 0.25 ? now : null;
      to = c;
      since = performance.now();
      if (!timer) glide();
    };

    const ro = new ResizeObserver(measure);
    ro.observe(root);
    v.addEventListener("loadedmetadata", measure);
    v.addEventListener("resize", measure);
    measure();
    return () => {
      window.clearTimeout(timer);
      ro.disconnect();
      v.removeEventListener("loadedmetadata", measure);
      v.removeEventListener("resize", measure);
      api.current.show = () => {};
    };
  }, [video, flipped]);

  const tone = "group-data-[look=locked]:stroke-success-solid group-data-[look=found]:stroke-on-solid group-data-[look=wait]:stroke-warning-solid";
  const dot = "group-data-[look=locked]:fill-success-solid group-data-[look=found]:fill-on-solid group-data-[look=wait]:fill-warning-solid";
  return (
    <svg ref={svg} className={cn("group pointer-events-none absolute inset-0 h-full w-full", flipped && "-scale-x-100")} style={{ visibility: "hidden" }} aria-hidden="true">
      <path ref={shade} fillRule="evenodd" className="fill-scrim/45" />
      <polygon ref={line} strokeWidth={3} strokeLinejoin="round"
        className={cn("fill-none group-data-[look=locked]:fill-success-solid/15 group-data-[look=wait]:[stroke-dasharray:8_6]", tone)} />
      <g ref={dots}>{[0, 1, 2, 3].map((i) => <circle key={i} r={6} className={dot} />)}</g>
      <g ref={ring} style={{ display: "none" }}>
        <circle r={RING + 10} className="fill-scrim/60" />
        <circle r={RING} fill="none" strokeWidth={5} className="stroke-on-solid/25" />
        <circle ref={arc} r={RING} fill="none" strokeWidth={5} strokeLinecap="round" transform="rotate(-90)" className="stroke-success-solid"
          strokeDasharray={CIRC} style={{ transition: "stroke-dashoffset 120ms linear" }} />
        <text ref={one} textAnchor="middle" dominantBaseline="central" className="fill-on-solid text-title-1-semibold" />
      </g>
    </svg>
  );
}
