import type { KeyboardEvent } from "react";

/** A container number: 4 letters then 7 digits, e.g. TWCU2081370. */
export const CONTAINER_REGEX = /^[A-Z]{4}[0-9]{7}$/;

/** Keep only the AAAA1234567 shape: 4 uppercase letters, then up to 7 digits. */
export function enforceContainerFormat(value: string): string {
  const upper = value.toUpperCase();
  let letters = "";
  let digits = "";
  for (const ch of upper) {
    if (letters.length < 4 && /[A-Z]/.test(ch)) letters += ch;
    else if (letters.length === 4 && digits.length < 7 && /[0-9]/.test(ch)) digits += ch;
  }
  return letters + digits;
}

/** Block wrong keys as they're typed: positions 0–3 letters only, 4–10 digits only. */
export function handleContainerKeyDown(e: KeyboardEvent<HTMLInputElement>) {
  const { key, ctrlKey, metaKey, currentTarget } = e;
  if (key.length > 1 || ctrlKey || metaKey) return; // allow Backspace, arrows, Ctrl+C, etc.
  const pos = currentTarget.selectionStart ?? currentTarget.value.length;
  if (pos < 4 && !/[a-zA-Z]/.test(key)) { e.preventDefault(); return; }
  if (pos >= 4 && pos < 11 && !/[0-9]/.test(key)) { e.preventDefault(); return; }
  if (pos >= 11) e.preventDefault();
}
