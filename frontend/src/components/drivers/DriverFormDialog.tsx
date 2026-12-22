"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { RiFileTextLine as FileText, RiEyeLine as Eye, RiEyeOffLine as EyeOff, RiKey2Line as KeyRound } from "@remixicon/react";
import { showError } from "@/lib/feedback";
import { validateFileSize } from "@/lib/file-limits";
import { Dialog } from "@/components/ui/Dialog";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { Field, inputClass, inputClassLower } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { Avatar } from "@/components/ui/Avatar";
import { FilePreviewBadge } from "@/components/ui/FilePreviewBadge";
import { driversApi } from "@/lib/api";
import type { Driver } from "@/types/driver";
import { useFormDraft, clearFormDraft } from "@/hooks/useFormDraft";

export const DRAFT_KEY = "erp_driver_form_draft";

const sectionHeadingClass =
  "text-caption-1-semibold text-accent-text-strong bg-accent-surface px-3 py-2 rounded-lg";

export type DriverFiles = { photo?: File | null; aadhaar?: File | null; license?: File | null };

type DriverFormDialogProps = {
  open: boolean;
  onClose: () => void;
  onSave: (driver: Driver, files: DriverFiles) => void;
  initialData: Driver | null;
};

/** The username a contact number gives: its first mobile number as 10 digits
 *  (spaces, dashes, +91 and a leading 0 dropped). Drivers log in to the driver
 *  app with this number (backend routers/driver_app.py reads it the same way). */
function usernameFromContact(contact: string): string {
  const first = contact.split(/[,/;]|\s{2,}/)[0] ?? "";
  let digits = first.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits;
}

const emptyForm: Omit<Driver, "id" | "driverId"> = {
  photoUrl: null,
  name: "",
  aadhaarNumber: "",
  aadhaarFileName: null,
  dateOfBirth: "",
  dateOfJoining: "",
  email: "",
  contactNumber: "",
  address: "",
  licenseNumber: "",
  licenseExpiryDate: "",
  licenseFileName: null,
  form11: "",
  esiNumber: "",
  panNumber: "",
  agreementSigned: "",
  bankName: "",
  bankBranchName: "",
  accountNumber: "",
  ifscCode: "",
  username: "",
  password: "",
};

