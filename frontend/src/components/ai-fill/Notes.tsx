import { cx } from "@/utils/cx";

const TONES = {
  danger: "border-danger-border bg-danger-surface text-danger-text",
  warning: "border-warning-border bg-warning-surface text-warning-text",
  info: "border-border-button-default bg-background-secondary-default text-text-secondary",
};

/** A few lines the person should read before going on. Nothing when there are none. */
export function Notes({ tone, title, items }: { tone: keyof typeof TONES; title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className={cx("rounded-xl border px-4 py-3", TONES[tone])}>
      <p className="text-body-medium">{title}</p>
      <ul className="mt-1 flex list-disc flex-col gap-0.5 ps-5 text-body-2-regular">
        {items.map((x) => <li key={x}>{x}</li>)}
      </ul>
    </div>
  );
}
