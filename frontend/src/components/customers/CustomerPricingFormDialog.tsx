"use client";

import { useEffect, useMemo, useState, useRef, type FormEvent } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import type { Customer } from "@/types/customer";
import type { CustomerDestination } from "@/types/customer-destination";
import type { CustomerPricing } from "@/types/customer-pricing";
import { useFormDraft, clearFormDraft } from "@/hooks/useFormDraft";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { RouteDiagram } from "./RouteDiagram";

export const DRAFT_KEY = "erp_customer_pricing_form_draft";

type CustomerPricingFormDialogProps = {
  open: boolean;
  onClose: () => void;
  onSave: (pricing: CustomerPricing) => void;
  initialData: CustomerPricing | null;
  /** What a new price starts with (read from a booking message). */
  prefill?: Partial<CustomerPricing>;
  customers: Customer[];
  destinations: CustomerDestination[];
  existingPricing: CustomerPricing[];
};

const emptyForm: Omit<CustomerPricing, "id"> = {
  customerId: "",
  customerDestinationId: null,
  customerDestination: "",
  rate: "",
  commissionAmount: "",
  remarks: "",
  status: "ACTIVE",
};

export function CustomerPricingFormDialog({
  open,
  onClose,
  onSave,
  initialData,
  prefill,
  customers,
  destinations,
  existingPricing,
}: CustomerPricingFormDialogProps) {
  const [form, setForm] = useState<Omit<CustomerPricing, "id">>(emptyForm);
  const [search, setSearch] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [customerError, setCustomerError] = useState(false);
  const [routeError, setRouteError] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      const { id: _id, ...rest } = initialData ?? { id: "", ...emptyForm, ...prefill };
      setForm(rest);
      const preselected = customers.find((c) => c.id === (initialData?.customerId ?? prefill?.customerId ?? ""));
      setSearch(preselected?.name ?? "");
      setDropdownOpen(false);
      setCustomerError(false);
      setRouteError(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialData]);

  useFormDraft(DRAFT_KEY, open && !initialData && !prefill, form, setForm);

  // Close dropdown on outside click
  useEffect(() => {
    if (!dropdownOpen) return;
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [dropdownOpen]);

  // When dropdown closes, restore search text to selected customer name
  useEffect(() => {
    if (!dropdownOpen) {
      const selected = customers.find((c) => c.id === form.customerId);
      setSearch(selected?.name ?? "");
    }
  }, [dropdownOpen, form.customerId, customers]);

  const filteredCustomers = useMemo(
    () => customers.filter((c) => c.name.toLowerCase().includes(search.toLowerCase())),
    [customers, search],
  );

  // Destination IDs that already have a Hire Amount set for this customer
  // (excluding the pricing entry currently being edited, so its own route
  // stays selectable). Keyed by the destination's actual id — NOT its label —
  // so two routes sharing identical address text (different container type,
  // say) are correctly treated as distinct and can each get their own price.
  const pricedRouteIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of existingPricing) {
      if (p.customerId !== form.customerId) continue;
      if (initialData && p.id === initialData.id) continue;
      if (!p.rate || String(p.rate).trim() === "") continue;
      if (p.customerDestinationId) set.add(p.customerDestinationId);
    }
    return set;
  }, [existingPricing, form.customerId, initialData]);

  // Legacy pricing rows for this customer that were never linked to a
  // specific destination id — the pre-existing-route migration deliberately
  // leaves a row unlinked rather than guess when its old text label matches
  // more than one destination (e.g. two routes both named "Chennai to
  // Hosur", different container types). These are invisible to the id-based
  // exclusion above, so this customer's "Add Pricing" flow surfaces them as
  // a warning instead of silently letting a duplicate get created.
  const unlinkedLegacyPricing = useMemo(() => {
    if (initialData) return []; // only relevant on create — edit handles its own row below
    return existingPricing.filter((p) =>
      p.customerId === form.customerId &&
      !p.customerDestinationId &&
      !!p.rate && String(p.rate).trim() !== ""
    );
  }, [existingPricing, form.customerId, initialData]);

  // The route this pricing entry is linked to — the route itself is never
  // editable here (only Hire Amount / Commission / Status are ever sent), so
  // once a destination id is known it's shown locked, not as a picker.
  const linkedDestination = useMemo(() => {
    if (!initialData?.customerDestinationId) return null;
    return destinations.find((d) => d.id === initialData.customerDestinationId) ?? null;
  }, [destinations, initialData]);

  // Editing a legacy row with no linked id yet: narrow the picker to routes
  // whose label actually matches the old text (the real ambiguous set),
  // never "every unpriced route" — resolves which specific route this old
  // entry belongs to instead of pretending the route is freely reassignable.
  const legacyCandidateRoutes = useMemo(() => {
    if (!initialData || initialData.customerDestinationId) return [];
    const label = (initialData.customerDestination ?? "").trim().toLowerCase();
    if (!label) return [];
    return destinations.filter((d) => {
      if (d.customerId !== initialData.customerId) return false;
      if (pricedRouteIds.has(d.id)) return false;
      const dLabel = (d.destinationName ?? d.destinationAddress ?? "").trim().toLowerCase();
      return dLabel === label;
    });
  }, [destinations, initialData, pricedRouteIds]);

  // Full destination records for this customer that don't have a Hire Amount
  // set yet — rendered as selectable route cards below. Create mode only.
  const availableRoutes = useMemo(() => {
    if (initialData) return [];
    return destinations
      .filter((d) => d.customerId === form.customerId)
      .filter((d) => !pricedRouteIds.has(d.id));
  }, [destinations, form.customerId, pricedRouteIds, initialData]);

  function update<K extends keyof Omit<CustomerPricing, "id">>(key: K, value: Omit<CustomerPricing, "id">[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function handleCustomerChange(customerId: string) {
    setForm((prev) => ({ ...prev, customerId, customerDestinationId: null, customerDestination: "" }));
  }

  function selectCustomer(customer: Customer) {
    handleCustomerChange(customer.id);
    setSearch(customer.name);
    setDropdownOpen(false);
    setCustomerError(false);
  }

  function handleSearchChange(value: string) {
    setSearch(value);
    setDropdownOpen(true);
    if (!value) handleCustomerChange("");
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form.customerId) {
      setCustomerError(true);
      return;
    }
    // Route is only ever choosable on create, or while resolving a legacy
    // unlinked row — an already-linked edit keeps whatever id it already has.
    const routeSelectable = !initialData || !linkedDestination;
    if (routeSelectable && !form.customerDestinationId) {
      setRouteError(true);
      return;
    }
    setRouteError(false);
    onSave({ id: initialData?.id ?? crypto.randomUUID(), ...form });
  }

  return (
    <Dialog tour="pricing-form" open={open} onClose={onClose} title={initialData ? "Edit Customer Pricing" : "Add Customer Pricing"}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">

        {/* Customer Name — searchable combobox */}
        <Field label="Customer Name" required>
          <div ref={containerRef} className="relative">
            <input
              type="text"
              value={search}
              onChange={(e) => handleSearchChange(e.target.value)}
              onFocus={() => setDropdownOpen(true)}
              placeholder="Search customer…"
              autoComplete="off"
              className={[
                inputClass,
                customerError ? "border-danger-border-strong focus:border-danger-solid" : "",
              ].join(" ")}
            />
            {dropdownOpen && (
              <div className="absolute z-50 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border border-separator-border bg-background-primary-default shadow-lg">
                {filteredCustomers.length === 0 ? (
                  <div className="px-3 py-2 text-sm text-text-tertiary">No customers found</div>
                ) : (
                  filteredCustomers.map((customer) => (
                    <button
                      key={customer.id}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => selectCustomer(customer)}
                      className={[
                        "w-full px-3 py-2 text-left text-sm transition-colors",
                        form.customerId === customer.id
                          ? "bg-accent-surface font-semibold text-accent-text"
                          : "text-text-primary hover:bg-fill-2",
                      ].join(" ")}
                    >
                      {customer.name}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
          {customerError && (
            <p className="mt-1 text-xs text-danger-text">Please select a customer from the list.</p>
          )}
        </Field>

        {initialData ? (
          linkedDestination ? (
            // Route is locked once a price is created — only Hire Amount /
            // Commission / Status are ever sent on save. Shown read-only so
            // it's clear the route itself can't be changed from here.
            <Field label="Route">
              <div className="rounded-2xl border border-separator-border bg-fill-1 p-4">
                <RouteDiagram
                  compact
                  originState={linkedDestination.originState}
                  originAddress={linkedDestination.originAddress}
                  destinationState={linkedDestination.destinationState}
                  destinationAddress={linkedDestination.destinationAddress}
                  approxDistanceKm={linkedDestination.approxDistanceKm}
                />
                {[linkedDestination.cargoClassification, linkedDestination.containerType, linkedDestination.weightInTons].filter(Boolean).length > 0 && (
                  <div className="mt-4 flex flex-wrap gap-1.5 border-t border-separator-border pt-3">
                    {[linkedDestination.cargoClassification, linkedDestination.containerType, linkedDestination.weightInTons].filter(Boolean).map((tag, i) => (
                      <span key={`${i}-${tag}`} className="rounded-full bg-success-surface px-2.5 py-1 text-caption-2-semibold text-success-text">
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </Field>
          ) : (
            // Legacy row created before pricing linked to a specific
            // destination id — its old text label matched more than one
            // route, so pick which one this entry actually belongs to.
            <Field label="Confirm Route" group required>
              <p className="mb-2 rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-text">
                This pricing entry predates route linking and matches more than one destination
                named &quot;{initialData.customerDestination}&quot;. Pick which route it&apos;s actually for.
              </p>
              {legacyCandidateRoutes.length === 0 ? (
                <p className="rounded-lg border border-dashed border-separator-border bg-fill-1 p-4 text-center text-xs text-text-tertiary">
                  No matching destinations found — the original route may have been deleted.
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 max-h-[28rem] overflow-y-auto p-1">
                  {legacyCandidateRoutes.map((d) => {
                    const value = d.destinationName ?? d.destinationAddress ?? "";
                    const selected = form.customerDestinationId === d.id;
                    const tags = [d.cargoClassification, d.containerType, d.weightInTons].filter(Boolean);
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => { setForm((prev) => ({ ...prev, customerDestinationId: d.id, customerDestination: value })); setRouteError(false); }}
                        className={[
                          "flex flex-col rounded-2xl border p-4 text-left shadow-sm transition duration-200",
                          selected
                            ? "border-accent-solid bg-accent-surface/60 ring-2 ring-accent-solid/30 shadow-md"
                            : "border-separator-border bg-background-primary-default hover:border-accent-border hover:bg-accent-surface-strong/20 hover:shadow-md",
                        ].join(" ")}
                      >
                        <RouteDiagram
                          compact
                          originState={d.originState}
                          originAddress={d.originAddress}
                          destinationState={d.destinationState}
                          destinationAddress={d.destinationAddress}
                          approxDistanceKm={d.approxDistanceKm}
                        />
                        {tags.length > 0 && (
                          <div className="mt-4 flex flex-wrap gap-1.5 border-t border-separator-border pt-3">
                            {tags.map((tag, i) => (
                              <span key={`${i}-${tag}`} className="rounded-full bg-success-surface px-2.5 py-1 text-caption-2-semibold text-success-text">
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              {routeError && (
                <p className="mt-2 text-xs text-danger-text">Please select which route this entry is for.</p>
              )}
            </Field>
          )
        ) : (
          <Field label="Available Routes" group required>
            <span className="mb-2 block text-xs text-text-tertiary">
              Only routes without a Hire Amount set yet are shown. Select one card.
            </span>
            {unlinkedLegacyPricing.length > 0 && (
              <p className="mb-2 rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-text">
                {unlinkedLegacyPricing.length} existing pricing {unlinkedLegacyPricing.length === 1 ? "entry" : "entries"} for
                this customer ({unlinkedLegacyPricing.map((p) => `"${p.customerDestination}"`).join(", ")}) {unlinkedLegacyPricing.length === 1 ? "hasn't" : "haven't"} been
                matched to a specific route yet. Edit {unlinkedLegacyPricing.length === 1 ? "it" : "them"} first to confirm
                the route before adding a new price here, to avoid creating a duplicate.
              </p>
            )}
            {!form.customerId ? (
              <p className="rounded-lg border border-dashed border-separator-border bg-fill-1 p-4 text-center text-xs text-text-tertiary">
                Select a customer first
              </p>
            ) : availableRoutes.length === 0 ? (
              <p className="rounded-lg border border-dashed border-separator-border bg-fill-1 p-4 text-center text-xs text-text-tertiary">
                No unpriced routes for this customer
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 max-h-[28rem] overflow-y-auto p-1">
                {availableRoutes.map((d) => {
                  const value = d.destinationName ?? d.destinationAddress ?? "";
                  const selected = form.customerDestinationId === d.id;
                  const tags = [d.cargoClassification, d.containerType, d.weightInTons].filter(Boolean);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => { setForm((prev) => ({ ...prev, customerDestinationId: d.id, customerDestination: value })); setRouteError(false); }}
                      className={[
                        "flex flex-col rounded-2xl border p-4 text-left shadow-sm transition duration-200",
                        selected
                          ? "border-accent-solid bg-accent-surface/60 ring-2 ring-accent-solid/30 shadow-md"
                          : "border-separator-border bg-background-primary-default hover:border-accent-border hover:bg-accent-surface-strong/20 hover:shadow-md",
                      ].join(" ")}
                    >
                      <RouteDiagram
                        compact
                        originState={d.originState}
                        originAddress={d.originAddress}
                        destinationState={d.destinationState}
                        destinationAddress={d.destinationAddress}
                        approxDistanceKm={d.approxDistanceKm}
                      />
                      {tags.length > 0 && (
                        <div className="mt-4 flex flex-wrap gap-1.5 border-t border-separator-border pt-3">
                          {tags.map((tag, i) => (
                            <span
                              key={`${i}-${tag}`}
                              className="rounded-full bg-success-surface px-2.5 py-1 text-caption-2-semibold text-success-text"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            {routeError && (
              <p className="mt-2 text-xs text-danger-text">Please select a route.</p>
            )}
          </Field>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Hire Amount" required>
            <DecimalInput type="number"
              required
              min="0"
              step="0.01"
              value={form.rate}
              onChange={(e) => update("rate", e.target.value)}
              onWheel={(e) => e.currentTarget.blur()}
              className={inputClass}
              placeholder="e.g. 25000"
            />
          </Field>

          <Field label="Commission Amount">
            <DecimalInput type="number"
              min="0"
              step="0.01"
              value={form.commissionAmount ?? ""}
              onChange={(e) => update("commissionAmount", e.target.value)}
              onWheel={(e) => e.currentTarget.blur()}
              className={inputClass}
              placeholder="e.g. 500"
            />
          </Field>
        </div>

        <Field label="Remarks">
          <textarea
            value={form.remarks ?? ""}
            onChange={(e) => update("remarks", e.target.value)}
            maxLength={500}
            rows={3}
            className={inputClass}
            placeholder="e.g. Rate agreed with the customer in March; includes loading at the CFS"
          />
        </Field>

        <div className="flex justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={() => { clearFormDraft(DRAFT_KEY); onClose(); }}
            className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn-interactive rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover"
          >
            {initialData ? "Save Changes" : "Add Pricing"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
