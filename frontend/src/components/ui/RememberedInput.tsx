"use client";

import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { RiCloseLine as X, RiHistoryLine as Past } from "@remixicon/react";
import { rememberedApi, type RememberedEntry } from "@/lib/api";
import { inputClass } from "@/components/ui/Field";
import { cx } from "@/utils/cx";

/**
 * A text box with a shared drop-down of what people typed before (2026-12-08,
 * first used for Maintenance Location). Kept in the database, one list per box
 * for everyone (backend/routers/remembered.py). Past entries drop down as they
 * type, newest first, each with its own × to remove it from the list.
 *
 * Entries are added with rememberEntries() when the form is submitted, not as
 * the user types, so half-typed words never end up in the list.
 */

/** Add these values to the shared list (newest first, no repeats ignoring case). */
export function rememberEntries(list: string, values: string[]): Promise<unknown> {
  const clean = values.map((v) => v.trim()).filter(Boolean);
  return clean.length ? rememberedApi.add(list, clean).catch(() => {}) : Promise.resolve();
}

type Props = {
  /** Which list this box uses, e.g. "maintenance_location". */
  list: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
};

export function RememberedInput({ list, value, onChange, placeholder, disabled, className, ...rest }: Props) {
  const [items, setItems] = useState<RememberedEntry[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [style, setStyle] = useState<CSSProperties>({});
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  // Fetched on open: someone else may have added or removed entries since.
  useEffect(() => {
    if (!open) return;
    let live = true;
    rememberedApi.list(list).then((rows) => { if (live) setItems(rows); }).catch(() => {});
    return () => { live = false; };
  }, [open, list]);

  const typed = value.trim().toLowerCase();
  const shown = items.filter((x) => (typed ? x.value.toLowerCase().includes(typed) && x.value.toLowerCase() !== typed : true));

  // Placed with position:fixed in a portal so dialogs' overflow can't clip it.
  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = boxRef.current?.getBoundingClientRect();
      if (!r) return;
      const below = window.innerHeight - r.bottom;
      const up = below < 220 && r.top > below;
      setStyle({
        position: "fixed", left: r.left, width: r.width, zIndex: 9999,
        ...(up ? { bottom: window.innerHeight - r.top + 6, maxHeight: Math.min(r.top - 20, 260) }
          : { top: r.bottom + 6, maxHeight: Math.min(below - 20, 260) }),
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  function pick(v: string) {
    onChange(v);
    setOpen(false);
    setActive(-1);
  }

  function forget(entry: RememberedEntry) {
    setItems((prev) => prev.filter((x) => x.id !== entry.id));
    setActive(-1);
    rememberedApi.remove(list, entry.id).catch((err: unknown) => {
      // Someone else already removed it: fine. Otherwise put it back.
      if (err instanceof Error && /already removed/i.test(err.message)) return;
      setItems((prev) => (prev.some((x) => x.id === entry.id) ? prev : [...prev, entry]));
    });
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (!open || shown.length === 0) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => (i + 1) % shown.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => (i <= 0 ? shown.length - 1 : i - 1)); }
    else if (e.key === "Enter" && active >= 0) { e.preventDefault(); pick(shown[active].value); }
    else if (e.key === "Escape") { setOpen(false); setActive(-1); }
  }

  return (
    <div ref={boxRef} className="relative w-full">
      <input
        type="text"
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        autoComplete="off"
        aria-label={rest["aria-label"]}
        role="combobox"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={open && shown.length > 0}
        onChange={(e) => { onChange(e.target.value); setOpen(true); setActive(-1); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        className={cx(inputClass, className)}
      />
      {open && !disabled && shown.length > 0 && typeof document !== "undefined" &&
        createPortal(
          <ul
            id={listId}
            role="listbox"
            style={style}
            // Keep focus in the input while clicking rows and × buttons.
            onMouseDown={(e) => e.preventDefault()}
            className="overflow-y-auto rounded-xl border border-separator-border bg-background-primary-default p-1 shadow-[0_10px_40px_rgba(0,0,0,0.12)] animate-dropdown custom-scrollbar"
          >
            {shown.map((x, i) => (
              <li key={x.id} role="option" aria-selected={i === active}
                className={cx("flex items-center gap-2 rounded-lg pl-3 pr-1 transition duration-150",
                  i === active ? "bg-fill-3" : "hover:bg-fill-3")}>
                <Past className="size-3.5 shrink-0 text-text-tertiary" aria-hidden />
                <button type="button" onClick={() => pick(x.value)} className="min-w-0 flex-1 truncate py-2 text-left text-sm text-text-primary">
                  {x.value}
                </button>
                <button type="button" onClick={() => forget(x)} aria-label={`Remove "${x.value}" from the list`} title="Remove from the list"
                  className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-tertiary transition-colors hover:bg-danger-surface-strong hover:text-danger-text">
                  <X className="size-4" />
                </button>
              </li>
            ))}
          </ul>,
          document.body,
        )}
    </div>
  );
}
