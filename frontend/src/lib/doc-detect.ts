/**
 * The paper finder and lock of Snap To Fill, from the page's side. All the work
 * is done in a Web Worker (public/vendor/opencv/doc-detect.worker.js) that lives
 * only while the camera or the photo editor is open.
 *
 *   const d = startDocDetector();
 *   if (await d.ready) {
 *     const stop = d.watch(video, { kind, canTake }, onState);   // follow the paper in a playing video
 *     const { photo, original } = await d.cut(bitmap, corners, { maxSide, originalSide });
 *   }
 *   d.stop();                                                   // ends the worker, frees its memory
 *
 * How often it looks, and at what size, follows from how fast the device turns
 * out to be (see Pace): a weak phone gets fewer and smaller pictures, never a
 * stuttering page. Photos are always cut from the full picture.
 */
import type { TripPaperKind } from "@/lib/api";

export type Corners = [number, number][];
export type FindReason = "" | "none" | "small" | "edge" | "shape";
/** sure: clear enough to put the corners there without asking. */
export type FindResult = { corners: Corners | null; ok: boolean; sure: boolean };
export type TrackPhase = "search" | "lock" | "count" | "snap" | "clear";
/** What the lock says after a frame (see doc-lock.js). */
export type TrackState = {
  phase: TrackPhase;
  /** 0..1 through the lock, then through the countdown. */
  progress: number;
  /** What to draw (0..1): the followed paper (ok), or one that can't be used yet, with the reason. */
  corners: Corners | null;
  ok: boolean;
  reason: FindReason;
  sure: boolean;
  notFoundLong: boolean;
  /** Set once: take the photo now. cut = cut it to the corners; else keep the whole picture. */
  capture: { corners: Corners; cut: boolean } | null;
};

export type CutOptions = {
  maxSide: number;
  /** Also give the full picture, at most this big. */
  originalSide?: number;
  quality?: number;
  /** Corners placed by hand: cut right there. */
  exact?: boolean;
  /** The kind of paper: check the corners once more in this very picture, and better them, before cutting. */
  settle?: TripPaperKind;
};

export type WatchOptions = {
  kind: () => TripPaperKind;
  /** false: only follow, don't ask for photos. */
  canTake: () => boolean;
};

export type DocDetector = {
  /** Resolves true once OpenCV has started, false if it can't here. */
  ready: Promise<boolean>;
  /** Follows the paper in a playing video until the returned function is called.
   *  frame: the very picture the state is about, given with state.capture only. */
  watch: (video: HTMLVideoElement, options: WatchOptions, onState: (state: TrackState, frame: ImageBitmap | null) => void) => () => void;
  /** The paper in one still picture. */
  find: (picture: ImageBitmap, kind: TripPaperKind) => Promise<FindResult>;
  /** Cuts and straightens (corners null: the whole picture), and compresses. Uses the bitmap up. */
  cut: (picture: ImageBitmap, corners: Corners | null, options: CutOptions) => Promise<{ photo: Blob; original: Blob | null; corners: Corners | null }>;
  /** The photo asked for was saved (true) or not. */
  captured: (ok: boolean) => void;
  /** A new step: a paper just photographed must still be taken away first. */
  newStep: () => void;
  /** Start following completely afresh. */
  reset: () => void;
  stop: () => void;
};

const WORKER_URL = "/vendor/opencv/doc-detect.worker.js?v=18";

/** Longest side of the pictures looked at. The finder is nearly as good at 320 as at 480, at half the work. */
const SIZES = [320, 400, 480];
/** The worker may be busy at most this share of the time. */
const BUSY_SHARE = 0.4;
/** ... but while it's still choosing a paper it may work harder: that's when someone is waiting. */
const BUSY_CHOOSING = 0.75;

/** Finds the pace a device can keep: the picture size and the time between looks. */
class Pace {
  private size: number;
  private cost = 0;        // typical ms for a frame, slow to change
  private heavy = 0;       // frames in a row that were too slow for this size
  private easy = 0;
  private emptySince = 0;
  private seen = 0;

  constructor() {
    const cores = navigator.hardwareConcurrency ?? 4;
    const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 4;
    this.size = cores <= 2 || memory <= 2 ? 0 : cores <= 4 ? 1 : 2;
  }
  get side() { return SIZES[this.size]; }

  /** After a frame that took ms: how long to wait before the next one. */
  next(ms: number, state: TrackState, now: number): number {
    // The first looks are slow on any device (everything is still warming up): they say nothing about it.
    if (++this.seen <= 3) return Math.max(0, 100 - ms);
    this.cost = this.cost ? this.cost * 0.8 + ms * 0.2 : ms;
    if (ms > 160 && this.size > 0) this.resize(-this.size);      // clearly a weak device: the small size at once
    else if (this.cost > 85 && this.size > 0) { this.easy = 0; if (++this.heavy > 4) this.resize(-1); }
    else if (this.cost < 22 && this.size < SIZES.length - 1) { this.heavy = 0; if (++this.easy > 60) this.resize(1); }
    else { this.heavy = 0; this.easy = 0; }
    // Nothing to follow for a while, or waiting for the paper to be taken away: look less often.
    if (state.corners && state.phase !== "clear") this.emptySince = 0;
    else if (!this.emptySince) this.emptySince = now;
    const idle = this.emptySince && now - this.emptySince > 4000;
    const every = Math.max(idle ? 240 : 100, ms / (state.ok || idle ? BUSY_SHARE : BUSY_CHOOSING));
    return Math.min(600, every) - ms;
  }
  private resize(by: number) { this.size += by; this.cost = 0; this.heavy = 0; this.easy = 0; }
}

