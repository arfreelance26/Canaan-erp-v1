"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { RiCameraLine as CameraIcon, RiCheckboxCircleFill as DoneIcon, RiErrorWarningLine as WarnIcon, RiLoader4Line as Loader } from "@remixicon/react";
import { SheetCamera } from "@/components/trips/SheetCamera";
import type { PaperCorners, PaperSource, TripPaperKind } from "@/lib/api";
import { SnapError, snapPhone, type SnapTrip } from "@/lib/snap-phone";

type Screen = "opening" | "camera" | "paused" | "finished" | "problem";

/**
 * A phone used as the Snap To Fill camera (2026-12-25): the page behind the QR
 * code a computer shows. One trip, no login, nothing else of the ERP. Photos
 * go to the trip as they're taken and show on the computer a moment later.
 */
export default function SnapPhonePage() {
  const [code, setCode] = useState<string | null>(null);
  const [screen, setScreen] = useState<Screen>("opening");
  const [trip, setTrip] = useState<SnapTrip | null>(null);
  const [problem, setProblem] = useState({ text: "", retry: false });
  const [sent, setSent] = useState(0);
  const [busy, setBusy] = useState(false);
  const phone = useMemo(() => (code ? snapPhone(code) : null), [code]);

  useEffect(() => {
    const read = () => setCode(window.location.hash.slice(1));
    read();
    window.addEventListener("hashchange", read);   // a new QR code opened in this tab
    return () => window.removeEventListener("hashchange", read);
  }, []);

  const fail = useCallback((e: unknown) => {
    setProblem({ text: e instanceof Error ? e.message : "That didn't work. Try again.", retry: !(e instanceof SnapError && e.over) });
    setScreen("problem");
  }, []);

  const start = useCallback(() => {
    if (!phone) return;
    setScreen("opening");
    phone.open().then((t) => { setTrip(t); setSent(t.added); setScreen("camera"); }).catch(fail);
  }, [phone, fail]);

  useEffect(() => {
    if (code === null) return;
    setSent(0);
    if (code) start();
    else fail(new SnapError("Open Snap To Fill on the computer, press Use phone, and scan the QR code it shows.", true));
  }, [code, start, fail]);

  // Keep the screen on while photographing.
  useEffect(() => {
    if (screen !== "camera") return;
    let lock: WakeLockSentinel | null = null;
    let gone = false;
    const hold = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock?.request("screen").then((l) => { if (gone) void l.release(); else lock = l; }).catch(() => {});
    };
    hold();
    document.addEventListener("visibilitychange", hold);
    return () => { gone = true; document.removeEventListener("visibilitychange", hold); void lock?.release().catch(() => {}); };
  }, [screen]);

  const bump = (kind: TripPaperKind, by: 1 | -1) => {
    setTrip((t) => t && { ...t, room: t.room - by, counts: { ...t.counts, [kind]: t.counts[kind] + by } });
    setSent((n) => n + by);
  };

  async function add(photo: Blob, kind: TripPaperKind, source?: PaperSource) {
    try {
      const { id } = await phone!.addPaper(photo, kind, source);
      bump(kind, 1);
      return id;
    } catch (e) {
      if (e instanceof SnapError && e.over) fail(e);
      throw e;
    }
  }

  async function remove(id: number, kind: TripPaperKind) {
    try {
      await phone!.removePaper(id);
      bump(kind, -1);
    } catch (e) {
      if (e instanceof SnapError && e.over) fail(e);
      throw e;
    }
  }

  async function edit(id: number, photo: Blob, corners: PaperCorners) {
    try {
      await phone!.recutPaper(id, photo, corners);
    } catch (e) {
      if (e instanceof SnapError && e.over) fail(e);
      throw e;
    }
  }

  async function finish() {
    setBusy(true);
    try {
      await phone?.end();
      setScreen("finished");
    } catch (e) {
      if (e instanceof SnapError && e.over) setScreen("finished");
      else fail(e);
    } finally {
      setBusy(false);
    }
  }

  const sentText = sent === 0 ? "No photos sent yet" : `${sent} photo${sent === 1 ? "" : "s"} sent`;
  const main = "flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-accent-solid text-body-semibold text-on-solid transition hover:bg-accent-solid-hover disabled:opacity-50";

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-5 bg-background-primary-default px-6 py-10 text-center">
      {screen === "opening" || screen === "camera" ? (
        <>
          <Loader className="size-8 animate-spin text-foreground-icon-tertiary" />
          <p className="text-body-medium text-text-secondary">Opening the camera…</p>
        </>
      ) : screen === "paused" ? (
        <div className="flex w-full max-w-sm flex-col items-center gap-5">
          <CameraIcon className="size-10 text-foreground-icon-secondary" />
          <div>
            <h1 className="text-title-3-medium text-text-primary">{sentText}</h1>
            <p className="mt-1 text-body-regular text-text-secondary">Trip {trip?.trip_code}</p>
          </div>
          <button type="button" onClick={start} disabled={busy} className={main}><CameraIcon className="size-5" /> Take more photos</button>
          <button type="button" onClick={finish} disabled={busy}
            className="flex h-12 w-full items-center justify-center rounded-xl border border-border-button-default text-body-semibold text-text-primary disabled:opacity-50">
            Finish
          </button>
        </div>
      ) : screen === "finished" ? (
        <div className="flex max-w-sm flex-col items-center gap-4">
          <DoneIcon className="size-12 text-success-text" />
          <h1 className="text-title-3-medium text-text-primary">{sent === 0 ? "Done. No photos sent" : `Done. ${sentText}`}</h1>
          <p className="text-body-regular text-text-secondary">{sent > 0 && `They're with trip ${trip?.trip_code} on the computer. `}You can close this page.</p>
        </div>
      ) : (
        <div className="flex w-full max-w-sm flex-col items-center gap-5">
          <WarnIcon className="size-10 text-warning-text" />
          <p className="text-body-medium text-text-primary">{problem.text}</p>
          {sent > 0 && <p className="text-body-regular text-text-secondary">{sentText}. They&apos;re safe with trip {trip?.trip_code}.</p>}
          {problem.retry && <button type="button" onClick={start} className={main}>Try again</button>}
        </div>
      )}

      {trip && (
        <SheetCamera open={screen === "camera"} title={`Trip ${trip.trip_code}`} counts={trip.counts} room={trip.room}
          onPhoto={add} onRemove={remove} onEdit={edit} onClose={() => setScreen("paused")} onDone={finish} />
      )}
    </main>
  );
}
