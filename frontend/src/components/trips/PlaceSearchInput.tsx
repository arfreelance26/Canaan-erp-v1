"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  RiLoader4Line as Loader2,
  RiMapPin2Line as MapPin,
  RiEditLine as Pencil,
  RiAddLine as Plus,
  RiCheckLine as Check,
} from "@remixicon/react";
import { placesApi, type ListPlace } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { cn } from "@/lib/utils";

interface Props {
  /** The state to search in (the list's name); nothing is searched without one. */
  state: string;
  value: string;
  /** true: picked from the list. false: used as typed. null: not set by this box. */
  picked: boolean | null;
  onPick: (place: ListPlace) => void;
  /** Typing (or "Use as typed"): the text, not from the list. */
  onType: (text: string) => void;
  required?: boolean;
  placeholder?: string;
  /** Admin: "Add to the place list". */
  canAdd?: boolean;
}

/** Origin / Destination Location when typed: searches that state's places
 * (India Post list + ours) as you type, spelling slips included. */
export function PlaceSearchInput({ state, value, picked, onPick, onType, required, placeholder, canAdd }: Props) {
  const [open, setOpen] = useState(false);
  const [hits, setHits] = useState<ListPlace[]>([]);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const [style, setStyle] = useState<React.CSSProperties>({});
  const [mounted, setMounted] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typed = value.trim();

  useEffect(() => { setMounted(true); return () => { if (blurTimer.current) clearTimeout(blurTimer.current); }; }, []);

  // Search as you type (a short pause), in this state only.
  useEffect(() => {
    if (!open || !state || typed.length < 2) { setHits([]); setLoading(false); return; }
    let stale = false;
    setLoading(true);
    const t = setTimeout(() => {
      placesApi.search(state, typed)
        .then((r) => { if (!stale) { setHits(r); setActive(0); } })
        .catch(() => { if (!stale) setHits([]); })
        .finally(() => { if (!stale) setLoading(false); });
    }, 250);
    return () => { stale = true; clearTimeout(t); };
  }, [open, state, typed]);

  const place = () => {
    const r = boxRef.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom;
    const up = below < 260 && r.top > below;
    setStyle({
      position: "fixed", left: r.left, width: Math.max(r.width, 280), zIndex: 9999,
      ...(up ? { bottom: window.innerHeight - r.top + 6, maxHeight: Math.min(r.top - 20, 320) }
        : { top: r.bottom + 6, maxHeight: Math.min(below - 20, 320) }),
    });
  };
  useEffect(() => {
    if (!open) return;
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [open]);

  const exact = hits.some((h) => h.name === typed.toUpperCase());
  const showTyped = typed.length >= 2 && !exact;
  const rows = hits.length + (showTyped ? 1 : 0) + (showTyped && canAdd ? 1 : 0);

  function pick(h: ListPlace) {
    onPick(h);
    setOpen(false);
  }
  async function addToList() {
    try {
      const h = await placesApi.add({ name: typed, state });
      pick(h);
    } catch (e) {
      showError(e instanceof Error ? e.message : "Couldn't add the place.");
    }
  }
  function choose(i: number) {
    if (i < hits.length) pick(hits[i]);
    else if (i === hits.length && showTyped) { onType(typed.toUpperCase()); setOpen(false); }
    else if (showTyped && canAdd) void addToList();
  }

  return (
    <div ref={boxRef} className="relative w-full">
      <div className={cn(
        "flex w-full items-center gap-2 rounded-lg border bg-background-primary-default px-3 py-2 shadow-[0_2px_10px_rgba(0,0,0,0.04)] transition",
        open ? "border-accent-border-strong ring-4 ring-accent-solid/10" : "border-separator-border hover:border-accent-border/80",
      )}>
        {picked ? <MapPin className="h-4 w-4 shrink-0 text-success-text" /> : null}
        <input
          type="text"
          required={required}
          value={value}
          onChange={(e) => { onType(e.target.value); setOpen(true); }}
          onFocus={() => { if (blurTimer.current) clearTimeout(blurTimer.current); setOpen(true); }}
          onBlur={() => { blurTimer.current = setTimeout(() => setOpen(false), 150); }}
          onKeyDown={(e) => {
            if (!open || rows === 0) return;
            if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, rows - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (e.key === "Enter") { e.preventDefault(); choose(active); }
            else if (e.key === "Escape") setOpen(false);
          }}
          placeholder={state ? placeholder ?? "Type to search places" : "Pick the state first"}
          className="w-full bg-transparent text-[14px] font-medium uppercase text-text-primary placeholder:normal-case placeholder:text-text-placeholder focus:outline-none"
          autoComplete="off"
        />
        {loading && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-text-tertiary" />}
      </div>

      {open && mounted && state && typed.length >= 2 && (rows > 0 || !loading) && createPortal(
        <div
          style={style}
          className="overflow-y-auto rounded-xl border border-separator-border bg-background-primary-default p-1 shadow-[0_10px_40px_rgba(0,0,0,0.12)] custom-scrollbar"
          onMouseDown={(e) => e.preventDefault()}
        >
          {hits.map((h, i) => (
            <button
              key={`${h.name}-${h.district}-${i}`}
              type="button"
              onClick={() => choose(i)}
              onMouseEnter={() => setActive(i)}
              className={cn("flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left", active === i ? "bg-fill-3" : "")}
            >
              <MapPin className={cn("h-4 w-4 shrink-0", h.lat != null ? "text-success-text" : "text-text-tertiary")} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body-semibold text-text-primary">{h.name}</span>
                <span className="block truncate text-xs text-text-tertiary">
                  {h.kind === "district" ? "District" : h.district}
                  {h.kind === "alias" ? " · also called" : ""}
                  {h.pincode ? ` · ${h.pincode}` : ""}
                </span>
              </span>
              {(h.kind === "added" || h.kind === "facility" || h.kind === "route") && (
                <span className="shrink-0 rounded-full bg-accent-surface px-2 py-0.5 text-caption-1-semibold text-accent-text">Ours</span>
              )}
              {h.name === value.trim().toUpperCase() && picked && <Check className="h-4 w-4 shrink-0 text-accent-text" />}
            </button>
          ))}
          {!loading && hits.length === 0 && (
            <p className="px-3 py-2 text-xs text-text-tertiary">No place like that in {state}.</p>
          )}
          {showTyped && (
            <button
              type="button"
              onClick={() => choose(hits.length)}
              onMouseEnter={() => setActive(hits.length)}
              className={cn("mt-1 flex w-full items-center gap-2.5 rounded-lg border-t border-separator-border px-3 py-2 text-left text-xs text-warning-text", active === hits.length ? "bg-fill-3" : "")}
            >
              <Pencil className="h-4 w-4 shrink-0" />
              Use &ldquo;{typed.toUpperCase()}&rdquo; as typed (not from the list; the km may be rough)
            </button>
          )}
          {showTyped && canAdd && (
            <button
              type="button"
              onClick={() => choose(hits.length + 1)}
              onMouseEnter={() => setActive(hits.length + 1)}
              className={cn("flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs text-accent-text", active === hits.length + 1 ? "bg-fill-3" : "")}
            >
              <Plus className="h-4 w-4 shrink-0" />
              Add &ldquo;{typed.toUpperCase()}&rdquo; to the {state} place list
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
