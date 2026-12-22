"use client";

import type { Dispatch } from "react";
import { RiDeleteBack2Line as Delete } from "@remixicon/react";
import { cn } from "@/lib/utils";
import { PercentageCalculator } from "./PercentageCalculator";
import type { CalcAction, CalcState } from "./calculator-engine";

export type CalcTab = "basic" | "percent";

const KEY_CLASS =
  "flex h-12 items-center justify-center rounded-xl text-headline-semibold transition duration-100";

type Props = {
  state: CalcState;
  dispatch: Dispatch<CalcAction>;
  tab: CalcTab;
  switchTab: (tab: CalcTab) => void;
  /** The keypad button to flash (a key was pressed on the keyboard). */
  flashKey: string | null;
};

/** Tabs, display and keypad: the calculator's face, used in the topbar
 *  (CalculatorButton) and beside forms (ui/FormCalculator). */
export function CalculatorPad({ state, dispatch, tab, switchTab, flashKey }: Props) {
  const { display, expression } = state;

  function keyClass(buttonId: string, base: string) {
    return cn(KEY_CLASS, base, flashKey === buttonId && "scale-95 ring-2 ring-accent-border-strong ring-offset-1");
  }

  return (
    <>
    {/* Tabs */}
    <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl bg-fill-2 p-1">
      {([["basic", "Basic"], ["percent", "Percentage"]] as const).map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => switchTab(id)}
          className={cn(
            "rounded-lg py-1.5 text-caption-1-semibold transition",
            tab === id ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary"
          )}
        >
          {label}
        </button>
      ))}
    </div>

    {tab === "percent" ? (
      <PercentageCalculator
        onUseResult={(value) => {
          dispatch({ type: "LOAD", value });
          switchTab("basic");
        }}
      />
    ) : (
    <>
    {/* Display */}
    {/* Fixed hex colours: an LCD-style display that stays dark in both themes
        (bg-gray-900 flips to near-white under the dark theme's gray remap). */}
    <div className="mb-3 rounded-xl bg-inverse px-4 py-3 text-right">
      <p className="h-4 truncate text-caption-2-medium text-on-solid/60">{expression || " "}</p>
      <p className="mt-1 truncate text-title-1-semibold text-on-solid/90 tabular-nums">{display}</p>
    </div>

    {/* Keypad */}
    <div className="grid grid-cols-4 gap-2">
      <button type="button" onClick={() => dispatch({ type: "RESET" })} className={keyClass("C", "col-span-2 bg-danger-surface text-danger-text hover:bg-danger-surface-strong")}>
        C
      </button>
      <button type="button" onClick={() => dispatch({ type: "BACKSPACE" })} className={keyClass("back", "bg-fill-2 text-text-secondary hover:bg-fill-3")}>
        <Delete className="h-4 w-4" />
      </button>
      <button type="button" onClick={() => dispatch({ type: "OPERATOR", op: "÷" })} className={keyClass("÷", "bg-accent-surface text-accent-text hover:bg-accent-surface-strong")}>
        ÷
      </button>

      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "7" })} className={keyClass("7", "bg-fill-1 text-text-primary hover:bg-fill-3")}>7</button>
      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "8" })} className={keyClass("8", "bg-fill-1 text-text-primary hover:bg-fill-3")}>8</button>
      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "9" })} className={keyClass("9", "bg-fill-1 text-text-primary hover:bg-fill-3")}>9</button>
      <button type="button" onClick={() => dispatch({ type: "OPERATOR", op: "×" })} className={keyClass("×", "bg-accent-surface text-accent-text hover:bg-accent-surface-strong")}>×</button>

      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "4" })} className={keyClass("4", "bg-fill-1 text-text-primary hover:bg-fill-3")}>4</button>
      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "5" })} className={keyClass("5", "bg-fill-1 text-text-primary hover:bg-fill-3")}>5</button>
      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "6" })} className={keyClass("6", "bg-fill-1 text-text-primary hover:bg-fill-3")}>6</button>
      <button type="button" onClick={() => dispatch({ type: "OPERATOR", op: "-" })} className={keyClass("-", "bg-accent-surface text-accent-text hover:bg-accent-surface-strong")}>−</button>

      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "1" })} className={keyClass("1", "bg-fill-1 text-text-primary hover:bg-fill-3")}>1</button>
      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "2" })} className={keyClass("2", "bg-fill-1 text-text-primary hover:bg-fill-3")}>2</button>
      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "3" })} className={keyClass("3", "bg-fill-1 text-text-primary hover:bg-fill-3")}>3</button>
      <button type="button" onClick={() => dispatch({ type: "OPERATOR", op: "+" })} className={keyClass("+", "bg-accent-surface text-accent-text hover:bg-accent-surface-strong")}>+</button>

      <button type="button" onClick={() => dispatch({ type: "TOGGLE_SIGN" })} className={cn(KEY_CLASS, "bg-fill-2 text-text-secondary hover:bg-fill-3")}>±</button>
      <button type="button" onClick={() => dispatch({ type: "DIGIT", digit: "0" })} className={keyClass("0", "bg-fill-1 text-text-primary hover:bg-fill-3")}>0</button>
      <button type="button" onClick={() => dispatch({ type: "DECIMAL" })} className={keyClass(".", "bg-fill-1 text-text-primary hover:bg-fill-3")}>.</button>
      <button type="button" onClick={() => dispatch({ type: "EQUALS" })} className={keyClass("=", "bg-accent-solid text-on-solid hover:bg-accent-solid-hover")}>=</button>

      <button type="button" onClick={() => dispatch({ type: "PERCENT" })} className={keyClass("%", "col-span-4 bg-fill-2 text-text-secondary hover:bg-fill-3")}>%</button>
    </div>
    </>
    )}
    </>
  );
}
