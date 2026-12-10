"use client";

import {
  RiSendPlaneLine as Sent, RiCheckLine as Got, RiArrowGoBackLine as Back, RiCheckDoubleLine as Done,
  RiHandHeartLine as Kept,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import type { DocumentMovement } from "@/lib/api";
import { formatDate, formatDateTime } from "@/lib/format-date";
import { cn } from "@/lib/utils";

/** Document Movement → View (2026-12-09): everything about one movement and
 *  where it stands, step by step. */
export function DocumentMovementView({ movement: m, onClose }: { movement: DocumentMovement | null; onClose: () => void }) {
  if (!m) return null;

  type Step = { icon: typeof Sent; title: string; who: string; waiting: string; when: string | null; note?: string | null };
  const steps: Step[] = [
    { icon: Sent, title: "Sent", who: `${m.sender_name} gave the documents to ${m.receiver_name}`, waiting: "", when: m.created_at },
    {
      icon: m.needs_return ? Got : Kept,
      title: m.needs_return ? "Received" : "Received (handed over for good)",
      who: `${m.receiver_name} confirmed they got them`,
      waiting: `Waiting for ${m.receiver_name} to tap "I've got it"`, when: m.received_at,
    },
  ];
  if (m.needs_return) {
    steps.push({ icon: Back, title: "Handed back", who: `${m.receiver_name} gave them back`,
      waiting: `Waiting for ${m.receiver_name} to hand them back`, when: m.handed_back_at, note: m.hand_back_note });
    steps.push({ icon: Done, title: "Return confirmed", who: `${m.returned_by_name ?? m.sender_name} confirmed they're back`,
      waiting: `Waiting for ${m.sender_name} to tap "Received back"`, when: m.returned_at });
  }
  const current = steps.findIndex((s) => !s.when);

  return (
    <Dialog open onClose={onClose} title={m.code} className="sm:max-w-2xl">
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full border border-separator-border bg-fill-1 px-2.5 py-0.5 text-caption-1-semibold text-text-primary">{m.status_label}</span>
          {m.late && <span className="rounded-full bg-danger-solid px-2.5 py-0.5 text-caption-1-semibold text-on-solid">Late</span>}
          {m.truck_reg && <span className="text-sm text-text-secondary">Truck <span className="font-semibold text-text-primary">{m.truck_reg}</span></span>}
        </div>

        <div>
          <p className="mb-2 text-caption-2-semibold uppercase tracking-wide text-text-tertiary">Documents</p>
          <div className="overflow-hidden rounded-xl border border-separator-border">
            <table className="w-full text-left text-sm">
              <thead className="bg-fill-1 text-caption-2-semibold uppercase tracking-wide text-text-tertiary">
                <tr><th className="px-4 py-2">Document</th><th className="px-4 py-2">Document ID</th></tr>
              </thead>
              <tbody className="divide-y divide-separator-border">
                {m.items.map((i, k) => (
                  <tr key={k}><td className="px-4 py-2 text-text-primary">{i.name}</td><td className="px-4 py-2 text-text-secondary">{i.doc_number}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          {[
            ["Reason", m.reason],
            ["Sent by", m.sender_name],
            ["Sent to", m.receiver_name],
            ["Date sent", formatDate(m.sent_date)],
            ["Comes back", m.needs_return ? "Yes" : "No, handed over for good"],
            ...(m.needs_return ? [["Should come back by", formatDate(m.expected_return)]] : []),
          ].map(([k, v]) => (
            <div key={k} className={k === "Reason" ? "sm:col-span-2" : undefined}>
              <dt className="text-caption-2-semibold uppercase tracking-wide text-text-tertiary">{k}</dt>
              <dd className={cn("mt-0.5 break-words text-text-primary", k === "Should come back by" && m.late && "font-semibold text-danger-text")}>{v}</dd>
            </div>
          ))}
        </dl>

        <div>
          <p className="mb-3 text-caption-2-semibold uppercase tracking-wide text-text-tertiary">Where it stands</p>
          <ol className="flex flex-col">
            {steps.map((s, i) => {
              const done = !!s.when;
              const next = i === current;
              const Icon = s.icon;
              return (
                <li key={s.title} className="relative flex gap-3 pb-4 last:pb-0">
                  {i < steps.length - 1 && (
                    <span className={cn("absolute left-4 top-8 h-[calc(100%-2rem)] w-px", done ? "bg-success-solid" : "bg-separator-border")} />
                  )}
                  <span className={cn("relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full border",
                    done ? "border-success-solid bg-success-solid text-on-solid"
                      : next ? "border-accent-solid bg-accent-surface text-accent-text"
                      : "border-separator-border bg-fill-1 text-text-tertiary")}>
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 pt-1">
                    <p className={cn("text-body-medium", done ? "text-text-primary" : next ? "text-accent-text" : "text-text-tertiary")}>
                      {s.title}
                    </p>
                    <p className="text-xs text-text-secondary">{done ? `${s.who} · ${formatDateTime(s.when)}` : next ? s.waiting : "Not yet"}</p>
                    {s.note && <p className="mt-1 text-xs text-text-tertiary">Note: {s.note}</p>}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    </Dialog>
  );
}
