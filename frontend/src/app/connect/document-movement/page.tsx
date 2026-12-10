"use client";

import { useEffect, useMemo, useState } from "react";
import {
  RiFileTransferLine as PageIcon, RiAddLine as Plus, RiPencilLine as Edit, RiDeleteBinLine as Trash,
  RiCheckLine as Check, RiArrowGoBackLine as HandBack, RiCheckDoubleLine as CheckDouble, RiEyeLine as Eye,
} from "@remixicon/react";
import { documentMovementsApi, type DocumentMovement } from "@/lib/api";
import { confirmAction, confirmDelete, showError, showSuccess } from "@/lib/feedback";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { PillSearch } from "@/components/ui/PillSearch";
import { EmptyState } from "@/components/ui/EmptyState";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClassLower } from "@/components/ui/Field";
import { DocumentMovementDialog } from "@/components/documents/DocumentMovementDialog";
import { EditHistoryButton } from "@/components/maintenance/HubEditHistory";
import { formatDate, formatDateTime } from "@/lib/format-date";
import { cn } from "@/lib/utils";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { DocumentMovementView } from "@/components/documents/DocumentMovementView";

// Connect → Document Movement (2026-12-09): documents handed from one person to
// another. The sender creates it, the receiver taps "I've got it", hands them
// back, and the sender taps "Received back". Everyone sees what they sent or
// received; Admin sees all (backend routers/document_movements.py).

type Tab = "active" | "returned" | "kept";
const TABS: { key: Tab; label: string }[] = [
  { key: "active", label: "Out now" },
  { key: "returned", label: "Returned" },
  { key: "kept", label: "Handed over" },
];
const tabOf = (m: DocumentMovement): Tab => (m.status === "returned" ? "returned" : m.status === "kept" ? "kept" : "active");

const STATUS_TONE: Record<DocumentMovement["status"], string> = {
  sent: "bg-warning-surface text-warning-text border-warning-border",
  received: "bg-accent-surface text-accent-text border-accent-border",
  returning: "bg-warning-surface text-warning-text border-warning-border",
  returned: "bg-success-surface text-success-text border-success-border",
  kept: "bg-fill-2 text-text-secondary border-separator-border",
};

const actionBtn = "flex items-center gap-1 whitespace-nowrap rounded-full px-3 py-1.5 text-caption-1-semibold transition disabled:opacity-50";

