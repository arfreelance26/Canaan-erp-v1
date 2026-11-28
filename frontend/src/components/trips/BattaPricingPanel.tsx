"use client";

import { useEffect, useState, type ReactNode } from "react";
import { RiPencilLine } from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { showError, showSuccess } from "@/lib/feedback";
import { branchesApi, customersApi, defaultBattaApi, trucksApi } from "@/lib/api";
import { battaFromPercent, matchCustomerPricing, matchFinalPricing, toDefaultBattaCargoType } from "@/lib/trip-pricing";
import type { Trip } from "@/types/trip";
import type { CustomerPricing } from "@/types/customer-pricing";
import type { FinalCustomerPricing } from "@/types/final-customer-pricing";

/**
 * Verify Trip → Driver Batta marked wrong → this panel, to the right of the window.
 * Two cards: the route's Customer Pricing, then its Final Customer Pricing. Each
 * shows the batta its price gives (the truck branch's %) with "Use this", which
 * fills the correction box. Admin / Accounts can change (or add) the route's
 * "Hire Amount as per Accounts" here too: it's saved to Final Customer Pricing
 * for future trips and logged in the Our Customers Edit History.
 */

type Loaded = {
  final: FinalCustomerPricing | null;
  pricing: CustomerPricing | null;
  /** "percent": Normal batta (branch % of a hire). Otherwise the price doesn't set it. */
  mode: "percent" | "default" | "custom" | "return";
  pct: number | null;
  /** Default Batta rate (mode "default"). */
  defaultRate: number | null;
};

const rs = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (v: string | null | undefined) => {
  const x = v == null || v === "" ? NaN : parseFloat(v);
  return isNaN(x) ? null : x;
};

