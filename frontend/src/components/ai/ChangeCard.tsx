"use client";

import { RiCheckboxCircleLine, RiCloseCircleLine, RiErrorWarningLine, RiLoader4Line } from "@remixicon/react";
import { Button } from "@/components/shadcn/button";
import type { PreparedChange } from "@/lib/ai/erpAgent";

/** "driver_advance_amount" as "Driver advance amount". */
const label = (field: string) => (field.charAt(0).toUpperCase() + field.slice(1)).replaceAll("_", " ");

/** A value as a person reads it. */
function shown(value: unknown): string {
  if (value === null || value === undefined || value === "") return "empty";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.length ? value.map(shown).join("; ") : "none";
  if (typeof value === "object") return Object.entries(value).filter(([, v]) => v !== null && v !== "").map(([k, v]) => `${label(k)} ${shown(v)}`).join(", ") || "empty";
  return String(value);
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/** What a record is called: its code or name. */
export function savedAs(record?: Record<string, unknown>): string | undefined {
  const field = ["trip_id", "registration_number", "name", "code", "code_no", "tyre_number", "title", "driver_id", "staff_id"].find((f) => typeof record?.[f] === "string" && record[f]);
  return field ? String(record?.[field]) : undefined;
}

/** A change the assistant prepared: exactly what will be saved. Nothing is until Save is pressed. */
export function ChangeCard({ change, saving, disabled, onSave, onCancel }: {
  change: PreparedChange; saving: boolean; disabled: boolean; onSave: () => void; onCancel: () => void;
}) {
  const pending = change.status === "pending";
  const removes = change.action.startsWith("DELETE");
  const name = savedAs(change.record);
  // A new record's blank boxes are named together below instead of a line each.
  const values = change.values.filter((v) => v.edit || !isEmpty(v.to));
  const blank = change.leftEmpty.map(label);
  return (
    <section aria-label={change.title} className="flex w-full flex-col gap-3 rounded-3xl border border-border-button-default bg-background-primary-default p-4">
      <header className="flex flex-col gap-0.5">
        <h3 className="text-body-semibold text-text-primary">{change.title}</h3>
        {pending && <p className="text-caption-1-semibold text-warning-text">Not saved yet</p>}
        {name && <p className="font-mono text-caption-1-regular text-text-secondary">{name}</p>}
      </header>

      {change.doneFirst.length > 0 && <p className="text-caption-1-regular text-text-secondary">First: {change.doneFirst.join(", ")}.</p>}
      {values.length > 0 && (
        <dl className="flex flex-col gap-1.5">
          {values.map((v) => (
            <div key={v.field} className="grid grid-cols-2 gap-3 text-caption-1-regular">
              <dt className="text-text-tertiary">{label(v.field)}</dt>
              <dd className="min-w-0 break-words text-text-primary">
                {v.edit && <><span className="sr-only">from </span><del className="text-text-tertiary">{shown(v.from)}</del><span className="sr-only"> to</span>{" "}</>}
                <span className="text-caption-1-semibold tabular-nums">{shown(v.to)}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {blank.length > 0 && <p className="text-caption-1-regular text-text-tertiary">Left empty: {blank.join(", ")}.</p>}
      {pending && change.warnings.map((w) => (
        <p key={w} className="flex gap-2 rounded-xl bg-warning-surface p-2.5 text-caption-1-regular text-warning-text">
          <RiErrorWarningLine className="size-4 shrink-0" aria-hidden /><span className="min-w-0 break-words">{w}</span>
        </p>
      ))}

      <footer role="status" className="flex items-center gap-2">
        {pending ? (
          <>
            <Button size="sm" variant={removes ? "destructive" : "default"} disabled={disabled} onClick={onSave}>
              {saving && <RiLoader4Line className="animate-spin motion-reduce:animate-none" aria-hidden />}
              {saving ? "Saving…" : removes ? "Delete" : "Save"}
            </Button>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={onCancel}>Cancel</Button>
          </>
        ) : change.status === "saved" ? (
          <p className="flex items-center gap-1.5 text-caption-1-semibold text-success-text"><RiCheckboxCircleLine className="size-4" aria-hidden />Saved{change.result && ` · ${change.result}`}</p>
        ) : change.status === "refused" ? (
          <p className="flex gap-1.5 text-caption-1-regular text-text-error-primary"><RiCloseCircleLine className="size-4 shrink-0" aria-hidden />{change.result}</p>
        ) : (
          <p className="text-caption-1-regular text-text-tertiary">{change.status === "cancelled" ? "Cancelled. Nothing was saved." : "Not saved. A newer change took its place."}</p>
        )}
      </footer>
    </section>
  );
}
