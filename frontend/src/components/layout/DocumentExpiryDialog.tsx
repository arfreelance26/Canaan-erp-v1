"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  RiAlarmWarningLine as Expired,
  RiArrowRightUpLine as OpenIcon,
  RiCalendarScheduleLine as Later,
  RiFileShield2Line as DocIcon,
  RiIdCardLine as LicenceIcon,
  RiTimerFlashLine as Soon,
  RiTruckLine as TruckIcon,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { useAuth } from "@/context/AuthContext";
import { documentExpiryApi, type ExpiringDocument } from "@/lib/api";
import { notify } from "@/lib/feedback";
import { canOpenPage } from "@/lib/nav-config";
import { formatDate, todayIst } from "@/lib/format-date";
import { cn } from "@/lib/utils";

/**
 * Daily "Documents Expiring" pop-up (2026-12-09). Once a day, after attendance
 * is marked (Admin: first visit to the Dashboard), for everyone who can open
 * the Compliance & Renewals page (2026-12-10: today Admin and Accounts), so
 * the pop-up follows that page's access. Truck documents and driving licences inside the client's
 * windows (Local Permit 60 days, FC / Insurance / National Permit 10, PUC 7,
 * the rest 30) or already expired. Closing it is remembered on the server
 * for the day, so a refresh or another device doesn't show it again.
 * Clicking the Dashboard's truck (DashboardHero) opens it again any time.
 */

/** Who gets it: whoever can open Compliance & Renewals (backend
 *  notifications.EXPIRY_POPUP_ROLES mirrors this). */
export const canSeeDocumentExpiry = (role: string | null | undefined) =>
  canOpenPage(role, "/maintenance/compliance");

const OPEN_EVENT = "canaan:document-expiry-open";
/** Opens the pop-up again with a fresh list (the Dashboard truck). */
export const openDocumentExpiry = () => window.dispatchEvent(new Event(OPEN_EVENT));

// One request shared by the truck's badge and the daily pop-up when the
// Dashboard opens (both ask at once); the truck's click always asks afresh.
let shared: { at: number; p: ReturnType<typeof documentExpiryApi.get> } | null = null;
function loadDocs(fresh = false) {
  if (fresh || !shared || Date.now() - shared.at > 15_000) {
    const p = documentExpiryApi.get();
    shared = { at: Date.now(), p };
    p.catch(() => { shared = null; });
  }
  return shared.p;
}

/** How many documents are expiring or expired now (the truck's badge); null while unknown. */
export function useExpiringDocumentCount(enabled: boolean): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    loadDocs().then((r) => alive && setCount(r.items.length)).catch(() => undefined);
    return () => { alive = false; };
  }, [enabled]);
  return count;
}

type Tone = "danger" | "orange" | "warning";
const toneOf = (d: number): Tone => (d < 0 ? "danger" : d <= 7 ? "orange" : "warning");

const CHIP: Record<Tone, string> = {
  danger: "border-danger-border bg-danger-surface text-danger-text",
  orange: "border-orange-border bg-orange-surface text-orange-text",
  warning: "border-warning-border bg-warning-surface text-warning-text",
};
const BAR: Record<Tone, string> = { danger: "bg-danger-solid", orange: "bg-orange-solid", warning: "bg-warning-solid" };

function whenText(d: number): string {
  if (d < -1) return `Expired ${-d} days ago`;
  if (d === -1) return "Expired yesterday";
  if (d === 0) return "Expires today";
  if (d === 1) return "Expires tomorrow";
  return `${d} days left`;
}

function greeting(): string {
  const h = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hour12: false, timeZone: "Asia/Kolkata" }).format(new Date()));
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

