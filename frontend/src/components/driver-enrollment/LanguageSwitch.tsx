import { cn } from "@/lib/utils";
import type { EnrollmentLang } from "./form-kit";

/** The enrollment forms' language: English, Tamil, or both. */
export const FORM_LANGS: { value: EnrollmentLang; label: string; file: string }[] = [
  { value: "en", label: "English", file: "English" },
  { value: "ta", label: "Tamil", file: "Tamil" },
  { value: "bi", label: "Bilingual (English and Tamil)", file: "English and Tamil" },
];

export const isFormLang = (v: string | null): v is EnrollmentLang => v === "en" || v === "ta" || v === "bi";

export function LanguageSwitch({ value, onChange, tour }: { value: EnrollmentLang; onChange: (v: EnrollmentLang) => void; tour?: string }) {
  return (
    <div role="radiogroup" aria-label="Form language" data-tour={tour} className="flex shrink-0 gap-0.5 rounded-full border border-separator-border bg-fill-2 p-0.5 shadow-inner">
      {FORM_LANGS.map((l) => (
        <button
          key={l.value}
          type="button"
          role="radio"
          aria-checked={value === l.value}
          onClick={() => onChange(l.value)}
          className={cn(
            "h-9 whitespace-nowrap rounded-full px-4 text-body-medium transition duration-200",
            value === l.value ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary",
          )}
        >
          {l.label}
        </button>
      ))}
    </div>
  );
}
