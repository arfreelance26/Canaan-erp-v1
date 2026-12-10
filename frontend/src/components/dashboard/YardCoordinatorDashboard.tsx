"use client";

/** Yard Coordinator = Yard Supervisor + Maintenance (lib/roles.ts). One page
 *  with the most important work from both sides, no switching: the counts on
 *  top, Yard work on the left, Maintenance work on the right. */

import { useEffect, useMemo, useState, type ElementType, type ReactNode } from "react";
import Link from "next/link";
import {
  RiFileList3Line as ClipboardList, RiHourglassLine as Hourglass, RiCloseCircleLine as Rejected,
  RiToolsLine as Wrench, RiRefreshLine as Retread, RiFileShieldLine as FileShield,
  RiArrowGoBackLine as SentBack, RiCalendarScheduleLine as Scheduled, RiArrowRightLine as ArrowRight,
  RiCheckLine as Check, RiErrorWarningLine as AlertCircle,
} from "@remixicon/react";
import { maintenanceRequestsApi, trucksApi, tripsApi, tyreApi, type SentBackSet } from "@/lib/api";
import { useNotifications } from "@/context/NotificationContext";
import { useComplianceAlerts } from "@/hooks/useComplianceAlerts";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { CurrentTripsCard } from "./CurrentTripsCard";
import { FleetStatusPanel } from "./FleetStatusPanel";
import { DashboardHero } from "@/components/dashboard/DashboardHero";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { formatDate } from "@/lib/format-date";
import { plural } from "@/lib/plural";
import type { Trip } from "@/types/trip";
import type { Truck } from "@/types/truck";
import type { MaintenanceRequest } from "@/types/maintenance-request";
import { awaitingCollection } from "@/lib/trip-stage";

const QUICK_LINKS = [
  { label: "Sheet Collection", href: "/trips/sheet-collection", icon: ClipboardList },
  { label: "Pending Audit", href: "/trips/pending-audit", icon: Hourglass },
  { label: "Maintenance History", href: "/maintenance/history", icon: Wrench },
  { label: "Retread Queue", href: "/maintenance/retread-queue", icon: Retread },
  { label: "Compliance & Renewals", href: "/maintenance/compliance", icon: FileShield },
];

const todayIst = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const daysSince = (date: string | null | undefined) =>
  date ? Math.max(0, Math.floor((Date.parse(todayIst()) - Date.parse(date.slice(0, 10))) / 86400000)) : null;

function WorkCard({ icon: Icon, title, count, tone, href, linkLabel, loading, emptyText, children }: {
  icon: ElementType; title: string; count: number; tone: "warn" | "danger" | "accent";
  href: string; linkLabel: string; loading: boolean; emptyText: string; children: ReactNode;
}) {
  const chip = tone === "danger" ? "bg-danger-surface text-danger-text" : tone === "warn" ? "bg-warning-surface text-warning-text" : "bg-accent-surface text-accent-text";
  return (
    <div className="flex flex-col overflow-hidden rounded-2xl border border-separator-border bg-background-primary-default shadow-sm">
      <div className="flex items-center justify-between gap-3 border-b border-separator-border px-5 py-3.5">
        <div className="flex items-center gap-2.5">
          <Icon className="h-4 w-4 text-text-tertiary" />
          <h3 className="text-body-semibold text-text-primary">{title}</h3>
          {!loading && count > 0 && (
            <span className={`rounded-full px-2 py-0.5 text-caption-2-semibold tabular-nums ${chip}`}>{count}</span>
          )}
        </div>
        <Link href={href} className="flex items-center gap-1 text-caption-1-semibold text-accent-text transition-colors hover:text-accent-text-strong">
          {linkLabel} <ArrowRight className="h-3.5 w-3.5" />
        </Link>
      </div>
      <div className="flex-1 px-5 py-2">
        {loading ? (
          <div className="space-y-3 py-2">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-8 w-full" />)}</div>
        ) : count === 0 ? (
          <p className="flex items-center gap-2 py-5 text-sm text-text-secondary">
            <Check className="h-4 w-4 text-success-text" /> {emptyText}
          </p>
        ) : (
          <ul className="custom-scrollbar max-h-64 divide-y divide-separator-border overflow-y-auto pr-1">{children}</ul>
        )}
      </div>
    </div>
  );
}

