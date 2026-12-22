/** The calculator's logic, shared by the topbar calculator (CalculatorButton)
 *  and the one docked beside forms (ui/FormCalculator). */

export type Operator = "+" | "-" | "×" | "÷";

export function formatResult(n: number): string {
  if (!Number.isFinite(n)) return "Error";
  // Trim floating-point noise (e.g. 0.1 + 0.2) without mangling large integers.
  const rounded = Math.round(n * 1e10) / 1e10;
  return rounded.toString();
}

export function apply(a: number, b: number, op: Operator): number {
  switch (op) {
    case "+": return a + b;
    case "-": return a - b;
    case "×": return a * b;
    case "÷": return b === 0 ? NaN : a / b;
  }
}

/** One line of the tape: a finished sum, or an amount tapped in from a form. */
export type TapeLine = { id: number; text: string; result?: string; label?: string };

export type CalcState = {
  display: string;
  accumulator: number | null;
  operator: Operator | null;
  overwrite: boolean;
  expression: string;
  /** Finished sums and tapped-in amounts, newest last (form calculator only shows it). */
  tape: TapeLine[];
};

export const INITIAL_STATE: CalcState = {
  display: "0",
  accumulator: null,
  operator: null,
  overwrite: true,
  expression: "",
  tape: [],
};

const TAPE_MAX = 40;
let tapeId = 0;
const withLine = (tape: TapeLine[], line: Omit<TapeLine, "id">) => [...tape, { ...line, id: ++tapeId }].slice(-TAPE_MAX);

export type CalcAction =
  | { type: "DIGIT"; digit: string }
  | { type: "DECIMAL" }
  | { type: "BACKSPACE" }
  | { type: "TOGGLE_SIGN" }
  | { type: "PERCENT" }
  | { type: "OPERATOR"; op: Operator }
  | { type: "EQUALS" }
  | { type: "RESET" }
  | { type: "LOAD"; value: number }
  /** An amount tapped in from a form: added to what's on the calculator. */
  | { type: "ADD"; value: number; label?: string }
  | { type: "CLEAR_TAPE" };

/** What the calculator stands at right now, counting an unfinished sum
 *  (500 + 300 with = not pressed yet is 800). */
export function currentValue(state: CalcState): number {
  const shown = parseFloat(state.display);
  if (state.accumulator !== null && state.operator && !state.overwrite) return apply(state.accumulator, shown, state.operator);
  if (state.accumulator !== null && state.overwrite) return state.accumulator;
  return shown;
}

// A single reducer keeps every transition atomic, so the keyboard listener
// never needs to re-bind when state changes — that re-binding was the source
// of dropped/garbled keystrokes when typing fast, since keydown events can
// fire faster than React re-runs an effect.
export function calcReducer(state: CalcState, action: CalcAction): CalcState {
  switch (action.type) {
    case "DIGIT": {
      if (state.overwrite) {
        return { ...state, display: action.digit, overwrite: false };
      }
      const { display } = state;
      const next = display === "0" ? action.digit : display.length < 15 ? display + action.digit : display;
      return { ...state, display: next };
    }
    case "DECIMAL": {
      if (state.overwrite) return { ...state, display: "0.", overwrite: false };
      if (state.display.includes(".")) return state;
      return { ...state, display: state.display + "." };
    }
    case "BACKSPACE": {
      if (state.overwrite) return state;
      const next = state.display.length > 1 ? state.display.slice(0, -1) : "0";
      return { ...state, display: next };
    }
    case "TOGGLE_SIGN": {
      const { display } = state;
      if (display === "0") return state;
      return { ...state, display: display.startsWith("-") ? display.slice(1) : "-" + display };
    }
    case "PERCENT": {
      const value = parseFloat(state.display);
      if (!Number.isFinite(value)) return state;
      return { ...state, display: formatResult(value / 100), overwrite: true };
    }
    case "OPERATOR": {
      const { op } = action;
      const current = parseFloat(state.display);
      if (state.accumulator === null) {
        return { ...state, accumulator: current, operator: op, overwrite: true, expression: `${state.display} ${op}` };
      }
      if (!state.overwrite) {
        const result = apply(state.accumulator, current, state.operator as Operator);
        return { ...state, accumulator: result, operator: op, overwrite: true, expression: `${formatResult(result)} ${op}` };
      }
      // Operator pressed again before entering a new number — just swap it.
      return { ...state, operator: op, overwrite: true, expression: `${formatResult(state.accumulator)} ${op}` };
    }
    case "EQUALS": {
      if (state.operator === null || state.accumulator === null) return state;
      const current = parseFloat(state.display);
      const result = formatResult(apply(state.accumulator, current, state.operator));
      const sum = `${formatResult(state.accumulator)} ${state.operator} ${state.display}`;
      return {
        ...state,
        expression: `${sum} =`,
        display: result,
        accumulator: null,
        operator: null,
        overwrite: true,
        tape: withLine(state.tape, { text: sum, result }),
      };
    }
    case "RESET":
      return { ...INITIAL_STATE, tape: state.tape };
    case "LOAD":
      // A result handed over from the Percentage tab — starts a fresh calculation from it.
      return { ...INITIAL_STATE, tape: state.tape, display: formatResult(action.value) };
    case "ADD": {
      const shown = formatResult(action.value);
      const tape = withLine(state.tape, { text: `+ ${shown}`, label: action.label });
      // Nothing on the calculator yet: the amount starts it.
      if (state.accumulator === null && state.display === "0") {
        return { ...state, display: shown, overwrite: false, expression: "", tape };
      }
      // Otherwise it's added, as if "+" and the amount were typed.
      const plus = calcReducer(state, { type: "OPERATOR", op: "+" });
      return { ...plus, display: shown, overwrite: false, tape };
    }
    case "CLEAR_TAPE":
      return { ...state, tape: [] };
  }
}

/** The keypad button a physical key stands for (to flash it), and the action
 *  it does — or null for keys the calculator doesn't use. */
export function keyAction(key: string): { button: string; action: CalcAction } | null {
  if (key >= "0" && key <= "9" && key.length === 1) return { button: key, action: { type: "DIGIT", digit: key } };
  switch (key) {
    case ".": return { button: ".", action: { type: "DECIMAL" } };
    case "+": return { button: "+", action: { type: "OPERATOR", op: "+" } };
    case "-": return { button: "-", action: { type: "OPERATOR", op: "-" } };
    case "*": case "x": case "X": return { button: "×", action: { type: "OPERATOR", op: "×" } };
    case "/": return { button: "÷", action: { type: "OPERATOR", op: "÷" } };
    case "%": return { button: "%", action: { type: "PERCENT" } };
    case "Enter": case "=": return { button: "=", action: { type: "EQUALS" } };
    case "Backspace": return { button: "back", action: { type: "BACKSPACE" } };
    case "Delete": case "c": case "C": return { button: "C", action: { type: "RESET" } };
    default: return null;
  }
}
