"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  RiImageLine as PhotoIcon, RiCloseLine as X, RiZoomInLine as ZoomIn, RiZoomOutLine as ZoomOut,
  RiClockwiseLine as RotateIcon, RiFullscreenLine as FullIcon, RiDeleteBinLine as Trash, RiCameraLine as CameraIcon,
  RiLoader4Line as Loader, RiSmartphoneLine as PhoneIcon, RiCropLine as EditIcon,
} from "@remixicon/react";
import { cn } from "@/lib/utils";
import { formatDateTime } from "@/lib/format-date";
import { useFormCalculatorPanel } from "@/components/ui/FormCalculator";
import { tripsApi, type PaperCorners, type TripPaper, type TripPaperKind } from "@/lib/api";

const KIND_ORDER: TripPaperKind[] = ["sheet", "diesel", "other"];
const KIND_GROUP: Record<TripPaperKind, string> = { sheet: "Trip Sheet", diesel: "Diesel", other: "Other bills" };
const KIND_NAME: Record<TripPaperKind, string> = { sheet: "Actual Trip Sheet", diesel: "Diesel bill", other: "Other bill" };

/** One paper shown in the panel: an office photo (Snap To Fill) or the Trip
 *  Sheet photo the driver sent from the app with Mark as Trip Completed. */
export type SheetPage = {
  key: string;
  kind: TripPaperKind;
  label: string;
  note: string;
  load: () => Promise<Blob>;
  /** Office photos can be re-typed and removed (not once the trip is verified). */
  photoId?: number;
  fromDriver?: boolean;
  /** To edit it from: the full picture if kept, else the photo; and where it's cut. */
  editFrom?: () => Promise<{ blob: Blob; corners: PaperCorners | null }>;
};

const ZOOMS = [1, 1.5, 2, 3];

/** A small preview of a photo. Showing the photo itself that small would still
 *  unpack all of it (about 10 MB of memory each, for up to 30 papers). */
async function preview(photo: Blob): Promise<string> {
  try {
    const b = await createImageBitmap(photo, { imageOrientation: "from-image" });
    const s = Math.min(1, 160 / Math.max(b.width, b.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(b.width * s));
    c.height = Math.max(1, Math.round(b.height * s));
    c.getContext("2d")?.drawImage(b, 0, 0, c.width, c.height);
    b.close();
    const small = await new Promise<Blob | null>((done) => c.toBlob(done, "image/jpeg", 0.8));
    return URL.createObjectURL(small ?? photo);
  } catch {
    return URL.createObjectURL(photo);
  }
}

/** The header button: shows the trip papers beside the form. Takes turns with
 *  the calculator and the form's other side panels. On small screens, where
 *  there's no room beside the form, it opens the first paper full screen. */
export function SheetPhotosToggle({ open, onOpenChange, count, onSmallScreen }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  count: number;
  onSmallScreen: () => void;
}) {
  const calc = useFormCalculatorPanel();
  const calcOpen = calc?.open ?? false;
  useEffect(() => {
    if (calcOpen && open) onOpenChange(false);
  }, [calcOpen, open, onOpenChange]);
  return (
    <button
      type="button"
      onClick={() => {
        if (!window.matchMedia("(min-width: 1024px)").matches) { onSmallScreen(); return; }
        if (!open) calc?.setOpen(false);
        onOpenChange(!open);
      }}
      aria-label={open ? "Close the trip papers" : "Show the trip papers"}
      aria-pressed={open}
      title="Trip papers"
      className={cn(
        "relative flex size-8 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-border-focus-ring",
        open ? "bg-accent-surface text-accent-text" : "text-foreground-icon-tertiary hover:bg-fill-2 hover:text-foreground-icon-primary",
      )}
    >
      <PhotoIcon className="size-5" />
      <span className="absolute -right-1 -top-1 flex min-w-4 items-center justify-center rounded-full bg-accent-solid px-1 text-caption-2-semibold text-on-solid">
        {count}
      </span>
    </button>
  );
}

/** Pages in panel order: Trip Sheet, then diesel bills, then other bills. */
export function orderPages(pages: SheetPage[]): SheetPage[] {
  return KIND_ORDER.flatMap((k) => pages.filter((p) => p.kind === k));
}

/**
 * Snap To Fill (2026-12-25): the trip's papers beside the form, so the sheet
 * and bills can be read while typing or checking. Small previews grouped as
 * Trip Sheet · Diesel · Other bills; zoom (scroll to move around), turn, full
 * screen; and, where allowed, change a paper's type or remove it.
 */
