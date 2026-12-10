"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { MaintenanceRequestCard, rupees } from "@/components/maintenance/MaintenanceRequestCard";
import { RiCheckboxCircleLine as CheckCircle, RiCloseCircleLine as XCircle, RiToolsLine as Wrench, RiFileTextLine as RecordIcon } from "@remixicon/react";
import { maintenanceJobsApi, maintenanceRequestsApi, type InTripSet, type MaintenanceJob } from "@/lib/api";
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
const MaintenanceRecordSheet = dynamic(() => import("@/components/maintenance/MaintenanceRecordSheet").then((m) => m.MaintenanceRecordSheet));
const MaintenanceProofsDialog = dynamic(() => import("@/components/maintenance/MaintenanceProofsDialog").then((m) => m.MaintenanceProofsDialog));
type Filter = "Pending" | "Approved" | "Rejected" | "all";
const TABS: Filter[] = ["Pending", "Approved", "Rejected", "all"];
const TAB_LABEL: Record<Filter, string> = { Pending: "Pending", Approved: "Approved", Rejected: "Rejected", all: "All" };
// Which kind of record (2026-12-09): Major Maintenance (the form, Maintenance Hub,
// trip sheets) or In-Trip Expenses (In Trip Maintenance). In-trip expenses are on
// the truck's record straight away; their tab follows the trip's set: Pending =
// sent for verification, Approved = verified, Rejected = sent back (or rejected).
// Approve / Reject here verify or send back the trip's whole set, as Verify Trip does.
type Kind = "major" | "intrip";
const KINDS: { key: Kind; label: string }[] = [
  { key: "major", label: "Major Maintenance" },
  { key: "intrip", label: "In-Trip Expenses" },
];
const isInTrip = (r: MaintenanceRequest) => r.kind === "IN-TRIP REPAIR";
function inTripTab(r: MaintenanceRequest): Filter | null {
  if (r.status === "Rejected" || r.tripInTripState === "returned") return "Rejected";
  if (r.status !== "Approved") return null;
  if (r.tripInTripState === "complete") return "Pending";
  if (r.tripInTripState === "verified") return "Approved";
  return null;                                     // not sent for verification yet: only under All
}

