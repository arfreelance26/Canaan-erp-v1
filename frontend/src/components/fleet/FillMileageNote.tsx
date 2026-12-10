/**
 * The mileage check under a diesel fill - on the Trip Sheet's Diesel Entry, the Fuel
 * Log's "Enter Fuel Log" and its edit dialog (2026-12-08). The gap since the fill
 * before, its km/L (gap / this fill's litres, the Fuel Log's own formula), how it
 * compares with the fill before and the truck's average, and the litres the
 * average expects.
 */

import { prompt } from "@/lib/feedback";

export type FillPoint = { odo: number; litres: number };

// The same bounds as the Fuel Log (backend maintenance.FUEL_KML_MIN/MAX): a loaded
// truck can't do worse or better - outside them it's a typo or a missed fill.
export const FUEL_KML_MIN = 1.5;
export const FUEL_KML_MAX = 6;

/** The gap a fill at `odo` closes, from the nearest fill below it in `points`, and
 *  the km/L of the gap before that ("last fill"; 0 when unknown or impossible). */
export function calcFillMileage(points: FillPoint[], odo: number, litres: number) {
  const before = points.filter((p) => p.odo > 0 && p.odo < odo).sort((a, b) => a.odo - b.odo);
  const prev = before[before.length - 1];
  if (!prev) return null;
  const gap = odo - prev.odo;
  const kmpl = litres > 0 ? gap / litres : 0;
  const prevPrev = before[before.length - 2];
  const lastKmpl = prevPrev && prev.litres > 0 ? (prev.odo - prevPrev.odo) / prev.litres : 0;
  return { prevOdo: prev.odo, gap, kmpl, lastKmpl: lastKmpl >= FUEL_KML_MIN && lastKmpl <= FUEL_KML_MAX ? lastKmpl : 0 };
}

// The mileage check on Save (backend fuel_check.py, the same rule): a fill over
// WORSE_PCT % worse than the truck's normal is saved with a reason; over
// ALERT_PCT % worse (or a likely typo) the Admins are alerted too; over
// ALERT_PCT % BETTER (a partial or missed fill?) is asked about, not alerted.
export const WORSE_PCT = 5;
export const ALERT_PCT = 15;

export type MileageCheck = { level: "check" | "alert" | "better"; kmpl: number; avg: number; pct: number | null; typo: boolean };

/** Whether this fill needs a reason to be saved (null: it's fine). Better than
 *  normal isn't a loss, but over ALERT_PCT % better is asked about (the tank
 *  not filled full, or a fill missed); an impossible km/L is a likely typo. */
export function mileageCheck(points: FillPoint[], odo: number, litres: number, avg: number): MileageCheck | null {
  if (!(odo > 0) || !(litres > 0)) return null;
  const calc = calcFillMileage(points, odo, litres);
  if (!calc || !(calc.gap > 0) || !(calc.kmpl > 0)) return null;
  const pct = avg > 0 ? ((calc.kmpl - avg) / avg) * 100 : null;
  if (calc.kmpl < FUEL_KML_MIN || calc.kmpl > FUEL_KML_MAX) return { level: "alert", kmpl: calc.kmpl, avg, pct, typo: true };
  if (pct === null) return null;
  if (pct <= -ALERT_PCT) return { level: "alert", kmpl: calc.kmpl, avg, pct, typo: false };
  if (pct <= -WORSE_PCT) return { level: "check", kmpl: calc.kmpl, avg, pct, typo: false };
  if (pct >= ALERT_PCT) return { level: "better", kmpl: calc.kmpl, avg, pct, typo: false };
  return null;
}

/** On Save: asks why a fill off normal (worse, or over 15% better) is being saved. The reason, or
 *  null when they go back to fix it. `label` names the fill(s), e.g. "Fill #2". */
export async function askMileageReason(checks: { label: string; check: MileageCheck }[]): Promise<string | null> {
  const lines = checks.map(({ label, check: c }) => `${label}: ${c.kmpl.toFixed(2)} km/L`
    + (c.typo ? " - looks like a typo or a missed fill"
      : ` - ${Math.abs(c.pct ?? 0).toFixed(1)}% ${c.level === "better" ? "better" : "worse"} than this truck's normal ${c.avg.toFixed(2)} km/L`));
  const alert = checks.some(({ check: c }) => c.level === "alert");
  const allBetter = checks.every(({ check: c }) => c.level === "better");
  const anyBetter = checks.some(({ check: c }) => c.level === "better");
  const which = allBetter ? "above" : anyBetter ? "off" : "below";
  const reason = await prompt({
    title: `${checks.length === 1 ? "This fill's" : "These fills'"} mileage is ${which} normal`,
    description: `${lines.join("\n")}\n\nCheck the odometer and the litres.${anyBetter ? " Better than normal usually means the tank wasn't filled full, or a fill before this one was never entered." : ""} If they're right, say why${alert ? " - the Admins will be alerted" : ""}.`,
    inputLabel: `Why is it ${which} normal?`,
    placeholder: allBetter
      ? "e.g. tank not filled full this time, a fill on the way wasn't entered"
      : "e.g. tank not filled full last time, loaded both ways, long wait at the port",
    confirmLabel: "Save anyway",
    cancelLabel: "Go back and check",
    required: true,
  });
  return reason?.trim() ? reason.trim() : null;
}

