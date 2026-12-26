"use client";

import { setLiveRefresh } from "@/lib/live-refresh";
import { useEffect, useState, useCallback } from "react";
import { RiLockLine as Lock, RiShieldFlashLine as ShieldAlert, RiRefreshLine as RefreshCw, RiTimeLine as Clock, RiUserLine as User, RiGlobalLine as Globe, RiCheckboxCircleLine as CheckCircle2, RiCloseCircleLine as XCircle, RiAlertLine as AlertTriangle, RiArrowLeftSLine as ChevronLeft, RiArrowRightSLine as ChevronRight, RiInformationLine as Info, RiLockUnlockLine as Unlock, RiDownloadLine as Download, RiSearchLine as Search, RiCloseLine as X, RiEyeLine as Eye, RiSmartphoneLine as Smartphone, RiMessage3Line as MessageSquare } from "@remixicon/react";
import { securityApi, fileUrl, chatOwnerApi, type AuditLogEntry, type LockoutEntry } from "@/lib/api";
import { OwnerViewDialog, type OwnerViewToken } from "@/components/chat/OwnerViewDialog";
import { showSuccess, showError, confirmAction } from "@/lib/feedback";
import { useAuth } from "@/context/AuthContext";
import { useRouter } from "next/navigation";

import { EmptyState } from "@/components/ui/EmptyState";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { PagedTbody } from "@/components/ui/PagedTbody";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { ResourceReportButton } from "@/components/reports/ResourceReportButton";
const EVENT_LABELS: Record<string, string> = {
  "login.success": "Login — Success",
  "login.failure": "Login — Failed",
  logout: "Logout",
  "file.download": "Document Download",
  "file.upload": "File Upload",
  "chat.owner_view.unlock": "Opened private chats (entered owner password)",
  "chat.owner_view.view": "Read a private chat",
  "chat.owner_view.lock": "Closed private chats",
  "chat.owner_view.change_password": "Changed the owner chat password",
};

// Same events, worded for a failed attempt (outcome "denied").
const DENIED_EVENT_LABELS: Record<string, string> = {
  "chat.owner_view.unlock": "Tried to open private chats — wrong password",
  "chat.owner_view.change_password": "Tried to change the owner chat password — wrong current password",
};

function eventLabel(row: AuditLogEntry): string {
  if (row.outcome === "denied" && DENIED_EVENT_LABELS[row.event]) return DENIED_EVENT_LABELS[row.event];
  return EVENT_LABELS[row.event] ?? row.event;
}

// Plain-English wording for the backend's short detail notes.
const DETAIL_LABELS: Record<string, string> = {
  "wrong password": "Wrong password entered",
  "owner view not configured": "Owner password hasn't been set up yet",
  "first-time setup": "Password set for the first time",
};

/** "conversation/4" -> 4, for the "Open this chat" link. */
function conversationIdOf(resource: string | null | undefined): number | null {
  const m = /^conversation\/(\d+)$/.exec(resource ?? "");
  return m ? Number(m[1]) : null;
}

const EVENT_FILTERS = [
  { value: "", label: "All Events" },
  { value: "login.success", label: "Logins" },
  { value: "login.failure", label: "Failed Logins" },
  { value: "logout", label: "Logouts" },
  { value: "file.download", label: "Doc Downloads" },
  { value: "chat.owner_view.view", label: "Private chats read" },
  { value: "chat.owner_view.unlock", label: "Private chat unlocks" },
];

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z");
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
    timeZone: "Asia/Kolkata",
  }).replace(/\//g, "-");
}

function formatMinutes(seconds: number): string {
  const m = Math.ceil(seconds / 60);
  return `${m} min${m !== 1 ? "s" : ""}`;
}