export default function MaintenanceApprovalsPage() {
  const { user } = useAuth();
  const canDecide = user?.softwareDesignation === "Admin" || user?.softwareDesignation === "Accounts";

  const [requests, setRequests] = useState<MaintenanceRequest[]>([]);
  const [inTripRows, setInTripRows] = useState<MaintenanceRequest[]>([]);
  // Trips answered "no in-trip expenses" (Maintenance, or automatically at Sheet Received):
  // no request to show, so listed as their own cards under In-Trip Expenses.
  const [noneSets, setNoneSets] = useState<{ Pending: InTripSet[]; Approved: InTripSet[]; Rejected: InTripSet[] }>({ Pending: [], Approved: [], Rejected: [] });
  const [noneBack, setNoneBack] = useState<InTripSet | null>(null);
  const [noneReason, setNoneReason] = useState("");
  const [noneBusy, setNoneBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("Pending");
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<Kind>("major");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<MaintenanceRequest | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [proofsFor, setProofsFor] = useState<MaintenanceRequest | null>(null);
  // Maintenance Hub requests: the record they came from, opened read-only.
  const [hubJob, setHubJob] = useState<MaintenanceJob | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  async function openHubRecord(r: MaintenanceRequest) {
    setOpeningId(r.id);
    try {
      setHubJob(await maintenanceJobsApi.forRequest(r.id));
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't open the maintenance record.");
    } finally {
      setOpeningId(null);
    }
  }
  // Card buttons: View Maintenance Record (Maintenance Hub requests), then the decision buttons.
  function footerFor(r: MaintenanceRequest) {
    // In-trip expenses of a trip cancelled afterwards: still verified, but say so.
    const cancelTag = isInTrip(r) && r.tripCancelled && (
      <span className="mr-auto inline-flex items-center gap-1 self-center whitespace-nowrap rounded-full border border-danger-border bg-danger-surface px-2 py-0.5 text-caption-2-semibold text-danger-text">
        <XCircle className="h-3 w-3" /> Cancelled trip
      </span>
    );
    const hubButton = r.source === "Maintenance Hub" && (
      <button
        type="button"
        disabled={openingId === r.id}
        onClick={() => void openHubRecord(r)}
        className="flex items-center gap-1.5 rounded-lg bg-accent-solid px-4 py-2 text-body-semibold text-on-solid shadow-sm transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
      >
        <RecordIcon className="h-4 w-4" /> {openingId === r.id ? "Opening…" : "View Maintenance Record"}
      </button>
    );
    const inTripDecision = isInTrip(r) && inTripTab(r) === "Pending" && r.tripId && (
      <>
        <button type="button" disabled={busyId === r.id} onClick={() => { setRejectReason(""); setRejecting(r); }}
          className="flex items-center gap-1.5 rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:border-danger-border hover:bg-danger-surface-strong hover:text-danger-text disabled:opacity-50">
          <XCircle className="h-4 w-4" /> Send Back
        </button>
        <button type="button" disabled={busyId === r.id} onClick={() => void verifyInTrip(r)}
          className="flex items-center gap-1.5 rounded-lg bg-success-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-success-solid-hover disabled:opacity-50">
          <CheckCircle className="h-4 w-4" /> Verify In-Trip Expenses
        </button>
      </>
    );
    if (inTripDecision) return <>{cancelTag}{inTripDecision}</>;
    const decision = r.status === "Pending" && (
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
    );
    return cancelTag || hubButton || decision ? <>{cancelTag}{hubButton}{decision}</> : null;
  }
  const [pendingCount, setPendingCount] = useState(0);
  // In-trip repairs are entered on Maintenance Hub → In Trip Maintenance; here
  // they show under the In-Trip Expenses filter. The Pending count is major only.

  const load = useCallback(() => {
    if (!canDecide) return;
    maintenanceRequestsApi
      .list(filter === "all" ? {} : { status: filter })
      .then((all) => {
        setRequests(all.filter((r) => !isInTrip(r)));
        if (filter === "Pending") setPendingCount(all.filter((r) => !isInTrip(r)).length);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
    maintenanceRequestsApi.list({ kind: "IN-TRIP REPAIR" }).then(setInTripRows).catch(() => {});
    Promise.all((["complete", "verified", "returned"] as const).map((st) => maintenanceRequestsApi.inTripSets(st).catch(() => [])))
      .then(([c, v, r]) => setNoneSets({
        Pending: c.filter((x) => x.noExpenses), Approved: v.filter((x) => x.noExpenses), Rejected: r.filter((x) => x.noExpenses),
      }));
    if (filter !== "Pending") {
      maintenanceRequestsApi.list({ status: "Pending" }).then((r) => setPendingCount(r.filter((x) => x.kind !== "IN-TRIP REPAIR").length)).catch(() => {});
    }
  }, [filter, canDecide]);

  useEffect(() => { load(); }, [load]);
  useWebSocketEvent("maintenance_request_updated", load);

  const inTripOfTab = useMemo(
    () => inTripRows.filter((r) => filter === "all" ? r.status !== "Cancelled" : inTripTab(r) === filter),
    [inTripRows, filter],
  );
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const ofKind = kind === "intrip" ? inTripOfTab : requests;
    if (!q) return ofKind;
    return ofKind.filter((r) =>
      [r.registrationNumber, r.truckIdStr, r.maintenanceType, r.repairType, r.submittedByName, r.maintenanceBy, r.invoiceNumber, r.tripIdStr ?? ""]
        .some((v) => v.toLowerCase().includes(q))
    );
  }, [requests, inTripOfTab, search, kind]);
  const noneOfTab = useMemo(() => {
    const all = filter === "all" ? [...noneSets.Pending, ...noneSets.Approved, ...noneSets.Rejected] : noneSets[filter];
    const q = search.trim().toLowerCase();
    return q ? all.filter((x) => [x.tripIdStr, x.registrationNumber, x.vehicleId].some((v) => v.toLowerCase().includes(q))) : all;
  }, [noneSets, filter, search]);
  const kindCount = (k: Kind) => (k === "intrip" ? inTripOfTab.length + noneOfTab.length : requests.length);
  const inTripPending = inTripRows.filter((r) => inTripTab(r) === "Pending").length + noneSets.Pending.length;

  async function verifyNone(x: InTripSet) {
    const ok = await confirmAction(`Verify ${x.tripIdStr}: no in-trip expenses?`, "You agree nothing was repaired during this trip.", "Yes, verify");
    if (!ok.isConfirmed) return;
    setNoneBusy(x.tripId);
    try {
      await maintenanceRequestsApi.verifyInTripSet(x.tripId);
      showSuccess(`${x.tripIdStr} verified: no in-trip expenses.`);
      load();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to verify.");
    } finally {
      setNoneBusy(null);
    }
  }
  async function sendBackNone() {
    if (!noneBack || !noneReason.trim()) return;
    setNoneBusy(noneBack.tripId);
    try {
      await maintenanceRequestsApi.returnInTripSet(noneBack.tripId, noneReason.trim());
      showSuccess(`${noneBack.tripIdStr} sent back. Maintenance will enter its in-trip expenses on In Trip Maintenance.`);
      setNoneBack(null);
      load();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to send back.");
    } finally {
      setNoneBusy(null);
    }
  }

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

  async function verifyInTrip(r: MaintenanceRequest) {
    const ok = await confirmAction(
      `Verify ${r.tripIdStr}'s in-trip expenses?`,
      `Every in-trip expense on ${r.tripIdStr} is verified together (as in Trip Verification). They're already on ${r.registrationNumber || r.truckIdStr}'s record.`,
      "Yes, verify",
    );
    if (!ok.isConfirmed || !r.tripId) return;
    setBusyId(r.id);
    try {
      await maintenanceRequestsApi.verifyInTripSet(r.tripId);
      showSuccess(`${r.tripIdStr}'s in-trip expenses are verified.`);
      load();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to verify.");
    } finally {
      setBusyId(null);
    }
  }

  async function submitReject() {
    if (!rejecting || !rejectReason.trim()) return;
    setBusyId(rejecting.id);
    if (isInTrip(rejecting) && rejecting.tripId) {
      // An in-trip set goes back to Maintenance with the reason (In Trip Maintenance → Rejected).
      try {
        await maintenanceRequestsApi.returnInTripSet(rejecting.tripId, rejectReason.trim());
        showSuccess(`${rejecting.tripIdStr}'s in-trip expenses were sent back. Maintenance will see your reason on In Trip Maintenance.`);
        setRejecting(null);
        load();
      } catch (err: unknown) {
        showError(err instanceof Error ? err.message : "Failed to send back.");
      } finally {
        setBusyId(null);
      }
      return;
    }
    try {
      await maintenanceRequestsApi.reject(rejecting.id, rejectReason.trim());
      showSuccess("Request rejected. The person who submitted it will see your reason.");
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
              {pendingCount + inTripPending > 0 && <span className="ml-1 font-semibold text-warning-text">{pendingCount + inTripPending} waiting.</span>}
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
              {t === "Pending" && pendingCount + inTripPending > 0 && (
                <span className="ml-1.5 rounded-full bg-warning-solid px-1.5 py-px text-caption-2-semibold text-on-solid">{pendingCount + inTripPending}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search by truck, type, vendor, invoice or submitter…" value={search} onChange={setSearch} />
        <div role="tablist" aria-label="Kind of maintenance" className="flex items-center gap-1 rounded-xl border border-separator-border bg-fill-1 p-1">
          {KINDS.map((k) => (
            <button key={k.key} type="button" role="tab" aria-selected={kind === k.key} onClick={() => setKind(k.key)}
              className={`flex items-center rounded-lg px-3 py-1.5 text-caption-1-semibold transition-colors ${
                kind === k.key ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary"}`}>
              {k.label}
              <span className="ml-1.5 rounded-full bg-fill-3 px-1.5 py-px text-caption-2-semibold text-text-secondary">{kindCount(k.key)}</span>
            </button>
          ))}
        </div>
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

      {/* No in-trip expenses: trips answered with nothing entered */}
      {kind === "intrip" && noneOfTab.length > 0 && (
        <div className="flex flex-col gap-2">
          {noneOfTab.map((x) => (
            <div key={x.tripId} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-separator-border bg-background-primary-default px-5 py-4 shadow-sm">
              <div className="min-w-0 flex-1">
                <p className="text-body-semibold text-text-primary">
                  {x.registrationNumber || x.vehicleId} <span className="ml-1 text-caption-1-medium text-text-tertiary">{x.tripIdStr}</span>
                  <span className="ml-2 rounded-full bg-fill-2 px-2 py-0.5 text-caption-2-semibold text-text-secondary">No in-trip expenses</span>
                  {x.tripCancelled && <span className="ml-1.5 rounded-full border border-danger-border bg-danger-surface px-2 py-0.5 text-caption-2-semibold text-danger-text">Cancelled trip</span>}
                </p>
                <p className="mt-0.5 text-xs text-text-secondary">
                  {x.origin} → {x.destination} · sent by {x.completedBy ?? "—"}{x.completedAt ? ` · ${formatDateTime(x.completedAt)}` : ""}
                  {x.status === "verified" && x.decidedBy && <> · verified by {x.decidedBy}</>}
                  {x.status === "returned" && <> · sent back{x.returnReason ? `: "${x.returnReason}"` : ""}</>}
                </p>
              </div>
              {x.status === "complete" && (
                <div className="flex items-center gap-2">
                  <button type="button" disabled={noneBusy === x.tripId} onClick={() => { setNoneReason(""); setNoneBack(x); }}
                    className="flex items-center gap-1.5 rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:border-danger-border hover:bg-danger-surface-strong hover:text-danger-text disabled:opacity-50">
                    <XCircle className="h-4 w-4" /> Send Back
                  </button>
                  <button type="button" disabled={noneBusy === x.tripId} onClick={() => void verifyNone(x)}
                    className="flex items-center gap-1.5 rounded-lg bg-success-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-success-solid-hover disabled:opacity-50">
                    <CheckCircle className="h-4 w-4" /> Verify
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <Dialog open={noneBack !== null} onClose={() => setNoneBack(null)} title={noneBack ? `Send back ${noneBack.tripIdStr}` : "Send back"}>
        {noneBack && (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-text-secondary">No in-trip expenses were entered. Say what to enter, and Maintenance will type it in on In Trip Maintenance.</p>
            <label className="flex flex-col gap-1.5">
              <span className="text-body-semibold text-text-primary">Reason <span className="text-danger-text">*</span></span>
              <textarea autoFocus rows={3} value={noneReason} onChange={(e) => setNoneReason(e.target.value)}
                placeholder="e.g. The driver says a tyre was changed at Madurai"
                className="w-full resize-none rounded-xl border border-separator-border bg-fill-1 px-4 py-3 text-sm text-text-primary outline-none transition placeholder-text-placeholder focus:border-danger-border-strong focus:bg-background-primary-default focus:ring-2 focus:ring-danger-border" />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setNoneBack(null)}
                className="rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:bg-fill-2">Cancel</button>
              <button type="button" onClick={() => void sendBackNone()} disabled={!noneReason.trim() || noneBusy === noneBack.tripId}
                className="rounded-lg bg-danger-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-danger-solid-hover disabled:opacity-50">
                {noneBusy === noneBack.tripId ? "Sending…" : "Send Back"}
              </button>
            </div>
          </div>
        )}
      </Dialog>

      {shown.length === 0 && (kind !== "intrip" || noneOfTab.length === 0) ? (
        <EmptyState size="compact" illustration="not-found"
          title={search ? "No requests match this search" : `No ${filter === "all" ? "" : filter.toLowerCase()} ${kind === "intrip" ? "in-trip expenses" : "requests"}`}
          description={kind === "intrip"
            ? (filter === "Pending"
              ? "In-trip expenses sent for verification on In Trip Maintenance appear here"
              : "In-trip expenses entered on In Trip Maintenance appear here")
            : "Records from the maintenance form and trip-sheet repairs appear here for approval"}
          className="rounded-2xl border border-separator-border bg-background-primary-default" />
      ) : (
        <div className="flex flex-col gap-4">
          {shown.map((r) => (
            <MaintenanceRequestCard
              key={r.id}
              req={r}
              onProofs={setProofsFor}
              footer={footerFor(r)}
            />
          ))}
        </div>
      )}

      <MaintenanceRecordSheet job={hubJob} readOnly onClose={() => setHubJob(null)} />
      <Dialog open={rejecting !== null} onClose={() => setRejecting(null)} title={rejecting && isInTrip(rejecting) ? `Send back ${rejecting.tripIdStr}'s in-trip expenses` : "Reject maintenance record"}>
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
                {busyId === rejecting.id ? "Saving…" : isInTrip(rejecting) ? "Send Back" : "Reject"}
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
