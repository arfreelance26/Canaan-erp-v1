"use client";

import { useEffect, useState } from "react";
import { RiCheckLine, RiSparklingLine } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { aiFillApi } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { cx } from "@/utils/cx";
import type { AiSheet, AiSheetKey } from "@/types/ai-fill";
import type { DieselEntry, TripSheetData } from "@/types/trip-sheet";
import { Notes } from "./Notes";
import { PhotoPicker } from "./PhotoPicker";

export type SheetFill = { values: Partial<Record<AiSheetKey | "remarks", string>>; diesel: DieselEntry[] };

const blank = (v: string | undefined) => !v?.trim() || Number(v) === 0;
const sameFill = (a: DieselEntry, b: DieselEntry) =>
  (!!a.driverFillId && a.driverFillId === b.driverFillId) || (Number(a.litres) > 0 && Number(a.litres) === Number(b.litres) && a.odometer === b.odometer);

/**
 * Trip Sheet: photos of the paper → its figures, each beside what is already in
 * the form. Only sure figures for empty boxes are ticked to begin with; nothing
 * goes into the form until "Fill the form", and nothing is saved here.
 */
export function SheetReader({ tripId, form, hasDriverPhotos, given = null, onFill }: {
  tripId: string;
  form: TripSheetData;
  /** The driver sent a photo of the sheet, or diesel bills, from the app. */
  hasDriverPhotos: boolean;
  /** Figures given to the assistant in its chat: shown on the same list. */
  given?: AiSheet | null;
  onFill: (fill: SheetFill) => void;
}) {
  const [enabled, setEnabled] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [withDriver, setWithDriver] = useState(true);
  const [busy, setBusy] = useState(false);
  const [read, setRead] = useState<AiSheet | null>(given);
  /** null until a tick is changed: what is sure and still empty in the form. */
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [rightTrip, setRightTrip] = useState(false);
  const [filled, setFilled] = useState(false);

  useEffect(() => { aiFillApi.status().then((s) => setEnabled(s.enabled)).catch(() => {}); }, []);
  if (!enabled) return null;

  const useDriver = hasDriverPhotos && withDriver;
  const ticked = picked ?? new Set(read ? [
    ...read.fields.filter((f) => f.sure && f.value !== null && blank(form[f.key])).map((f) => f.key),
    ...read.diesel.flatMap((d, i) => (d.sure && !form.dieselEntries.some((e) => sameFill(e, d)) ? [`diesel-${i}`] : [])),
    // Remarks read off a photo are ticked by hand; those given in the chat were meant for the sheet.
    ...(read === given && !read.pictures && read.remarks && !form.remarks?.trim() ? ["remarks"] : []),
  ] : []);
  const mismatch = !!read && (read.wrongTrip || read.notSureOfTrip);

  async function generate() {
    setBusy(true);
    setFilled(false);
    try {
      const r = await aiFillApi.readSheet(tripId, files, useDriver);
      setRead(r);
      setRightTrip(false);
      setPicked(null);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't read this trip sheet.");
    } finally {
      setBusy(false);
    }
  }

  function fill() {
    if (!read) return;
    onFill({
      values: {
        ...Object.fromEntries(read.fields.filter((f) => ticked.has(f.key) && f.value !== null).map((f) => [f.key, f.value])),
        ...(ticked.has("remarks") && read.remarks ? { remarks: read.remarks } : {}),
      },
      diesel: read.diesel.filter((_, i) => ticked.has(`diesel-${i}`)).map(({ sure: _sure, note: _note, ...entry }) => entry),
    });
    setPicked(ticked);
    setFilled(true);
  }

  const toggle = (key: string) => {
    const next = new Set(ticked);
    if (!next.delete(key)) next.add(key);
    setPicked(next);
  };

  return (
    <section aria-label="Upload trip sheet" className="flex flex-col gap-4 rounded-2xl border border-border-button-default p-4">
      <div>
        <p className="text-headline-medium text-text-primary">Upload trip sheet</p>
        <p className="text-body-2-regular text-text-secondary">Add the photos of the paper and its bills. The figures are read for you to check.</p>
      </div>
      <PhotoPicker files={files} onChange={setFiles} disabled={busy} />
      {hasDriverPhotos && (
        <label className="flex items-center gap-2 text-body-regular text-text-primary">
          <input type="checkbox" checked={withDriver} disabled={busy} onChange={(e) => setWithDriver(e.target.checked)} className="size-4 accent-accent-600" />
          Read the photos the driver sent from the app too
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button leadingIcon={RiSparklingLine} disabled={busy || (files.length === 0 && !useDriver)} onClick={generate}>{busy ? "Reading…" : read && read !== given ? "Generate again" : "Generate"}</Button>
        {busy && <p role="status" className="text-body-2-regular text-text-secondary">Reading the photos… this takes up to a minute.</p>}
      </div>

      {read && !busy && (
        <>
          {read === given && <p className="text-body-medium text-text-primary">From the chat. Check these, then fill the form.</p>}
          {mismatch && (
            <div className={cx("flex flex-col gap-2 rounded-xl border px-4 py-3", read.wrongTrip ? "border-danger-border bg-danger-surface" : "border-warning-border bg-warning-surface")}>
              <p className={cx("text-body-medium", read.wrongTrip ? "text-danger-text" : "text-warning-text")}>
                {read.wrongTrip ? "This looks like another trip's sheet" : "The truck and container couldn't be read, so check this is the right trip's sheet"}
              </p>
              {read.sameTrip.filter((s) => s.status === "differs").map((s) => (
                <p key={s.key} className="text-body-2-regular text-text-primary">{s.label}: the paper says {s.paper}, this trip has {s.trip}.</p>
              ))}
              <label className="flex items-center gap-2 text-body-regular text-text-primary">
                <input type="checkbox" checked={rightTrip} onChange={(e) => setRightTrip(e.target.checked)} className="size-4 accent-accent-600" />
                I checked the paper: it is this trip&apos;s
              </label>
            </div>
          )}
          <Notes tone="warning" title="Couldn't be read clearly" items={read.unclear} />
          {read.total && !read.total.agrees && (
            <Notes tone="warning" title="The totals don't agree" items={[`The paper's total is ₹${read.total.paper}; the expenses read add up to ₹${read.total.read}. A line may be missed or misread.`]} />
          )}
          <div className="divide-y divide-separator-border rounded-xl border border-border-button-default">
            {read.fields.map((f) => (
              <Row key={f.key} label={f.label} value={f.value} said={f.said} note={f.note} now={blank(form[f.key]) || form[f.key] === f.value ? null : form[f.key]}
                ticked={ticked.has(f.key)} onToggle={() => toggle(f.key)} />
            ))}
            {read.diesel.map((d, i) => (
              <Row key={i} label="Diesel" value={[d.litres && `${d.litres} L`, d.totalCost && `₹${d.totalCost}`, d.odometer && `${d.odometer} km`].filter(Boolean).join(", ")}
                said={[d.date, d.fuelStation].filter(Boolean).join(", ") || null} disabled={!d.litres}
                note={form.dieselEntries.some((e) => sameFill(e, d)) ? "Already in the form." : d.note}
                now={null} ticked={ticked.has(`diesel-${i}`)} onToggle={() => toggle(`diesel-${i}`)} />
            ))}
            {read.remarks && (
              <Row label="Remarks" value={read.remarks} said={null} note={null} now={form.remarks?.trim() || null} ticked={ticked.has("remarks")} onToggle={() => toggle("remarks")} />
            )}
            {read.fields.length === 0 && read.diesel.length === 0 && <p className="px-4 py-3 text-body-regular text-text-secondary">No figures were found in these photos.</p>}
          </div>
          <Notes tone="info" title="What each photo is" items={read.documents.map((d) => `${d.picture}. ${d.what}${d.used ? "" : " (no figure used)"}`)} />
          <Notes tone="info" title="Also on the paper, not filled in" items={read.otherLines.map((o) => `${o.label}${o.amount ? `: ₹${o.amount}` : ""}`)} />
          <div className="flex flex-wrap items-center justify-end gap-3">
            {filled && <p role="status" className="me-auto text-body-2-regular text-success-text">Filled in below. Check it against the paper, then save the sheet as usual.</p>}
            <Button leadingIcon={RiCheckLine} disabled={ticked.size === 0 || (mismatch && !rightTrip)} onClick={fill}>Fill the form</Button>
          </div>
        </>
      )}
    </section>
  );
}

function Row({ label, value, said, note, now, ticked, disabled, onToggle }: {
  label: string; value: string | null; said: string | null; note: string | null;
  /** What the form has now, when it is something else. */
  now: string | null; ticked: boolean; disabled?: boolean; onToggle: () => void;
}) {
  const off = disabled || !value;
  return (
    <label className={cx("grid grid-cols-[auto_1fr_auto] items-start gap-3 px-4 py-2.5", off ? "opacity-70" : "cursor-pointer")}>
      <input type="checkbox" checked={ticked && !off} disabled={off} onChange={onToggle} className="mt-1 size-4 accent-accent-600" />
      <span className="min-w-0">
        <span className="block text-body-medium text-text-primary">{label}</span>
        {said && said !== value && <span className="block break-words text-body-2-regular text-text-secondary">Paper: “{said}”</span>}
        {note && <span className="block text-body-2-regular text-warning-text">{note}</span>}
        {now && <span className="block text-body-2-regular text-warning-text">The form has {now}. Tick to replace it.</span>}
      </span>
      <span className="max-w-60 break-words text-end font-mono text-body-medium text-text-primary">{value ?? "Can't read"}</span>
    </label>
  );
}
