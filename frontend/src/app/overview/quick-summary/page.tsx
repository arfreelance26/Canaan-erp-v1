"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  RiFlashlightLine as Flash, RiRefreshLine as Refresh, RiLoader4Line as Loader, RiRouteLine as RouteIcon,
  RiFileList3Line as SheetIcon, RiReceiptLine as ReceiptIcon, RiGasStationLine as FuelIcon, RiToolsLine as WrenchIcon,
  RiRecordCircleLine as TyreIcon, RiGroupLine as PeopleIcon, RiCheckboxCircleLine as ApprovalIcon,
  RiShieldCheckLine as AuditIcon, RiFileShieldLine as DocIcon, RiTruckLine as TruckIcon, RiComputerLine as TeamIcon,
  RiArrowUpLine as Up, RiArrowDownLine as Down, RiSubtractLine as Same, RiZzzLine as Zzz, RiPulseLine as Pulse,
  RiArrowRightSLine as Chevron, RiErrorWarningLine as Warn, RiCalendarEventLine as CalendarIcon,
  type RemixiconComponentType,
} from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { hasRole } from "@/lib/roles";
import { quickSummaryApi, type QuickSummary, type QuickSummaryDepartment, type QuickSummaryRow } from "@/lib/api";
import { Button } from "@/components/base/buttons/button";
import { AnimatedNumber } from "@/components/ui/AnimatedNumber";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { showError } from "@/lib/feedback";
import { setLiveRefresh } from "@/lib/live-refresh";
import { setVisibleInterval } from "@/lib/visible-interval";
import { screenName } from "@/lib/screen-names";
import { cn } from "@/lib/utils";

/** Admin only: the sidebar hides it from other roles, and this guard sends
 *  anyone else who opens the link back to the dashboard. */
const ALLOWED_ROLES = ["Admin"];
/** Worked out live on the server (about a second), so not on every save: once a minute, and Refresh. */
const REFRESH_MS = 60_000;

const DEPT: Record<string, { icon: RemixiconComponentType; tone: string }> = {
  trips: { icon: RouteIcon, tone: "bg-accent-surface text-accent-text" },
  sheets: { icon: SheetIcon, tone: "bg-teal-surface text-teal-text" },
  accounts: { icon: ReceiptIcon, tone: "bg-success-surface text-success-text" },
  fuel: { icon: FuelIcon, tone: "bg-orange-surface text-orange-text" },
  maintenance: { icon: WrenchIcon, tone: "bg-warning-surface text-warning-text" },
  tyres: { icon: TyreIcon, tone: "bg-fill-2 text-text-secondary" },
  people: { icon: PeopleIcon, tone: "bg-purple-surface text-purple-text" },
  approvals: { icon: ApprovalIcon, tone: "bg-success-surface text-success-text" },
  audit: { icon: AuditIcon, tone: "bg-purple-surface text-purple-text" },
  documents: { icon: DocIcon, tone: "bg-danger-surface text-danger-text" },
  records: { icon: TruckIcon, tone: "bg-accent-surface text-accent-text" },
  team: { icon: TeamIcon, tone: "bg-gold-surface text-gold-text" },
};

// ---------------------------------------------------------------------------
// Time words
// ---------------------------------------------------------------------------

