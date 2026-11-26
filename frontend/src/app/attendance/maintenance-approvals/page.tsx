"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { MaintenanceRequestCard, rupees } from "@/components/maintenance/MaintenanceRequestCard";
import { RiCheckboxCircleLine as CheckCircle, RiCloseCircleLine as XCircle, RiToolsLine as Wrench, RiRouteLine as RouteIcon, RiArrowGoBackLine as SendBack } from "@remixicon/react";
import { maintenanceRequestsApi, type InTripSet } from "@/lib/api";
import type { MaintenanceRequest } from "@/types/maintenance-request";
import { useAuth } from "@/context/AuthContext";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { confirmAction, showSuccess, showError } from "@/lib/feedback";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { PillSearch } from "@/components/ui/PillSearch";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ApprovalsReport } from "@/lib/approvals-report-pdf";
import { Dialog } from "@/components/ui/Dialog";
import { formatDate, formatDateTime } from "@/lib/format-date";

import { EmptyState } from "@/components/ui/EmptyState";
import dynamic from "next/dynamic";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const MaintenanceProofsDialog = dynamic(() => import("@/components/maintenance/MaintenanceProofsDialog").then((m) => m.MaintenanceProofsDialog));
type Filter = "Pending" | "Approved" | "Rejected" | "all";
const TABS: Filter[] = ["Pending", "Approved", "Rejected", "all"];
const TAB_LABEL: Record<Filter, string> = { Pending: "Pending", Approved: "Approved", Rejected: "Rejected", all: "All" };

