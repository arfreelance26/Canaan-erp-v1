"use client";

import { useEffect, useMemo, useRef } from "react";
import { RiCloseLine, RiFileTextLine, RiImageAddLine } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { shrinkImage } from "@/lib/image-shrink";
import { showError } from "@/lib/feedback";

const MAX_FILES = 8;
const TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

/** Photos and PDFs for the AI to read: picked, or pasted with Ctrl+V while it is on screen. */
export function PhotoPicker({ files, onChange, disabled, label = "Add photos" }: {
  files: File[];
  onChange: (files: File[]) => void;
  disabled?: boolean;
  label?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const previews = useMemo(() => files.map((f) => (f.type.startsWith("image/") ? URL.createObjectURL(f) : null)), [files]);
  useEffect(() => () => previews.forEach((p) => p && URL.revokeObjectURL(p)), [previews]);

  async function add(picked: File[]) {
    const good = picked.filter((f) => TYPES.includes(f.type));
    if (good.length < picked.length) showError("Only photos (JPG, PNG, WEBP) and PDFs can be read.");
    if (files.length + good.length > MAX_FILES) showError(`Only the first ${MAX_FILES} are kept.`);
    // Handwriting needs more detail than the usual 1600 px.
    const ready = await Promise.all(good.map((f) => (f.type === "application/pdf" ? f : shrinkImage(f, 2400, 0.85))));
    onChange([...files, ...ready].slice(0, MAX_FILES));
  }
  const addRef = useRef(add);
  useEffect(() => { addRef.current = add; });

  useEffect(() => {
    if (disabled) return;
    const onPaste = (e: ClipboardEvent) => {
      const pasted = Array.from(e.clipboardData?.files ?? []);
      if (pasted.length === 0) return;
      e.preventDefault();
      void addRef.current(pasted);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [disabled]);

  return (
    <div className="flex flex-wrap items-center gap-3">
      {files.map((f, i) => (
        <div key={`${f.name}-${i}`} className="relative">
          {previews[i] ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={previews[i]} alt={f.name} className="size-16 rounded-xl border border-border-button-default object-cover" />
          ) : (
            <span title={f.name} className="flex size-16 flex-col items-center justify-center gap-1 rounded-xl border border-border-button-default text-caption-2-semibold text-text-secondary">
              <RiFileTextLine className="size-5" /> PDF
            </span>
          )}
          {!disabled && (
            <button type="button" aria-label={`Remove ${f.name}`} onClick={() => onChange(files.filter((_, j) => j !== i))}
              className="absolute -end-2 -top-2 rounded-full border border-border-button-default bg-background-primary-default p-0.5 text-text-secondary outline-none hover:bg-background-secondary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring">
              <RiCloseLine className="size-3.5" />
            </button>
          )}
        </div>
      ))}
      <input ref={input} type="file" multiple accept={TYPES.join(",")} className="hidden"
        onChange={(e) => { void add(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
      <Button variant="secondary" leadingIcon={RiImageAddLine} disabled={disabled || files.length >= MAX_FILES} onClick={() => input.current?.click()}>{label}</Button>
    </div>
  );
}