function OutcomeBadge({ outcome }: { outcome: string }) {
  if (outcome === "success")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-success-surface-strong px-2 py-0.5 text-caption-1-medium text-success-text">
        <CheckCircle2 className="h-3 w-3" /> Success
      </span>
    );
  if (outcome === "failure")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-danger-surface-strong px-2 py-0.5 text-caption-1-medium text-danger-text">
        <XCircle className="h-3 w-3" /> Failed
      </span>
    );
  if (outcome === "denied")
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-danger-surface-strong px-2 py-0.5 text-caption-1-medium text-danger-text">
        <XCircle className="h-3 w-3" /> Denied
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface-strong px-2 py-0.5 text-caption-1-medium text-warning-text">
      <AlertTriangle className="h-3 w-3" /> {outcome}
    </span>
  );
}

const PAGE_SIZE = 20;

export default function SecurityLogPage() {
  const { user } = useAuth();
  const router = useRouter();

  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditPage, setAuditPage] = useState(0);
  const [eventFilter, setEventFilter] = useState("");
  const [userFilter, setUserFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [auditLoading, setAuditLoading] = useState(true);

  const [lockouts, setLockouts] = useState<LockoutEntry[]>([]);
  const [lockoutsLoading, setLockoutsLoading] = useState(true);
  const [resettingKey, setResettingKey] = useState<string | null>(null);

  // Device lock settings
  const [dlEnabled, setDlEnabled] = useState(true);
  const [dlLimit, setDlLimit] = useState(2);
  const [dlStaffLimit, setDlStaffLimit] = useState(1);
  const [dlLoading, setDlLoading] = useState(true);
  const [dlSaving, setDlSaving] = useState(false);
  const [dlResetting, setDlResetting] = useState(false);

  const [showIpHelp, setShowIpHelp] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewLabel, setPreviewLabel] = useState("");

  // "Open this chat" on a "Read a private chat" row — asks for the owner
  // password (CHAT_OWNER_VIEW_PASSWORD) in OwnerViewDialog, then opens that
  // exact conversation. Same rules as the chat page: the unlock lives only in
  // memory, expires after 30 minutes, and is revoked server-side on close.
  const [ownerViewOpen, setOwnerViewOpen] = useState(false);
  const [ownerViewChatId, setOwnerViewChatId] = useState<number | null>(null);
  const [ownerToken, setOwnerToken] = useState<OwnerViewToken | null>(null);
  useEffect(() => {
    if (!ownerToken) return;
    const msLeft = ownerToken.expiresAt - Date.now();
    if (msLeft <= 0) { setOwnerToken(null); return; }
    const t = setTimeout(() => setOwnerToken(null), msLeft);
    return () => clearTimeout(t);
  }, [ownerToken]);
  const handleCloseOwnerView = useCallback(() => {
    if (ownerToken) chatOwnerApi.lock(ownerToken.token).catch(() => {});
    setOwnerToken(null);
    setOwnerViewOpen(false);
    setOwnerViewChatId(null);
  }, [ownerToken]);

  const OFFLINE_MS = 30_000;       // how often it checks while the live connection is down

  useEffect(() => {
    if (user && user.softwareDesignation !== "Admin") {
      router.replace("/");
    }
  }, [user, router]);

  const fetchAuditLogs = useCallback(async () => {
    setAuditLoading(true);
    try {
      const result = await securityApi.getAuditLogs({
        skip: auditPage * PAGE_SIZE,
        limit: PAGE_SIZE,
        event: eventFilter || undefined,
        user: userFilter || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
      });
      setAuditLogs(result.items);
      setAuditTotal(result.total);
    } catch {
      // silently ignore — user sees empty table
    } finally {
      setAuditLoading(false);
    }
  }, [auditPage, eventFilter, userFilter, dateFrom, dateTo]);

  const fetchLockouts = useCallback(async () => {
    setLockoutsLoading(true);
    try {
      const result = await securityApi.getLockouts();
      setLockouts(result.items);
    } catch {
      setLockouts([]);
    } finally {
      setLockoutsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchAuditLogs();
  }, [fetchAuditLogs]);

  useEffect(() => {
    void fetchLockouts();
  }, [fetchLockouts]);

  async function handleResetLockout(ipAddress: string, username: string) {
    const key = `${ipAddress}|${username}`;
    setResettingKey(key);
    try {
      await securityApi.resetLockout(ipAddress, username);
      await showSuccess("Lockout cleared", `${username} can now log in again from ${ipAddress}.`);
      void fetchLockouts();
    } catch {
      void showError("Failed to reset lockout. Please try again.");
    } finally {
      setResettingKey(null);
    }
  }

  const fetchDeviceLock = useCallback(async () => {
    setDlLoading(true);
    try {
      const s = await securityApi.getDeviceLock();
      setDlEnabled(s.enabled);
      setDlLimit(s.adminLimit);
      setDlStaffLimit(s.staffLimit);
    } catch {
      // leave defaults
    } finally {
      setDlLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchDeviceLock();
  }, [fetchDeviceLock]);

  async function handleSaveDeviceLock() {
    setDlSaving(true);
    try {
      const s = await securityApi.updateDeviceLock({ enabled: dlEnabled, adminLimit: dlLimit, staffLimit: dlStaffLimit });
      setDlEnabled(s.enabled);
      setDlLimit(s.adminLimit);
      setDlStaffLimit(s.staffLimit);
      await showSuccess("Device lock settings saved.");
    } catch (err) {
      void showError(err instanceof Error ? err.message : "Failed to save device lock settings.");
    } finally {
      setDlSaving(false);
    }
  }

  async function handleResetAllDevices() {
    const result = await confirmAction(
      "Reset ALL device locks?",
      "Every staff member's device binding will be cleared. They will each re-bind on their next login. This cannot be undone.",
      "Reset all",
    );
    if (!result.isConfirmed) return;
    setDlResetting(true);
    try {
      const r = await securityApi.resetAllDevices();
      await showSuccess(`Cleared ${r.cleared} device binding${r.cleared === 1 ? "" : "s"}.`);
    } catch (err) {
      void showError(err instanceof Error ? err.message : "Failed to reset device locks.");
    } finally {
      setDlResetting(false);
    }
  }

  useEffect(() => {
    setAuditPage(0);
  }, [eventFilter, userFilter, dateFrom, dateTo]);

  // Auto-refresh every 30 s silently in the background (resting while the tab
  // is hidden; one refresh on coming back if one came due meanwhile).
  useEffect(() => {
    return setLiveRefresh(() => {
      void fetchAuditLogs();
      void fetchLockouts();
    }, OFFLINE_MS, { only: ["staff", "settings"], on: ["audit_updated"], gapMs: 3_000 });
  }, [fetchAuditLogs, fetchLockouts]);

  const totalPages = Math.ceil(auditTotal / PAGE_SIZE);

  async function fetchAllLogsForExport(): Promise<AuditLogEntry[]> {
    const result = await securityApi.getAuditLogs({ skip: 0, limit: 10000, event: eventFilter || undefined, user: userFilter || undefined, dateFrom: dateFrom || undefined, dateTo: dateTo || undefined });
    return result.items;
  }

  function triggerDownload(content: string, filename: string, mime: string) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function exportJSON() {
    setExporting(true);
    try {
      const rows = await fetchAllLogsForExport();
      const data = rows.map((r) => ({
        id: r.id,
        date_time_ist: formatDateTime(r.createdAt),
        event: r.event,
        outcome: r.outcome,
        user: r.actorName ?? "",
        role: r.actorRole ?? "",
        ip_address: r.ipAddress ?? "",
        resource: r.resource ?? "",
        detail: r.detail ?? "",
      }));
      triggerDownload(JSON.stringify(data, null, 2), `audit-log-${Date.now()}.json`, "application/json");
    } finally {
      setExporting(false);
    }
  }

  async function exportCSV() {
    setExporting(true);
    try {
      const rows = await fetchAllLogsForExport();
      const headers = ["ID", "Date & Time (IST)", "Event", "Outcome", "User", "Role", "IP Address", "Resource", "Detail"];
      const escape = (v: string) => `"${v.replace(/"/g, '""')}"`;
      const lines = [
        headers.join(","),
        ...rows.map((r) =>
          [
            r.id,
            escape(formatDateTime(r.createdAt)),
            escape(r.event),
            escape(r.outcome),
            escape(r.actorName ?? ""),
            escape(r.actorRole ?? ""),
            escape(r.ipAddress ?? ""),
            escape(r.resource ?? ""),
            escape(r.detail ?? ""),
          ].join(",")
        ),
      ];
      triggerDownload(lines.join("\n"), `audit-log-${Date.now()}.csv`, "text/csv");
    } finally {
      setExporting(false);
    }
  }

  if (!user || user.softwareDesignation !== "Admin") return null;

  return (
    <div className="space-y-8 p-2">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-danger-border bg-danger-surface text-danger-text shadow-sm">
            <Lock className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-2-semibold tracking-tight text-text-primary">Security Log</h1>
            <p className="text-sm text-text-secondary">
              Monitor logins, document access, and active lockouts — visible to Admin only
            </p>
          </div>
        </div>
        {/* The Audit Trail's dates and person go with it. */}
        <ResourceReportButton kind="security_log" title="Security Log Report" filename="Security_Log.xlsx"
          from={dateFrom} to={dateTo} search={userFilter} />
      </div>

      {/* ── Section 0: Device Lock Settings ── */}
      <section className="rounded-2xl border border-separator-border bg-background-primary-default shadow-sm">
        <div className="flex items-center gap-2 border-b border-separator-border px-5 py-4">
          <Smartphone className="h-5 w-5 text-accent-text" />
          <h2 className="font-semibold text-text-primary">Device Lock</h2>
        </div>

        <div className="p-5">
          <div className="mb-4 rounded-xl border border-accent-border bg-accent-surface p-4">
            <p className="text-sm text-accent-text-strong">
              <strong>What is this? </strong> <br/>Device lock ties each staff account to the machine(s) it first logs
              in from, so a password alone can&apos;t be used from an unknown computer. Regular staff are limited to
              1 device; Admins can use several (e.g. desktop + mobile app). If someone is stuck on
              &quot;locked to another device&quot;, clear their binding on the Staff page, or reset everyone below.
            </p>
          </div>

          {dlLoading ? (
            <div className="flex items-center py-4 text-text-tertiary">
              <RefreshCw className="mr-2 h-4 w-4 animate-spin" /> Loading…
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {/* Enable toggle */}
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-body-medium text-text-primary">Enforce device lock</p>
                  <p className="text-xs text-text-secondary">
                    When off, anyone can log in from any device — no binding is checked or created.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={dlEnabled}
                  onClick={() => setDlEnabled((v) => !v)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                    dlEnabled ? "bg-success-solid" : "bg-fill-4 "
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-background-primary-default shadow transition-transform ${
                      dlEnabled ? "translate-x-5" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </div>

              {/* Admin device limit */}
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-body-medium text-text-primary">Admin device limit</p>
                  <p className="text-xs text-text-secondary">
                    How many devices each Admin account may use at once (desktop web + mobile app, etc.).
                  </p>
                </div>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={dlLimit}
                  onChange={(e) => setDlLimit(Math.max(1, Number(e.target.value) || 1))}
                  className="w-20 rounded-lg border border-separator-border bg-background-primary-default px-3 py-1.5 text-center text-sm text-text-primary"
                />
              </div>

              {/* Staff device limit */}
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-body-medium text-text-primary">Staff device limit</p>
                  <p className="text-xs text-text-secondary">
                    How many devices each non-Admin staff account may use at once. Default 1.
                  </p>
                </div>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={dlStaffLimit}
                  onChange={(e) => setDlStaffLimit(Math.max(1, Number(e.target.value) || 1))}
                  className="w-20 rounded-lg border border-separator-border bg-background-primary-default px-3 py-1.5 text-center text-sm text-text-primary"
                />
              </div>

              {/* Actions */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-separator-border pt-4">
                <button
                  type="button"
                  onClick={() => void handleResetAllDevices()}
                  disabled={dlResetting}
                  className="flex items-center gap-1.5 rounded-lg border border-danger-border bg-danger-surface-strong px-3 py-1.5 text-caption-1-medium text-danger-text hover:bg-danger-surface-strong disabled:opacity-50"
                >
                  {dlResetting ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Unlock className="h-3.5 w-3.5" />}
                  Reset all device locks
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveDeviceLock()}
                  disabled={dlSaving}
                  className="flex items-center gap-1.5 rounded-lg bg-accent-solid px-4 py-1.5 text-caption-1-medium text-on-solid hover:bg-accent-solid-hover disabled:opacity-50"
                >
                  {dlSaving ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                  Save settings
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* ── Section 1: Active Lockouts ── */}
      <section className="rounded-2xl border border-separator-border bg-background-primary-default shadow-sm">
        <div className="flex items-center justify-between border-b border-separator-border px-5 py-4">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-orange-text" />
            <h2 className="font-semibold text-text-primary">Active Login Lockouts</h2>
            {lockouts.length > 0 && (
              <span className="rounded-full bg-orange-surface-strong px-2 py-0.5 text-caption-1-medium text-orange-text">
                {lockouts.length} locked
              </span>
            )}
          </div>
          <button
            onClick={() => void fetchLockouts()}
            className="flex items-center gap-1.5 rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${lockoutsLoading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>

        <div className="p-5">
          {/* What is a lockout — plain English */}
          <div className="mb-4 rounded-xl border border-accent-border bg-accent-surface p-4">
            <p className="text-sm text-accent-text-strong">
              <strong>What is this?</strong> If someone enters the wrong password 5 times in a row, their login is
              temporarily blocked for 15 minutes to protect the system. This table shows who is currently blocked and
              from which network address (IP).
            </p>
          </div>

          {lockoutsLoading ? (
            <div className="flex items-center justify-center py-8 text-text-tertiary">
              <RefreshCw className="mr-2 h-4 w-4 animate-spin" /> Loading…
            </div>
          ) : lockouts.length === 0 ? (
            <EmptyState size="compact" illustration="security" title="No active lockouts" description="All login access is normal right now" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-separator-border text-left">
                    <th className="pb-2 pr-4 font-semibold text-text-secondary">Username (attempted)</th>
                    <th className="pb-2 pr-4 font-semibold text-text-secondary">IP Address</th>
                    <th className="pb-2 pr-4 font-semibold text-text-secondary">Failed Attempts</th>
                    <th className="pb-2 pr-4 font-semibold text-text-secondary">Unlocks In</th>
                    <th className="pb-2 font-semibold text-text-secondary">Action</th>
                  </tr>
                </thead>
                <PagedTbody items={lockouts}>
                  {(row, i) => (
                    <tr key={i} className="border-b border-separator-border last:border-0">
                      <td className="py-2.5 pr-4">
                        <span className="flex items-center gap-1.5 font-medium text-text-primary">
                          <User className="h-3.5 w-3.5 text-text-tertiary" />
                          {row.username}
                        </span>
                      </td>
                      <td className="py-2.5 pr-4">
                        <span className="flex items-center gap-1.5 font-mono text-xs text-text-primary">
                          <Globe className="h-3.5 w-3.5 text-text-tertiary" />
                          {row.ipAddress}
                        </span>
                      </td>
                      <td className="py-2.5 pr-4">
                        <span className="rounded-full bg-danger-surface-strong px-2 py-0.5 text-caption-1-medium text-danger-text">
                          {row.failedAttempts} attempts
                        </span>
                      </td>
                      <td className="py-2.5 pr-4">
                        <span className="flex items-center gap-1 text-xs text-orange-text">
                          <Clock className="h-3.5 w-3.5" />
                          {formatMinutes(row.lockedUntilSeconds)}
                        </span>
                      </td>
                      <td className="py-2.5">
                        <button
                          onClick={() => void handleResetLockout(row.ipAddress, row.username)}
                          disabled={resettingKey === `${row.ipAddress}|${row.username}`}
                          className="flex items-center gap-1.5 rounded-lg bg-success-surface px-2.5 py-1 text-caption-1-medium text-success-text hover:bg-success-surface-strong disabled:opacity-50"
                        >
                          {resettingKey === `${row.ipAddress}|${row.username}` ? (
                            <RefreshCw className="h-3 w-3 animate-spin" />
                          ) : (
                            <Unlock className="h-3 w-3" />
                          )}
                          Reset
                        </button>
                      </td>
                    </tr>
                  )}
                </PagedTbody>
              </table>
            </div>
          )}

          {/* How to find your IP — non-technical instructions */}
          <div className="mt-4 overflow-hidden rounded-xl border border-separator-border">
            <button
              onClick={() => setShowIpHelp((v) => !v)}
              className="flex w-full items-center justify-between bg-fill-1 px-4 py-3 text-left text-body-medium text-text-primary hover:bg-fill-3"
            >
              <span className="flex items-center gap-2">
                <Info className="h-4 w-4 text-accent-text" />
                How to find your computer&apos;s IP address
              </span>
              <ChevronRight className={`h-4 w-4 text-text-tertiary transition-transform ${showIpHelp ? "rotate-90" : ""}`} />
            </button>

            {showIpHelp && (
              <div className="border-t border-separator-border bg-background-primary-default px-4 py-4">
                <p className="mb-3 text-xs text-text-secondary">
                  An IP address is like your computer&apos;s home address on the network. If you see a suspicious IP in
                  the lockout table, you can check it against the computers in the office using these steps:
                </p>
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="rounded-lg border border-separator-border bg-fill-1 p-3">
                    <p className="mb-2 text-caption-1-semibold text-text-primary">
                      Windows (any laptop/desktop)
                    </p>
                    <ol className="space-y-1.5 text-xs text-text-secondary">
                      <li>1. Press the <kbd className="rounded border border-border-button-default bg-background-primary-default px-1 py-0.5 font-mono">Windows</kbd> key</li>
                      <li>2. Type <strong className="text-text-primary">cmd</strong> and press Enter</li>
                      <li>3. In the black window, type <strong className="text-text-primary">ipconfig</strong> and press Enter</li>
                      <li>4. Look for <strong className="text-text-primary">IPv4 Address</strong> — that is your IP
                        <span className="mt-1 block font-mono text-accent-text">Example: 192.168.1.25</span>
                      </li>
                    </ol>
                  </div>
                  <div className="rounded-lg border border-separator-border bg-fill-1 p-3">
                    <p className="mb-2 text-caption-1-semibold text-text-primary">
                      Mac (MacBook)
                    </p>
                    <ol className="space-y-1.5 text-xs text-text-secondary">
                      <li>1. Click the Apple menu → <strong className="text-text-primary">System Settings</strong></li>
                      <li>2. Click <strong className="text-text-primary">Network</strong></li>
                      <li>3. Click your active connection (Wi-Fi or Ethernet)</li>
                      <li>4. Your IP is shown next to <strong className="text-text-primary">IP Address</strong>
                        <span className="mt-1 block font-mono text-accent-text">Example: 192.168.1.30</span>
                      </li>
                    </ol>
                  </div>
                </div>
                <p className="mt-3 text-xs text-text-tertiary">
                  If the locked IP matches a computer in the office, speak to that person. If it is an unfamiliar
                  address, it may be an outsider — contact your IT support.
                </p>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ── Section 2: Audit Trail ── */}
      <section className="rounded-2xl border border-separator-border bg-background-primary-default shadow-sm">
        <div className="border-b border-separator-border px-5 py-4 space-y-3">
          {/* Row 1: title + export + refresh */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <Clock className="h-5 w-5 shrink-0 text-purple-text" />
              <h2 className="whitespace-nowrap font-semibold text-text-primary">Audit Trail</h2>
              <span className="whitespace-nowrap rounded-full bg-fill-2 px-2 py-0.5 text-xs text-text-secondary">
                {auditTotal} records
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => void exportCSV()}
                disabled={exporting}
                className="flex items-center gap-1.5 rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2 disabled:opacity-50"
              >
                {exporting ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                CSV
              </button>
              <button
                onClick={() => void exportJSON()}
                disabled={exporting}
                className="flex items-center gap-1.5 rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2 disabled:opacity-50"
              >
                {exporting ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                JSON
              </button>
              <button
                onClick={() => void fetchAuditLogs()}
                className="flex items-center gap-1.5 rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${auditLoading ? "animate-spin" : ""}`} />
                Refresh
              </button>
            </div>
          </div>

          {/* Row 2: filters */}
          <div className="flex items-center gap-2">
            {/* User filter */}
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-tertiary" />
              <input
                type="text"
                placeholder="Filter by user…"
                value={userFilter}
                onChange={(e) => setUserFilter(e.target.value)}
                className="w-40 rounded-lg border border-separator-border bg-background-primary-default py-1.5 pl-7 pr-7 text-xs text-text-primary placeholder:text-text-placeholder"
              />
              {userFilter && (
                <button
                  onClick={() => setUserFilter("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-text-tertiary hover:text-text-secondary"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {/* Date range */}
            <div className="flex items-center gap-1.5">
              <DateRangePill from={dateFrom} to={dateTo} onFromChange={setDateFrom} onToChange={setDateTo} />
              {(dateFrom || dateTo) && (
                <button
                  onClick={() => { setDateFrom(""); setDateTo(""); }}
                  className="rounded p-1 text-text-tertiary hover:text-text-secondary"
                  title="Clear dates"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {/* Event type */}
            <GlassSelect
              size="sm"
              aria-label="Event type"
              value={eventFilter}
              onChange={setEventFilter}
              options={EVENT_FILTERS.map((f) => ({ value: f.value, label: f.label }))}
              className="w-48"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          {auditLoading ? (
            <div className="flex items-center justify-center py-12 text-text-tertiary">
              <RefreshCw className="mr-2 h-4 w-4 animate-spin" /> Loading…
            </div>
          ) : auditLogs.length === 0 ? (
            <EmptyState size="compact" illustration="security" title="No audit records found" />
          ) : (
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-fill-1">
                <tr className="border-b border-separator-border text-left">
                  <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Date &amp; Time (IST)</th>
                  <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Event</th>
                  <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">User</th>
                  <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Role</th>
                  <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">IP Address</th>
                  <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Outcome</th>
                  <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-separator-border">
                {auditLogs.map((row) => (
                  <tr key={row.id} className="hover:bg-fill-2">
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs text-text-secondary">
                      {formatDateTime(row.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="font-medium text-text-primary">
                        {eventLabel(row)}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="flex items-center gap-1.5 text-text-primary">
                        <User className="h-3.5 w-3.5 flex-shrink-0 text-text-tertiary" />
                        {row.actorName ?? <span className="text-text-tertiary">—</span>}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs text-text-secondary">
                      {row.actorRole ?? "—"}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="flex items-center gap-1.5 font-mono text-xs text-text-secondary">
                        <Globe className="h-3.5 w-3.5 flex-shrink-0 text-text-tertiary" />
                        {row.ipAddress ?? "—"}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <OutcomeBadge outcome={row.outcome} />
                    </td>
                    <td className="px-4 py-2.5 text-xs text-text-secondary">
                      {row.event === "file.download" && row.resource ? (() => {
                        const parts = row.resource.split("/");
                        const url = parts.length >= 3 ? fileUrl(parts[0], parts[1], parts[2]) : null;
                        return (
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-purple-text">{row.resource}</span>
                            {url && (
                              <button
                                onClick={() => { setPreviewUrl(url); setPreviewLabel(row.resource ?? ""); }}
                                className="flex items-center gap-1 rounded bg-purple-surface px-1.5 py-0.5 text-caption-1-medium text-purple-text hover:bg-purple-surface-strong"
                              >
                                <Eye className="h-3 w-3" /> Preview
                              </button>
                            )}
                          </div>
                        );
                      })() : row.event === "chat.owner_view.view" && conversationIdOf(row.resource) !== null ? (
                        <button
                          type="button"
                          onClick={() => { setOwnerViewChatId(conversationIdOf(row.resource)); setOwnerViewOpen(true); }}
                          title="Asks for the owner password, then shows this chat"
                          className="flex items-center gap-1 whitespace-nowrap rounded bg-purple-surface px-1.5 py-0.5 text-caption-1-medium text-purple-text hover:bg-purple-surface-strong"
                        >
                          <MessageSquare className="h-3 w-3" /> Open this chat
                        </button>
                      ) : row.resource ? (
                        <span className="font-mono text-purple-text">{row.resource}</span>
                      ) : (
                        (row.detail && DETAIL_LABELS[row.detail]) ?? row.detail ?? "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Pagination — always visible when there are records */}
        {auditTotal > 0 && (
          <div className="flex items-center justify-between border-t border-separator-border px-5 py-3">
            <span className="text-xs text-text-secondary">
              Showing {auditPage * PAGE_SIZE + 1}–{Math.min((auditPage + 1) * PAGE_SIZE, auditTotal)} of {auditTotal} records
            </span>
            <div className="flex items-center gap-2">
              <button
                disabled={auditPage === 0}
                onClick={() => setAuditPage((p) => p - 1)}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-separator-border text-text-secondary hover:bg-fill-2 disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-xs text-text-secondary">
                Page {auditPage + 1} of {Math.max(totalPages, 1)}
              </span>
              <button
                disabled={auditPage >= totalPages - 1}
                onClick={() => setAuditPage((p) => p + 1)}
                className="flex h-7 w-7 items-center justify-center rounded-lg border border-separator-border text-text-secondary hover:bg-fill-2 disabled:opacity-40"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
      </section>

      {/* ── Document Preview Modal ── */}
      {previewUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-scrim/60 p-4"
          onClick={() => setPreviewUrl(null)}
        >
          <div
            className="relative flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-background-primary-default shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between border-b border-separator-border px-5 py-3">
              <div className="flex items-center gap-2">
                <Eye className="h-4 w-4 text-purple-text" />
                <span className="text-body-semibold text-text-primary">Document Preview</span>
                <span className="font-mono text-xs text-text-tertiary">{previewLabel}</span>
              </div>
              <button
                onClick={() => setPreviewUrl(null)}
                className="rounded-lg p-1.5 text-text-tertiary hover:bg-fill-3 hover:text-text-secondary"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Preview area */}
            <div className="flex flex-1 items-center justify-center overflow-auto bg-fill-1 p-4">
              <img
                src={previewUrl}
                alt="Document preview"
                className="max-h-[75vh] max-w-full rounded-lg object-contain shadow"
                onError={(e) => {
                  // Not an image — swap to iframe for PDF / other types
                  const target = e.currentTarget;
                  const parent = target.parentElement;
                  if (parent) {
                    target.remove();
                    const frame = document.createElement("iframe");
                    frame.src = previewUrl;
                    frame.className = "h-[75vh] w-full rounded-lg border-0";
                    frame.title = "Document preview";
                    parent.appendChild(frame);
                  }
                }}
              />
            </div>
          </div>
        </div>
      )}

      <OwnerViewDialog
        open={ownerViewOpen}
        onClose={handleCloseOwnerView}
        ownerToken={ownerToken}
        onUnlocked={setOwnerToken}
        initialConversationId={ownerViewChatId}
      />
    </div>
  );
}
