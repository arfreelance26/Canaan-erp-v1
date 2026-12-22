"use client";

import { useEffect, useRef, useState } from "react";
import { RiZoomInLine as ZoomIn, RiZoomOutLine as ZoomOut } from "@remixicon/react";
import { Slider } from "@/components/base/slider/slider";

/** The card's photo window (inside its gold edge) is 18.8 × 22.8 mm, so the
 *  frame here has the same shape: what's inside it is exactly what prints.
 *  Saved picture size: about 760 dpi at the card's real size, sharp in print. */
export const PHOTO_FRAME = { w: 188, h: 228, outW: 564, outH: 684 };
/** The seal's window on the front (above Issuing Authority): 14 × 9.4 mm inside its tile. */
export const SEAL_FRAME = { w: 280, h: 188, outW: 840, outH: 564 };
const MAX_ZOOM = 4;

type Props = {
  src: string;
  onDone: (cropped: string) => void;
  onCancel: () => void;
  /** Default: the photo window. */
  frame?: typeof PHOTO_FRAME;
  /** "contain" (the seal): the whole picture can sit inside the frame, and
   *  the space around it stays see-through (saved as PNG). Default "cover". */
  fit?: "cover" | "contain";
  /** Extra classes for the frame (its background). */
  frameClassName?: string;
  hint?: string;
  doneLabel?: string;
};

/** Drag the photo to move it, slide to zoom; Use Photo cuts out the frame. */
export function PhotoAdjuster({
  src, onDone, onCancel, frame = PHOTO_FRAME, fit = "cover", frameClassName,
  hint = "Drag the photo to place the face in the frame.", doneLabel = "Use Photo",
}: Props) {
  const { w: FRAME_W, h: FRAME_H, outW: OUT_W, outH: OUT_H } = frame;
  const imgRef = useRef<HTMLImageElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const drag = useRef<{ id: number; x: number; y: number; px: number; py: number } | null>(null);

  // Scale at zoom 1: the photo just covers the frame (contain: just fits inside it).
  const base = size ? (fit === "contain" ? Math.min : Math.max)(FRAME_W / size.w, FRAME_H / size.h) : 1;
  const scale = base * zoom;

  // Cover: the photo's edge can't come inside the frame. Contain: a picture
  // smaller than the frame can move about inside it, but not out of it.
  function clamp(p: { x: number; y: number }, s = scale) {
    if (!size) return p;
    const mx = Math.abs(size.w * s - FRAME_W) / 2;
    const my = Math.abs(size.h * s - FRAME_H) / 2;
    return { x: Math.min(mx, Math.max(-mx, p.x)), y: Math.min(my, Math.max(-my, p.y)) };
  }

  // A picture read from a file can finish loading before React attaches
  // onLoad, so also read its size if it's already complete. (A new picture
  // remounts this component: the dialog keys it by src.)
  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) setSize({ w: img.naturalWidth, h: img.naturalHeight });
  }, []);

  function changeZoom(z: number) {
    setZoom(z);
    setPos((p) => clamp(p, base * z));
  }

  function onPointerDown(e: React.PointerEvent) {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, px: pos.x, py: pos.y };
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    setPos(clamp({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y }));
  }
  function onPointerUp() {
    drag.current = null;
  }

  function onKeyDown(e: React.KeyboardEvent) {
    const step = e.shiftKey ? 20 : 5;
    const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    const m = moves[e.key];
    if (!m) return;
    e.preventDefault();
    setPos((p) => clamp({ x: p.x + m[0], y: p.y + m[1] }));
  }

  function usePhoto() {
    const img = imgRef.current;
    if (!img || !size) return;
    // Draw the whole picture where it sits in the frame, scaled up to the
    // saved size; whatever falls outside the frame is cut off.
    const k = OUT_W / FRAME_W;
    const dw = size.w * scale * k;
    const dh = size.h * scale * k;
    const dx = (FRAME_W / 2 + pos.x) * k - dw / 2;
    const dy = (FRAME_H / 2 + pos.y) * k - dh / 2;
    const canvas = document.createElement("canvas");
    canvas.width = OUT_W;
    canvas.height = OUT_H;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, dx, dy, dw, dh);
    onDone(fit === "contain" ? canvas.toDataURL("image/png") : canvas.toDataURL("image/jpeg", 0.92));
  }

  return (
    <div className="flex flex-col items-center gap-4 rounded-2xl border border-separator-border bg-fill-1 p-4">
      <div className="rounded-3xl border-[6px] border-gold-border-strong shadow-sm">
        <div
          role="img"
          aria-label="Picture in the card frame. Drag or use the arrow keys to move it."
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onKeyDown={onKeyDown}
          className={`relative cursor-grab touch-none select-none overflow-hidden rounded-2xl bg-background-primary-default outline-none focus-visible:ring-2 focus-visible:ring-accent-solid active:cursor-grabbing ${frameClassName ?? ""}`}
          style={{ width: FRAME_W, height: FRAME_H }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- a local picture being cropped */}
          <img
            ref={imgRef}
            src={src}
            alt=""
            draggable={false}
            onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            className="pointer-events-none absolute left-1/2 top-1/2 max-w-none origin-center"
            style={
              size
                ? { width: size.w, height: size.h, transform: `translate(calc(-50% + ${pos.x}px), calc(-50% + ${pos.y}px)) scale(${scale})` }
                : { opacity: 0 }
            }
          />
        </div>
      </div>

      <div className="flex w-full max-w-xs items-center gap-3">
        <ZoomOut className="h-4 w-4 shrink-0 text-text-secondary" />
        <Slider
          aria-label="Zoom"
          thumbLabel="Zoom"
          minValue={1}
          maxValue={MAX_ZOOM}
          step={0.01}
          value={zoom}
          onChange={(v) => changeZoom(Array.isArray(v) ? v[0] : v)}
          showTooltip={false}
        />
        <ZoomIn className="h-4 w-4 shrink-0 text-text-secondary" />
      </div>
      <p className="text-caption-1-regular text-text-secondary">{hint}</p>

      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-full border border-border-button-default px-4 py-1.5 text-body-medium text-text-primary hover:bg-fill-2"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={usePhoto}
          disabled={!size}
          className="rounded-full bg-accent-solid px-4 py-1.5 text-body-medium text-on-solid hover:bg-accent-solid-hover disabled:opacity-50"
        >
          {doneLabel}
        </button>
      </div>
    </div>
  );
}
