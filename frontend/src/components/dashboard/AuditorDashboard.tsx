"use client";

/** The Auditor's dashboard: the audit backlog at a glance. Trips are verified
 *  or flagged on Driver Record / Vehicle Record; this page says what's waiting
 *  and what to re-check first. */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  RiHourglassLine as Hourglass, RiArrowGoBackLine as Returned, RiFlagLine as Flag,
  RiShieldCheckLine as ShieldCheck, RiArrowRightLine as ArrowRight, RiCheckLine as Check,
  RiErrorWarningLine as AlertCircle, RiUserLine as DriverIcon, RiTruckLine as TruckIcon,
} from "@remixicon/react";
import { tripsApi, type AuditVerifiedTrip, type PendingAuditTrip } from "@/lib/api";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { FleetStatusPanel } from "./FleetStatusPanel";
import { DashboardHero } from "@/components/dashboard/DashboardHero";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate } from "@/lib/format-date";
import { plural } from "@/lib/plural";
import type { Trip } from "@/types/trip";

const QUICK_LINKS = [
  { label: "Driver Record", href: "/resources/driver-record", icon: DriverIcon },
  { label: "Vehicle Record", href: "/resources/vehicle-record", icon: TruckIcon },
];

const todayIst = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const daysSince = (date: string | null | undefined) =>
  date ? Math.max(0, Math.floor((Date.parse(todayIst()) - Date.parse(date.slice(0, 10))) / 86400000)) : null;

function ListCard({ tour, icon: Icon, title, count, tone, loading, emptyText, children }: {
  tour: string; icon: React.ElementType; title: string; count: number; tone: "danger" | "warn";
  loading: boolean; emptyText: string; children: React.ReactNode;
}) {
  const chip = tone === "danger" ? "bg-danger-surface text-danger-text" : "bg-warning-surface text-warning-text";
  return (
    <div data-tour={tour} className="flex flex-col overflow-hidden rounded-2xl border border-separator-border bg-background-primary-default shadow-sm">
      <div className="flex items-center gap-2.5 border-b border-separator-border px-5 py-3.5">
        <Icon className="h-4 w-4 text-text-tertiary" />
        <h3 className="text-body-semibold text-text-primary">{title}</h3>
        {!loading && count > 0 && <span className={`rounded-full px-2 py-0.5 text-caption-2-semibold tabular-nums ${chip}`}>{count}</span>}
      </div>
      <div className="flex-1 px-5 py-2">
        {loading ? (
          <div className="space-y-3 py-2">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-8 w-full" />)}</div>
        ) : count === 0 ? (
          <p className="flex items-center gap-2 py-5 text-sm text-text-secondary"><Check className="h-4 w-4 text-success-text" /> {emptyText}</p>
        ) : (
          <ul className="custom-scrollbar max-h-80 divide-y divide-separator-border overflow-y-auto pr-1">{children}</ul>
        )}
      </div>
    </div>
  );
}

