"use client";

import { useEffect, type RefObject } from "react";
import { RiListCheck2 as ListIcon, RiCloseLine as X, RiErrorWarningLine as WarnIcon } from "@remixicon/react";
import { cn } from "@/lib/utils";
import { useFormCalculatorPanel } from "@/components/ui/FormCalculator";

/** One line in the panel. `field` is the form box's label (as written in its
 *  <Field>), `nth` which one when the label repeats (diesel fills). */
export type TypedRow = {
  label: string;
  value?: string;
  /** A required box that's still empty: shown as "Not filled". */
  missing?: boolean;
  strong?: boolean;
  field?: string;
  nth?: number;
};
export type TypedSection = { title: string; rows: TypedRow[] };

/** The header button, left of the Calculator. Takes turns with the calculator:
 *  opening one closes the other (2026-12-23). Computer screens only. */
export function TypedSoFarToggle({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const calc = useFormCalculatorPanel();
  const calcOpen = calc?.open ?? false;
  // The calculator was opened: this panel makes room.
  useEffect(() => {
    if (calcOpen && open) onOpenChange(false);
  }, [calcOpen, open, onOpenChange]);
  return (
    <button
      type="button"
      onClick={() => {
        if (!open) calc?.setOpen(false);
        onOpenChange(!open);
      }}
      aria-label={open ? "Close what you've typed" : "Show what you've typed"}
      aria-pressed={open}
      title="Typed so far"
      className={cn(
        "hidden size-8 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-border-focus-ring lg:flex",
        open ? "bg-accent-surface text-accent-text" : "text-foreground-icon-tertiary hover:bg-fill-2 hover:text-foreground-icon-primary",
      )}
    >
      <ListIcon className="size-5" />
    </button>
  );
}

/** Scroll the form to the box with this label and put the cursor in it. */
function jumpTo(root: HTMLElement | null, field: string, nth = 0) {
  if (!root) return;
  const heads = Array.from(root.querySelectorAll<HTMLElement>("label > span:first-child, [role=group] > span:first-child"))
    .filter((el) => el.firstChild?.textContent?.trim() === field);
  const box = heads[nth]?.parentElement;
  if (!box) return;
  box.scrollIntoView({ behavior: "smooth", block: "center" });
  const input = box.querySelector<HTMLElement>("input:not([type=hidden]), textarea, button");
  window.setTimeout(() => input?.focus({ preventScroll: true }), 350);
}

/** "What you've typed": everything typed in the form so far, beside it, so it
 *  can be checked without scrolling up and down. Empty optional boxes are left
 *  out; empty required ones say "Not filled". Click a line to go to its box. */
export function TypedSoFarPanel({ sections, formRoot, onClose }: {
  sections: TypedSection[];
  formRoot: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const shown = sections.filter((s) => s.rows.length > 0);
  const missing = shown.reduce((sum, s) => sum + s.rows.filter((r) => r.missing).length, 0);
  return (
    <div className="flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-2xl border border-separator-border bg-background-primary-default shadow-[0_10px_40px_rgba(0,0,0,0.12)]">
      <div className="flex items-start justify-between gap-3 border-b border-separator-border px-4 py-3">
        <div>
          <p className="text-body-semibold text-text-primary">What you&apos;ve typed</p>
          <p className="text-caption-1-regular text-text-tertiary">
            {missing > 0 ? `${missing} required box${missing > 1 ? "es" : ""} not filled yet. ` : ""}Click a line to go to it.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close what you've typed"
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-foreground-icon-tertiary hover:bg-fill-2 hover:text-foreground-icon-primary"
        >
          <X className="size-4" />
        </button>
      </div>
      <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {shown.length === 0 && (
          <p className="px-2 py-6 text-center text-caption-1-regular text-text-tertiary">Nothing typed yet.</p>
        )}
        {shown.map((section) => (
          <section key={section.title} className="mb-2">
            <p className="px-2 pb-1 pt-2 text-caption-2-semibold text-text-tertiary">{section.title}</p>
            <ul className="flex flex-col">
              {section.rows.map((row, i) => (
                <li key={`${row.label}-${i}`}>
                  <button
                    type="button"
                    disabled={!row.field}
                    onClick={() => row.field && jumpTo(formRoot.current, row.field, row.nth)}
                    className="flex w-full items-baseline justify-between gap-3 rounded-lg px-2 py-1.5 text-left transition-colors enabled:hover:bg-fill-2 disabled:cursor-default"
                  >
                    <span className="min-w-0 text-caption-1-regular text-text-secondary">{row.label}</span>
                    {row.missing ? (
                      <span className="flex shrink-0 items-center gap-1 text-caption-1-medium text-warning-text">
                        <WarnIcon className="size-3.5" aria-hidden /> Not filled
                      </span>
                    ) : (
                      <span className={cn("max-w-[60%] break-words text-right tabular-nums text-text-primary",
                        row.strong ? "text-caption-1-semibold" : "text-caption-1-medium")}>{row.value}</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
