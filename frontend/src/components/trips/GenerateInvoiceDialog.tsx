"use client";

import { useState, useMemo, useEffect, useRef, type FormEvent } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass, inputClassLower } from "@/components/ui/Field";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Customer } from "@/types/customer";
import type { TripClosureData } from "@/types/trip-closure";
import type { SacCode } from "@/types/sac-code";
import { aiFillApi, sacCodesApi, tripsApi } from "@/lib/api";
import { todayIst } from "@/lib/format-date";
import { useFormDraft, clearFormDraft } from "@/hooks/useFormDraft";
import { haltBilledOn, haltPayFromClosure } from "@/lib/halt-pay";
import { OWN_BILL_TO, OWN_GSTIN, billedToSelf, chargesKey, getLinkedExpenseValue, haltSacFor, invoiceChecks, invoiceTypeFor, isBlankService, lineFor, linesFor, roundGrandTotal, whyPicked, withLiveHire, withPicks, withoutPicks, type ServicePicks } from "@/lib/invoice-rules";

export const INVOICE_TYPES = ["Bill of Supply", "Transport Memo", "Tax Invoice"] as const;
export type InvoiceType = (typeof INVOICE_TYPES)[number];

export type ServiceLine = {
  descriptionOfService: string;
  sacCode: string;
  sacId: string;   // unique ID of the selected SAC record (disambiguates duplicate codes)
  gstRate: string;
  quantity: string;
  rate: string;
};

export type InvoiceFormData = {
  invoiceNo: string;
  invoiceDate: string;
  bookingReferenceNo: string;
  tripSheetNo: string;
  billTo: string;
  gstNumber: string;
  modeOfShipment: string;
  containerType: string;
  cfs: string;
  shippingLine: string;
  vesselName: string;
  from: string;
  to: string;
  containerNo: string;
  consignee: string;
  services: ServiceLine[];
  bankName: string;
  branchName: string;
  accountNumber: string;
  ifscCode: string;
  contactPerson: string;
  email: string;
  contact: string;
  narration: string;
  invoiceType: InvoiceType;
  gstApplicable: "Yes" | "No";
  igstApplicable: "Yes" | "No";
};

function numberToWords(amount: number): string {
  if (!amount || isNaN(amount)) return "";
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
    "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  function inWords(n: number): string {
    if (n === 0) return "";
    if (n < 20) return ones[n];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? " " + ones[n % 10] : "");
    return ones[Math.floor(n / 100)] + " Hundred" + (n % 100 ? " " + inWords(n % 100) : "");
  }
  const intPart = Math.floor(amount);
  const paise = Math.round((amount - intPart) * 100);
  const crore = Math.floor(intPart / 10000000);
  const lakh = Math.floor((intPart % 10000000) / 100000);
  const thousand = Math.floor((intPart % 100000) / 1000);
  const rest = intPart % 1000;
  const parts: string[] = [];
  if (crore) parts.push(inWords(crore) + " Crore");
  if (lakh) parts.push(inWords(lakh) + " Lakh");
  if (thousand) parts.push(inWords(thousand) + " Thousand");
  if (rest) parts.push(inWords(rest));
  let result = "Rupees " + (parts.join(" ") || "Zero");
  if (paise) result += " and " + inWords(paise) + " Paise";
  return result + " Only";
}

const emptyService = (): ServiceLine => ({
  descriptionOfService: "", sacCode: "", sacId: "", gstRate: "", quantity: "", rate: "",
});

function emptyForm(): InvoiceFormData {
  return {
    invoiceNo: "", invoiceDate: "", bookingReferenceNo: "", tripSheetNo: "",
    billTo: "", gstNumber: "", modeOfShipment: "", containerType: "",
    cfs: "", shippingLine: "", vesselName: "", from: "", to: "",
    containerNo: "", consignee: "", services: [emptyService()], bankName: "", branchName: "",
    accountNumber: "", ifscCode: "", contactPerson: "", email: "",
    contact: "", narration: "", invoiceType: "Bill of Supply",
    gstApplicable: "No", igstApplicable: "No",
  };
}

function shortContainerType(spec: string): string {
  if (spec === "20 FT CONTAINER") return "20 FT";
  if (spec === "40 FT CONTAINER") return "40 FT";
  if (spec === "2 X 20 FEET CONTAINERS") return "2X20 FT";
  if (spec === "OPEN LOAD CARGO") return "OPEN LOAD";
  return spec;
}

function buildNarration(containerNo: string, spec: string, origin: string, destination: string, scheduledDate: string): string {
  const dateFormatted = scheduledDate ? scheduledDate.split("-").reverse().join("-") : "";
  return [containerNo, shortContainerType(spec), origin, destination, dateFormatted]
    .map((v) => v.trim())
    .join("/");
}

const roClass = "w-full rounded-lg border border-separator-border bg-fill-1 px-3 py-2 text-sm text-text-primary cursor-not-allowed";
const sh = "text-caption-1-semibold text-accent-text-strong bg-accent-surface px-3 py-2 rounded-lg";

import type { TripSheetData } from "@/types/trip-sheet";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { INVOICE_HINTS_KEY, type InvoiceHint } from "@/components/trips/VerifyTripDialog";

type Props = {
  open: boolean;
  trip: Trip | null;
  closure: TripClosureData | undefined;
  sheet: TripSheetData | undefined;
  driver: Driver | undefined;
  truck: Truck | undefined;
  customer: Customer | undefined;
  onClose: () => void;
  onSubmit: (data: InvoiceFormData, invoiceType: InvoiceType) => Promise<void>;
  savedInvoice?: Partial<InvoiceFormData>;
};

