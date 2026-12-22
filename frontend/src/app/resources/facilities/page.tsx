"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { RiBuilding4Line as Facility, RiHistoryLine as History } from "@remixicon/react";
import { cfsYardApi, deletionApprovalsApi, editApprovalsApi, type CfsYardEditEventRow } from "@/lib/api";
import { facilityNoun, type CfsYardEntry } from "@/types/cfs-yard";
import type { EditApprovalRequest } from "@/types/edit-approval";
import { useAuth } from "@/context/AuthContext";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { Segmented } from "@/components/ui/Segmented";
import { Dialog } from "@/components/ui/Dialog";
import { PillSearch } from "@/components/ui/PillSearch";
import { EmptyState } from "@/components/ui/EmptyState";
import { PagedTbody } from "@/components/ui/PagedTbody";
import { FacilityList, type FacilityView } from "@/components/facilities/FacilityList";
import { FacilityDeletionReasonDialog } from "@/components/facilities/FacilityDeletionReasonDialog";
import { formatDateTime } from "@/lib/format-date";
import { showError, showSuccess } from "@/lib/feedback";
import { cn } from "@/lib/utils";
import { hasRole } from "@/lib/roles";
import { ResourceReportButton } from "@/components/reports/ResourceReportButton";

const EditRequestDialog = dynamic(() => import("@/components/attendance/EditRequestDialog").then((m) => m.EditRequestDialog));

/** Who opens Our Facilities (also lib/nav-config.ts and backend routers/cfs_yard.py). */
const ALLOWED_ROLES = ["Admin", "Commercial Manager", "Assistant Commercial Manager"];

type Tab = "CFS" | "YARD" | "FUEL";

const EVENT_TONE: Record<CfsYardEditEventRow["event"], string> = {
  Created: "bg-success-surface-strong text-success-text",
  Edited: "bg-accent-surface-strong text-accent-text",
  Deleted: "bg-danger-surface-strong text-danger-text",
  Restored: "bg-purple-surface-strong text-purple-text",
  "Permanently Deleted": "bg-fill-3 text-text-primary",
};

/**
 * Resource Hub → Our Facilities: the CFS and Yard lists the Assign Trip form
 * picks from (View All CFS / View All Yard), and the Fuel Stations the fuel
 * logs pick from (2026-12-20; a new name typed in a fuel log lands here too). Admin manages them directly; the
 * Commercial Managers add directly, rename after an approved edit request and
 * delete through a deletion request. Edit History (Admin) logs every change.
 */
