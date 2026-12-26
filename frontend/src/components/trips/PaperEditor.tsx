"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  RiCloseLine as X, RiClockwiseLine as TurnIcon, RiFullscreenLine as WholeIcon, RiFocus3Line as FindIcon,
  RiRefreshLine as RetakeIcon, RiLoader4Line as Loader, RiCheckLine as SaveIcon, RiErrorWarningLine as WarnIcon,
} from "@remixicon/react";
import { cn } from "@/lib/utils";
import { startDocDetector, type Corners, type DocDetector } from "@/lib/doc-detect";
import type { TripPaperKind } from "@/lib/api";

/** What the editor opens: the full picture where it's kept, else the photo as it is. */
export type EditSource = { blob: Blob; corners: Corners | null };

type Props = {
  title: string;
  kind: TripPaperKind;
  load: () => Promise<EditSource>;
  /** Saves the new cut; corners are where, in the picture load() gave. Rejects with a message. */
  onSave: (photo: Blob, corners: Corners) => Promise<void>;
  onClose: () => void;
  /** Straight after a manual photo: Retake and Use photo, instead of closing and Save. */
  justTaken?: boolean;
  /** The camera's paper finder, already started (else the editor starts its own). */
  detector?: DocDetector | null;
};

type Pt = [number, number];
const WHOLE: Corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
const NAMES = ["top left", "top right", "bottom right", "bottom left"];
const LOUPE = 116, LOUPE_ZOOM = 2.5;

/** The picture turned a quarter clockwise `turn` times: where a point of it lands, and back. */
function turned([x, y]: Pt, turn: number): Pt {
  return turn === 1 ? [1 - y, x] : turn === 2 ? [1 - x, 1 - y] : turn === 3 ? [y, 1 - x] : [x, y];
}
const unturned = (p: Pt, turn: number): Pt => turned(p, (4 - turn) % 4);
const clamp = (v: number) => Math.min(1, Math.max(0, v));

/** Four corners that make a proper sheet: no crossed sides, not a sliver. */
function usable(c: Pt[], w: number, h: number): boolean {
  let sign = 0, area = 0;
  for (let i = 0; i < 4; i++) {
    const a = c[i], b = c[(i + 1) % 4], d = c[(i + 2) % 4];
    const z = (b[0] - a[0]) * w * (d[1] - b[1]) * h - (b[1] - a[1]) * h * (d[0] - b[0]) * w;
    if (Math.abs(z) < 1 || (sign && Math.sign(z) !== sign)) return false;
    sign = Math.sign(z);
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) / 2 > 0.005;
}

/** The picture as shown (turned), uncut. */
function wholePhoto(shown: HTMLCanvasElement | null, maxSide: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("The photo couldn't be saved. Try again."));
    if (!shown) { fail(); return; }
    const s = Math.min(1, maxSide / Math.max(shown.width, shown.height));
    const c = document.createElement("canvas");
    c.width = Math.round(shown.width * s);
    c.height = Math.round(shown.height * s);
    c.getContext("2d")?.drawImage(shown, 0, 0, c.width, c.height);
    c.toBlob((b) => (b ? resolve(b) : fail()), "image/jpeg", 0.85);
  });
}

/**
 * Edit a trip paper by hand (2026-12-25): the full picture with four corners to
 * drag onto the paper, a close-up of the corner being moved, and a turn. Save
 * cuts it out and straightens it as the camera does (lib/doc-detect.ts). The
 * full picture is kept until the trip is verified, so a cut can be widened again.
 */
