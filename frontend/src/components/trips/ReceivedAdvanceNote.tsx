"use client";

import { RiErrorWarningLine as Warning, RiCheckboxCircleLine as Check } from "@remixicon/react";
import { formatRupees } from "@/lib/compliance-docs";

const same = (a: number, b: number) => Math.round(a) === Math.round(b);

/** True when the driver's "Received Advance" (driver app, Start Trip) is not the
 *  office's Driver Advance. An empty Driver Advance counts as ₹0. */
export function receivedAdvanceDiffers(received: number | null | undefined, driverAdvance: string | number | null | undefined) {
  if (received == null) return false;
  const office = Number(driverAdvance || 0);
  return Number.isFinite(office) && !same(office, received);
}

/** The advance the driver says he received: typed on Start Trip and confirmed
 *  again on Complete Trip in the driver app. Red with a warning icon when the
 *  amounts don't all agree with the Driver Advance (user, 2026-12-20). */
export function ReceivedAdvanceNote({
  received,
  endAdvance,
  driverAdvance,
  className = "",
}: {
  received: number | null | undefined;
  endAdvance?: number | null;
  driverAdvance: string | number | null | undefined;
  className?: string;
}) {
  if (received == null && endAdvance == null) return null;
  const office = Number(driverAdvance || 0);
  const startDiffers = receivedAdvanceDiffers(received, driverAdvance);
  const endDiffers = endAdvance != null && (received != null ? !same(endAdvance, received) : !same(endAdvance, office));
  const differs = startDiffers || endDiffers;
  const parts = [
    received != null ? `Driver received ${formatRupees(received)}` : null,
    endAdvance != null ? `${received != null ? "" : "Driver confirmed "}${formatRupees(endAdvance)} at the end` : null,
  ].filter(Boolean).join(" · ");
  return (
    <span
      className={`inline-flex flex-wrap items-center gap-1 text-caption-2-regular ${differs ? "text-danger-text" : "text-text-tertiary"} ${className}`}
      title={differs
        ? "The amounts the driver typed in the driver app (Start Trip, Complete Trip) don't all match the Driver Advance"
        : "Typed by the driver in the driver app (Start Trip, Complete Trip)"}
    >
      {differs && <Warning size={12} aria-hidden />}
      {parts}
      {differs && <> · Driver Advance is {formatRupees(office)}</>}
    </span>
  );
}

/** Close Trip: "Advance Reported by Driver (₹)" — read-only, what the driver
 *  typed in the app (the Complete Trip amount when there is one). Compared with
 *  Driver Advance + Additional Driver Advance, live as the office types: extra
 *  cash given on the way goes in Additional Driver Advance (user, 2026-12-20). */
export function DriverReportedAdvance({
  received,
  endAdvance,
  driverAdvance,
  additionalAdvance,
  inputClassName,
}: {
  received: number | null | undefined;
  endAdvance: number | null | undefined;
  driverAdvance: string | number | null | undefined;
  additionalAdvance: string | number | null | undefined;
  inputClassName: string;
}) {
  const reported = endAdvance ?? received;
  if (reported == null) return null;
  const office = Number(driverAdvance || 0) + Number(additionalAdvance || 0);
  const matches = Number.isFinite(office) && same(office, reported);
  const both = received != null && endAdvance != null;
  return (
    <>
      <input readOnly disabled value={reported.toFixed(2)} className={inputClassName} />
      {both && (
        <span className="mt-1 text-caption-2-regular text-text-tertiary">
          At start {formatRupees(received)} · At end {formatRupees(endAdvance)}
        </span>
      )}
      {matches ? (
        <span className="mt-1 inline-flex items-center gap-1 text-caption-2-regular text-success-text">
          <Check size={12} aria-hidden /> Matches the advances here
        </span>
      ) : (
        <span className="mt-1 inline-flex items-center gap-1 text-caption-2-regular text-danger-text">
          <Warning size={12} aria-hidden />
          Driver reported {formatRupees(reported)} · Advances here total {formatRupees(office)}
        </span>
      )}
    </>
  );
}
