"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { RiCalculatorLine as CalculatorIcon } from "@remixicon/react";
import { cn } from "@/lib/utils";
import { CalculatorPad, type CalcTab } from "./CalculatorPad";
import { INITIAL_STATE, calcReducer, keyAction } from "./calculator-engine";

const TAB_KEY = "canaan.calc.tab";

export function CalculatorButton() {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<CalcTab>("basic");
  const [state, dispatch] = useReducer(calcReducer, INITIAL_STATE);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const flashTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Remember the last-used tab (per browser).
  useEffect(() => {
    try {
      if (window.localStorage.getItem(TAB_KEY) === "percent") setTab("percent");
    } catch { /* storage unavailable — Basic is fine */ }
  }, []);

  function switchTab(next: CalcTab) {
    setTab(next);
    try { window.localStorage.setItem(TAB_KEY, next); } catch { /* ignore */ }
  }

  function flash(buttonId: string) {
    setFlashKey(buttonId);
    if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);
    flashTimeoutRef.current = setTimeout(() => setFlashKey(null), 120);
  }

  // Bound once per popover open — dispatch is stable and the reducer keeps
  // every transition atomic, so fast typing can never race a stale closure.
  useEffect(() => {
    if (!open) return;
    function handleKeyDown(e: KeyboardEvent) {
      // The Percentage tab types into its own fields — the keypad shortcuts
      // stay off there, so a keystroke never lands in both. Esc just closes.
      if (tab === "percent") {
        if (e.key === "Escape") setOpen(false);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        dispatch({ type: "RESET" });
        flash("C");
        return;
      }
      const hit = keyAction(e.key);
      if (!hit) return;
      e.preventDefault();
      dispatch(hit.action);
      flash(hit.button);
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, tab]);

  useEffect(() => {
    return () => {
      if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);
    };
  }, []);

  return (
    <div className="relative" ref={containerRef}>
      <button data-tour="calculator"
        type="button"
        aria-label="Calculator"
        onClick={() => setOpen((v) => !v)}
        title="Calculator"
        className={cn(
          "group relative flex h-10 w-10 items-center justify-center rounded-full border shadow-[0_2px_10px_-3px_rgba(0,0,0,0.05)] transition duration-300",
          "hover:shadow-[0_8px_30px_rgb(0,0,0,0.08)] focus:outline-none focus:ring-4",
          open
            ? "border-accent-border-strong bg-accent-surface text-accent-text focus:ring-accent-solid/20"
            : "border-separator-border bg-background-primary-default text-text-secondary hover:border-accent-border hover:bg-accent-surface-strong hover:text-accent-text focus:ring-accent-solid/10"
        )}
      >
        <CalculatorIcon className="h-5 w-5 transition-transform duration-300" />
      </button>

      {open && (
        <div data-calculator="" className="absolute right-0 z-[100] mt-3 w-[280px] origin-top-right rounded-2xl border border-separator-border bg-background-primary-default p-4 shadow-[0_10px_40px_rgba(0,0,0,0.12)]">
          <CalculatorPad state={state} dispatch={dispatch} tab={tab} switchTab={switchTab} flashKey={flashKey} />
        </div>
      )}
    </div>
  );
}
