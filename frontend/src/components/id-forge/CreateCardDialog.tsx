"use client";

import { useEffect, useRef, useState } from "react";
import { RiImageAddLine as ImageAdd, RiCloseLine as Close, RiCropLine as Crop } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass, inputClassLower } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { showError } from "@/lib/feedback";
import type { IdCardData } from "./IdCard";
import { PhotoAdjuster } from "./PhotoAdjuster";

type Props = {
  open: boolean;
  onClose: () => void;
  onCreate: (card: IdCardData) => void;
};

const GROUPS = ["A", "B", "AB", "O"].map((g) => ({ value: g, label: g }));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

/** "1994-03-14" → "14 Mar 1994". */
function cardDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${String(d).padStart(2, "0")} ${MONTHS[m - 1]} ${y}`;
}

/** "9876543210" → "+91 98765 43210". */
function cardPhone(digits: string): string {
  return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
}

const digitsOnly = (v: string) => v.replace(/\D/g, "").slice(0, 10);

type Draft = {
  photo: string | null;
  name: string;
  designation: string;
  dob: string;
  mobile: string;
  emergency: string;
  group: string;
  positive: boolean;
};
const EMPTY: Draft = { photo: null, name: "", designation: "", dob: "", mobile: "", emergency: "", group: "", positive: true };

/** Create: the new person's details, shown on the card's front. */
export function CreateCardDialog({ open, onClose, onCreate }: Props) {
  const [d, setD] = useState<Draft>(EMPTY);
  const [error, setError] = useState("");
  /** The photo as chosen, kept so it can be adjusted again; d.photo is the cut-out. */
  const [original, setOriginal] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const today = new Date().toISOString().slice(0, 10);

  useEffect(() => {
    if (open) {
      setD(EMPTY);
      setError("");
      setOriginal(null);
      setAdjusting(false);
    }
  }, [open]);

  function pickPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) return showError("Choose a picture (JPG or PNG).");
    if (file.size > MAX_PHOTO_BYTES) return showError("That picture is over 10 MB. Choose a smaller one.");
    const reader = new FileReader();
    reader.onload = () => {
      setOriginal(String(reader.result));
      setAdjusting(true);
    };
    reader.readAsDataURL(file);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const missing = [
      !d.name.trim() && "Name",
      !d.designation.trim() && "Designation",
      !d.dob && "Date of Birth",
      !d.group && "Blood Group",
    ].filter(Boolean);
    if (missing.length) return setError(`Fill in: ${missing.join(", ")}.`);
    if (d.mobile.length !== 10) return setError("Mobile Number needs all 10 digits.");
    if (d.emergency.length !== 10) return setError("Emergency Contact needs all 10 digits.");
    onCreate({
      photo: d.photo,
      name: d.name.trim(),
      designation: d.designation.trim(),
      dateOfBirth: cardDate(d.dob),
      bloodGroup: `${d.group}${d.positive ? "+" : "−"}`,
      mobile: cardPhone(d.mobile),
      emergency: cardPhone(d.emergency),
    });
    onClose();
  }

  return (
    <Dialog open={open} onClose={onClose} title="Create ID Card">
      <form onSubmit={submit} className="flex flex-col gap-4 p-1">
        <Field label="Photo" group>
          {adjusting && original ? (
            <PhotoAdjuster
              key={original}
              src={original}
              onDone={(cut) => {
                setD((x) => ({ ...x, photo: cut }));
                setAdjusting(false);
              }}
              onCancel={() => {
                setAdjusting(false);
                if (!d.photo) setOriginal(null);
              }}
            />
          ) : (
            <div className="flex items-center gap-3">
              {d.photo ? (
                // eslint-disable-next-line @next/next/no-img-element -- a local picture, not a page asset
                <img src={d.photo} alt="" className="h-[4.56rem] w-[3.76rem] rounded-lg border border-separator-border object-cover" />
              ) : (
                <span className="flex h-[4.56rem] w-[3.76rem] items-center justify-center rounded-lg border border-dashed border-separator-border bg-fill-1 text-text-tertiary">
                  <ImageAdd className="h-5 w-5" />
                </span>
              )}
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="rounded-full border border-border-button-default px-4 py-1.5 text-body-medium text-text-primary hover:bg-fill-2"
              >
                {d.photo ? "Change Photo" : "Choose Photo"}
              </button>
              {d.photo && original && (
                <button
                  type="button"
                  onClick={() => setAdjusting(true)}
                  className="flex items-center gap-1.5 rounded-full border border-border-button-default px-4 py-1.5 text-body-medium text-text-primary hover:bg-fill-2"
                >
                  <Crop className="h-4 w-4" />
                  Adjust
                </button>
              )}
              {d.photo && (
                <button
                  type="button"
                  aria-label="Remove photo"
                  onClick={() => {
                    setD((x) => ({ ...x, photo: null }));
                    setOriginal(null);
                  }}
                  className="rounded-full p-1.5 text-text-secondary hover:bg-fill-2"
                >
                  <Close className="h-4 w-4" />
                </button>
              )}
            </div>
          )}
          <input ref={fileRef} type="file" accept="image/*" hidden onChange={pickPhoto} />
        </Field>

        <Field label="Name" required>
          <input maxLength={40} value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} className={inputClassLower} placeholder="Full name" />
        </Field>
        <Field label="Designation" required>
          <input maxLength={40} value={d.designation} onChange={(e) => setD({ ...d, designation: e.target.value })} className={inputClassLower} placeholder="e.g. Fleet Supervisor" />
        </Field>
        <Field label="Date of Birth" required>
          <DatePickerInput value={d.dob} onChange={(v) => setD({ ...d, dob: v })} maxDate={today} />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Mobile Number" required>
            <input inputMode="numeric" value={d.mobile} onChange={(e) => setD({ ...d, mobile: digitsOnly(e.target.value) })} className={inputClass} placeholder="10 digits" />
          </Field>
          <Field label="Emergency Contact" required>
            <input inputMode="numeric" value={d.emergency} onChange={(e) => setD({ ...d, emergency: digitsOnly(e.target.value) })} className={inputClass} placeholder="10 digits" />
          </Field>
        </div>

        <Field label="Blood Group" required group>
          <div className="flex items-center gap-3">
            <div className="flex-1">
              <GlassSelect value={d.group} onChange={(v) => setD({ ...d, group: v })} options={GROUPS} placeholder="Choose" aria-label="Blood group" />
            </div>
            {/* +VE / −VE: a slider; the thumb moves to the chosen side. */}
            <button
              type="button"
              role="switch"
              aria-checked={!d.positive}
              aria-label={d.positive ? "Positive, switch to negative" : "Negative, switch to positive"}
              onClick={() => setD({ ...d, positive: !d.positive })}
              className="relative grid h-10 w-36 shrink-0 grid-cols-2 items-center rounded-full border border-separator-border bg-fill-2 p-1 text-body-semibold"
            >
              <span
                aria-hidden="true"
                className={`absolute inset-y-1 left-1 w-[calc(50%-0.25rem)] rounded-full bg-accent-solid shadow-sm transition-transform duration-300 ${d.positive ? "translate-x-0" : "translate-x-full"}`}
              />
              <span className={`relative text-center transition-colors ${d.positive ? "text-on-solid" : "text-text-secondary"}`}>+VE</span>
              <span className={`relative text-center transition-colors ${d.positive ? "text-text-secondary" : "text-on-solid"}`}>−VE</span>
            </button>
          </div>
        </Field>

        {error && <p className="text-body-regular text-danger-text">{error}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border-button-default px-4 py-2 text-body-medium text-text-primary hover:bg-fill-2"
          >
            Cancel
          </button>
          <button type="submit" className="rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid hover:bg-accent-solid-hover">
            Create
          </button>
        </div>
      </form>
    </Dialog>
  );
}
