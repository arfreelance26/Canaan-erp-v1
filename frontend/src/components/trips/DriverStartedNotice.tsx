"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { RiSmartphoneLine as Phone, RiCloseLine as Close, RiArrowRightLine as ArrowRight } from "@remixicon/react";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import { formatDateTime } from "@/lib/format-date";

/** How long a trip the driver started stays in the notice. */
const SHOW_FOR_MS = 24 * 60 * 60 * 1000;
const SHOWN = 5;

/** Started: shown on Assign Trips. Completed: shown on Current Trips (2026-12-15). */
const KINDS = {
  started: {
    status: "Started",
    at: (t: Trip) => t.driverStartedAt,
    seenKey: "assign-trips:driver-started-seen",
    one: "A driver started a trip from the driver app",
    many: (n: number) => `Drivers started ${n} trips from the driver app`,
    verb: "started",
    href: "/trips/current",
    link: "See them in Current Trips",
  },
  completed: {
    status: "Completed",
    at: (t: Trip) => t.driverCompletedAt,
    seenKey: "current-trips:driver-completed-seen",
    one: "A driver completed a trip from the driver app",
    many: (n: number) => `Drivers completed ${n} trips from the driver app`,
    verb: "completed",
    href: "/trips/completed",
    link: "See them in Completed Trips",
  },
} as const;

function startedMs(value: string): number {
  // The server sends UTC without a zone ("2026-12-15T04:46:49").
  return new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`).getTime();
}

function readSeen(key: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/**
 * A small information box for trips a driver started (Assign Trips) or
 * completed (Current Trips) from the driver app in the last 24 hours. Such a
 * trip has already left that page's table and moved on, so this is where the
 * office learns about it. Close hides the ones shown, on this computer; no
 * bell alert (user's choice, 2026-12-15).
 */
export function DriverStartedNotice({ trips, drivers, kind = "started" }: { trips: Trip[]; drivers: Driver[]; kind?: keyof typeof KINDS }) {
  const k = KINDS[kind];
  const [seen, setSeen] = useState<Set<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setSeen(readSeen(k.seenKey));
    // Keep the 24-hour window moving while the page stays open.
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [k.seenKey]);

  const recent = useMemo(() => {
    const names = new Map(drivers.map((d) => [d.driverId, d.name]));
    return trips
      .map((t) => ({ t, when: k.at(t) }))
      .filter(({ t, when }) => t.status === k.status && when && now - startedMs(when) < SHOW_FOR_MS)
      .filter(({ t, when }) => !seen.has(`${t.id}:${when}`))
      .map(({ t, when }) => ({ trip: t, when: when!, at: startedMs(when!), driver: t.driverName ?? names.get(t.driverId) ?? "The driver" }))
      .sort((a, b) => b.at - a.at);
  }, [trips, drivers, seen, now, k]);

  if (recent.length === 0) return null;

  const close = () => {
    const next = new Set(seen);
    for (const r of recent) next.add(`${r.trip.id}:${r.when}`);
    // Only keep recent keys, so the list never grows without end.
    const keep = [...next].filter((key) => trips.some((t) => `${t.id}:${k.at(t)}` === key));
    try {
      localStorage.setItem(k.seenKey, JSON.stringify(keep));
    } catch {
      /* private mode: hidden until the page reloads */
    }
    setSeen(next);
  };

  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-xl border border-accent-border bg-accent-surface px-4 py-3"
    >
      <Phone className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-body-medium text-accent-text-strong">
          {recent.length === 1 ? k.one : k.many(recent.length)}
        </p>
        <ul className="mt-1 space-y-0.5">
          {recent.slice(0, SHOWN).map(({ trip, driver, when }) => (
            <li key={trip.id} className="text-caption-1-regular text-text-secondary">
              <span className="text-text-primary">{driver}</span> {k.verb}{" "}
              <span className="text-text-primary">{trip.tripId}</span> ({trip.origin} → {trip.destination}) ·{" "}
              {formatDateTime(when)}
            </li>
          ))}
          {recent.length > SHOWN && (
            <li className="text-caption-1-regular text-text-tertiary">+{recent.length - SHOWN} more</li>
          )}
        </ul>
        <Link
          href={k.href}
          className="mt-1.5 inline-flex items-center gap-1 text-caption-1-semibold text-accent-text hover:underline"
        >
          {k.link} <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </Link>
      </div>
      <button
        type="button"
        onClick={close}
        aria-label="Close this notice"
        title="Close"
        className="rounded-md p-1 text-text-secondary transition duration-300 hover:bg-accent-surface-strong hover:text-accent-text"
      >
        <Close className="h-4 w-4" />
      </button>
    </div>
  );
}
