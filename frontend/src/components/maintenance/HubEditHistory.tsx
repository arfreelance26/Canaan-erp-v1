"use client";

import { useMemo, useState } from "react";
import { RiHistoryLine as History } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { PillSearch } from "@/components/ui/PillSearch";
import { EmptyState } from "@/components/ui/EmptyState";
import { useAuth } from "@/context/AuthContext";
import { maintenanceJobsApi, type HubEditEvent, type HubPage } from "@/lib/api";
import { formatDateTime } from "@/lib/format-date";
import { cn } from "@/lib/utils";

/**
 * Maintenance Hub → "Edit History" (2026-12-09), for Admin, on Assign, Active,
 * Resolved and In Trip Maintenance: every action on that page — who did it,
 * when, on which record or trip, and what changed. Saved by the server with
 * each action (backend maintenance_hub_history.py), so nothing is missed.
 */

const TITLES: Record<HubPage, string> = {
  assign: "Assign Maintenance", active: "Active Maintenance",
  resolved: "Resolved Maintenance", "in-trip": "In Trip Maintenance",
};

/** The event's colour: removals red, decisions green / orange, edits amber, the rest blue. */
function tone(event: string): string {
  const e = event.toLowerCase();
  if (e.includes("deleted") || e.includes("removed") || e.includes("rejected") || e.includes("sent back")) {
    return "bg-danger-surface text-danger-text border-danger-border";
  }
  if (e.includes("approved") || e.includes("verified") || e.includes("closed")) {
    return "bg-success-surface text-success-text border-success-border";
  }
  if (e.includes("edited") || e.includes("undone") || e.includes("reopened")) {
    return "bg-warning-surface text-warning-text border-warning-border";
  }
  return "bg-accent-surface text-accent-text border-accent-border";
}

/** Maintenance Hub pages: that page's history. */
export function HubEditHistoryButton({ page }: { page: HubPage }) {
  return <EditHistoryButton title={TITLES[page]} load={() => maintenanceJobsApi.editHistory(page)} />;
}

/** Any page whose server keeps the same kind of history (record, truck, action,
 *  what changed, who) — e.g. Document Movement. Admin only. */
export function EditHistoryButton({ title, load }: { title: string; load: () => Promise<HubEditEvent[]> }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<HubEditEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return events;
    return events.filter((e) =>
      [e.record, e.truck, e.event, e.details, e.actor_name, e.actor_role].some((v) => (v ?? "").toLowerCase().includes(q)));
  }, [events, search]);

  if (user?.softwareDesignation !== "Admin") return null;

  function show() {
    setOpen(true);
    setLoading(true);
    setFailed(false);
    load()
      .then(setEvents)
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }

  return (
    <>
      <button
        type="button"
        onClick={show}
        className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
      >
        <History className="h-4 w-4" />
        Edit History
      </button>

      <Dialog open={open} onClose={() => setOpen(false)} title={`Edit History — ${title}`} className="sm:max-w-4xl">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <PillSearch placeholder="Search by record, truck, person or change…" value={search} onChange={setSearch} />
            {!loading && events.length > 0 && (
              <span className="text-caption-1-regular text-text-tertiary">
                {shown.length === events.length ? `${events.length} action${events.length === 1 ? "" : "s"}` : `${shown.length} of ${events.length}`}
              </span>
            )}
          </div>

          {loading ? (
            <p className="py-8 text-center text-sm text-text-tertiary">Loading history…</p>
          ) : failed ? (
            <EmptyState size="compact" illustration="not-found" title="Couldn't load the history" description="Close this and try again." />
          ) : shown.length === 0 ? (
            <EmptyState size="compact" illustration={events.length === 0 ? "no-data" : "not-found"}
              title={events.length === 0 ? `Nothing has been done on ${title} yet` : "No history matches this search"} />
          ) : (
            <div className="max-h-[65vh] overflow-auto rounded-xl border border-separator-border">
              <table className="w-full min-w-[720px] text-left text-sm">
                <thead className="sticky top-0 z-10 bg-fill-1 text-caption-2-semibold uppercase tracking-wide text-text-tertiary">
                  <tr className="border-b border-separator-border">
                    <th className="px-4 py-2.5">When</th>
                    <th className="px-3 py-2.5">Record</th>
                    <th className="px-3 py-2.5">What was done</th>
                    <th className="px-4 py-2.5">By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-separator-border">
                  {shown.map((e) => (
                    <tr key={e.id} className="align-top">
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums text-text-secondary">{formatDateTime(e.created_at)}</td>
                      <td className="whitespace-nowrap px-3 py-3">
                        <span className="font-semibold text-text-primary">{e.record || "—"}</span>
                        {e.truck && <span className="block text-xs text-text-tertiary">{e.truck}</span>}
                      </td>
                      <td className="px-3 py-3">
                        <span className={cn("inline-flex rounded-full border px-2 py-0.5 text-caption-1-semibold", tone(e.event))}>{e.event}</span>
                        {e.details && <p className="mt-1.5 whitespace-pre-line break-words text-xs leading-5 text-text-secondary">{e.details}</p>}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <span className="text-text-primary">{e.actor_name || "—"}</span>
                        {e.actor_role && <span className="block text-xs text-text-tertiary">{e.actor_role}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Dialog>
    </>
  );
}
