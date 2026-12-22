import React, { forwardRef } from "react";
import { SUM_CHARS, evaluateSum, hasOperator } from "@/lib/sum-expression";

type Props = React.InputHTMLAttributes<HTMLInputElement> & {
  /** Let the box take a sum ("120+80+45"); it becomes the answer on Enter or
   *  when the box is left. The box is then a text field with the number keypad
   *  on phones, since a number field refuses "+". */
  allowSums?: boolean;
};

/** Writes a value into a controlled input the way typing would, so the form's
 *  onChange (and everything worked out from it) runs. */
function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  if (!setter) return;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

export const DecimalInput = forwardRef<HTMLInputElement, Props>(
  (props, ref) => {
    const { onBlur, onKeyDown, onChange, step = "0.01", value, allowSums, ...rest } = props;
    // Coalesce a null/undefined controlled value to "" — never let this
    // silently become an uncontrolled input (React would warn, and the field
    // would stop reflecting further value prop updates).
    const safeValue = value ?? (onChange ? "" : undefined);

    // A typed sum becomes its answer; a sum that isn't finished ("120+")
    // keeps what can be worked out ("120").
    function settle(el: HTMLInputElement): boolean {
      const text = el.value;
      if (!allowSums || !hasOperator(text)) return false;
      let answer = evaluateSum(text);
      if (answer === null) answer = evaluateSum(text.replace(/[+\-*/×÷xX\s]+$/, ""));
      setInputValue(el, answer === null ? "" : answer.toFixed(2));
      return true;
    }

    const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
      if (!settle(e.target) && e.target.value) {
        const val = parseFloat(e.target.value);
        if (!isNaN(val)) {
          const formatted = val.toFixed(2);
          if (formatted !== e.target.value) setInputValue(e.target, formatted);
        }
      }
      if (onBlur) onBlur(e);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter" && settle(e.currentTarget)) e.preventDefault();
      if (onKeyDown) onKeyDown(e);
    };

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      if (allowSums && !SUM_CHARS.test(e.target.value)) return;
      if (onChange) onChange(e);
    };

    if (allowSums) {
      // A sum box is text, whatever type / min / max was passed.
      const { type: _type, min: _min, max: _max, ...textRest } = rest;
      return (
        <input
          ref={ref}
          {...textRest}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={safeValue}
          onBlur={handleBlur}
          onKeyDown={handleKeyDown}
          onChange={handleChange}
          data-allow-sums=""
          title={textRest.title ?? "You can type a sum, like 120+80+45"}
        />
      );
    }

    return (
      <input ref={ref} type="number" step={step} value={safeValue} onBlur={handleBlur} onKeyDown={onKeyDown} onChange={onChange} {...rest} />
    );
  }
);
DecimalInput.displayName = "DecimalInput";