/** A small copy of the video's picture now, made without reading pixels back on the page. */
async function smallFrame(source: HTMLVideoElement | ImageBitmap, w: number, h: number): Promise<{ bitmap?: ImageBitmap; image?: ImageData }> {
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      return { bitmap: await createImageBitmap(source, { resizeWidth: w, resizeHeight: h, resizeQuality: "medium" }) };
    } catch { /* an older browser: the way below */ }
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no canvas");
  ctx.drawImage(source, 0, 0, w, h);
  return { image: ctx.getImageData(0, 0, w, h) };
}

export function startDocDetector(): DocDetector {
  let worker: Worker | null = null;
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const watching = new Set<() => void>();
  let settleReady: (ok: boolean) => void = () => {};
  const ready = new Promise<boolean>((resolve) => { settleReady = resolve; });

  const failAll = (why: string) => {
    pending.forEach((p) => p.reject(new Error(why)));
    pending.clear();
  };

  try {
    worker = new Worker(WORKER_URL);
    worker.onmessage = (e: MessageEvent) => {
      const m = e.data as { id?: number; type?: string; error?: string };
      if (m.type === "ready") { settleReady(true); return; }
      if (m.type === "failed") { settleReady(false); failAll("The paper finder couldn't start."); return; }
      const p = m.id != null ? pending.get(m.id) : undefined;
      if (!p) return;
      pending.delete(m.id!);
      if (m.error) p.reject(new Error(m.error));
      else p.resolve(m);
    };
    worker.onerror = () => { settleReady(false); failAll("The paper finder stopped."); };
  } catch {
    settleReady(false);
  }

  function call<T>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!worker) { reject(new Error("The paper finder isn't running.")); return; }
      const id = next++;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ ...message, id }, transfer);
    });
  }

  function watch(video: HTMLVideoElement, options: WatchOptions, onState: (state: TrackState, frame: ImageBitmap | null) => void) {
    const pace = new Pace();
    let live = true, timer = 0, soon = false;
    worker?.postMessage({ type: "reset" });

    // One frame at a time, the next only after an answer: nothing ever piles up.
    const look = async () => {
      if (!live) return;
      let wait = 100, full: ImageBitmap | null = null;
      try {
        // A hidden tab, a paused or not yet started video: nothing to look at.
        if (document.hidden || !video.videoWidth || video.paused) { wait = 400; return; }
        const s = pace.side / Math.max(video.videoWidth, video.videoHeight);
        const w = Math.round(video.videoWidth * s), h = Math.round(video.videoHeight * s);
        // The photo is near: keep the full picture of each frame, so the photo is exactly the one the corners fit.
        if (soon) full = await createImageBitmap(video);
        const f = await smallFrame(full ?? video, w, h);
        const t = performance.now();
        const { state, ms } = await call<{ state: TrackState & { soon?: boolean }; ms: number }>(
          { type: "track", ...f, kind: options.kind(), now: t, canTake: options.canTake() }, f.bitmap ? [f.bitmap] : []);
        if (!live) return;
        soon = !!state.soon;
        wait = pace.next(ms, state, t);
        if (state.capture) {
          const frame = full ?? await createImageBitmap(video);
          full = null;
          onState(state, frame);
        } else onState(state, null);
      } catch {
        /* a frame lost; the next one comes along */
      } finally {
        full?.close();
        if (live) timer = window.setTimeout(look, Math.max(0, wait));
      }
    };
    const stop = () => { live = false; window.clearTimeout(timer); watching.delete(stop); };
    watching.add(stop);
    void look();
    return stop;
  }

  return {
    ready,
    watch,
    find: async (picture, kind) => {
      const s = SIZES[SIZES.length - 1] / Math.max(picture.width, picture.height);
      const f = await smallFrame(picture, Math.round(picture.width * s), Math.round(picture.height * s));
      return (await call<{ result: FindResult }>({ type: "find", ...f, kind }, f.bitmap ? [f.bitmap] : [])).result;
    },
    cut: async (picture, corners, { maxSide, originalSide = 0, quality = 0.85, exact = false, settle }) => {
      const r = await call<{ photo: Blob; original: Blob | null; corners: Corners | null }>(
        { type: "cut", bitmap: picture, corners, maxSide, originalSide, quality, exact, settle }, [picture]);
      return { photo: r.photo, original: r.original, corners: r.corners };
    },
    captured: (ok) => worker?.postMessage({ type: "captured", ok }),
    newStep: () => worker?.postMessage({ type: "step" }),
    reset: () => worker?.postMessage({ type: "reset" }),
    stop: () => {
      watching.forEach((stop) => stop());
      worker?.terminate();
      worker = null;
      settleReady(false);
      failAll("Stopped.");
    },
  };
}