export function BattaPricingPanel({
  trip,
  customerName,
  currentBatta,
  onUse,
}: {
  trip: Trip;
  customerName: string;
  currentBatta: number;
  onUse: (amount: number) => void;
}) {
  const [data, setData] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const { user } = useAuth();
  const canEditFinal = user?.softwareDesignation === "Admin" || user?.softwareDesignation === "Accounts";
  // Editing / adding the final price: the typed amounts.
  const [edit, setEdit] = useState<{ actual: string; accounts: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    setData(null);
    setFailed(false);
    setEdit(null);
    (async () => {
      const [finals, prices, trucks, branches] = await Promise.all([
        // A one-off customer (typed, not from Our Customers) has no prices.
        trip.customerId ? customersApi.listFinalPricing(trip.customerId) : Promise.resolve([]),
        trip.customerId ? customersApi.listPricing(trip.customerId) : Promise.resolve([]),
        trucksApi.list(),
        branchesApi.list(),
      ]);
      const final = matchFinalPricing(finals, trip.customerDestinationId, trip.destination);
      const pricing = matchCustomerPricing(prices, trip.customerDestinationId, trip.destination);
      const truck = trucks.find((t) => t.truckId === trip.vehicleId || t.registrationNumber === trip.vehicleId);
      const branch = truck ? branches.find((b) => b.name === truck.branchRegisteredTo) : undefined;

      // Same rules as Assign Trip.
      let mode: Loaded["mode"] = "percent";
      let defaultRate: number | null = null;
      if (trip.tripCategory === "RETURN TRIP") mode = "return";
      else if (trip.driverCompensationType === "CUSTOM") mode = "custom";
      else if (trip.driverCompensationType === "DEFAULT") {
        mode = "default";
        const rates = branch ? await defaultBattaApi.list(branch.id) : [];
        const row = rates.find((r) => r.tripType === trip.tripCategory && r.cargoType === toDefaultBattaCargoType(trip.containerSpecification));
        defaultRate = row?.amount != null ? Number(row.amount) : null;
      }
      const pct = branch ? parseFloat(branch.driverHaltDayPercentage || "0") : null;
      if (live) setData({ final, pricing, mode, pct, defaultRate });
    })().catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [trip.id, trip.customerId, trip.customerDestinationId, trip.destination, trip.vehicleId, trip.tripCategory,
      trip.driverCompensationType, trip.containerSpecification]);

  const tripHire = num(trip.transportHireAmount);
  // Data loaded by an older version of this panel (a hot reload) has no mode: treat as loading.
  const ready = data && data.mode ? data : null;
  // A final price can be added only for a customer from Our Customers on a known route.
  const canAddFinal = canEditFinal && !!trip.customerId && !!trip.customerDestinationId;

  async function saveFinal() {
    if (!ready || !edit) return;
    const accounts = edit.accounts.trim();
    const actual = edit.actual.trim();
    if (!accounts || isNaN(Number(accounts)) || Number(accounts) <= 0) {
      showError("Enter the Hire Amount as per Accounts.");
      return;
    }
    if (actual && (isNaN(Number(actual)) || Number(actual) <= 0)) {
      showError("Enter a valid Actual Hire Amount.");
      return;
    }
    const source = `Verify Trip ${trip.tripId}`;
    setSaving(true);
    try {
      const final = ready.final
        ? await customersApi.updateFinalPricing(ready.final.customerId, ready.final.id, {
            actualHireAmount: ready.final.actualHireAmount,
            accountsHireAmount: accounts,
            clientVersion: ready.final.version,
          }, source)
        : await customersApi.createFinalPricing(trip.customerId, {
            customerDestinationId: trip.customerDestinationId!,
            customerDestination: String(ready.pricing?.customerDestination || trip.destination),
            actualHireAmount: actual || null,
            accountsHireAmount: accounts,
          }, source);
      setData({ ...ready, final });
      setEdit(null);
      showSuccess(ready.final
        ? "Final pricing updated. Future trips on this route will use it."
        : "Final pricing added. Future trips on this route will use it.");
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't save the final pricing.");
    } finally {
      setSaving(false);
    }
  }

  const finalEditor = ready && edit && (
    <div className="flex flex-col gap-2 px-3 pb-3 pt-2 text-sm">
      {ready.final ? (
        <div className="flex justify-between gap-3">
          <span className="text-text-secondary">Actual Hire Amount</span>
          <span className="tabular-nums text-text-primary">{num(ready.final.actualHireAmount) != null ? rs(num(ready.final.actualHireAmount)!) : "—"}</span>
        </div>
      ) : (
        <AmountInput label="Actual Hire Amount" value={edit.actual} onChange={(v) => setEdit({ ...edit, actual: v })}
          onEnter={saveFinal} onEscape={() => setEdit(null)} />
      )}
      <AmountInput label="Hire Amount as per Accounts" value={edit.accounts} onChange={(v) => setEdit({ ...edit, accounts: v })}
        onEnter={saveFinal} onEscape={() => setEdit(null)} autoFocus />
      <p className="rounded-lg bg-warning-surface px-2.5 py-1.5 text-caption-1-medium text-warning-text">
        This {ready.final ? "changes" : "sets"} the final price for this route. Future trips use it too, and it&apos;s recorded in the Edit History.
      </p>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => setEdit(null)} disabled={saving}
          className="h-8 rounded-lg px-3 text-caption-1-semibold text-text-secondary hover:bg-fill-1 disabled:opacity-50">
          Cancel
        </button>
        <button type="button" onClick={saveFinal} disabled={saving}
          className="h-8 rounded-lg bg-accent-solid px-3 text-caption-1-semibold text-on-solid shadow-sm hover:bg-accent-solid-hover disabled:opacity-50">
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-fit w-full flex-col overflow-hidden rounded-2xl border border-separator-border bg-background-primary-default shadow-[0_10px_40px_rgba(0,0,0,0.12)]">
      <div className="px-4 pb-3 pt-4">
        <p className="text-body-semibold text-text-primary">Check the Driver Batta</p>
        <p className="mt-0.5 truncate text-caption-1-medium text-text-tertiary">
          {customerName || "—"} · {trip.origin} → {trip.destination}
        </p>
        {/* What's on this trip now — the thing being checked */}
        <div className="mt-3 grid grid-cols-2 gap-2">
          <div className="rounded-xl bg-fill-1 px-3 py-2">
            <p className="text-caption-2-semibold text-text-tertiary">Hire on this trip</p>
            <p className="mt-0.5 text-body-semibold tabular-nums text-text-primary">{tripHire != null ? rs(tripHire) : "—"}</p>
          </div>
          <div className="rounded-xl bg-danger-surface px-3 py-2">
            <p className="text-caption-2-semibold text-danger-text">Batta on the sheet</p>
            <p className="mt-0.5 text-body-semibold tabular-nums text-danger-text">{rs(currentBatta)}</p>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-3 border-t border-separator-border bg-fill-1/60 p-4">
        {failed ? (
          <p className="text-caption-1-medium text-danger-text">Couldn&apos;t load the pricing. Close and open the trip again.</p>
        ) : !ready ? (
          <p className="text-caption-1-medium text-text-tertiary">Loading the pricing…</p>
        ) : (
          <>
            <PriceCard
              title="Customer Pricing"
              tag="Our Customer Pricing"
              empty={ready.pricing ? null : "No customer pricing for this route."}
              rows={ready.pricing ? [{ label: "Hire Amount", value: num(ready.pricing.rate) }] : []}
              note={ready.pricing?.remarks ? `“${ready.pricing.remarks}”` : null}
              hire={num(ready.pricing?.rate)}
              data={ready}
              currentBatta={currentBatta}
              onUse={onUse}
            />
            <PriceCard
              title="Final Customer Pricing"
              tag="Final"
              accent
              empty={ready.final ? null : "No final pricing for this route."}
              rows={ready.final ? [
                { label: "Actual Hire Amount", value: num(ready.final.actualHireAmount) },
                { label: "Hire as per Accounts", value: num(ready.final.accountsHireAmount), strong: true,
                  onEdit: canEditFinal ? () => setEdit({ actual: "", accounts: ready.final?.accountsHireAmount ? String(num(ready.final.accountsHireAmount)) : "" }) : undefined },
              ] : []}
              editor={finalEditor || null}
              emptyAction={!ready.final && canAddFinal ? (
                <button type="button"
                  onClick={() => setEdit({ actual: ready.pricing?.rate ? String(num(ready.pricing.rate) ?? "") : "", accounts: "" })}
                  className="mt-2 h-8 rounded-lg border border-accent-border px-3 text-caption-1-semibold text-accent-text hover:bg-accent-surface">
                  Add final pricing
                </button>
              ) : null}
              note={null}
              hire={num(ready.final?.accountsHireAmount)}
              hireLabel="as per Accounts"
              data={ready}
              currentBatta={currentBatta}
              onUse={onUse}
            />

            {/* When a price doesn't set the batta: the reason (and the Default Batta, if that's the rule). */}
            {ready.mode === "default" && ready.defaultRate != null ? (
              <BattaLine amount={ready.defaultRate} how="Default Batta for this trip type and container" currentBatta={currentBatta} onUse={onUse} card />
            ) : ready.mode !== "percent" ? (
              <p className="rounded-xl border border-dashed border-separator-border px-3 py-2.5 text-caption-1-medium text-text-tertiary">
                {ready.mode === "return" ? "Return Trips aren't given a batta from the price."
                  : ready.mode === "custom" ? "This trip's batta is Custom, so the price doesn't set it."
                  : "No Default Batta rate for this trip type and container."}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** One pricing card: its amounts, and the batta its hire gives with "Use this". */
function PriceCard({
  title, tag, accent, empty, rows, note, hire, hireLabel, data, currentBatta, onUse, editor, emptyAction,
}: {
  title: string;
  tag: string;
  accent?: boolean;
  empty: string | null;
  rows: { label: string; value: number | null; strong?: boolean; onEdit?: () => void }[];
  /** Shown in place of the amounts while they're being edited. */
  editor?: ReactNode;
  /** Shown under the "no pricing" line (e.g. "Add final pricing"). */
  emptyAction?: ReactNode;
  note: string | null;
  /** The hire this card's batta is worked out from. */
  hire: number | null;
  hireLabel?: string;
  data: Loaded;
  currentBatta: number;
  onUse: (amount: number) => void;
}) {
  const batta = data.mode === "percent" ? battaFromPercent(hire, data.pct) : null;
  return (
    <div className={`overflow-hidden rounded-xl border bg-background-primary-default shadow-sm ${accent && !empty ? "border-accent-border" : "border-separator-border"}`}>
      <div className="flex items-center justify-between gap-2 px-3 pt-3">
        <p className="text-caption-1-semibold text-text-primary">{title}</p>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${accent ? "bg-accent-surface-strong text-accent-text" : "bg-fill-2 text-text-secondary"}`}>{tag}</span>
      </div>
      {editor ? (
        editor
      ) : empty ? (
        <div className="px-3 pb-3 pt-1.5">
          <p className="text-caption-1-medium text-text-tertiary">{empty}</p>
          {emptyAction}
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1 px-3 pb-3 pt-2 text-sm">
            {rows.map((r) => (
              <div key={r.label} className="flex justify-between gap-3">
                <span className={r.strong ? "font-medium text-text-primary" : "text-text-secondary"}>{r.label}</span>
                <span className="flex items-center gap-1">
                  <span className={`tabular-nums ${r.strong ? "font-semibold text-text-primary" : "text-text-primary"}`}>{r.value != null ? rs(r.value) : "—"}</span>
                  {r.onEdit && (
                    <button type="button" onClick={r.onEdit} title={`Change the ${r.label}`} aria-label={`Change the ${r.label}`}
                      className="rounded-md p-1 text-text-tertiary hover:bg-fill-1 hover:text-accent-text">
                      <RiPencilLine className="h-3.5 w-3.5" />
                    </button>
                  )}
                </span>
              </div>
            ))}
            {note && <p className="text-caption-1-regular text-text-tertiary">{note}</p>}
          </div>
          {data.mode === "percent" && (
            batta != null ? (
              <BattaLine
                amount={batta}
                how={`${data.pct}% of ${hire != null ? rs(hire) : "—"}${hireLabel ? ` (${hireLabel})` : ""}`}
                currentBatta={currentBatta}
                onUse={onUse}
              />
            ) : (
              <p className="border-t border-separator-border px-3 py-2.5 text-caption-1-regular text-text-tertiary">
                {data.pct == null ? "The truck's branch isn't known, so the batta can't be worked out." : "No amount to work the batta out from."}
              </p>
            )
          )}
        </>
      )}
    </div>
  );
}

/** A ₹ amount field for the final-price editor (Enter saves, Esc cancels). */
function AmountInput({ label, value, onChange, onEnter, onEscape, autoFocus }: {
  label: string; value: string; onChange: (v: string) => void; onEnter: () => void; onEscape: () => void; autoFocus?: boolean;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-caption-1-medium text-text-secondary">{label}</span>
      <span className="relative">
        <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary">₹</span>
        <input
          type="number" inputMode="decimal" min={0} step="any" value={value} autoFocus={autoFocus}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onEscape(); } }}
          className="h-9 w-full rounded-lg border border-separator-border bg-background-primary-default pl-6 pr-2 tabular-nums text-text-primary outline-none focus:border-accent-border"
        />
      </span>
    </label>
  );
}

/** "Driver Batta ₹X · how" with Use this (inside a card, or as its own card). */
function BattaLine({ amount, how, currentBatta, onUse, card }: {
  amount: number; how: string; currentBatta: number; onUse: (amount: number) => void; card?: boolean;
}) {
  const same = amount === currentBatta;
  return (
    <div className={card
      ? "flex items-center justify-between gap-3 rounded-xl border border-separator-border bg-background-primary-default px-3 py-2.5 shadow-sm"
      : "flex items-center justify-between gap-3 border-t border-separator-border bg-success-surface/50 px-3 py-2.5"}>
      <div className="min-w-0">
        <p className="text-caption-2-semibold text-text-tertiary">Driver Batta</p>
        <p className="text-body-semibold tabular-nums text-success-text">{rs(amount)}</p>
        <p className="truncate text-[11px] text-text-tertiary" title={how}>{how}</p>
      </div>
      <button
        type="button"
        onClick={() => onUse(amount)}
        disabled={same}
        title={same ? "The sheet already has this amount" : `Fill ${rs(amount)} into the correction box`}
        className="h-8 shrink-0 rounded-lg bg-accent-solid px-3 text-caption-1-semibold text-on-solid shadow-sm transition-colors hover:bg-accent-solid-hover disabled:bg-fill-2 disabled:text-text-tertiary disabled:shadow-none"
      >
        {same ? "On the sheet" : "Use this"}
      </button>
    </div>
  );
}
