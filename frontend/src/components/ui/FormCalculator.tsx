"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { RiCalculatorLine as CalcIcon, RiCloseLine as X, RiArrowLeftDownLine as PutIcon, RiDeleteBinLine as Bin } from "@remixicon/react";
import { cn } from "@/lib/utils";
import { CalculatorPad, type CalcTab } from "@/components/layout/CalculatorPad";
import { INITIAL_STATE, calcReducer, currentValue, formatResult, keyAction, type CalcAction, type CalcState } from "@/components/layout/calculator-engine";

/** The calculator docked beside a form (Dialog's `calculator` prop): it stays
 *  open while the form is used, keeps a tape of sums, takes amounts tapped in
 *  from the form, and puts its answer into the amount box last used. */

type Target = { el: HTMLInputElement; label: string };

type Ctx = {
  open: boolean;
  setOpen: (open: boolean) => void;
  state: CalcState;
  dispatch: (a: CalcAction) => void;
  /** Add an amount to the calculator (opens it). */
  add: (value: number, label?: string) => void;
  target: Target | null;
};

const FormCalcContext = createContext<Ctx | null>(null);

/** In a form with the calculator: add an amount to it. Null elsewhere. */
export function useFormCalculator(): { add: (value: number, label?: string) => void } | null {
  const ctx = useContext(FormCalcContext);
  return ctx ? { add: ctx.add } : null;
}

/** An amount box the calculator can fill: editable, numeric. */
function isAmountBox(el: EventTarget | null): el is HTMLInputElement {
  if (!(el instanceof HTMLInputElement) || el.readOnly || el.disabled) return false;
  return el.type === "number" || el.inputMode === "decimal" || el.inputMode === "numeric";
}

/** The box's name, from its <Field> label ("Port Pass Expense (பாஸ்) *" → "Port Pass Expense (பாஸ்)"). */
function labelOf(el: HTMLInputElement): string {
  const label = el.closest("label");
  const text = (label?.querySelector("span")?.textContent ?? el.getAttribute("aria-label") ?? el.placeholder ?? "").trim();
  return text.replace(/\s*\*$/, "") || "this box";
}

/** Whether the docked calculator is open, for another side panel that takes
 *  turns with it (only one shows at a time). Null outside a calculator form. */
export function useFormCalculatorPanel(): { open: boolean; setOpen: (open: boolean) => void } | null {
  const ctx = useContext(FormCalcContext);
  return ctx ? { open: ctx.open, setOpen: ctx.setOpen } : null;
}

/** Gives the docked calculator the keyboard once it's on screen, so a sum can be typed straight away. */
const focusCalculator = () => requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-form-calculator]")?.focus({ preventScroll: true }));

/** Holds the calculator for one open form. Rendered by Dialog only while the
 *  form is open, so a fresh form starts a fresh calculator. */
export function FormCalculatorHost({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [state, dispatch] = useReducer(calcReducer, INITIAL_STATE);
  const [target, setTarget] = useState<Target | null>(null);

  // Remember the amount box last used in the form (not in the calculator).
  useEffect(() => {
    function onFocus(e: FocusEvent) {
      const el = e.target;
      if (!isAmountBox(el) || !el.closest("[role=dialog]") || el.closest("[data-form-calculator]")) return;
      setTarget({ el, label: labelOf(el) });
    }
    document.addEventListener("focusin", onFocus);
    return () => document.removeEventListener("focusin", onFocus);
  }, []);

  const add = useCallback((value: number, label?: string) => {
    dispatch({ type: "ADD", value, label });
    setOpen(true);
    focusCalculator();
  }, []);

  const value = useMemo<Ctx>(() => ({ open, setOpen, state, dispatch, add, target }), [open, state, add, target]);
  return <FormCalcContext.Provider value={value}>{children}</FormCalcContext.Provider>;
}

/** The header button that opens / closes the calculator. */
export function FormCalculatorToggle() {
  const ctx = useContext(FormCalcContext);
  if (!ctx) return null;
  return (
    <button
      type="button"
      data-tour="form-calculator"
      onClick={() => { ctx.setOpen(!ctx.open); if (!ctx.open) focusCalculator(); }}
      aria-label={ctx.open ? "Close calculator" : "Open calculator"}
      aria-pressed={ctx.open}
      title="Calculator"
      className={cn(
        "flex size-8 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-border-focus-ring",
        ctx.open ? "bg-accent-surface text-accent-text" : "text-foreground-icon-tertiary hover:bg-fill-2 hover:text-foreground-icon-primary"
      )}
    >
      <CalcIcon className="size-5" />
    </button>
  );
}

/** Writes into a controlled input the way typing would, so the form's own
 *  onChange and totals run. */
function putValue(el: HTMLInputElement, value: number) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  if (!setter) return;
  setter.call(el, (Math.round(value * 100) / 100).toFixed(2));
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.focus();
}