/** Under a diesel fill: the gap since the fill before, its mileage, how it compares
 *  with the last fill and the truck's average, and the litres the average expects. */
export function FillMileageNote({ odo, litres, avg, points }: {
  /** This fill's odometer and litres, as typed. */
  odo: number; litres: number;
  /** The truck's average km/L (Fuel Log stats); 0 when there aren't enough fills. */
  avg: number;
  /** The truck's other fills - never this fill itself. */
  points: FillPoint[];
}) {
  if (!(odo > 0)) return null;
  const calc = calcFillMileage(points, odo, litres);
  const hasFills = points.length > 0;
  const km = (v: number) => `${Math.round(v).toLocaleString("en-IN")} km`;
  const box = "mt-3 rounded-lg border px-3 py-2 text-caption-1-medium";
  if (!calc) {
    return hasFills ? (
      <p className={`${box} border-danger-border bg-danger-surface text-danger-text`}>
        This odometer is below every earlier fill of this truck - check the reading.
      </p>
    ) : (
      <p className={`${box} border-separator-border bg-fill-2 text-text-tertiary`}>
        This truck&apos;s first recorded fill - mileage shows from the next one.
      </p>
    );
  }
  if (!(litres > 0)) {
    return (
      <p className={`${box} border-separator-border bg-fill-2 text-text-secondary`}>
        Gap since last fill ({km(calc.prevOdo)}): <span className="font-semibold">{km(calc.gap)}</span>
        {avg > 0 && <> · Expected about <span className="font-semibold">{Math.round(calc.gap / avg)} L</span> at {avg.toFixed(2)} km/L</>}
      </p>
    );
  }
  const typo = calc.kmpl < FUEL_KML_MIN || calc.kmpl > FUEL_KML_MAX;
  const pct = (base: number) => ((calc.kmpl - base) / base) * 100;
  const vsAvg = avg > 0 ? pct(avg) : null;
  const off = typo ? 99 : Math.abs(vsAvg ?? 0);
  const tone = typo || off > 20 ? "border-danger-border bg-danger-surface text-danger-text"
    : off > 10 ? "border-warning-border bg-warning-surface text-warning-text"
    : "border-separator-border bg-fill-2 text-text-secondary";
  const signed = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}%`;
  const expected = avg > 0 ? calc.gap / avg : 0;
  return (
    <div className={`${box} ${tone}`}>
      <p>
        Gap since last fill ({km(calc.prevOdo)}): <span className="font-semibold">{km(calc.gap)}</span>
        {" · "}Mileage: <span className="font-semibold">{calc.kmpl.toFixed(2)} km/L</span>
      </p>
      {typo ? (
        <p className="mt-0.5 font-semibold">
          Looks like a typo - a loaded truck runs {FUEL_KML_MIN}-{FUEL_KML_MAX} km/L. Check the odometer and the litres (or a fill was missed).
        </p>
      ) : (
        <>
          <p className="mt-0.5">
            {calc.lastKmpl > 0 && <>vs last fill ({calc.lastKmpl.toFixed(2)} km/L): <span className="font-semibold">{signed(pct(calc.lastKmpl))}</span></>}
            {calc.lastKmpl > 0 && vsAvg !== null && " · "}
            {vsAvg !== null
              ? <>vs truck average ({avg.toFixed(2)} km/L): <span className="font-semibold">{signed(vsAvg)}</span></>
              : "Not enough fills for an average yet."}
          </p>
          {expected > 0 && (
            <p className="mt-0.5">
              Expected about <span className="font-semibold">{Math.round(expected)} L</span>, filled <span className="font-semibold">{litres.toLocaleString("en-IN")} L</span>
              {off > 20 ? " - check the litres or the odometer." : off > 10 ? " - worth a look." : ""}
            </p>
          )}
        </>
      )}
    </div>
  );
}
