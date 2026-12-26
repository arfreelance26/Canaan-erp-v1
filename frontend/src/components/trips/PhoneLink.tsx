"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  RiSmartphoneLine as PhoneIcon, RiLoader4Line as Loader, RiRefreshLine as AgainIcon,
  RiCheckboxCircleFill as DoneIcon, RiErrorWarningLine as WarnIcon, RiCloseLine as X,
} from "@remixicon/react";
import { tripsApi, type TripPaper } from "@/lib/api";

// Only fetched when a QR code is shown: the Trip Sheet form doesn't carry it.
const QRCodeSVG = dynamic(() => import("qrcode.react").then((m) => m.QRCodeSVG));

const POLL_MS = 2000;
const POLL_HIDDEN_MS = 10_000;   // the tab isn't in front: no hurry

/** A phone used as the Snap To Fill camera for one trip. */
export type PhoneLink = {
  state: "off" | "starting" | "waiting" | "connected" | "ended" | "error";
  /** What the QR code opens. */
  url: string;
  /** Photos the phone has added. */
  added: number;
  until: string | null;
  error: string;
  start: () => void;
  stop: () => void;
};

const OFF = { state: "off" as PhoneLink["state"], url: "", added: 0, until: null as string | null, error: "" };

/**
 * Makes the QR code and, while it's on, asks every 2 seconds whether the phone
 * is there and what papers the trip has now. It goes on after the camera is
 * closed, so staff can type while someone photographs; closing the form ends it.
 */