export function SheetPhotosPanel({ pages, loading, readOnly, onClose, onSnap, onRemove, onEdit, onChangeKind, onFullScreen }: {
  pages: SheetPage[];
  loading: boolean;
  readOnly: boolean;
  onClose: () => void;
  /** Opens the camera; left out where papers can't be added (Verify Trip). */
  onSnap?: () => void;
  onRemove?: (page: SheetPage) => void;
  onEdit?: (page: SheetPage) => void;
  onChangeKind?: (page: SheetPage, kind: TripPaperKind) => void;
  onFullScreen: (page: SheetPage) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [zoom, setZoom] = useState(0);
  const [turn, setTurn] = useState(0);
  const [urls, setUrls] = useState<Record<string, string>>({});      // small previews
  const [files, setFiles] = useState<Record<string, Blob>>({});      // the photos, still compressed
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const urlsRef = useRef(urls);
  useEffect(() => { urlsRef.current = urls; }, [urls]);

  // A paper just added (or edited: it comes back under a new key): show it. Otherwise keep the one picked (or the first).
  const keysRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const before = keysRef.current;
    const added = before ? pages.find((p) => !before.has(p.key)) : undefined;
    if (added) setSelected(added.key);
    keysRef.current = new Set(pages.map((p) => p.key));
  }, [pages]);
  const page = pages.find((p) => p.key === selected) ?? pages[0];

  // A different paper: start unzoomed and upright.
  useEffect(() => { setZoom(0); setTurn(0); }, [page?.key]);

  // Load every paper once, the one shown first, then the others one at a time
  // (a weak device or line isn't asked for thirty at once); freed on close.
  const requested = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      Object.values(urlsRef.current).forEach((u) => URL.revokeObjectURL(u));
    };
  }, []);
  useEffect(() => {
    const fetchOne = async (p: SheetPage) => {
      if (requested.current.has(p.key)) return;
      requested.current.add(p.key);
      try {
        const blob = await p.load();
        const small = await preview(blob);
        if (!alive.current) { URL.revokeObjectURL(small); return; }
        setFiles((f) => ({ ...f, [p.key]: blob }));
        setUrls((u) => ({ ...u, [p.key]: small }));
      } catch {
        if (alive.current) setFailed((f) => ({ ...f, [p.key]: true }));
      }
    };
    void (async () => {
      const first = pages.find((p) => p.key === selected) ?? pages[0];
      if (first) await fetchOne(first);
      for (const p of pages) { if (!alive.current) return; await fetchOne(p); }
    })();
    // "selected" only decides which comes first.
  }, [pages, selected]);

  // The big view: unpacked only for the paper shown.
  const file = page ? files[page.key] : undefined;
  const [url, setUrl] = useState<string | undefined>();
  useEffect(() => {
    if (!file) { setUrl(undefined); return; }
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  const scale = ZOOMS[zoom];

  // Turned: redraw the photo the new way round (so zoom and scrolling stay simple).
  const [shown, setShown] = useState<string | undefined>();
  useEffect(() => {
    if (!url || turn === 0) { setShown(url); return; }
    let cancelled = false;
    let made: string | null = null;
    const img = new Image();
    img.onload = () => {
      const side = turn % 2 === 1;
      const canvas = document.createElement("canvas");
      canvas.width = side ? img.naturalHeight : img.naturalWidth;
      canvas.height = side ? img.naturalWidth : img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((turn * Math.PI) / 2);
      ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
      canvas.toBlob((b) => {
        if (!b || cancelled) return;
        made = URL.createObjectURL(b);
        setShown(made);
      }, "image/jpeg", 0.92);
    };
    img.src = url;
    return () => { cancelled = true; if (made) URL.revokeObjectURL(made); };
  }, [url, turn]);

  const counts = KIND_ORDER.map((k) => [k, pages.filter((p) => p.kind === k).length] as const);
  const summary = counts.filter(([, n]) => n > 0).map(([k, n]) => (k === "sheet" ? KIND_GROUP[k] : `${KIND_GROUP[k]} ${n}`)).join(" · ");
  const editable = !readOnly && page?.photoId != null;
  const iconBtn = "flex size-7 items-center justify-center rounded-lg text-foreground-icon-secondary transition-colors hover:bg-fill-2 hover:text-foreground-icon-primary disabled:opacity-40 disabled:hover:bg-transparent";

  return (
    <div className="flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-2xl border border-separator-border bg-background-primary-default shadow-[0_10px_40px_rgba(0,0,0,0.12)]">
      <div className="flex items-start justify-between gap-3 border-b border-separator-border px-4 py-3">
        <div className="min-w-0">
          <p className="text-body-semibold text-text-primary">Trip papers</p>
          <p className="truncate text-caption-1-regular text-text-tertiary">
            {pages.length === 0 ? "No photos yet." : summary}
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close the trip papers"
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-foreground-icon-tertiary hover:bg-fill-2 hover:text-foreground-icon-primary">
          <X className="size-4" />
        </button>
      </div>

      {/* Previews, grouped by type. */}
      {pages.length > 1 && (
        <div className="custom-scrollbar flex gap-3 overflow-x-auto border-b border-separator-border px-3 py-2" role="tablist" aria-label="Papers">
          {KIND_ORDER.map((k) => {
            const group = pages.filter((p) => p.kind === k);
            if (group.length === 0) return null;
            return (
              <div key={k} className="flex shrink-0 flex-col gap-1">
                <p className="text-caption-2-semibold text-text-tertiary">{KIND_GROUP[k]}</p>
                <div className="flex gap-1.5">
                  {group.map((p) => (
                    <button key={p.key} type="button" role="tab" aria-selected={p.key === page?.key} aria-label={p.label}
                      title={p.label} onClick={() => setSelected(p.key)}
                      className={cn("relative h-14 w-10 shrink-0 overflow-hidden rounded-md bg-fill-2 ring-offset-1 ring-offset-background-primary-default transition",
                        p.key === page?.key ? "ring-2 ring-accent-border" : "ring-1 ring-separator-border hover:ring-border-button-hover")}>
                      {urls[p.key] && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={urls[p.key]} alt="" className="h-full w-full object-cover" />
                      )}
                      {p.fromDriver && (
                        <span className="absolute bottom-0.5 right-0.5 flex size-4 items-center justify-center rounded bg-background-primary-default">
                          <PhoneIcon className="size-3 text-foreground-icon-secondary" />
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* The photo: scroll to move around when zoomed. */}
      <div className="custom-scrollbar relative min-h-[320px] flex-1 overflow-auto bg-fill-1">
        {loading && pages.length === 0 ? (
          <div className="flex h-full min-h-[320px] items-center justify-center"><Loader className="size-6 animate-spin text-foreground-icon-tertiary" /></div>
        ) : !page ? (
          <div className="flex h-full min-h-[320px] flex-col items-center justify-center gap-3 px-6 text-center">
            <PhotoIcon className="size-8 text-foreground-icon-quaternary" />
            <p className="text-caption-1-regular text-text-tertiary">
              {onSnap && !readOnly ? "Photograph the trip sheet and bills, and they show here beside the form." : "No trip papers were photographed for this trip."}
            </p>
            {onSnap && !readOnly && (
              <button type="button" onClick={onSnap}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3 text-caption-1-medium text-on-solid hover:bg-accent-solid-hover">
                <CameraIcon className="size-4" /> Snap To Fill
              </button>
            )}
          </div>
        ) : failed[page.key] ? (
          <p className="px-6 py-10 text-center text-caption-1-regular text-text-tertiary">This photo couldn&apos;t be loaded.</p>
        ) : !shown ? (
          <div className="flex h-full min-h-[320px] items-center justify-center"><Loader className="size-6 animate-spin text-foreground-icon-tertiary" /></div>
        ) : (
          <div className="p-2" style={{ width: `${scale * 100}%` }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={shown} alt={page.label} draggable={false} className="w-full rounded-md shadow-sm" />
          </div>
        )}
      </div>

      {page && (
        <div className="flex flex-col gap-2 border-t border-separator-border px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div className="flex items-center gap-0.5">
              <button type="button" className={iconBtn} disabled={zoom === 0} onClick={() => setZoom((z) => z - 1)} aria-label="Zoom out" title="Zoom out">
                <ZoomOut className="size-4" />
              </button>
              <span className="w-10 text-center text-caption-1-medium text-text-secondary">{Math.round(scale * 100)}%</span>
              <button type="button" className={iconBtn} disabled={zoom === ZOOMS.length - 1} onClick={() => setZoom((z) => z + 1)} aria-label="Zoom in" title="Zoom in">
                <ZoomIn className="size-4" />
              </button>
              <button type="button" className={iconBtn} onClick={() => setTurn((t) => (t + 1) % 4)} aria-label="Turn the photo" title="Turn the photo">
                <RotateIcon className="size-4" />
              </button>
              <button type="button" className={iconBtn} onClick={() => onFullScreen(page)} aria-label="Open full screen" title="Open full screen">
                <FullIcon className="size-4" />
              </button>
            </div>
            <div className="flex items-center gap-1">
              {editable && onEdit && page.editFrom && (
                <button type="button" onClick={() => onEdit(page)} title="Move the corners of the cut, or turn the photo"
                  className="flex h-7 items-center gap-1 rounded-lg px-2 text-caption-1-medium text-text-secondary hover:bg-fill-2 hover:text-text-primary">
                  <EditIcon className="size-4" /> Edit
                </button>
              )}
              {editable && onRemove && (
                <button type="button" onClick={() => onRemove(page)}
                  className="flex h-7 items-center gap-1 rounded-lg px-2 text-caption-1-medium text-danger-text hover:bg-danger-surface">
                  <Trash className="size-4" /> Remove
                </button>
              )}
              {!readOnly && onSnap && (
                <button type="button" onClick={onSnap}
                  className="flex h-7 items-center gap-1 rounded-lg px-2 text-caption-1-medium text-accent-text hover:bg-accent-surface">
                  <CameraIcon className="size-4" /> Add
                </button>
              )}
            </div>
          </div>
          {editable && onChangeKind ? (
            // Picked the wrong type when taking it: change it here.
            <div className="flex items-center gap-2">
              <span className="text-caption-1-regular text-text-tertiary">Type</span>
              <div className="flex flex-1 gap-1 rounded-lg bg-fill-1 p-0.5" role="radiogroup" aria-label="Type of paper">
                {KIND_ORDER.map((k) => (
                  <button key={k} type="button" role="radio" aria-checked={page.kind === k}
                    onClick={() => page.kind !== k && onChangeKind(page, k)}
                    className={cn("h-6 flex-1 rounded-md text-caption-1-medium transition-colors",
                      page.kind === k ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary")}>
                    {k === "sheet" ? "Trip Sheet" : k === "diesel" ? "Diesel" : "Other"}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <p className="text-caption-1-medium text-text-secondary">{page.fromDriver ? "Trip Sheet from the driver app" : KIND_NAME[page.kind]}</p>
          )}
          <p className="text-caption-1-regular text-text-tertiary">{page.note}</p>
        </div>
      )}
    </div>
  );
}

/** "Taken by Name · date" for an office photo. */
export function sheetPhotoNote(takenBy: string | null, takenAt: string | null): string {
  return [takenBy ? `Taken by ${takenBy}` : "Taken in the office", takenAt ? formatDateTime(takenAt) : ""].filter(Boolean).join(" · ");
}

/** A trip's papers for the panel: the office photos (Snap To Fill) and the
 *  driver's Trip Sheet photo from the app, loaded while `open`. */
export function useTripPapers(open: boolean, tripDbId: string | undefined) {
  const [papers, setPapers] = useState<TripPaper[]>([]);
  const [driver, setDriver] = useState<{ name: string | null; at: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open || !tripDbId || !/^\d+$/.test(tripDbId)) { setPapers([]); setDriver(null); return; }
    let live = true;
    setLoading(true);
    Promise.all([
      tripsApi.papers(tripDbId).catch(() => [] as TripPaper[]),
      tripsApi.driverEnd(tripDbId).catch(() => null),
    ]).then(([rows, end]) => {
      if (!live) return;
      setPapers(rows);
      setDriver(end?.has_sheet ? { name: end.driver_name, at: end.taken_at } : null);
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [open, tripDbId]);

  const pages = useMemo<SheetPage[]>(() => {
    if (!tripDbId) return [];
    const seen: Record<TripPaperKind, number> = { sheet: 0, diesel: 0, other: 0 };
    const office = papers.map((p) => {
      seen[p.kind] += 1;
      return {
        key: `paper-${p.id}${p.editedAt ? `-${p.editedAt}` : ""}`, kind: p.kind, photoId: p.id,
        label: `${KIND_NAME[p.kind]} ${seen[p.kind]}`,
        note: sheetPhotoNote(p.takenBy, p.takenAt) + (p.editedAt ? ` · Edited by ${p.editedBy ?? "someone"}, ${formatDateTime(p.editedAt)}` : ""),
        load: () => tripsApi.paper(tripDbId, p.id, p.editedAt),
        editFrom: async () => {
          // Kept in the database but gone from the disk: edit the photo as it is.
          const full = p.hasOriginal ? await tripsApi.paperOriginal(tripDbId, p.id).catch(() => null) : null;
          return full ? { blob: full, corners: p.corners } : { blob: await tripsApi.paper(tripDbId, p.id, p.editedAt), corners: null };
        },
      };
    });
    const fromApp: SheetPage[] = driver ? [{
      key: `driver-${driver.at ?? ""}`, kind: "sheet", fromDriver: true, label: "Trip Sheet from the driver app",
      note: [`Sent by ${driver.name ?? "the driver"} from the app`, driver.at ? formatDateTime(driver.at) : ""].filter(Boolean).join(" · "),
      load: () => tripsApi.driverEndSheet(tripDbId),
    }] : [];
    return orderPages([...office, ...fromApp]);
  }, [papers, driver, tripDbId]);

  return { papers, setPapers, pages, loading };
}