export default function OurFacilitiesPage() {
  const { user } = useAuth();
  const router = useRouter();
  const role = user?.softwareDesignation ?? "";
  const isAdmin = role === "Admin";
  const allowed = !user || hasRole(role, ALLOWED_ROLES);

  const [tab, setTab] = useState<Tab>("CFS");
  const [view, setView] = useState<FacilityView>("cards");
  const [entries, setEntries] = useState<CfsYardEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [approvals, setApprovals] = useState<EditApprovalRequest[]>([]);
  const [editRequest, setEditRequest] = useState<CfsYardEntry | null>(null);
  const [deleteRequest, setDeleteRequest] = useState<CfsYardEntry | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<CfsYardEditEventRow[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySearch, setHistorySearch] = useState("");

  useEffect(() => { if (!allowed) router.replace("/"); }, [allowed, router]);

  const load = useCallback(() => {
    cfsYardApi.listAll().then(setEntries).catch(() => {}).finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  // Pins saved before pins were named: look each name up once (cached on the
  // server, so it's free after the first time), then show the list again.
  const naming = useRef(new Set<string>());
  useEffect(() => {
    const todo = entries.filter((e) => e.lat != null && !e.pinLabel && !naming.current.has(e.id));
    if (!todo.length) return;
    todo.forEach((e) => naming.current.add(e.id));
    let cancelled = false;
    (async () => {
      let named = 0;
      for (const e of todo) {
        if (cancelled) return;
        try {
          if ((await cfsYardApi.fillPinLabel(e.id)).pinLabel) named++;
        } catch { /* leave it as "Pinned" */ }
      }
      if (named && !cancelled) load();
    })();
    return () => { cancelled = true; };
  }, [entries, load]);

  // A non-Admin's approved edit requests (their Edit buttons turn into a real Edit).
  const loadApprovals = useCallback(() => {
    if (isAdmin || !user) return;
    editApprovalsApi.getMyActive().then(setApprovals).catch(() => {});
  }, [isAdmin, user]);
  useEffect(() => { loadApprovals(); }, [loadApprovals]);
  useWebSocketEvent("edit_approval_updated", loadApprovals);

  function canEdit(entry: CfsYardEntry): boolean {
    if (isAdmin) return true;
    return approvals.some((a) =>
      a.resourceType === "CfsYardEntry" && String(a.resourceId) === entry.id && a.action === "Edit" &&
      a.expiresAt != null && new Date(a.expiresAt.endsWith("Z") ? a.expiresAt : a.expiresAt + "Z") > new Date());
  }

  async function sendEditRequest(reason: string) {
    if (!editRequest) return;
    try {
      await editApprovalsApi.create({
        resourceType: "CfsYardEntry",
        resourceId: Number(editRequest.id),
        resourceName: `${facilityNoun(editRequest.kind)} — ${editRequest.name}`,
        action: "Edit",
        reason,
      });
      showSuccess("Edit request sent. You can edit it once Admin approves.");
      setEditRequest(null);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to send the edit request.");
    }
  }

  async function sendDeleteRequest(reason: string) {
    if (!deleteRequest) return;
    await deletionApprovalsApi.create({
      resourceType: "CfsYardEntry",
      resourceId: Number(deleteRequest.id),
      resourceName: `${facilityNoun(deleteRequest.kind)} — ${deleteRequest.name}`,
      reason,
    });
    showSuccess("Deletion request sent. Awaiting Admin approval.");
  }

  function openHistory() {
    setHistoryOpen(true);
    setHistoryLoading(true);
    setHistorySearch("");
    cfsYardApi.listEditEvents().then(setHistory).catch(() => {}).finally(() => setHistoryLoading(false));
  }

  if (!allowed) return null;

  const cfs = entries.filter((e) => e.kind === "CFS");
  const yards = entries.filter((e) => e.kind === "YARD");
  const fuelStations = entries.filter((e) => e.kind === "FUEL");
  const hq = historySearch.trim().toLowerCase();
  const historyShown = hq
    ? history.filter((h) => [h.name, h.actorName, h.detail ?? "", h.event].some((v) => v.toLowerCase().includes(hq)))
    : history;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div data-tour="facilities-header" className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <Facility className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Our Facilities</h1>
            <p className="mt-0.5 text-sm text-text-secondary">The CFS and yards trips pick from, in one place</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          {isAdmin && (
            <button
              type="button"
              onClick={openHistory}
              className="flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
            >
              <History className="h-4 w-4" />
              Edit History
            </button>
          )}
          <ResourceReportButton kind="facilities" title="Our Facilities Report" filename="Our_Facilities.xlsx" />
        </div>
      </div>

      <div data-tour="facilities-tabs">
        <Segmented<Tab>
          value={tab}
          onChange={setTab}
          label="Facility type"
          size="md"
          options={[
            { value: "CFS", label: "CFS", count: cfs.length },
            { value: "YARD", label: "Yards", count: yards.length },
            { value: "FUEL", label: "Fuel Stations", count: fuelStations.length },
          ]}
        />
      </div>

      <FacilityList
        key={tab}
        kind={tab}
        entries={tab === "CFS" ? cfs : tab === "YARD" ? yards : fuelStations}
        loading={loading}
        isAdmin={isAdmin}
        canEdit={canEdit}
        onRequestEdit={setEditRequest}
        onRequestDelete={setDeleteRequest}
        onChanged={() => { load(); loadApprovals(); }}
        view={view}
        onViewChange={setView}
      />

      {editRequest && (
        <EditRequestDialog
          open
          resourceType="CfsYardEntry"
          resourceName={`${facilityNoun(editRequest.kind)} — ${editRequest.name}`}
          action="Edit"
          onSubmit={sendEditRequest}
          onClose={() => setEditRequest(null)}
        />
      )}
      {deleteRequest && (
        <FacilityDeletionReasonDialog
          entry={deleteRequest}
          onClose={() => setDeleteRequest(null)}
          onSubmit={sendDeleteRequest}
        />
      )}

      {/* Edit History (Admin): every add, rename, delete and restore of a CFS or yard. */}
      <Dialog open={historyOpen} onClose={() => setHistoryOpen(false)} title="Edit History" className="sm:max-w-3xl">
        <div className="flex flex-col gap-4">
          <PillSearch placeholder="Search by name, who, or what changed…" value={historySearch} onChange={setHistorySearch} />
          {historyLoading ? (
            <p className="py-8 text-center text-sm text-text-tertiary">Loading history…</p>
          ) : historyShown.length === 0 ? (
            <EmptyState size="compact" illustration={history.length === 0 ? "all-done" : "not-found"} title={history.length === 0 ? "No changes logged yet" : "No history matches this search"} />
          ) : (
            <div className="max-h-[60vh] overflow-auto rounded-lg border border-separator-border">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-fill-1">
                  <tr className="border-b border-separator-border">
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Facility</th>
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Change</th>
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">By</th>
                    <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">When</th>
                  </tr>
                </thead>
                <PagedTbody className="divide-y divide-separator-border" items={historyShown}>
                  {(h) => (
                    <tr key={h.id}>
                      <td className="px-3 py-2">
                        <p className="font-semibold text-text-primary">{h.name}</p>
                        <p className="text-[11px] text-text-tertiary">{facilityNoun(h.kind)}</p>
                      </td>
                      <td className="px-3 py-2">
                        <span className={cn("inline-flex rounded-full px-2 py-0.5 text-caption-2-semibold", EVENT_TONE[h.event])}>{h.event}</span>
                        {h.detail && <p className="mt-0.5 text-[11px] text-text-tertiary">{h.detail}</p>}
                      </td>
                      <td className="px-3 py-2 text-text-secondary">
                        {h.actorName}
                        {h.actorRole && <span className="text-[11px] text-text-tertiary"> ({h.actorRole})</span>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-text-secondary">{formatDateTime(h.createdAt)}</td>
                    </tr>
                  )}
                </PagedTbody>
              </table>
            </div>
          )}
        </div>
      </Dialog>
    </div>
  );
}