export function usePhoneLink(tripDbId: string | undefined, open: boolean, onPapers: (rows: TripPaper[], added: number) => void): PhoneLink {
  const [link, setLink] = useState(OFF);
  const id = useRef<number | null>(null);
  const turn = useRef(0);           // a start or stop makes earlier replies stale
  const report = useRef(onPapers);
  useEffect(() => { report.current = onPapers; });

  const stop = useCallback(() => {
    turn.current += 1;
    if (id.current != null) void tripsApi.phoneLinkEnd(id.current).catch(() => {});   // it runs out by itself anyway
    id.current = null;
    setLink(OFF);
  }, []);

  const start = useCallback(() => {
    if (!tripDbId) return;
    const mine = ++turn.current;
    id.current = null;
    setLink({ ...OFF, state: "starting" });
    tripsApi.phoneLink(tripDbId).then((l) => {
      if (mine !== turn.current) { void tripsApi.phoneLinkEnd(l.id).catch(() => {}); return; }
      id.current = l.id;
      setLink({ ...OFF, state: "waiting", url: `${window.location.origin}/snap/#${l.code}`, until: l.expires_at });
    }).catch((e) => {
      if (mine === turn.current) setLink({ ...OFF, state: "error", error: e instanceof Error ? e.message : "The QR code couldn't be made." });
    });
  }, [tripDbId]);

  const on = link.state === "waiting" || link.state === "connected";
  useEffect(() => {
    if (!on) return;
    const mine = turn.current;
    let busy = false;
    let last = 0;
    const timer = window.setInterval(async () => {
      if (busy || id.current == null || (document.hidden && Date.now() - last < POLL_HIDDEN_MS)) return;
      busy = true;
      last = Date.now();
      try {
        const s = await tripsApi.phoneLinkStatus(id.current);
        if (mine !== turn.current) return;
        report.current(s.papers, s.added);
        setLink((l) => (l.state === s.state && l.added === s.added ? l : { ...l, state: s.state, added: s.added }));
      } catch {
        /* a lost reply; the next one comes along */
      } finally {
        busy = false;
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [on]);

  // The form closed, or this went away: the phone stops too.
  useEffect(() => { if (!open && id.current != null) stop(); }, [open, stop]);
  useEffect(() => () => { if (id.current != null) void tripsApi.phoneLinkEnd(id.current).catch(() => {}); }, []);

  return { ...link, start, stop };
}

/** "4:35 pm", by this computer's clock. */
const formatTime = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

const photos = (n: number) => `${n} photo${n === 1 ? "" : "s"}`;

/** In the camera's place: the QR code, then what the phone is doing. */
export function PhoneLinkPanel({ phone, noCamera, onClose }: { phone: PhoneLink; noCamera: boolean; onClose: () => void }) {
  const button = "flex h-10 items-center gap-2 rounded-full bg-on-solid/10 px-4 text-body-medium text-on-solid transition hover:bg-on-solid/20";
  const local = typeof window !== "undefined" && /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname);
  return (
    <div className="absolute inset-0 flex items-center justify-center overflow-y-auto p-4" role="status">
      <div className="flex max-w-md flex-col items-center gap-4 rounded-2xl bg-on-solid/10 px-6 py-6 text-center">
        {phone.state === "off" || phone.state === "starting" ? (
          <>
            <Loader className="size-8 animate-spin text-on-solid/80" />
            <p className="text-body-medium">Making the QR code…</p>
          </>
        ) : phone.state === "waiting" ? (
          <>
            <div>
              <p className="text-title-3-medium">Use your phone as the camera</p>
              <p className="mt-1 text-body-regular text-on-solid/75">
                {noCamera ? "This computer has no camera. " : ""}Scan this with your phone&apos;s camera and open the link. No login needed.
              </p>
            </div>
            <QRCodeSVG value={phone.url} size={232} marginSize={3} level="M" className="rounded-xl" title="QR code: opens this trip's camera on a phone" />
            <p className="flex items-center gap-2 text-caption-1-regular text-on-solid/70">
              <Loader className="size-4 animate-spin" /> Waiting for the phone. Works for this trip only{phone.until ? `, until ${formatTime(phone.until)}` : ""}.
            </p>
            {local && <p className="text-caption-1-regular text-on-solid/70">Testing on this computer: only a phone joined by USB can open this address.</p>}
          </>
        ) : phone.state === "connected" ? (
          <>
            <PhoneIcon className="size-9 text-on-solid" />
            <div>
              <p className="text-title-3-medium">Phone connected</p>
              <p className="mt-1 text-body-regular text-on-solid/75">
                {phone.added > 0 ? `${photos(phone.added)} received. ` : "Take the photos on the phone. "}
                Each one shows beside the Trip Sheet, so you can go back to the form and type while the phone is in use.
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              <button type="button" onClick={phone.stop} className={button}><X className="size-4" /> Stop the phone</button>
              <button type="button" onClick={onClose}
                className="flex h-10 items-center rounded-full bg-accent-solid px-5 text-body-semibold text-on-solid shadow-sm transition hover:bg-accent-solid-hover">
                Back to the form
              </button>
            </div>
          </>
        ) : phone.state === "ended" ? (
          <>
            <DoneIcon className="size-9 text-on-solid" />
            <div>
              <p className="text-title-3-medium">{phone.added > 0 ? `${photos(phone.added)} received` : "The phone link has ended"}</p>
              <p className="mt-1 text-body-regular text-on-solid/75">The phone is no longer connected. Need more photos? Show a new QR code.</p>
            </div>
            <button type="button" onClick={phone.start} className={button}><AgainIcon className="size-4" /> New QR code</button>
          </>
        ) : (
          <>
            <WarnIcon className="size-8 text-on-solid/80" />
            <p className="text-body-medium">{phone.error}</p>
            <button type="button" onClick={phone.start} className={button}><AgainIcon className="size-4" /> Try again</button>
          </>
        )}
      </div>
    </div>
  );
}

/** On the form while a phone is taking photos: how many so far, and Stop. */
export function PhoneLinkChip({ phone, onOpen }: { phone: PhoneLink; onOpen: () => void }) {
  if (phone.state !== "connected") return null;
  return (
    <span className="flex h-8 items-center rounded-lg bg-success-surface pl-2.5 pr-1 text-xs font-medium text-success-text">
      <button type="button" onClick={onOpen} className="flex items-center gap-1.5" title="A phone is taking this trip's photos">
        <PhoneIcon className="size-4" /> {phone.added > 0 ? photos(phone.added) : "Phone connected"}
      </button>
      <button type="button" onClick={phone.stop} aria-label="Stop the phone" title="Stop the phone"
        className="ml-1 flex size-6 items-center justify-center rounded-md hover:bg-fill-2">
        <X className="size-4" />
      </button>
    </span>
  );
}