export function DriverFormDialog({
  open,
  onClose,
  onSave,
  initialData,
}: DriverFormDialogProps) {
  const [form, setForm] = useState<Omit<Driver, "id" | "driverId">>(emptyForm);
  const [files, setFiles] = useState<DriverFiles>({});
  const [showPassword, setShowPassword] = useState(false);
  const [changePassword, setChangePassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [nextDriverId, setNextDriverId] = useState<string | null>(null);
  const lastAutoUsername = useRef<string>("");

  useEffect(() => {
    if (open) {
      const { id: _id, driverId: _driverId, ...rest } = initialData ?? {
        id: "",
        driverId: "",
        ...emptyForm,
      };
      setForm({ ...rest, password: "" });
      setFiles({});
      setChangePassword(false);
      lastAutoUsername.current = rest.username;
    }
  }, [open, initialData]);

  useEffect(() => {
    if (!open || initialData) return;
    setNextDriverId(null);
    // Fetched from the backend (not computed from the currently-loaded driver list),
    // since it must account for archived drivers' still-reserved IDs too — see
    // drivers.py's get_next_driver_id.
    driversApi.getNextId().then(setNextDriverId).catch(() => setNextDriverId(null));
  }, [open, initialData]);

  useFormDraft(DRAFT_KEY, open && !initialData, form, setForm);

  function update<K extends keyof Omit<Driver, "id" | "driverId">>(
    key: K,
    value: Omit<Driver, "id" | "driverId">[K]
  ) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function handleContactChange(value: string) {
    setForm((prev) => {
      const shouldSyncUsername = prev.username === lastAutoUsername.current;
      const auto = usernameFromContact(value);
      lastAutoUsername.current = shouldSyncUsername ? auto : lastAutoUsername.current;
      return {
        ...prev,
        contactNumber: value,
        username: shouldSyncUsername ? auto : prev.username,
      };
    });
  }

  const contactUsername = usernameFromContact(form.contactNumber);

  function resetUsernameToContact() {
    lastAutoUsername.current = contactUsername;
    update("username", contactUsername);
  }

  const usernameIsSynced = form.username === contactUsername && contactUsername !== "";

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const driverIdForSave = initialData?.driverId ?? nextDriverId;
    if (!driverIdForSave) {
      showError("Still fetching the next Driver ID — please wait a moment and try again.");
      return;
    }
    onSave(
      { id: initialData?.id ?? crypto.randomUUID(), driverId: driverIdForSave, ...form },
      files,
    );
  }

  const driverId = initialData?.driverId ?? nextDriverId ?? "Loading…";

  return (
    <Dialog tour="driver-form" open={open} onClose={onClose} title={initialData ? "Edit Driver" : "Add Driver"}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <Field label="Driver ID" required>
          <input
            type="text"
            value={driverId}
            readOnly
            disabled
            className={`${inputClass} cursor-not-allowed bg-fill-1 text-text-secondary`}
          />
        </Field>

        <Field label="Driver's Photo (Max 25MB)" required>
          <div className="flex items-center gap-4">
            <Avatar photoUrl={form.photoUrl} label={form.name || driverId} size={56} />
            <input
              type="file"
              accept="image/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                if (!validateFileSize(file)) { e.target.value = ""; return; }
                setFiles((prev) => ({ ...prev, photo: file }));
                const reader = new FileReader();
                reader.onload = () => setForm((prev) => ({ ...prev, photoUrl: reader.result as string }));
                reader.readAsDataURL(file);
              }}
              className="text-sm text-text-secondary file:mr-3 file:rounded-lg file:border-0 file:bg-accent-surface file:px-3 file:py-2 file:text-sm file:font-medium file:text-accent-text hover:file:bg-accent-surface-strong"
            />
          </div>
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Driver's Name" required>
            <input
              type="text"
              required
              value={form.name}
              onChange={(e) => update("name", e.target.value)}
              className={inputClass}
              placeholder="e.g. Suresh Kumar"
            />
          </Field>

          <Field label="Driver Aadhaar Number" required>
            <input
              type="text"
              required
              value={form.aadhaarNumber}
              onChange={(e) => update("aadhaarNumber", e.target.value)}
              className={inputClass}
              placeholder="e.g. 1234 5678 9012"
            />
          </Field>

          <Field label="Date of Birth" required>
            <DatePickerInput
              required
              value={form.dateOfBirth}
              onChange={(v) => update("dateOfBirth", v)}
              className={inputClass}
            />
          </Field>

          <Field label="Date of Joining" required>
            <DatePickerInput
              required
              value={form.dateOfJoining}
              onChange={(v) => update("dateOfJoining", v)}
              className={inputClass}
            />
          </Field>

          <Field label="Email">
            <input
              type="email"
              value={form.email}
              onChange={(e) => update("email", e.target.value)}
              className={inputClassLower}
              placeholder="name@company.com"
            />
          </Field>

          <Field label="Contact Number" required>
            <input
              type="tel"
              required
              value={form.contactNumber}
              onChange={(e) => handleContactChange(e.target.value)}
              className={inputClass}
              placeholder="+91 90000 00000"
            />
          </Field>

          <Field label="License Number" required>
            <input
              type="text"
              required
              value={form.licenseNumber}
              onChange={(e) => update("licenseNumber", e.target.value)}
              className={inputClass}
              placeholder="e.g. TN38 20180012345"
            />
          </Field>

          <Field label="License Expiry Date" required>
            <DatePickerInput
              required
              value={form.licenseExpiryDate}
              onChange={(v) => update("licenseExpiryDate", v)}
              className={inputClass}
            />
          </Field>

          <Field label="Form 11" required>
            <GlassSelect
              value={form.form11}
              onChange={(val) => update("form11", val as Driver["form11"])}
              options={[
                { value: "", label: "Select" },
                { value: "Yes", label: "Yes" },
                { value: "No", label: "No" }
              ]}
            />
          </Field>

          <Field label="ESI Number">
            <input
              type="text"
              value={form.esiNumber}
              onChange={(e) => update("esiNumber", e.target.value)}
              className={inputClass}
              placeholder="e.g. TN/100/123456789"
            />
          </Field>

          <Field label="PAN Number">
            <input
              type="text"
              value={form.panNumber}
              onChange={(e) => update("panNumber", e.target.value)}
              className={inputClass}
              placeholder="e.g. ABCDE1234F"
            />
          </Field>

          <Field label="Agreement Signed" required>
            <GlassSelect
              value={form.agreementSigned}
              onChange={(val) => update("agreementSigned", val as Driver["agreementSigned"])}
              options={[
                { value: "", label: "Select" },
                { value: "Yes", label: "Yes" },
                { value: "No", label: "No" }
              ]}
            />
          </Field>
        </div>

        <div className="rounded-lg border border-separator-border p-4">
          <p className={sectionHeadingClass}>Bank Account Details</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Bank Name">
              <input
                type="text"
                value={form.bankName}
                onChange={(e) => update("bankName", e.target.value)}
                className={inputClass}
                placeholder="e.g. HDFC Bank"
              />
            </Field>

            <Field label="Branch Name of the Bank">
              <input
                type="text"
                value={form.bankBranchName}
                onChange={(e) => update("bankBranchName", e.target.value)}
                className={inputClass}
                placeholder="e.g. Coimbatore Main"
              />
            </Field>

            <Field label="Account Number">
              <input
                type="text"
                value={form.accountNumber}
                onChange={(e) => update("accountNumber", e.target.value)}
                className={inputClass}
                placeholder="e.g. 1234567890123456"
              />
            </Field>

            <Field label="IFSC Code">
              <input
                type="text"
                value={form.ifscCode}
                onChange={(e) => update("ifscCode", e.target.value)}
                className={inputClass}
                placeholder="e.g. HDFC0001234"
              />
            </Field>
          </div>
        </div>

        <Field label="Address" required>
          <textarea
            required
            value={form.address}
            onChange={(e) => update("address", e.target.value)}
            className={inputClass}
            rows={3}
          />
        </Field>

        <div className="rounded-lg border border-separator-border p-4 flex flex-col gap-4">
          <p className={sectionHeadingClass}>Software Credentials</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Username (auto-filled from contact number)">
              <input
                type="text"
                value={form.username}
                onChange={(e) => {
                  lastAutoUsername.current = "";
                  update("username", e.target.value);
                }}
                className={inputClass}
                placeholder="Auto-filled from contact number"
              />
              {usernameIsSynced ? (
                <p className="mt-1 text-xs text-success-text">&#10003; Synced with contact number</p>
              ) : contactUsername ? (
                <button
                  type="button"
                  onClick={resetUsernameToContact}
                  className="mt-1 text-xs text-accent-text underline hover:text-accent-text-strong"
                >
                  Reset to contact number
                </button>
              ) : null}
            </Field>

            <Field label="Password" required={!initialData}>
              <input
                type="password"
                required={!initialData}
                readOnly={!!initialData}
                value={initialData ? "••••••••" : form.password}
                onChange={(e) => !initialData && update("password", e.target.value)}
                className={`${inputClassLower} ${initialData ? "bg-fill-1 text-text-tertiary cursor-not-allowed" : ""}`}
                placeholder="Set a login password"
              />
            </Field>
          </div>

          {initialData && (
            <div>
              <button
                type="button"
                onClick={() => {
                  setChangePassword((v) => !v);
                  update("password", "");
                }}
                className="flex items-center gap-2 text-body-medium text-accent-text hover:text-accent-text-strong transition-colors"
              >
                <KeyRound className="w-4 h-4" />
                {changePassword ? "Cancel password change" : "Change password"}
              </button>
              {changePassword && (
                <div className="mt-3">
                  <Field label="New Password" required>
                    <div className="relative">
                      <input
                        type={showNewPassword ? "text" : "password"}
                        required
                        value={form.password}
                        onChange={(e) => update("password", e.target.value)}
                        className={`${inputClassLower} pr-10`}
                        placeholder="Enter new password"
                      />
                      <button
                        type="button"
                        onClick={() => setShowNewPassword(!showNewPassword)}
                        className="absolute right-3 top-2.5 text-text-tertiary hover:text-text-secondary focus:outline-none"
                      >
                        {showNewPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </Field>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Driver Aadhaar Proof (PDF) (Max 25MB)">
            <input
              type="file"
              accept="application/pdf,image/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                if (!validateFileSize(file)) { e.target.value = ""; return; }
                setFiles((prev) => ({ ...prev, aadhaar: file }));
                update("aadhaarFileName", file.name);
              }}
              className="text-sm text-text-secondary file:mr-3 file:rounded-lg file:border-0 file:bg-accent-surface file:px-3 file:py-2 file:text-sm file:font-medium file:text-accent-text hover:file:bg-accent-surface-strong"
            />
            <FilePreviewBadge
              fileName={form.aadhaarFileName}
              fileObj={files.aadhaar}
              entity="drivers"
              entityId={initialData?.id}
              field="aadhaar"
            />
          </Field>

          <Field label="License Proof (PDF) (Max 25MB)">
            <input
              type="file"
              accept="application/pdf,image/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                if (!validateFileSize(file)) { e.target.value = ""; return; }
                setFiles((prev) => ({ ...prev, license: file }));
                update("licenseFileName", file.name);
              }}
              className="text-sm text-text-secondary file:mr-3 file:rounded-lg file:border-0 file:bg-accent-surface file:px-3 file:py-2 file:text-sm file:font-medium file:text-accent-text hover:file:bg-accent-surface-strong"
            />
            <FilePreviewBadge
              fileName={form.licenseFileName}
              fileObj={files.license}
              entity="drivers"
              entityId={initialData?.id}
              field="license"
            />
          </Field>
        </div>

        <div className="mt-2 flex justify-end gap-3">
          <button
            type="button"
            onClick={() => { clearFormDraft(DRAFT_KEY); onClose(); }}
            className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn-interactive rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {initialData ? "Save Changes" : "Add Driver"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
