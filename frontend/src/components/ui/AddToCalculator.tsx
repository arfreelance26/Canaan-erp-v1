"use client";

import { useFormCalculator } from "./FormCalculator";

/** An amount on a form that can be tapped to add it to the docked calculator
 *  (forms opened with Dialog's `calculator`). Elsewhere it's just the amount. */
export function AddToCalculator({ value, label, children, className }: { value: number; label: string; children: React.ReactNode; className?: string }) {
  const calc = useFormCalculator();
  if (!calc || !(value > 0)) return <span className={className}>{children}</span>;
  return (
    <button
      type="button"
      onClick={() => calc.add(value, label)}
      title={`Add ${label} to the calculator`}
      className={`${className ?? ""} -mx-1 rounded-md px-1 underline decoration-dotted decoration-1 underline-offset-4 transition-colors hover:bg-accent-surface hover:text-accent-text`}
    >
      {children}
    </button>
  );
}