export function AuditorDashboard() {
  const [pending, setPending] = useState<PendingAuditTrip[]>([]);
  const [verified, setVerified] = useState<AuditVerifiedTrip[]>([]);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    // allSettled: one failed list keeps its last data, the rest still show.
    Promise.allSettled([tripsApi.listPendingAudit(), tripsApi.listAuditVerified(), tripsApi.list()])
      .then(([p, v, t]) => {
        if (p.status === "fulfilled") setPending(p.value);
        if (v.status === "fulfilled") setVerified(v.value);
        if (t.status === "fulfilled") setTrips(t.value);
      })
      .finally(() => setLoading(false));
  }, [refreshKey]);
  useWebSocketEvent("trip_updated", () => setRefreshKey((k) => k + 1));

  // Flagged: "under review" = the team is fixing it; "returned" = fixed, back for the Auditor's decision.
  const returned = useMemo(() => trips.filter((t) => t.flaggedForRecheck && t.recheckReturned), [trips]);
  const underReview = useMemo(() => trips.filter((t) => t.flaggedForRecheck && !t.recheckReturned).length, [trips]);
  const waitingOldest = useMemo(() =>
    [...pending].sort((a, b) => (a.scheduledDate ?? "").localeCompare(b.scheduledDate ?? "")), [pending]);
  const thisMonth = todayIst().slice(0, 7);
  const verifiedThisMonth = useMemo(() =>
    verified.filter((v) => new Date(v.verifiedAt).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).startsWith(thisMonth)).length,
  [verified, thisMonth]);

  const dash = (n: number) => (loading ? "—" : String(n));

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <DashboardHero
        role="Auditor"
        description={loading ? "Loading the audit backlog…" : `${plural(pending.length, "trip")} waiting for audit · ${returned.length} returned to you`}
        actions={!loading && returned.length > 0 && (
          <div className="flex items-center gap-2 rounded-xl border border-danger-border bg-danger-surface px-3 py-2">
            <AlertCircle className="h-4 w-4 text-danger-text" />
            <span className="text-caption-1-semibold text-danger-text">{plural(returned.length, "trip")} to re-check</span>
          </div>
        )}
      />

      <FleetStatusPanel
        segments={[
          { key: "waiting", kind: "count", label: "Waiting for audit", icon: Hourglass, value: dash(pending.length), tone: pending.length ? "warn" : "good", caption: "Verified by Accounts" },
          { key: "returned", kind: "count", label: "Returned to you", icon: Returned, value: dash(returned.length), tone: returned.length ? "warn" : "neutral", caption: "Fixed, to re-check" },
          { key: "under-review", kind: "count", label: "Under review", icon: Flag, value: dash(underReview), caption: "Flagged, being fixed" },
          { key: "verified-month", kind: "count", label: "Verified this month", icon: ShieldCheck, value: dash(verifiedThisMonth), tone: "good", caption: loading ? "" : `${verified.length} in all` },
        ]}
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ListCard tour="auditor-returned" icon={Returned} title="Returned to you" count={returned.length} tone="danger" loading={loading} emptyText="Nothing to re-check">
          {returned.map((t) => (
            <li key={t.id} className="flex items-center gap-4 py-2.5">
              <p className="w-24 shrink-0 text-body-semibold tabular-nums text-text-primary">{t.tripId}</p>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs text-text-secondary">{t.origin} → {t.destination}</p>
                {t.flaggedRemark && <p className="truncate text-xs text-text-tertiary" title={t.flaggedRemark}>Flagged: &ldquo;{t.flaggedRemark}&rdquo;</p>}
              </div>
              <p className="shrink-0 text-caption-1-medium tabular-nums text-text-tertiary">{t.truckRegistration || t.vehicleId}</p>
            </li>
          ))}
        </ListCard>
        <ListCard tour="auditor-waiting" icon={Hourglass} title="Waiting longest" count={pending.length} tone="warn" loading={loading} emptyText="Nothing waiting for audit">
          {waitingOldest.slice(0, 10).map((t) => {
            const d = daysSince(t.scheduledDate);
            return (
              <li key={t.tripDbId} className="flex items-center gap-4 py-2.5">
                <p className="w-24 shrink-0 text-body-semibold tabular-nums text-text-primary">{t.tripId}</p>
                <p className="min-w-0 flex-1 truncate text-xs text-text-secondary">{t.truckRegistration || t.vehicleId || "—"} · {t.driverName || "—"}</p>
                <p className={`shrink-0 text-caption-1-medium tabular-nums ${d != null && d > 30 ? "text-danger-text" : d != null && d > 7 ? "text-warning-text" : "text-text-tertiary"}`}>
                  {t.scheduledDate ? `${formatDate(t.scheduledDate)}${d != null ? ` · ${d}d` : ""}` : "—"}
                </p>
              </li>
            );
          })}
        </ListCard>
      </div>

      <div>
        <h2 data-tour="quick-access" className="mb-3 text-body-semibold text-text-tertiary">Quick Access</h2>
        <div className="flex flex-wrap gap-3">
          {QUICK_LINKS.map(({ label, href, icon: Icon }) => (
            <Link key={href} href={href} className="flex items-center gap-2 rounded-xl border border-separator-border bg-background-primary-default px-4 py-3 text-caption-1-semibold text-text-primary transition hover:border-accent-border hover:shadow-md">
              <Icon className="h-4 w-4 text-text-tertiary" /> {label} <ArrowRight className="h-3.5 w-3.5 text-text-tertiary" />
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}
