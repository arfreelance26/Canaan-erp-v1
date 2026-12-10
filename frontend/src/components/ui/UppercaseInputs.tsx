"use client";

import { useEffect } from "react";

// Input types that must NOT be uppercased
const EXCLUDED_TYPES = new Set([
  "password",
  "email",
  "number",
  "date",
  "datetime-local",
  "month",
  "week",
  "time",
  "range",
  "color",
  "file",
  "checkbox",
  "radio",
  "submit",
  "button",
  "reset",
  "hidden",
]);

/**
 * Mounts a single capture-phase listener on document that converts every
 * text input / textarea value to uppercase before React's own listeners see
 * the event. Using the native setter ensures React's synthetic onChange fires
 * with the already-uppercased value, so component state is always uppercase.
 */
export function UppercaseInputs() {
  useEffect(() => {
    const inputSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    const textareaSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;

    /** Sets the uppercased value and puts the cursor back where it was:
     *  replacing a box's text moves the cursor to the end, which made typing
     *  in the middle of a word jump to the end (2026-12-09). Uppercase keeps
     *  the length for normal letters, so the same position still fits. */
    function setKeepingCursor(t: HTMLInputElement | HTMLTextAreaElement, upper: string,
      setter: ((this: HTMLInputElement | HTMLTextAreaElement, v: string) => void) | undefined) {
      let start: number | null = null;
      let end: number | null = null;
      let dir: "forward" | "backward" | "none" | undefined;
      try {
        start = t.selectionStart; end = t.selectionEnd; dir = t.selectionDirection ?? undefined;
      } catch { /* this input type has no cursor position */ }
      setter?.call(t, upper);
      if (start === null || end === null || document.activeElement !== t) return;
      try {
        const max = upper.length;
        t.setSelectionRange(Math.min(start, max), Math.min(end, max), dir);
      } catch { /* this input type has no cursor position */ }
    }

    function handler(e: Event) {
      const t = e.target;

      if (t instanceof HTMLInputElement) {
        if (EXCLUDED_TYPES.has(t.type) || t.classList.contains("input-no-transform")) return;
        const upper = t.value.toUpperCase();
        if (upper !== t.value) setKeepingCursor(t, upper, inputSetter as never);
      } else if (t instanceof HTMLTextAreaElement) {
        if (t.classList.contains("input-no-transform")) return;
        const upper = t.value.toUpperCase();
        if (upper !== t.value) setKeepingCursor(t, upper, textareaSetter as never);
      }
    }

    // Capture phase: fires before React's root-container bubble listener,
    // so React always receives the uppercase value when it processes the event.
    document.addEventListener("input", handler, true);
    return () => document.removeEventListener("input", handler, true);
  }, []);

  return null;
}