export default function DocumentMovementPage() {
  const [rows, setRows] = useState<DocumentMovement[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [tab, setTab] = useState<Tab>("active");
  const [search, setSearch] = useState("");
  // Date sent, from – to (empty: any date).
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [viewing, setViewing] = useState<DocumentMovement | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<DocumentMovement | null>(null);
  const [handingBack, setHandingBack] = useState<DocumentMovement | null>(null);
  const [note, setNote] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);

  useEffect(() => {
    documentMovementsApi.list()
      .then(setRows)
      .catch(() => showError("Couldn't refresh the document movements — showing last known data."))
      .finally(() => setLoading(false));
  }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey((k) => k + 1), 15000);
  useWebSocketEvent("document_movement_updated", () => setRefreshKey((k) => k + 1));

  const inDates = useMemo(
    () => rows.filter((m) => (!dateFrom || m.sent_date >= dateFrom) && (!dateTo || m.sent_date <= dateTo)),
    [rows, dateFrom, dateTo],
  );
  const counts = useMemo(() => {
    const c: Record<Tab, number> = { active: 0, returned: 0, kept: 0 };
    for (const m of inDates) c[tabOf(m)] += 1;
    return c;
  }, [inDates]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return inDates.filter((m) => tabOf(m) === tab && (!q || [
      m.code, m.reason, m.sender_name, m.receiver_name, m.truck_reg, m.status_label,
      ...m.items.flatMap((i) => [i.name, i.doc_number]),
    ].some((v) => (v ?? "").toLowerCase().includes(q))));
  }, [inDates, tab, search]);

  function put(m: DocumentMovement) {
    setRows((p) => [m, ...p.filter((x) => x.id !== m.id)].sort((a, b) => b.id - a.id));
  }

  async function run(m: DocumentMovement, work: () => Promise<DocumentMovement>, done: string) {
    setBusyId(m.id);
    try {
      put(await work());
      showSuccess(done);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't do that. Please try again.");
      setRefreshKey((k) => k + 1);
    } finally {
      setBusyId(null);
    }
  }

  async function receive(m: DocumentMovement) {
    const { isConfirmed } = await confirmAction(
      `Got the documents from ${m.sender_name}?`,
      `${m.items.map((i) => i.name).join(", ")}. Confirm only once they're in your hands.`,
      "I've got it",
    );
    if (isConfirmed) await run(m, () => documentMovementsApi.receive(m.id), `${m.code}: you've confirmed you got the documents.`);
  }

  async function confirmReturn(m: DocumentMovement) {
    const { isConfirmed } = await confirmAction(
      `Got the documents back from ${m.receiver_name}?`,
      `${m.items.map((i) => i.name).join(", ")}. Check them before confirming.`,
      "Received back",
    );
    if (isConfirmed) await run(m, () => documentMovementsApi.confirmReturn(m.id), `${m.code}: documents back with you.`);
  }

  async function remove(m: DocumentMovement) {
    const { isConfirmed } = await confirmDelete(m.code);
    if (!isConfirmed) return;
    setBusyId(m.id);
    try {
      await documentMovementsApi.remove(m.id);
      setRows((p) => p.filter((x) => x.id !== m.id));
      showSuccess(`${m.code} deleted.`);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't delete it. Please try again.");
    } finally {
      setBusyId(null);
    }
  }

  async function handBack(e: React.FormEvent) {
    e.preventDefault();
    const m = handingBack;
    if (!m) return;
    setHandingBack(null);
    await run(m, () => documentMovementsApi.handBack(m.id, note.trim()), `${m.code}: handed back. ${m.sender_name} will confirm.`);
  }

  if (loading) return <PageSkeleton />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <PageIcon className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Document Movement</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Track documents as they move between people and offices</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
        <EditHistoryButton title="Document Movement" load={documentMovementsApi.editHistory} />
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
        >
          <Plus className="h-4 w-4" />
          Create Document Movement
        </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <PillSearch placeholder="Search by document, ID, person, truck, reason…" value={search} onChange={setSearch} />
        <div role="tablist" aria-label="Filter document movements" className="flex items-center gap-1 rounded-xl border border-separator-border bg-fill-1 p-1">
          {TABS.map((t) => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
              className={cn("flex items-center rounded-lg px-3 py-1.5 text-caption-1-semibold transition-colors",
                tab === t.key ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary")}>
              {t.label}
              {counts[t.key] > 0 && (
                <span className="ml-1.5 rounded-full bg-fill-3 px-1.5 py-px text-caption-2-semibold text-text-secondary">{counts[t.key]}</span>
              )}
            </button>
          ))}
        </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <DateRangePill from={dateFrom} to={dateTo} onFromChange={setDateFrom} onToChange={setDateTo}
            fromPlaceholder="Sent from" toPlaceholder="Sent to" />
          {dateFrom && dateTo && dateFrom > dateTo ? (
            <span className="text-caption-1-regular text-text-tertiary">Fix the dates to view the report</span>
          ) : (
            <ReportViewButton
              path="/exports/resource-report"
              filename="Document_Movement.xlsx"
              title={`Document Movement Report — ${dateFrom || dateTo ? `${dateFrom ? formatDate(dateFrom) : "start"} to ${dateTo ? formatDate(dateTo) : "today"}` : "all time"}${search.trim() ? ` — "${search.trim()}"` : ""}`}
              params={{ kind: "docmove", ...(dateFrom ? { from_date: dateFrom } : {}), ...(dateTo ? { to_date: dateTo } : {}), ...(search.trim() ? { search: search.trim() } : {}) }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
          )}
        </div>
      </div>

      {shown.length === 0 ? (
        <EmptyState
          illustration={rows.length === 0 ? "no-data" : "not-found"}
          title={rows.length === 0 ? "No document movements yet" : search || dateFrom || dateTo ? "Nothing matches these filters" : `Nothing in ${TABS.find((t) => t.key === tab)?.label}`}
          description={rows.length === 0 ? "Documents you send or receive show up here." : undefined}
        />
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-separator-border bg-background-primary-default shadow-sm">
          <table className="w-full min-w-[960px] text-left text-sm">
            <thead className="bg-fill-1 text-caption-2-semibold uppercase tracking-wide text-text-tertiary">
              <tr className="border-b border-separator-border">
                <th className="px-4 py-3">ID</th>
                <th className="px-3 py-3">Documents</th>
                <th className="px-3 py-3">Reason</th>
                <th className="px-3 py-3">From → To</th>
                <th className="px-3 py-3">Sent · Back by</th>
                <th className="px-3 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-separator-border">
              {shown.map((m) => (
                <tr key={m.id} className="align-top">
                  <td className="whitespace-nowrap px-4 py-3">
                    <span className="font-semibold text-text-primary">{m.code}</span>
                    {m.truck_reg && <span className="block text-xs text-text-tertiary">{m.truck_reg}</span>}
                  </td>
                  <td className="px-3 py-3">
                    {m.items.map((i, k) => (
                      <p key={k} className="text-text-primary">
                        {i.name} <span className="text-xs text-text-tertiary">· {i.doc_number}</span>
                      </p>
                    ))}
                  </td>
                  <td className="max-w-[220px] px-3 py-3 text-text-secondary">
                    <p className="break-words">{m.reason}</p>
                    {m.hand_back_note && <p className="mt-1 text-xs text-text-tertiary">Hand-back note: {m.hand_back_note}</p>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3">
                    <span className="text-text-primary">{m.sender_name}</span>
                    <span className="block text-xs text-text-tertiary">→ {m.receiver_name}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 tabular-nums">
                    <span className="text-text-primary">{formatDate(m.sent_date)}</span>
                    <span className={cn("block text-xs", m.late ? "font-semibold text-danger-text" : "text-text-tertiary")}>
                      {m.needs_return ? `Back by ${formatDate(m.expected_return)}` : "Not coming back"}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={cn("inline-flex rounded-full border px-2 py-0.5 text-caption-1-semibold", STATUS_TONE[m.status])}>{m.status_label}</span>
                      {m.late && <span className="inline-flex rounded-full bg-danger-solid px-2 py-0.5 text-caption-2-semibold text-on-solid">Late</span>}
                    </div>
                    <span className="mt-1 block text-xs text-text-tertiary">
                      {m.status === "returned" ? `Back ${formatDateTime(m.returned_at)}`
                        : m.status === "returning" ? `Handed back ${formatDateTime(m.handed_back_at)}`
                        : m.received_at ? `Got it ${formatDateTime(m.received_at)}` : "Not confirmed yet"}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap justify-end gap-1.5">
                      <button type="button" onClick={() => setViewing(m)} title="View"
                        className={cn(actionBtn, "border border-separator-border text-text-primary hover:bg-fill-2")}>
                        <Eye className="h-3.5 w-3.5" /> View
                      </button>
                      {m.can_receive && (
                        <button type="button" disabled={busyId === m.id} onClick={() => receive(m)}
                          className={cn(actionBtn, "bg-accent-solid text-on-solid hover:bg-accent-solid-hover")}>
                          <Check className="h-3.5 w-3.5" /> I&apos;ve got it
                        </button>
                      )}
                      {m.can_hand_back && (
                        <button type="button" disabled={busyId === m.id} onClick={() => { setNote(""); setHandingBack(m); }}
                          className={cn(actionBtn, "bg-accent-solid text-on-solid hover:bg-accent-solid-hover")}>
                          <HandBack className="h-3.5 w-3.5" /> Hand back
                        </button>
                      )}
                      {m.can_confirm_return && (
                        <button type="button" disabled={busyId === m.id} onClick={() => confirmReturn(m)}
                          className={cn(actionBtn, "bg-success-solid text-on-solid hover:bg-success-solid-hover")}>
                          <CheckDouble className="h-3.5 w-3.5" /> Received back
                        </button>
                      )}
                      {m.can_edit && (
                        <>
                          <button type="button" disabled={busyId === m.id} onClick={() => setEditing(m)} title="Edit"
                            className={cn(actionBtn, "border border-separator-border text-text-primary hover:bg-fill-2")}>
                            <Edit className="h-3.5 w-3.5" /> Edit
                          </button>
                          <button type="button" disabled={busyId === m.id} onClick={() => remove(m)} title="Delete"
                            className={cn(actionBtn, "border border-separator-border text-danger-text hover:bg-danger-surface-strong")}>
                            <Trash className="h-3.5 w-3.5" /> Delete
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <DocumentMovementView movement={viewing ? rows.find((x) => x.id === viewing.id) ?? viewing : null} onClose={() => setViewing(null)} />

      <DocumentMovementDialog
        open={creating || editing !== null}
        editing={editing}
        onClose={() => { setCreating(false); setEditing(null); }}
        onSaved={(m) => {
          put(m);
          showSuccess(editing ? `${m.code} updated.` : `${m.code} created. ${m.receiver_name} will confirm once they have the documents.`);
          setCreating(false);
          setEditing(null);
          setTab("active");
        }}
      />

      <Dialog open={handingBack !== null} onClose={() => setHandingBack(null)} title={`Hand back ${handingBack?.code ?? ""}`} className="sm:max-w-md">
        <form onSubmit={handBack} className="flex flex-col gap-4">
          <p className="text-sm text-text-secondary">
            Giving the documents back to <span className="font-semibold text-text-primary">{handingBack?.sender_name}</span>. They&apos;ll confirm once they have them.
          </p>
          <Field label="Note (optional)">
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000}
              placeholder="e.g. RTO kept the old RC; the new one comes next week" className={inputClassLower} />
          </Field>
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => setHandingBack(null)}
              className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
              Cancel
            </button>
            <button type="submit"
              className="btn-interactive rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover">
              Hand back
            </button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