export function DocumentExpiryDialog({ enabled }: { enabled: boolean }) {
  const { user } = useAuth();
  const [items, setItems] = useState<ExpiringDocument[]>([]);
  const [open, setOpen] = useState(false);
  // Asked once per day per tab: the server decides whether it was closed already.
  const askedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !user) return;
    const day = todayIst();
    if (askedFor.current === day) return;
    askedFor.current = day;
    loadDocs()
      .then((r) => {
        if (!r.show || r.items.length === 0) return;
        setItems(r.items);
        setOpen(true);
      })
      .catch(() => { /* not shown: never block the dashboard over this */ });
  }, [enabled, user]);

  // Opened again from the Dashboard truck: always a fresh list.
  useEffect(() => {
    if (!user || !canSeeDocumentExpiry(user.softwareDesignation)) return;
    const onOpen = () => {
      loadDocs(true)
        .then((r) => {
          if (r.items.length === 0) {
            notify.success("No documents expiring", { description: "Every truck document and driving licence is in date." });
            return;
          }
          setItems(r.items);
          setOpen(true);
        })
        .catch(() => notify.error("Couldn't load the expiring documents. Please try again."));
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, [user]);

  function close() {
    setOpen(false);
    void documentExpiryApi.seen().catch(() => undefined);
  }

  const counts = useMemo(() => ({
    expired: items.filter((i) => i.daysLeft < 0).length,
    week: items.filter((i) => i.daysLeft >= 0 && i.daysLeft <= 7).length,
    later: items.filter((i) => i.daysLeft > 7).length,
  }), [items]);

  // Trucks with their documents, most urgent truck first (items come soonest first).
  const trucks = useMemo(() => {
    const by = new Map<string, ExpiringDocument[]>();
    for (const i of items.filter((x) => x.group === "truck")) by.set(i.entity, [...(by.get(i.entity) ?? []), i]);
    return Array.from(by.entries());
  }, [items]);
  const licences = items.filter((i) => i.group === "driver");
  const firstName = (user?.name ?? "").trim().split(/\s+/)[0] ?? "";

  return (
    <Dialog open={open} onClose={close} title="Documents expiring soon" className="sm:max-w-3xl">
      <div className="flex flex-col gap-5">
        {/* Greeting */}
        <div className="rounded-2xl border border-accent-border bg-accent-surface px-5 py-4">
          <p className="text-title-3-semibold text-accent-text-strong">
            {greeting()}{firstName ? `, ${firstName}` : ""}
          </p>
          <p className="mt-0.5 text-sm text-accent-text">
            {items.length} document{items.length === 1 ? " needs" : "s need"} renewing · {formatDate(todayIst())}
          </p>
        </div>

        {/* Counts */}
        <div className="grid grid-cols-3 gap-3">
          {([
            { label: "Expired", n: counts.expired, tone: "danger", Icon: Expired },
            { label: "Within 7 days", n: counts.week, tone: "orange", Icon: Soon },
            { label: "Coming up", n: counts.later, tone: "warning", Icon: Later },
          ] as const).map(({ label, n, tone, Icon }) => (
            <div key={label} className={cn("flex items-center gap-3 rounded-xl border px-4 py-3", CHIP[tone])}>
              <Icon className="size-5 shrink-0" aria-hidden />
              <div>
                <p className="text-title-2-semibold tabular-nums leading-none">{n}</p>
                <p className="mt-1 text-caption-1-semibold">{label}</p>
              </div>
            </div>
          ))}
        </div>

        {/* Trucks */}
        {trucks.length > 0 && (
          <section className="flex flex-col gap-3">
            <h3 className="text-caption-1-semibold uppercase tracking-wide text-text-tertiary">Trucks · {trucks.length}</h3>
            {trucks.map(([reg, docs]) => (
              <div key={reg} className="overflow-hidden rounded-xl border border-separator-border bg-background-primary-default shadow-xs">
                <div className="flex items-center gap-2.5 border-b border-separator-border bg-fill-1 px-4 py-2.5">
                  <span className="flex size-8 items-center justify-center rounded-lg bg-background-primary-default text-text-secondary shadow-xs">
                    <TruckIcon className="size-4" aria-hidden />
                  </span>
                  <span className="text-body-semibold text-text-primary">{reg}</span>
                  {docs[0].truckCode && <span className="text-caption-1-regular text-text-tertiary">{docs[0].truckCode}</span>}
                  <span className="ml-auto text-caption-1-regular text-text-tertiary">{docs.length} document{docs.length === 1 ? "" : "s"}</span>
                </div>
                <ul className="divide-y divide-separator-border">
                  {docs.map((d) => <DocRow key={d.kind} doc={d} role={user?.softwareDesignation} onOpen={close} Icon={DocIcon} />)}
                </ul>
              </div>
            ))}
          </section>
        )}

        {/* Driving licences */}
        {licences.length > 0 && (
          <section className="flex flex-col gap-3">
            <h3 className="text-caption-1-semibold uppercase tracking-wide text-text-tertiary">Driving licences · {licences.length}</h3>
            <ul className="divide-y divide-separator-border overflow-hidden rounded-xl border border-separator-border bg-background-primary-default shadow-xs">
              {licences.map((d) => <DocRow key={`${d.entity}-${d.dueDate}`} doc={d} role={user?.softwareDesignation} onOpen={close} Icon={LicenceIcon} title={d.entity} />)}
            </ul>
          </section>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-separator-border pt-4">
          <p className="text-xs text-text-tertiary">These also stay in the bell until they&apos;re renewed.</p>
          <button type="button" onClick={close}
            className="btn-interactive rounded-lg bg-accent-solid px-5 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover">
            Got it, go to dashboard
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function DocRow({ doc, role, onOpen, Icon, title }: {
  doc: ExpiringDocument; role: string | null | undefined; onOpen: () => void; Icon: typeof DocIcon; title?: string;
}) {
  const tone = toneOf(doc.daysLeft);
  return (
    <li className="relative flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3 pl-5 pr-4">
      <span className={cn("absolute inset-y-2 left-0 w-1 rounded-r-full", BAR[tone])} aria-hidden />
      <Icon className="size-4 shrink-0 text-text-tertiary" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body-medium text-text-primary">{title ?? doc.label}</p>
        <p className="text-xs text-text-tertiary">
          {title ? `${doc.label} · ` : ""}{doc.daysLeft < 0 ? "Expired on" : "Expires on"} <span className="tabular-nums">{formatDate(doc.dueDate)}</span>
        </p>
      </div>
      <span className={cn("rounded-full border px-2.5 py-0.5 text-caption-1-semibold tabular-nums", CHIP[tone])}>{whenText(doc.daysLeft)}</span>
      {/* Open only to a page this person can see (e.g. Accounts can't open Drivers). */}
      {canOpenPage(role, doc.href) && <Link href={doc.href} onClick={onOpen}
        className="flex items-center gap-1 rounded-lg border border-separator-border px-2.5 py-1 text-caption-1-semibold text-text-secondary transition-colors hover:border-accent-border-strong hover:bg-accent-surface hover:text-accent-text">
        Open <OpenIcon className="size-3.5" aria-hidden />
      </Link>}
    </li>
  );
}
