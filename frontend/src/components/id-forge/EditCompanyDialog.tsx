"use client";

import { useEffect, useRef, useState } from "react";
import { RiImageAddLine as ImageAdd, RiCloseLine as Close, RiCropLine as Crop } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClassLower } from "@/components/ui/Field";
import { idForgeApi, type IdCardCompany } from "@/lib/api";
import { showError, showSuccess } from "@/lib/feedback";
import { PhotoAdjuster, SEAL_FRAME } from "./PhotoAdjuster";
import s from "./IdCard.module.css";

type Props = {
  open: boolean;
  company: IdCardCompany;
  onClose: () => void;
  onSaved: (company: IdCardCompany) => void;
};

const MAX = 250;
const MAX_SEAL_BYTES = 10 * 1024 * 1024;

/** Edit Profile: the company seal on the front of every card (above Issuing
 *  Authority) and the company details printed on the back. */
export function EditCompanyDialog({ open, company, onClose, onSaved }: Props) {
  const [draft, setDraft] = useState<IdCardCompany>(company);
  const [saving, setSaving] = useState(false);
  /** The seal as chosen, kept so it can be adjusted again; draft.seal is the cut-out. */
  const [original, setOriginal] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setDraft(company);
      setOriginal(null);
      setAdjusting(false);
    }
  }, [open, company]);

  function pickSeal(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) return showError("Choose a picture (PNG or JPG).");
    if (file.size > MAX_SEAL_BYTES) return showError("That picture is over 10 MB. Choose a smaller one.");
    const reader = new FileReader();
    reader.onload = () => {
      setOriginal(String(reader.result));
      setAdjusting(true);
    };
    reader.readAsDataURL(file);
  }

  const set = (key: keyof IdCardCompany) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setDraft((d) => ({ ...d, [key]: e.target.value }));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const saved = await idForgeApi.saveCompany(draft);
      onSaved(saved);
      showSuccess("Saved. Every card now shows these details.");
      onClose();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't save the company details.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onClose={() => !saving && onClose()} title="Edit Profile" className="sm:max-w-lg">
      <form onSubmit={save} className="flex flex-col gap-4 p-1">
        <p className="text-body-regular text-text-secondary">
          The seal goes on the front of every ID card, above Issuing Authority. The other details go on the back.
        </p>
        <Field label="Company Seal" group>
          {adjusting && original ? (
            <PhotoAdjuster
              key={original}
              src={original}
              frame={SEAL_FRAME}
              fit="contain"
              frameClassName={s.sealFrame}
              hint="Drag the seal to place it, and slide to make it bigger or smaller."
              doneLabel="Use Seal"
              onDone={(cut) => {
                setDraft((x) => ({ ...x, seal: cut }));
                setAdjusting(false);
              }}
              onCancel={() => {
                setAdjusting(false);
                if (!draft.seal) setOriginal(null);
              }}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              {draft.seal ? (
                <span className={`flex h-14 w-24 items-center justify-center rounded-lg border border-separator-border p-1 ${s.sealFrame}`}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- a local picture, not a page asset */}
                  <img src={draft.seal} alt="Company seal" className="h-full w-full object-contain" />
                </span>
              ) : (
                <span className="flex h-14 w-24 items-center justify-center rounded-lg border border-dashed border-separator-border bg-fill-1 text-text-tertiary">
                  <ImageAdd className="h-5 w-5" />
                </span>
              )}
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="rounded-full border border-border-button-default px-4 py-1.5 text-body-medium text-text-primary hover:bg-fill-2"
              >
                {draft.seal ? "Change Seal" : "Choose Seal"}
              </button>
              {draft.seal && original && (
                <button
                  type="button"
                  onClick={() => setAdjusting(true)}
                  className="flex items-center gap-1.5 rounded-full border border-border-button-default px-4 py-1.5 text-body-medium text-text-primary hover:bg-fill-2"
                >
                  <Crop className="h-4 w-4" />
                  Adjust
                </button>
              )}
              {draft.seal && (
                <button
                  type="button"
                  aria-label="Remove seal"
                  onClick={() => {
                    setDraft((x) => ({ ...x, seal: null }));
                    setOriginal(null);
                  }}
                  className="rounded-full p-1.5 text-text-secondary hover:bg-fill-2"
                >
                  <Close className="h-4 w-4" />
                </button>
              )}
            </div>
          )}
          <input ref={fileRef} type="file" accept="image/png,image/jpeg" hidden onChange={pickSeal} />
        </Field>
        <Field label="Address" required>
          <textarea required rows={3} maxLength={MAX} value={draft.address} onChange={set("address")} className={inputClassLower} />
        </Field>
        <Field label="Phone Number" required>
          <input required maxLength={MAX} value={draft.phone} onChange={set("phone")} className={inputClassLower} />
        </Field>
        <Field label="Email Address" required>
          <input required type="email" maxLength={MAX} value={draft.email} onChange={set("email")} className={inputClassLower} />
        </Field>
        <Field label="Website" required>
          <input required maxLength={MAX} value={draft.website} onChange={set("website")} className={inputClassLower} />
        </Field>
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border border-border-button-default px-4 py-2 text-body-medium text-text-primary hover:bg-fill-2 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || adjusting}
            title={adjusting ? "Finish adjusting the seal first (Use Seal or Cancel)" : undefined}
            className="rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid hover:bg-accent-solid-hover disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