export default function MaintenanceApprovalsPage() {
  const { user } = useAuth();
  const canDecide = user?.softwareDesignation === "Admin" || user?.softwareDesignation === "Accounts";

  const [requests, setRequests] = useState<MaintenanceRequest[]>([]);
  const [filter, setFilter] = useState<Filter>("Pending");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<MaintenanceRequest | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [proofsFor, setProofsFor] = useState<MaintenanceRequest | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  // Trips whose in-trip repairs were marked complete: verified as one set.
  const [inTripSets, setInTripSets] = useState<InTripSet[]>([]);
  const [returning, setReturning] = useState<InTripSet | null>(null);
  const [returnReason, setReturnReason] = useState("");

  const load = useCallback(() => {
    if (!canDecide) return;
    maintenanceRequestsApi
      .list(filter === "all" ? {} : { status: filter })
      .then((rows) => {
        setRequests(rows);
        if (filter === "Pending") setPendingCount(rows.length);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
    if (filter !== "Pending") {
      maintenanceRequestsApi.list({ status: "Pending" }).then((r) => setPendingCount(r.length)).catch(() => {});
    }
    maintenanceRequestsApi.inTripSets().then(setInTripSets).catch(() => {});
  }, [filter, canDecide]);

  useEffect(() => { load(); }, [load]);
  useWebSocketEvent("maintenance_request_updated", load);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return requests;
    return requests.filter((r) =>
      [r.registrationNumber, r.truckIdStr, r.maintenanceType, r.repairType, r.submittedByName, r.maintenanceBy, r.invoiceNumber, r.tripIdStr ?? ""]
        .some((v) => v.toLowerCase().includes(q))
    );
  }, [requests, search]);

  async function handleApprove(r: MaintenanceRequest) {
    const ok = await confirmAction(
      "Approve this maintenance record?",
      `${r.maintenanceType} · ${rupees(r.cost)} will be added to ${r.registrationNumber || r.truckIdStr}'s record, its running cost and P&L.`,
      "Yes, approve",
    );
    if (!ok.isConfirmed) return;
    setBusyId(r.id);
    try {
      await maintenanceRequestsApi.approve(r.id);
      showSuccess("Approved — the record has been added to the truck.");
      load();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to approve.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleVerifySet(set: InTripSet) {
    const { isConfirmed } = await confirmAction(
      `Verify ${set.tripIdStr}'s in-trip repairs?`,
      `${set.repairCount} repair${set.repairCount === 1 ? "" : "s"} · ${rupees(set.totalCost)}. They're already on the truck's record.`,
      "Verify",
    );
    if (!isConfirmed) return;
    setBusyId(`set-${set.tripId}`);
    try {
      await maintenanceRequestsApi.verifyInTripSet(set.tripId);
      showSuccess(`${set.tripIdStr}'s in-trip repairs verified.`);
      load();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to verify.");
    } finally {
      setBusyId(null);
    }
  }

  async function submitReturn() {
    if (!returning || !returnReason.trim()) return;
    setBusyId(`set-${returning.tripId}`);
    try {
      await maintenanceRequestsApi.returnInTripSet(returning.tripId, returnReason.trim());
      showSuccess(`${returning.tripIdStr} sent back. It's back on the trip list with your reason.`);
      setReturning(null);
      load();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to send back.");
    } finally {
      setBusyId(null);
    }
  }

  const shownSets = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return inTripSets;
    return inTripSets.filter((set) =>
      [set.tripIdStr, set.registrationNumber, set.vehicleId, set.origin, set.destination, set.completedBy ?? "",
        ...set.repairs.flatMap((r) => [r.maintenanceType, r.repairType, r.submittedByName, r.maintenanceBy, r.invoiceNumber])]
        .some((v) => v.toLowerCase().includes(q))
    );
  }, [inTripSets, search]);

  async function submitReject() {
    if (!rejecting || !rejectReason.trim()) return;
    setBusyId(rejecting.id);
    try {
      await maintenanceRequestsApi.reject(rejecting.id, rejectReason.trim());
      showSuccess(rejecting.status === "Approved"
        ? "In-trip repair rejected and taken off the truck's record. The person who entered it will see your reason."
        : "Request rejected. The person who submitted it will see your reason.");
      setRejecting(null);
      load();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to reject.");
    } finally {
      setBusyId(null);
    }
  }

  if (!canDecide) {
    return <p className="py-16 text-center text-sm text-text-secondary">Only Admin and Accounts can review maintenance approvals.</p>;
  }
  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={1} />;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <Wrench className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Maintenance Approvals</h1>
            <p className="mt-0.5 text-sm text-text-secondary">
              New maintenance records reach the truck&apos;s record only after approval.
              {pendingCount > 0 && <span className="ml-1 font-semibold text-warning-text">{pendingCount} waiting.</span>}
              {inTripSets.length > 0 && <span className="ml-1 font-semibold text-warning-text">{inTripSets.length} trip{inTripSets.length === 1 ? "" : "s"} of in-trip repairs to verify.</span>}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 rounded-xl border border-separator-border bg-fill-1 p-1">
          {TABS.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => { setLoading(true); setFilter(t); }}
              className={`rounded-lg px-3 py-1.5 text-caption-1-semibold transition-colors ${
                filter === t ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary"
              }`}
            >
              {TAB_LABEL[t]}
              {t === "Pending" && pendingCount > 0 && (
                <span className="ml-1.5 rounded-full bg-warning-solid px-1.5 py-px text-caption-2-semibold text-on-solid">{pendingCount}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search by truck, type, vendor, invoice or submitter…" value={search} onChange={setSearch} />
        <div className="ml-auto">
          {/* The report: Summary + a sheet per status, follows the tab and search (+ its PDF). */}
          <ReportViewButton
            path="/exports/approvals-report"
            filename="Maintenance_Approvals.xlsx"
            title={`Maintenance Approvals Report — all time`}
            params={{ kind: "maintenance", tab: filter, ...(search.trim() ? { search: search.trim() } : {}) }}
            pdf={(report, file) => import("@/lib/approvals-report-pdf").then((m) => m.downloadApprovalsReportPdf({ report: report as ApprovalsReport, filename: file }))}
          />
        </div>
      </div>

      {/* In-trip repairs, marked complete: verify the trip's set, or send it back. */}
      {filter === "Pending" && shownSets.length > 0 && (
        <section className="flex flex-col gap-3">
          <div>
            <h2 className="text-body-semibold text-text-primary">In-Trip Repairs to verify</h2>
            <p className="text-xs text-text-secondary">
              Each trip&apos;s repairs, marked complete. They&apos;re already on the truck&apos;s record: Verify the set, Send Back the set with a reason, or Reject one repair to take it off the record.
            </p>
          </div>
          {shownSets.map((set) => (
            <div key={set.tripId} className="overflow-hidden rounded-2xl border border-orange-border bg-orange-surface/40 shadow-sm">
              <div className="flex flex-wrap items-center gap-3 border-b border-orange-border bg-orange-surface px-5 py-3.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-orange-surface-strong text-orange-text">
                  <RouteIcon className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-body-semibold text-text-primary">
                    {set.tripIdStr}
                    <span className="ml-2 text-caption-1-medium text-text-secondary">{set.registrationNumber || set.vehicleId}</span>
                  </p>
                  <p className="text-xs text-text-secondary">
                    {set.origin || "?"} &rarr; {set.destination || "?"}
                    {set.completedBy && <> · marked complete by <span className="font-semibold">{set.completedBy}</span></>}
                    {set.completedAt && <> · {formatDateTime(set.completedAt)}</>}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-caption-2-semibold text-orange-text">{set.repairCount} repair{set.repairCount === 1 ? "" : "s"}</p>
                  <p className="text-title-3-semibold tabular-nums text-text-primary">{rupees(set.totalCost)}</p>
                </div>
              </div>
              <div className="flex flex-col gap-3 p-3">
                {set.repairs.map((r) => (
                  <MaintenanceRequestCard
                    key={r.id}
                    req={r}
                    onProofs={setProofsFor}
                    footer={
                      <button
                        type="button"
                        disabled={busyId === r.id}
                        onClick={() => { setRejectReason(""); setRejecting(r); }}
                        className="flex items-center gap-1.5 rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:border-danger-border hover:bg-danger-surface-strong hover:text-danger-text disabled:opacity-50"
                      >
                        <XCircle className="h-4 w-4" /> Reject this repair
                      </button>
                    }
                  />
                ))}
              </div>
              <div className="flex justify-end gap-2 border-t border-orange-border bg-background-primary-default px-5 py-3">
                <button
                  type="button"
                  disabled={busyId === `set-${set.tripId}`}
                  onClick={() => { setReturnReason(""); setReturning(set); }}
                  className="flex items-center gap-1.5 rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:border-danger-border hover:bg-danger-surface-strong hover:text-danger-text disabled:opacity-50"
                >
                  <SendBack className="h-4 w-4" /> Send Back
                </button>
                <button
                  type="button"
                  disabled={busyId === `set-${set.tripId}`}
                  onClick={() => handleVerifySet(set)}
                  className="flex items-center gap-1.5 rounded-lg bg-success-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-success-solid-hover disabled:opacity-50"
                >
                  <CheckCircle className="h-4 w-4" /> Verify
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {filter === "Pending" && shownSets.length > 0 && shown.length === 0 ? null : shown.length === 0 ? (
        <EmptyState size="compact" illustration="not-found" title={search ? "No requests match this search" : `No ${filter === "all" ? "" : filter.toLowerCase()} requests`} description="Records from the maintenance form and trip-sheet repairs appear here for approval" className="rounded-2xl border border-separator-border bg-background-primary-default" />
      ) : (
        <div className="flex flex-col gap-4">
          {shown.map((r) => (
            <MaintenanceRequestCard
              key={r.id}
              req={r}
              onProofs={setProofsFor}
              footer={r.kind === "IN-TRIP REPAIR" && r.status === "Approved" ? (
                <button
                  type="button"
                  disabled={busyId === r.id}
                  onClick={() => { setRejectReason(""); setRejecting(r); }}
                  className="flex items-center gap-1.5 rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:border-danger-border hover:bg-danger-surface-strong hover:text-danger-text disabled:opacity-50"
                >
                  <XCircle className="h-4 w-4" /> Reject
                </button>
              ) : r.status === "Pending" && (
                <>
                  <button
                    type="button"
                    disabled={busyId === r.id}
                    onClick={() => { setRejectReason(""); setRejecting(r); }}
                    className="flex items-center gap-1.5 rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:border-danger-border hover:bg-danger-surface-strong hover:text-danger-text disabled:opacity-50"
                  >
                    <XCircle className="h-4 w-4" /> Reject
                  </button>
                  <button
                    type="button"
                    disabled={busyId === r.id}
                    onClick={() => handleApprove(r)}
                    className="flex items-center gap-1.5 rounded-lg bg-success-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-success-solid-hover disabled:opacity-50"
                  >
                    <CheckCircle className="h-4 w-4" /> Approve &amp; Add to Record
                  </button>
                </>
              )}
            />
          ))}
        </div>
      )}

      <Dialog open={returning !== null} onClose={() => setReturning(null)} title="Send back in-trip repairs">
        {returning && (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-text-secondary">
              {returning.tripIdStr} · {returning.registrationNumber || returning.vehicleId} · {returning.repairCount} repair{returning.repairCount === 1 ? "" : "s"} · {rupees(returning.totalCost)}
              <span className="block text-xs text-text-tertiary">
                The trip goes back on the list with your reason. Its repairs stay on the truck&apos;s record until they&apos;re fixed; then it&apos;s marked complete again.
              </span>
            </p>
            <label className="flex flex-col gap-1.5">
              <span className="text-body-semibold text-text-primary">Reason <span className="text-danger-text">*</span></span>
              <textarea
                autoFocus
                rows={3}
                value={returnReason}
                onChange={(e) => setReturnReason(e.target.value)}
                placeholder="e.g. The tyre bill is missing"
                className="w-full resize-none rounded-xl border border-separator-border bg-fill-1 px-4 py-3 text-sm text-text-primary outline-none transition placeholder-text-placeholder focus:border-danger-border-strong focus:bg-background-primary-default focus:ring-2 focus:ring-danger-border"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReturning(null)}
                className="rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:bg-fill-2"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!returnReason.trim() || busyId === `set-${returning.tripId}`}
                onClick={submitReturn}
                className="rounded-lg bg-danger-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-danger-solid-hover disabled:opacity-50"
              >
                {busyId === `set-${returning.tripId}` ? "Sending back…" : "Send Back"}
              </button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog open={rejecting !== null} onClose={() => setRejecting(null)} title="Reject maintenance record">
        {rejecting && (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-text-secondary">
              {rejecting.registrationNumber || rejecting.truckIdStr} · {rejecting.maintenanceType} · {rupees(rejecting.cost)}
              <span className="block text-xs text-text-tertiary">
                Submitted by {rejecting.submittedByName} — they&apos;ll see this reason and can fix it and send it back for re-verification.
              </span>
            </p>
            <label className="flex flex-col gap-1.5">
              <span className="text-body-semibold text-text-primary">Reason <span className="text-danger-text">*</span></span>
              <textarea
                autoFocus
                rows={3}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="e.g. Cost doesn't match the invoice"
                className="w-full resize-none rounded-xl border border-separator-border bg-fill-1 px-4 py-3 text-sm text-text-primary outline-none transition placeholder-text-placeholder focus:border-danger-border-strong focus:bg-background-primary-default focus:ring-2 focus:ring-danger-border"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRejecting(null)}
                className="rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:bg-fill-2"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={submitReject}
                disabled={!rejectReason.trim() || busyId === rejecting.id}
                className="rounded-lg bg-danger-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-danger-solid-hover disabled:opacity-50"
              >
                {busyId === rejecting.id ? "Rejecting…" : "Reject"}
              </button>
            </div>
          </div>
        )}
      </Dialog>

      <MaintenanceProofsDialog
        open={proofsFor !== null}
        recordId={proofsFor?.id ?? null}
        source="request"
        subtitle={proofsFor ? `${proofsFor.registrationNumber} · ${proofsFor.maintenanceType} · ${formatDate(proofsFor.date)}` : undefined}
        canDelete={false}
        onClose={() => setProofsFor(null)}
      />
    </div>
  );
}
