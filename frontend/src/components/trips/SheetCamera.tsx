"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RiFlipHorizontalLine as FlipIcon,
  RiCloseLine as X, RiCameraSwitchLine as SwitchIcon, RiImageAddLine as ChooseIcon, RiSmartphoneLine as PhoneIcon,
  RiLoader4Line as Loader, RiRefreshLine as RetakeIcon, RiCheckLine as UseIcon, RiErrorWarningLine as WarnIcon,
  RiFlashlightLine as TorchIcon, RiFlashlightFill as TorchOnIcon, RiCheckboxCircleFill as DoneIcon,
  RiDownloadLine as SaveFrameIcon, RiDeleteBinLine as TrashIcon, RiCropLine as EditIcon, RiCameraLine as CameraIcon,
} from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { cn } from "@/lib/utils";
import type { PaperCorners, PaperSource, TripPaperKind } from "@/lib/api";
import { PaperEditor } from "@/components/trips/PaperEditor";
import { PhoneLinkPanel, type PhoneLink } from "@/components/trips/PhoneLink";
import { startDocDetector, type Corners, type DocDetector, type FindReason, type TrackPhase, type TrackState } from "@/lib/doc-detect";
import { LockOverlay, type LockOverlayHandle } from "@/components/trips/LockOverlay";

/** The papers, in the order staff are asked to photograph them. */
export const PAPER_STEPS: { kind: TripPaperKind; title: string; short: string; hint: string; max?: number }[] = [
  { kind: "sheet", title: "Actual Trip Sheet", short: "Trip Sheet", hint: "The driver's trip sheet. Front first; the back too if it's written on.", max: 2 },
  { kind: "diesel", title: "Diesel bills", short: "Diesel", hint: "One photo per diesel bill (usually 1 or 2)." },
  { kind: "other", title: "Other bills", short: "Other", hint: "Toll, port pass, weighbridge and other bills: one photo each. Not every expense has a bill." },
];
export const PAPER_LABEL: Record<TripPaperKind, string> = { sheet: "Actual Trip Sheet", diesel: "Diesel bill", other: "Other bill" };

/** Longest side of a saved photo: the trip sheet sharp enough to read every
 *  handwritten box; bills smaller (about 150 KB). JPEG quality for both. */
const MAX_SIDE: Record<TripPaperKind, number> = { sheet: 1920, diesel: 1280, other: 1280 };
const JPEG_QUALITY = 0.85;
const QUICK_KEY = "erp_snap_quick_mode";
const AUTO_KEY = "erp_snap_auto_capture";
const LOCK_KEY = "erp_snap_auto_lock";

/** What the lock sees, as far as the words on screen go. Kept apart from the
 *  outline, which draws itself (LockOverlay): this changes a few times a
 *  minute, the outline many times a second. */
type Seen = { shown: boolean; ok: boolean; phase: TrackPhase; reason: FindReason; lost: boolean };
const UNSEEN: Seen = { shown: false, ok: false, phase: "search", reason: "", lost: false };
const HIDDEN_OFF_MS = 6000;      // the tab hidden this long: camera off until it's back

/** A small picture for the strip of saved photos: the full ones would each take several MB of memory to show. */
async function thumbnail(photo: Blob): Promise<string> {
  try {
    const b = await createImageBitmap(photo);
    const small = await toJpeg(b, b.width, b.height, 150);
    b.close();
    return URL.createObjectURL(small);
  } catch {
    return URL.createObjectURL(photo);
  }
}

/** The outline drawn over the camera picture, shaped like the paper. */
const OUTLINE: Record<TripPaperKind, string> = {
  sheet: "aspect-[1/1.414] h-[88%] max-sm:h-auto max-sm:w-[86%]",
  diesel: "aspect-[1/2.4] h-[88%]",      // a tall, narrow pump slip
  other: "aspect-[1/1.3] h-[70%] max-sm:h-auto max-sm:w-[80%]",
};

/** Full sharpness everywhere (handwriting must be readable); a weak device is
 *  asked for fewer pictures a second instead, which is what costs it most. */
const VIDEO = () => {
  const weak = (navigator.hardwareConcurrency ?? 4) <= 4 || ((navigator as { deviceMemory?: number }).deviceMemory ?? 4) <= 2;
  return { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: weak ? 20 : 30, max: 30 } };
};

type Props = {
  open: boolean;
  onClose: () => void;
  /** Saves one paper (uploads it) and gives its id. Rejects with a message if it couldn't. */
  onPhoto: (photo: Blob, kind: TripPaperKind, source?: PaperSource) => Promise<number>;
  /** A saved photo cut again by hand (Edit). */
  onEdit: (id: number, photo: Blob, corners: PaperCorners) => Promise<void>;
  /** Takes back a photo saved a moment ago (blurred, wrong paper). */
  onRemove: (id: number, kind: TripPaperKind) => Promise<void>;
  /** Papers the trip has now, by kind (kept up to date as photos are saved). */
  counts: Record<TripPaperKind, number>;
  /** How many more papers the trip can take in all, now. */
  room: number;
  /** The last step's Done, where it differs from just closing. */
  onDone?: () => void;
  title?: string;
  /** On a computer: a phone can be the camera instead (QR code). */
  phone?: PhoneLink;
};

type Stage = "starting" | "live" | "review" | "error";
/** url: its small preview. full: the picture to edit it from (the whole one it was cut from, or itself), and where it's cut. */
type Saved = { id: number; url: string; kind: TripPaperKind; photo: Blob; full: Blob; corners: PaperCorners | null };
/** Side of the full picture kept with a cut photo, so it can be cut again. */
const ORIGINAL_SIDE = 1920;

/** Some webcams send a mirrored picture (writing reads backwards) and the browser
 *  can't tell. Flip turns it back, on screen and in the photo; kept per camera. */