export function PaperEditor({ title, kind, load, onSave, onClose, justTaken, detector: ready0 }: Props) {
  const [picture, setPicture] = useState<ImageBitmap | null>(null);
  const [turn, setTurn] = useState(0);
  const [corners, setCorners] = useState<Pt[]>(WHOLE);   // on the picture as shown (turned): top-left first, clockwise
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [drag, setDrag] = useState<number | null>(null);
  const [problem, setProblem] = useState("");
  const [ready, setReady] = useState<"loading" | "ready" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const loupe = useRef<HTMLCanvasElement>(null);
  const detector = useRef<DocDetector | null>(null);
  const grab = useRef<Pt>([0, 0]);
  // Straight after a photo, Use photo has the focus: Space or Enter saves it.
  const saveRef = useRef<HTMLButtonElement>(null);
  // The cutter can't run here: a photo just taken can still be saved whole.
  const wholeOnly = ready === "failed" && !!justTaken;
  const canSave = !!picture && (ready === "ready" || wholeOnly) && !busy;
  useEffect(() => { if (justTaken && canSave) saveRef.current?.focus({ preventScroll: true }); }, [justTaken, canSave]);
  const justTakenRef = useRef(justTaken);
  const loadRef = useRef(load);
  const given = useRef(ready0 ?? null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });

  const findPaper = useCallback(async (pic: ImageBitmap) => {
    const r = await detector.current?.find(pic, kind).catch(() => null);
    return r?.corners ? { corners: r.corners, sure: r.ok && r.sure } : null;
  }, [kind]);

  // Open the picture, start the cutter, and place the corners: where it was
  // cut, else on the paper if it's plain to see, else round the whole picture.
  useEffect(() => {
    let live = true;
    let pic: ImageBitmap | null = null;
    const d = given.current ?? startDocDetector();
    detector.current = d;
    (async () => {
      let saved: Corners | null = null;
      try {
        const src = await loadRef.current();
        saved = src.corners;
        pic = await createImageBitmap(src.blob, { imageOrientation: "from-image" });
      } catch (e) {
        if (live) setProblem(e instanceof Error && e.message ? e.message : "This photo couldn't be opened.");
        return;
      }
      if (!live) { pic.close(); return; }
      if (saved) {
        // The first corner says which way up it was saved.
        const t = [0, 1, 2, 3].find((n) => { const [x, y] = turned(saved![0], n), [ox, oy] = turned(saved![2], n), [tx] = turned(saved![1], n); return x < ox && y < oy && tx > (x + ox) / 2; }) ?? 0;
        setTurn(t);
        setCorners(saved.map((p) => turned(p as Pt, t)));
      }
      setPicture(pic);
      const ok = await d.ready;
      if (!live) return;
      setReady(ok ? "ready" : "failed");
      if (!ok) {
        if (given.current || justTakenRef.current) { setCorners(WHOLE); setTurn(0); }
        setProblem(justTakenRef.current ? "The photo can't be cut to the paper on this device. Use photo saves the whole picture." : "This browser can't cut photos. Try Chrome or Edge.");
        return;
      }
      if (!saved) {
        const found = await findPaper(pic);
        if (live && found?.sure) setCorners((now) => (now === WHOLE ? (found.corners as Pt[]) : now));   // unless already moved
      }
    })();
    return () => { live = false; if (d !== given.current) d.stop(); detector.current = null; pic?.close(); };
  }, [findPaper]);

  // Esc closes this, not what's under it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); closeRef.current(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const pw = picture ? (turn % 2 ? picture.height : picture.width) : 0;
  const ph = picture ? (turn % 2 ? picture.width : picture.height) : 0;

  // Fit the picture in the space, and draw it (turned).
  useEffect(() => {
    const el = area.current;
    if (!el || !pw) return;
    const fit = () => {
      const s = Math.min((el.clientWidth - 48) / pw, (el.clientHeight - 48) / ph);
      setBox({ w: Math.max(1, Math.round(pw * s)), h: Math.max(1, Math.round(ph * s)) });
    };
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    fit();
    return () => ro.disconnect();
  }, [pw, ph]);
  useEffect(() => {
    const c = canvas.current;
    if (!c || !picture || !pw) return;
    c.width = pw;
    c.height = ph;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.translate(pw / 2, ph / 2);
    ctx.rotate((turn * Math.PI) / 2);
    ctx.drawImage(picture, -picture.width / 2, -picture.height / 2);
  }, [picture, pw, ph, turn]);

  // The close-up of the corner being moved.
  useEffect(() => {
    const c = loupe.current, src = canvas.current;
    if (drag === null || !c || !src || !box.w) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = c.height = LOUPE * dpr;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const [x, y] = corners[drag], side = (LOUPE / LOUPE_ZOOM) * (pw / box.w);
    ctx.drawImage(src, x * pw - side / 2, y * ph - side / 2, side, side, 0, 0, c.width, c.height);
  }, [drag, corners, box, pw, ph]);

  function move(i: number, to: Pt) {
    setProblem("");
    setCorners((list) => list.map((p, k) => (k === i ? [clamp(to[0]), clamp(to[1])] : p)));
  }
  function pointer(e: React.PointerEvent): Pt {
    const r = canvas.current!.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  }

  function turnOnce() {
    // Each corner turns with the picture; the bottom-left becomes the top-left.
    setCorners((c) => [c[3], c[0], c[1], c[2]].map((p) => turned(p, 1)));
    setTurn((t) => (t + 1) % 4);
  }

  async function findAgain() {
    if (!picture) return;
    setBusy(true);
    setProblem("");
    const found = await findPaper(picture);
    setBusy(false);
    if (!found) { setProblem("The paper's edges couldn't be found. Drag the corners onto it."); return; }
    // The finder looked at the picture as taken: put its corners in this view's order.
    const c = found.corners.map((p) => turned(p as Pt, turn));
    setCorners([0, 1, 2, 3].map((i) => c[(i - turn + 4) % 4]));
  }

  async function save() {
    const d = detector.current;
    if (!picture || !d) return;
    if (!wholeOnly && !usable(corners, pw, ph)) { setProblem("The corners cross each other. Put each one on its own corner of the paper."); return; }
    setBusy(true);
    setProblem("");
    try {
      const at = corners.map((p) => unturned(p, turn)) as Corners;
      const maxSide = kind === "sheet" ? 1920 : 1280;
      const photo = wholeOnly ? await wholePhoto(canvas.current, maxSide)
        : (await d.cut(await createImageBitmap(picture), at, { maxSide, exact: true })).photo;
      await onSave(photo, at);
      closeRef.current();
    } catch (e) {
      setProblem(e instanceof Error && e.message ? e.message : "The photo couldn't be saved. Try again.");
      setBusy(false);
    }
  }

  const px = corners.map(([x, y]) => [x * box.w, y * box.h]);
  const pill = "flex h-10 items-center gap-2 rounded-full bg-on-solid/10 px-3 text-body-medium text-on-solid transition hover:bg-on-solid/20 disabled:opacity-40 sm:px-4";

  return createPortal(
    <div className="fixed inset-0 z-[10045] flex flex-col bg-scrim text-on-solid" role="dialog" aria-modal="true" aria-label={justTaken ? `Adjust the corners: ${title}` : `Edit ${title}`}>
      <div className="flex shrink-0 items-center gap-3 px-4 pb-2 pt-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-title-3-medium">{justTaken ? title : `Edit ${title}`}</p>
          <p className="truncate text-caption-1-regular text-on-solid/60">{justTaken ? "Corners right? Press Use photo. If not, drag them." : "Drag the four corners onto the paper's corners."}</p>
        </div>
        <button type="button" onClick={onClose} disabled={busy} aria-label={justTaken ? "Back to the camera without saving" : "Close without saving"}
          className="flex size-10 shrink-0 items-center justify-center rounded-full bg-on-solid/10 transition hover:bg-on-solid/20">
          <X className="size-5" />
        </button>
      </div>

      <div ref={area} className="relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden">
        {!picture ? (!problem && <Loader className="size-8 animate-spin text-on-solid/80" />) : (
          <div className="relative" style={{ width: box.w, height: box.h }}>
            <canvas ref={canvas} className="absolute inset-0 h-full w-full" />
            <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" aria-hidden="true">
              <path fillRule="evenodd" className="fill-scrim/60" d={`M0 0H${box.w}V${box.h}H0Z M${px.map((p) => p.join(" ")).join(" L")} Z`} />
              <polygon points={px.map((p) => p.join(",")).join(" ")} strokeWidth={2} strokeLinejoin="round" className="fill-none stroke-accent-solid" />
            </svg>
            {px.map(([x, y], i) => (
              <button key={i} type="button" aria-label={`Corner, ${NAMES[i]}. Arrow keys move it.`} disabled={busy || ready === "failed"}
                className="absolute flex size-12 -translate-x-1/2 -translate-y-1/2 cursor-grab touch-none items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-on-solid active:cursor-grabbing"
                style={{ left: x, top: y }}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const at = pointer(e);
                  grab.current = [corners[i][0] - at[0], corners[i][1] - at[1]];   // no jump when picked up off-centre
                  setDrag(i);
                }}
                onPointerMove={(e) => { if (drag === i) { const at = pointer(e); move(i, [at[0] + grab.current[0], at[1] + grab.current[1]]); } }}
                onPointerUp={() => setDrag(null)} onPointerCancel={() => setDrag(null)}
                onKeyDown={(e) => {
                  const by = (e.shiftKey ? 10 : 1);
                  const d = ({ ArrowLeft: [-by, 0], ArrowRight: [by, 0], ArrowUp: [0, -by], ArrowDown: [0, by] } as Record<string, Pt>)[e.key];
                  if (!d) return;
                  e.preventDefault();
                  move(i, [corners[i][0] + d[0] / box.w, corners[i][1] + d[1] / box.h]);
                }}>
                <span className={cn("block size-5 rounded-full border-2 border-on-solid bg-accent-solid shadow transition-opacity", drag === i && "opacity-0")} />
              </button>
            ))}
            {drag !== null && (
              // Just above the corner (below it near the top), so the finger never covers it.
              <div className="pointer-events-none absolute overflow-hidden rounded-full border-2 border-on-solid shadow"
                style={{ width: LOUPE, height: LOUPE, left: Math.min(box.w - LOUPE + 20, Math.max(-20, px[drag][0] - LOUPE / 2)),
                  top: px[drag][1] > LOUPE + 20 ? px[drag][1] - LOUPE - 44 : px[drag][1] + 44 }}>
                <canvas ref={loupe} className="h-full w-full" />
                <span className="absolute left-1/2 top-1/2 h-0.5 w-6 -translate-x-1/2 -translate-y-1/2 bg-accent-solid" />
                <span className="absolute left-1/2 top-1/2 h-6 w-0.5 -translate-x-1/2 -translate-y-1/2 bg-accent-solid" />
              </div>
            )}
          </div>
        )}
        {problem && (
          <p role="alert" className="absolute inset-x-4 bottom-2 mx-auto flex w-fit max-w-md items-center gap-2 rounded-2xl bg-danger-surface px-3 py-1.5 text-caption-1-medium text-danger-text">
            <WarnIcon className="size-4 shrink-0" /> {problem}
          </p>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-3 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3">
        {justTaken && (
          <button type="button" onClick={onClose} disabled={busy} className={pill}><RetakeIcon className="size-4" /> Retake</button>
        )}
        <button type="button" onClick={findAgain} disabled={busy || !picture || ready !== "ready"} className={pill} title="Put the corners on the paper by themselves">
          <FindIcon className="size-4" /> Find paper
        </button>
        <button type="button" onClick={() => { setProblem(""); setTurn(0); setCorners(WHOLE.map((p) => [...p] as Pt)); }} disabled={busy || !picture} className={pill} title="Back to the full picture">
          <WholeIcon className="size-4" /> Reset
        </button>
        <button type="button" onClick={turnOnce} disabled={busy || !picture} className={pill}>
          <TurnIcon className="size-4" /> Turn
        </button>
        <button ref={saveRef} type="button" onClick={save} disabled={!canSave}
          className="flex h-11 items-center gap-2 rounded-full bg-accent-solid px-5 text-body-semibold text-on-solid shadow-sm transition hover:bg-accent-solid-hover disabled:opacity-40">
          {busy || (picture && ready === "loading") ? <Loader className="size-5 animate-spin" /> : <SaveIcon className="size-5" />} {justTaken ? "Use photo" : "Save"}
        </button>
      </div>
    </div>,
    document.body,
  );
}