function Row({ main, sub, right, rightTone }: { main: string; sub: string; right: string; rightTone?: "warn" | "danger" }) {
  return (
    <li className="flex items-center gap-4 py-2.5">
      <p className="w-24 shrink-0 truncate text-body-semibold tabular-nums text-text-primary">{main}</p>
      <p className="min-w-0 flex-1 truncate text-xs text-text-secondary">{sub}</p>
      <p className={`shrink-0 text-caption-1-medium tabular-nums ${rightTone === "danger" ? "text-danger-text" : rightTone === "warn" ? "text-warning-text" : "text-text-tertiary"}`}>{right}</p>
    </li>
  );
}

const waitTone = (d: number | null) => (d === null ? undefined : d > 30 ? "danger" : d > 7 ? "warn" : undefined);
const waitText = (d: number | null) => (d === null ? "—" : d === 0 ? "today" : `${d}d waiting`);

export function YardCoordinatorDashboard() {
  const [trips, setTrips] = useState<Trip[]>([]);
  const [auditCount, setAuditCount] = useState(0);
  const [scheduled, setScheduled] = useState<MaintenanceRequest[]>([]);
  const [sentBack, setSentBack] = useState<SentBackSet[]>([]);
  const [retreadCount, setRetreadCount] = useState(0);
  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const { maintenanceAlerts } = useNotifications();
  const { expiredCount, expiringSoonCount } = useComplianceAlerts(trucks);

  useEffect(() => {
    // allSettled: one failed list must not blank the rest; it keeps its last data.
    Promise.allSettled([
      tripsApi.list(),
      tripsApi.listPendingAudit(),
      maintenanceRequestsApi.scheduled(),
      maintenanceRequestsApi.sentBack(),
      tyreApi.listRetreadQueue(),
      trucksApi.list(),
    ]).then(([t, a, s, b, r, k]) => {
      if (t.status === "fulfilled") setTrips(t.value);
      if (a.status === "fulfilled") setAuditCount(a.value.length);
      if (s.status === "fulfilled") setScheduled(s.value);
      if (b.status === "fulfilled") setSentBack(b.value);
      if (r.status === "fulfilled") setRetreadCount(r.value.length);
      if (k.status === "fulfilled") setTrucks(k.value);
    }).finally(() => setLoading(false));
  }, [refreshKey]);

  const refresh = () => setRefreshKey((k) => k + 1);
  useWebSocketEvent("trip_updated", refresh);
  useWebSocketEvent("trip_closed", refresh);
  useWebSocketEvent("sheet_collected", refresh);
  useWebSocketEvent("sheet_unmarked", refresh);
  useWebSocketEvent("maintenance_updated", refresh);
  useWebSocketEvent("tyre_updated", refresh);
  useWebSocketEvent("truck_updated", refresh);

  // Same rule as Sheet Collection: closed trips whose sheet isn't in yet, oldest first.
  const awaiting = useMemo(() =>
    trips
      .filter((t) => (t as Trip & { hasClosure?: boolean }).hasClosure === true && awaitingCollection(t))
      .sort((a, b) => (a.scheduledDate ?? "").localeCompare(b.scheduledDate ?? "")),
  [trips]);
  const rejected = useMemo(() => trips.filter((t) => t.tripSheetRejected), [trips]);
  const serviceDue = useMemo(() =>
    // Service reminders only; the 6 PM daily-note reminder lives in the bell.
    maintenanceAlerts.filter((a) => a.kind !== "note" && a.kind !== "fuel").sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "due" ? -1 : 1)),
  [maintenanceAlerts]);
  const scheduledOldestFirst = useMemo(() =>
    [...scheduled].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")),
  [scheduled]);

  const urgent = rejected.length + sentBack.length + expiredCount;
  const dash = (n: number) => (loading ? "—" : String(n));

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <DashboardHero
        role="Yard Coordinator"
        description={
          loading
            ? "Loading yard and maintenance work…"
            : `${plural(awaiting.length, "sheet")} to collect · ${plural(auditCount, "trip")} to audit · ${plural(serviceDue.length, "service")} due`
        }
        actions={
          !loading && urgent > 0 && (
            <div className="flex items-center gap-2 rounded-xl border border-danger-border bg-danger-surface px-3 py-2">
              <AlertCircle className="h-4 w-4 text-danger-text" />
              <span className="text-caption-1-semibold text-danger-text">{plural(urgent, "item")} need fixing first</span>
            </div>
          )
        }
      />

      <CurrentTripsCard />

      <Separator />

      <div>
        <FleetStatusPanel
          segments={[
            { key: "to-collect", kind: "count", label: "Sheets to collect", icon: ClipboardList, value: dash(awaiting.length), tone: awaiting.length ? "warn" : "neutral", caption: "Closed trips" },
            { key: "to-audit", kind: "count", label: "Trips to audit", icon: Hourglass, value: dash(auditCount), tone: auditCount ? "warn" : "neutral", caption: "Pending Audit" },
            { key: "service-due", kind: "count", label: "Service due", icon: Wrench, value: dash(serviceDue.length), tone: serviceDue.length ? "warn" : "neutral", caption: "Due or due soon" },
            { key: "retread", kind: "count", label: "Retread queue", icon: Retread, value: dash(retreadCount), caption: "Tyres waiting" },
            { key: "documents", kind: "count", label: "Documents", icon: FileShield, value: dash(expiredCount + expiringSoonCount), tone: expiredCount ? "warn" : "neutral", caption: loading ? "" : `${expiredCount} expired · ${expiringSoonCount} expiring` },
          ]}
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Yard work */}
        <div className="flex flex-col gap-4" data-tour="yc-yard">
          <h2 className="text-body-semibold text-text-tertiary">Yard work</h2>
          <WorkCard icon={Rejected} title="Rejected sheets to fix" count={rejected.length} tone="danger" href="/trips/sheet-collection" linkLabel="Sheet Collection" loading={loading} emptyText="No rejected sheets">
            {rejected.map((t) => (
              <Row key={t.id} main={t.tripId} sub={`${t.origin} → ${t.destination}${t.tripSheetRejectedBy ? ` · by ${t.tripSheetRejectedBy}` : ""}`} right={t.tripSheetRejectedAt ? formatDate(t.tripSheetRejectedAt) : "—"} rightTone="danger" />
            ))}
          </WorkCard>
          <WorkCard icon={ClipboardList} title="Sheets awaiting collection" count={awaiting.length} tone="warn" href="/trips/sheet-collection" linkLabel="View all" loading={loading} emptyText="All sheets collected">
            {awaiting.slice(0, 8).map((t) => {
              const d = daysSince(t.scheduledDate);
              return <Row key={t.id} main={t.tripId} sub={`${t.origin} → ${t.destination}`} right={waitText(d)} rightTone={waitTone(d)} />;
            })}
          </WorkCard>
        </div>

        {/* Maintenance work */}
        <div className="flex flex-col gap-4" data-tour="yc-maintenance">
          <h2 className="text-body-semibold text-text-tertiary">Maintenance work</h2>
          <WorkCard icon={SentBack} title="In-trip repairs sent back" count={sentBack.length} tone="danger" href="/maintenance/in-trip?tab=rejected" linkLabel="In Trip Maintenance" loading={loading} emptyText="Nothing sent back">
            {sentBack.map((s) => (
              <Row key={s.tripId} main={s.tripCode} sub={`${s.registrationNumber || s.truckId} · ${s.reason}`} right={plural(s.repairCount, "repair")} rightTone="danger" />
            ))}
          </WorkCard>
          <WorkCard icon={Wrench} title="Service due" count={serviceDue.length} tone="warn" href="/maintenance/history" linkLabel="Maintenance History" loading={loading} emptyText="No service due">
            {serviceDue.map((a) => (
              <Row key={a.serverId} main={a.registration} sub={a.maintenanceType} right={a.kind === "due" ? "Due now" : `at ${a.remindAt.toLocaleString("en-IN")} km`} rightTone={a.kind === "due" ? "danger" : "warn"} />
            ))}
          </WorkCard>
          <WorkCard icon={Scheduled} title="Scheduled jobs waiting for costs" count={scheduled.length} tone="accent" href="/maintenance/history" linkLabel="Maintenance History" loading={loading} emptyText="No scheduled jobs">
            {scheduledOldestFirst.slice(0, 8).map((r) => {
              const d = daysSince(r.date);
              return <Row key={r.id} main={r.registrationNumber || r.truckIdStr} sub={r.maintenanceType || r.repairType} right={waitText(d)} rightTone={waitTone(d)} />;
            })}
          </WorkCard>
        </div>
      </div>

      <div>
        <h2 data-tour="quick-access" className="mb-3 text-body-semibold text-text-tertiary">Quick Access</h2>
        <div className="flex flex-wrap gap-3">
          {QUICK_LINKS.map(({ label, href, icon: Icon }) => (
            <Link key={href} href={href} className="flex items-center gap-2 rounded-xl border border-separator-border bg-background-primary-default px-4 py-3 text-caption-1-semibold text-text-primary transition hover:border-accent-border hover:shadow-md">
              <Icon className="h-4 w-4 text-text-tertiary" /> {label}
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}