const FLIP_KEY = "canaan_snap_flip:";
const flipKey = (stream: MediaStream | null) => FLIP_KEY + (stream?.getVideoTracks()[0]?.getSettings().deviceId ?? "");

/** The frame turned back, with its corners (still clockwise from the top left). Uses the frame up. */
async function unmirror(frame: ImageBitmap, corners: Corners | null): Promise<{ frame: ImageBitmap; corners: Corners | null }> {
  const canvas = document.createElement("canvas");
  canvas.width = frame.width;
  canvas.height = frame.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser couldn't make the photo.");
  ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
  ctx.drawImage(frame, 0, 0);
  frame.close();
  return {
    frame: await createImageBitmap(canvas),
    corners: corners && [corners[1], corners[0], corners[3], corners[2]].map(([x, y]) => [1 - x, y]),
  };
}

/** Draws a picture onto a canvas no bigger than maxSide and returns it as JPEG. */
function toJpeg(source: CanvasImageSource, width: number, height: number, maxSide: number, flip = false): Promise<Blob> {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.reject(new Error("This browser couldn't make the photo."));
  if (flip) ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("This browser couldn't make the photo."))), "image/jpeg", JPEG_QUALITY));
}

/** A photo picked from the computer or the phone's camera app, made smaller
 *  the same way (turned the right way up first). */
async function fileToJpeg(file: File, maxSide: number): Promise<Blob> {
  if (!file.type.startsWith("image/")) throw new Error(`"${file.name}" isn't a photo.`);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error(`"${file.name}" couldn't be opened. Use a JPEG or PNG photo.`);
  }
  try {
    return await toJpeg(bitmap, bitmap.width, bitmap.height, maxSide);
  } finally {
    bitmap.close();
  }
}

/** Why the camera didn't start, in plain words. */
function cameraError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "The camera is blocked for this site. Click the camera or lock icon in the browser's address bar, allow the camera, then press Try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError")
    return "No camera was found on this device. Use Choose photo instead.";
  if (name === "NotReadableError" || name === "AbortError")
    return "The camera is being used by another app (a video call, perhaps). Close that app, then press Try again.";
  return "The camera couldn't be started. Press Try again, or use Choose photo.";
}

/** The torch (phone flash) where the camera has one. Not in the DOM types yet. */
type TorchCaps = MediaTrackCapabilities & { torch?: boolean };
type TorchSet = MediaTrackConstraintSet & { torch?: boolean };

/**
 * Snap To Fill's camera (2026-12-25): a full-screen live view that walks staff
 * through a trip's papers in order: the Actual Trip Sheet, the diesel bills,
 * then the other bills. Each photo is saved with the trip at once (onPhoto) as
 * the step's kind. Snap, then Retake or Use photo; Quick mode saves on Snap.
 * Two switches, both on by default. Auto lock finds the paper and follows it;
 * the round button (or Space) then takes what's locked and opens the corners to
 * check or move before saving (Quick mode skips that). Auto capture, on
 * top of it, finds the paper's corners in the picture: held
 * still 1.5 s, a 1 s countdown, then the photo is taken by itself, cut to the
 * paper and straightened, and the next paper is awaited (the trip sheet moves
 * on to the diesel bills by itself). The finder runs OpenCV in a worker
 * (lib/doc-detect.ts); where it can't, the shutter works as before.
 * Choose photo takes pictures already on the computer; on phones the phone's
 * own camera app can be used, and the torch helps with faint pump slips.
 * No webcam: a QR code turns a phone into the camera (PhoneLink.tsx), which
 * runs this same screen at /snap. A saved photo's preview opens it, to remove it.
 * The camera is switched off as soon as this closes.
 */