const money = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 2 });

/** The docked calculator. Desktop: beside the form; smaller screens: over its foot. */
export function FormCalculatorPanel() {
  const ctx = useContext(FormCalcContext);
  const [tab, setTab] = useState<CalcTab>("basic");
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapeEnd = useRef<HTMLDivElement>(null);
  const tapeLength = ctx?.state.tape.length ?? 0;

  useEffect(() => {
    tapeEnd.current?.scrollIntoView({ block: "nearest" });
  }, [tapeLength]);
  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
  }, []);

  if (!ctx || !ctx.open) return null;
  const { state, dispatch, target, setOpen } = ctx;

  function flash(id: string) {
    setFlashKey(id);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashKey(null), 120);
  }

  // Keys work while the calculator has focus (just opened, or clicked), so
  // typing in the form never lands in the calculator. Esc closes only it.
  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (tab === "percent" || e.target instanceof HTMLInputElement) return;
    const hit = keyAction(e.key);
    if (!hit) return;
    e.preventDefault();
    dispatch(hit.action);
    flash(hit.button);
  }

  const answer = currentValue(state);
  const canPut = target !== null && target.el.isConnected && Number.isFinite(answer);

  function put() {
    if (!target || !canPut) return;
    if (state.operator !== null && !state.overwrite) dispatch({ type: "EQUALS" });
    putValue(target.el, answer);
  }

  return (
    <div
      data-form-calculator=""
      data-calculator=""
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="outline-none absolute inset-x-3 bottom-3 z-10 flex max-h-[80dvh] flex-col overflow-hidden rounded-2xl border border-separator-border bg-background-primary-default shadow-xl animate-modal-in lg:relative lg:inset-auto lg:max-h-[92dvh] lg:w-[300px] lg:shrink-0"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-separator-border px-4 py-3">
        <h3 className="flex items-center gap-2 text-headline-semibold text-text-primary">
          <CalcIcon className="size-4 text-accent-text" />
          Calculator
        </h3>
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close calculator"
          className="flex size-7 items-center justify-center rounded-lg text-foreground-icon-tertiary hover:bg-fill-2 hover:text-foreground-icon-primary"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {/* Tape: sums done and amounts tapped in, while this form is open. */}
        {state.tape.length > 0 && (
          <div className="mb-3 rounded-xl border border-separator-border bg-fill-1">
            <div className="flex items-center justify-between px-3 pt-2">
              <span className="text-caption-1-semibold text-text-secondary">Tape</span>
              <button
                type="button"
                onClick={() => dispatch({ type: "CLEAR_TAPE" })}
                className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption-1-medium text-text-tertiary hover:bg-fill-2 hover:text-text-secondary"
              >
                <Bin className="size-3.5" />
                Clear
              </button>
            </div>
            <div className="custom-scrollbar max-h-36 overflow-y-auto px-3 pb-2 pt-1">
              {state.tape.map((line) => (
                <div key={line.id} className="flex items-baseline justify-between gap-2 py-0.5 text-caption-1-regular">
                  <span className="min-w-0 truncate text-text-tertiary">{line.label ?? ""}</span>
                  <span className="shrink-0 tabular-nums text-text-secondary">
                    {line.text}
                    {line.result !== undefined && <span className="font-semibold text-text-primary"> = {line.result}</span>}
                  </span>
                </div>
              ))}
              <div ref={tapeEnd} />
            </div>
          </div>
        )}

        <CalculatorPad state={state} dispatch={dispatch} tab={tab} switchTab={setTab} flashKey={flashKey} />
      </div>

      {/* Put the answer into the amount box last used in the form. */}
      <div className="shrink-0 border-t border-separator-border p-3">
        {canPut ? (
          <>
            <button
              type="button"
              onClick={put}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent-solid px-3 py-2.5 text-body-semibold text-on-solid shadow-sm transition-colors hover:bg-accent-solid-hover"
            >
              <PutIcon className="size-4 shrink-0" />
              <span className="truncate">Put ₹{money(answer)} in {target.label}</span>
            </button>
            {formatResult(answer) !== state.display && (
              <p className="mt-1.5 text-center text-caption-1-regular text-text-tertiary">Works out the sum first: {formatResult(answer)}</p>
            )}
          </>
        ) : (
          <p className="text-center text-caption-1-regular text-text-tertiary">
            Click an amount box in the form, then put the answer straight into it.
          </p>
        )}
      </div>
    </div>
  );
}
