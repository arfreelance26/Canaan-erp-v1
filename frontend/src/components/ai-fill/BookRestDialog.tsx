"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { Dialog } from "@/components/ui/Dialog";
import { inputClass } from "@/components/ui/Field";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { aiFillApi } from "@/lib/api";
import { enforceContainerFormat } from "@/lib/container-number";
import { confirmAction, showError, showSuccess } from "@/lib/feedback";
import { cx } from "@/utils/cx";
import type { AiRest, AiRestRow } from "@/types/ai-fill";

/**
 * "Book the other 4 the same way?" — after the first trip of a 5 x 20 job. Each
 * row needs its own truck; a row left empty stays pending on Assign Trips.
 */
export function BookRestDialog({ jobId, onClose, onBooked, onForm }: {
  jobId: number;
  onClose: () => void;
  /** Some were booked: the page reads its lists again. */
  onBooked: () => void;
  /** Book the next one in the form instead (another place, price or date). */
  onForm: () => void;
}) {
  const [rest, setRest] = useState<AiRest | null>(null);
  const [rows, setRows] = useState<AiRestRow[]>([]);
  const [problems, setProblems] = useState<Record<number, string[]>>({});
  const [busy, setBusy] = useState(false);

  function show(r: AiRest) {
    setRest(r);
    setRows(r.rows);
  }
  useEffect(() => {
    let live = true;
    aiFillApi.rest(jobId).then((r) => { if (live) show(r); })
      .catch((err) => { if (live) { showError(err instanceof Error ? err.message : "Couldn't open this job."); onClose(); } });
    return () => { live = false; };
  }, [jobId]);

  const edit = (n: number, patch: Partial<AiRestRow>) => {
    setRows((all) => all.map((r) => (r.n === n ? { ...r, ...patch } : r)));
    setProblems(({ [n]: _gone, ...others }) => others);
  };
  const chosen = rows.filter((r) => r.vehicleId);

  async function book() {
    setBusy(true);
    try {
      const checked = await aiFillApi.checkRest(jobId, chosen);
      const bad = Object.fromEntries(checked.map((r, i) => [chosen[i].n, r.problems] as const).filter(([, p]) => p.length > 0));
      setProblems(bad);
      // The ones with nothing in their way go ahead; the others stay, with the reason.
      const good = chosen.filter((r) => !bad[r.n]);
      if (good.length === 0) return;
      const held = chosen.length - good.length;
      const notes = [...(held ? [`${held} can't be booked yet and ${held === 1 ? "stays" : "stay"} on the list.`] : []),
        ...new Set(checked.flatMap((r) => (r.problems.length ? [] : r.warnings)))];
      const trips = good.length === 1 ? "1 trip" : `${good.length} trips`;
      const yes = await confirmAction(`Book ${trips} the same as ${rest?.like?.code}?`, notes.join("\n\n") || undefined, `Book ${trips}`);
      if (!yes.isConfirmed) return;
      // One by one: a refused one doesn't hold up the others.
      const done: string[] = [];
      const refused: Record<number, string[]> = { ...bad };
      let left = rest?.left ?? 0;
      for (const row of good) {
        try {
          const saved = await aiFillApi.bookSame(jobId, row);
          done.push(saved.tripCode);
          left = saved.job.left;
        } catch (err) {
          refused[row.n] = [err instanceof Error ? err.message : "Couldn't book this one."];
        }
      }
      if (done.length > 0) {
        showSuccess(`Booked ${done.join(", ")}.`);
        onBooked();
      }
      if (left === 0) return onClose();
      const next = await aiFillApi.rest(jobId);
      setRest(next);
      setRows(next.rows.map((r) => rows.find((x) => x.n === r.n) ?? r));
      setProblems(refused);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't book these.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={onClose} title={rest ? `Book the other ${rest.left} the same way?` : "Book the others the same way?"} className="max-w-3xl">
      {!rest ? (
        <p role="status" className="py-8 text-center text-body-regular text-text-tertiary">Loading…</p>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="text-body-regular text-text-secondary">
            Same as <span className="font-mono text-text-primary">{rest.like?.code}</span>: {rest.like?.customer}, {rest.like?.origin} → {rest.like?.destination}, {rest.like?.container}.
            The price, dates, billing and driver advance are copied too. Pick a truck for each one; leave the others empty to book them later.
          </p>
          <div className="flex flex-col gap-3">
            {rows.map((r, i) => {
              const elsewhere = new Set(rows.filter((o) => o.n !== r.n).map((o) => o.vehicleId));
              return (
                <div key={r.n} className={cx("rounded-2xl border p-4", problems[r.n] ? "border-danger-border" : "border-border-button-default")}>
                  <div className={cx("grid items-center gap-3", rest.both ? "sm:grid-cols-[2rem_1.6fr_1fr_1fr]" : "sm:grid-cols-[2rem_1.6fr_1fr]")}>
                    <span className="font-mono text-body-medium text-text-tertiary">{rest.booked.length + i + 1}</span>
                    <GlassCombobox strictSelect value={r.vehicleId} disabled={busy} placeholder="Truck and driver"
                      options={rest.trucks.filter((t) => !elsewhere.has(t.value))} onChange={(v) => edit(r.n, { vehicleId: v })} />
                    <input aria-label="Container no." className={cx(inputClass, "font-mono")} placeholder="Container no. (if known)" value={r.containerNumber} disabled={busy}
                      onChange={(e) => edit(r.n, { containerNumber: enforceContainerFormat(e.target.value) })} />
                    {rest.both && (
                      <input aria-label="Second container no." className={cx(inputClass, "font-mono")} placeholder="Second container" value={r.containerNumber2} disabled={busy}
                        onChange={(e) => edit(r.n, { containerNumber2: enforceContainerFormat(e.target.value) })} />
                    )}
                  </div>
                  {(problems[r.n] ?? (r.note ? [r.note] : [])).map((p) => (
                    <p key={p} className={cx("mt-2 text-body-2-regular", problems[r.n] ? "text-danger-text" : "text-warning-text")}>{p}</p>
                  ))}
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-3">
            <Button variant="ghost" className="me-auto" disabled={busy} onClick={onForm}>Something differs: use the form</Button>
            <Button variant="secondary" disabled={busy} onClick={onClose}>Later</Button>
            <Button disabled={busy || chosen.length === 0} onClick={book}>{busy ? "Booking…" : chosen.length ? `Book ${chosen.length}` : "Book"}</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