export function SheetCamera({ open, onClose, onPhoto, onRemove, onEdit, counts, room, onDone, title, phone }: Props) {
  const [phoneView, setPhoneView] = useState(false);     // the QR code in the camera's place
  const [noCamera, setNoCamera] = useState(false);
  const [editing, setEditing] = useState(false);         // ... and being edited
  const [look, setLook] = useState<Saved | null>(null);  // a saved photo, opened from its preview
  const [mounted, setMounted] = useState(false);
  const [stage, setStage] = useState<Stage>("starting");
  const [error, setError] = useState("");
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [cameraId, setCameraId] = useState<string | null>(null);
  const [shot, setShot] = useState<{ blob: Blob; url: string; full: Blob; corners: PaperCorners | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState<Saved[]>([]);  // photos saved this time
  const [touch, setTouch] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [step, setStep] = useState(0);
  const [quick, setQuick] = useState(false);
  const [hasTorch, setHasTorch] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [flash, setFlash] = useState(false);
  const [flip, setFlip] = useState(false);               // this camera's picture is mirrored: turn it back
  const flipRef = useRef(flip);
  useEffect(() => { flipRef.current = flip; });
  // Auto capture
  // Auto lock finds the paper and follows it; Auto capture also takes the photo
  // by itself (it needs the lock). Lock alone: the button takes what's locked.
  const [lock, setLock] = useState(true);
  const [auto, setAuto] = useState(true);
  const [finder, setFinder] = useState<"off" | "loading" | "ready" | "failed">("off");
  const isAdmin = useAuth().user?.softwareDesignation === "Admin";
  const [seen, setSeen] = useState<Seen>(UNSEEN);
  const overlay = useRef<LockOverlayHandle>(null);
  const lastState = useRef<TrackState | null>(null);
  const detectorRef = useRef<DocDetector | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [lookUrl, setLookUrl] = useState<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chooseRef = useRef<HTMLInputElement>(null);
  const phoneRef = useRef<HTMLInputElement>(null);
  const savedRef = useRef<Saved[]>([]);
  useEffect(() => { savedRef.current = saved; }, [saved]);

  const current = PAPER_STEPS[step];
  const kind = current.kind;
  const total = (k: TripPaperKind) => counts[k];   // counts and room already include the ones just saved
  const left = Math.max(0, room);
  const stepFull = current.max != null && total(kind) >= current.max;
  const canTake = left > 0 && !stepFull;
  const lastStep = step === PAPER_STEPS.length - 1;

  useEffect(() => {
    setMounted(true);
    setTouch(window.matchMedia("(pointer: coarse)").matches);
    setQuick(localStorage.getItem(QUICK_KEY) === "1");
    const locking = localStorage.getItem(LOCK_KEY) !== "0";
    setLock(locking);
    setAuto(locking && localStorage.getItem(AUTO_KEY) !== "0");
  }, []);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setHasTorch(false);
    setTorchOn(false);
  }, []);

  // Opened: start at the first kind of paper the trip has none of yet (only when it opens).
  useEffect(() => {
    if (!open) return;
    setStep(counts.sheet === 0 ? 0 : counts.diesel === 0 ? 1 : 2);
  }, [open]);

  // A phone is already the camera: show that, not the webcam.
  const phoneOn = phone?.state === "waiting" || phone?.state === "connected";
  useEffect(() => { if (open) setPhoneView(!!phoneOn); }, [open]);
  function usePhone() {
    setNoCamera(false);
    setPhoneView(true);
    if (!phoneOn) phone?.start();
  }
  function useThisCamera() {
    setPhoneView(false);
    phone?.stop();
  }
  // Closed before anyone scanned it: the QR code is no longer on screen, so end it.
  function close() {
    if (phone && phone.state !== "connected" && phone.state !== "off") phone.stop();
    onClose();
  }
  const stageRef = useRef(stage);
  useEffect(() => { stageRef.current = stage; });
  const editingRef = useRef(editing);   // Esc then closes the editor only
  useEffect(() => { editingRef.current = editing; });
  const closeRef = useRef(close);
  useEffect(() => { closeRef.current = close; });
  const startPhone = useRef(phone?.start);
  useEffect(() => { startPhone.current = phone?.start; });

  // Start (or restart) the camera while open; off again when closed.
  useEffect(() => {
    if (!open) return;
    if (phoneView) { stopCamera(); return; }
    let cancelled = false;
    setStage("starting");
    setError("");
    (async () => {
      if (!window.isSecureContext) {
        setError("The camera only works on the secure (https) ERP site. Use Choose photo instead.");
        setStage("error");
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("This browser can't use the camera. Use Choose photo instead.");
        setStage("error");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: cameraId
            ? { deviceId: { exact: cameraId }, ...VIDEO() }
            : { facingMode: { ideal: "environment" }, ...VIDEO() },
        });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        stopCamera();
        streamRef.current = stream;
        setFlip(localStorage.getItem(flipKey(stream)) === "1");
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        const track = stream.getVideoTracks()[0];
        // Unplugged, or taken by the system (not by us: our own stop() doesn't say so).
        track?.addEventListener("ended", () => {
          if (cancelled || document.hidden || streamRef.current !== stream || stageRef.current === "review") return;
          setError("The camera was disconnected. Connect it again and press Try again, or use Choose photo.");
          setStage("error");
        });
        setHasTorch(!!(track?.getCapabilities?.() as TorchCaps | undefined)?.torch);
        // Device names show only after permission is given.
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
        if (!cancelled) setCameras(devices.filter((d) => d.kind === "videoinput"));
        if (!cancelled) setStage("live");
      } catch (e) {
        if (cancelled) return;
        setError(cameraError(e));
        setStage("error");
        // A computer with no webcam: straight to the QR code.
        const none = e instanceof DOMException && e.name === "NotFoundError";
        if (none && startPhone.current && !window.matchMedia("(pointer: coarse)").matches) {
          setNoCamera(true);
          setPhoneView(true);
          startPhone.current();
        }
      }
    })();
    return () => { cancelled = true; };
  }, [open, phoneView, cameraId, attempt, stopCamera]);

  // Another tab or app in front: after a moment the camera goes off (nothing
  // runs, the light goes out); it starts again on return. Phones do it themselves.
  useEffect(() => {
    if (!open) return;
    let timer = 0;
    const change = () => {
      window.clearTimeout(timer);
      if (document.hidden) {
        timer = window.setTimeout(() => streamRef.current?.getTracks().forEach((t) => t.stop()), HIDDEN_OFF_MS);
        return;
      }
      const track = streamRef.current?.getVideoTracks()[0];
      if (!track) return;
      // A photo being checked stays on screen; the camera starts again after it (backToLive).
      if (track.readyState === "ended") { if (stageRef.current !== "review") setAttempt((n) => n + 1); }
      else void videoRef.current?.play().catch(() => {});
    };
    document.addEventListener("visibilitychange", change);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", change); };
  }, [open]);

  // Closed: camera off, previews freed, ready for next time.
  useEffect(() => {
    if (open) return;
    stopCamera();
    savedRef.current.forEach((s) => URL.revokeObjectURL(s.url));
    setSaved([]);
    setShot((s) => { if (s) URL.revokeObjectURL(s.url); return null; });
    setSaveError("");
    setCameraId(null);
    setLook(null);
    setEditing(false);
    setPhoneView(false);
    setNoCamera(false);
  }, [open, stopCamera]);
  useEffect(() => () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    savedRef.current.forEach((s) => URL.revokeObjectURL(s.url));
  }, []);

  // Esc closes this before the Trip Sheet underneath (capture phase).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !editingRef.current) { e.stopPropagation(); e.preventDefault(); closeRef.current(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);

  // Joshine steps aside while the camera is open (styles/components.css).
  useEffect(() => {
    if (!open) return;
    document.body.classList.add("snap-camera-open");
    return () => document.body.classList.remove("snap-camera-open");
  }, [open]);

  // The paper finder runs while the camera is open with Auto lock on.
  useEffect(() => {
    if (!open || !lock) return;
    const d = startDocDetector();
    detectorRef.current = d;
    setFinder("loading");
    let live = true;
    d.ready.then((ok) => { if (live) setFinder(ok ? "ready" : "failed"); });
    return () => {
      live = false;
      d.stop();
      detectorRef.current = null;
      setFinder("off");
    };
  }, [open, lock]);

  // The latest values the auto loop needs, without restarting it on every render.
  const latest = useRef({ kind, canTake, firstSheet: false, save: null as null | ((b: Blob, k: TripPaperKind, source?: PaperSource) => Promise<boolean>) });
  useEffect(() => {
    latest.current = { kind, canTake: canTake && !look, firstSheet: kind === "sheet" && total("sheet") === 0, save };
  });

  // Follow the paper while the camera is live: the outline draws itself, the
  // words change only when there's something new to say, and when the lock asks
  // for the photo it's cut from the very picture the corners were found in.
  useEffect(() => {
    const d = detectorRef.current;
    const v = videoRef.current;
    if (!open || !lock || finder !== "ready" || stage !== "live" || !d || !v) return;
    let stopped = false;

    async function takeAuto(state: TrackState, frame: ImageBitmap) {
      const { kind: k, save: saveNow, firstSheet } = latest.current;
      const { cut } = state.capture!;
      let corners = state.capture!.corners;
      const mirrored = flipRef.current;
      let blob: Blob | null = null;
      let source: PaperSource | undefined;
      try {
        // Cut only when its outline was clear; else keep the whole picture, so a
        // wrong outline never cuts part of the paper off.
        if (mirrored) {
          const turned = await unmirror(frame, corners);
          frame = turned.frame;
          corners = turned.corners ?? corners;
        }
        const r = await d!.cut(frame, cut ? corners : null, { maxSide: MAX_SIDE[k], originalSide: cut ? ORIGINAL_SIDE : 0, quality: JPEG_QUALITY, settle: k });
        blob = r.photo;
        if (cut && r.original) source = { original: r.original, corners: r.corners ?? corners };
      } catch {
        try { blob = await toJpeg(v!, v!.videoWidth, v!.videoHeight, MAX_SIDE[k], mirrored); } catch { blob = null; }
      }
      if (stopped) return;
      setFlash(true);
      window.setTimeout(() => setFlash(false), 160);
      const ok = blob && saveNow ? await saveNow(blob, k, source) : false;
      if (stopped) return;
      d!.captured(ok);
      // The trip sheet is usually one page: on to the diesel bills (step 1 again for a back side).
      if (ok && firstSheet) setStep(1);
    }

    const stop = d.watch(v, { kind: () => latest.current.kind, canTake: () => auto && latest.current.canTake }, (state, frame) => {
      if (stopped) { frame?.close(); return; }
      lastState.current = state;
      overlay.current?.show({ corners: state.corners, ok: state.ok, phase: state.phase, progress: state.progress, held: !auto && state.ok });
      const next: Seen = { shown: !!state.corners, ok: state.ok, phase: state.phase, reason: state.reason, lost: state.notFoundLong };
      setSeen((was) => (Object.keys(next) as (keyof Seen)[]).every((key) => was[key] === next[key]) ? was : next);
      if (state.capture && frame) void takeAuto(state, frame);
    });
    const shown = overlay.current;
    return () => {
      stopped = true;
      stop();
      lastState.current = null;
      shown?.show(null);
      setSeen(UNSEEN);
    };
  }, [open, lock, auto, finder, stage]);

  // A new step: the tracker starts afresh, but a paper just photographed must
  // still be taken away first (the trip sheet isn't taken again as a diesel bill).
  useEffect(() => { detectorRef.current?.newStep(); }, [step]);

  /** Saves one paper; rejects if it couldn't be. */
  async function store(blob: Blob, k: TripPaperKind, source?: PaperSource) {
    const id = await onPhoto(blob, k, source);
    const url = await thumbnail(blob);
    setSaved((list) => [...list, { id, url, kind: k, photo: blob, full: source?.original ?? blob, corners: source?.corners ?? null }]);
  }

  /** Saves one paper of the current step; true when it went in. */
  async function save(blob: Blob, k: TripPaperKind, source?: PaperSource): Promise<boolean> {
    setSaving(true);
    setSaveError("");
    try {
      await store(blob, k, source);
      return true;
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "The photo couldn't be saved. Try again.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  /** The opened preview: not wanted after all. */
  async function removeLook() {
    if (!look) return;
    setSaving(true);
    setSaveError("");
    try {
      await onRemove(look.id, look.kind);
      URL.revokeObjectURL(look.url);
      setSaved((list) => list.filter((s) => s.id !== look.id));
      setLook(null);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "The photo couldn't be removed. Try again.");
    } finally {
      setSaving(false);
    }
  }

  /** Takes the last photo (or the one opened) again: it's removed, and the
   *  camera goes back to its step, ready for the same paper at once. */
  async function retakeSaved(s: Saved) {
    setSaving(true);
    setSaveError("");
    try {
      await onRemove(s.id, s.kind);
      URL.revokeObjectURL(s.url);
      setSaved((list) => list.filter((x) => x.id !== s.id));
      setLook(null);
      setStep(PAPER_STEPS.findIndex((p) => p.kind === s.kind));
      detectorRef.current?.reset();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "The photo couldn't be removed. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const snapping = useRef(false);
  async function snap() {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !canTake || snapping.current) return;
    snapping.current = true;
    const d = finder === "ready" ? detectorRef.current : null;
    const locked = lastState.current?.ok ? lastState.current.corners : null;
    try {
      let frame = await createImageBitmap(v);
      setFlash(true);
      window.setTimeout(() => setFlash(false), 150);
      // Cut to the locked outline, checked once more in this very picture (the
      // outline on screen trails a moving hand a little).
      let corners = locked;
      let blob: Blob, full: Blob;
      if (flip) ({ frame, corners } = await unmirror(frame, corners));
      try {
        if (!d) throw new Error("on the page instead");
        const r = await d.cut(frame, corners, { maxSide: MAX_SIDE[kind], originalSide: ORIGINAL_SIDE, quality: JPEG_QUALITY, settle: kind });
        blob = r.photo;
        corners = r.corners;
        full = r.original ?? r.photo;
      } catch {
        corners = null;
        full = blob = await toJpeg(v, v.videoWidth, v.videoHeight, ORIGINAL_SIDE, flip);
        if (MAX_SIDE[kind] < ORIGINAL_SIDE) blob = await toJpeg(v, v.videoWidth, v.videoHeight, MAX_SIDE[kind], flip);
      }
      setSaveError("");
      if (quick) {
        await save(blob, kind, corners ? { original: full, corners } : undefined);
        return;
      }
      setShot({ blob, url: URL.createObjectURL(blob), full, corners });
      setStage("review");
      // Manual: straight to the corners, to check or move them, then save.
      if (!auto) setEditing(true);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "The photo couldn't be taken.");
    } finally {
      snapping.current = false;
    }
  }

  // A saved photo opened from its preview: its big picture is in memory only meanwhile.
  useEffect(() => {
    if (!look) return;
    const url = URL.createObjectURL(look.photo);
    setLookUrl(url);
    return () => { URL.revokeObjectURL(url); setLookUrl(null); };
  }, [look]);

  // On a computer, Space takes the photo: a hand is holding the paper. Always,
  // even with a button still focused from the last click (Enter presses those).
  const snapRef = useRef(snap);
  useEffect(() => { snapRef.current = snap; });
  useEffect(() => {
    if (!open || stage !== "live" || phoneView || look) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === "keydown" && !e.repeat) void snapRef.current();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("keyup", onKey, true);   // a focused button would click on this
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("keyup", onKey, true);
    };
  }, [open, stage, phoneView, look]);

  /** From checking a photo back to the camera, started again if it went off meanwhile. */
  function backToLive() {
    if (streamRef.current?.getVideoTracks()[0]?.readyState === "live") setStage("live");
    else setAttempt((n) => n + 1);
  }

  function retake() {
    setShot((s) => { if (s) URL.revokeObjectURL(s.url); return null; });
    setSaveError("");
    backToLive();
  }

  async function useShot() {
    if (!shot) return;
    if (await save(shot.blob, kind, shot.corners ? { original: shot.full, corners: shot.corners } : undefined)) {
      URL.revokeObjectURL(shot.url);
      setShot(null);
      backToLive();
    }
  }

  async function pickFiles(files: FileList | null) {
    if (!files?.length) return;
    const stepRoom = current.max != null ? Math.max(0, current.max - total(kind)) : Infinity;
    const can = Math.min(left, stepRoom);
    const list = Array.from(files).slice(0, can);
    for (const file of list) {
      try {
        if (!(await save(await fileToJpeg(file, MAX_SIDE[kind]), kind))) return;
      } catch (e) {
        setSaveError(e instanceof Error ? e.message : "That photo couldn't be used.");
        return;
      }
    }
    if (files.length > list.length)
      setSaveError(`Only ${list.length} of those photo${files.length === 1 ? "" : "s"} could be added here.`);
  }

  function switchCamera() {
    if (cameras.length < 2) return;
    const now = streamRef.current?.getVideoTracks()[0]?.getSettings().deviceId ?? cameraId;
    const i = cameras.findIndex((c) => c.deviceId === now);
    setCameraId(cameras[(i + 1) % cameras.length].deviceId);
  }

  function toggleFlip() {
    localStorage.setItem(flipKey(streamRef.current), flip ? "0" : "1");
    setFlip(!flip);
  }

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn } as TorchSet] });
      setTorchOn((on) => !on);
    } catch {
      setHasTorch(false);
    }
  }

  /** Admin only, for tuning the paper finder: downloads what the camera sees
   *  right now, to send in when a paper isn't found. */
  async function saveFrame() {
    const v = videoRef.current;
    if (!v?.videoWidth) return;
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext("2d")?.drawImage(v, 0, 0);
    const blob = await new Promise<Blob | null>((res) => c.toBlob(res, "image/png"));
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
    a.href = url;
    a.download = `snap-test-${kind}-${stamp}.png`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function toggleLock() {
    const on = !lock;
    setLock(on);
    localStorage.setItem(LOCK_KEY, on ? "1" : "0");
    // Without the lock there's nothing to capture by itself; it comes back with the lock.
    setAuto(on && localStorage.getItem(AUTO_KEY) !== "0");
  }

  function toggleAuto() {
    const on = !auto;
    setAuto(on);
    localStorage.setItem(AUTO_KEY, on ? "1" : "0");
    if (on && !lock) {
      setLock(true);
      localStorage.setItem(LOCK_KEY, "1");
    }
  }

  function toggleQuick() {
    setQuick((q) => {
      localStorage.setItem(QUICK_KEY, q ? "0" : "1");
      return !q;
    });
  }

  function goToStep(i: number) {
    if (stage === "review") retake();
    setLook(null);
    setSaveError("");
    setStep(i);
  }

  if (!open || !mounted) return null;

  const pill = "flex h-10 items-center gap-2 rounded-full bg-on-solid/10 px-4 text-body-medium text-on-solid transition hover:bg-on-solid/20 disabled:opacity-40";
  const primary = "flex h-11 items-center gap-2 rounded-full bg-accent-solid px-5 text-body-semibold text-on-solid shadow-sm transition hover:bg-accent-solid-hover disabled:opacity-40";

  const lockOn = lock && finder === "ready" && stage === "live";
  const { phase, reason } = seen;
  const held = lockOn && !auto && seen.ok;      // locked, waiting for the button
  const paperWord = kind === "sheet" ? "trip sheet" : kind === "diesel" ? "diesel bill" : "bill";
  const autoHint = !lockOn ? null
    : held ? `Locked. Press the round button${touch ? "" : " or Space"} to take the photo.`
    : phase === "lock" ? "Hold still…"
    : phase === "count" || phase === "snap" ? "Taking the photo…"
    : phase === "clear" ? "Saved. Take the paper away and show the next one."
    : reason === "small" ? "Bring the paper closer."
    : reason === "edge" ? "Move back a little: all four corners must show."
    : reason === "shape" ? `Hold the ${paperWord} in the middle of the picture.`
    : seen.lost ? "Can't see the paper's edges. Put it on a dark, plain surface, in good light, with no bright window behind it."
    : auto ? `Show the ${paperWord}: it's taken by itself once it's held still.`
    : `Show the ${paperWord}: its edges are found by themselves.`;
  const hint = saveError ? null
    : left === 0 ? "This trip has all the papers it can take."
    : stepFull ? `The Actual Trip Sheet has its ${current.max} photos. Press Next.`
    : stage === "review" ? "Can you read every number? If not, press Retake."
    : autoHint ? autoHint
    : stage === "live" ? (kind === "sheet" && total("sheet") === 1
      ? "Back of the sheet written on? Take it too. If not, press Next."
      : lock && finder === "loading" ? "Getting auto lock ready…"
      : "Fit the paper inside the outline, in good light, and hold still.")
    : null;
  const taken = total(kind);

  return createPortal(
    <div className="fixed inset-0 z-[10040] flex flex-col bg-scrim text-on-solid" role="dialog" aria-modal="true" aria-label="Snap To Fill camera">
      {/* Top bar: what this is, Quick mode, close (the switches go under it on a phone) */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 pb-3 pt-3 sm:px-5 sm:pt-4">
        <div className="min-w-0 flex-1">
          <p className="truncate text-title-3-medium">{title ?? "Photograph the trip papers"}</p>
          <p className="truncate text-caption-1-regular text-on-solid/60">Each photo is saved with the trip as soon as it&apos;s used.</p>
        </div>
        <div className={cn("order-last flex w-full shrink-0 flex-wrap items-center gap-x-3 gap-y-1 sm:order-none sm:w-auto", phoneView && "hidden")}>
          {([
            ["Auto lock", "", lock, toggleLock, "Find the paper and follow it: the photo is cut to the green outline"],
            ["Auto capture", "", auto, toggleAuto, "Take the photo by itself once the locked paper is held still. Off: press the round button"],
            ["Quick", " mode", quick, toggleQuick, "Save each photo as soon as you take it, without checking it first"],
          ] as const).map(([label, more, on, toggle, about]) => (
            <button key={label} type="button" role="switch" aria-checked={on} onClick={toggle} title={about}
              className="flex items-center gap-1.5 rounded-full py-1 text-caption-1-medium text-on-solid/80 transition hover:text-on-solid sm:gap-2 sm:pl-1 sm:pr-3">
              <span className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors", on ? "bg-accent-solid" : "bg-on-solid/25")}>
                <span className={cn("absolute top-0.5 size-4 rounded-full bg-on-solid shadow transition-all", on ? "left-[18px]" : "left-0.5")} />
              </span>
              <span>{label}<span className="max-sm:hidden">{more}</span></span>
            </button>
          ))}
        </div>
        <button type="button" onClick={close} aria-label="Close the camera"
          className="flex size-10 shrink-0 items-center justify-center rounded-full bg-on-solid/10 transition hover:bg-on-solid/20">
          <X className="size-5" />
        </button>
      </div>

      {/* The checklist: which paper now, and how many of each are in. */}
      <div className={cn("shrink-0 px-3 sm:px-5", phoneView && !noCamera && "hidden")}>
      <ol className="mx-auto flex w-full max-w-3xl gap-1 rounded-2xl bg-on-solid/[0.06] p-1" aria-label="Papers to photograph">
        {PAPER_STEPS.map((s, i) => {
          const n = total(s.kind);
          const active = i === step;
          return (
            <li key={s.kind} className="min-w-0 flex-1">
              <button type="button" onClick={() => goToStep(i)} aria-current={active ? "step" : undefined}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition sm:px-3",
                  active ? "bg-accent-solid text-on-solid shadow-sm" : "text-on-solid/75 hover:bg-on-solid/10 hover:text-on-solid",
                )}>
                <span className={cn("hidden size-6 shrink-0 items-center justify-center rounded-full text-caption-1-medium sm:flex",
                  active ? "bg-on-solid/20" : n > 0 ? "text-success-text" : "bg-on-solid/10")}>
                  {n > 0 && !active ? <DoneIcon className="size-6" /> : i + 1}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-caption-1-medium"><span className="sm:hidden">{s.short}</span><span className="hidden sm:inline">{s.title}</span></span>
                  <span className={cn("block truncate text-caption-2-regular", active ? "text-on-solid/80" : "text-on-solid/55")}>
                    {n === 0 ? "None yet" : `${n} taken`}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      </div>

      {/* Viewfinder */}
      <div className="relative mx-3 mb-3 mt-3 min-h-0 flex-1 overflow-hidden rounded-2xl bg-on-solid/[0.04] sm:mx-5">
        {phoneView && phone && <PhoneLinkPanel phone={phone} noCamera={noCamera} onClose={close} />}
        <video ref={videoRef} playsInline muted disablePictureInPicture disableRemotePlayback
          className={cn("absolute inset-0 h-full w-full object-contain", flip && "-scale-x-100", (stage !== "live" || phoneView) && "invisible")} />

        {lockOn && !phoneView && <LockOverlay ref={overlay} video={videoRef} flipped={flip} />}

        {stage === "live" && !(lockOn && seen.shown) && !phoneView && (
          // Where the paper should sit, shaped like it; the rest dimmed.
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className={cn("max-w-[90%] rounded-xl border-2 border-on-solid/90 [box-shadow:0_0_0_100vmax_color-mix(in_srgb,var(--color-scrim)_45%,transparent)]", OUTLINE[kind])} />
          </div>
        )}
        {flash && <div className="pointer-events-none absolute inset-0 bg-on-solid/40" />}

        {stage === "review" && shot && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={shot.url} alt="The photo you just took" className="absolute inset-0 h-full w-full object-contain" />
        )}
        {look && (
          <div className="absolute inset-0 z-10 flex flex-col bg-scrim">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={lookUrl ?? look.url} alt={`The saved ${PAPER_LABEL[look.kind]} photo`} className="min-h-0 w-full flex-1 object-contain" />
            <div className="flex shrink-0 flex-wrap justify-center gap-2 p-3">
              <button type="button" onClick={() => setEditing(true)} disabled={saving} className={pill}><EditIcon className="size-4" /> Edit</button>
              <button type="button" onClick={removeLook} disabled={saving} className={pill}><TrashIcon className="size-4" /> Remove</button>
              <button type="button" onClick={() => void retakeSaved(look)} disabled={saving} className={pill}><RetakeIcon className="size-4" /> Retake</button>
              <button type="button" onClick={() => setLook(null)} disabled={saving} className={primary}><UseIcon className="size-5" /> Keep it</button>
            </div>
          </div>
        )}
        {stage === "starting" && !phoneView && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-on-solid/80">
            <Loader className="size-8 animate-spin" />
            <p className="text-body-medium">Starting the camera… allow it if the browser asks.</p>
          </div>
        )}
        {stage === "error" && !phoneView && (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            <div className="flex max-w-md flex-col items-center gap-4 rounded-2xl bg-on-solid/10 px-6 py-6 text-center">
              <WarnIcon className="size-8 text-on-solid/80" />
              <p className="text-body-medium">{error}</p>
              <button type="button" onClick={() => setAttempt((n) => n + 1)} className={pill}>
                <RetakeIcon className="size-4" /> Try again
              </button>
              {phone && !touch && (
                <button type="button" onClick={usePhone} className={primary}><PhoneIcon className="size-5" /> Use a phone instead</button>
              )}
            </div>
          </div>
        )}

        {/* What's being photographed, top left */}
        {stage !== "error" && !phoneView && !look && (
          <div className={cn("pointer-events-none absolute left-3 top-3 max-w-[70%] rounded-xl bg-scrim/80 px-3 py-2", ((lockOn && seen.shown) || stage === "review") && "max-sm:hidden")}>
            <p className="text-caption-1-medium">
              {PAPER_LABEL[kind]}{stepFull ? "" : ` · photo ${taken + 1}`}
            </p>
            <p className="text-caption-2-regular text-on-solid/70">{current.hint}</p>
          </div>
        )}
        {saving && (
          <div className="absolute right-3 top-3 z-20 flex items-center gap-2 rounded-full bg-scrim/80 px-3 py-1.5 text-caption-1-medium">
            <Loader className="size-4 animate-spin" /> Saving…
          </div>
        )}

        {/* Hint or problem, bottom centre */}
        {(saveError || (hint && !look && !phoneView)) && (
          <div className={cn("pointer-events-none absolute inset-x-0 z-20 flex justify-center px-3", look ? "bottom-20" : "bottom-3")}>
            {saveError ? (
              <p role="alert" className="inline-flex max-w-xl items-center gap-2 rounded-full bg-danger-surface px-3 py-1.5 text-caption-1-medium text-danger-text">
                <WarnIcon className="size-4 shrink-0" /> {saveError}
              </p>
            ) : (
              <p className="rounded-2xl bg-scrim/80 px-3 py-1.5 text-center text-caption-1-regular text-on-solid/85">{hint}</p>
            )}
          </div>
        )}
      </div>

      {/* Photos saved this time */}
      {saved.length > 0 && (
        <div className="flex shrink-0 items-center justify-center gap-3 px-3 pb-1 sm:px-5">
        <div className="flex min-w-0 gap-2 overflow-x-auto" aria-label="Photos saved">
          {saved.map((s, i) => (
            <button key={s.id} type="button" onClick={() => setLook(s)} className="relative shrink-0" title={`${PAPER_LABEL[s.kind]}: look at it, or remove it`}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={s.url} alt={`${PAPER_LABEL[s.kind]}, photo ${i + 1}`} className="h-12 w-9 rounded-md object-cover ring-1 ring-on-solid/25" />
              <span className="absolute inset-x-0 bottom-0 rounded-b-md bg-scrim/80 text-center text-caption-2-regular">
                {s.kind === "sheet" ? "Sheet" : s.kind === "diesel" ? "Diesel" : "Other"}
              </span>
            </button>
          ))}
        </div>
        {!look && stage === "live" && !phoneView && (
          <button type="button" onClick={() => void retakeSaved(saved[saved.length - 1])} disabled={saving}
            title="Remove the last photo and take it again" className={cn(pill, "shrink-0")}>
            <RetakeIcon className="size-4" /> Retake last
          </button>
        )}
        </div>
      )}

      {/* Controls */}
      <div className={cn("grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-3 px-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3 sm:px-5", phoneView && "grid-cols-1", stage === "review" && "max-sm:grid-cols-1")}>
        {phoneView ? (
          <div className="flex justify-center">
            {!noCamera && <button type="button" onClick={useThisCamera} className={pill}><CameraIcon className="size-4" /> Use this computer&apos;s camera</button>}
            {noCamera && (
              <button type="button" onClick={() => chooseRef.current?.click()} disabled={saving || !canTake} className={pill}>
                <ChooseIcon className="size-4" /> Choose photo ({PAPER_LABEL[kind]})
              </button>
            )}
          </div>
        ) : (<>
        <div className={cn("flex flex-wrap items-center gap-2", stage === "review" && "max-sm:hidden")}>
          <button type="button" onClick={() => chooseRef.current?.click()} disabled={saving || !canTake} className={pill}>
            <ChooseIcon className="size-4" /> <span className="max-sm:sr-only">Choose photo</span>
          </button>
          {phone && !touch && (
            <button type="button" onClick={usePhone} title="Show a QR code and take the photos with a phone" className={pill}>
              <PhoneIcon className="size-4" /> Use phone
            </button>
          )}
          {touch && (
            <button type="button" onClick={() => phoneRef.current?.click()} disabled={saving || !canTake} className={pill}>
              <PhoneIcon className="size-4" /> <span className="max-sm:sr-only">Phone camera</span>
            </button>
          )}
          {hasTorch && stage === "live" && (
            <button type="button" onClick={toggleTorch} aria-pressed={torchOn} aria-label="Torch" title="Torch"
              className={cn("flex size-10 items-center justify-center rounded-full transition", torchOn ? "bg-on-solid/90 text-accent-text" : "bg-on-solid/10 hover:bg-on-solid/20")}>
              {torchOn ? <TorchOnIcon className="size-5" /> : <TorchIcon className="size-5" />}
            </button>
          )}
        </div>

        {stage === "review" ? (
          <div className="flex items-center justify-center gap-2">
            <button type="button" onClick={retake} disabled={saving} className={pill}>
              <RetakeIcon className="size-4" /> Retake
            </button>
            <button type="button" onClick={() => setEditing(true)} disabled={saving} className={pill}>
              <EditIcon className="size-4" /> Edit
            </button>
            <button type="button" autoFocus onClick={useShot} disabled={saving} className={primary}>
              <UseIcon className="size-5" /> Use photo
            </button>
          </div>
        ) : (
          <button type="button" onClick={snap} disabled={stage !== "live" || saving || !canTake}
            aria-label={`Take a photo of the ${PAPER_LABEL[kind]}`} title={touch ? "Take the photo" : "Take the photo (Space)"}
            className={cn("group flex size-[72px] items-center justify-center rounded-full border-[3px] p-1 transition disabled:opacity-35", held ? "border-success-solid" : "border-on-solid")}>
            <span className="size-full rounded-full bg-on-solid transition group-hover:scale-95 group-active:scale-90" />
          </button>
        )}

        <div className={cn("flex flex-wrap items-center justify-end gap-2", stage === "review" && "max-sm:hidden")}>
          {isAdmin && stage === "live" && (
            <button type="button" onClick={saveFrame} aria-label="Save this frame for testing"
              title="Admin: save what the camera sees now, to send in when a paper isn't found"
              className="flex size-10 items-center justify-center rounded-full bg-on-solid/10 transition hover:bg-on-solid/20">
              <SaveFrameIcon className="size-5" />
            </button>
          )}
          {stage === "live" && !phoneView && (
            <button type="button" onClick={toggleFlip} aria-pressed={flip} aria-label="Flip the picture"
              title="Flip the picture, if the writing reads backwards"
              className={cn("flex h-10 items-center gap-1.5 rounded-full px-3 text-body-medium transition", flip ? "bg-on-solid/25" : "bg-on-solid/10 hover:bg-on-solid/20")}>
              <FlipIcon className="size-5" /> Flip
            </button>
          )}
          {cameras.length > 1 && stage === "live" && (
            <button type="button" onClick={switchCamera} aria-label="Switch camera" title="Switch camera"
              className="flex size-10 items-center justify-center rounded-full bg-on-solid/10 transition hover:bg-on-solid/20">
              <SwitchIcon className="size-5" />
            </button>
          )}
          {lastStep ? (
            <button type="button" onClick={onDone ?? close} disabled={saving} className={primary}>
              <UseIcon className="size-5" /> Done
            </button>
          ) : (
            <button type="button" onClick={() => goToStep(step + 1)} disabled={saving} className={primary}>
              Next<span className="-ml-2 hidden sm:inline">: {PAPER_STEPS[step + 1].title}</span>
            </button>
          )}
        </div>
        </>)}
      </div>

      {editing && look && (
        <PaperEditor title={PAPER_LABEL[look.kind]} kind={look.kind} load={async () => ({ blob: look.full, corners: look.corners as Corners | null })}
          onClose={() => setEditing(false)}
          onSave={async (photo, corners) => {
            await onEdit(look.id, photo, corners);
            const next: Saved = { ...look, url: await thumbnail(photo), photo, corners };
            URL.revokeObjectURL(look.url);
            setSaved((list) => list.map((s) => (s.id === look.id ? next : s)));
            setLook(next);
          }} />
      )}
      {editing && !look && shot && !auto && (
        // The step after a manual photo. Closing it, saved or not, goes back to the camera.
        <PaperEditor justTaken detector={finder === "ready" ? detectorRef.current : null} title={PAPER_LABEL[kind]} kind={kind}
          load={async () => ({ blob: shot.full, corners: shot.corners as Corners | null })}
          onClose={() => { setEditing(false); retake(); }}
          onSave={async (photo, corners) => {
            const whole = corners.every(([x, y], i) => x === (i === 1 || i === 2 ? 1 : 0) && y === (i > 1 ? 1 : 0));
            await store(photo, kind, whole ? undefined : { original: shot.full, corners });
          }} />
      )}
      {editing && !look && shot && auto && (
        <PaperEditor title={PAPER_LABEL[kind]} kind={kind} load={async () => ({ blob: shot.full, corners: shot.corners as Corners | null })}
          onClose={() => setEditing(false)}
          onSave={async (photo, corners) => {
            URL.revokeObjectURL(shot.url);
            setShot({ blob: photo, url: URL.createObjectURL(photo), full: shot.full, corners });
          }} />
      )}
      <input ref={chooseRef} type="file" accept="image/*" multiple className="hidden"
        onChange={(e) => { void pickFiles(e.target.files); e.target.value = ""; }} />
      <input ref={phoneRef} type="file" accept="image/*" capture="environment" className="hidden"
        onChange={(e) => { void pickFiles(e.target.files); e.target.value = ""; }} />
    </div>,
    document.body,
  );
}