export function GenerateInvoiceDialog({ open, trip, closure, sheet: savedSheet, customer, truck, onClose, onSubmit, savedInvoice }: Props) {
  const sheet = useMemo(() => withLiveHire(trip, savedSheet), [trip, savedSheet]);
  const [sacCodes, setSacCodes] = useState<SacCode[]>([]);
  const [invoiceHints, setInvoiceHints] = useState<InvoiceHint[]>([]);
  const [showSacTable, setShowSacTable] = useState(false);
  const [form, setForm] = useState<InvoiceFormData>(() => {
    if (!trip) return emptyForm();

    const containerNo =
      trip.containerSpecification === "2 X 20 FEET CONTAINERS"
        ? [trip.containerNumber1, trip.containerNumber2].filter(Boolean).join(" / ")
        : trip.containerSpecification === "OPEN LOAD CARGO"
        ? trip.cargoReference ?? ""
        : trip.containerNumber ?? "";

    const billToVal = customer?.name ?? trip.customCustomerName ?? trip.billTo ?? "";
    const isSelf = billedToSelf(trip);
    const invoiceType = invoiceTypeFor(trip, customer).type;

    const base: InvoiceFormData = {
      ...emptyForm(),
      invoiceDate: todayIst(),
      bookingReferenceNo: trip.bookingReferenceNo ?? "",
      tripSheetNo: sheet?.tripSheetNo ?? "",
      billTo: isSelf ? OWN_BILL_TO : billToVal,
      gstNumber: isSelf ? OWN_GSTIN : (customer?.gstin ?? ""),
      containerType: trip.containerSpecification ?? "",
      shippingLine: trip.shippingLine ?? "",
      vesselName: trip.vesselName ?? "",
      from: trip.origin ?? "",
      to: trip.destination ?? "",
      containerNo,
      consignee: trip.shipperConsignee ?? "",
      modeOfShipment: trip.cargoClassification ?? "",
      bankName: "HDFC - 9181 - Shipping",
      branchName: "TUTICORIN",
      accountNumber: "50200037439181",
      ifscCode: "HDFC0001104",
      contactPerson: "S SUNDER",
      email: "tutfin@canaanglobal.com",
      contact: "9047015423",
      narration: buildNarration(containerNo, trip.containerSpecification, trip.origin ?? "", trip.destination ?? "", trip.scheduledDate ?? ""),
      invoiceType,
      services: [emptyService()],
      gstApplicable: invoiceType === "Tax Invoice" ? "Yes" : "No",
      igstApplicable: "No"
    };

    if (!savedInvoice) return base;
    return {
      ...base,
      ...savedInvoice,
      services: savedInvoice.services ?? base.services,
      bookingReferenceNo: base.bookingReferenceNo,
      tripSheetNo: base.tripSheetNo,
    };
  });
  const [saving, setSaving] = useState(false);
  const [taxWarning, setTaxWarning] = useState(false);

  type ExtraChargeLine = { label: string; enabled: boolean; amount: string };
  const buildExtraCharges = (): ExtraChargeLine[] => [
    { label: "Weighment",    enabled: false, amount: sheet ? String(sheet.weightSheetExpense ?? "") : "" },
    { label: "Lift On / Off", enabled: false, amount: sheet ? String(sheet.liftOnOffExpense ?? "") : "" },
    { label: "Mamool",       enabled: false, amount: sheet ? String((Number(sheet.mamolExpense || 0) + Number(sheet.claimableMamolExpense || 0)) || "") : "" },
    { label: "Port Pass",    enabled: false, amount: sheet ? String(sheet.portPassExpense ?? "") : "" },
    { label: "Crane Operator", enabled: false, amount: sheet ? String(sheet.craneOperatorExpense ?? "") : "" },
    { label: "Other",        enabled: false, amount: "" },
  ];
  const [extraCharges, setExtraCharges] = useState<ExtraChargeLine[]>(buildExtraCharges);

  // A draft from before the hire, a charge or the type changed isn't brought back.
  const draftKey = `erp_invoice_draft_${trip?.id ?? "none"}_${invoiceTypeFor(trip, customer).type}_${chargesKey(sheet)}`;
  useFormDraft(draftKey, open && !savedInvoice, form, setForm);

  useEffect(() => {
    sacCodesApi.list().then(setSacCodes).catch(() => {});
  }, []);

  // Once SAC codes load, back-fill sacId for any services that only have sacCode stored
  useEffect(() => {
    if (!sacCodes.length) return;
    setForm((prev) => ({
      ...prev,
      services: prev.services.map((s) => {
        if (s.sacId || !s.sacCode) return s;
        // Match by code + description first (handles duplicate codes), then code alone
        const match =
          sacCodes.find((sc) => sc.code === s.sacCode && sc.description === s.descriptionOfService) ??
          sacCodes.find((sc) => sc.code === s.sacCode);
        return match ? { ...s, sacId: String(match.id) } : s;
      }),
    }));
  }, [sacCodes]);

  // Tracks which invoice type was last auto-populated so we can swap lines when the type changes.
  const lastAutoPopType = useRef<string | null>(null);
  useEffect(() => {
    if (!open) { lastAutoPopType.current = null; return; }
    if (!sacCodes.length) return;

    const currentType = form.invoiceType;
    const prevType = lastAutoPopType.current;

    // Edit mode on initial open: record the type without disturbing the saved service lines.
    if (savedInvoice && prevType === null) {
      lastAutoPopType.current = currentType;
      return;
    }

    // Nothing changed — skip.
    if (prevType === currentType) return;

    // SAC IDs that were owned by the previous invoice type's auto-populate.
    const prevAutoIds = prevType
      ? new Set(sacCodes.filter((sc) => sc.autoPopulateInvoiceType === prevType).map((sc) => String(sc.id)))
      : new Set<string>();

    setForm((prev) => {
      // Strip lines that belonged to the previous auto-populate type.
      let services = prev.services.filter((s) => !prevAutoIds.has(s.sacId));
      if (services.length === 0) services = [emptyService()];

      // Add lines for the new invoice type.
      for (const line of linesFor(currentType, sacCodes, sheet)) {
        if (services.some((s) => s.sacId === line.sacId)) continue;
        const blankIdx = services.findIndex(isBlankService);
        if (blankIdx >= 0) {
          services = services.map((s, i) => (i === blankIdx ? line : s));
        } else {
          services = [...services, line];
        }
      }
      return { ...prev, services };
    });

    lastAutoPopType.current = currentType;
  }, [open, sacCodes, form.invoiceType]); // eslint-disable-line react-hooks/exhaustive-deps

  // Beside the preset lines above, the other services this trip has to be billed for, chosen from the SAC codes.
  const [picks, setPicks] = useState<ServicePicks | null>(null);
  const [picking, setPicking] = useState(false);
  const [pickFailed, setPickFailed] = useState("");
  const pickedType = useRef<InvoiceType | null>(null);
  useEffect(() => {
    if (!open) { pickedType.current = null; return; }
    if (!trip || savedInvoice || !sacCodes.length || pickedType.current === form.invoiceType) return;
    const type = form.invoiceType;
    // With the draft: these were added before, so one the person took off isn't put back.
    const addedKey = (t: InvoiceType) => `${draftKey}_picked_${t}`;
    if (picks && pickedType.current) {
      sessionStorage.removeItem(addedKey(pickedType.current));
      setForm((prev) => {
        const services = withoutPicks(prev.services, picks);
        return { ...prev, services: services.length ? services : [emptyService()] };
      });
    }
    pickedType.current = type;
    setPicks(null);
    setPickFailed("");
    setPicking(true);
    aiFillApi.pickServices(trip.id, type)
      .then((found) => {
        if (pickedType.current !== type) return;      // the type was changed, or the form closed, meanwhile
        setPicks(found);
        if (sessionStorage.getItem(addedKey(type))) return;
        sessionStorage.setItem(addedKey(type), "1");
        setForm((prev) => ({ ...prev, services: withPicks(prev.services, found, sacCodes, type) }));
      })
      .catch((err: unknown) => { if (pickedType.current === type) setPickFailed(err instanceof Error ? err.message : "The services couldn't be chosen."); })
      .finally(() => { if (pickedType.current === type) setPicking(false); });
  }, [open, sacCodes, form.invoiceType]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || !trip) return;
    try {
      const saved = localStorage.getItem(INVOICE_HINTS_KEY(trip.id));
      setInvoiceHints(saved ? JSON.parse(saved) : []);
    } catch {
      setInvoiceHints([]);
    }
  }, [open, trip?.id]);

  // Insert a new service line — but if there's still an untouched blank line
  // (e.g. the default Service 1), fill that one instead of appending after it.
  function addOrFillService(line: ServiceLine) {
    setForm((prev) => {
      const idx = prev.services.findIndex(isBlankService);
      const services = idx >= 0
        ? prev.services.map((s, i) => (i === idx ? line : s))
        : [...prev.services, line];
      return { ...prev, services };
    });
  }

  function addHintAsService(hint: InvoiceHint, index: number) {
    addOrFillService({ ...emptyService(), descriptionOfService: hint.label, rate: String(hint.value), quantity: "1" });
    const remaining = invoiceHints.filter((_, i) => i !== index);
    setInvoiceHints(remaining);
    if (trip) {
      if (remaining.length === 0) {
        localStorage.removeItem(INVOICE_HINTS_KEY(trip.id));
      } else {
        localStorage.setItem(INVOICE_HINTS_KEY(trip.id), JSON.stringify(remaining));
      }
    }
  }

  function dismissHints() {
    setInvoiceHints([]);
    if (trip) localStorage.removeItem(INVOICE_HINTS_KEY(trip.id));
  }

  const [fetchedInvoiceNo, setFetchedInvoiceNo] = useState("");
  useEffect(() => {
    if (!open) { setFetchedInvoiceNo(""); return; }
    if (savedInvoice?.invoiceNo) return;
    setFetchedInvoiceNo("");
    tripsApi.getNextInvoiceNo(form.invoiceType)
      .then((r) => setFetchedInvoiceNo(r.invoice_no))
      .catch(() => setFetchedInvoiceNo(""));
  }, [open, form.invoiceType, savedInvoice?.invoiceNo]); // eslint-disable-line react-hooks/exhaustive-deps

  const autoInvoiceNo = savedInvoice?.invoiceNo || fetchedInvoiceNo;

  const taxSelected = form.gstApplicable === "Yes" || form.igstApplicable === "Yes";
  const isSelf = billedToSelf(trip);
  const isBillOfSupplyLocked = !isSelf && (customer?.isGta === "Yes" || customer?.customerType === "Transports");
  const isRateEditable = trip?.cargoClassification === "OPEN LOAD" || trip?.tripCategory === "RETURN TRIP";

  const originalBillTo = customer?.name ?? trip?.customCustomerName ?? trip?.billTo ?? "";
  const originalGstNumber = customer?.gstin ?? "";

  function update<K extends keyof InvoiceFormData>(key: K, value: InvoiceFormData[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function handleInvoiceTypeChange(type: InvoiceType) {
    if (type === "Tax Invoice" && !taxSelected) { setTaxWarning(true); return; }
    setTaxWarning(false);
    if (type === "Transport Memo") {
      setForm((prev) => ({
        ...prev,
        invoiceType: type,
        billTo: OWN_BILL_TO,
        gstNumber: OWN_GSTIN,
        gstApplicable: "No",
        igstApplicable: "No",
      }));
    } else {
      setForm((prev) => ({
        ...prev,
        invoiceType: type,
        billTo: prev.invoiceType === "Transport Memo" ? originalBillTo : prev.billTo,
        gstNumber: prev.invoiceType === "Transport Memo" ? originalGstNumber : prev.gstNumber,
      }));
    }
  }

  function updateService<K extends keyof ServiceLine>(index: number, key: K, value: ServiceLine[K]) {
    setForm((prev) => {
      const services = prev.services.map((s, i) => {
        if (i !== index) return s;
        const updated = { ...s, [key]: value };
        if (key === "sacCode") {
          const match = sacCodes.find((sc) => sc.code === value);
          updated.gstRate = match ? (parseFloat(match.gstRate) > 0 ? match.gstRate : "") : "";
        }
        return updated;
      });
      return { ...prev, services };
    });
  }

  // SAC combobox: value is the SAC record ID (unique) so duplicate codes are disambiguated.
  // On picking an entry, auto-fill code, GST rate, description, and (if rate is blank) the
  // linked expense value from the trip sheet.
  function handleSacChange(index: number, sacId: string) {
    setForm((prev) => {
      const services = prev.services.map((s, i) => {
        if (i !== index) return s;
        const match = sacCodes.find((sc) => String(sc.id) === sacId);
        if (match) {
          const linkedVal = getLinkedExpenseValue(match.linkedExpense, sheet);
          return {
            ...s,
            sacId,
            sacCode: match.code,
            gstRate: parseFloat(match.gstRate) > 0 ? match.gstRate : "",
            descriptionOfService: match.description || s.descriptionOfService,
            rate: linkedVal && parseFloat(linkedVal) > 0 ? linkedVal : s.rate,
          };
        }
        return { ...s, sacId, sacCode: sacId };
      });
      return { ...prev, services };
    });
  }

  function handleTaxToggle(key: "gstApplicable" | "igstApplicable", opt: "Yes" | "No") {
    setForm((prev) => {
      const other = key === "gstApplicable" ? "igstApplicable" : "gstApplicable";
      const next = { ...prev, [key]: opt };
      if (opt === "Yes") {
        next[other] = "No";
        next.invoiceType = "Tax Invoice";
        // Pre-fill any service lines that have no GST rate yet with 18%
        next.services = prev.services.map((s) =>
          s.gstRate ? s : { ...s, gstRate: "18" }
        );
        setTaxWarning(false);
      } else if (prev[other] !== "Yes") {
        next.invoiceType = "Bill of Supply";
      }
      return next;
    });
  }

  function addService() {
    setForm((prev) => ({ ...prev, services: [...prev.services, emptyService()] }));
  }

  function removeService(index: number) {
    setForm((prev) => ({ ...prev, services: prev.services.filter((_, i) => i !== index) }));
  }

  // When Tax Invoice + GST/IGST is active → all services use 18%; else use per-service SAC rate
  const taxOverride = taxSelected; // gstApplicable=Yes or igstApplicable=Yes
  const isIgst = form.igstApplicable === "Yes";
  const isGst = form.gstApplicable === "Yes";

  const serviceCalcs = useMemo(() =>
    form.services.map((s) => {
      const subtotal = (parseFloat(s.quantity) || 0) * (parseFloat(s.rate) || 0);
      const effectiveRate = parseFloat(s.gstRate) || 0;
      const gstAmount = parseFloat((subtotal * (effectiveRate / 100)).toFixed(2));
      return { subtotal, gstAmount, lineTotal: subtotal + gstAmount, effectiveRate };
    }),
  [form.services]);

  const extraChargesTotal = useMemo(
    () => extraCharges.filter((e) => e.enabled).reduce((sum, e) => sum + (parseFloat(e.amount) || 0), 0),
    [extraCharges],
  );
  const subtotalAll = useMemo(() => serviceCalcs.reduce((sum, s) => sum + s.subtotal, 0) + extraChargesTotal, [serviceCalcs, extraChargesTotal]);
  const totalGst = useMemo(() => serviceCalcs.reduce((sum, s) => sum + s.gstAmount, 0), [serviceCalcs]);
  const grandTotal = useMemo(() => subtotalAll + totalGst, [subtotalAll, totalGst]);

  // Party (customer-caused) halt: billed through a SAC code linked to "Halt Pay".
  const haltParts = haltPayFromClosure(closure);
  const partyHaltOwed = Math.round(haltParts.partyPay * 100) / 100;
  const haltOnInvoice = haltBilledOn(form.services, sacCodes);
  const haltSac = haltSacFor(form.invoiceType, sacCodes);

  function addHaltLine() {
    if (!haltSac) return;
    const line = lineFor(haltSac, String(partyHaltOwed));
    setForm((prev) => {
      const blank = prev.services.findIndex(isBlankService);
      const services = blank >= 0 ? prev.services.map((s, i) => (i === blank ? line : s)) : [...prev.services, line];
      return { ...prev, services };
    });
  }
  const grandTotalRounded = useMemo(() => roundGrandTotal(grandTotal), [grandTotal]);
  const amountInWords = useMemo(() => numberToWords(grandTotalRounded), [grandTotalRounded]);

  const fmt = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtWhole = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 0 });

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    try {
      const enabledExtra = extraCharges.filter((e) => e.enabled && parseFloat(e.amount) > 0);
      const mergedServices = [
        ...form.services,
        ...enabledExtra.map((e) => ({
          ...emptyService(),
          descriptionOfService: e.label,
          quantity: "1",
          rate: e.amount,
          gstRate: "",
        })),
      ];
      await onSubmit({ ...form, invoiceNo: autoInvoiceNo, services: mergedServices }, form.invoiceType);
      if (!savedInvoice) {
        clearFormDraft(draftKey);
        INVOICE_TYPES.forEach((t) => clearFormDraft(`${draftKey}_picked_${t}`));
      }
    } finally {
      setSaving(false);
    }
  }

  if (!trip) return null;

  const suggested = invoiceTypeFor(trip, customer);
  // Until the SAC codes are in there are no charges to judge yet.
  const checks = sacCodes.length ? invoiceChecks({ trip, customer, closure, type: form.invoiceType, igst: isIgst, gstNumber: form.gstNumber, lines: form.services, sacCodes }) : [];

  return (
    <>
    <Dialog open={open} onClose={onClose} title={`${savedInvoice ? "Edit" : "Generate"} Invoice — ${trip.tripId}`} className="max-w-6xl" tour="generate-invoice">
      <form onSubmit={handleSubmit} className="flex flex-col gap-6">

        {/* What the ERP's rules filled in, and what they can't decide */}
        {!savedInvoice && (
          <div role="status" className={`rounded-2xl border px-4 py-3 ${checks.length ? "border-warning-border bg-warning-surface" : "border-success-border bg-success-surface"}`}>
            <p className="text-body-medium text-text-primary">
              {form.invoiceType === suggested.type
                ? <>Filled in as a <span className="text-body-semibold">{suggested.type}</span>: {suggested.why}.</>
                : <>You changed the type to <span className="text-body-semibold">{form.invoiceType}</span>. The usual one is {suggested.type}: {suggested.why}.</>}
              {!checks.length && " Look it over, then generate it."}
            </p>
            {checks.length > 0 && (
              <ul className="mt-1.5 list-disc ps-5 text-body-2-regular text-warning-text">
                {checks.map((c) => <li key={c}>{c}</li>)}
              </ul>
            )}
          </div>
        )}

        {/* Invoice Type + Tax Details */}
        <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">

          <section className="flex flex-col gap-5">
            <p className={sh}>Invoice Type</p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {INVOICE_TYPES.map((type) => {
                const lockedBos = isBillOfSupplyLocked && type !== "Bill of Supply";
                const blocked = !isSelf && !isBillOfSupplyLocked && type === "Tax Invoice" && !taxSelected;
                const disabled = lockedBos || blocked;
                const lockTitle = lockedBos
                  ? `Locked — customer is ${customer?.isGta === "Yes" ? "a GTA" : "a Transporter"}`
                  : type === "Transport Memo"
                  ? "Billed to Canaan Global International"
                  : undefined;
                return (
                  <button
                    key={type}
                    type="button"
                    disabled={disabled}
                    onClick={() => !disabled && handleInvoiceTypeChange(type)}
                    className={[
                      "rounded-xl border-2 px-4 py-3 text-body-semibold transition",
                      form.invoiceType === type
                        ? "border-accent-solid bg-accent-surface text-accent-text shadow-sm"
                        : disabled
                        ? "border-separator-border bg-fill-1 text-text-tertiary cursor-not-allowed"
                        : "border-separator-border bg-background-primary-default text-text-secondary hover:border-border-button-default hover:bg-fill-2",
                    ].join(" ")}
                    title={lockTitle}
                  >
                    {type}
                  </button>
                );
              })}
            </div>
            <p className="text-xs text-text-tertiary">
              {isBillOfSupplyLocked
                ? `Locked to Bill of Supply — customer is ${customer?.isGta === "Yes" ? "a registered GTA" : "a Transporter"} (GST-exempt under Notification 12/2017).`
                : isSelf && form.invoiceType === "Transport Memo"
                ? "Defaults to Transport Memo — this trip is billed to Canaan Global International. Change it above if a different invoice type is needed."
                : form.invoiceType === "Bill of Supply"
                ? "GST-exempt supply invoice — for GTA-to-GTA services under Notification 12/2017."
                : form.invoiceType === "Transport Memo"
                ? "Internal transport memo — for own-fleet movements billed to Canaan Global International."
                : "Full tax invoice — 18% GST applied uniformly across all service lines."}
            </p>
            {!isSelf && !isBillOfSupplyLocked && taxWarning && (
              <p className="text-caption-1-medium text-warning-text">
                Please select GST or IGST in Tax Details before choosing Tax Invoice.
              </p>
            )}
          </section>

          <section className="flex flex-col gap-5">
            <p className={sh}>Tax Details</p>
            <div className="flex flex-col gap-3">
              {(["gstApplicable", "igstApplicable"] as const)
                .map((key) => (
                  <div key={key} className="flex flex-col gap-1.5">
                    <span className="text-caption-1-medium text-text-secondary">
                      {key === "gstApplicable" ? "GST Applicable? (CGST 9% + SGST 9%)" : "IGST Applicable? (18%)"}
                    </span>
                    <div className="flex gap-2">
                      {(["Yes", "No"] as const).map((opt) => {
                        const lockedByself = isSelf && opt === "Yes";
                        return (
                          <button
                            key={opt}
                            type="button"
                            disabled={lockedByself}
                            onClick={() => !lockedByself && handleTaxToggle(key, opt)}
                            className={[
                              "flex-1 rounded-lg border-2 py-2 text-body-semibold transition",
                              lockedByself
                                ? "border-separator-border bg-fill-1 text-text-tertiary cursor-not-allowed"
                                : form[key] === opt
                                ? "border-accent-solid bg-accent-surface text-accent-text"
                                : "border-separator-border bg-background-primary-default text-text-secondary hover:border-border-button-default",
                            ].join(" ")}
                          >
                            {opt}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              {isSelf && (
                <p className="text-xs text-text-tertiary">
                  GST/IGST locked to No — Transport Memos to Canaan Global International are not taxable.
                </p>
              )}
              {!isSelf && taxSelected && (
                <p className="text-caption-1-medium text-warning-text">
                  {isIgst ? "IGST 18% will be applied to all service lines." : "CGST 9% + SGST 9% will be applied to all service lines."}
                </p>
              )}
            </div>
          </section>

        </div>

        {/* Section 1: Invoice Details */}
        <section className="flex flex-col gap-5">
          <p className={sh}>1. Invoice Details</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Invoice No">
              <input readOnly disabled value={autoInvoiceNo} className={roClass} placeholder={open ? "Fetching next number…" : ""} />
            </Field>
            <Field label="Invoice Date">
              <input readOnly disabled value={form.invoiceDate} className={roClass} />
              <p className="mt-1 text-xs text-text-tertiary">Auto-set to today — backdating not permitted.</p>
            </Field>
            <Field label="Booking Reference No">
              <input readOnly disabled value={form.bookingReferenceNo} className={roClass} />
            </Field>
            <Field label="Trip Sheet No">
              <input readOnly disabled value={form.tripSheetNo} className={roClass} />
            </Field>
          </div>
        </section>

        {/* Section 2: Customer Details */}
        <section className="flex flex-col gap-5">
          <p className={sh}>2. Customer Details</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Bill To">
              <input readOnly disabled value={form.billTo} className={roClass} />
            </Field>
            <Field label="GST Number">
              <input value={form.gstNumber} onChange={(e) => update("gstNumber", e.target.value.toUpperCase())} className={inputClass} placeholder="e.g. 33AABCU9603R1ZT" />
            </Field>
          </div>
        </section>



        {/* Section 3: Container Details */}
        <section className="flex flex-col gap-5">
          <p className={sh}>3. Container Details</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Container Type">
              <input readOnly disabled value={form.containerType} className={roClass} />
            </Field>
            <Field label="Container No">
              <input readOnly disabled value={form.containerNo} className={roClass} />
            </Field>
            <Field label="Consignee">
              <input readOnly disabled value={form.consignee} className={roClass} />
            </Field>
          </div>
        </section>

        {/* Section 4: Service Details */}
        <section className="flex flex-col gap-5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <p className={sh}>4. Service Details</p>
            <div className="flex items-center gap-2">
              {trip.transportHireAmount && Number(trip.transportHireAmount) > 0 && (
                <span className="flex items-center gap-1.5 rounded-full border border-accent-border bg-accent-surface px-3 py-1 text-caption-1-semibold text-accent-text">
                  Trip Hire Amount &nbsp;·&nbsp; ₹{Number(trip.transportHireAmount).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowSacTable(true)}
                className="flex items-center gap-1.5 rounded-lg border border-separator-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-text-secondary shadow-sm hover:border-accent-border-strong hover:bg-accent-surface-strong hover:text-accent-text transition-colors"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                </svg>
                View SAC Code Table
              </button>
            </div>
          </div>
          <div className="flex flex-col gap-5">
            {!savedInvoice && (picking || pickFailed || (picks && (picks.services.length > 0 || picks.notBilled.length > 0))) && (
              <div role="status" className="rounded-xl border border-border-button-default bg-background-secondary-default px-4 py-3 text-body-2-regular text-text-secondary">
                {picking ? "Choosing this trip's services from the SAC codes…"
                  : pickFailed ? `${pickFailed} The preset services are filled in; add any others yourself.`
                  : picks && (
                    <>
                      {picks.services.length > 0 && <p>Besides the preset services, {picks.services.length === 1 ? "1 was" : `${picks.services.length} were`} added for this trip. The reason is on each.</p>}
                      {picks.notBilled.length > 0 && <p>Trip costs left off this invoice: {picks.notBilled.map((c) => `${c.name} ₹${c.amount.toLocaleString("en-IN")}`).join(", ")}.</p>}
                    </>
                  )}
              </div>
            )}
            {invoiceHints.length > 0 && (
              <div className="rounded-lg border border-warning-border bg-warning-surface p-3 flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <p className="text-caption-1-semibold text-warning-text-strong">
                    Flagged during verification — add to service lines if billable:
                  </p>
                  <button type="button" onClick={dismissHints} className="text-caption-1-medium text-warning-text hover:text-warning-text">
                    Dismiss all
                  </button>
                </div>
                {invoiceHints.map((hint, i) => (
                  <div key={i} className="flex items-center justify-between rounded bg-background-primary-default border border-warning-border px-2.5 py-1.5">
                    <span className="text-xs text-warning-text">
                      {hint.label}
                      <span className="ml-2 font-semibold">
                        ₹{hint.value.toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => addHintAsService(hint, i)}
                      className="rounded border border-purple-border-strong bg-purple-surface px-2 py-0.5 text-caption-1-semibold text-purple-text hover:bg-purple-surface-strong"
                    >
                      + Add Service
                    </button>
                  </div>
                ))}
              </div>
            )}

            {form.services.map((svc, i) => {
              const calc = serviceCalcs[i];
              const why = whyPicked(svc, picks);
              return (
                <div key={i} className="relative flex flex-col gap-3 rounded-lg border border-separator-border bg-fill-1 p-4">
                  {form.services.length > 1 && (
                    <button type="button" onClick={() => removeService(i)} className="absolute right-3 top-3 text-caption-1-semibold text-danger-text hover:text-danger-text">
                      Remove
                    </button>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pe-16">
                    <span className="text-caption-1-semibold text-text-tertiary">Service {i + 1}</span>
                    {why !== undefined && <span className="rounded-full border border-accent-border bg-accent-surface px-2 py-0.5 text-caption-1-medium text-accent-text">Added for this trip{why && `: ${why}`}</span>}
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="Description of Service" className="sm:col-span-2">
                      <input
                        value={svc.descriptionOfService}
                        onChange={(e) => updateService(i, "descriptionOfService", e.target.value)}
                        className={inputClass}
                        placeholder="e.g. Transportation of cargo from Chennai to Coimbatore"
                      />
                    </Field>
                    <Field label="SAC Code">
                      <GlassCombobox
                        value={svc.sacId}
                        onChange={(val) => handleSacChange(i, val)}
                        options={sacCodes.map((sc) => ({ value: String(sc.id), label: `${sc.code} — ${sc.description}` }))}
                        placeholder="Select or type SAC code"
                      />
                    </Field>
                    <Field label={`GST Rate (%)${taxSelected ? ` — ${isIgst ? "IGST" : "GST"}` : ""}`}>
                      <div className="relative">
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.01"
                          value={svc.gstRate}
                          onChange={(e) => updateService(i, "gstRate", e.target.value)}
                          onWheel={(e) => e.currentTarget.blur()}
                          className={`${inputClass} pr-8`}
                          placeholder="e.g. 18"
                        />
                        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-text-tertiary">%</span>
                      </div>
                    </Field>
                    <Field label="Quantity">
                      <DecimalInput type="number" min="0" step="any"
                        value={svc.quantity}
                        onChange={(e) => updateService(i, "quantity", e.target.value)}
                        onWheel={(e) => e.currentTarget.blur()}
                        className={inputClass}
                        placeholder="e.g. 1"
                      />
                    </Field>
                    <Field label="Rate (INR)">
                      <DecimalInput type="number" min="0" step="0.01"
                        value={svc.rate}
                        onChange={(e) => updateService(i, "rate", e.target.value)}
                        onWheel={(e) => e.currentTarget.blur()}
                        className={inputClass}
                        placeholder="e.g. 32000"
                      />
                    </Field>
                  </div>
                  {calc.subtotal > 0 && (
                    <div className="mt-1 flex flex-wrap gap-3 border-t border-separator-border pt-3 text-xs text-text-secondary">
                      <span>Subtotal: <strong className="text-text-primary">₹{fmt(calc.subtotal)}</strong></span>
                      {calc.gstAmount > 0 && (
                        <span>
                          {isIgst ? "IGST" : "GST"} ({svc.gstRate || 0}%):
                          <strong className="text-warning-text"> +₹{fmt(calc.gstAmount)}</strong>
                        </span>
                      )}
                      <span>Line Total: <strong className="text-success-text">₹{fmt(calc.lineTotal)}</strong></span>
                    </div>
                  )}
                </div>
              );
            })}
            <button type="button" onClick={addService} className="self-start rounded-lg border border-accent-border-strong px-4 py-2 text-body-semibold text-accent-text hover:bg-accent-surface-strong">
              + Add Service
            </button>
          </div>
        </section>

        {/* Section 7: Amount Details */}
        <section className="flex flex-col gap-5">
          <p className={sh}>7. Amount Details</p>
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between rounded-lg border border-separator-border bg-fill-1 px-4 py-2.5">
              <span className="text-sm text-text-secondary">Subtotal (before GST)</span>
              <span className="text-body-semibold text-text-primary">₹{fmt(subtotalAll)}</span>
            </div>

            {isGst && totalGst > 0 && (
              <>
                <div className="flex items-center justify-between rounded-lg border border-warning-border bg-warning-surface px-4 py-2.5">
                  <span className="text-sm text-warning-text">CGST (9%)</span>
                  <span className="text-body-semibold text-warning-text">+ ₹{fmt(totalGst / 2)}</span>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-warning-border bg-warning-surface px-4 py-2.5">
                  <span className="text-sm text-warning-text">SGST (9%)</span>
                  <span className="text-body-semibold text-warning-text">+ ₹{fmt(totalGst / 2)}</span>
                </div>
              </>
            )}

            {isIgst && totalGst > 0 && (
              <div className="flex items-center justify-between rounded-lg border border-warning-border bg-warning-surface px-4 py-2.5">
                <span className="text-sm text-warning-text">IGST (18%)</span>
                <span className="text-body-semibold text-warning-text">+ ₹{fmt(totalGst)}</span>
              </div>
            )}

            {!taxOverride && totalGst > 0 && (
              <div className="flex items-center justify-between rounded-lg border border-warning-border bg-warning-surface px-4 py-2.5">
                <span className="text-sm text-warning-text">Total GST (per SAC codes)</span>
                <span className="text-body-semibold text-warning-text">+ ₹{fmt(totalGst)}</span>
              </div>
            )}

            <div className="flex items-center justify-between rounded-lg border border-success-border bg-success-surface px-4 py-3">
              <span className="text-body-semibold text-text-primary">Grand Total</span>
              <span className="text-title-3-semibold text-success-text">₹{grandTotalRounded > 0 ? fmtWhole(grandTotalRounded) : "0"}</span>
            </div>
            <Field label="Amount in Words">
              <input readOnly disabled value={amountInWords} className={roClass} placeholder="Auto-calculated from Grand Total" />
            </Field>
          </div>
        </section>

        {/* Section 8: Bank Details */}
        <section className="flex flex-col gap-5">
          <p className={sh}>8. Bank Details</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Bank Name">
              <input value={form.bankName} onChange={(e) => update("bankName", e.target.value)} className={inputClass} placeholder="e.g. HDFC Bank" />
            </Field>
            <Field label="Branch Name">
              <input value={form.branchName} onChange={(e) => update("branchName", e.target.value)} className={inputClass} placeholder="e.g. Anna Nagar, Chennai" />
            </Field>
            <Field label="Account Number">
              <input value={form.accountNumber} onChange={(e) => update("accountNumber", e.target.value)} className={inputClass} placeholder="e.g. 50100123456789" />
            </Field>
            <Field label="IFSC Code">
              <input value={form.ifscCode} onChange={(e) => update("ifscCode", e.target.value.toUpperCase())} className={inputClass} placeholder="e.g. HDFC0001234" />
            </Field>
          </div>
        </section>

        {/* Section 9: Contact Details */}
        <section className="flex flex-col gap-5">
          <p className={sh}>9. Contact Details</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
            <Field label="Contact Person">
              <input value={form.contactPerson} onChange={(e) => update("contactPerson", e.target.value)} className={inputClass} placeholder="e.g. Raju Kumar" />
            </Field>
            <Field label="Email">
              <input type="email" value={form.email} onChange={(e) => update("email", e.target.value)} className={inputClassLower} placeholder="e.g. accounts@canaan.in" />
            </Field>
            <Field label="Contact">
              <input value={form.contact} onChange={(e) => update("contact", e.target.value)} className={inputClass} placeholder="e.g. +91 98765 43210" />
            </Field>
          </div>
        </section>

        {/* Section 10: Additional Details */}
        <section className="flex flex-col gap-5">
          <p className={sh}>10. Additional Details</p>
          <Field label="Narration">
            <textarea rows={3} value={form.narration} onChange={(e) => update("narration", e.target.value)} className={inputClass} placeholder="e.g. Payment to be made within 30 days of invoice date" />
          </Field>
        </section>

        {/* Party halt not on the invoice — the customer owes it, and the driver is paid it. */}
        {partyHaltOwed > 0 && haltOnInvoice <= 0 && (
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-warning-border-strong bg-warning-surface px-4 py-3">
            <p className="text-sm text-warning-text-strong">
              <span className="font-semibold">This trip has ₹{partyHaltOwed.toLocaleString("en-IN")} party halt</span>{" "}
              ({haltParts.partyDays} customer-caused day{haltParts.partyDays === 1 ? "" : "s"}), but the invoice has no halting charges.
              Add them so the customer is billed.
            </p>
            {haltSac && (
              <button
                type="button"
                onClick={addHaltLine}
                className="shrink-0 rounded-lg border border-warning-border-strong bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-warning-text-strong hover:bg-warning-surface-strong"
              >
                Add halting charges
              </button>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="flex items-center justify-between border-t border-separator-border pt-4">
          <div className="text-sm text-text-secondary">
            Trip: <span className="font-semibold text-text-primary">{trip.tripId}</span>
            &nbsp;·&nbsp;
            Grand Total: <span className="font-semibold text-success-text">₹{grandTotalRounded > 0 ? fmtWhole(grandTotalRounded) : "0"}</span>
          </div>
          <div className="flex gap-3">
            <button type="button" onClick={() => { clearFormDraft(draftKey); onClose(); }} disabled={saving} className="rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-secondary hover:bg-fill-2 disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={saving || picking || (!savedInvoice && !autoInvoiceNo) || (!savedInvoice && grandTotal === 0)} title={!savedInvoice && grandTotal === 0 ? "Grand Total is ₹0 — enter at least one service amount before generating" : undefined} className="rounded-lg bg-purple-solid px-5 py-2 text-body-semibold text-on-solid hover:bg-purple-solid-hover disabled:opacity-50 disabled:cursor-not-allowed">
              {saving ? (savedInvoice ? "Saving…" : "Generating…") : picking ? "Choosing Services…" : (!savedInvoice && !autoInvoiceNo) ? "Fetching No…" : (!savedInvoice && grandTotal === 0) ? "Enter Amounts First" : (savedInvoice ? "Save Changes" : "Generate Invoice")}
            </button>
          </div>
        </div>

      </form>
    </Dialog>

    {/* SAC Code Table Modal */}
    <Dialog open={showSacTable} onClose={() => setShowSacTable(false)} title="SAC Code Reference Table" className="max-w-3xl">
      <div className="flex flex-col gap-3">
        <p className="text-xs text-text-secondary">
          {sacCodes.length} codes available · Click <span className="font-semibold text-accent-text">+ Add</span> to insert a service line pre-filled with that code.
        </p>
        <div className="overflow-auto rounded-xl border border-separator-border shadow-sm">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-accent-solid text-on-solid">
                <th className="px-4 py-2.5 text-left text-caption-1-semibold">Description of Service</th>
                <th className="px-4 py-2.5 text-center text-caption-1-semibold w-28">SAC Code</th>
                <th className="px-4 py-2.5 text-center text-caption-1-semibold w-20">GST (%)</th>
                <th className="px-4 py-2.5 text-left text-caption-1-semibold w-48">Retrieves From</th>
                <th className="px-4 py-2.5 text-center text-caption-1-semibold w-20"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-separator-border">
              {sacCodes.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-sm text-text-tertiary">Loading SAC codes…</td>
                </tr>
              ) : (
                sacCodes.map((sc, i) => {
                  const linkedVal = getLinkedExpenseValue(sc.linkedExpense, sheet);
                  const hasValue = linkedVal && parseFloat(linkedVal) > 0;
                  const scHasGst = parseFloat(sc.gstRate) > 0;
                  const blockedForTm = form.invoiceType === "Transport Memo" && scHasGst;
                  return (
                    <tr key={sc.id} className={`transition-colors ${blockedForTm ? "opacity-50" : i % 2 === 0 ? "bg-background-primary-default hover:bg-accent-surface-strong/50" : "bg-fill-1 hover:bg-accent-surface-strong/50"}`}>
                      <td className="px-4 py-2.5 text-text-primary whitespace-normal break-words">{sc.description}</td>
                      <td className="px-4 py-2.5 text-center font-mono text-caption-1-semibold text-accent-text">{sc.code}</td>
                      <td className="px-4 py-2.5 text-center">
                        {scHasGst ? (
                          <span className="inline-flex items-center rounded-full bg-warning-surface border border-warning-border px-2 py-0.5 text-caption-1-semibold text-warning-text">
                            {sc.gstRate}%
                          </span>
                        ) : (
                          <span className="text-xs text-text-tertiary">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        {sc.linkedExpense ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="text-caption-1-medium text-purple-text leading-tight">{sc.linkedExpense}</span>
                            {hasValue ? (
                              <span className="text-caption-1-semibold text-success-text">
                                ₹{parseFloat(linkedVal).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                              </span>
                            ) : (
                              <span className="text-xs text-text-tertiary">No data on sheet</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-text-tertiary">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-center">
                        {blockedForTm ? (
                          <span
                            title="Transport Memo is strictly no-GST — this SAC code carries a GST rate"
                            className="inline-flex items-center gap-1 rounded-lg border border-separator-border bg-fill-1 px-2.5 py-1 text-caption-1-semibold text-text-tertiary cursor-not-allowed"
                          >
                            No GST
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              addOrFillService({
                                ...emptyService(),
                                descriptionOfService: sc.description,
                                sacCode: sc.code,
                                sacId: String(sc.id),
                                gstRate: parseFloat(sc.gstRate) > 0 ? sc.gstRate : "",
                                quantity: "1",
                                rate: hasValue ? linkedVal : "",
                              });
                              setShowSacTable(false);
                            }}
                            className="flex items-center gap-1 rounded-lg border border-accent-border bg-accent-surface px-2.5 py-1 text-caption-1-semibold text-accent-text hover:bg-accent-solid-hover hover:text-on-solid hover:border-accent-solid transition duration-150"
                          >
                            <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                            </svg>
                            Add
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={() => setShowSacTable(false)}
            className="rounded-lg border border-separator-border bg-background-primary-default px-5 py-2 text-body-semibold text-text-secondary hover:bg-fill-2 transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </Dialog>
    </>
  );
}
