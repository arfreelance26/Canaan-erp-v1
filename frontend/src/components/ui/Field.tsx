import { cn } from "@/lib/utils";

// NOTE: dark mode is handled by the CSS-variable remap in globals.css (the gray
// scale inverts + bg-white is overridden). Do NOT add `dark:` variants here —
// they resolve against the inverted scale and produce dark text on dark surfaces.
export const inputClass =
  "w-full rounded-lg border border-separator-border px-3 py-2 text-sm text-text-primary bg-background-primary-default transition duration-200 focus:border-accent-solid focus:bg-background-primary-default shadow-md focus:outline-none hover:border-border-button-default hover:bg-fill-2 uppercase placeholder:normal-case placeholder:text-text-placeholder";

export const inputClassLower =
  "w-full rounded-lg border border-separator-border px-3 py-2 text-sm text-text-primary bg-background-primary-default transition duration-200 focus:border-accent-solid focus:bg-background-primary-default shadow-md focus:outline-none hover:border-border-button-default hover:bg-fill-2 placeholder:normal-case placeholder:text-text-placeholder input-no-transform";

type FieldProps = {
  label: string;
  children: React.ReactNode;
  className?: string;
  required?: boolean;
  /**
   * A set of buttons (route cards, Yes / No, a file's Remove …) rather than one
   * input. Without it the field is a <label>, which browsers tie to its FIRST
   * control: hovering anywhere in the field shows that button hovered, and
   * clicking the field's name or a gap presses it (e.g. silently picks the first
   * route). With `group` it's a labelled group instead. `npm run check:fields`
   * fails when a field starts with a button and doesn't say `group`.
   */
  group?: boolean;
};

export function Field({ label, children, className, required, group }: FieldProps) {
  const heading = (
    <span className="text-body-medium text-text-primary">
      {label}
      {required && <span className="text-danger-text ml-1">*</span>}
    </span>
  );
  if (group) {
    return (
      <div role="group" aria-label={label} className={cn("flex flex-col gap-1.5", className)}>
        {heading}
        {children}
      </div>
    );
  }
  return (
    <label className={cn("flex flex-col gap-1.5", className)}>
      {heading}
      {children}
    </label>
  );
}