const clock = (d: Date) => d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true });
const dayMonth = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
const fullDate = (d: Date) => d.toLocaleString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true });

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** "just now", "12 min ago", "3 h ago", "Yesterday, 4:30 PM", "3 days ago", "12 Nov". */
function ago(iso: string, now: number): string {
  const d = new Date(iso);
  const mins = Math.max(0, Math.round((now - d.getTime()) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const days = Math.round((startOfDay(new Date(now)) - startOfDay(d)) / 86_400_000);
  if (days === 0) return `${Math.floor(mins / 60)} h ago`;
  if (days === 1) return `Yesterday, ${clock(d)}`;
  if (days < 7) return `${days} days ago`;
  return dayMonth(d) + (d.getFullYear() !== new Date(now).getFullYear() ? ` ${d.getFullYear()}` : "");
}

/** A plain date still to come: "today", "tomorrow", "in 5 days", "3 days overdue". */
function until(day: string, now: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const days = Math.round((new Date(y, m - 1, d).getTime() - startOfDay(new Date(now))) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days > 1) return `in ${days} days`;
  return `${-days} day${days === -1 ? "" : "s"} overdue`;
}

function plainDate(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

function usualGap(hours: number): string {
  if (hours < 48) return `${hours} hours`;
  const days = Math.round(hours / 24);
  return days % 7 === 0 ? `${days / 7} week${days === 7 ? "" : "s"}` : `${days} days`;
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

export default function QuickSummaryPage() {
  const { user } = useAuth();
  const router = useRouter();
  const isAllowed = !user || hasRole(user.softwareDesignation, ALLOWED_ROLES);
  const [data, setData] = useState<QuickSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const busy = useRef(false);

  useEffect(() => {
    if (!isAllowed) router.replace("/");
  }, [isAllowed, router]);

  const load = useCallback(async (manual = false) => {
    if (busy.current) return;
    busy.current = true;
    if (manual) setLoading(true);
    try {
      setData(await quickSummaryApi.get());
      setNow(Date.now());
    } catch (err) {
      if (manual) showError(err instanceof Error ? err.message : "Couldn't load the Quick Summary.");
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isAllowed || !user) return;
    void load(true);
    const stopData = setLiveRefresh(() => void load(), REFRESH_MS, { gapMs: 10_000 });
    // "12 min ago" keeps moving between loads.
    const stopClock = setVisibleInterval(() => setNow(Date.now()), 30_000);
    return () => {
      stopData();
      stopClock();
    };
  }, [isAllowed, user, load]);

  if (!isAllowed) return null;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div data-tour="quick-summary-header" className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <Flash className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Quick Summary</h1>
            <p className="mt-0.5 text-sm text-text-secondary">The company at a glance</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {data && (
            <span className="text-caption-1-regular text-text-tertiary" title={fullDate(new Date(data.built_at))}>
              Updated {ago(data.built_at, now)}
            </span>
          )}
          <Button variant="secondary" onClick={() => void load(true)} disabled={loading} leadingIcon={loading ? Loader : Refresh}>
            Refresh
          </Button>
        </div>
      </div>

      {!data ? (
        <PageSkeleton hasButton={false} cards cardCount={6} />
      ) : (
        <>
          <PulseCard data={data} now={now} />
          <TodayStrip data={data} />
          {data.quiet.length > 0 && <QuietBanner data={data} now={now} />}
          <div data-tour="quick-summary-departments" className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3">
            {data.departments.map((d) => (
              <DepartmentCard key={d.key} d={d} now={now} />
            ))}
          </div>
          <p className="text-caption-1-regular text-text-tertiary">
            Everything here is read live from each department&apos;s own records. A line marked <strong className="font-semibold">Quiet</strong> hasn&apos;t
            happened for longer than it usually goes (Sundays not counted). Times are shown in your device&apos;s clock.
          </p>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Right now
// ---------------------------------------------------------------------------

function Meter({ label, value, total, href }: { label: string; value: number; total: number; href: string }) {
  const pct = total > 0 ? Math.min(100, Math.round((value / total) * 100)) : 0;
  return (
    <Link href={href} className="group flex flex-col gap-2 rounded-xl p-3 transition hover:bg-fill-2">
      <span className="text-caption-1-medium text-text-secondary">{label}</span>
      <span className="text-title-2-semibold tabular-nums text-text-primary">
        <AnimatedNumber value={value} />
        <span className="text-body-regular text-text-tertiary"> of {total.toLocaleString("en-IN")}</span>
      </span>
      <span className="h-1.5 w-full overflow-hidden rounded-full bg-fill-2">
        <span className="block h-full rounded-full bg-accent-solid transition-[width] duration-700" style={{ width: `${pct}%` }} />
      </span>
    </Link>
  );
}

function PulseCard({ data, now }: { data: QuickSummary; now: number }) {
  const { last, online, trucks, staff, drivers } = data.pulse;
  const active = online.filter((p) => p.status === "active").length;
  return (
    <section data-tour="quick-summary-pulse" className="grid grid-cols-1 gap-4 rounded-2xl border border-separator-border bg-background-primary-default p-5 shadow-sm lg:grid-cols-[1.2fr_2fr]">
      <div className="flex flex-col gap-3 rounded-xl bg-accent-surface p-4">
        <span className="flex items-center gap-2 text-caption-1-semibold text-accent-text">
          <Pulse className="h-4 w-4" /> Last activity anywhere
        </span>
        {last ? (
          <>
            <span className="text-title-1-semibold tracking-tight text-text-primary" title={fullDate(new Date(last.at))}>{ago(last.at, now)}</span>
            <span className="text-body-regular text-text-secondary">
              <strong className="font-semibold text-text-primary">{last.by}</strong>
              {last.role ? ` (${last.role})` : ""}: {last.work.toLowerCase()}
              {last.record ? <> · <span className="font-medium text-text-primary">{last.record}</span></> : null}
            </span>
          </>
        ) : (
          <span className="text-body-regular text-text-secondary">No work has been recorded yet.</span>
        )}
      </div>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-3">
          <Meter label="Trucks on the road" value={trucks.on_road} total={trucks.total} href="/trips/current" />
          <Meter label="Staff present today" value={staff.present} total={staff.total} href="/attendance/staff" />
          <Meter label="Drivers at work today" value={drivers.at_work} total={drivers.total} href="/attendance/drivers" />
        </div>
        <div className="flex flex-col gap-2 border-t border-separator-border px-3 pt-3">
          <span className="text-caption-1-medium text-text-secondary">
            Online now: {online.length === 0 ? "nobody" : `${online.length} (${active} active)`}
          </span>
          {online.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {online.map((p, i) => (
                <span key={`${p.name}-${i}`} className="flex items-center gap-2 rounded-full border border-separator-border bg-background-secondary-default py-1 pl-2 pr-3 text-caption-1-regular text-text-secondary"
                  title={p.last_at ? `Last seen ${ago(p.last_at, now)}` : undefined}>
                  <span className={cn("h-2 w-2 shrink-0 rounded-full", p.status === "active" ? "bg-success-solid" : "bg-warning-solid")} />
                  <span className="font-medium text-text-primary">{p.name}</span>
                  {p.screen && <span className="text-text-tertiary">on {screenName(p.screen)}</span>}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Today so far
// ---------------------------------------------------------------------------

function TodayStrip({ data }: { data: QuickSummary }) {
  return (
    <section data-tour="quick-summary-today" className="flex flex-col gap-3">
      <h2 className="text-headline-semibold text-text-primary">Today so far</h2>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-8">
        {data.today_counts.map((c) => {
          const diff = c.today - c.yesterday;
          const Icon = diff > 0 ? Up : diff < 0 ? Down : Same;
          return (
            <Link key={c.key} href={c.href}
              className="flex flex-col gap-1 rounded-2xl border border-separator-border bg-background-primary-default p-4 shadow-sm transition hover:shadow-md">
              <span className="text-caption-1-medium text-text-secondary">{c.label}</span>
              <span className="text-title-1-semibold tabular-nums text-text-primary"><AnimatedNumber value={c.today} /></span>
              <span className={cn("flex items-center gap-1 text-caption-2-regular",
                diff > 0 ? "text-success-text" : diff < 0 ? "text-warning-text" : "text-text-tertiary")}
                title="Yesterday, up to the same time of day">
                <Icon className="h-3.5 w-3.5 shrink-0" />
                {c.yesterday} yesterday by now
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Gone quiet
// ---------------------------------------------------------------------------

function QuietBanner({ data, now }: { data: QuickSummary; now: number }) {
  return (
    <section data-tour="quick-summary-quiet" className="flex flex-col gap-3 rounded-2xl border border-warning-border bg-warning-surface p-4">
      <span className="flex items-center gap-2 text-body-semibold text-warning-text-strong">
        <Zzz className="h-4 w-4" /> Gone quiet ({data.quiet.length})
      </span>
      <div className="flex flex-wrap gap-2">
        {data.quiet.map((q, i) => {
          const body = (
            <>
              <span className="font-semibold text-text-primary">{q.department}</span>
              <span className="text-text-secondary">{q.label.replace(/^Last /, "").replace(/^./, (c) => c.toUpperCase())}</span>
              {q.at && <span className="text-warning-text">{ago(q.at, now)}</span>}
            </>
          );
          const cls = "flex items-center gap-1.5 rounded-full border border-warning-border bg-background-primary-default px-3 py-1 text-caption-1-regular";
          return q.href ? <Link key={i} href={q.href} className={cn(cls, "transition hover:shadow-sm")}>{body}</Link> : <span key={i} className={cls}>{body}</span>;
        })}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------

function StatusPill({ d, now }: { d: QuickSummaryDepartment; now: number }) {
  if (d.error) return <span className="rounded-full bg-danger-surface px-2.5 py-0.5 text-caption-2-semibold text-danger-text">Couldn&apos;t load</span>;
  if (!d.last_at) return <span className="rounded-full bg-fill-2 px-2.5 py-0.5 text-caption-2-semibold text-text-tertiary">No activity yet</span>;
  return (
    <span className={cn("flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-caption-2-semibold",
      d.quiet ? "bg-warning-surface text-warning-text" : "bg-success-surface text-success-text")}
      title={fullDate(new Date(d.last_at))}>
      <span className={cn("h-1.5 w-1.5 rounded-full", d.quiet ? "bg-warning-solid" : "bg-success-solid")} />
      {d.quiet ? "Quiet" : "Active"} · {ago(d.last_at, now)}
    </span>
  );
}

function Row({ r, now }: { r: QuickSummaryRow; now: number }) {
  const when = r.at ? (r.date_only ? (r.upcoming ? until(r.at, now) : plainDate(r.at)) : ago(r.at, now)) : null;
  const exact = r.at ? (r.date_only ? plainDate(r.at) : fullDate(new Date(r.at))) : undefined;
  const overdue = r.upcoming && r.at && when?.includes("overdue");
  const inner = (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="flex items-center gap-1.5 text-caption-1-medium text-text-tertiary">
          {r.upcoming && <CalendarIcon className="h-3.5 w-3.5 shrink-0" />}
          {r.label}
        </span>
        {when && (
          <span title={exact}
            className={cn("shrink-0 text-caption-1-semibold tabular-nums",
              r.quiet || overdue ? "text-warning-text" : r.upcoming ? "text-accent-text" : "text-text-secondary")}>
            {when}
          </span>
        )}
      </div>
      {r.empty ? (
        <span className="text-body-regular text-text-tertiary">Nothing recorded yet</span>
      ) : (
        <>
          <span className="truncate text-body-regular text-text-primary">
            {r.record && <span className="font-semibold">{r.record}</span>}
            {r.record && r.text ? <span className="text-text-tertiary"> · </span> : null}
            {r.text && <span className="text-text-secondary">{r.text}</span>}
          </span>
          {(r.by || r.quiet) && (
            <span className="flex flex-wrap items-center gap-x-2 text-caption-2-regular text-text-tertiary">
              {r.by && <span>by {r.by}</span>}
              {r.quiet && r.quiet_hours && (
                <span className="flex items-center gap-1 text-warning-text" title="Longer than it usually goes, Sundays not counted">
                  <Warn className="h-3 w-3" /> Quiet: usually within {usualGap(r.quiet_hours)}
                </span>
              )}
            </span>
          )}
        </>
      )}
    </div>
  );
  const cls = "flex items-center gap-2 rounded-xl px-3 py-2.5";
  return r.href ? (
    <Link href={r.href} className={cn(cls, "group transition hover:bg-fill-2")}>
      {inner}
      <Chevron className="h-4 w-4 shrink-0 text-text-tertiary opacity-0 transition group-hover:opacity-100" />
    </Link>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

function DepartmentCard({ d, now }: { d: QuickSummaryDepartment; now: number }) {
  const style = DEPT[d.key] ?? DEPT.records;
  const Icon = style.icon;
  return (
    <section className={cn("flex flex-col rounded-2xl border bg-background-primary-default shadow-sm",
      d.quiet ? "border-warning-border" : "border-separator-border")}>
      <header className="flex items-center justify-between gap-3 px-4 pb-2 pt-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-xl", style.tone)}>
            <Icon className="h-[18px] w-[18px]" />
          </span>
          {d.href ? (
            <Link href={d.href} className="truncate text-body-semibold text-text-primary hover:underline">{d.title}</Link>
          ) : (
            <span className="truncate text-body-semibold text-text-primary">{d.title}</span>
          )}
        </div>
        <StatusPill d={d} now={now} />
      </header>
      <div className="flex flex-col px-1">
        {d.rows.map((r) => <Row key={r.label} r={r} now={now} />)}
      </div>
      {d.now.length > 0 && (
        <footer className="mt-auto grid grid-cols-2 gap-px overflow-hidden rounded-b-2xl border-t border-separator-border bg-separator-border">
          {d.now.map((s) => {
            const body = (
              <>
                <span className="text-caption-2-regular text-text-tertiary">{s.label}</span>
                <span className={cn("text-headline-semibold tabular-nums",
                  s.tone === "danger" ? "text-danger-text" : s.tone === "warn" ? "text-warning-text" : "text-text-primary")}>
                  <AnimatedNumber value={s.value} />
                </span>
                {s.hint && <span className="truncate text-caption-2-regular text-text-tertiary">{s.hint}</span>}
              </>
            );
            const cls = "flex min-w-0 flex-col gap-0.5 bg-background-primary-default px-4 py-3";
            return s.href ? (
              <Link key={s.label} href={s.href} className={cn(cls, "transition hover:bg-fill-2")}>{body}</Link>
            ) : (
              <div key={s.label} className={cls}>{body}</div>
            );
          })}
        </footer>
      )}
    </section>
  );
}
