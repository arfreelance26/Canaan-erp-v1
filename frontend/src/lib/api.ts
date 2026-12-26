/**
 * Centralized API client — all calls to the FastAPI backend go through here.
 * Transforms snake_case backend responses to the camelCase frontend types.
 */
import type { ServicePicks } from "@/lib/invoice-rules";
import type { PreparedChange } from "@/lib/ai/erpAgent";
import { previewQuery } from "@/lib/celebration-preview";import type { AdBlueLog } from "@/types/adblue-log";
import type { Truck } from "@/types/truck";
import type { TripOverview, TripOverviewHit } from "@/types/trip-overview";
import type { JourneyOverview, JourneyOverviewHit } from "@/types/journey-overview";
import type { Driver } from "@/types/driver";
import type { Staff } from "@/types/staff";
import type { Customer } from "@/types/customer";
import type { CustomerDestination } from "@/types/customer-destination";
import type { CustomerOrigin } from "@/types/customer-origin";
import type { CustomerPricing } from "@/types/customer-pricing";
import type { FinalCustomerPricing } from "@/types/final-customer-pricing";
import type { Vendor } from "@/types/vendor";
import type { DriverAssignment } from "@/types/driver-assignment";
import type { Trip } from "@/types/trip";
import type { TripClosureData } from "@/types/trip-closure";
import type { TripSheetData } from "@/types/trip-sheet";
import type { DriverAttendanceRecord, StaffAttendanceRecord, AttendanceSummaryRow, DriverAttendanceRemark, StaffSelfSummary } from "@/types/attendance";
import type { LeaveRequest } from "@/types/leave-request";
import type { EditApprovalRequest, EditApprovalAction, EditApprovalResourceType } from "@/types/edit-approval";
import type { MaintenanceRecord, MaintenanceProof, RepairLine } from "@/types/truck-maintenance";
import type { Notice, NoticeExpiry, NoticeImage, NoticeSeenRow, UnseenNotice } from "@/types/notice";
import type { MaintenanceRequest, MaintenanceRequestProof } from "@/types/maintenance-request";
import type { TyreInventoryItem, TyreData, TyreRemarkPreset, TyreRemarkScenario, RetreadMoveInput, VendorRetread } from "@/types/tyre-inventory";
import type { TyreFitmentRecord } from "@/types/tyre-fitment";
import type { EmiRecord, RecurringPayment } from "@/types/finance";
import type { CompensationTransaction } from "@/types/compensation";
import type { FuelLog, FuelStats } from "@/types/fuel-log";
import type { Branch } from "@/types/branch";
import type { RepairType } from "@/types/repair-type";
import type { VendorCategory } from "@/types/vendor-category";
import type { SacCode } from "@/types/sac-code";
import type { CfsYardEntry } from "@/types/cfs-yard";
import type { MaintenanceCategory, MaintenanceCategoryRepair } from "@/types/maintenance-category";
import type { ChatMember, ChatMessage, ChatConversation, ChatConversationDetail, ChatPresence, ChatOwnerConversation, ChatOwnerHistoryEntry } from "@/types/chat";
import type { PaymentRequest } from "@/types/payment-request";
import type { AiBooking, AiJob, AiPapers, AiPicked, AiRest, AiRestCheck, AiRestRow, AiSheet, AiSheetKey } from "@/types/ai-fill";

import { cacheGet, cacheStore, cacheReuse, cacheGeneration, dedupe, cacheInvalidate, emitRevalidated, FRESH_MS, mapList, convert } from "./api-cache";
import { DOWNLOAD_TIMEOUT_MESSAGE, UNREACHABLE_MESSAGE } from "./connection-problem";

const BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:8000").replace(/\/$/, "");

// ---------------------------------------------------------------------------
// Auth helpers — read the JWT saved by AuthContext and attach it to requests
// ---------------------------------------------------------------------------

function authHeaders(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const stored = localStorage.getItem("canaan_erp_user");
    const token = stored ? (JSON.parse(stored) as { token?: string }).token : undefined;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

/** sessionStorage key: why the user was sent to the login page (shown there once). */
export const LOGOUT_REASON_KEY = "canaan_logout_reason";

function handleUnauthorized() {
  if (typeof window === "undefined") return;
  lastReply.clear();
  localStorage.removeItem("canaan_erp_user");
  if (!window.location.pathname.startsWith("/login")) {
    window.location.href = "/login";
  }
}

// ---------------------------------------------------------------------------
// Core fetch utility
// ---------------------------------------------------------------------------

const method = (o?: RequestInit) => (o?.method ?? "GET").toUpperCase();

// "Changed since?" for GETs (2026-12-10). The server tags each JSON reply with
// a fingerprint of its text (ETag). Asking again with it, an unchanged list is
// answered "304, nothing changed" with no body, and we reuse the text we
// already have; any change at all comes back in full. Saves re-downloading
// lists like the 3.5 MB trip list on every refresh. Kept in memory only.
const lastReply = new Map<string, { etag: string; text: string }>();
const LAST_REPLY_MAX = 80;
function rememberReply(path: string, etag: string, text: string) {
  lastReply.delete(path);
  lastReply.set(path, { etag, text });
  if (lastReply.size > LAST_REPLY_MAX) lastReply.delete(lastReply.keys().next().value as string);
}

// How long to wait on a slow link before giving up. Generous so slow-but-working
// connections still succeed; reads get less patience than writes.
const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 60_000;
// Big records take a while to build on the server.
const DOWNLOAD_TIMEOUT_MS = 120_000;

// Marks connectivity errors so callers/UI can tell them apart from real HTTP errors.
export class NetworkError extends Error {
  readonly kind: "offline" | "timeout" | "unreachable";
  constructor(kind: "offline" | "timeout" | "unreachable", message: string) {
    super(message);
    this.name = "NetworkError";
    this.kind = kind;
  }
}

// One raw network round-trip + response parsing. No caching concern here.
async function rawReq<T>(path: string, options?: RequestInit, reuse?: (text: string) => { data: unknown } | undefined): Promise<T> {
  let res: Response;
  const controller = new AbortController();
  const isWrite = method(options) !== "GET";
  const known = isWrite ? undefined : lastReply.get(path);
  const timeout = setTimeout(
    () => controller.abort(),
    isWrite ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
  );
  try {
    res = await fetch(`${BASE}${path}`, {
      ...options,
      signal: options?.signal ?? controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(),
        ...(known ? { "If-None-Match": known.etag } : {}),
        ...options?.headers,
      },
    });
  } catch (err) {
    // Distinguish offline / timeout / server-unreachable so the UI can guide the user.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new NetworkError("offline", "You appear to be offline. Please check your internet connection and try again.");
    }
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new NetworkError(
        "timeout",
        isWrite
          ? "The request is taking too long — your internet connection seems slow. Your changes may not have been saved; please check your connection and try again."
          : "The request is taking too long — please check your internet connection and try again.",
      );
    }
    throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
  } finally {
    clearTimeout(timeout);
  }
  if (res.status === 401 && !path.startsWith("/auth/")) {
    // Why the session ended (e.g. "Your account has been frozen…"), shown on the login page.
    const reason = await res.json().then((d) => (typeof d?.detail === "string" ? d.detail : null)).catch(() => null);
    try { if (reason) sessionStorage.setItem(LOGOUT_REASON_KEY, reason); } catch {}
    handleUnauthorized();
    throw new Error(reason ?? "Session expired. Please log in again.");
  }
  if (res.status === 204) return undefined as T;
  // 304: exactly what we already have (the server compared it in full).
  const same = res.status === 304 && !!known;
  if (same) rememberReply(path, known.etag, known.text);
  const ok = res.ok || same;
  // Parsed from the text (same result as res.json()) so the cache can compare
  // and store a GET's response by its text instead of re-serialising it.
  const text = same ? known.text : await res.text();
  const etag = res.status === 200 && !isWrite ? res.headers.get("ETag") : null;
  if (etag) rememberReply(path, etag, text);
  // An unchanged GET: the cached value, without parsing (see cacheReuse).
  if (ok && reuse) {
    const hit = reuse(text);
    if (hit) return hit.data as T;
  }
  const data = JSON.parse(text);
  if (!ok) {
    const raw = data?.detail;
    let errorMsg: string;
    if (typeof raw === "string") {
      errorMsg = raw;
    } else if (Array.isArray(raw)) {
      // FastAPI 422: detail is [{loc, msg, type}, ...]
      errorMsg = raw
        .map((e: Record<string, unknown>) => (typeof e.msg === "string" ? e.msg : JSON.stringify(e)))
        .join("; ");
    } else if (raw != null) {
      errorMsg = JSON.stringify(raw);
    } else {
      errorMsg = `HTTP ${res.status}`;
    }
    throw new Error(errorMsg);
  }
  if (data !== null && typeof data === "object") responseText.set(data, text);
  return data as T;
}

// The response text of each parsed GET body (see cacheStore).
const responseText = new WeakMap<object, string>();

/**
 * Cached request wrapper (stale-while-revalidate).
 *
 * GET: serves the persisted cache instantly so pages paint without waiting on
 * the network. Within FRESH_MS it skips the network entirely (no DB hit);
 * otherwise it returns cached data and revalidates in the background, notifying
 * subscribers (useAutoRefresh) only when the data actually changed. When there
 * is no cache at all it awaits the network as before. Concurrent identical GETs
 * are de-duplicated into one request.
 *
 * Mutations pass straight through and invalidate the affected resource's cache.
 */
async function req<T>(path: string, options?: RequestInit): Promise<T> {
  if (method(options) !== "GET") {
    const result = await rawReq<T>(path, options);
    cacheInvalidate(path);
    return result;
  }

  const cached = cacheGet(path);

  // A write to this resource while the GET is in flight means the response may
  // predate it. Never cache that — caching it would resurrect the old state
  // (e.g. a trip just marked Delivered reappearing as Pending). Background
  // refreshes just drop it; a caller awaiting data refetches once.
  const revalidate = (retried = false): Promise<T> => {
    const gen = cacheGeneration(path);
    // Only while nothing has written to this resource since the request began.
    const reuse = (text: string) => (cacheGeneration(path) === gen ? cacheReuse(path, text) : undefined);
    return dedupe(path, () => rawReq<T>(path, options, reuse)).then((fresh) => {
      if (cacheGeneration(path) !== gen) {
        return retried ? (fresh as T) : revalidate(true);
      }
      // Unchanged and not parsed: already the cached value, already marked fresh.
      if (fresh !== null && typeof fresh === "object" && fresh === cacheGet(path)?.data) return fresh;
      // Unchanged → the cached object itself (see cacheStore).
      const stored = cacheStore(path, fresh, fresh !== null && typeof fresh === "object" ? responseText.get(fresh) : undefined);
      if (stored.changed) emitRevalidated();
      return stored.data as T;
    });
  };

  if (cached) {
    // Fresh enough → zero network. Stale → refresh in background, return cached now.
    if (Date.now() - cached.ts >= FRESH_MS) {
      revalidate().catch(() => {
        /* keep showing cached data if the network is down */
      });
    }
    return cached.data as T;
  }

  // Cold cache — must wait for the network (first ever load / after invalidation).
  // Retry once on a transient connectivity error to ride out a brief slow-network blip.
  try {
    return await revalidate();
  } catch (err) {
    if (err instanceof NetworkError && err.kind !== "offline") {
      await new Promise((r) => setTimeout(r, 1500));
      return revalidate();
    }
    throw err;
  }
}

// Returns the URL to serve a stored file (photo / document).
// The download endpoint now requires authentication (SECURITY_PLAN.md CRITICAL-1);
// <img src> tags cannot send headers, so the current session token is appended as
// a query param, which the backend accepts in addition to the Authorization header.
export function fileUrl(entity: string, entityId: string, field: string): string {
  const base = `${BASE}/files/${entity}/${entityId}/${field}`;
  if (typeof window === "undefined") return base;
  try {
    const stored = localStorage.getItem("canaan_erp_user");
    const token = stored ? (JSON.parse(stored) as { token?: string }).token : undefined;
    return token ? `${base}?token=${encodeURIComponent(token)}` : base;
  } catch {
    return base;
  }
}

// Requests a server-generated .xlsx export and returns the file (not yet saved).
/** Options for a long download (the Backup button). */
export type DownloadOptions = {
  /** How long to wait before giving up (default 2 minutes). */
  timeoutMs?: number;
  /** Shown when the server stops partway (a 502/503/504 from the hosting, or the
   *  file cut off mid-download) instead of blaming the user's internet. */
  serverStoppedMessage?: string;
  /** Shown when the wait runs out (default: the shorter-date-range hint). */
  timeoutMessage?: string;
};

export async function fetchExcel(path: string, fallbackFilename: string, opts: DownloadOptions = {}): Promise<{ blob: Blob; filename: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  const failed = (err: unknown) =>
    err instanceof DOMException && err.name === "AbortError"
      ? new NetworkError("timeout", opts.timeoutMessage ?? DOWNLOAD_TIMEOUT_MESSAGE)
      : new NetworkError("unreachable", UNREACHABLE_MESSAGE);
  try {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, { headers: authHeaders(), signal: controller.signal });
    } catch (err) {
      throw failed(err);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    // The server itself is down or restarting, seen from the hosting in front of it.
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      if (opts.serverStoppedMessage) throw new Error(opts.serverStoppedMessage);
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (!res.ok) {
      let errorMsg = `HTTP ${res.status}`;
      try {
        const data = await res.json();
        if (typeof data?.detail === "string") errorMsg = data.detail;
      } catch {}
      throw new Error(errorMsg);
    }
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = disposition.match(/filename="?([^"]+)"?/);
    const filename = match?.[1] ?? fallbackFilename;
    try {
      return { blob: await res.blob(), filename };
    } catch (err) {
      // Reached the server, then the file was cut off: the server stopped, not the internet.
      if (opts.serverStoppedMessage && !(err instanceof DOMException && err.name === "AbortError")) {
        throw new Error(opts.serverStoppedMessage);
      }
      throw failed(err);
    }
  } finally {
    clearTimeout(timeout);
  }
}

// Triggers a browser download of an in-memory file.
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Requests a server-generated .xlsx export and triggers a browser download.
export async function downloadExcel(path: string, fallbackFilename: string, opts?: DownloadOptions): Promise<void> {
  const { blob, filename } = await fetchExcel(path, fallbackFilename, opts);
  saveBlob(blob, filename);
}

// Upload a file (photo or document) for an entity
export async function uploadFile(
  entity: string,
  entityId: string,
  field: string,
  file: File,
): Promise<void> {
  const form = new FormData();
  form.append("file", file);
  let res: Response;
  try {
    res = await fetch(`${BASE}/files/${entity}/${entityId}/${field}`, {
      method: "POST",
      headers: authHeaders(),
      body: form,
    });
  } catch {
    throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
  }
  if (res.status === 401) {
    handleUnauthorized();
    throw new Error("Session expired. Please log in again.");
  }
  if (res.status === 413) {
    // Server rejected the file for exceeding the size limit (defense-in-depth in
    // case the client-side check was bypassed). Surface the clean detail message.
    throw new Error(await extractDetail(res, "File too large. The maximum allowed size is 25MB."));
  }
  if (!res.ok) {
    throw new Error(await extractDetail(res, `Upload failed: HTTP ${res.status}`));
  }
}

// Clears a previously uploaded file (blob + filename) for an entity, without
// requiring a replacement upload.
export async function deleteFile(
  entity: string,
  entityId: string,
  field: string,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/files/${entity}/${entityId}/${field}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
  } catch {
    throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
  }
  if (res.status === 401) {
    handleUnauthorized();
    throw new Error("Session expired. Please log in again.");
  }
  if (!res.ok) {
    throw new Error(await extractDetail(res, `Failed to remove file: HTTP ${res.status}`));
  }
}

// ---------------------------------------------------------------------------
// Truck compliance history — every document a truck has held (Our Fleet →
// Compliance History); renewed / corrected on Compliance & Renewals.
// ---------------------------------------------------------------------------

export type ComplianceDocType =
  "rc" | "fc" | "road_tax" | "insurance" | "national_permit" | "local_permit" | "pollution_cert";

export type ComplianceRecord = {
  id: number;
  docType: ComplianceDocType;
  docLabel: string;
  kind: "First entry" | "Renewal";
  isCurrent: boolean;
  docNumber: string | null;
  validFrom: string | null;
  validUntil: string | null;
  expense: number | null;
  fileName: string | null;
  hasFile: boolean;
  createdByName: string;
  createdAt: string;
  correctedByName: string | null;
  correctedAt: string | null;
  correctionNote: string | null;
};

export type ComplianceLogEntry = {
  id: number;
  docType: ComplianceDocType | null;
  documentType: string;
  /** null = document added / renewed / updated; "Corrected"; "Renewal undone"; "Not Applicable"; "Applicable again". */
  action: string | null;
  note: string | null;
  actorName: string;
  createdAt: string;
};

export type ComplianceDocInput = {
  validUntil: string;
  validFrom?: string;
  expense?: string;
  docNumber?: string;
  note?: string;
  file?: File | null;
  /** Correct only: remove the current file without a replacement. */
  removeFile?: boolean;
};

function complianceForm(input: ComplianceDocInput): FormData {
  const form = new FormData();
  form.append("valid_until", input.validUntil);
  if (input.validFrom) form.append("valid_from", input.validFrom);
  if (input.expense) form.append("expense", input.expense);
  if (input.docNumber) form.append("doc_number", input.docNumber);
  if (input.note) form.append("note", input.note);
  if (input.file) form.append("file", input.file);
  if (input.removeFile) form.append("remove_file", "true");
  return form;
}

async function postComplianceForm(path: string, form: FormData): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { method: "POST", headers: authHeaders(), body: form });
  } catch {
    throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
  }
  if (res.status === 401) {
    handleUnauthorized();
    throw new Error("Session expired. Please log in again.");
  }
  if (!res.ok) throw new Error(await extractDetail(res, `Couldn't save: HTTP ${res.status}`));
  cacheInvalidate("/trucks");
  cacheInvalidate("/compliance-records");
}

export const complianceRecordsApi = {
  listForTruck: (truckId: string) =>
    req<B[]>(`/compliance-records/truck/${truckId}`).then((rows) =>
      rows.map((r): ComplianceRecord => ({
        id: r.id,
        docType: r.doc_type,
        docLabel: r.doc_label,
        kind: r.kind,
        isCurrent: !!r.is_current,
        docNumber: r.doc_number ?? null,
        validFrom: r.valid_from ?? null,
        validUntil: r.valid_until ?? null,
        expense: r.expense ?? null,
        fileName: r.file_name ?? null,
        hasFile: !!r.has_file,
        createdByName: r.created_by_name ?? "",
        createdAt: r.created_at,
        correctedByName: r.corrected_by_name ?? null,
        correctedAt: r.corrected_at ?? null,
        correctionNote: r.correction_note ?? null,
      })),
    ),
  renew: (truckId: string, doc: ComplianceDocType, input: ComplianceDocInput) =>
    postComplianceForm(`/compliance-records/truck/${truckId}/${doc}/renew`, complianceForm(input)),
  correct: (truckId: string, doc: ComplianceDocType, input: ComplianceDocInput) =>
    postComplianceForm(`/compliance-records/truck/${truckId}/${doc}/correct`, complianceForm(input)),
  /** Everything that happened to a truck's documents, newest first. */
  getLog: (truckId: string) =>
    req<B[]>(`/compliance-records/truck/${truckId}/log`).then((rows) =>
      rows.map((r): ComplianceLogEntry => ({
        id: r.id,
        docType: r.doc_type ?? null,
        documentType: r.document_type ?? "",
        action: r.action ?? null,
        note: r.note ?? null,
        actorName: r.actor_name ?? "",
        createdAt: r.created_at,
      })),
    ),
  /** Admin only — delete the latest renewal and make the previous document current again. */
  undoRenewal: (truckId: string, doc: ComplianceDocType, reason: string) => {
    const form = new FormData();
    form.append("reason", reason);
    return postComplianceForm(`/compliance-records/truck/${truckId}/${doc}/undo-renewal`, form);
  },
  /** Admin only — this truck doesn't need this document (a reason is required). */
  markNotApplicable: (truckId: string, doc: ComplianceDocType, reason: string) => {
    const form = new FormData();
    form.append("reason", reason);
    return postComplianceForm(`/compliance-records/truck/${truckId}/${doc}/not-applicable`, form);
  },
  /** Admin only — undo Not Applicable: the document is counted and reminded again. */
  clearNotApplicable: async (truckId: string, doc: ComplianceDocType) => {
    await req(`/compliance-records/truck/${truckId}/${doc}/not-applicable`, { method: "DELETE" });
    cacheInvalidate("/trucks");
    cacheInvalidate("/compliance-records");
  },
  /** A past or current document's file (token in the URL, like fileUrl). */
  fileUrl: (recordId: number) => {
    const base = `${BASE}/compliance-records/${recordId}/file`;
    if (typeof window === "undefined") return base;
    try {
      const stored = localStorage.getItem("canaan_erp_user");
      const token = stored ? (JSON.parse(stored) as { token?: string }).token : undefined;
      return token ? `${base}?token=${encodeURIComponent(token)}` : base;
    } catch {
      return base;
    }
  },
};

// Parse a FastAPI error body ({"detail": "..."}) into a clean message, falling
// back to raw text or a provided default so popups never show raw JSON.
async function extractDetail(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.text();
    if (!body) return fallback;
    try {
      const parsed = JSON.parse(body);
      if (typeof parsed?.detail === "string") return parsed.detail;
    } catch {
      return body; // not JSON — return the raw text
    }
    return fallback;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Transformers  (backend → frontend type)
// ---------------------------------------------------------------------------

 
type B = Record<string, any>;

export type OdometerInfo = {
  odometer: number;
  maxTripSheetEndKm: number | null;
  maxMaintenanceOdometer: number | null;
  corrections: { id: number; oldOdometer: number; newOdometer: number; reason: string; actorName: string; createdAt: string }[];
};

function toTruck(b: B): Truck {
  return {
    id: String(b.id),
    truckId: b.truck_id ?? "",
    branchRegisteredTo: b.branch_registered_to ?? "",
    registrationNumber: b.registration_number ?? "",
    manufacturer: b.manufacturer ?? "",
    modelName: b.model_name ?? "",
    truckType: b.truck_type ?? "",
    truckPhotosFileName: b.truck_photos_file_name ?? null,
    chassisNumber: b.chassis_number ?? "",
    yearOfManufacture: b.year_of_manufacture ?? "",
    tyreLayout: b.tyre_layout ?? "",
    fuelCapacity: String(b.fuel_capacity ?? "0"),
    odometerDuringPurchase: String(b.odometer_during_purchase ?? "0"),
    odometer: String(b.odometer ?? "0"),
    rcValidityDate: b.rc_validity_date ?? "",
    rcExpenses: String(b.rc_expenses ?? ""),
    rcDocumentUrl: b.rc_document_url ?? null,
    fcExpiryDate: b.fc_expiry_date ?? "",
    fcDocumentFileName: b.fc_document_file_name ?? null,
    fcExpenses: String(b.fc_expenses ?? ""),
    roadTaxDate: b.road_tax_date ?? "",
    roadTaxNumber: b.road_tax_number ?? "",
    roadTaxDocumentFileName: b.road_tax_document_file_name ?? null,
    roadTaxExpenses: String(b.road_tax_expenses ?? ""),
    insuranceExpiryDate: b.insurance_expiry_date ?? "",
    insuranceExpenses: String(b.insurance_expenses ?? ""),
    insuranceDocumentProofFileName: b.insurance_document_proof_file_name ?? null,
    nationalPermitNumber: b.national_permit_number ?? "",
    nationalPermitDate: b.national_permit_date ?? "",
    nationalPermitProofFileName: b.national_permit_proof_file_name ?? null,
    nationalPermitExpenses: String(b.national_permit_expenses ?? ""),
    localPermitNumber: b.local_permit_number ?? "",
    localPermitDate: b.local_permit_date ?? "",
    localPermitProofFileName: b.local_permit_proof_file_name ?? null,
    localPermitExpenses: String(b.local_permit_expenses ?? ""),
    pollutionCertificateDate: b.pollution_certificate_date ?? "",
    pollutionCertificateNumber: b.pollution_certificate_number ?? "",
    pollutionCertificateProofFileName: b.pollution_certificate_proof_file_name ?? null,
    pollutionCertificateExpenses: String(b.pollution_certificate_expenses ?? ""),
    frontViewFileName: b.front_view_file_name ?? null,
    rearViewFileName: b.rear_view_file_name ?? null,
    leftViewFileName: b.left_view_file_name ?? null,
    rightViewFileName: b.right_view_file_name ?? null,
    version: typeof b.version === "number" ? b.version : undefined,
    docsNotApplicable: b.docs_not_applicable ?? undefined,
    disposalType: b.disposal_type ?? null,
    soldDate: b.sold_date ?? null,
    soldOdometer: b.sold_odometer ?? null,
    soldNote: b.sold_note ?? null,
    soldByName: b.sold_by_name ?? null,
  };
}

function fromTruck(f: Truck) {
  return {
    truck_id: f.truckId,
    branch_registered_to: f.branchRegisteredTo || null,
    registration_number: f.registrationNumber,
    manufacturer: f.manufacturer,
    model_name: f.modelName,
    truck_type: f.truckType,
    truck_photos_file_name: f.truckPhotosFileName ?? null,
    chassis_number: f.chassisNumber || null,
    year_of_manufacture: f.yearOfManufacture || null,
    tyre_layout: f.tyreLayout,
    fuel_capacity: f.fuelCapacity ? parseFloat(f.fuelCapacity) : 0,
    odometer_during_purchase: f.odometerDuringPurchase ? parseFloat(f.odometerDuringPurchase) : 0,
    odometer: f.odometer ? parseFloat(f.odometer) : 0,
    rc_validity_date: f.rcValidityDate || null,
    rc_expenses: f.rcExpenses ? parseFloat(f.rcExpenses) : null,
    rc_document_url: f.rcDocumentUrl ?? null,
    fc_expiry_date: f.fcExpiryDate || null,
    fc_document_file_name: f.fcDocumentFileName ?? null,
    fc_expenses: f.fcExpenses ? parseFloat(f.fcExpenses) : null,
    road_tax_date: f.roadTaxDate || null,
    road_tax_number: f.roadTaxNumber || null,
    road_tax_document_file_name: f.roadTaxDocumentFileName ?? null,
    road_tax_expenses: f.roadTaxExpenses ? parseFloat(f.roadTaxExpenses) : null,
    insurance_expiry_date: f.insuranceExpiryDate || null,
    insurance_expenses: f.insuranceExpenses ? parseFloat(f.insuranceExpenses) : null,
    insurance_document_proof_file_name: f.insuranceDocumentProofFileName ?? null,
    national_permit_number: f.nationalPermitNumber || null,
    national_permit_date: f.nationalPermitDate || null,
    national_permit_proof_file_name: f.nationalPermitProofFileName ?? null,
    national_permit_expenses: f.nationalPermitExpenses ? parseFloat(f.nationalPermitExpenses) : null,
    local_permit_number: f.localPermitNumber || null,
    local_permit_date: f.localPermitDate || null,
    local_permit_proof_file_name: f.localPermitProofFileName ?? null,
    local_permit_expenses: f.localPermitExpenses ? parseFloat(f.localPermitExpenses) : null,
    pollution_certificate_date: f.pollutionCertificateDate || null,
    pollution_certificate_number: f.pollutionCertificateNumber || null,
    pollution_certificate_proof_file_name: f.pollutionCertificateProofFileName ?? null,
    pollution_certificate_expenses: f.pollutionCertificateExpenses ? parseFloat(f.pollutionCertificateExpenses) : null,
    front_view_file_name: f.frontViewFileName ?? null,
    rear_view_file_name: f.rearViewFileName ?? null,
    left_view_file_name: f.leftViewFileName ?? null,
    right_view_file_name: f.rightViewFileName ?? null,
    client_version: f.version,
  };
}

function toDriver(b: B): Driver {
  return {
    id: String(b.id),
    photoUrl: b.photo_url ? fileUrl("drivers", String(b.id), "photo") : null,
    driverId: b.driver_id ?? "",
    name: b.name ?? "",
    aadhaarNumber: b.aadhaar_number ?? "",
    aadhaarFileName: b.aadhaar_file_name ?? null,
    dateOfBirth: b.date_of_birth ?? "",
    dateOfJoining: b.date_of_joining ?? "",
    attendanceFrom: b.attendance_from ?? "",
    email: b.email ?? "",
    contactNumber: b.contact_number ?? "",
    address: b.address ?? "",

    licenseNumber: b.license_number ?? "",
    licenseExpiryDate: b.license_expiry_date ?? "",
    licenseFileName: b.license_file_name ?? null,
    form11: b.form_11 ?? "",
    esiNumber: b.esi_number ?? "",
    panNumber: b.pan_number ?? "",
    agreementSigned: b.agreement_signed ?? "",
    bankName: b.bank_name ?? "",
    bankBranchName: b.bank_branch_name ?? "",
    accountNumber: b.account_number ?? "",
    ifscCode: b.ifsc_code ?? "",
    username: b.username ?? "",
    password: "",
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromDriver(f: Driver, password?: string) {
  return {
    driver_id: f.driverId,
    name: f.name,
    aadhaar_number: f.aadhaarNumber || null,
    aadhaar_file_name: f.aadhaarFileName ?? null,
    date_of_birth: f.dateOfBirth || null,
    date_of_joining: f.dateOfJoining || null,
    email: f.email || null,
    contact_number: f.contactNumber || null,
    address: f.address || null,

    license_number: f.licenseNumber || null,
    license_expiry_date: f.licenseExpiryDate || null,
    license_file_name: f.licenseFileName ?? null,
    form_11: f.form11 || null,
    esi_number: f.esiNumber || null,
    pan_number: f.panNumber || null,
    agreement_signed: f.agreementSigned || null,
    bank_name: f.bankName || null,
    bank_branch_name: f.bankBranchName || null,
    account_number: f.accountNumber || null,
    ifsc_code: f.ifscCode || null,
    photo_url: (f.photoUrl && f.photoUrl.startsWith("data:")) ? null : (f.photoUrl || null),
    username: f.username || null,
    password: (password || f.password) || undefined,
    client_version: f.version,
  };
}

export function toStaff(b: B): Staff {
  return {
    id: String(b.id),
    photoUrl: b.photo_url ? fileUrl("staff", String(b.id), "photo") : null,
    identityImageUrl: b.identity_image_url ? fileUrl("staff", String(b.id), "identity") : null,
    staffId: b.staff_id ?? "",
    name: b.name ?? "",
    preferredName: b.preferred_name ?? "",
    department: b.department ?? "",
    designation: b.designation ?? "",
    softwareDesignation: b.software_designation || "Trip Sheet Register",
    dateOfBirth: b.date_of_birth ?? "",
    dateOfJoining: b.date_of_joining ?? "",
    attendanceFrom: b.attendance_from ?? "",
    email: b.email ?? "",
    contactNumber: b.contact_number ?? "",
    address: b.address ?? "",

    aadharNumber: b.aadhar_number ?? null,
    aadharFileName: b.aadhar_file_name ?? null,
    username: b.username ?? "",
    password: "",
    version: typeof b.version === "number" ? b.version : undefined,
    deviceBound: Boolean(b.device_bound),
    frozenAt: (b.frozen_at as string | null) ?? null,
    frozenByName: (b.frozen_by_name as string | null) ?? null,
    frozenReason: (b.frozen_reason as string | null) ?? null,
    devices: Array.isArray(b.devices)
      ? (b.devices as B[]).map((d) => ({
          id: String(d.id ?? ""),
          kind: String(d.kind ?? "unknown"),
          os: d.os ? String(d.os) : null,
          label: String(d.label ?? ""),
          boundAt: d.bound_at ? String(d.bound_at) : null,
        }))
      : [],
  };
}

function fromStaff(f: Staff, password?: string) {
  return {
    staff_id: f.staffId,
    name: f.name,
    preferred_name: f.preferredName?.trim() || null,
    department: f.department || null,
    designation: f.designation || null,
    software_designation: f.softwareDesignation,
    date_of_birth: f.dateOfBirth || null,
    date_of_joining: f.dateOfJoining || null,
    email: f.email || null,
    contact_number: f.contactNumber || null,
    address: f.address || null,

    aadhar_number: f.aadharNumber ?? null,
    aadhar_file_name: f.aadharFileName ?? null,
    photo_url: (f.photoUrl && f.photoUrl.startsWith("data:")) ? null : (f.photoUrl || null),
    identity_image_url: (f.identityImageUrl && f.identityImageUrl.startsWith("data:")) ? null : (f.identityImageUrl || null),
    username: f.username || null,
    password: (password || f.password) || undefined,
    client_version: f.version,
  };
}

function toCustomer(b: B): Customer {
  return {
    id: String(b.id),
    name: b.name ?? "",
    gstin: b.gstin ?? "",
    contactPersonnelName: b.contact_personnel_name ?? "",
    phone: b.phone ?? "",
    email: b.email ?? "",
    address: b.address ?? "",
    customerType: b.customer_type ?? "",
    isGta: b.is_gta ?? "",
    applicableForEInvoice: b.applicable_for_e_invoice ?? "",
    avatarStyle: b.avatar_style ?? null,
    avatarSeed: b.avatar_seed ?? null,
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromCustomer(f: Customer) {
  return {
    name: f.name,
    gstin: f.gstin || null,
    contact_personnel_name: f.contactPersonnelName || null,
    phone: f.phone || null,
    email: f.email || null,
    address: f.address || null,
    customer_type: f.customerType || null,
    is_gta: f.isGta || null,
    applicable_for_e_invoice: f.applicableForEInvoice || null,
    avatar_style: f.avatarStyle ?? null,
    avatar_seed: f.avatarSeed ?? null,
    client_version: f.version,
  };
}

function toCustomerOrigin(b: B): CustomerOrigin {
  return {
    id: String(b.id),
    customerId: String(b.customer_id),
    originName: b.origin_name ?? "",
  };
}

function toCustomerDestination(b: B): CustomerDestination {
  return {
    id: String(b.id),
    customerId: String(b.customer_id),
    destinationName: b.destination_name ?? undefined,
    destinationState: b.destination_state ?? "",
    destinationAddress: b.destination_address ?? "",
    originState: b.origin_state ?? "",
    originAddress: b.origin_address ?? "",
    approxDistanceKm: b.approx_distance_km != null ? String(b.approx_distance_km) : "",
    originLat: b.origin_lat != null ? Number(b.origin_lat) : null,
    originLon: b.origin_lon != null ? Number(b.origin_lon) : null,
    destinationLat: b.destination_lat != null ? Number(b.destination_lat) : null,
    destinationLon: b.destination_lon != null ? Number(b.destination_lon) : null,
    distanceSource: b.distance_source ?? null,
    status: b.status ?? undefined,
    cargoClassification: b.cargo_classification ?? "",
    containerType: b.container_type ?? "",
    weightInTons: b.weight_in_tons ?? "",
  };
}

function toCustomerPricing(b: B): CustomerPricing {
  return {
    id: String(b.id),
    customerId: String(b.customer_id),
    customerDestinationId: b.customer_destination_id != null ? String(b.customer_destination_id) : null,
    customerDestination: b.customer_destination ?? "",
    rate: String(b.rate ?? ""),
    commissionAmount: b.commission_amount !== null && b.commission_amount !== undefined ? String(b.commission_amount) : "",
    remarks: String(b.remarks ?? ""),
    status: b.status ?? "",
  };
}

function toFinalCustomerPricing(b: B): FinalCustomerPricing {
  return {
    id: String(b.id),
    customerId: String(b.customer_id),
    customerDestinationId: b.customer_destination_id != null ? String(b.customer_destination_id) : null,
    customerDestination: b.customer_destination ?? null,
    actualHireAmount: b.actual_hire_amount != null ? String(b.actual_hire_amount) : null,
    accountsHireAmount: b.accounts_hire_amount != null ? String(b.accounts_hire_amount) : null,
    version: b.version ?? 1,
    createdAt: b.created_at ?? null,
  };
}

function toVendor(b: B): Vendor {
  return {
    id: String(b.id),
    name: b.name ?? "",
    category: b.category ?? "",
    contactNumber: b.contact_number ?? "",
    gstin: b.gstin ?? "",
    pan: b.pan ?? "",
    email: b.email ?? "",
    address: b.address ?? "",
    avatarStyle: b.avatar_style ?? null,
    avatarSeed: b.avatar_seed ?? null,
    createdAt: b.created_at ?? "",
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromVendor(f: Vendor) {
  return {
    name: f.name,
    category: f.category || null,
    contact_number: f.contactNumber || null,
    gstin: f.gstin || null,
    pan: f.pan || null,
    email: f.email || null,
    address: f.address || null,
    avatar_style: f.avatarStyle ?? null,
    avatar_seed: f.avatarSeed ?? null,
    client_version: f.version,
  };
}

// Trip: backend trip_id is the internal int PK; the business "tripId" is trip_id string
function toTrip(b: B): Trip & { _dbId: number } {
  return {
    _dbId: b.id,
    id: String(b.id),
    tripId: b.trip_id ?? "",
    status: b.status ?? "Assigned",
    assignedDate: b.assigned_date ?? "",
    driverStartedAt: b.driver_started_at ?? null,
    driverCompletedAt: b.driver_completed_at ?? null,
    driverReceivedAdvance: b.driver_received_advance != null ? Number(b.driver_received_advance) : null,
    driverEndAdvance: b.driver_end_advance != null ? Number(b.driver_end_advance) : null,
    driverHaltDays: b.driver_halt_days ?? null,
    bookingReferenceNo: b.booking_reference_no ?? "",
    bookingCreatedDate: b.booking_created_date ?? "",
    tripCategory: b.trip_category ?? "",
    movementCategory: b.movement_category ?? "",
    customerId: String(b.customer_id ?? ""),
    shipperConsignee: b.shipper_consignee ?? "",
    cargoClassification: b.cargo_classification ?? "",
    containerSpecification: b.container_specification ?? "",
    containerNumber: b.container_number ?? "",
    containerNumber1: b.container_number_1 ?? "",
    containerNumber2: b.container_number_2 ?? "",
    cargoReference: b.cargo_reference ?? "",
    releaseOrderReference: b.release_order_reference ?? "",
    cargoWeight: String(b.cargo_weight ?? ""),
    origin: b.origin ?? "",
    destination: b.destination ?? "",
    originState: b.origin_state ?? "",
    destinationState: b.destination_state ?? "",
    originLat: b.origin_lat != null ? String(b.origin_lat) : "",
    originLon: b.origin_lon != null ? String(b.origin_lon) : "",
    destinationLat: b.destination_lat != null ? String(b.destination_lat) : "",
    destinationLon: b.destination_lon != null ? String(b.destination_lon) : "",
    originTyped: b.origin_typed ?? null,
    destinationTyped: b.destination_typed ?? null,
    shippingLine: b.shipping_line ?? "",
    vesselName: b.vessel_name ?? "",
    scheduledDate: b.scheduled_date ?? "",
    driverId: b.driver_id ?? "",
    vehicleId: b.vehicle_id ?? "",
    billTo: b.bill_to ?? "",
    paymentType: b.payment_type ?? "",
    customerCashAdvance: String(b.customer_cash_advance ?? ""),
    customerFuelAdvanceAmount: String(b.customer_fuel_advance_amount ?? ""),
    customerFuelAdvanceLitres: String(b.customer_fuel_advance_litres ?? ""),
    driverAdvanceAmount: String(b.driver_advance_amount ?? ""),
    driverAdvancePaymentMethod: b.driver_advance_payment_method ?? "",
    driverAdvance: String(b.driver_advance ?? ""),
    initialDisbursedAdvance: b.initial_disbursed_advance != null ? String(b.initial_disbursed_advance) : undefined,
    driverCompensationType: b.driver_compensation_type ?? "",
    isBattaApplicable: b.is_batta_applicable ?? false,
    isBillingApplicable: b.is_billing_applicable ?? true,
    openLoadHireType: b.open_load_hire_type ?? "",
    ratePerTon: String(b.rate_per_ton ?? ""),
    transportHireAmount: String(b.transport_hire_amount ?? ""),
    transportCrossingAmount: String(b.transport_crossing_amount ?? ""),
    transportCommissionAmount: b.transport_commission_amount != null ? String(b.transport_commission_amount) : undefined,
    approxKm: b.approx_km != null ? String(b.approx_km) : undefined,
    approxKmSource: b.approx_km_source ?? "",
    approxKmBy: b.approx_km_by ?? undefined,
    returnOfTripId: b.return_of_trip_id != null ? String(b.return_of_trip_id) : null,
    returnOfTripCode: b.return_of_trip_code ?? undefined,
    returnOfDestination: b.return_of_destination ?? undefined,
    returnOfOrigin: b.return_of_origin ?? undefined,
    returnOfCategory: b.return_of_category ?? undefined,
    inTripState: b.in_trip_state ?? null,
    noInTripRepair: Boolean(b.no_in_trip_repair),
    noReturnConfirmedBy: b.no_return_confirmed_by ?? undefined,
    noReturnConfirmedAt: b.no_return_confirmed_at ?? undefined,
    emptyKmBefore: b.empty_km_before != null ? String(b.empty_km_before) : "",
    emptyKmSource: b.empty_km_source ?? "",
    emptyKmBy: b.empty_km_by ?? undefined,
    approxTripDistance: b.approx_trip_distance != null ? String(b.approx_trip_distance) : undefined,
    liftOnAmount: b.lift_on_amount != null ? String(b.lift_on_amount) : undefined,
    liftOnRemarks: b.lift_on_remarks ?? undefined,
    chaName: b.cha_name ?? undefined,
    flaggedForRecheck: b.flagged_for_recheck ?? undefined,
    flaggedRemark: b.flagged_remark ?? undefined,
    recheckReturned: b.recheck_returned ?? undefined,
    auditVerified: b.audit_verified ?? undefined,
    reverificationRemark: b.reverification_remark ?? undefined,
    reverificationBy: b.reverification_by ?? undefined,
    reverificationAt: b.reverification_at ?? undefined,
    advanceVerified: b.advance_verified ?? undefined,
    advanceVerificationRemark: b.advance_verification_remark ?? undefined,
    advanceCorrectedAmount: b.advance_corrected_amount != null ? String(b.advance_corrected_amount) : undefined,
    internalRemarks: b.internal_remarks ?? "",
    driverChangeRemark: b.driver_change_remark ?? "",
    bookingInstructions: b.booking_instructions ?? "",
    hasClosure: b.has_closure ?? false,
    hasSheet: b.has_sheet ?? false,
    tripSheetCollected: b.trip_sheet_collected ?? false,
    tripSheetCollectedAt: b.trip_sheet_collected_at ?? null,
    tripSheetReceived: b.trip_sheet_received ?? false,
    tripSheetReceivedAt: b.trip_sheet_received_at ?? null,
    tripSheetRejected: b.trip_sheet_rejected ?? false,
    tripSheetRejectReason: b.trip_sheet_reject_reason ?? null,
    tripSheetRejectedBy: b.trip_sheet_rejected_by ?? null,
    tripSheetRejectedAt: b.trip_sheet_rejected_at ?? null,
    returnedReason: b.returned_reason ?? null,
    returnedBy: b.returned_by ?? null,
    returnedAt: b.returned_at ?? null,
    tripSheetDate: b.trip_sheet_date ?? null,
    verificationStatus: b.verification_status ?? "pending",
    verificationRejectionReason: b.verification_rejection_reason ?? null,
    isInvoiced: b.is_invoiced ?? false,
    invoiceRequired: b.invoice_required ?? true,
    useYardCfs: b.use_yard_cfs ?? false,
    useCustomRoute: b.use_custom_route ?? false,
    customerDestinationId: b.customer_destination_id != null ? String(b.customer_destination_id) : null,
    useCustomCustomer: b.use_custom_customer ?? false,
    customCustomerName: b.custom_customer_name ?? null,
    invoiceWaived: b.invoice_waived ?? false,
    isCombinedInvoice: b.is_combined_invoice ?? false,
    driverName: b.driver_name ?? null,
    truckRegistration: b.truck_registration ?? null,
    invoiceNo: b.invoice_no ?? null,
    lrConsignor: b.lr_consignor ?? undefined,
    lrConsignee: b.lr_consignee ?? undefined,
    lrRefNo: b.lr_ref_no ?? undefined,
    lrDescriptionOfGoods: b.lr_description_of_goods ?? undefined,
    lrInvoiceNo: b.lr_invoice_no ?? undefined,
    lrSbBeNo: b.lr_sb_be_no ?? undefined,
    lrSealNoPackages: b.lr_seal_no_packages ?? undefined,
    lrTare: b.lr_tare ?? undefined,
    lrWeight: b.lr_weight ?? undefined,
    lrValue: b.lr_value ?? undefined,
    lrToPay: b.lr_to_pay ?? false,
    lrToBeBilled: b.lr_to_be_billed ?? false,
    lrSavedAt: b.lr_saved_at ?? null,
  };
}

function fromTrip(f: Trip) {
  return {
    trip_id: f.tripId,
    status: f.status,
    assigned_date: f.assignedDate || null,
    booking_reference_no: f.bookingReferenceNo,
    booking_created_date: f.bookingCreatedDate || null,
    trip_category: f.tripCategory || null,
    movement_category: f.movementCategory || null,
    customer_id: f.customerId ? parseInt(f.customerId) : null,
    shipper_consignee: f.shipperConsignee || null,
    cargo_classification: f.cargoClassification || null,
    container_specification: f.containerSpecification || null,
    container_number: f.containerNumber || null,
    container_number_1: f.containerNumber1 || null,
    container_number_2: f.containerNumber2 || null,
    cargo_reference: f.cargoReference || null,
    release_order_reference: f.releaseOrderReference || null,
    cargo_weight: f.cargoWeight || null,
    origin: f.origin || null,
    destination: f.destination || null,
    // Only sent when known, so a partial payload can't drop them.
    ...(f.originState !== undefined ? {
      origin_state: f.originState || null,
      destination_state: f.destinationState || null,
      origin_lat: f.originLat ? parseFloat(f.originLat) : null,
      origin_lon: f.originLon ? parseFloat(f.originLon) : null,
      destination_lat: f.destinationLat ? parseFloat(f.destinationLat) : null,
      destination_lon: f.destinationLon ? parseFloat(f.destinationLon) : null,
      origin_typed: f.originTyped ?? null,
      destination_typed: f.destinationTyped ?? null,
    } : {}),
    shipping_line: f.shippingLine || null,
    vessel_name: f.vesselName || null,
    scheduled_date: f.scheduledDate || null,
    driver_id: f.driverId || null,
    vehicle_id: f.vehicleId || null,
    bill_to: f.billTo || null,
    payment_type: f.paymentType || null,
    customer_cash_advance: f.customerCashAdvance ? parseFloat(f.customerCashAdvance) : null,
    customer_fuel_advance_amount: f.customerFuelAdvanceAmount ? parseFloat(f.customerFuelAdvanceAmount) : null,
    customer_fuel_advance_litres: f.customerFuelAdvanceLitres ? parseFloat(f.customerFuelAdvanceLitres) : null,
    driver_advance_amount: f.driverAdvanceAmount ? parseFloat(f.driverAdvanceAmount) : null,
    driver_advance_payment_method: f.driverAdvancePaymentMethod || null,
    driver_advance: f.driverAdvance ? parseFloat(f.driverAdvance) : null,
    initial_disbursed_advance: f.initialDisbursedAdvance ? parseFloat(f.initialDisbursedAdvance) : null,
    driver_compensation_type: f.driverCompensationType || null,
    is_batta_applicable: f.tripCategory === "RETURN TRIP" ? !!f.isBattaApplicable : false,
    is_billing_applicable: f.tripCategory === "SHIFTING" ? !!f.isBillingApplicable : true,
    open_load_hire_type: f.openLoadHireType || null,
    rate_per_ton: f.ratePerTon ? parseFloat(f.ratePerTon) : null,
    transport_hire_amount: f.transportHireAmount ? parseFloat(f.transportHireAmount) : null,
    transport_crossing_amount: f.transportCrossingAmount ? parseFloat(f.transportCrossingAmount) : null,
    transport_commission_amount: f.transportCommissionAmount ? parseFloat(f.transportCommissionAmount) : null,
    approx_km: f.approxKm ? parseFloat(f.approxKm) : null,
    approx_km_source: f.approxKm ? f.approxKmSource || null : null,
    // Only sent when known, so a partial payload can't drop a Return Trip's link.
    ...(f.returnOfTripId !== undefined
      ? {
          return_of_trip_id: f.returnOfTripId ? parseInt(f.returnOfTripId) : null,
          empty_km_before: f.returnOfTripId && f.emptyKmBefore !== "" && f.emptyKmBefore != null ? parseFloat(f.emptyKmBefore) : null,
          empty_km_source: f.returnOfTripId && f.emptyKmBefore !== "" && f.emptyKmBefore != null ? f.emptyKmSource || null : null,
        }
      : {}),
    approx_trip_distance: f.approxTripDistance ? parseFloat(f.approxTripDistance) : null,
    lift_on_amount: f.liftOnAmount ? parseFloat(f.liftOnAmount) : null,
    lift_on_remarks: f.liftOnRemarks || null,
    cha_name: f.chaName || null,
    // flagged_for_recheck / flagged_remark aren't sent — the Auditor's
    // recheck state only changes through tripsApi.flagForRecheck /
    // returnForReview / verifyRecheck (the server ignores it on an edit).
    advance_verified: f.advanceVerified ?? null,
    advance_verification_remark: f.advanceVerificationRemark || null,
    advance_corrected_amount: f.advanceCorrectedAmount ? parseFloat(f.advanceCorrectedAmount) : null,
    internal_remarks: f.internalRemarks || null,
    driver_change_remark: f.driverChangeRemark || null,
    booking_instructions: f.bookingInstructions || null,
    invoice_required: f.invoiceRequired ?? true,
    use_yard_cfs: f.useYardCfs ?? false,
    use_custom_route: f.useCustomRoute ?? false,
    // Only sent when the caller knows it — a payload built without it must not
    // wipe the trip's saved route link.
    ...(f.customerDestinationId !== undefined
      ? { customer_destination_id: f.customerDestinationId ? parseInt(f.customerDestinationId) : null }
      : {}),
    // Same rule: only sent when known, so a partial payload can't switch it off.
    ...(f.useCustomCustomer !== undefined
      ? { use_custom_customer: f.useCustomCustomer, custom_customer_name: f.useCustomCustomer ? (f.customCustomerName || "").trim() || null : null }
      : {}),
  };
}

function toClosure(b: B): TripClosureData {
  return {
    tripId: String(b.trip_id ?? ""),
    // 1. Shipment Information
    bookingNo: b.booking_no ?? "",
    containerNo: b.container_no ?? "",
    releaseOrderNo: b.release_order_no ?? "",
    containerType: b.container_type ?? "",
    line: b.line ?? "",
    loadType: b.load_type ?? "",
    movementCategory: b.movement_category ?? "",
    // 2. Assignment
    vehicleId: b.vehicle_id ?? "",
    driverId: b.driver_id ?? "",
    assignmentDate: b.assignment_date ?? "",
    // 3. Route
    fromLocation: b.from_location ?? "",
    toLocation: b.to_location ?? "",
    tripCompletedDate: b.trip_completed_date ?? "",
    // 4. Billing
    hireAmount: String(b.hire_amount ?? ""),
    transportAmount: String(b.transport_amount ?? ""),
    billingAmount: String(b.billing_amount ?? ""),
    advanceAmount: String(b.advance_amount ?? ""),
    driverAdvance: String(b.driver_advance ?? ""),
    additionalDriverAdvance: String(b.additional_driver_advance ?? ""),
    billTo: b.bill_to ?? "",
    // 5. Halt Information
    companyHaltDays: String(b.company_halt_days ?? "0"),
    partyHaltDays: String(b.party_halt_days ?? "0"),
    haltRemarks: b.halt_remarks ?? "",
    driverHaltCompensation: String(b.driver_halt_compensation ?? "0"),
    companyHaltPay: b.company_halt_pay != null ? String(b.company_halt_pay) : "",
    partyHaltPay: b.party_halt_pay != null ? String(b.party_halt_pay) : "",
    closureRemarks: b.closure_remarks ?? "",
    // Meta
    closedAt: b.created_at ? String(b.created_at).split("T")[0] : "",
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromClosure(f: TripClosureData) {
  const n = (v: string) => parseFloat(v) || 0;
  return {
    // 1. Shipment Information
    booking_no: f.bookingNo || null,
    container_no: f.containerNo || null,
    release_order_no: f.releaseOrderNo || null,
    container_type: f.containerType || null,
    line: f.line || null,
    load_type: f.loadType || null,
    movement_category: f.movementCategory || null,
    // 2. Assignment
    vehicle_id: f.vehicleId || null,
    driver_id: f.driverId || null,
    assignment_date: f.assignmentDate || null,
    // 3. Route
    from_location: f.fromLocation || null,
    to_location: f.toLocation || null,
    trip_completed_date: f.tripCompletedDate || null,
    // 4. Billing
    hire_amount: n(f.hireAmount),
    transport_amount: n(f.transportAmount),
    billing_amount: n(f.billingAmount),
    advance_amount: n(f.advanceAmount),
    driver_advance: n(f.driverAdvance),
    additional_driver_advance: n(f.additionalDriverAdvance),
    bill_to: f.billTo || null,
    ...(f.paymentType ? { payment_type: f.paymentType } : {}),
    // 5. Halt Information
    company_halt_days: parseInt(f.companyHaltDays) || 0,
    party_halt_days: parseInt(f.partyHaltDays) || 0,
    halt_remarks: f.haltRemarks || null,
    driver_halt_compensation: n(f.driverHaltCompensation),
    // Only sent when known — a closure saved without them keeps the stored parts.
    ...(f.companyHaltPay !== undefined && f.companyHaltPay !== "" ? { company_halt_pay: n(f.companyHaltPay) } : {}),
    ...(f.partyHaltPay !== undefined && f.partyHaltPay !== "" ? { party_halt_pay: n(f.partyHaltPay) } : {}),
    closure_remarks: f.closureRemarks || null,
    // Close Trip's checked container number(s): saved on the trip. Left out = unchanged.
    ...(f.containerNumber ? { container_number: f.containerNumber } : {}),
    ...(f.containerNumber1 ? { container_number_1: f.containerNumber1 } : {}),
    ...(f.containerNumber2 ? { container_number_2: f.containerNumber2 } : {}),
    client_version: f.version,  // echo version back for optimistic locking
  };
}

function toSheet(b: B): TripSheetData {
  return {
    tripId: String(b.trip_id),
    tripSheetNo: b.trip_sheet_no ?? "",
    bookingReferenceNo: b.booking_reference_no ?? "",
    containerNumber: b.container_number ?? "",
    containerNumber1: b.container_number_1 ?? "",
    containerNumber2: b.container_number_2 ?? "",
    containerType: b.container_type ?? "",
    line: b.line ?? "",
    tripType: b.trip_type ?? "",
    vehicleId: b.vehicle_id ?? "",
    driverId: b.driver_id ?? "",
    bookingDate: b.booking_date ?? "",
    tripScheduledDate: b.trip_scheduled_date ?? "",
    tripCompletedDate: b.trip_completed_date ?? "",
    tripClosedDate: b.trip_closed_date ?? "",
    tripSheetDate: b.trip_sheet_date ?? "",
    from: b.from_location ?? "",
    to: b.to_location ?? "",
    clearingAgent: b.clearing_agent ?? "",
    hireAmount: String(b.hire_amount ?? ""),
    openLoadHireType: b.open_load_hire_type ?? "",
    ratePerTon: String(b.rate_per_ton ?? ""),
    startKm: String(b.start_km ?? ""),
    endKm: String(b.end_km ?? ""),
    totalKm: String(b.total_km ?? ""),
    cargoWeight: String(b.cargo_weight ?? ""),
    driverCompensationType: b.driver_compensation_type ?? "",
    driverPay: String(b.driver_pay ?? ""),
    driverAdvance: String(b.driver_advance ?? ""),
    additionalDriverAdvance: String(b.additional_driver_advance ?? ""),
    driverAdvanceAmount: String(b.driver_advance_amount ?? ""),
    driverBalance: String(b.driver_balance ?? ""),
    totalHaltDays: String(b.total_halt_days ?? ""),
    haltRemarks: b.halt_remarks ?? "",
    haltPay: String(b.halt_pay ?? ""),
    partyHaltPay: b.party_halt_pay != null ? String(b.party_halt_pay) : "",
    portPassExpense: String(b.port_pass_expense ?? ""),
    weightSheetExpense: String(b.weight_sheet_expense ?? ""),
    mamolExpense: String(b.mamol_expense ?? ""),
    claimableMamolExpense: String(b.claimable_mamol_expense ?? ""),
    trafficRtoExpense: String(b.traffic_rto_expense ?? ""),
    liftOnOffExpense: String(b.lift_on_off_expense ?? ""),
    craneOperatorExpense: String(b.crane_operator_expense ?? ""),
    parkingExpense: String(b.parking_expense ?? ""),
    majorRepairs: Array.isArray(b.major_repairs)
      ? b.major_repairs.map((r: { name?: string; date?: string; odometer?: number; description?: string; cost?: number }) => ({
          name: r.name ?? "",
          date: r.date ?? "",
          odometer: r.odometer != null ? String(r.odometer) : "",
          description: r.description ?? "",
          cost: String(r.cost ?? ""),
        }))
      : [],
    otherExpenses: String(b.other_expenses ?? ""),
    tripExpensesTotal: String(b.trip_expenses_total ?? ""),
    driverExpensesTotal: String(b.driver_expenses_total ?? ""),
    totalExpense: String(b.total_expense ?? ""),
    fuelCostApprox: String(b.fuel_cost_approx ?? ""),
    dieselEntries: Array.isArray(b.diesel_entries) ? b.diesel_entries : [],
    dieselLitres: String(b.diesel_litres ?? ""),
    dieselRate: String(b.diesel_rate ?? ""),
    dieselTotal: String(b.diesel_total ?? ""),
    dieselRemarks: b.diesel_remarks ?? "",
    kmVarianceRemark: b.km_variance_remark ?? "",
    kmBasis: (b.km_basis as "one_way" | "two_way" | null) ?? "",
    kmAuto: (b.km_auto as "start" | "end" | "both" | null) ?? "",
    tollCharges: String(b.toll_charges ?? ""),
    remarks: b.remarks ?? "",
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromSheet(f: TripSheetData) {
  const n = (v: string) => parseFloat(v) || 0;
  return {
    ...(f.skipReason ? { skip_reason: f.skipReason } : {}),
    trip_sheet_no: f.tripSheetNo || null,
    booking_reference_no: f.bookingReferenceNo || null,
    container_number: f.containerNumber || null,
    container_number_1: f.containerNumber1 || null,
    container_number_2: f.containerNumber2 || null,
    container_type: f.containerType || null,
    line: f.line || null,
    trip_type: f.tripType || null,
    vehicle_id: f.vehicleId || null,
    driver_id: f.driverId || null,
    booking_date: f.bookingDate || null,
    trip_scheduled_date: f.tripScheduledDate || null,
    trip_completed_date: f.tripCompletedDate || null,
    trip_closed_date: f.tripClosedDate || null,
    trip_sheet_date: f.tripSheetDate || null,
    from_location: f.from || null,
    to_location: f.to || null,
    clearing_agent: f.clearingAgent || null,
    hire_amount: n(f.hireAmount),
    open_load_hire_type: f.openLoadHireType || null,
    rate_per_ton: f.ratePerTon ? n(f.ratePerTon) : null,
    start_km: n(f.startKm),
    end_km: n(f.endKm),
    total_km: n(f.totalKm),
    cargo_weight: n(f.cargoWeight),
    driver_compensation_type: f.driverCompensationType || null,
    driver_pay: n(f.driverPay),
    driver_advance: f.driverAdvance ? n(f.driverAdvance) : null,
    additional_driver_advance: f.additionalDriverAdvance ? n(f.additionalDriverAdvance) : null,
    driver_advance_amount: n(f.driverAdvanceAmount),
    driver_balance: n(f.driverBalance),
    total_halt_days: parseInt(f.totalHaltDays) || 0,
    halt_remarks: f.haltRemarks || null,
    halt_pay: n(f.haltPay),
    port_pass_expense: n(f.portPassExpense),
    weight_sheet_expense: n(f.weightSheetExpense),
    mamol_expense: n(f.mamolExpense),
    claimable_mamol_expense: n(f.claimableMamolExpense),
    traffic_rto_expense: n(f.trafficRtoExpense),
    lift_on_off_expense: n(f.liftOnOffExpense),
    crane_operator_expense: n(f.craneOperatorExpense),
    parking_expense: n(f.parkingExpense),
    major_repairs: (f.majorRepairs || []).map(r => ({
      name: r.name,
      date: r.date || null,
      odometer: r.odometer ? parseInt(r.odometer) : null,
      description: r.description || null,
      cost: parseFloat(r.cost) || 0,
    })),
    other_expenses: n(f.otherExpenses),
    trip_expenses_total: n(f.tripExpensesTotal),
    driver_expenses_total: n(f.driverExpensesTotal),
    total_expense: n(f.totalExpense),
    fuel_cost_approx: n(f.fuelCostApprox),
    diesel_entries: (f.dieselEntries || []).filter(e => parseFloat(e.litres) > 0),
    diesel_litres: f.dieselLitres ? n(f.dieselLitres) : null,
    diesel_rate: f.dieselRate ? n(f.dieselRate) : null,
    diesel_total: f.dieselTotal ? n(f.dieselTotal) : null,
    diesel_remarks: f.dieselRemarks || null,
    km_variance_remark: f.kmVarianceRemark || null,
    km_basis: f.kmBasis || null,
    km_auto: f.kmAuto || null,
    toll_charges: n(f.tollCharges),
    remarks: f.remarks || null,
    client_version: f.version,  // echo version back for optimistic locking
  };
}

function toDriverAttendance(b: B): DriverAttendanceRecord {
  return {
    id: String(b.id),
    driverId: b.driver_id ?? "",
    date: b.date ?? "",
    status: b.status ?? "Not Marked",
    checkInTime: b.check_in_time ?? null,
    markedAt: b.marked_at ?? null,
    containerSpecification: b.container_specification ?? null,
    workshopAdvance: b.workshop_advance ?? null,
    proof: b.proof
      ? { takenAt: b.proof.taken_at ?? null, latitude: b.proof.latitude ?? null, longitude: b.proof.longitude ?? null, accuracyM: b.proof.accuracy_m ?? null }
      : null,
  };
}

function toStaffAttendance(b: B): StaffAttendanceRecord {
  return {
    id: String(b.id),
    staffId: String(b.staff_id ?? ""),
    staffName: b.staff_name ?? null,
    date: b.date ?? "",
    status: b.status ?? "Not Marked",
    checkInTime: b.check_in_time ?? null,
    checkOutTime: b.check_out_time ?? null,
    autoClosed: Boolean(b.auto_closed),
    markedAt: b.marked_at ?? null,
    source: b.source ?? "Web",
    adminOverride: b.admin_override ?? false,
    lastActiveAt: b.last_active_at ?? null,
    closedBy: (b.closed_by as StaffAttendanceRecord["closedBy"]) ?? null,
  };
}

function toLeaveRequest(b: B): LeaveRequest {
  return {
    id: String(b.id),
    category: b.category ?? "Trip Sheet Register",
    applicantId: String(b.applicant_id ?? ""),
    applicantName: b.applicant_name ?? "",
    applicantCode: b.applicant_code ?? "",
    fromDate: b.from_date ?? "",
    toDate: b.to_date ?? "",
    reason: b.reason ?? "",
    status: b.status ?? "Pending",
    appliedAt: b.applied_at ?? "",
    decidedAt: b.decided_at ?? null,
    decidedByName: b.decided_by_name ?? null,
  };
}

/**
 * Every editable field of a maintenance record in the backend's shape. Blank
 * optional fields are sent as null so an edit can clear them. Used for the
 * Admin's direct edit and as an Edit Request's proposed changes, which the
 * backend applies through the same validation once approved.
 */
/** A repair line from the backend's shape (record repair_lines / request items). */
export function toRepairLine(b: B): RepairLine {
  return {
    repairType: b.repair_type ?? "",
    maintenanceType: b.maintenance_type ?? "",
    cost: b.cost != null ? String(b.cost) : "",
    maintenanceLocation: b.maintenance_location ?? "",
    maintenanceByType: b.maintenance_by_type === "Vendor" || b.maintenance_by_type === "Individual" ? b.maintenance_by_type : null,
    vendorId: b.vendor_id != null ? String(b.vendor_id) : null,
    maintenanceBy: b.maintenance_by ?? "",
    invoiceNumber: b.invoice_number ?? "",
    invoiceDate: b.invoice_date ?? "",
    billReceivedDate: b.bill_received_date ?? "",
  };
}

function fromRepairLine(l: RepairLine) {
  const byVendor = l.maintenanceByType === "Vendor";
  return {
    repair_type: l.repairType,
    maintenance_type: l.maintenanceType?.trim() || null,
    // Blank only on a scheduled job (its cost comes later); the form requires it otherwise.
    cost: l.cost.trim() === "" ? null : parseFloat(l.cost) || 0,
    maintenance_location: l.maintenanceLocation.trim() || null,
    maintenance_by_type: byVendor ? (l.vendorId ? "Vendor" : null) : l.maintenanceBy.trim() ? "Individual" : null,
    vendor_id: byVendor && l.vendorId ? parseInt(l.vendorId) : null,
    maintenance_by: byVendor ? null : l.maintenanceBy.trim() || null,
    invoice_number: l.invoiceNumber.trim() || null,
    invoice_date: l.invoiceDate || null,
    bill_received_date: l.billReceivedDate || null,
  };
}

export function maintenanceRecordChanges(record: MaintenanceRecord): Record<string, unknown> {
  // With repair cards, they carry the cost, place, vendor and invoice; the
  // backend works out the record's total and fills its own fields from them.
  const lines = record.repairLines?.length ? record.repairLines : null;
  return {
    ...(lines ? { items: lines.map(fromRepairLine) } : {}),
    date: record.date,
    maintenance_end_date: record.maintenanceEndDate || null,
    odometer: parseInt(record.odometer) || 0,
    maintenance_type: record.maintenanceType,
    repair_type: record.repairType || null,
    compliant: record.compliant || null,
    maintenance_location: record.maintenanceLocation || null,
    maintenance_by: record.maintenanceBy || null,
    maintenance_by_type: record.maintenanceByType || null,
    vendor_id: record.maintenanceByType === "Vendor" && record.vendorId ? parseInt(record.vendorId) : null,
    invoice_number: record.invoiceNumber?.trim() || null,
    invoice_date: record.invoiceDate || null,
    description: record.description || null,
    cost: parseFloat(record.cost) || 0,
    remind_at_odometer: parseInt(record.remindAtOdometer ?? "") || null,
  };
}

function toMaintenanceRecord(b: B): MaintenanceRecord {
  return {
    id: String(b.id),
    truckId: String(b.truck_id),
    date: b.date ?? "",
    maintenanceEndDate: b.maintenance_end_date ?? "",
    odometer: String(b.odometer ?? ""),
    maintenanceType: b.maintenance_type ?? "",
    repairType: b.repair_type ?? "",
    compliant: b.compliant ?? "",
    maintenanceLocation: b.maintenance_location ?? "",
    maintenanceBy: b.maintenance_by ?? "",
    description: b.description ?? "",
    cost: String(b.cost ?? ""),
    enteredByName: b.entered_by_name ?? null,
    source: b.source ?? null,
    inTrip: Boolean(b.in_trip),
    tripIdStr: b.trip_id_str ?? null,
    tripDbId: b.trip_id != null ? String(b.trip_id) : null,
    tripOrigin: b.trip_origin ?? null,
    tripDestination: b.trip_destination ?? null,
    tripDate: b.trip_date ?? null,
    tripStatus: b.trip_status ?? null,
    tripCategory: b.trip_category ?? null,
    tripDriver: b.trip_driver ?? null,
    tripInTripState: b.trip_in_trip_state ?? null,
    version: typeof b.version === "number" ? b.version : undefined,
    proofCount: Number(b.proof_count ?? 0),
    maintenanceByType: b.maintenance_by_type === "Vendor" || b.maintenance_by_type === "Individual" ? b.maintenance_by_type : null,
    vendorId: b.vendor_id != null ? String(b.vendor_id) : null,
    invoiceNumber: b.invoice_number ?? "",
    invoiceDate: b.invoice_date ?? "",
    remindAtOdometer: b.remind_at_odometer != null ? String(b.remind_at_odometer) : "",
    repairLines: Array.isArray(b.repair_lines) ? (b.repair_lines as B[]).map(toRepairLine) : [],
    truckCode: b.truck_code ?? null,
    truckRegistration: b.truck_registration ?? null,
  };
}

function toMaintenanceProof(b: B): MaintenanceProof {
  return {
    id: String(b.id),
    recordId: String(b.record_id),
    kind: b.kind === "pdf" ? "pdf" : "image",
    fileName: b.file_name ?? "",
    sizeBytes: Number(b.size_bytes ?? 0),
    uploadedByName: b.uploaded_by_name ?? null,
    createdAt: b.created_at ?? null,
  };
}

function toFuelLog(b: B): FuelLog {
  return {
    id: String(b.id),
    truckId: String(b.truck_id),
    date: b.date ?? "",
    odometer: String(b.odometer ?? ""),
    litres: String(b.litres ?? ""),
    pricePerLitre: String(b.price_per_litre ?? ""),
    totalCost: String(b.total_cost ?? ""),
    distance: String(b.distance ?? ""),
    mileage: String(b.mileage ?? ""),
    fuelStation: b.fuel_station ?? null,
    loggedBy: b.logged_by ?? null,
    createdAt: b.created_at ?? null,
    enteredByName: b.entered_by_name ?? null,
    source: b.source ?? null,
    version: typeof b.version === "number" ? b.version : undefined,
    mileageFlag: b.mileage_flag === "check" || b.mileage_flag === "alert" || b.mileage_flag === "better" ? b.mileage_flag : null,
    mileagePct: b.mileage_pct != null ? Number(b.mileage_pct) : null,
    mileageNormal: b.mileage_normal != null ? Number(b.mileage_normal) : null,
    mileageReason: b.mileage_reason ?? null,
    mileageFlagBy: b.mileage_flag_by ?? null,
  };
}

function toFuelStats(b: B): FuelStats {
  return {
    totalDistance: String(b.total_distance ?? ""),
    totalFuel: String(b.total_fuel ?? ""),
    averageMileage: String(b.average_mileage ?? ""),
    lastMileage: String(b.last_mileage ?? ""),
    bestMileage: String(b.best_mileage ?? ""),
    worstMileage: String(b.worst_mileage ?? ""),
    trendPercentage: String(b.trend_percentage ?? ""),
    costPerKm: String(b.cost_per_km ?? ""),
  };
}

function toTyreInventory(b: B): TyreInventoryItem {
  return {
    id: String(b.id),
    brand: b.brand ?? "",
    tyreType: b.tyre_type ?? "",
    tyreNumber: b.tyre_number ?? "",
    size: b.size ?? "",
    rangeKm: String(b.range_km ?? "0"),
    cost: String(b.cost ?? ""),
    costPerKm: String(b.cost_per_km ?? ""),
    purchaseDate: b.purchase_date ?? "",
    retreadCost: String(b.retread_cost ?? ""),
    retreadCount: String(b.retread_count ?? ""),
    // Condition follows the retread count (0 = New, 1+ = Rethreaded).
    condition: ((Number(b.retread_count) || 0) > 0 ? "Rethreaded" : "New") as "New" | "Rethreaded",
    maintenanceBy: b.maintenance_by ?? "",
    maintenanceByType: b.maintenance_by_type === "Vendor" || b.maintenance_by_type === "Individual" ? b.maintenance_by_type : null,
    vendorId: b.vendor_id != null ? String(b.vendor_id) : null,
    invoiceNumber: b.invoice_number ?? "",
    invoiceDate: b.invoice_date ?? "",
    proofFileName: b.proof_file_name ?? null,
    proofSizeBytes: b.proof_size_bytes != null ? Number(b.proof_size_bytes) : null,
    version: typeof b.version === "number" ? b.version : undefined,
    retreadFlaggedAt: b.retread_flagged_at ?? null,
    retreadFlaggedBy: b.retread_flagged_by ?? null,
    discardedAt: b.discarded_at ?? null,
    discardedBy: b.discarded_by ?? null,
    discardReason: b.discard_reason ?? null,
    soldWithTruckAt: b.sold_with_truck_at ?? null,
  };
}

function fromTyreInventory(f: TyreInventoryItem) {
  return {
    brand: f.brand,
    tyre_type: f.tyreType || null,
    tyre_number: f.tyreNumber,
    size: f.size || null,
    range_km: parseInt(f.rangeKm) || 0,
    cost: parseFloat(f.cost) || 0,
    cost_per_km: parseFloat(f.costPerKm) || null,
    purchase_date: f.purchaseDate || null,
    retread_cost: parseFloat(f.retreadCost) || 0,
    retread_count: parseInt(f.retreadCount) || 0,
    condition: (parseInt(f.retreadCount) || 0) > 0 ? "Rethreaded" : "New",
    maintenance_by: f.maintenanceBy?.trim() || null,
    maintenance_by_type: f.maintenanceBy?.trim() ? f.maintenanceByType || null : null,
    vendor_id: f.maintenanceByType === "Vendor" && f.vendorId ? parseInt(f.vendorId) : null,
    invoice_number: f.invoiceNumber?.trim() || null,
    invoice_date: f.invoiceDate || null,
    client_version: f.version,
  };
}

function toTyreFitment(b: B): TyreFitmentRecord {
  return {
    id: String(b.id),
    tyreId: String(b.tyre_id ?? ""),
    truckId: String(b.truck_id ?? ""),
    position: b.position ?? "",
    fittedOdometer: b.fitted_odometer ?? 0,
    fittedDate: b.fitted_date ?? "",
    fittedByName: b.fitted_by_name ?? null,
    fittedRemark: b.fitted_remark ?? null,
    removedOdometer: b.removed_odometer ?? null,
    removedDate: b.removed_date ?? null,
    removalRemark: b.removal_remark ?? null,
    removedByName: b.removed_by_name ?? null,
  };
}

function toEmiRecord(b: B): EmiRecord {
  return {
    id: String(b.id),
    emiName: b.emi_name ?? "",
    truckRegistration: b.truck_registration ?? "",
    loanNumber: b.loan_number ?? "",
    bankName: b.bank_name ?? "",
    loanAmount: String(b.loan_amount ?? ""),
    emiStartDate: b.emi_start_date ?? "",
    emiEndDate: b.emi_end_date ?? "",
    emiAmount: String(b.emi_amount ?? ""),
    tenureMonths: String(b.tenure_months ?? ""),
    autoDebitDate: b.auto_debit_date ?? "",
    costPerMonth: String(b.cost_per_month ?? ""),
    monthlyFinanceCost: String(b.monthly_finance_cost ?? ""),
    dailyFinanceCost: String(b.daily_finance_cost ?? ""),
    emiCostPerKm: String(b.emi_cost_per_km ?? ""),
    createdAt: b.created_at ?? null,
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromEmiRecord(f: EmiRecord) {
  return {
    emi_name: f.emiName,
    truck_registration: f.truckRegistration || null,
    loan_number: f.loanNumber || null,
    bank_name: f.bankName || null,
    loan_amount: parseFloat(f.loanAmount) || 0,
    emi_start_date: f.emiStartDate || null,
    emi_end_date: f.emiEndDate || null,
    emi_amount: parseFloat(f.emiAmount) || 0,
    tenure_months: parseInt(f.tenureMonths) || null,
    auto_debit_date: f.autoDebitDate || null,
    cost_per_month: parseFloat(f.costPerMonth) || 0,
    monthly_finance_cost: parseFloat(f.monthlyFinanceCost) || 0,
    daily_finance_cost: parseFloat(f.dailyFinanceCost) || 0,
    emi_cost_per_km: parseFloat(f.emiCostPerKm) || 0,
    client_version: f.version,
  };
}

function toRecurringPayment(b: B): RecurringPayment {
  return {
    id: String(b.id),
    title: b.title ?? "",
    category: b.category ?? "",
    amount: b.amount ?? 0,
    frequency: b.frequency ?? "Monthly",
    nextDueDate: b.next_due_date ?? "",
    status: b.status ?? "Active",
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromRecurringPayment(f: RecurringPayment) {
  return {
    title: f.title,
    category: f.category || null,
    amount: f.amount,
    frequency: f.frequency,
    next_due_date: f.nextDueDate || null,
    status: f.status,
    client_version: f.version,
  };
}

function toCompensationTransaction(b: B): CompensationTransaction {
  return {
    id: String(b.id),
    personId: String(b.person_id ?? ""),
    personName: b.person_name ?? null,
    type: b.type ?? "Salary",
    amount: b.amount ?? 0,
    date: b.date ?? "",
    note: b.note ?? "",
    tripNumber: b.trip_number ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Trucks API
// ---------------------------------------------------------------------------

export type TruckEditEventType = "Truck Created" | "Truck Edited" | "Truck Deleted" | "Truck Restored" | "Truck Sold";

// One row in the page-wide "Edit History" log on Compliance & Renewals —
// every compliance document update ever logged, across every truck. Derived
// directly from ComplianceUpdateHistory (already populated by Truck
// create/update).
export type ComplianceEditEventRow = {
  id: number;
  truckDbId: string;
  truckIdStr: string;
  registrationNumber: string;
  documentType: string;
  actorName: string;
  createdAt: string;
  /** null = document set / renewed; "Corrected"; "Renewal undone". */
  action: string | null;
  note: string | null;
};

// One row in the page-wide "Edit History" log on Our Fleet — every Create/
// Edit/Delete/Restore ever logged, across every truck. See
// TruckEditEventListOut on the backend.
export type TruckEditEventRow = {
  id: number;
  truckDbId: string;
  truckIdStr: string;
  registrationNumber: string;
  event: TruckEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type TruckRunConfigEditEventType = "Run Configuration Saved";

export type TruckRunConfigEditEventRow = {
  id: number;
  event: TruckRunConfigEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const trucksApi = {
  list: () => req<B[]>("/trucks").then((d) => mapList(d, toTruck)),
  create: (truck: Truck) =>
    req<B>("/trucks", { method: "POST", body: JSON.stringify(fromTruck(truck)) }).then((d) => convert(d, toTruck)),
  // skipEditLog is only ever true for the automatic odometer sync fired on
  // every trip sheet save — keeps that out of the Truck Edit History log.
  update: (dbId: string, truck: Truck, branchChangeNote?: string, skipEditLog?: boolean) =>
    req<B>(`/trucks/${dbId}`, {
      method: "PUT",
      body: JSON.stringify({
        ...fromTruck(truck),
        branch_change_note: branchChangeNote || undefined,
        ...(skipEditLog ? { skip_edit_log: true } : {}),
      }),
    }).then((d) => convert(d, toTruck)),
  /** tyrePlan: what happens to each fitted tyre (required when any are fitted). */
  delete: (dbId: string, tyrePlan?: Record<string, unknown> | null) =>
    req<void>(`/trucks/${dbId}`, {
      method: "DELETE",
      ...(tyrePlan ? { body: JSON.stringify({ tyre_plan: tyrePlan }) } : {}),
    }),
  restore: (dbId: string) => req<B>(`/trucks/${dbId}/restore`, { method: "POST" }).then((d) => convert(d, toTruck)),
  removePermanent: (dbId: string) => req<void>(`/trucks/${dbId}/permanent`, { method: "DELETE" }),
  /** Sell Truck (Admin / Assistant Commercial Manager). tyrePlan required when tyres are fitted. */
  sell: (dbId: string, sale: { soldDate: string; soldOdometer: number; note: string; tyrePlan: Record<string, unknown> | null }) =>
    req<B>(`/trucks/${dbId}/sell`, {
      method: "POST",
      body: JSON.stringify({
        sold_date: sale.soldDate,
        sold_odometer: sale.soldOdometer,
        note: sale.note || null,
        tyre_plan: sale.tyrePlan,
      }),
    }).then((d) => convert(d, toTruck)),
  /** Our Fleet → Sold Trucks. */
  listSold: () => req<B[]>("/trucks/sold").then((d) => mapList(d, toTruck)),
  /** Sold + deleted trucks (disposalType tells which) — Vehicle Record. */
  listRemoved: () => req<B[]>("/trucks/removed").then((d) => mapList(d, toTruck)),
  listDeletedIds: () => req<number[]>("/trucks/deleted-ids"),
  getNextId: () => req<{ truck_id: string }>("/trucks/next-id").then((d) => d.truck_id),
  // Page-wide "Edit History" log on Our Fleet — every Create/Edit/Delete/
  // Restore across every truck, enriched with identity for search.
  listEditEvents: (): Promise<TruckEditEventRow[]> =>
    req<B[]>(`/trucks/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        truckDbId: String(r.truck_id ?? ""),
        truckIdStr: String(r.truck_id_str ?? ""),
        registrationNumber: String(r.registration_number ?? ""),
        event: String(r.event) as TruckEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  getBranchHistory: (dbId: string) =>
    req<{ id: number; truck_id: number; from_branch: string | null; to_branch: string; note: string; changed_by_name: string; changed_at: string }[]>(
      `/trucks/${dbId}/branch-history`
    ),
  // Our Fleet → Admin's Correct Odometer.
  getOdometerInfo: (dbId: string): Promise<OdometerInfo> =>
    req<B>(`/trucks/${dbId}/odometer`).then((r) => ({
      odometer: Number(r.odometer ?? 0),
      maxTripSheetEndKm: r.max_trip_sheet_end_km != null ? Number(r.max_trip_sheet_end_km) : null,
      maxMaintenanceOdometer: r.max_maintenance_odometer != null ? Number(r.max_maintenance_odometer) : null,
      corrections: ((r.corrections ?? []) as B[]).map((c) => ({
        id: Number(c.id),
        oldOdometer: Number(c.old_odometer ?? 0),
        newOdometer: Number(c.new_odometer ?? 0),
        reason: String(c.reason ?? ""),
        actorName: String(c.actor_name ?? ""),
        createdAt: String(c.created_at ?? ""),
      })),
    })),
  correctOdometer: (dbId: string, odometer: number, reason: string) =>
    req<B>(`/trucks/${dbId}/odometer-correction`, {
      method: "POST",
      body: JSON.stringify({ odometer, reason }),
    }).then((d) => convert(d, toTruck)),
  // Page-wide "Edit History" log on Compliance & Renewals — every compliance
  // document update ever logged, across every truck.
  listComplianceEditEvents: (): Promise<ComplianceEditEventRow[]> =>
    req<B[]>(`/trucks/compliance-history/all`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        truckDbId: String(r.truck_id ?? ""),
        truckIdStr: String(r.truck_id_str ?? ""),
        registrationNumber: String(r.registration_number ?? ""),
        documentType: String(r.document_type ?? ""),
        actorName: String(r.actor_name ?? ""),
        createdAt: String(r.created_at ?? ""),
        action: r.action ?? null,
        note: r.note ?? null,
      }))
    ),
  // "This Trip Only" branch reassignment from the Assign Trip flow — note is
  // the user's reason for the change, appended to the system-logged entry.
  changeBranchTripOnly: (dbId: string, branchName: string, tripId: string, note: string) =>
    req<B>(`/trucks/${dbId}/branch-change`, {
      method: "POST",
      body: JSON.stringify({ mode: "trip_only", branch_name: branchName, trip_id: tripId, note }),
    }).then((d) => convert(d, toTruck)),
  changeBranchPermanently: (dbId: string, branchName: string, note: string) =>
    req<B>(`/trucks/${dbId}/branch-change`, {
      method: "POST",
      body: JSON.stringify({ mode: "permanent", branch_name: branchName, note }),
    }).then((d) => convert(d, toTruck)),
  getRunConfig: () => req<{ tyre_layout: string; km_per_month: string | null; km_per_day: string | null }[]>("/trucks/run-config"),
  saveRunConfig: (configs: { tyre_layout: string; km_per_month: number | null; km_per_day: number | null }[]) =>
    req<B[]>("/trucks/run-config", { method: "PUT", body: JSON.stringify({ configs }) }),
  listRunConfigEditEvents: (): Promise<TruckRunConfigEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/trucks/run-config/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        event: String(r.event) as TruckRunConfigEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  getBaseTyreCost: () =>
    req<{ id: number; tyre_layout: string; cost: string | null; updated_at: string | null }[]>("/trucks/base-tyre-cost"),
  saveBaseTyreCost: (configs: { tyre_layout: string; cost: number | null }[]) =>
    req<{ id: number; tyre_layout: string; cost: string | null; updated_at: string | null }[]>(
      "/trucks/base-tyre-cost",
      { method: "PUT", body: JSON.stringify({ configs }) }
    ),
  getComplianceHistory: (truckId: string) =>
    req<{ id: number; truck_id: number; document_type: string; updated_at: string; updated_by_name: string }[]>(
      `/trucks/${truckId}/compliance-history`
    ),
  /** Each document's cost, validity and cost per calendar day — the same
   *  figures as the Running Cost Calculator and Profitability (backend compliance_docs_all). */
  getComplianceCost: (truckId: string) =>
    req<{ label: string; expense: number; issued: string | null; expiry: string | null;
          validity_days: number | null; per_calendar_day: number | null; skipped: string | null }[]>(
      `/trucks/${truckId}/compliance-cost`
    ),
  getCompliancePerKmAll: () => req<Record<string, number>>("/trucks/compliance-per-km/all"),
  getCompliancePerDayAll: () => req<Record<string, number>>("/trucks/compliance-per-day/all"),
  // Every truck's Basic-mode Total Cost/Km (fuel+tyre+maintenance+
  // compliance+EMI), cheapest first — only includes trucks with complete
  // config data. Powers the Assign Trip dialog's "recommended truck" list.
  getCostPerKmRanking: () => req<TruckCostPerKmRanking[]>("/trucks/cost-per-km-ranking"),
};

// ---------------------------------------------------------------------------
// Tyre Range Config API
// ---------------------------------------------------------------------------

export type TyreRangeConfigEditEventType = "Tyre Range Config Saved" | "Tyre Type Deleted";

export type TyreRangeConfigEditEventRow = {
  id: number;
  tyreType: string | null;
  event: TyreRangeConfigEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const tyreRangeConfigApi = {
  list: () => req<{ id: number; tyre_type: string; range_km: number | null; base_tyre_cost: number | null; base_cost_per_km: number | null; updated_at: string | null }[]>("/tyre-range-config"),
  save: (configs: { tyre_type: string; range_km: number | null; base_tyre_cost: number | null; base_cost_per_km: number | null }[]) =>
    req<{ id: number; tyre_type: string; range_km: number | null; base_tyre_cost: number | null; base_cost_per_km: number | null; updated_at: string | null }[]>(
      "/tyre-range-config",
      { method: "PUT", body: JSON.stringify({ configs }) }
    ),
  delete: (tyreType: string) =>
    req<void>(`/tyre-range-config/${encodeURIComponent(tyreType)}`, { method: "DELETE" }),
  listEditEvents: (): Promise<TyreRangeConfigEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/tyre-range-config/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        tyreType: (r.tyre_type as string | null) ?? null,
        event: String(r.event) as TyreRangeConfigEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

export type DefaultBattaRate = {
  id: number;
  branchId: number;
  tripType: string;
  cargoType: string;
  amount: number | null;
  updatedAt: string | null;
};

type DefaultBattaRateWire = {
  id: number;
  branch_id: number;
  trip_type: string;
  cargo_type: string;
  amount: number | null;
  updated_at: string | null;
};

function toDefaultBattaRate(r: DefaultBattaRateWire): DefaultBattaRate {
  return {
    id: r.id,
    branchId: r.branch_id,
    tripType: r.trip_type,
    cargoType: r.cargo_type,
    amount: r.amount,
    updatedAt: r.updated_at,
  };
}

export type DefaultBattaEditEventType = "Default Batta Rate Updated";

export type DefaultBattaEditEventRow = {
  id: number;
  branchId: number;
  branchName: string;
  tripType: string;
  cargoType: string;
  amount: number | null;
  event: DefaultBattaEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const defaultBattaApi = {
  list: (branchId?: string) =>
    req<DefaultBattaRateWire[]>(
      branchId ? `/default-batta-rates?branch_id=${encodeURIComponent(branchId)}` : "/default-batta-rates"
    ).then((rows) => mapList(rows, toDefaultBattaRate)),
  upsert: (branchId: string, tripType: string, cargoType: string, amount: number | null) =>
    req<DefaultBattaRateWire>("/default-batta-rates", {
      method: "PUT",
      body: JSON.stringify({ branch_id: Number(branchId), trip_type: tripType, cargo_type: cargoType, amount }),
    }).then((d) => convert(d, toDefaultBattaRate)),
  listEditEvents: (): Promise<DefaultBattaEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/default-batta-rates/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        branchId: Number(r.branch_id),
        branchName: String(r.branch_name ?? ""),
        tripType: String(r.trip_type ?? ""),
        cargoType: String(r.cargo_type ?? ""),
        amount: r.amount != null ? Number(r.amount) : null,
        event: String(r.event) as DefaultBattaEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

export type TyreLayoutTypeConfigEditEventType = "Tyre Quantity Configuration Updated";

export type TyreLayoutTypeConfigEditEventRow = {
  id: number;
  event: TyreLayoutTypeConfigEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const tyreLayoutTypeConfigApi = {
  list: () => req<{ id: number; tyre_layout: string; tyre_type: string; quantity: number | null }[]>("/tyre-layout-type-config"),
  save: (configs: { tyre_layout: string; tyre_type: string; quantity: number | null }[]) =>
    req<{ id: number; tyre_layout: string; tyre_type: string; quantity: number | null }[]>(
      "/tyre-layout-type-config",
      { method: "PUT", body: JSON.stringify({ configs }) }
    ),
  listEditEvents: (): Promise<TyreLayoutTypeConfigEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/tyre-layout-type-config/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        event: String(r.event) as TyreLayoutTypeConfigEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Drivers API
// ---------------------------------------------------------------------------

export type DriverEditEventType = "Driver Created" | "Driver Edited" | "Driver Deleted" | "Driver Restored";

// One row in the page-wide "Edit History" log on Our Drivers — every Create/
// Edit/Delete/Restore ever logged, across every driver. See
// DriverEditEventListOut on the backend.
export type DriverEditEventRow = {
  id: number;
  driverDbId: string;
  driverIdStr: string;
  driverName: string;
  event: DriverEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const driversApi = {
  list: () => req<B[]>("/drivers").then((d) => mapList(d, toDriver)),
  create: (driver: Driver, password: string) =>
    req<B>("/drivers", { method: "POST", body: JSON.stringify(fromDriver(driver, password)) }).then((d) => convert(d, toDriver)),
  update: (dbId: string, driver: Driver, password?: string) =>
    req<B>(`/drivers/${dbId}`, { method: "PUT", body: JSON.stringify(fromDriver(driver, password)) }).then((d) => convert(d, toDriver)),
  delete: (dbId: string) => req<void>(`/drivers/${dbId}`, { method: "DELETE" }),
  restore: (dbId: string) => req<B>(`/drivers/${dbId}/restore`, { method: "POST" }).then((d) => convert(d, toDriver)),
  removePermanent: (dbId: string) => req<void>(`/drivers/${dbId}/permanent`, { method: "DELETE" }),
  listDeletedIds: () => req<number[]>("/drivers/deleted-ids"),
  getNextId: () => req<{ driver_id: string }>("/drivers/next-id").then((d) => d.driver_id),
  // Aggregate salary totals only (no transaction detail) — open to any
  // authenticated role, unlike the rest of the Finance module.
  getSalarySummary: (fromDate?: string, toDate?: string) => {
    const params = new URLSearchParams();
    if (fromDate) params.set("from_date", fromDate);
    if (toDate) params.set("to_date", toDate);
    const qs = params.toString();
    return req<Record<string, number>>(`/drivers/salary-summary${qs ? `?${qs}` : ""}`);
  },
  // Page-wide "Edit History" log on Our Drivers — every Create/Edit/Delete/
  // Restore across every driver, enriched with driver identity for search.
  listEditEvents: (): Promise<DriverEditEventRow[]> =>
    req<B[]>(`/drivers/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        driverDbId: String(r.driver_id ?? ""),
        driverIdStr: String(r.driver_id_str ?? ""),
        driverName: String(r.driver_name ?? ""),
        event: String(r.event) as DriverEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Driver Assignments API
// ---------------------------------------------------------------------------

export type DriverAssignmentEditEventType = "Driver Assigned" | "Assignment Removed";

export type DriverAssignmentEditEventRow = {
  id: number;
  driverId: string;
  driverName: string;
  vehicleId: string | null;
  event: DriverAssignmentEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const assignmentsApi = {
  list: (): Promise<DriverAssignment[]> =>
    req<B[]>("/drivers/assignments/all").then((d) =>
      d.map((b) => ({ id: String(b.id), driverId: b.driver_id, vehicleId: b.vehicle_id }))
    ),
  upsert: (driverId: string, vehicleId: string) =>
    req<B>("/drivers/assignments", {
      method: "POST",
      body: JSON.stringify({ driver_id: driverId, vehicle_id: vehicleId }),
    }),
  remove: (driverId: string) => req<void>(`/drivers/assignments/${driverId}`, { method: "DELETE" }),
  listEditEvents: (): Promise<DriverAssignmentEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/drivers/assignments/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        driverId: String(r.driver_id ?? ""),
        driverName: String(r.driver_name ?? ""),
        vehicleId: (r.vehicle_id as string | null) ?? null,
        event: String(r.event) as DriverAssignmentEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Staff API
// ---------------------------------------------------------------------------

export type StaffEditEventType = "Staff Created" | "Staff Edited" | "Staff Deleted" | "Staff Restored";

// One row in the page-wide "Edit History" log on Our Staff — every Create/
// Edit/Delete/Restore ever logged, across every staff member. See
// StaffEditEventListOut on the backend.
export type StaffEditEventRow = {
  id: number;
  staffDbId: string;
  staffIdStr: string;
  staffName: string;
  event: StaffEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

/** One Freeze / Unfreeze of a staff account (Our Staff → Freeze History). */
export type StaffFreezeEventRow = {
  id: number;
  staffDbId: string;
  staffIdStr: string;
  staffName: string;
  event: "Frozen" | "Unfrozen";
  reason: string;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const staffApi = {
  list: () => req<B[]>("/staff").then((d) => mapList(d, toStaff)),
  // Raw (snake_case) single-record fetch for the Profile modal — unlike the
  // rest of this module it isn't remapped into the camelCase Staff type,
  // since the modal reads backend field names directly.
  getDetail: (dbId: string) => req<B>(`/staff/${dbId}`),
  create: (member: Staff, password: string) =>
    req<B>("/staff", { method: "POST", body: JSON.stringify(fromStaff(member, password)) }).then((d) => convert(d, toStaff)),
  update: (dbId: string, member: Staff, password?: string) =>
    req<B>(`/staff/${dbId}`, { method: "PUT", body: JSON.stringify(fromStaff(member, password)) }).then((d) => convert(d, toStaff)),
  delete: (dbId: string) => req<void>(`/staff/${dbId}`, { method: "DELETE" }),
  restore: (dbId: string) => req<B>(`/staff/${dbId}/restore`, { method: "POST" }).then((d) => convert(d, toStaff)),
  removePermanent: (dbId: string) => req<void>(`/staff/${dbId}/permanent`, { method: "DELETE" }),
  listDeletedIds: () => req<number[]>("/staff/deleted-ids"),
  // Reset device binding. Pass a device id to reset just that device; omit it to clear all.
  resetDevice: (dbId: string, device?: string) =>
    req<{ ok: boolean; devices: Array<{ id: string; kind: string; label: string; bound_at: string | null }> }>(
      `/staff/${dbId}/reset-device`,
      { method: "POST", body: JSON.stringify({ device: device ?? null }) },
    ),
  // Page-wide "Edit History" log on Our Staff — every Create/Edit/Delete/
  // Restore across every staff member, enriched with identity for search.
  listEditEvents: (): Promise<StaffEditEventRow[]> =>
    req<B[]>(`/staff/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        staffDbId: String(r.staff_id ?? ""),
        staffIdStr: String(r.staff_id_str ?? ""),
        staffName: String(r.staff_name ?? ""),
        event: String(r.event) as StaffEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  /** Freeze / Unfreeze Account — a reason and the owner password (Chat Owner View's). */
  freeze: (dbId: string, reason: string, ownerPassword: string) =>
    req<B>(`/staff/${dbId}/freeze`, { method: "POST", body: JSON.stringify({ reason, owner_password: ownerPassword }) }).then((d) => convert(d, toStaff)),
  unfreeze: (dbId: string, reason: string, ownerPassword: string) =>
    req<B>(`/staff/${dbId}/unfreeze`, { method: "POST", body: JSON.stringify({ reason, owner_password: ownerPassword }) }).then((d) => convert(d, toStaff)),
  /** Freeze History — every staff member, or one. Always fresh. */
  listFreezeEvents: (staffDbId?: string): Promise<StaffFreezeEventRow[]> =>
    rawReq<B[]>(`/staff/freeze-events${staffDbId ? `?staff_id=${staffDbId}` : ""}`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        staffDbId: String(r.staff_id ?? ""),
        staffIdStr: String(r.staff_id_str ?? ""),
        staffName: String(r.staff_name ?? ""),
        event: String(r.event) as StaffFreezeEventRow["event"],
        reason: String(r.reason ?? ""),
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Customers API
// ---------------------------------------------------------------------------

export type CustomerEditEventType = "Customer Created" | "Customer Edited" | "Customer Deleted" | "Customer Restored"
  | "Customer Permanently Deleted"
  | "Pricing Added" | "Pricing Edited" | "Pricing Deleted"
  | "Final Pricing Added" | "Final Pricing Edited" | "Final Pricing Deleted"
  | "Route Added" | "Route Edited" | "Route Deleted"
  | "Origin Added" | "Origin Deleted";

// One row in the page-wide "Edit History" log on Our Customers — every
// Create/Edit/Delete/Restore ever logged, across every customer. See
// CustomerEditEventListOut on the backend.
export type CustomerEditEventRow = {
  id: number;
  customerDbId: string;
  customerName: string;
  event: CustomerEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
  /** What changed, " · "-separated: e.g. route · "Hire Amount ₹22,000 → ₹24,000" (· where, for final pricing). */
  details: string | null;
};

/** One end of a route as the map service found it (backend geo_distance.py). */
export type RoutePlace = {
  query: string; address: string; matched: string; lat: number; lon: number; state: string; confidence: number; kind: string;
  /** Geoapify's match: "full_match", or only part of it ("inner_part", "match_by_city_or_disrict", …). */
  match_type: string;
  /** Found the place itself (not just its town or street) and sure of it. */
  exact: boolean;
};
/** Our Customers → Destinations → "Calculate road distance": the truck road km and what was matched. */
export type RouteDistance = {
  km: number;
  minutes: number | null;
  mode: string;
  origin: RoutePlace;
  destination: RoutePlace;
  /** Things to double-check: an unsure match, a place found in another state. */
  warnings: string[];
  /** Both ends found exactly (or pinned): the form fills the km in. Otherwise it asks first. */
  sure: boolean;
  /** Both ends pinned on the map. */
  pinned: boolean;
  /** The route's path, [[lat, lon], …], for the map. */
  line: [number, number][];
};

/** A place from Pick on map's search box. */
export type PlaceHit = { lat: number; lon: number; label: string; kind: string };
export type MapPin = { lat: number; lon: number };
/** One end of a pinned route against its typed address (backend geo_distance.check_pin). */
export type PinCheckEnd =
  | { status: "ok" | "far"; km_apart: number; matched: string }
  | { status: "unchecked" }
  | { status: "empty"; suggestion: { name: string; state: string } };
export type PinCheck = { origin: PinCheckEnd; destination: PinCheckEnd; far_km: number };

/** A place from the Assign Trip place list (backend places.py). */
export type ListPlace = {
  name: string; district: string; state: string; pincode: string | null;
  lat: number | null; lon: number | null;
  kind: "office" | "district" | "alias" | "added" | "facility" | "route";
};

export const placesApi = {
  /** q may be a PIN code: then state can be "" (the PIN says which state). */
  search: (state: string, q: string) =>
    req<ListPlace[]>(`/places/search?${new URLSearchParams({ state, q })}`),
  /** Admin: a place the list is missing. */
  add: (p: { name: string; state: string; district?: string; pincode?: string; lat?: number; lon?: number }) =>
    req<ListPlace>("/places", { method: "POST", body: JSON.stringify(p) }),
  /** Admin: a Google Maps link (short ones too) -> its exact spot. */
  mapLink: (url: string) => req<{ lat: number; lon: number }>(`/places/map-link?${new URLSearchParams({ url })}`),
};

export const customersApi = {
  /** Truck road distance between a route's origin and destination (Geoapify, server-side). */
  /** One way. Each end is its pin when given (exact), else its address. */
  routeDistance: (r: {
    originAddress: string; originState: string; destinationAddress: string; destinationState: string;
    originPin?: MapPin | null; destinationPin?: MapPin | null;
  }) =>
    req<RouteDistance>("/customers/route-distance", {
      method: "POST",
      body: JSON.stringify({
        origin_address: r.originAddress || null, origin_state: r.originState || null,
        destination_address: r.destinationAddress || null, destination_state: r.destinationState || null,
        ...(r.originPin ? { origin_lat: r.originPin.lat, origin_lon: r.originPin.lon } : {}),
        ...(r.destinationPin ? { destination_lat: r.destinationPin.lat, destination_lon: r.destinationPin.lon } : {}),
      }),
    }),
  /** Use these pins: does each pin agree with its address, and a name for an empty one. */
  /** Assign Trip → Calculate / Recalculate: a customer route's one-way road km
   *  from the map, for this trip. `save` also puts it on the route (Our
   *  Customers) — only when sure. */
  routeKm: (routeId: string, save: boolean) =>
    req<{ km: number; sure: boolean; saved: boolean; warnings: string[] }>(`/customers/routes/${routeId}/distance?save=${save}`, { method: "POST" }),
  pinCheck: (r: { origin: MapPin; destination: MapPin; originAddress: string; originState: string; destinationAddress: string; destinationState: string }) =>
    req<PinCheck>(`/customers/pin-check?${new URLSearchParams({
      origin_lat: String(r.origin.lat), origin_lon: String(r.origin.lon),
      destination_lat: String(r.destination.lat), destination_lon: String(r.destination.lon),
      ...(r.originAddress.trim() ? { origin_address: r.originAddress.trim() } : {}),
      ...(r.originState.trim() ? { origin_state: r.originState.trim() } : {}),
      ...(r.destinationAddress.trim() ? { destination_address: r.destinationAddress.trim() } : {}),
      ...(r.destinationState.trim() ? { destination_state: r.destinationState.trim() } : {}),
    })}`),
  /** Pick on map's search box: up to five places in India. */
  placeSearch: (text: string, state?: string) =>
    req<PlaceHit[]>(`/customers/place-search?${new URLSearchParams({ text, ...(state ? { state } : {}) })}`),
  /** Admin: Geoapify credits used today against the daily budget, who used most, answers kept. */
  geoUsage: () =>
    req<{ used: number; budget: number; hourly_per_person: number; by_person: { name: string; credits: number }[]; cached_answers: number }>(
      "/customers/geo-usage",
    ),
  list: () => req<B[]>("/customers").then((d) => mapList(d, toCustomer)),
  listDestinationOriginStates: () => req<string[]>("/customers/destination-origin-states"),
  listDestinationStates: () => req<string[]>("/customers/destination-states"),
  create: (customer: Customer) =>
    req<B>("/customers", { method: "POST", body: JSON.stringify(fromCustomer(customer)) }).then((d) => convert(d, toCustomer)),
  update: (dbId: string, customer: Customer) =>
    req<B>(`/customers/${dbId}`, { method: "PUT", body: JSON.stringify(fromCustomer(customer)) }).then((d) => convert(d, toCustomer)),
  delete: (dbId: string) => req<void>(`/customers/${dbId}`, { method: "DELETE" }),
  restore: (dbId: string) => req<B>(`/customers/${dbId}/restore`, { method: "POST" }).then((d) => convert(d, toCustomer)),
  removePermanent: (dbId: string) => req<void>(`/customers/${dbId}/permanent`, { method: "DELETE" }),
  listDeletedIds: () => req<number[]>("/customers/deleted-ids"),
  // Page-wide "Edit History" log on Our Customers — every Create/Edit/
  // Delete/Restore across every customer, enriched with name for search.
  listEditEvents: (): Promise<CustomerEditEventRow[]> =>
    req<B[]>(`/customers/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        customerDbId: String(r.customer_id ?? ""),
        customerName: String(r.customer_name ?? ""),
        event: String(r.event) as CustomerEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
        details: (r.details as string | null) ?? null,
      }))
    ),

  listOrigins: (customerId: string) =>
    req<B[]>(`/customers/${customerId}/origins`).then((d) => mapList(d, toCustomerOrigin)),
  createOrigin: (customerId: string, originName: string) =>
    req<B>(`/customers/${customerId}/origins`, {
      method: "POST",
      body: JSON.stringify({ origin_name: originName }),
    }).then((d) => convert(d, toCustomerOrigin)),
  deleteOrigin: (customerId: string, originId: string) =>
    req<void>(`/customers/${customerId}/origins/${originId}`, { method: "DELETE" }),

  listDestinations: (customerId: string) =>
    req<B[]>(`/customers/${customerId}/destinations`).then((d) => mapList(d, toCustomerDestination)),
  // Bulk variants — every active customer's rows in one request instead of
  // one request per customer.
  listAllDestinations: () =>
    req<B[]>(`/customers/bulk/destinations`).then((d) => mapList(d, toCustomerDestination)),
  listAllPricing: () =>
    req<B[]>(`/customers/bulk/pricing`).then((d) => mapList(d, toCustomerPricing)),
  listAllFinalPricing: () =>
    req<B[]>(`/customers/bulk/final-pricing`).then((d) => mapList(d, toFinalCustomerPricing)),
  createDestination: (customerId: string, dest: CustomerDestination) =>
    req<B>(`/customers/${customerId}/destinations`, {
      method: "POST",
      body: JSON.stringify({
        destination_state: dest.destinationState,
        destination_address: dest.destinationAddress,
        origin_state: dest.originState || null,
        origin_address: dest.originAddress || null,
        approx_distance_km: dest.approxDistanceKm || null,
        origin_lat: dest.originLat ?? null,
        origin_lon: dest.originLon ?? null,
        destination_lat: dest.destinationLat ?? null,
        destination_lon: dest.destinationLon ?? null,
        distance_source: dest.distanceSource ?? null,
        cargo_classification: dest.cargoClassification || null,
        container_type: dest.containerType || null,
        weight_in_tons: dest.weightInTons || null,
      }),
    }).then((d) => convert(d, toCustomerDestination)),
  updateDestination: (customerId: string, destId: string, dest: CustomerDestination) =>
    req<B>(`/customers/${customerId}/destinations/${destId}`, {
      method: "PUT",
      body: JSON.stringify({
        destination_state: dest.destinationState,
        destination_address: dest.destinationAddress,
        origin_state: dest.originState || null,
        origin_address: dest.originAddress || null,
        approx_distance_km: dest.approxDistanceKm || null,
        origin_lat: dest.originLat ?? null,
        origin_lon: dest.originLon ?? null,
        destination_lat: dest.destinationLat ?? null,
        destination_lon: dest.destinationLon ?? null,
        distance_source: dest.distanceSource ?? null,
        cargo_classification: dest.cargoClassification || null,
        container_type: dest.containerType || null,
        weight_in_tons: dest.weightInTons || null,
      }),
    }).then((d) => convert(d, toCustomerDestination)),
  deleteDestination: (customerId: string, destId: string) =>
    req<void>(`/customers/${customerId}/destinations/${destId}`, { method: "DELETE" }),

  listPricing: (customerId: string) =>
    req<B[]>(`/customers/${customerId}/pricing`).then((d) => mapList(d, toCustomerPricing)),
  createPricing: (customerId: string, pricing: CustomerPricing) =>
    req<B>(`/customers/${customerId}/pricing`, {
      method: "POST",
      body: JSON.stringify({
        customer_destination_id: pricing.customerDestinationId ? parseInt(pricing.customerDestinationId) : null,
        rate: parseFloat(pricing.rate) || 0, status: pricing.status,
        commission_amount: pricing.commissionAmount ? parseFloat(pricing.commissionAmount) : null,
        remarks: (pricing.remarks ?? "").trim() || null,
      }),
    }).then((d) => convert(d, toCustomerPricing)),
  updatePricing: (customerId: string, priceId: string, pricing: CustomerPricing) =>
    req<B>(`/customers/${customerId}/pricing/${priceId}`, {
      method: "PUT",
      body: JSON.stringify({
        customer_destination_id: pricing.customerDestinationId ? parseInt(pricing.customerDestinationId) : null,
        rate: parseFloat(pricing.rate) || 0, status: pricing.status,
        commission_amount: pricing.commissionAmount ? parseFloat(pricing.commissionAmount) : null,
        remarks: (pricing.remarks ?? "").trim() || null,
      }),
    }).then((d) => convert(d, toCustomerPricing)),
  deletePricing: (customerId: string, priceId: string) =>
    req<void>(`/customers/${customerId}/pricing/${priceId}`, { method: "DELETE" }),

  listFinalPricing: (customerId: string) =>
    req<B[]>(`/customers/${customerId}/final-pricing`).then((d) => mapList(d, toFinalCustomerPricing)),
  // source: where the change was made, for the Edit History ("Verify Trip TRP-2624"); default "Our Customers".
  createFinalPricing: (customerId: string, data: { customerDestinationId: string; customerDestination: string; actualHireAmount: string | null; accountsHireAmount: string | null }, source?: string) =>
    req<B>(`/customers/${customerId}/final-pricing${source ? `?source=${encodeURIComponent(source)}` : ""}`, {
      method: "POST",
      body: JSON.stringify({
        customer_destination_id: parseInt(data.customerDestinationId),
        customer_destination: data.customerDestination,
        actual_hire_amount: data.actualHireAmount ? parseFloat(data.actualHireAmount) : null,
        accounts_hire_amount: data.accountsHireAmount ? parseFloat(data.accountsHireAmount) : null,
      }),
    }).then((d) => convert(d, toFinalCustomerPricing)),
  updateFinalPricing: (customerId: string, pricingId: string, data: { actualHireAmount: string | null; accountsHireAmount: string | null; clientVersion?: number; customerDestinationId?: string }, source?: string) =>
    req<B>(`/customers/${customerId}/final-pricing/${pricingId}${source ? `?source=${encodeURIComponent(source)}` : ""}`, {
      method: "PUT",
      body: JSON.stringify({
        actual_hire_amount: data.actualHireAmount ? parseFloat(data.actualHireAmount) : null,
        accounts_hire_amount: data.accountsHireAmount ? parseFloat(data.accountsHireAmount) : null,
        client_version: data.clientVersion,
        // Only sent when resolving a legacy unlinked row (see
        // FinalCustomerPricingFormDialog's "Confirm Route" flow) — omitted
        // otherwise so a normal amount-only edit never touches the link.
        ...(data.customerDestinationId ? { customer_destination_id: parseInt(data.customerDestinationId) } : {}),
      }),
    }).then((d) => convert(d, toFinalCustomerPricing)),
  deleteFinalPricing: (customerId: string, pricingId: string) =>
    req<void>(`/customers/${customerId}/final-pricing/${pricingId}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// Vendors API
// ---------------------------------------------------------------------------

export type VendorEditEventType = "Vendor Created" | "Vendor Edited" | "Vendor Deleted" | "Vendor Restored";

// One row in the page-wide "Edit History" log on Our Vendors — every
// Create/Edit/Delete/Restore ever logged, across every vendor. See
// VendorEditEventListOut on the backend.
export type VendorEditEventRow = {
  id: number;
  vendorDbId: string;
  vendorName: string;
  event: VendorEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const vendorsApi = {
  list: () => req<B[]>("/vendors").then((d) => mapList(d, toVendor)),
  /** Our Vendors → View Record: every maintenance job this vendor did. */
  maintenanceRecords: (vendorId: string, from?: string, to?: string): Promise<MaintenanceRecord[]> => {
    const qs = new URLSearchParams();
    if (from) qs.set("from_date", from);
    if (to) qs.set("to_date", to);
    const q = qs.toString();
    return rawReq<B[]>(`/vendors/${vendorId}/maintenance-records${q ? `?${q}` : ""}`).then((d) => mapList(d, toMaintenanceRecord));
  },
  /** Our Vendors → View Record → Tyre Retreads. */
  retreads: (vendorId: string, from?: string, to?: string): Promise<VendorRetread[]> => {
    const qs = new URLSearchParams();
    if (from) qs.set("from_date", from);
    if (to) qs.set("to_date", to);
    const q = qs.toString();
    return rawReq<B[]>(`/vendors/${vendorId}/retreads${q ? `?${q}` : ""}`).then((d) => d.map((r) => ({
      id: String(r.id), tyreId: String(r.tyre_id), tyreNumber: r.tyre_number ?? "", brand: r.brand ?? "",
      tyreSize: r.tyre_size ?? "", tyreType: r.tyre_type ?? "", date: String(r.date ?? ""),
      retreadCost: Number(r.retread_cost ?? 0), expectedRange: r.expected_range ?? null, retreadCount: r.retread_count ?? null,
      invoiceNumber: r.invoice_number ?? null, invoiceDate: r.invoice_date ?? null,
      proofFileName: r.proof_file_name ?? null, proofSizeBytes: r.proof_size_bytes ?? null, actorName: r.actor_name ?? "",
    })));
  },
  create: (vendor: Vendor) =>
    req<B>("/vendors", { method: "POST", body: JSON.stringify(fromVendor(vendor)) }).then((d) => convert(d, toVendor)),
  update: (dbId: string, vendor: Vendor) =>
    req<B>(`/vendors/${dbId}`, { method: "PUT", body: JSON.stringify(fromVendor(vendor)) }).then((d) => convert(d, toVendor)),
  delete: (dbId: string) => req<void>(`/vendors/${dbId}`, { method: "DELETE" }),
  restore: (dbId: string) => req<B>(`/vendors/${dbId}/restore`, { method: "POST" }).then((d) => convert(d, toVendor)),
  removePermanent: (dbId: string) => req<void>(`/vendors/${dbId}/permanent`, { method: "DELETE" }),
  listDeletedIds: () => req<number[]>("/vendors/deleted-ids"),
  // Page-wide "Edit History" log on Our Vendors — every Create/Edit/Delete/
  // Restore across every vendor, enriched with name for search.
  listEditEvents: (): Promise<VendorEditEventRow[]> =>
    req<B[]>(`/vendors/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        vendorDbId: String(r.vendor_id ?? ""),
        vendorName: String(r.vendor_name ?? ""),
        event: String(r.event) as VendorEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

function toVendorCategory(b: B): VendorCategory {
  return {
    id: String(b.id ?? ""),
    name: b.name ?? "",
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

/** Maintenance Hub: a job from Create Maintenance Record (Assign Maintenance). */
export type MaintenanceJobLine = {
  /** The record's own type, or an additional repair's own (added at close). */
  repair_type: string; maintenance_type: string; quoted_cost: number | null; maintenance_location: string;
  /** Close Maintenance: */
  actual_cost: number | null; not_done: boolean; added_at_close: boolean; over_reason: string;
  /** Missed out at close, added with the bill (also added_at_close). */
  added_at_bill: boolean;
  invoice_number: string; invoice_date: string | null;
  /** Enter Bill Details: the day the bill reached us. */
  bill_received_date: string | null;
  maintenance_by_type: "Vendor" | "Individual" | null; vendor_id: number | null; maintenance_by: string;
};
export type MaintenanceJob = {
  id: number; code: string; status: string;
  truck_id: number; truck_code: string | null; registration_number: string | null;
  record_date: string; start_date: string | null; odometer: number; maintenance_type: string; repair_type: string;
  compliant: string; remarks: string; remind_at_odometer: number | null;
  lines: MaintenanceJobLine[]; quoted_total: number | null; costs_missing: number;
  created_by: string | null; created_at: string | null; updated_by: string | null;
  started_at: string | null; started_by: string | null;
  /** Active Maintenance's daily notes: today's (or null), earlier days still without one, how many written. */
  today_note: string | null; missing_days: string[]; note_count: number;
  /** Close Maintenance (→ Resolved): end details, who closed it, the Maintenance Approvals request. */
  end_date: string | null; end_odometer: number | null; closing_remark: string;
  closed_by: string | null; closed_at: string | null;
  request_id: number | null; request_status: string | null; actual_total: number | null;
  /** Send for Approval (View Maintenance Record): who sent it, and why Approvals rejected it. */
  reject_reason: string; sent_by: string | null; sent_at: string | null; proof_count: number;
  /** Closed, but the bill (actual costs) isn't entered yet (Resolved Work, listed first). */
  bill_pending: boolean; bill_by: string | null; bill_at: string | null;
  /** Reopened after a rejection (back to Active). */
  reopened_by: string | null; reopened_at: string | null;
};
/** Proof of Payment kept on a Maintenance Hub record until it's sent for approval. */
export type MaintenanceJobProof = {
  id: number; kind: "image" | "pdf"; file_name: string; size_bytes: number;
  uploaded_by_name: string | null; created_at: string | null;
};
export type MaintenanceJobCloseIn = {
  end_date: string; end_odometer: number; closing_remark: string;
  /** Close (2026-12-09 split): what was done. The costs come with Enter Bill. */
  lines: {
    repair_type: string; not_done: boolean; added_at_close: boolean;
    /** Additional repairs only: the Maintenance Type it's under, and what's known at close. */
    maintenance_type: string | null;
    quoted_cost?: string; maintenance_location?: string; maintenance_by_type?: string | null;
    vendor_id?: number | null; maintenance_by?: string;
  }[];
};
/** Resolved Maintenance → Enter Bill Details: each done repair's actual cost and invoice. */
export type MaintenanceJobBillIn = {
  lines: {
    repair_type: string; actual_cost: string; over_reason: string;
    /** A repair missed out at close, added with the bill, and its Maintenance Type. */
    added_at_bill?: boolean; maintenance_type?: string | null;
    /** Additional repairs only: their quote, if one was given. */
    quoted_cost: string | null;
    maintenance_location: string; maintenance_by_type: string | null; vendor_id: number | null; maintenance_by: string;
    invoice_number: string; invoice_date: string | null; bill_received_date: string | null;
  }[];
};
export type MaintenanceJobLog = {
  id: number; log_date: string; note: string; late: boolean;
  written_by: string | null; written_at: string | null; edited_by: string | null; edited_at: string | null;
};
export type MaintenanceJobIn = {
  truck_id: number; odometer: number; maintenance_type: string; repair_type: string;
  compliant: string; remarks: string; remind_at_odometer: number | null;
  /** Maintenance Record Date (ISO). Left out: today for a new record, kept on an edit. */
  record_date?: string;
  lines: { repair_type: string; quoted_cost: string; maintenance_location: string;
    maintenance_by_type: string | null; vendor_id: number | null; maintenance_by: string }[];
};
/** Connect → Document Movement (backend routers/document_movements.py). */
export type DocumentMovementStatus = "sent" | "received" | "returning" | "returned" | "kept";
export type DocumentMovement = {
  id: number; code: string;
  items: { name: string; doc_number: string }[];
  reason: string; truck_id: number | null; truck_reg: string | null;
  sender_id: number | null; sender_name: string; receiver_id: number; receiver_name: string;
  sent_date: string; needs_return: boolean; expected_return: string | null;
  status: DocumentMovementStatus; status_label: string;
  /** Not back by the promised date. */
  late: boolean;
  received_at: string | null; handed_back_at: string | null; hand_back_note: string | null;
  returned_at: string | null; returned_by_name: string | null; created_at: string | null;
  can_edit: boolean; can_receive: boolean; can_hand_back: boolean; can_confirm_return: boolean;
};
/** In the bell: what this person needs to do on it. */
export type DocumentMovementAction = DocumentMovement & { action: "receive" | "confirm_return" | "late" };
export type DocumentMovementIn = {
  items: { name: string; doc_number: string }[];
  reason: string; receiver_id: number; truck_id: number | null;
  sent_date: string; needs_return: boolean; expected_return: string | null;
};
export type DocumentMovementOptions = {
  document_names: string[];
  people: { id: number; name: string; role: string }[];
  trucks: { id: number; registration: string }[];
};
export const documentMovementsApi = {
  list: () => rawReq<DocumentMovement[]>("/document-movements"),
  /** Edit History (Admin): every action on every movement, newest first. */
  editHistory: () => rawReq<HubEditEvent[]>("/document-movements/edit-history"),
  options: () => rawReq<DocumentMovementOptions>("/document-movements/options"),
  myActions: () => rawReq<DocumentMovementAction[]>("/document-movements/my-actions"),
  create: (body: DocumentMovementIn) =>
    req<DocumentMovement>("/document-movements", { method: "POST", body: JSON.stringify(body) }),
  update: (id: number, body: DocumentMovementIn) =>
    req<DocumentMovement>(`/document-movements/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  remove: (id: number) => req<{ ok: boolean }>(`/document-movements/${id}`, { method: "DELETE" }),
  /** The receiver: "I've got it". */
  receive: (id: number) => req<DocumentMovement>(`/document-movements/${id}/receive`, { method: "PUT" }),
  /** The receiver gives them back. */
  handBack: (id: number, note: string) =>
    req<DocumentMovement>(`/document-movements/${id}/hand-back`, { method: "PUT", body: JSON.stringify({ note }) }),
  /** The sender has them back. */
  confirmReturn: (id: number) => req<DocumentMovement>(`/document-movements/${id}/confirm-return`, { method: "PUT" }),
};

/** Maintenance Hub → Edit History: one action on a page (backend maintenance_hub_history.py). */
export type HubEditEvent = {
  id: number; record: string | null; truck: string | null; event: string;
  /** What changed, one change per line. */
  details: string; actor_name: string; actor_role: string; created_at: string | null;
};
export type HubPage = "assign" | "active" | "resolved" | "in-trip";

export const maintenanceJobsApi = {
  /** Maintenance Hub → a page's Edit History (Admin), newest first. */
  editHistory: (page: HubPage) => rawReq<HubEditEvent[]>(`/maintenance-jobs/edit-history?page=${page}`),
  list: (status?: string) => req<MaintenanceJob[]>(`/maintenance-jobs${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  create: (body: MaintenanceJobIn) => req<MaintenanceJob>("/maintenance-jobs", { method: "POST", body: JSON.stringify(body) }),
  update: (id: number, body: MaintenanceJobIn) =>
    req<MaintenanceJob>(`/maintenance-jobs/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  /** Mark as Started: Assigned → Active (moves to Active Maintenance). */
  start: (id: number) => req<MaintenanceJob>(`/maintenance-jobs/${id}/start`, { method: "PUT" }),
  /** Close Maintenance: actual costs → Resolved (not sent for approval yet). */
  close: (id: number, body: MaintenanceJobCloseIn) =>
    req<MaintenanceJob>(`/maintenance-jobs/${id}/close`, { method: "POST", body: JSON.stringify(body) }),
  /** Resolved → Rejected → Reopen: back to Active Maintenance to fix the work part. */
  reopen: (id: number) => req<MaintenanceJob>(`/maintenance-jobs/${id}/reopen`, { method: "POST" }),
  enterBill: (id: number, body: MaintenanceJobBillIn) =>
    req<MaintenanceJob>(`/maintenance-jobs/${id}/bill`, { method: "POST", body: JSON.stringify(body) }),
  /** View Maintenance Record → Send for Approval: → Maintenance Approvals (again, if it was rejected). */
  sendForApproval: (id: number) =>
    req<MaintenanceJob & { reminder_dropped?: boolean }>(`/maintenance-jobs/${id}/send-for-approval`, { method: "POST" }),
  proofs: (id: number) => req<MaintenanceJobProof[]>(`/maintenance-jobs/${id}/proofs`),
  /** Maintenance Approvals: the Maintenance Hub record a request came from. */
  forRequest: (requestId: string | number) => req<MaintenanceJob>(`/maintenance-jobs/by-request/${requestId}`),
  /** Maintenance History → View Record: the Hub record a truck record came from. */
  forRecord: (recordId: string | number) => req<MaintenanceJob>(`/maintenance-jobs/by-record/${recordId}`),
  removeProof: (id: number, proofId: number) => req<void>(`/maintenance-jobs/${id}/proofs/${proofId}`, { method: "DELETE" }),
  uploadProof: async (id: number, file: File): Promise<MaintenanceJobProof> => {
    const form = new FormData();
    form.append("file", file, file.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/maintenance-jobs/${id}/proofs`, { method: "POST", headers: authHeaders(), body: form });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Upload failed: HTTP ${res.status}`));
    return (await res.json()) as MaintenanceJobProof;
  },
  fetchProofBlob: async (id: number, proofId: number): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/maintenance-jobs/${id}/proofs/${proofId}`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the file: HTTP ${res.status}`));
    return res.blob();
  },
  /** Active Maintenance's daily notes (one per day, Sundays too). */
  logs: (id: number) => req<{ logs: MaintenanceJobLog[]; missing_days: string[] }>(`/maintenance-jobs/${id}/logs`),
  addLog: (id: number, logDate: string, note: string) =>
    req<MaintenanceJobLog>(`/maintenance-jobs/${id}/logs`, { method: "POST", body: JSON.stringify({ log_date: logDate, note }) }),
  editLog: (id: number, logId: number, note: string) =>
    req<MaintenanceJobLog>(`/maintenance-jobs/${id}/logs/${logId}`, { method: "PUT", body: JSON.stringify({ note }) }),
  /** Marks it deleted (kept in the database; its Record ID is never reused). */
  remove: (id: number) => req<void>(`/maintenance-jobs/${id}`, { method: "DELETE" }),
};

/** Shared "remembered" drop-down lists (Maintenance Location…), newest first. */
export type RememberedEntry = { id: number; value: string };
export const rememberedApi = {
  list: (name: string) => req<RememberedEntry[]>(`/remembered/${name}`),
  add: (name: string, values: string[]) =>
    req<RememberedEntry[]>(`/remembered/${name}`, { method: "POST", body: JSON.stringify({ values }) }),
  remove: (name: string, id: number) => req<void>(`/remembered/${name}/${id}`, { method: "DELETE" }),
};

export const vendorCategoriesApi = {
  list: () => req<B[]>("/vendor-categories").then((d) => mapList(d, toVendorCategory)),
  create: (name: string) =>
    req<B>("/vendor-categories", { method: "POST", body: JSON.stringify({ name }) }).then((d) => convert(d, toVendorCategory)),
  delete: (id: string) => req<void>(`/vendor-categories/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// Trips API
// ---------------------------------------------------------------------------

export type RecheckEventType = "Flagged" | "Returned for Review" | "Verified" | "Verification Undone" | "Flagged for Re-Verification";

export type TripRecheckEvent = {
  id: number;
  event: RecheckEventType;
  remark: string | null;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

// One row in the page-wide "Recheck History" log on Audit Flagged Trips — see
// TripRecheckEventListOut on the backend. Unlike TripRecheckEvent above (one
// trip's own history), this is enriched with trip identity so it's
// searchable across every trip that's ever been flagged.
export type TripRecheckEventRow = {
  id: number;
  tripDbId: string;
  tripIdStr: string;
  driverName: string | null;
  vehicleId: string | null;
  truckRegistration: string | null;
  origin: string | null;
  destination: string | null;
  event: RecheckEventType;
  remark: string | null;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type TripEditEventType =
  | "Booking Created" | "Booking Edited" | "Trip Sheet Saved" | "Trip Updated"
  | "Trip Closed" | "Verification Confirmed" | "Verification Rejected"
  | "Trip Deleted" | "Trip Restored"
  // Sheet Collection / Reconciliation steps
  | "Sheet Delivered" | "Sheet Delivery Undone" | "Sheet Received" | "Sheet Rejected" | "Sheet Not Received"
  | "Sheet Reported Missing" | "Advance Checked" | "LR Saved" | "Resubmitted for Verification" | "Trip Returned";

// One row in the page-wide "Edit History" log on the Trip History page —
// who edited the Booking Sheet/Trip Sheet/Closure/Verification on a trip and
// when. See TripEditEventListOut on the backend.
export type TripEditEventRow = {
  id: number;
  tripDbId: string;
  tripIdStr: string;
  driverName: string | null;
  origin: string | null;
  destination: string | null;
  event: TripEditEventType;
  actorName: string;
  actorRole: string | null;
  /** Why, when the save needed a reason (e.g. Admin saving a sheet over a skipped trip). */
  remark: string | null;
  createdAt: string;
};

// One row on the "Audit Verified Trips" page — see AuditVerifiedTripOut on the
// backend. tripDbId is the internal numeric Trip.id (as a string, matching
// this file's `_dbId`/dbId convention elsewhere), tripId is the human TRP-xxxx.
export type AuditVerifiedTrip = {
  tripDbId: string;
  tripId: string;
  driverName: string | null;
  origin: string | null;
  destination: string | null;
  scheduledDate: string | null;
  verifiedBy: string;
  verifiedRole: string | null;
  verifiedAt: string;
  verifiedRemark: string | null;
  wasDisputed: boolean;
};

// One row on the "Pending Audit" page — verified by Accounts, not yet verified
// or flagged by the Auditor.
export type PendingAuditTrip = {
  tripDbId: string;
  tripId: string;
  driverName: string | null;
  vehicleId: string | null;
  truckRegistration: string | null;
  origin: string | null;
  destination: string | null;
  scheduledDate: string | null;
};

const BULK_CHUNK = 200;

async function bulkByTripId<T>(dbIds: string[], path: string, convert: (b: B) => T): Promise<Map<string, T>> {
  const ids = Array.from(new Set(dbIds));
  const out = new Map<string, T>();
  for (let i = 0; i < ids.length; i += BULK_CHUNK) {
    const chunk = ids.slice(i, i + BULK_CHUNK);
    const rows = await req<B[]>(`${path}?ids=${chunk.join(",")}`);
    for (const r of rows) out.set(String(r.trip_id), convert(r));
  }
  return out;
}

/** A trip a Return Trip may come back after. replacesCode: the Outstation trip
 *  booked after it as "no Return Trip" (attaching replaces that answer);
 *  adminOnly: its sheet is in, so only Admin may; warning: the dates don't fit. */
export type ReturnOption = {
  tripDbId: string; tripCode: string; category: string; origin: string; destination: string;
  approxKm: number | null; date: string; replacesCode: string | null; sheetIn: boolean;
  adminOnly: boolean; warning: string | null; suggested: boolean;
  /** A Return Load: its journey's Outstation trip and where that started; journeyOpen -
   *  it ended away from there with nothing after it (the next trip must close it). */
  journeyHead: string | null; journeyBase: string | null; journeyOpen: boolean;
};

function toReturnOption(b: B): ReturnOption {
  const rep = b.replaces as B | null | undefined;
  return {
    tripDbId: String(b.trip_db_id), tripCode: String(b.trip_code), category: String(b.category ?? ""),
    origin: String(b.origin ?? ""), destination: String(b.destination ?? ""),
    approxKm: b.approx_km != null ? Number(b.approx_km) : null, date: String(b.date ?? ""),
    replacesCode: rep ? String(rep.trip_code) : null, sheetIn: Boolean(b.sheet_in), adminOnly: Boolean(b.admin_only),
    warning: b.warning ? String(b.warning) : null, suggested: Boolean(b.suggested),
    journeyHead: b.journey_head ? String(b.journey_head) : null, journeyBase: b.journey_base ? String(b.journey_base) : null,
    journeyOpen: Boolean(b.journey_open),
  };
}

/** Reports Center → Trip Overview Report (Admin). rawReq: reads only. */
export const tripOverviewApi = {
  search: (q: string) => rawReq<TripOverviewHit[]>(`/exports/trip-overview/search?q=${encodeURIComponent(q)}`),
  get: (trip: string, apiKm = true) =>
    rawReq<TripOverview>(`/exports/trip-overview?trip=${encodeURIComponent(trip)}&api_km=${apiKm}`),
};

/** Journey Overview Report (Admin): a whole journey by any of its trips. rawReq: reads only. */
export const journeyOverviewApi = {
  search: (q: string) => rawReq<JourneyOverviewHit[]>(`/exports/journey-overview/search?q=${encodeURIComponent(q)}`),
  get: (trip: string) => rawReq<JourneyOverview>(`/exports/journey-overview?trip=${encodeURIComponent(trip)}`),
};

/** A photo the driver sent from the app (odometer, Trip Sheet), as a blob for FileViewer. */
async function tripPhoto(path: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { headers: authHeaders() });
  } catch {
    throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
  }
  if (res.status === 401) {
    handleUnauthorized();
    throw new Error("Session expired. Please log in again.");
  }
  if (!res.ok) throw new Error(await extractDetail(res, `Could not open the photo: HTTP ${res.status}`));
  return res.blob();
}

export type TripPricingCheck = {
  oneOff: boolean;
  newWithinDays?: number;
  customerName?: string | null;
  customerNew?: boolean;
  customerAddedOn?: string | null;
  routeLinked?: boolean;
  routeName?: string | null;
  routeNew?: boolean;
  routeAddedOn?: string | null;
  firstTripOnRoute?: boolean;
  /** null: no linked route and no price found by its name. */
  hasFinalPricing?: boolean | null;
};

/** The three kinds of trip paper Snap To Fill takes. */
export type TripPaperKind = "sheet" | "diesel" | "other";
/** A photo of one of a trip's papers, saved with the trip (Snap To Fill). */
export type PaperCorners = [number, number][];
export type TripPaper = {
  id: number; kind: TripPaperKind; size: number; takenBy: string | null; takenAt: string | null;
  /** The full picture it was cut from is kept (until the trip is verified), and where it was cut. */
  hasOriginal: boolean; corners: PaperCorners | null;
  editedBy: string | null; editedAt: string | null;
};
type B_TripPaper = {
  id: number; kind: TripPaperKind; size: number; taken_by: string | null; taken_at: string | null;
  has_original?: boolean; corners?: PaperCorners | null; edited_by?: string | null; edited_at?: string | null;
};
const toTripPaper = (b: B_TripPaper): TripPaper => ({
  id: b.id, kind: b.kind, size: b.size, takenBy: b.taken_by, takenAt: b.taken_at,
  hasOriginal: !!b.has_original, corners: b.corners ?? null, editedBy: b.edited_by ?? null, editedAt: b.edited_at ?? null,
});
/** A cut photo's full picture, and where in it the cut is (0..1): sent along so the cut can be changed later. */
export type PaperSource = { original: Blob; corners: PaperCorners };
/** The form fields for a paper photo, shared with the phone's page (lib/snap-phone.ts). */
export function paperForm(photo: Blob, kind: TripPaperKind, source?: PaperSource): FormData {
  const form = new FormData();
  form.append("file", photo, "trip-paper.jpg");
  form.append("kind", kind);
  if (source) {
    form.append("original", source.original, "original.jpg");
    form.append("corners", JSON.stringify(source.corners));
  }
  return form;
}

/** Uploads one trip paper. Not through req(): a photo isn't a change to the
 *  trip's figures, so the trip caches stay. */
function uploadTripPaper(dbId: string, photo: Blob, kind: TripPaperKind, source?: PaperSource): Promise<TripPaper> {
  return sendPaper(`/trips/${dbId}/papers`, "POST", paperForm(photo, kind, source));
}

/** Edit: the photo cut again by hand; corners are where, in its original. */
function recutTripPaper(dbId: string, paperId: number, photo: Blob, corners: PaperCorners): Promise<TripPaper> {
  const form = new FormData();
  form.append("file", photo, "trip-paper.jpg");
  form.append("corners", JSON.stringify(corners));
  return sendPaper(`/trips/${dbId}/papers/${paperId}/image`, "PUT", form);
}

async function sendPaper(path: string, method: string, form: FormData): Promise<TripPaper> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { method, headers: authHeaders(), body: form });
  } catch {
    throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
  }
  if (res.status === 401) {
    handleUnauthorized();
    throw new Error("Session expired. Please log in again.");
  }
  if (!res.ok) throw new Error(await extractDetail(res, `Could not save the photo: HTTP ${res.status}`));
  return toTripPaper(await res.json());
}

export const tripsApi = {
  list: (status?: string, opts?: { hasClosure?: boolean }) => {
    const qs = new URLSearchParams();
    if (status) qs.set("status", status);
    if (opts?.hasClosure !== undefined) qs.set("has_closure", String(opts.hasClosure));
    const q = qs.toString();
    return req<B[]>(`/trips${q ? `?${q}` : ""}`).then((d) => mapList(d, toTrip));
  },
  get: (dbId: string) => req<B>(`/trips/${dbId}`).then((d) => convert(d, toTrip)),
  /** Assign Trip, the picked truck's card: its latest trip - from, to, driver, km (or null). */
  lastTrip: (vehicleId: string, tripDbId?: string) => {
    const qs = new URLSearchParams({ vehicle_id: vehicleId });
    if (tripDbId && /^\d+$/.test(tripDbId)) qs.set("trip_id", tripDbId);
    return req<{
      trip_db_id: number; trip_code: string; category: string | null; date: string;
      origin: string | null; destination: string | null; driver_name: string | null;
      /** Approx KM as shown: an Export trip's round trip. */
      approx_km: number | null; round_trip: boolean; km_from: string | null;
      sheet_km: number | null; after_trip: string | null; status: string | null;
    } | null>(`/trips/last-trip?${qs}`);
  },
  /** Assign Trip, a Return Trip: the truck's last trip it may come back after (or null). */
  returnCandidate: (vehicleId: string, opts?: { tripDbId?: string; scheduledDate?: string }) => {
    const qs = new URLSearchParams({ vehicle_id: vehicleId });
    if (opts?.tripDbId && /^\d+$/.test(opts.tripDbId)) qs.set("trip_id", opts.tripDbId);
    if (opts?.scheduledDate) qs.set("scheduled_date", opts.scheduledDate);
    return req<B | null>(`/trips/return-candidate?${qs}`).then((b) => b ? toReturnOption(b) : null);
  },
  /** Assign Trip, a Return Trip: the truck's recent trips it may come back after (newest first). */
  returnOptions: (vehicleId: string, opts?: { tripDbId?: string; scheduledDate?: string }) => {
    const qs = new URLSearchParams({ vehicle_id: vehicleId });
    if (opts?.tripDbId && /^\d+$/.test(opts.tripDbId)) qs.set("trip_id", opts.tripDbId);
    if (opts?.scheduledDate) qs.set("scheduled_date", opts.scheduledDate);
    return req<B[]>(`/trips/return-options?${qs}`).then((rows) => mapList(rows ?? [], toReturnOption));
  },
  /** Before detaching / cancelling / deleting: what it would break in a journey (or null). */
  /** Close Trip's duplicate warning: other active trips with any of these container numbers. */
  containerInUse: (numbers: string[], excludeDbId?: string) => {
    const qs = new URLSearchParams({ numbers: numbers.join(",") });
    if (excludeDbId) qs.set("exclude", excludeDbId);
    return req<{ tripId: string; bookingReferenceNo: string | null; containers: string[] }[]>(`/trips/container-in-use?${qs}`);
  },
  /** Verify Trip's alert: new customer / new route (30 days) / no Final Customer Pricing on this customer's route. */
  pricingCheck: (dbId: string) => req<TripPricingCheck>(`/trips/${dbId}/pricing-check`),
  journeyImpact: (dbId: string) => req<{ message: string | null }>(`/trips/${dbId}/journey-impact`),
  /** Trip Sheet: the trips linked after this one (its Return Trips, or the next Outstation trip). */
  linked: (dbId: string) =>
    req<{
      after: { trip_db_id: number; trip_code: string; category: string; origin: string | null; destination: string | null;
               empty_km_before: number | null; empty_km_source: string | null; has_sheet: boolean; approx_km: number | null }[];
      no_return_confirmed_by: string | null; no_return_confirmed_at: string | null;
      /** An Outstation trip: the km its sheet should cover (the whole journey). */
      planned: {
        km: number; text: string; return_trips: string[]; home_unknown?: boolean;
        /** The empty run that closes the journey: back to base, or to the next Outstation pickup. */
        home: { from: string; to: string; km: number | null; why: "home" | "next"; code: string | null } | null;
      } | null;
      /** A Return Trip: its journey's Outstation trip, and whether its km are on that sheet. */
      journey_head: { trip_db_id: number; trip_code: string; origin: string | null; destination: string | null;
                      has_sheet: boolean; planned: { km: number; text: string } | null } | null;
      km_on_head: boolean;
      /** A Return Trip in a journey: its planned km, and its share of the real journey km (P&L). */
      own_km: { empty_km: number; trip_km: number; home_km: number; planned_km: number;
                share_km: number | null; journey_km: number | null } | null;
      /** The journey was broken after this Outstation sheet was saved. */
      journey_changed: { saved_km: number; planned_km: number } | null;
    }>(`/trips/${dbId}/linked`),
  /** After an Outstation trip with no Return Trip: back to base, or both ways to a new pickup. */
  afterOutstationKm: (fromTripId: string, origin: string, routeId?: string | null, at?: { state?: string; lat?: string; lon?: string }) =>
    req<{
      case: "back" | "same" | "choose"; from_trip_code: string; start: string; drop: string; pickup: string;
      km?: number; back_km?: number; direct_km?: number; onward_km?: number; via_km?: number; sure: boolean;
    }>("/trips/after-outstation-km", {
      method: "POST",
      body: JSON.stringify({
        from_trip_id: parseInt(fromTripId), origin, customer_destination_id: routeId ? parseInt(routeId) : null,
        origin_state: at?.state || null,
        ...(at?.lat && at?.lon ? { origin_lat: parseFloat(at.lat), origin_lon: parseFloat(at.lon) } : {}),
      }),
    }),
  /** The empty run from that trip's drop to this pickup, measured on the map. */
  emptyRunKm: (fromTripId: string, origin: string, routeId?: string | null, at?: { state?: string; lat?: string; lon?: string }) =>
    req<{ km: number; sure: boolean; same: boolean; warnings: string[]; from: string; to: string; from_trip_code: string }>(
      "/trips/empty-run-km",
      {
        method: "POST",
        body: JSON.stringify({
          from_trip_id: parseInt(fromTripId), origin, customer_destination_id: routeId ? parseInt(routeId) : null,
          origin_state: at?.state || null,
          ...(at?.lat && at?.lon ? { origin_lat: parseFloat(at.lat), origin_lon: parseFloat(at.lon) } : {}),
        }),
      },
    ),
  create: (trip: Trip) =>
    req<B>("/trips", { method: "POST", body: JSON.stringify(fromTrip(trip)) }).then((d) => convert(d, toTrip)),
  // editContext tags the save for the Trip Edit History log — "BookingSheet"
  // when called from the booking-edit flow, so the log reads "Booking Edited"
  // instead of the generic fallback "Trip Updated".
  update: (dbId: string, trip: Trip, editContext?: "BookingSheet" | "TripSheet") =>
    req<B>(`/trips/${dbId}`, {
      method: "PUT",
      body: JSON.stringify({ ...fromTrip(trip), ...(editContext ? { edit_context: editContext } : {}) }),
    }).then((d) => convert(d, toTrip)),
  updateStatus: (dbId: string, status: Trip["status"]) =>
    req<B>(`/trips/${dbId}/status`, { method: "PATCH", body: JSON.stringify({ status }) }).then((d) => convert(d, toTrip)),
  cancel: (dbId: string) =>
    req<B>(`/trips/${dbId}/status`, { method: "PATCH", body: JSON.stringify({ status: "Cancelled" }) }).then((d) => convert(d, toTrip)),

  // Closure
  close: (dbId: string, data: TripClosureData) =>
    req<B>(`/trips/${dbId}/close`, { method: "POST", body: JSON.stringify(fromClosure(data)) }).then((d) => convert(d, toClosure)),
  getClosure: (dbId: string) =>
    req<B>(`/trips/${dbId}/closure`).then((d) => convert(d, toClosure)),

  // Sheet
  upsertSheet: (dbId: string, data: TripSheetData) =>
    req<B>(`/trips/${dbId}/sheet`, { method: "POST", body: JSON.stringify(fromSheet(data)) }).then((d) => convert(d, toSheet)),
  getSheet: (dbId: string) =>
    req<B | null>(`/trips/${dbId}/sheet`).then((b) => (b ? toSheet(b) : null)),
  /** The odometer the driver gave in the app when starting the trip (km and/or photo), or null. */
  driverStart: (dbId: string) =>
    req<{ km: number | null; has_photo: boolean; driver_name: string | null; taken_at: string | null; km_check: "low" | "high" | null; ref_km: number | null } | null>(`/trips/${dbId}/driver-start`),
  driverStartPhoto: (dbId: string): Promise<Blob> => tripPhoto(`/trips/${dbId}/driver-start/photo`),
  /** What the driver sent with Mark as Trip Completed: end km and/or odometer photo, and the Trip Sheet photo. */
  driverEnd: (dbId: string) =>
    req<{ km: number | null; has_photo: boolean; has_sheet: boolean; driver_name: string | null; taken_at: string | null; km_check: "low" | "high" | null; ref_km: number | null } | null>(`/trips/${dbId}/driver-end`),
  driverEndPhoto: (dbId: string): Promise<Blob> => tripPhoto(`/trips/${dbId}/driver-end/photo`),
  driverEndSheet: (dbId: string): Promise<Blob> => tripPhoto(`/trips/${dbId}/driver-end/sheet`),
  /** The trip's papers taken with Snap To Fill (Actual Trip Sheet, diesel and other bills), oldest first. */
  papers: (dbId: string) =>
    rawReq<B_TripPaper[]>(`/trips/${dbId}/papers`).then((rows) => rows.map(toTripPaper)),
  /** version: the photo's edited time, so an edited photo isn't shown from the browser's cache. */
  paper: (dbId: string, paperId: number, version?: string | null): Promise<Blob> =>
    tripPhoto(`/trips/${dbId}/papers/${paperId}${version ? `?v=${encodeURIComponent(version)}` : ""}`),
  paperOriginal: (dbId: string, paperId: number): Promise<Blob> => tripPhoto(`/trips/${dbId}/papers/${paperId}/original`),
  addPaper: uploadTripPaper,
  recutPaper: recutTripPaper,
  /** The trip's papers as one PDF, kept as its record; null while it has none. */
  record: (dbId: string) => rawReq<{ pages: number; size: number; made_by: string | null; made_at: string } | null>(`/trips/${dbId}/record`),
  recordPdf: (dbId: string): Promise<Blob> => tripPhoto(`/trips/${dbId}/record/pdf`),
  /** A phone as the Snap To Fill camera (2026-12-25): the QR code's link, for one trip. */
  phoneLink: (dbId: string) =>
    rawReq<{ id: number; code: string; expires_at: string }>("/snap/links", { method: "POST", body: JSON.stringify({ trip_id: Number(dbId) }) }),
  phoneLinkStatus: (linkId: number) =>
    rawReq<{ state: "waiting" | "connected" | "ended"; expires_at: string; added: number; papers: B_TripPaper[] }>(`/snap/links/${linkId}`)
      .then((s) => ({ ...s, papers: s.papers.map(toTripPaper) })),
  phoneLinkEnd: (linkId: number) => rawReq<{ ok: boolean }>(`/snap/links/${linkId}/end`, { method: "POST" }),
  setPaperKind: (dbId: string, paperId: number, kind: TripPaperKind) =>
    rawReq<B_TripPaper>(`/trips/${dbId}/papers/${paperId}`, { method: "PATCH", body: JSON.stringify({ kind }) }).then(toTripPaper),
  removePaper: (dbId: string, paperId: number) =>
    rawReq<void>(`/trips/${dbId}/papers/${paperId}`, { method: "DELETE" }),
  /** The driver's Update Expenses in the app, added up per expense (keys: port_pass, weight_sheet, mamol,
   *  traffic_rto, lift_on_off, crane_operator, parking, and Other Expenses: other_food, other_stay, other_personal). */
  driverExpenses: (dbId: string) =>
    req<{ totals: Record<string, number>; counts: Record<string, number>; total: number }>(`/trips/${dbId}/driver-expenses`),
  /** Start/End KM against the truck's trips before/after this one (new sheets
   *  and edits) — warnings only. rawReq: a check, not a change, so no cache is dropped. */
  /** lookupDistance: the sheet is open for editing, so Geoapify may work out the expected
   *  km when the trip and its route have none (credits). Leave it off everywhere else. */
  checkSheetKm: (dbId: string, v: {
    vehicleId: string; scheduledDate: string; startKm: string; endKm: string; lookupDistance?: boolean;
    /** The sheet's answer so far — the expected km is one way or both ways. */
    kmBasis?: string;
  }): Promise<SheetKmCheck> =>
    rawReq<B>(`/trips/${dbId}/sheet/km-check`, {
      method: "POST",
      body: JSON.stringify({
        vehicle_id: v.vehicleId || null, trip_scheduled_date: v.scheduledDate || null,
        start_km: v.startKm || null, end_km: v.endKm || null,
        lookup_distance: Boolean(v.lookupDistance),
        km_basis: v.kmBasis || null,
      }),
    }).then((b) => {
      const nb = (x: B | null): SheetKmNeighbour | null => x ? {
        tripCode: String(x.trip_code), date: (x.date as string | null) ?? null,
        startKm: Number(x.start_km ?? 0), endKm: Number(x.end_km ?? 0),
        origin: String(x.origin ?? ""), destination: String(x.destination ?? ""), approxKm: Number(x.approx_km ?? 0),
        endsAt: String(x.ends_at ?? x.destination ?? ""), roundTrip: Boolean(x.round_trip),
      } : null;
      return {
        warnings: ((b.warnings as B[]) ?? []).map((w) => ({ field: w.field as "start" | "end", message: String(w.message) })),
        previous: nb(b.previous as B | null),
        next: nb(b.next as B | null),
        highestOtherReading: (b.highest_other_reading as number | null) ?? null,
        odometerNote: (b.odometer_note as string | null) ?? null,
        missing: ((b.missing as B[]) ?? []).map((m) => ({ tripDbId: String(m.trip_db_id), tripCode: String(m.trip_code), date: String(m.date) })),
        linkedAfter: b.linked_after ? { code: String((b.linked_after as B).code),
          headCode: (b.linked_after as B).head_code ? String((b.linked_after as B).head_code) : null } : null,
        expected: b.expected ? {
          km: Number((b.expected as B).km), source: (b.expected as B).source as SheetKmExpected["source"],
          sure: (b.expected as B).sure !== false,
          detail: String((b.expected as B).detail ?? ""),
          oneWayKm: Number((b.expected as B).one_way_km ?? (b.expected as B).km),
          legs: (b.expected as B).legs != null ? Number((b.expected as B).legs) : null,
          pending: (b.expected as B).pending === true,
        } : null,
        nextTrip: b.next_trip ? {
          tripCode: String((b.next_trip as B).trip_code), category: String((b.next_trip as B).category ?? ""),
          date: String((b.next_trip as B).date ?? ""),
        } : null,
      };
    }),

  // Bulk — sheets/closures for many trips in one request (chunked) instead of
  // one request per trip. Keyed by trip id; trips with no sheet/closure are
  // simply absent from the map.
  getSheetsBulk: (dbIds: string[]) =>
    bulkByTripId(dbIds, "/trips/bulk/sheets", toSheet),
  getClosuresBulk: (dbIds: string[]) =>
    bulkByTripId(dbIds, "/trips/bulk/closures", toClosure),
  getInvoicesBulk: (dbIds: string[]) =>
    bulkByTripId(dbIds, "/trips/bulk/invoices", (b) => b as Record<string, unknown>),

  // Workflow
  /** inTripOk: the verifier ticked the trip's in-trip repairs; they're verified with the trip. */
  verify: (dbId: string, inTripOk = false) =>
    req<B>(`/trips/${dbId}/verify`, { method: "POST", body: JSON.stringify({ in_trip_ok: inTripOk }) }).then((d) => convert(d, toTrip)),
  waiveInvoice: (dbId: string, reason: string) =>
    req<B>(`/trips/${dbId}/waive-invoice`, { method: "POST", body: JSON.stringify({ reason }) }).then((d) => convert(d, toTrip)),
  flag: (dbId: string) => req<B>(`/trips/${dbId}/flag`, { method: "POST" }).then((d) => convert(d, toTrip)),
  rejectVerification: (dbId: string, reason: string) =>
    req<B>(`/trips/${dbId}/reject-verification`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    }).then((d) => convert(d, toTrip)),
  resubmitVerification: (dbId: string) =>
    req<B>(`/trips/${dbId}/resubmit-verification`, { method: "POST" }).then((d) => convert(d, toTrip)),
  invoice: (dbId: string, data: Record<string, unknown>) =>
    req<B>(`/trips/${dbId}/invoice`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }).then((d) => convert(d, toTrip)),
  // Trip Summary (P&L/Mileage) page — one page of rows plus totals aggregated
  // across every filtered trip, computed server-side so the page never needs
  // to fetch every trip's sheet just to show accurate page-wide totals.
  getPnlSummary: (params: { search?: string; dateFrom?: string; dateTo?: string; limit: number; offset: number }) => {
    const qs = new URLSearchParams();
    if (params.search) qs.set("search", params.search);
    if (params.dateFrom) qs.set("date_from", params.dateFrom);
    if (params.dateTo) qs.set("date_to", params.dateTo);
    qs.set("limit", String(params.limit));
    qs.set("offset", String(params.offset));
    return req<TripPnlSummaryData>(`/trips/pnl-summary?${qs.toString()}`);
  },
  getInvoice: (dbId: string) => req<Record<string, unknown>>(`/trips/${dbId}/invoice`),
  /** The Booking Reference No a new trip on this date gets (preview; settled on save). */
  nextBookingRef: (date: string) =>
    req<{ booking_reference_no: string }>(`/trips/next-booking-ref?date=${encodeURIComponent(date)}`),
  getNextInvoiceNo: (type: string) => req<{ invoice_no: string }>(`/trips/invoices/next-seq?invoice_type=${encodeURIComponent(type)}`),
  // Combined invoicing — one invoice number spans several trips for the same customer.
  invoiceCombined: (payload: Record<string, unknown>) =>
    req<B[]>(`/trips/invoice-combined`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then((arr) => mapList(arr, toTrip)),
  // Ids of every trip whose invoice shares this invoice_no — length > 1 means
  // it's a combined invoice; length 1 (or the lookup trip itself) is a normal one.
  getInvoiceGroup: (invoiceNo: string) =>
    req<number[]>(`/trips/invoice-group?invoice_no=${encodeURIComponent(invoiceNo)}`),
  getAutocompleteValues: () => req<{ origins: string[]; destinations: string[] }>("/trips/autocomplete-values"),
  listShippingLines: () => req<string[]>("/trips/shipping-lines"),
  listCargoReferences: () => req<string[]>("/trips/cargo-references"),
  remove: (dbId: string, reason: string) =>
    req<void>(`/trips/${dbId}`, { method: "DELETE", body: JSON.stringify({ reason }) }),
  restore: (dbId: string) => req<B>(`/trips/${dbId}/restore`, { method: "POST" }).then((d) => convert(d, toTrip)),
  removePermanent: (dbId: string) => req<void>(`/trips/${dbId}/permanent`, { method: "DELETE" }),
  listDeletedIds: () => req<number[]>("/trips/deleted-ids"),
  // Sends the desired state (not a toggle) so a repeated click or retry can't
  // flip a delivery back.
  collectSheet: (dbId: string, collected: boolean) =>
    req<B>(`/trips/${dbId}/collect-sheet`, { method: "POST", body: JSON.stringify({ collected }) }).then((d) => convert(d, toTrip)),
  receiveSheet: (dbId: string) =>
    req<B>(`/trips/${dbId}/receive-sheet`, { method: "POST" }).then((d) => convert(d, toTrip)),
  /** Reconciliation → Reject Sheet: back to Sheet Collection as Rejected, with the reason. */
  /** Trip Reconciliation → Reject & Return: closing removed, back to Completed Trips. */
  rejectReturn: (dbId: string, reason: string) =>
    req<B>(`/trips/${dbId}/reject-return`, { method: "POST", body: JSON.stringify({ reason }) }).then((d) => convert(d, toTrip)),
  rejectSheet: (dbId: string, reason: string) =>
    req<B>(`/trips/${dbId}/reject-sheet`, { method: "POST", body: JSON.stringify({ reason }) }).then((d) => convert(d, toTrip)),
  unmarkSheet: (dbId: string) =>
    req<B>(`/trips/${dbId}/unmark-sheet`, { method: "POST" }).then((d) => convert(d, toTrip)),
  flagSheetMissing: (dbId: string) =>
    req<B>(`/trips/${dbId}/flag-sheet-missing`, { method: "POST" }).then((d) => convert(d, toTrip)),
  // Auditor recheck workflow — see recheckReturned on the Trip type for the
  // state machine (Flag → blocked → Return for Review → unblocked → Verify).
  flagForRecheck: (dbId: string, remark: string) =>
    req<B>(`/trips/${dbId}/recheck-flag`, { method: "POST", body: JSON.stringify({ remark }) }).then((d) => convert(d, toTrip)),
  returnForReview: (dbId: string, remark = "") =>
    req<B>(`/trips/${dbId}/recheck-return`, { method: "POST", body: JSON.stringify({ remark }) }).then((d) => convert(d, toTrip)),
  verifyRecheck: (dbId: string, remark = "") =>
    req<B>(`/trips/${dbId}/recheck-verify`, { method: "POST", body: JSON.stringify({ remark }) }).then((d) => convert(d, toTrip)),
  undoVerification: (dbId: string, remark: string) =>
    req<B>(`/trips/${dbId}/recheck-undo-verify`, { method: "POST", body: JSON.stringify({ remark }) }).then((d) => convert(d, toTrip)),
  requestReverification: (dbId: string, remark: string) =>
    req<B>(`/trips/${dbId}/request-reverification`, { method: "POST", body: JSON.stringify({ remark }) }).then((d) => convert(d, toTrip)),
  getRecheckHistory: (dbId: string): Promise<TripRecheckEvent[]> =>
    req<B[]>(`/trips/${dbId}/recheck-history`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        event: String(r.event) as RecheckEventType,
        remark: (r.remark as string | null) ?? null,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  // Page-wide log for Audit Flagged Trips' "History" button — every recheck
  // event across every trip, enriched with trip identity for search.
  listRecheckEvents: (): Promise<TripRecheckEventRow[]> =>
    req<B[]>(`/trips/recheck-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        tripDbId: String(r.trip_id ?? ""),
        tripIdStr: String(r.trip_id_str ?? ""),
        driverName: (r.driver_name as string | null) ?? null,
        vehicleId: (r.vehicle_id as string | null) ?? null,
        truckRegistration: (r.truck_registration as string | null) ?? null,
        origin: (r.origin as string | null) ?? null,
        destination: (r.destination as string | null) ?? null,
        event: String(r.event) as RecheckEventType,
        remark: (r.remark as string | null) ?? null,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  // Page-wide "Edit History" log on the Trip History page — every Booking/
  // Trip Sheet/Closure/Verification save across every trip, enriched with
  // trip identity so it's searchable without opening each trip individually.
  listEditEvents: (): Promise<TripEditEventRow[]> =>
    req<B[]>(`/trips/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        tripDbId: String(r.trip_id ?? ""),
        tripIdStr: String(r.trip_id_str ?? ""),
        driverName: (r.driver_name as string | null) ?? null,
        origin: (r.origin as string | null) ?? null,
        destination: (r.destination as string | null) ?? null,
        event: String(r.event) as TripEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        remark: (r.remark as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  // Counterpart to Flagged Trips — trips whose most recent recheck event is
  // "Verified". See types.ts-style AuditVerifiedTrip below.
  listAuditVerified: (): Promise<AuditVerifiedTrip[]> =>
    req<B[]>(`/trips/audit-verified`).then((rows) =>
      rows.map((r) => ({
        tripDbId: String(r.trip_id ?? ""),
        tripId: String(r.trip_id_str ?? ""),
        driverName: (r.driver_name as string | null) ?? null,
        origin: (r.origin as string | null) ?? null,
        destination: (r.destination as string | null) ?? null,
        scheduledDate: (r.scheduled_date as string | null) ?? null,
        verifiedBy: String(r.verified_by ?? ""),
        verifiedRole: (r.verified_role as string | null) ?? null,
        verifiedAt: String(r.verified_at ?? ""),
        verifiedRemark: (r.verified_remark as string | null) ?? null,
        wasDisputed: Boolean(r.was_disputed ?? false),
      }))
    ),
  listPendingAudit: (): Promise<PendingAuditTrip[]> =>
    req<B[]>(`/trips/pending-audit`).then((rows) =>
      rows.map((r) => ({
        tripDbId: String(r.trip_id ?? ""),
        tripId: String(r.trip_id_str ?? ""),
        driverName: (r.driver_name as string | null) ?? null,
        vehicleId: (r.vehicle_id as string | null) ?? null,
        truckRegistration: (r.truck_registration as string | null) ?? null,
        origin: (r.origin as string | null) ?? null,
        destination: (r.destination as string | null) ?? null,
        scheduledDate: (r.scheduled_date as string | null) ?? null,
      }))
    ),
  verifyAdvance: (dbId: string, verified: boolean, remark: string, correctedAmount: number | null) =>
    req<B>(`/trips/${dbId}/verify-advance`, { method: "POST", body: JSON.stringify({ verified, remark, corrected_amount: correctedAmount }) }).then((d) => convert(d, toTrip)),
  saveLR: (dbId: string, data: Record<string, unknown>) =>
    req<{ ok: boolean; lr_saved_at: string }>(`/trips/${dbId}/lr`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }),
  getCustomerProfitability: (dateFrom?: string, dateTo?: string) => {
    const params = new URLSearchParams();
    if (dateFrom) params.set("date_from", dateFrom);
    if (dateTo) params.set("date_to", dateTo);
    const qs = params.toString();
    return req<CustomerProfitabilityData[]>(`/trips/customer-profitability${qs ? `?${qs}` : ""}`);
  },
  // Most profitable completed trips for one customer (+ optional route), with
  // the driver/truck that achieved each — powers the Assign Trip dialog's
  // customer insights panel.
  getCustomerTopProfitableTrips: (customerId: string, route?: string, limit = 500, routeId?: string | null) => {
    const params = new URLSearchParams({ customer_id: customerId, limit: String(limit) });
    if (route) params.set("route", route);
    if (routeId) params.set("route_id", routeId);
    return req<CustomerTopProfitableTrip[]>(`/trips/customer-profitability/top-trips?${params.toString()}`);
  },
  /** Customer Insights for one customer route — Final Profit (Advanced mode). */
  getRouteInsights: (customerId: string, routeId?: string | null, route?: string) => {
    const params = new URLSearchParams({ customer_id: customerId });
    if (routeId) params.set("route_id", routeId);
    if (route) params.set("route", route);
    return rawReq<RouteInsights>(`/trips/route-insights?${params.toString()}`);
  },
};

// ---------------------------------------------------------------------------
// Attendance API
// ---------------------------------------------------------------------------

export type DriverAttendanceEditEventType =
  | "Attendance Marked" | "Attendance Updated"
  | "Remark Added" | "Remark Edited" | "Remark Deleted";

export type DriverAttendanceEditEventRow = {
  id: number;
  driverId: string;
  driverName: string;
  date: string;
  event: DriverAttendanceEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type StaffAttendanceEditEventType = "Attendance Marked" | "Attendance Updated" | "Shift Closed" | "Shift Resumed";

export type StaffAttendanceEditEventRow = {
  id: number;
  staffId: number;
  staffName: string;
  date: string;
  event: StaffAttendanceEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type HolidayEditEventType = "Holiday Created" | "Holiday Updated" | "Holiday Deleted";

export type HolidayEditEventRow = {
  id: number;
  holidayDate: string;
  name: string;
  event: HolidayEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type LeaveRequestEditEventType = "Leave Requested" | "Leave Approved" | "Leave Rejected";

export type LeaveRequestEditEventRow = {
  id: number;
  applicantName: string;
  category: string;
  event: LeaveRequestEditEventType;
  actorName: string;
  createdAt: string;
};

export const attendanceApi = {
  getLatestDate: (category: "driver" | "staff") =>
    req<{ latest_date: string | null }>(`/attendance/latest-date?category=${category}`).then((d) => d.latest_date),
  listDrivers: (date?: string, driverId?: string, dateFrom?: string, dateTo?: string) => {
    const params = new URLSearchParams();
    if (date) params.set("date", date);
    if (driverId) params.set("driver_id", driverId);
    if (dateFrom) params.set("date_from", dateFrom);
    if (dateTo) params.set("date_to", dateTo);
    return req<B[]>(`/attendance/drivers?${params}`).then((d) => mapList(d, toDriverAttendance));
  },
  markDriver: (driverId: string, date: string, status: string, containerSpecification?: string, workshopAdvance?: number, checkInTime?: string) =>
    req<B>("/attendance/drivers", {
      method: "POST",
      body: JSON.stringify({ driver_id: driverId, date, status, container_specification: containerSpecification ?? null, workshop_advance: workshopAdvance ?? null, check_in_time: checkInTime ?? null, marked_at: new Date().toISOString() }),
    }).then((d) => convert(d, toDriverAttendance)),
  /** The selfie the driver sent from the app for this day (Proof column). */
  driverProofPhoto: (recordId: string): Promise<Blob> => tripPhoto(`/attendance/drivers/${recordId}/photo`),
  updateDriver: (recordId: string, status: string, containerSpecification?: string, workshopAdvance?: number, checkInTime?: string) =>
    req<B>(`/attendance/drivers/${recordId}`, {
      method: "PUT",
      body: JSON.stringify({ status, container_specification: containerSpecification ?? null, workshop_advance: workshopAdvance ?? null, check_in_time: checkInTime ?? null }),
    }).then((d) => convert(d, toDriverAttendance)),

  listDriverRemarks: (driverId?: string, date?: string, dateFrom?: string, dateTo?: string) => {
    const params = new URLSearchParams();
    if (driverId) params.set("driver_id", driverId);
    if (date) params.set("date", date);
    if (dateFrom) params.set("from", dateFrom);
    if (dateTo) params.set("to", dateTo);
    return req<B[]>(`/attendance/drivers/remarks?${params}`).then((d) =>
      d.map((b) => ({
        id: String(b.id),
        driverId: b.driver_id ?? "",
        date: b.date ?? "",
        remark: b.remark ?? "",
        isLateEntry: b.is_late_entry ?? false,
        createdAt: b.created_at ?? null,
      }))
    );
  },
  addDriverRemark: (driverId: string, date: string, remark: string) =>
    req<B>("/attendance/drivers/remarks", {
      method: "POST",
      body: JSON.stringify({ driver_id: driverId, date, remark }),
    }).then((b) => ({
      id: String(b.id),
      driverId: b.driver_id ?? "",
      date: b.date ?? "",
      remark: b.remark ?? "",
      isLateEntry: b.is_late_entry ?? false,
      createdAt: b.created_at ?? null,
    })),
  updateDriverRemark: (remarkId: string, remark: string) =>
    req<B>(`/attendance/drivers/remarks/${remarkId}`, {
      method: "PUT",
      body: JSON.stringify({ remark }),
    }).then((b) => ({
      id: String(b.id),
      driverId: b.driver_id ?? "",
      date: b.date ?? "",
      remark: b.remark ?? "",
      isLateEntry: b.is_late_entry ?? false,
      createdAt: b.created_at ?? null,
    })),
  deleteDriverRemark: (remarkId: string) =>
    req<void>(`/attendance/drivers/remarks/${remarkId}`, { method: "DELETE" }),
  listDriverEditEvents: (): Promise<DriverAttendanceEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/attendance/drivers/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        driverId: String(r.driver_id ?? ""),
        driverName: String(r.driver_name ?? ""),
        date: String(r.date ?? ""),
        event: String(r.event) as DriverAttendanceEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  getLateEntryLog: (date: string) =>
    req<B[]>(`/attendance/drivers/late-entry-log?date=${date}`).then((d) =>
      d.length > 0 ? { id: String(d[0].id), date: d[0].date ?? "", remark: d[0].remark ?? "", createdAt: d[0].created_at ?? null } : null
    ),
  postLateEntryLog: (date: string, remark: string) =>
    req<B>("/attendance/drivers/late-entry-log", {
      method: "POST",
      body: JSON.stringify({ date, remark }),
    }).then((b) => ({ id: String(b.id), date: b.date ?? "", remark: b.remark ?? "", createdAt: b.created_at ?? null })),

  listStaff: (date?: string, staffId?: number, dateFrom?: string, dateTo?: string, includeLastActive?: boolean) => {
    const params = new URLSearchParams();
    if (date) params.set("date", date);
    if (staffId) params.set("staff_id", String(staffId));
    if (dateFrom) params.set("date_from", dateFrom);
    if (dateTo) params.set("date_to", dateTo);
    if (includeLastActive) params.set("include_last_active", "true");
    return req<B[]>(`/attendance/staff?${params}`).then((d) => mapList(d, toStaffAttendance));
  },
  markStaff: (staffId: number, date: string, status: string, checkInTime?: string, source?: string) =>
    req<B>("/attendance/staff", {
      method: "POST",
      body: JSON.stringify({ staff_id: staffId, date, status, check_in_time: checkInTime ?? null, marked_at: new Date().toISOString(), source: source ?? "Web" }),
    }).then((d) => convert(d, toStaffAttendance)),
  updateStaff: (recordId: string, status: string, checkInTime?: string) =>
    req<B>(`/attendance/staff/${recordId}`, {
      method: "PUT",
      body: JSON.stringify({ status, check_in_time: checkInTime ?? null }),
    }).then((d) => convert(d, toStaffAttendance)),
  listStaffEditEvents: (): Promise<StaffAttendanceEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/attendance/staff/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        staffId: Number(r.staff_id ?? 0),
        staffName: String(r.staff_name ?? ""),
        date: String(r.date ?? ""),
        event: String(r.event) as StaffAttendanceEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),

  /**
   * Self-service mark for the Mark Attendance page.
   * Always marks TODAY (IST) — the backend ignores any client-supplied date.
   * Upserts: creates or updates atomically server-side.
   */
  selfMarkStaff: (staffId: number, status: string) =>
    req<B>("/attendance/staff/self-mark", {
      method: "POST",
      body: JSON.stringify({ staff_id: staffId, status }),
    }).then((d) => convert(d, toStaffAttendance)),

  closeShiftStaff: (staffId: number) =>
    req<B>(`/attendance/staff/close-shift?staff_id=${staffId}`, {
      method: "POST",
    }).then((d) => convert(d, toStaffAttendance)),
  // Reopens today's shift after an auto-close or Admin force-close (a
  // self-close stays final — see backend's resume_shift for why).
  resumeShiftStaff: (staffId: number) =>
    req<B>(`/attendance/staff/resume-shift?staff_id=${staffId}`, {
      method: "POST",
    }).then((d) => convert(d, toStaffAttendance)),

  /**
   * Returns present/absent/on_leave/not_marked counts + attendance percentage
   * for a single staff member for the given month.
   * percentage = (present / 26) × 100, capped at 100.
   */
  getStaffSelfSummary: (staffId: number, year: number, month: number) =>
    req<{
      present: number; absent: number; on_leave: number; not_marked: number;
      holidays: number; days_elapsed: number; working_days: number; percentage: number;
    }>(`/attendance/staff/self-summary?staff_id=${staffId}&year=${year}&month=${month}`)
    .then((b): StaffSelfSummary => ({
      present: b.present,
      absent: b.absent,
      onLeave: b.on_leave,
      notMarked: b.not_marked,
      holidays: b.holidays ?? 0,
      daysElapsed: b.days_elapsed,
      workingDays: b.working_days,
      percentage: b.percentage,
    })),

  // ── Holidays (staff attendance only; Sundays are automatic, not stored) ──
  listHolidays: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return req<B[]>(`/attendance/holidays?${params}`).then((d) =>
      d.map((b) => ({
        id: String(b.id),
        date: b.date ?? "",
        name: b.name ?? "",
        type: (b.type ?? "Government") as "Government" | "Company",
        createdAt: b.created_at ?? null,
      }))
    );
  },
  createHoliday: (date: string, name: string, type: "Government" | "Company" = "Government") =>
    req<B>("/attendance/holidays", {
      method: "POST",
      body: JSON.stringify({ date, name, type }),
    }).then((b) => ({
      id: String(b.id),
      date: b.date ?? "",
      name: b.name ?? "",
      type: (b.type ?? "Government") as "Government" | "Company",
      createdAt: b.created_at ?? null,
    })),
  deleteHoliday: (id: string) =>
    req<void>(`/attendance/holidays/${id}`, { method: "DELETE" }),
  listHolidayEditEvents: (): Promise<HolidayEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/attendance/holidays/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        holidayDate: String(r.holiday_date ?? ""),
        name: String(r.name ?? ""),
        event: String(r.event) as HolidayEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),

  lookupApplicant: (code: string) =>
    req<B>(`/attendance/lookup-applicant?code=${encodeURIComponent(code)}`),

  // scope "mine" = only requests the logged-in user filed (the Leave Requests page). Admin without a scope
  // gets every request (Leave Approvals, dashboard, notifications); other roles always get their own.
  listLeaveRequests: (status?: string, scope?: "mine" | "all") => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (scope) params.set("scope", scope);
    const qs = params.toString();
    return req<B[]>(`/attendance/leave-requests${qs ? `?${qs}` : ""}`).then((d) => mapList(d, toLeaveRequest));
  },
  createLeaveRequest: (payload: Omit<LeaveRequest, "id" | "status" | "appliedAt">) =>
    req<B>("/attendance/leave-requests", {
      method: "POST",
      body: JSON.stringify({
        category: payload.category,
        applicant_id: parseInt(payload.applicantId) || 0,
        applicant_name: payload.applicantName,
        applicant_code: payload.applicantCode,
        from_date: payload.fromDate,
        to_date: payload.toDate,
        reason: payload.reason,
      }),
    }).then((d) => convert(d, toLeaveRequest)),
  approveLeave: (id: string) =>
    req<B>(`/attendance/leave-requests/${id}/approve`, { method: "PATCH" }).then((d) => convert(d, toLeaveRequest)),
  rejectLeave: (id: string) =>
    req<B>(`/attendance/leave-requests/${id}/reject`, { method: "PATCH" }).then((d) => convert(d, toLeaveRequest)),
  listLeaveRequestEditEvents: (): Promise<LeaveRequestEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/attendance/leave-requests/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        applicantName: String(r.applicant_name ?? ""),
        category: String(r.category ?? ""),
        event: String(r.event) as LeaveRequestEditEventType,
        actorName: String(r.actor_name ?? ""),
        createdAt: String(r.created_at ?? ""),
      }))
    ),

  getSummary: (category: "driver" | "staff", from: string, to: string) =>
    req<B[]>(`/attendance/summary?category=${category}&from=${from}&to=${to}`).then((d) =>
      d.map((b): AttendanceSummaryRow => ({
        id: String(b.id),
        code: String(b.code),
        name: String(b.name),
        present: Number(b.present) || 0,
        absent: Number(b.absent) || 0,
        onLeave: Number(b.on_leave) || 0,
        onTrip: Number(b.on_trip) || 0,
        onHalt: Number(b.on_halt) || 0,
        leave: Number(b.leave) || 0,
        onWorkshop: Number(b.on_workshop) || 0,
        notMarked: Number(b.not_marked) || 0,
        totalDays: Number(b.total_days) || 0,
        attendanceFrom: b.attendance_from ?? "",
      }))
    ),
};

// ---------------------------------------------------------------------------
// Maintenance API
// ---------------------------------------------------------------------------

export type MaintenanceRecordEditEventType = "Record Created" | "Record Edited" | "Record Deleted";

// One row in the page-wide "Edit History" log on Truck Maintenance — every
// Create/Edit/Delete ever logged, across every maintenance record. See
// MaintenanceRecordEditEventListOut on the backend. maintenanceType/
// recordDate are a snapshot taken at log time — a deleted record is
// hard-deleted, so there's nothing left to join back to for those rows.
export type MaintenanceRecordEditEventRow = {
  id: number;
  truckDbId: string;
  truckIdStr: string;
  registrationNumber: string;
  recordId: number;
  maintenanceType: string;
  recordDate: string | null;
  event: MaintenanceRecordEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const maintenanceApi = {
  listRecords: (truckId?: string) =>
    req<B[]>(`/maintenance/records${truckId ? `?truck_id=${truckId}` : ""}`).then((d) => mapList(d, toMaintenanceRecord)),
  // Page-wide "Edit History" log on Truck Maintenance — every Create/Edit/
  // Delete across every maintenance record, enriched for search.
  listRecordEditEvents: (): Promise<MaintenanceRecordEditEventRow[]> =>
    req<B[]>(`/maintenance/record-edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        truckDbId: String(r.truck_id ?? ""),
        truckIdStr: String(r.truck_id_str ?? ""),
        registrationNumber: String(r.registration_number ?? ""),
        recordId: Number(r.record_id),
        maintenanceType: String(r.maintenance_type ?? ""),
        recordDate: (r.record_date as string | null) ?? null,
        event: String(r.event) as MaintenanceRecordEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  // Read-only EMI listing — routers/finance.py's /finance/emi requires Accounts/Admin;
  // this is the same data via a login-only endpoint, for roles like Auditor.
  listEmiRecordsReadOnly: () => req<B[]>("/maintenance/emi-records").then((d) => mapList(d, toEmiRecord)),
  // -- Proof of Payment files on a record (5 JPGs + 3 PDFs max) --------------
  listProofs: (recordId: string): Promise<MaintenanceProof[]> =>
    rawReq<B[]>(`/maintenance/records/${recordId}/proofs`).then((d) => mapList(d, toMaintenanceProof)),
  uploadProof: async (recordId: string, file: File): Promise<MaintenanceProof> => {
    const form = new FormData();
    form.append("file", file, file.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/maintenance/records/${recordId}/proofs`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Upload failed: HTTP ${res.status}`));
    return toMaintenanceProof(await res.json());
  },
  /** Fetched with the auth header (never a token in the URL), returned as a blob. */
  fetchProofBlob: async (recordId: string, proofId: string): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/maintenance/records/${recordId}/proofs/${proofId}`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the file: HTTP ${res.status}`));
    return res.blob();
  },
  deleteProof: (recordId: string, proofId: string): Promise<void> =>
    rawReq<void>(`/maintenance/records/${recordId}/proofs/${proofId}`, { method: "DELETE" }),

  /** Admin only — other roles send the same body as an Edit Request (see maintenanceRecordChanges). */
  updateRecord: (id: string, record: MaintenanceRecord) =>
    req<B>(`/maintenance/records/${id}`, {
      method: "PUT",
      body: JSON.stringify({ ...maintenanceRecordChanges(record), client_version: record.version }),
    }).then((d) => convert(d, toMaintenanceRecord)),
  deleteRecord: (id: string) => req<void>(`/maintenance/records/${id}`, { method: "DELETE" }),
  requestDeletion: (payload: {
    resource_id: number;
    resource_name: string;
    log_details: Record<string, unknown>;
    reason: string;
  }) =>
    req<{ id: number }>("/deletion-approvals", {
      method: "POST",
      body: JSON.stringify({ ...payload, resource_type: "MaintenanceRecord" }),
    }),
  getCompliance: () => req<B[]>("/maintenance/compliance"),
  getMaintenanceCostPerDay: () => req<Record<string, number>>("/maintenance/cost-per-day/all"),
  /** One truck's maintenance cost over the months it's been on record (≤ 12)
   *  — the server's single figure behind Full Status and the calculator. */
  getTruckCostSummary: (truckDbId: string) =>
    req<{ total: number; months: number; monthly: number; daily: number; from: string | null; to: string }>(
      `/maintenance/trucks/${truckDbId}/cost-summary`,
    ),
  getMaintenanceCostPerKm: () => req<Record<string, number>>("/maintenance/cost-per-km/all"),
};

export type FuelLogEditEventType = "Log Created" | "Log Edited" | "Log Deleted";

// One row in the page-wide "Edit History" log on Fuel History — every
// Create/Edit/Delete ever logged, across every fuel log. date/litres are a
// snapshot taken at log time (a deleted log is hard-deleted).
export type FuelLogEditEventRow = {
  id: number;
  truckDbId: string;
  truckIdStr: string;
  registrationNumber: string;
  logId: number;
  logDate: string | null;
  litres: string | null;
  event: FuelLogEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

/** A diesel fill a driver sent from the driver app's Fuel tab (2026-12-19). */
export type DriverFuelFill = {
  id: number;
  truckId: string;            // trucks.id, as the rest of the fuel pages use it
  truckNumber: string;
  truckCode: string;
  tripDbId: number | null;
  tripId: string | null;
  driverId: string | null;
  driverName: string | null;
  odometer: number;
  litres: number;
  /** Rupees on the bill, as the driver typed it (null on fills sent before the app asked). */
  amount: number | null;
  /** Diesel rate per litre the driver typed (null on fills sent before the app asked). */
  rate: number | null;
  /** The km looked wrong and the driver said it was correct: below / far above refKm. */
  kmCheck: "low" | "high" | null;
  refKm: number | null;
  sentAt: string;
  status: "pending" | "added" | "dismissed";
  fuelLogId: number | null;
  addedBy: string | null;
  dismissedBy: string | null;
  dismissReason: string | null;
  /** The office corrected the numbers: who and when, and what the driver first sent. */
  editedBy: string | null;
  editedAt: string | null;
  driverValues: { odometer: number; litres: number; rate: number | null; amount: number | null } | null;
};
export type DriverFuelPhoto = "odometer" | "pump" | "bill";

const toDriverFuelFill = (r: B): DriverFuelFill => ({
  id: Number(r.id),
  truckId: String(r.truck_id),
  truckNumber: String(r.truck_number ?? ""),
  truckCode: String(r.truck_code ?? ""),
  tripDbId: r.trip_db_id != null ? Number(r.trip_db_id) : null,
  tripId: (r.trip_id as string | null) ?? null,
  driverId: (r.driver_id as string | null) ?? null,
  driverName: (r.driver_name as string | null) ?? null,
  odometer: Number(r.odometer),
  litres: Number(r.litres),
  amount: r.amount != null ? Number(r.amount) : null,
  rate: r.rate != null ? Number(r.rate) : null,
  kmCheck: (r.km_check as "low" | "high" | null) ?? null,
  refKm: r.ref_km != null ? Number(r.ref_km) : null,
  sentAt: String(r.sent_at),
  status: r.status as DriverFuelFill["status"],
  fuelLogId: r.fuel_log_id != null ? Number(r.fuel_log_id) : null,
  addedBy: (r.added_by as string | null) ?? null,
  dismissedBy: (r.dismissed_by as string | null) ?? null,
  dismissReason: (r.dismiss_reason as string | null) ?? null,
  editedBy: (r.edited_by as string | null) ?? null,
  editedAt: (r.edited_at as string | null) ?? null,
  driverValues: (r.driver_values as DriverFuelFill["driverValues"]) ?? null,
});

/** Drivers' diesel fills: waiting until the office adds them to Fuel History
 *  (Fuel History's Driver Fills, or the Trip Sheet's "Use these") or sets them aside. */
export const driverFuelApi = {
  list: (opts: { status?: "pending" | "added" | "dismissed" | "all"; tripId?: string | number; truckId?: string } = {}) => {
    const q = new URLSearchParams({ status: opts.status ?? "pending" });
    if (opts.tripId != null) q.set("trip_id", String(opts.tripId));
    if (opts.truckId != null) q.set("truck_id", opts.truckId);
    return req<B[]>(`/maintenance/driver-fuel-fills?${q}`).then((rows) => rows.map(toDriverFuelFill));
  },
  photo: (id: number, which: DriverFuelPhoto): Promise<Blob> => tripPhoto(`/maintenance/driver-fuel-fills/${id}/photo/${which}`),
  add: (id: number, f: { date: string; odometer: string; litres: string; totalCost: string; fuelStation: string | null; mileageReason?: string | null }) =>
    req<B>(`/maintenance/driver-fuel-fills/${id}/add`, {
      method: "POST",
      body: JSON.stringify({
        date: f.date,
        odometer: parseInt(f.odometer),
        litres: parseFloat(f.litres),
        price_per_litre: parseFloat(f.totalCost) / parseFloat(f.litres),
        total_cost: parseFloat(f.totalCost),
        fuel_station: f.fuelStation,
        mileage_reason: f.mileageReason ?? undefined,
      }),
    }).then((d) => convert(d, toFuelLog)),
  dismiss: (id: number, reason: string) =>
    req<void>(`/maintenance/driver-fuel-fills/${id}/dismiss`, { method: "POST", body: JSON.stringify({ reason }) }),
  /** The office corrects the km, litres, rate or bill amount; the fill then shows "Edited by". */
  edit: (id: number, f: { truckId: string; odometer: number; litres: number; rate: number | null; amount: number | null }) =>
    req<B>(`/maintenance/driver-fuel-fills/${id}`, {
      method: "PUT",
      body: JSON.stringify({ truck_id: Number(f.truckId), odometer: f.odometer, litres: f.litres, rate: f.rate, amount: f.amount }),
    }).then(toDriverFuelFill),
};

/** Drivers' AdBlue fills (the app's AdBlue tab, 2026-12-20): the same flow, into AdBlue History. */
export const driverAdBlueApi = {
  list: (opts: { status?: "pending" | "added" | "dismissed" | "all"; truckId?: string } = {}) => {
    const q = new URLSearchParams({ status: opts.status ?? "pending" });
    if (opts.truckId != null) q.set("truck_id", opts.truckId);
    return req<B[]>(`/maintenance/driver-adblue-fills?${q}`).then((rows) => rows.map(toDriverFuelFill));
  },
  photo: (id: number, which: DriverFuelPhoto): Promise<Blob> => tripPhoto(`/maintenance/driver-adblue-fills/${id}/photo/${which}`),
  add: (id: number, f: { date: string; odometer: string; litres: string; pricePerLitre: string; totalCost: string; supplier: string | null }) =>
    req<B>(`/maintenance/driver-adblue-fills/${id}/add`, {
      method: "POST",
      body: JSON.stringify({
        date: f.date,
        odometer: parseInt(f.odometer),
        litres: parseFloat(f.litres),
        price_per_litre: parseFloat(f.pricePerLitre),
        total_cost: parseFloat(f.totalCost),
        supplier: f.supplier,
      }),
    }),
  dismiss: (id: number, reason: string) =>
    req<void>(`/maintenance/driver-adblue-fills/${id}/dismiss`, { method: "POST", body: JSON.stringify({ reason }) }),
  edit: (id: number, f: { truckId: string; odometer: number; litres: number; rate: number | null; amount: number | null }) =>
    req<B>(`/maintenance/driver-adblue-fills/${id}`, {
      method: "PUT",
      body: JSON.stringify({ truck_id: Number(f.truckId), odometer: f.odometer, litres: f.litres, rate: f.rate, amount: f.amount }),
    }).then(toDriverFuelFill),
};

export const fuelLogsApi = {
  listFuelStations: () => req<string[]>("/maintenance/fuel-stations"),
  listEditEvents: (): Promise<FuelLogEditEventRow[]> =>
    req<B[]>(`/maintenance/fuel-logs/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        truckDbId: String(r.truck_id ?? ""),
        truckIdStr: String(r.truck_id_str ?? ""),
        registrationNumber: String(r.registration_number ?? ""),
        logId: Number(r.log_id),
        logDate: (r.log_date as string | null) ?? null,
        litres: r.litres != null ? String(r.litres) : null,
        event: String(r.event) as FuelLogEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  listFuelLogs: (truckId?: string) =>
    req<B[]>(`/maintenance/fuel-logs${truckId ? `?truck_id=${truckId}` : ""}`).then((d) => mapList(d, toFuelLog)),
  createFuelLog: (log: Omit<FuelLog, "id" | "distance" | "mileage" | "createdAt" | "pricePerLitre" | "enteredByName" | "source">) =>
    req<B>("/maintenance/fuel-logs", {
      method: "POST",
      body: JSON.stringify({
        truck_id: parseInt(log.truckId),
        date: log.date,
        odometer: parseInt(log.odometer),
        litres: parseFloat(log.litres),
        price_per_litre: parseFloat(log.totalCost) / parseFloat(log.litres),
        total_cost: parseFloat(log.totalCost),
        fuel_station: log.fuelStation,
        logged_by: log.loggedBy,
        mileage_reason: log.mileageReason ?? undefined,
      }),
    }).then((d) => convert(d, toFuelLog)),
  getFuelStats: (truckId: string) =>
    req<B>(`/maintenance/trucks/${truckId}/fuel-stats`).then((d) => convert(d, toFuelStats)),
  getAllFuelStats: () =>
    req<Record<string, number>>("/maintenance/fuel-stats/all"),
  updateFuelLog: (id: string, log: Partial<FuelLog>) =>
    req<B>(`/maintenance/fuel-logs/${id}`, {
      method: "PUT",
      body: JSON.stringify({
        date: log.date,
        odometer: log.odometer ? parseInt(log.odometer) : undefined,
        litres: log.litres ? parseFloat(log.litres) : undefined,
        price_per_litre: (log.totalCost && log.litres) ? parseFloat(log.totalCost) / parseFloat(log.litres) : undefined,
        total_cost: log.totalCost ? parseFloat(log.totalCost) : undefined,
        fuel_station: log.fuelStation,
        logged_by: log.loggedBy,
        mileage_reason: log.mileageReason ?? undefined,
        client_version: log.version,
      }),
    }).then((d) => convert(d, toFuelLog)),
  deleteFuelLog: (id: string) => req<void>(`/maintenance/fuel-logs/${id}`, { method: "DELETE" }),
  requestFuelLogDeletion: (payload: {
    resource_id: number;
    resource_name: string;
    log_details: Record<string, unknown>;
    reason: string;
  }) =>
    req<{ id: number }>("/deletion-approvals", {
      method: "POST",
      body: JSON.stringify({ ...payload, resource_type: "FuelLog" }),
    }),
  // cost_per_litre comes back as a numeric string (the backend Decimal is
  // JSON-serialized as a string, not a number) — every consumer must coerce
  // with Number(...) before doing arithmetic on it.
  getBaseConfig: () => req<{ id: number; cost_per_litre: string | null; updated_at: string | null }>("/maintenance/fuel-base-config"),
  setBaseConfig: (costPerLitre: number | null) =>
    req<{ id: number; cost_per_litre: string | null; updated_at: string | null }>(
      "/maintenance/fuel-base-config",
      { method: "PUT", body: JSON.stringify({ cost_per_litre: costPerLitre }) }
    ),
};

// ---------------------------------------------------------------------------
// Deletion Approvals API
// ---------------------------------------------------------------------------

export type DeletionApprovalRequest = {
  id: number;
  resourceType: string;
  resourceId: number;
  resourceName: string;
  logDetails: Record<string, unknown> | null;
  requestedByStaffId: number;
  requestedByName: string;
  reason: string;
  status: "Pending" | "Approved" | "Rejected";
  adminNote: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  createdAt: string | null;
  requesterSeenAt: string | null;
};

function toDeletionApproval(b: B): DeletionApprovalRequest {
  return {
    id: b.id,
    resourceType: b.resource_type,
    resourceId: b.resource_id,
    resourceName: b.resource_name,
    logDetails: b.log_details ?? null,
    requestedByStaffId: b.requested_by_staff_id,
    requestedByName: b.requested_by_name,
    reason: b.reason,
    status: b.status,
    adminNote: b.admin_note ?? null,
    approvedByName: b.approved_by_name ?? null,
    approvedAt: b.approved_at ?? null,
    createdAt: b.created_at ?? null,
    requesterSeenAt: (b.requester_seen_at as string | null) ?? null,
  };
}

// Maps DeletionApprovalRequest.resourceType to the API path segment whose
// cached GETs (list, deleted-ids) need invalidating after an approve — see
// deletionApprovalsApi.approve below.
const DELETION_RESOURCE_SEGMENT: Record<string, string> = {
  Driver: "/drivers",
  Truck: "/trucks",
  Staff: "/staff",
  Customer: "/customers",
  Vendor: "/vendors",
  Trip: "/trips",
  FuelLog: "/maintenance",
  MaintenanceRecord: "/maintenance",
  TyreInventory: "/tyre-inventory",
};

export type DeletionApprovalEditEventType = "Deletion Approved" | "Deletion Rejected";

export type DeletionApprovalEditEventRow = {
  id: number;
  requestedByName: string;
  resourceType: string;
  resourceName: string;
  event: DeletionApprovalEditEventType;
  actorName: string;
  createdAt: string;
};

function toMaintenanceRequest(b: B): MaintenanceRequest {
  const p = (b.payload ?? {}) as B;
  return {
    id: String(b.id),
    truckId: String(b.truck_id),
    truckIdStr: b.truck_id_str ?? "",
    registrationNumber: b.registration_number ?? "",
    tripId: b.trip_id != null ? String(b.trip_id) : null,
    tripIdStr: b.trip_id_str ?? null,
    tripInTripState: b.trip_in_trip_state ?? null,
    tripCancelled: Boolean(b.trip_cancelled),
    source: b.source === "Trip Sheet" || b.source === "Maintenance Hub" ? b.source : "Web",
    status: b.status,
    date: p.date ?? "",
    maintenanceEndDate: p.maintenance_end_date ?? "",
    odometer: Number(p.odometer ?? 0),
    maintenanceType: p.maintenance_type ?? "",
    repairType: p.repair_type ?? "",
    compliant: p.compliant ?? "",
    maintenanceLocation: p.maintenance_location ?? "",
    maintenanceBy: p.maintenance_by ?? "",
    maintenanceByType: p.maintenance_by_type === "Vendor" || p.maintenance_by_type === "Individual" ? p.maintenance_by_type : null,
    invoiceNumber: p.invoice_number ?? "",
    invoiceDate: p.invoice_date ?? "",
    description: p.description ?? "",
    cost: Number(p.cost ?? 0),
    // The repairs; a request from before repair cards (or a trip sheet) shows as one.
    repairLines: Array.isArray(p.items) && p.items.length
      ? (p.items as B[]).map(toRepairLine)
      : [toRepairLine({ ...p, repair_type: p.repair_type || p.maintenance_type })],
    remindAtOdometer: p.remind_at_odometer != null ? Number(p.remind_at_odometer) : null,
    submittedById: b.submitted_by_id != null ? String(b.submitted_by_id) : null,
    submittedByName: b.submitted_by_name ?? "",
    submittedByRole: b.submitted_by_role ?? null,
    decidedByName: b.decided_by_name ?? null,
    decidedAt: b.decided_at ?? null,
    rejectReason: b.reject_reason ?? null,
    recordId: b.record_id != null ? String(b.record_id) : null,
    requesterSeenAt: b.requester_seen_at ?? null,
    resubmitCount: Number(b.resubmit_count ?? 0),
    previousRejectReason: b.previous_reject_reason ?? null,
    resubmittedAt: b.resubmitted_at ?? null,
    kind: b.kind === "IN-TRIP REPAIR" || b.kind === "NORMAL MAINTENANCE" ? b.kind : null,
    seenAt: b.seen_at ?? null,
    seenByName: b.seen_by_name ?? null,
    proofCount: Number(b.proof_count ?? 0),
    createdAt: b.created_at ?? "",
  };
}

/** A trip's in-trip repairs: "repairs" (open), "complete" (marked complete, waiting
 *  for verification), "verified", "returned" (sent back), "none" (checked, nothing
 *  repaired) or "unchecked". */
export type InTripState = "repairs" | "complete" | "verified" | "returned" | "none" | "unchecked";
export type InTripRepairStatus = {
  tripId: string;
  repairCount: number;
  status: InTripState;
  markedBy: string | null;
  markedAt: string | null;
  completedBy: string | null;
  completedAt: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  returnReason: string | null;
  /** In-trip repairs still waiting for their cost (Scheduled Records): it can't be marked complete yet. */
  scheduledCount: number;
  /** Sent back earlier and sent again by Maintenance: what to re-check. */
  resent: boolean;
  /** Sent for verification with nothing entered ("No In-Trip Expenses", or automatically at Sheet Received). */
  noExpenses: boolean;
  /** The trip was cancelled after its in-trip expenses were entered (they're still verified). */
  tripCancelled: boolean;
  lastReturnReason: string | null;
  lastReturnedBy: string | null;
  lastReturnedAt: string | null;
};
const IN_TRIP_STATES: InTripState[] = ["repairs", "complete", "verified", "returned", "none", "unchecked"];
function toInTripStatus(b: B): InTripRepairStatus {
  return {
    tripId: String(b.trip_id),
    repairCount: Number(b.repair_count ?? 0),
    status: IN_TRIP_STATES.includes(b.status) ? b.status : "unchecked",
    markedBy: b.marked_by ?? null,
    markedAt: b.marked_at ?? null,
    completedBy: b.completed_by ?? null,
    completedAt: b.completed_at ?? null,
    decidedBy: b.decided_by ?? null,
    decidedAt: b.decided_at ?? null,
    returnReason: b.return_reason ?? null,
    scheduledCount: Number(b.scheduled_count ?? 0),
    resent: Boolean(b.resent),
    noExpenses: Boolean(b.no_expenses),
    tripCancelled: Boolean(b.trip_cancelled),
    lastReturnReason: b.last_return_reason ?? null,
    lastReturnedBy: b.last_returned_by ?? null,
    lastReturnedAt: b.last_returned_at ?? null,
  };
}
/** A sent-back in-trip set Maintenance sent again: waiting in Trip Verification (Accounts / Admin bell). */
export type ResentInTripSet = {
  tripId: string; tripCode: string; vehicleId: string; sentBy: string | null; sentAt: string | null;
  reason: string; returnedBy: string | null;
};
/** An in-trip repair set sent back to fix (Verify Trip → in-trip repairs ✗). */
export type SentBackSet = {
  tripId: string; tripCode: string; truckDbId: string | null; truckId: string; registrationNumber: string;
  reason: string; decidedBy: string | null; decidedAt: string | null; repairCount: number;
};
/** Update In-Trip Repair Record → "Already recorded on this trip": one earlier repair. */
export type InTripRepairSoFar = {
  id: string; status: "Approved" | "Scheduled" | "Pending" | "Rejected"; source: string;
  date: string | null; repairType: string; maintenanceType: string; cost: number | null;
  enteredBy: string; createdAt: string | null; rejectReason: string | null;
};
/** A trip's in-trip repairs, marked complete, verified as one set in Verify Trip (listed on Maintenance Approvals). */
export type InTripSet = InTripRepairStatus & {
  tripIdStr: string;
  origin: string;
  destination: string;
  registrationNumber: string;
  vehicleId: string;
  totalCost: number;
  repairs: MaintenanceRequest[];
};

/** Maintenance Approvals — every new maintenance record waits here for Admin
 *  or Accounts. Uncached (rawReq): a pending list must never show stale. */
export const maintenanceRequestsApi = {
  /** schedule: save it to Scheduled Records instead, costs added later.
   *  kind "IN-TRIP REPAIR" + tripId: recorded on the truck straight away. */
  submit: (
    record: MaintenanceRecord, truckDbId: string,
    opts: { schedule?: boolean; kind?: string; tripId?: string; complete?: boolean } = {},
  ): Promise<MaintenanceRequest> => {
    const params = new URLSearchParams();
    if (opts.schedule) params.set("schedule", "true");
    if (opts.kind) params.set("kind", opts.kind);
    if (opts.tripId) params.set("trip_id", opts.tripId);
    // "Add & Mark as Complete": the trip's in-trip repairs marked complete in the same go.
    if (opts.complete) params.set("complete", "true");
    const qs = params.toString();
    return rawReq<B>(`/maintenance-requests${qs ? `?${qs}` : ""}`, {
      method: "POST",
      body: JSON.stringify({ truck_id: parseInt(truckDbId), ...maintenanceRecordChanges(record) }),
    }).then((b) => {
      if (b.status === "Approved") cacheInvalidate("/maintenance");
      return toMaintenanceRequest(b);
    });
  },
  /** Jobs waiting for their cost, oldest first: a truck's, everyone's, or
   *  the caller's own waiting at least minDays (the bell's reminder). */
  scheduled: (opts: { truckId?: string; mine?: boolean; minDays?: number } = {}): Promise<MaintenanceRequest[]> => {
    const params = new URLSearchParams();
    if (opts.truckId) params.set("truck_id", opts.truckId);
    if (opts.mine) params.set("mine", "true");
    if (opts.minDays) params.set("min_days", String(opts.minDays));
    const qs = params.toString();
    return rawReq<B[]>(`/maintenance-requests/scheduled${qs ? `?${qs}` : ""}`).then((d) => mapList(d, toMaintenanceRequest));
  },
  /** Scheduled Records → Add costs: the job, now priced, goes for approval. */
  addCosts: (requestId: string, record: MaintenanceRecord, truckDbId: string): Promise<MaintenanceRequest> =>
    rawReq<B>(`/maintenance-requests/${requestId}/costs`, {
      method: "PUT",
      body: JSON.stringify({ truck_id: parseInt(truckDbId), ...maintenanceRecordChanges(record) }),
    }).then((d) => convert(d, toMaintenanceRequest)),
  removeScheduled: (requestId: string): Promise<void> =>
    rawReq<void>(`/maintenance-requests/${requestId}/scheduled`, { method: "DELETE" }),
  /** unseenInTrip: in-trip repairs recorded straight away that nobody has checked yet. */
  list: (opts: { status?: string; truckId?: string; unseenInTrip?: boolean; kind?: "IN-TRIP REPAIR" } = {}): Promise<MaintenanceRequest[]> => {
    const params = new URLSearchParams();
    if (opts.unseenInTrip) params.set("unseen_in_trip", "true");
    if (opts.kind) params.set("kind", opts.kind);
    if (opts.status) params.set("status", opts.status);
    if (opts.truckId) params.set("truck_id", opts.truckId);
    const qs = params.toString();
    return rawReq<B[]>(`/maintenance-requests${qs ? `?${qs}` : ""}`).then((d) => mapList(d, toMaintenanceRequest));
  },
  /** The logged-in user's own requests, newest first (any status but
   *  Cancelled / Scheduled): 100 for the bell, up to 500 for Maintenance Requests. */
  listMine: (limit?: number): Promise<MaintenanceRequest[]> =>
    rawReq<B[]>(`/maintenance-requests/mine${limit ? `?limit=${limit}` : ""}`).then((d) => mapList(d, toMaintenanceRequest)),
  /** Maintenance Requests → Submit for Re-Verification: a rejected request,
   *  fixed by the person who submitted it, goes back to Maintenance Approvals. */
  resubmit: (requestId: string, record: MaintenanceRecord, truckDbId: string): Promise<MaintenanceRequest> =>
    rawReq<B>(`/maintenance-requests/${requestId}/resubmit`, {
      method: "PUT",
      body: JSON.stringify({ truck_id: parseInt(truckDbId), ...maintenanceRecordChanges(record) }),
    }).then((d) => convert(d, toMaintenanceRequest)),
  markMineSeen: (): Promise<void> => rawReq<void>("/maintenance-requests/mine/mark-seen", { method: "POST" }),
  approve: (id: string): Promise<MaintenanceRequest> =>
    rawReq<B>(`/maintenance-requests/${id}/approve`, { method: "PUT" }).then((b) => {
      // The new record feeds the truck's records, running cost and P&L.
      cacheInvalidate("/maintenance");
      return toMaintenanceRequest(b);
    }),
  reject: (id: string, reason: string): Promise<MaintenanceRequest> =>
    rawReq<B>(`/maintenance-requests/${id}/reject`, { method: "PUT", body: JSON.stringify({ reason }) }).then((b) => {
      // Rejecting an in-trip repair takes it off the truck's record.
      if (b.kind === "IN-TRIP REPAIR") cacheInvalidate("/maintenance");
      return toMaintenanceRequest(b);
    }),
  /** Each trip's in-trip repair status: "repairs" (count), "none" (checked, nothing repaired) or "unchecked". */
  inTripStatus: (tripIds: string[]): Promise<InTripRepairStatus[]> =>
    tripIds.length === 0 ? Promise.resolve([]) :
    rawReq<B[]>(`/maintenance-requests/in-trip-status?trip_ids=${tripIds.join(",")}`).then((d) => mapList(d, toInTripStatus)),
  /** Update In-Trip Repair Record → "No In-Trip Repair" (Admin / Maintenance). */
  /** In Trip Maintenance → "No In-Trip Expenses": nothing repaired — sent for verification. */
  sendNoInTripExpenses: (tripId: string): Promise<InTripRepairStatus> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/no-in-trip-expenses`, { method: "PUT" }).then((d) => convert(d, toInTripStatus)),
  /** In Trip Maintenance → Rejected → Fix In-Trip Expenses: the sent-back set is replaced
   *  (earlier ones off the truck's record, their proofs carried over) and sent again. */
  fixInTripSet: (tripId: string, record: MaintenanceRecord, truckDbId: string): Promise<MaintenanceRequest> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/in-trip-fix`, {
      method: "POST",
      body: JSON.stringify({ truck_id: parseInt(truckDbId), ...maintenanceRecordChanges(record) }),
    }).then((b) => { cacheInvalidate("/maintenance"); return toMaintenanceRequest(b); }),
  markNoInTripRepair: (tripId: string): Promise<InTripRepairStatus> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/no-in-trip-repair`, { method: "PUT" }).then((d) => convert(d, toInTripStatus)),
  undoNoInTripRepair: (tripId: string): Promise<InTripRepairStatus> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/no-in-trip-repair`, { method: "DELETE" }).then((d) => convert(d, toInTripStatus)),
  /** Mark as Complete: the trip's in-trip repairs go for verification as one set. */
  markInTripComplete: (tripId: string): Promise<InTripRepairStatus> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/in-trip-complete`, { method: "PUT" }).then((d) => convert(d, toInTripStatus)),
  undoInTripComplete: (tripId: string): Promise<InTripRepairStatus> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/in-trip-complete`, { method: "DELETE" }).then((d) => convert(d, toInTripStatus)),
  /** Sets waiting for verification (Admin / Accounts). */
  /** In-trip repair sets sent back to fix, oldest first (the bell, and Truck Maintenance's trucks). */
  sentBack: (): Promise<SentBackSet[]> =>
    rawReq<B[]>("/maintenance-requests/in-trip-returned").then((d) => d.map((b) => ({
      tripId: String(b.trip_id), tripCode: String(b.trip_code ?? ""), truckDbId: b.truck_db_id == null ? null : String(b.truck_db_id),
      truckId: String(b.truck_id ?? ""), registrationNumber: String(b.registration_number ?? ""), reason: String(b.reason ?? ""),
      decidedBy: b.decided_by ?? null, decidedAt: b.decided_at ?? null, repairCount: Number(b.repair_count ?? 0),
    }))),
  /** Sent-back sets Maintenance sent again, newest first (Accounts / Admin). */
  resent: (): Promise<ResentInTripSet[]> =>
    rawReq<B[]>("/maintenance-requests/in-trip-resent").then((d) => d.map((b) => ({
      tripId: String(b.trip_id), tripCode: String(b.trip_code ?? ""), vehicleId: String(b.vehicle_id ?? ""),
      sentBy: b.sent_by ?? null, sentAt: b.sent_at ?? null, reason: String(b.reason ?? ""), returnedBy: b.returned_by ?? null,
    }))),
  /** A trip's in-trip repairs so far, oldest first (the form's "Already recorded on this trip"). */
  tripRepairs: (tripId: string): Promise<InTripRepairSoFar[]> =>
    rawReq<B[]>(`/maintenance-requests/trips/${tripId}/in-trip-repairs`).then((d) => d.map((b) => ({
      id: String(b.id), status: b.status, source: String(b.source ?? ""), date: b.date ?? null,
      repairType: String(b.repair_type ?? ""), maintenanceType: String(b.maintenance_type ?? ""),
      cost: b.cost == null ? null : Number(b.cost), enteredBy: String(b.entered_by ?? ""),
      createdAt: b.created_at ?? null, rejectReason: b.reject_reason ?? null,
    }))),
  inTripSets: (state: "complete" | "verified" | "returned" = "complete"): Promise<InTripSet[]> =>
    rawReq<B[]>(`/maintenance-requests/in-trip-sets?state=${state}`).then((d) => d.map((b) => ({
      ...toInTripStatus(b),
      tripIdStr: b.trip_id_str ?? "",
      origin: b.origin ?? "",
      destination: b.destination ?? "",
      registrationNumber: b.registration_number ?? "",
      vehicleId: b.vehicle_id ?? "",
      totalCost: Number(b.total_cost ?? 0),
      repairs: Array.isArray(b.repairs) ? (b.repairs as B[]).map(toMaintenanceRequest) : [],
    }))),
  verifyInTripSet: (tripId: string): Promise<InTripRepairStatus> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/in-trip-verify`, { method: "PUT" }).then((d) => convert(d, toInTripStatus)),
  returnInTripSet: (tripId: string, reason: string): Promise<InTripRepairStatus> =>
    rawReq<B>(`/maintenance-requests/trips/${tripId}/in-trip-return`, { method: "PUT", body: JSON.stringify({ reason }) }).then((d) => convert(d, toInTripStatus)),
  /** An in-trip repair's notice: checked, it looks right (stays recorded). */
  markInTripSeen: (id: string): Promise<MaintenanceRequest> =>
    rawReq<B>(`/maintenance-requests/${id}/seen`, { method: "PUT" }).then((d) => convert(d, toMaintenanceRequest)),
  uploadProof: async (requestId: string, file: File): Promise<MaintenanceRequestProof> => {
    const form = new FormData();
    form.append("file", file, file.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/maintenance-requests/${requestId}/proofs`, { method: "POST", headers: authHeaders(), body: form });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Upload failed: HTTP ${res.status}`));
    return toMaintenanceRequestProof(await res.json());
  },
  listProofs: (requestId: string): Promise<MaintenanceRequestProof[]> =>
    rawReq<B[]>(`/maintenance-requests/${requestId}/proofs`).then((d) => mapList(d, toMaintenanceRequestProof)),
  fetchProofBlob: async (requestId: string, proofId: string): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/maintenance-requests/${requestId}/proofs/${proofId}`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the file: HTTP ${res.status}`));
    return res.blob();
  },
};

function toMaintenanceRequestProof(b: B): MaintenanceRequestProof {
  return {
    id: String(b.id),
    requestId: String(b.request_id),
    kind: b.kind === "pdf" ? "pdf" : "image",
    fileName: b.file_name ?? "",
    sizeBytes: Number(b.size_bytes ?? 0),
    uploadedByName: b.uploaded_by_name ?? null,
    createdAt: b.created_at ?? null,
  };
}

export const deletionApprovalsApi = {
  create: (payload: {
    resourceType: string;
    resourceId: number;
    resourceName: string;
    reason: string;
    logDetails?: Record<string, unknown>;
  }): Promise<DeletionApprovalRequest> =>
    req<B>("/deletion-approvals", {
      method: "POST",
      body: JSON.stringify({
        resource_type: payload.resourceType,
        resource_id: payload.resourceId,
        resource_name: payload.resourceName,
        log_details: payload.logDetails ?? null,
        reason: payload.reason,
      }),
    }).then((d) => convert(d, toDeletionApproval)),
  list: (status?: string, resourceType?: string): Promise<DeletionApprovalRequest[]> => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (resourceType) params.set("resource_type", resourceType);
    const qs = params.toString();
    return req<B[]>(`/deletion-approvals${qs ? `?${qs}` : ""}`).then((d) =>
      d.map(toDeletionApproval)
    );
  },
  /** Every deletion request the logged-in user has filed (any status). */
  listMine: (): Promise<DeletionApprovalRequest[]> =>
    req<B[]>("/deletion-approvals/mine").then((d) => mapList(d, toDeletionApproval)),
  /** Clears the bell badge for this user's decided deletion requests. */
  markMineSeen: (): Promise<void> =>
    req<void>("/deletion-approvals/mine/mark-seen", { method: "POST" }),
  approve: (id: number, adminNote?: string): Promise<DeletionApprovalRequest> =>
    req<B>(`/deletion-approvals/${id}/approve`, {
      method: "PUT",
      body: JSON.stringify({ admin_note: adminNote ?? null }),
    }).then((d) => convert(d, toDeletionApproval)).then((r) => {
      // req()'s auto-invalidation only drops the "/deletion-approvals" cache
      // segment (the path actually hit), not the resource that was just
      // soft-deleted — without this, a cached "/drivers/deleted-ids" (etc.)
      // read can keep showing the resource as not-yet-deleted on Archive
      // until the cache's own TTL/background revalidation catches up.
      const segment = DELETION_RESOURCE_SEGMENT[r.resourceType];
      if (segment) cacheInvalidate(segment);
      return r;
    }),
  reject: (id: number, adminNote?: string): Promise<DeletionApprovalRequest> =>
    req<B>(`/deletion-approvals/${id}/reject`, {
      method: "PUT",
      body: JSON.stringify({ admin_note: adminNote ?? null }),
    }).then((d) => convert(d, toDeletionApproval)),
  listEditEvents: (): Promise<DeletionApprovalEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/deletion-approvals/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        requestedByName: String(r.requested_by_name ?? ""),
        resourceType: String(r.resource_type ?? ""),
        resourceName: String(r.resource_name ?? ""),
        event: String(r.event) as DeletionApprovalEditEventType,
        actorName: String(r.actor_name ?? ""),
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Truck Manufacturers API (historical "adblue" names)
// ---------------------------------------------------------------------------

export type TripPnlSummaryData = {
  total_count: number;
  total_hire: number;
  total_expense: number;
  total_pnl: number;
  rows: {
    id: string;
    trip_id: string;
    scheduled_date: string | null;
    driver_name: string | null;
    truck_registration: string | null;
    origin: string | null;
    destination: string | null;
    hire: number;
    expense: number;
    pnl: number;
    km: number;
  }[];
};

export type CostMode = "Basic" | "Advanced" | "Manual";

export type CustomerProfitabilityData = {
  customer_id: string;
  customer_name: string;
  /** Typed in by name on the trip, or no customer recorded (e.g. a return trip). */
  is_custom: boolean;
  /** Per Cost/KM mode: diesel = km × diesel ₹/km, truck_cost = km × Cost/KM (diesel
   *  included); *_missing = trips with km but no figure in that mode (counted as ₹0). */
  diesel: Record<CostMode, number>;
  diesel_missing: Record<CostMode, number>;
  truck_cost: Record<CostMode, number>;
  cost_missing: Record<CostMode, number>;

  trip_count: number;
  flagged_trip_count: number;
  total_revenue: number;
  total_expense: number;
  total_profit: number;
  profit_margin_pct: number;
  total_km: number;
  routes: {
    route: string;
    trip_count: number;
    revenue: number;
    expense: number;
    profit: number;
    margin_pct: number;
    avg_km: number;
    counted_trip_count: number;
    /** Per Cost/KM mode: diesel = km × diesel ₹/km, truck_cost = km × Cost/KM (diesel
     *  included); *_missing = trips with km but no figure in that mode (counted as ₹0). */
    diesel: Record<CostMode, number>;
    diesel_missing: Record<CostMode, number>;
    truck_cost: Record<CostMode, number>;
    cost_missing: Record<CostMode, number>;
  }[];
  recent_trips: {
    trip_id: string;
    date: string | null;
    route: string;
    revenue: number;
    expense: number;
    profit: number;
    margin_pct: number;
    km: number;
    // Under review by an Auditor — shown for context, but excluded from this
    // customer's totals (see excluded_from_totals) until resolved.
    flagged_for_recheck: boolean;
    flagged_remark: string | null;
    excluded_from_totals: boolean;
    /** Per Cost/KM mode; null = no figure for this trip's truck in that mode. */
    diesel: Record<CostMode, number | null>;
    truck_cost: Record<CostMode, number | null>;
  }[];
};

/** One past trip in Customer Insights. final_profit is null without cost data. */
/** Customer Insights' colour for a profit — see backend profit_level. */
export type ProfitLevel = "top" | "strong" | "good" | "thin" | "zero" | "small_loss" | "mid_loss" | "big_loss";

/** Money fields are only sent to Admin (RouteInsights.show_money); everyone
 *  else gets profit_level and the ranking order. */
export type RouteInsightTrip = {
  trip_id: number;
  trip_id_str: string;
  date: string | null;
  customer_name: string;
  origin: string;
  destination: string;
  container: string;
  driver_id: string | null;
  driver_name: string;
  driver_left: boolean;
  vehicle_id: string | null;
  truck_registration: string;
  truck_removed: string | null;
  km: number;
  profit_level: ProfitLevel | null;
  revenue?: number;
  trip_expense?: number;
  cost_per_km?: number | null;
  truck_cost?: number | null;
  final_profit?: number | null;
  margin_pct?: number | null;
};

/** A truck or driver ranked by average Final Profit per trip. */
export type RouteInsightRank = {
  id: string;
  name: string;
  trip_count: number;
  loss_trips: number;
  profit_trips: number;
  profit_level: ProfitLevel | null;
  total_profit?: number;
  avg_profit?: number;
  avg_margin_pct?: number | null;
};

export type RouteInsightCostTruck = {
  truck_id: string;
  registration_number: string;
  manufacturer: string;
  /** Cheapest / middle / costliest third of the fleet to run. */
  cost_band: "low" | "mid" | "high";
  profit_level: ProfitLevel | null;
  cost_per_km?: number;
  est_cost?: number | null;
  est_profit?: number | null;
  status: "Available" | "On a trip" | "No driver";
  driver_name: string | null;
};

/** GET /trips/route-insights — see backend get_route_insights. */
export type RouteInsights = {
  mode: string;
  /** True for Admin only — the ₹ figures are in the response. */
  show_money: boolean;
  route: {
    label: string; origin: string; destination: string;
    est_km: number | null; km_source: string | null;
    est_hire: number | null; hire_source: string | null;
    est_expense: number | null; expense_source: string | null;
  };
  trips: { this_route: RouteInsightTrip[]; other_customers: RouteInsightTrip[]; other_routes: RouteInsightTrip[] };
  trucks: { this_route: RouteInsightRank[]; other_customers: RouteInsightRank[] };
  drivers: { this_route: RouteInsightRank[]; other_customers: RouteInsightRank[] };
  cost_trucks: RouteInsightCostTruck[];
  trucks_without_cost: number;
};

export type CustomerTopProfitableTrip = {
  trip_id: number;
  trip_id_str: string;
  date: string | null;
  route: string;
  driver_id: string | null;
  driver_name: string;
  vehicle_id: string | null;
  truck_registration: string;
  revenue: number;
  expense: number;
  profit: number;
  margin_pct: number;
  km: number;
  on_route: boolean;
};

export type TruckCostPerKmRanking = {
  truck_db_id: string;
  truck_id: string;
  registration_number: string;
  manufacturer: string;
  // Fuel + tyre + maintenance per km — what the ranking is sorted
  // by. Excludes EMI/compliance (financing/legal costs, not efficiency).
  efficiency_cost_per_km: number;
  // efficiency_cost_per_km + compliance + EMI — shown for reference only.
  total_cost_per_km: number;
  breakdown: {
    fuel_per_km: number;
    tyre_per_km: number;
    maintenance_per_km: number;
    compliance_per_km: number;
    emi_per_km: number;
  };
};

/** A truck manufacturer (Truck's AdBlue History → Manufacturers). The "AdBlue" names are
 * historical — this list used to be managed on the AdBlue page. */
export type AdBlueStats = { kmPerLitre: number | null; pricePerLitre: number | null; costPerKm: number | null };

export type AdBlueManufacturer = {
  id: string;
  name: string;
  defaultPricePerLitre: string;
  createdAt?: string;
  updatedAt?: string;
};

function toAdBlueManufacturer(b: B): AdBlueManufacturer {
  return {
    id: String(b.id),
    name: b.name ?? "",
    defaultPricePerLitre: String(b.default_price_per_litre ?? "0"),
    createdAt: b.created_at ?? undefined,
    updatedAt: b.updated_at ?? undefined,
  };
}

export type AdBlueEditEventType = "Manufacturer Created" | "Manufacturer Edited" | "Manufacturer Deleted";

// One row in the Edit History on Truck's AdBlue History → Manufacturers.
export type AdBlueEditEventRow = {
  id: string;
  category: "Manufacturer";
  label: string;
  event: AdBlueEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const adblueApi = {
  listEditEvents: (): Promise<AdBlueEditEventRow[]> =>
    req<B[]>(`/maintenance/adblue/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: String(r.id),
        category: "Manufacturer",
        label: String(r.label ?? ""),
        event: String(r.event) as AdBlueEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  listManufacturers: () =>
    req<B[]>("/maintenance/adblue-manufacturers").then((d) => mapList(d, toAdBlueManufacturer)),
  /** Every truck's AdBlue km per litre (from Truck's AdBlue History, like Fuel
   *  History's mileage), its manufacturer's AdBlue price and the AdBlue ₹/km. Keyed by trucks.id. */
  getAllStats: (): Promise<Record<string, AdBlueStats>> =>
    rawReq<Record<string, { km_per_litre: number | null; price_per_litre: number | null; cost_per_km: number | null }>>("/maintenance/adblue-stats/all")
      .then((d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, {
        kmPerLitre: v.km_per_litre, pricePerLitre: v.price_per_litre, costPerKm: v.cost_per_km,
      }]))),
  /** pricePerLitre: the manufacturer's AdBlue cost per litre (null = not set). */
  createManufacturer: (name: string, pricePerLitre: number | null) =>
    req<B>("/maintenance/adblue-manufacturers", {
      method: "POST",
      body: JSON.stringify({ name, default_price_per_litre: pricePerLitre }),
    }).then((d) => convert(d, toAdBlueManufacturer)),
  updateManufacturer: (id: string, name: string, pricePerLitre: number | null) =>
    req<B>(`/maintenance/adblue-manufacturers/${id}`, {
      method: "PUT",
      body: JSON.stringify({ name, default_price_per_litre: pricePerLitre }),
    }).then((d) => convert(d, toAdBlueManufacturer)),
  deleteManufacturer: (id: string) =>
    req<void>(`/maintenance/adblue-manufacturers/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// AdBlue Logs API (Truck's Adblue History — a record only)
// ---------------------------------------------------------------------------

function toAdBlueLog(b: B): AdBlueLog {
  return {
    id: String(b.id),
    truckId: String(b.truck_id),
    date: b.date ?? "",
    odometer: String(b.odometer ?? ""),
    litres: String(b.litres ?? ""),
    pricePerLitre: String(b.price_per_litre ?? ""),
    totalCost: String(b.total_cost ?? ""),
    fillingLocation: b.supplier ?? null,
    remarks: b.remarks ?? null,
    enteredByName: b.entered_by_name ?? null,
    createdAt: b.created_at ?? null,
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

// One row in the Edit History on Truck's Adblue History.
export type AdBlueLogEditEventRow = {
  id: string;
  label: string;
  event: "Log Created" | "Log Edited" | "Log Deleted";
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const adblueLogsApi = {
  listLogs: (truckId?: string) =>
    rawReq<B[]>(`/maintenance/adblue-logs${truckId ? `?truck_id=${truckId}` : ""}`).then((d) => mapList(d, toAdBlueLog)),
  listEditEvents: (): Promise<AdBlueLogEditEventRow[]> =>
    rawReq<B[]>("/maintenance/adblue-logs/edit-events").then((rows) =>
      rows.map((r) => ({
        id: String(r.id),
        label: String(r.label ?? ""),
        event: String(r.event) as AdBlueLogEditEventRow["event"],
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  createLog: (log: Omit<AdBlueLog, "id" | "createdAt" | "enteredByName" | "version">) =>
    req<B>("/maintenance/adblue-logs", {
      method: "POST",
      body: JSON.stringify({
        truck_id: parseInt(log.truckId),
        date: log.date,
        odometer: parseInt(log.odometer),
        litres: parseFloat(log.litres),
        price_per_litre: parseFloat(log.pricePerLitre),
        total_cost: parseFloat(log.totalCost),
        supplier: log.fillingLocation || null,
        remarks: log.remarks || null,
      }),
    }).then((d) => convert(d, toAdBlueLog)),
  updateLog: (id: string, log: Omit<AdBlueLog, "id" | "createdAt" | "enteredByName" | "truckId">) =>
    req<B>(`/maintenance/adblue-logs/${id}`, {
      method: "PUT",
      body: JSON.stringify({
        client_version: log.version,
        date: log.date,
        odometer: parseInt(log.odometer),
        litres: parseFloat(log.litres),
        price_per_litre: parseFloat(log.pricePerLitre),
        total_cost: parseFloat(log.totalCost),
        supplier: log.fillingLocation || null,
      }),
    }).then((d) => convert(d, toAdBlueLog)),
  deleteLog: (id: string) => req<void>(`/maintenance/adblue-logs/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// Tyre API
// ---------------------------------------------------------------------------

export type TyreInventoryEditEventType = "Tyre Created" | "Tyre Edited" | "Tyre Deleted" | "Tyre Restored";

// One row in the page-wide "Edit History" log on Tyre Inventory — every
// Create/Edit/Delete/Restore ever logged, across every tyre stock record.
export type TyreInventoryEditEventRow = {
  id: number;
  tyreDbId: string;
  tyreNumber: string;
  brand: string;
  event: TyreInventoryEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type TyreFitmentEventType = "Tyre Fitted" | "Tyre Removed";

// One row in the page-wide "Edit History" log on Tyre Management — every
// fit/remove (including each half of a position swap) ever logged, derived
// from TyreFitmentRecord.
export type TyreFitmentEventRow = {
  id: string;
  truckDbId: string;
  truckIdStr: string;
  registrationNumber: string;
  tyreDbId: string;
  tyreNumber: string;
  position: string;
  event: TyreFitmentEventType;
  actorName: string;
  eventDate: string | null;
  remark: string | null;
};

export type ActivityEventRow = {
  id: number;
  createdAt: string;
  userName: string;
  role: string | null;
  kind: string;
  method: string | null;
  route: string;
  label: string | null;
  /** The plain name of a save/delete ("Trip sheet rejected"), when known. */
  action?: string | null;
  status: number | null;
  durationMs: number | null;
  ip: string | null;
};

export type ActivitySummaryRow = {
  userName: string;
  role: string | null;
  firstAt: string | null;
  lastAt: string | null;
  activeMinutes: number;
  saves: number;
  deletes: number;
  exports: number;
  logins: number;
  failedLogins: number;
  views: number;
  clicks: number;
  reads: number;
  total: number;
};

export type ActivityEventFilters = {
  dateFrom?: string;
  dateTo?: string;
  user?: string;
  kinds?: string[];
  role?: string;
  route?: string;
  failedOnly?: boolean;
  afterId?: number;
  offset?: number;
  limit?: number;
};

export type ActivityTimelineItem = {
  time: string;
  type: string;
  kind: string;
  method: string | null;
  route: string;
  label: string | null;
  /** The plain name of a save/delete ("Trip sheet rejected"), when known. */
  action?: string | null;
  status: number | null;
  count: number | null;
  last?: string | null;
  ip?: string | null;
};

export type ActivityAlert = {
  type: string;
  severity: "high" | "medium" | "low";
  userName: string;
  at: string | null;
  message: string;
};

export type ActivityOverview = {
  day: string;
  activeUsers: number;
  failedActions: number;
  hourly: { hour: number; saves: number; deletes: number; exports: number; logins: number; views: number; clicks: number; reads: number }[];
  topScreens: { route: string; views: number; users: number }[];
  online: { userName: string; role: string | null; status: "active" | "idle"; lastAt: string | null; screen: string | null }[];
  alerts: ActivityAlert[];
};

function activityFilterParams(filters: ActivityEventFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.dateFrom) params.set("date_from", filters.dateFrom);
  if (filters.dateTo) params.set("date_to", filters.dateTo);
  if (filters.user) params.set("user", filters.user);
  if (filters.kinds && filters.kinds.length) params.set("kind", filters.kinds.join(","));
  if (filters.role) params.set("role", filters.role);
  if (filters.route) params.set("route", filters.route);
  if (filters.failedOnly) params.set("failed_only", "true");
  return params;
}

// Reads below use rawReq, not the cached req(): the Activity Log refreshes on
// every live push, and a 12s-fresh cache would show the previous numbers.
export type WorkReportPerson = {
  key: string;
  name: string;
  role: string;
  status: string;
  shiftIn: string | null;
  shiftOut: string | null;
  markedMinutes: number | null;
  activeMinutes: number;
  workCount: number;
  workDone: { work: string; count: number }[];
  /** `date` is set on a date-range report. */
  details: { time: string; work: string; group: string; record: string | null; date?: string }[];
  gaps: { from: string; to: string; minutes: number; date?: string }[];
  longestGapMinutes: number;
  summary: string;
  /** Date-range report only: the day-by-day table and days marked Present. */
  days?: WorkReportDay[];
  daysPresent?: number;
};

export type WorkReportDay = {
  date: string; status: string; shiftIn: string | null; shiftOut: string | null;
  markedMinutes: number | null; activeMinutes: number; workCount: number; longestGapMinutes: number;
};

export type WorkReport = {
  day: string; live: boolean; saved: boolean; limited: boolean; staff: WorkReportPerson[];
  /** Set on a date-range report. */
  range: { from: string; to: string; days: number } | null;
};

function toWorkReport(b: B): WorkReport {
  return {
    day: b.day, live: b.live, saved: b.saved, limited: b.limited, range: b.range ?? null,
    staff: (b.staff as B[]).map((p) => ({
      key: p.key, name: p.name, role: p.role, status: p.status,
      shiftIn: p.shift_in ?? null, shiftOut: p.shift_out ?? null,
      markedMinutes: p.marked_minutes ?? null, activeMinutes: p.active_minutes, workCount: p.work_count,
      workDone: p.work_done, details: p.details, gaps: p.gaps,
      longestGapMinutes: p.longest_gap_minutes, summary: p.summary,
      daysPresent: p.days_present,
      days: (p.days as B[] | undefined)?.map((d) => ({
        date: d.date, status: d.status, shiftIn: d.shift_in ?? null, shiftOut: d.shift_out ?? null,
        markedMinutes: d.marked_minutes ?? null, activeMinutes: d.active_minutes, workCount: d.work_count,
        longestGapMinutes: d.longest_gap_minutes,
      })),
    })),
  };
}

export type DailySummaryLine = { text: string; href: string | null };
export type DailySummary = {
  day: string;
  dayLabel: string;
  todayLabel: string;
  builtAt: string;
  headline: string;
  attention: DailySummaryLine[];
  sections: { key: string; title: string; icon: string; lines: DailySummaryLine[] }[];
  today: DailySummaryLine[];
  metrics: Record<string, number>;
};

function toDailySummary(b: B | null): DailySummary | null {
  if (!b) return null;
  return {
    day: b.day, dayLabel: b.day_label, todayLabel: b.today_label, builtAt: b.built_at, headline: b.headline,
    attention: b.attention, sections: b.sections, today: b.today, metrics: b.metrics,
  };
}

/** Admin morning summary — not cached: the morning one is fixed, Refresh must be live. */
export const dailySummaryApi = {
  get: () => rawReq<{ summary: B | null }>("/daily-summary").then((r) => toDailySummary(r.summary)),
  live: () => rawReq<{ summary: B | null }>("/daily-summary/live").then((r) => toDailySummary(r.summary)),
};

// ── Overview → Quick Summary (backend/quick_summary.py) ─────────────────────
/** One "Last …" line: what happened last in a department, from its own records. */
export type QuickSummaryRow = {
  label: string;
  /** UTC ISO ("…Z"), or a plain date when dateOnly. null = nothing recorded yet. */
  at: string | null;
  date_only: boolean;
  record: string | null;
  text: string | null;
  by: string | null;
  href: string | null;
  /** Longer than its usual gap (Sundays not counted). */
  quiet: boolean;
  quiet_hours: number | null;
  /** A date still to come (next EMI, next expiry). */
  upcoming: boolean;
  empty: boolean;
};
export type QuickSummaryStat = { label: string; value: string | number; href: string | null; tone: "warn" | "danger" | null; hint: string | null };
export type QuickSummaryDepartment = {
  key: string; title: string; href: string | null; rows: QuickSummaryRow[]; now: QuickSummaryStat[];
  last_at: string | null; quiet: boolean; error?: boolean;
};
export type QuickSummary = {
  built_at: string;
  today: string;
  pulse: {
    last: { at: string; by: string; role: string | null; work: string; record: string | null; group: string } | null;
    online: { name: string | null; role: string | null; status: "active" | "idle"; screen: string | null; last_at: string | null }[];
    trucks: { on_road: number; total: number };
    staff: { present: number; total: number };
    drivers: { at_work: number; total: number };
  };
  today_counts: { key: string; label: string; today: number; yesterday: number; href: string }[];
  quiet: { department: string; label: string; at: string | null; href: string | null }[];
  departments: QuickSummaryDepartment[];
};

export const quickSummaryApi = {
  // Not cached: always the live picture.
  get: () => rawReq<QuickSummary>("/quick-summary"),
};

export type PresenceStatus = "active" | "idle" | "offline";
export type Presence = {
  people: Record<string, { status: PresenceStatus; screen: string | null; lastAt: string | null }>;
  /** Group conversation id → how many of its members are online. */
  groups: Record<string, number>;
};

export const activityApi = {
  // Not cached: always the live picture.
  presence: (): Promise<Presence> =>
    rawReq<{ people: Record<string, { status: PresenceStatus; screen: string | null; last_at: string | null }>; groups: Record<string, number> }>(
      "/activity/presence",
    ).then((b) => ({
      people: Object.fromEntries(Object.entries(b.people).map(([k, p]) => [k, { status: p.status, screen: p.screen, lastAt: p.last_at }])),
      groups: b.groups,
    })),
  // Not cached: a saved day never changes, and today's must always be current.
  workReport: (day: string): Promise<WorkReport> =>
    rawReq<B>(`/activity/work-report?day=${encodeURIComponent(day)}`).then((d) => convert(d, toWorkReport)),
  workReportRange: (from: string, to: string): Promise<WorkReport> =>
    rawReq<B>(`/activity/work-report/range?${new URLSearchParams({ from_date: from, to_date: to })}`).then((d) => convert(d, toWorkReport)),
  // Page views and clicks, sent in batches by useActivityTracking.
  // keepalive=true for the pagehide flush — a plain fetch is routinely
  // cancelled by the browser mid-flight once the page is being torn down;
  // keepalive is what's actually guaranteed to survive that.
  sendBatch: (events: { kind: string; route: string; label?: string }[], keepalive = false) =>
    req<void>("/activity/batch", { method: "POST", body: JSON.stringify({ events }), keepalive }),
  events: (filters: ActivityEventFilters) => {
    const params = activityFilterParams(filters);
    if (filters.afterId != null) params.set("after_id", String(filters.afterId));
    if (filters.offset) params.set("offset", String(filters.offset));
    params.set("limit", String(filters.limit ?? 200));
    return rawReq<Record<string, unknown>[]>(`/activity/events?${params.toString()}`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        createdAt: String(r.created_at),
        userName: String(r.user_name ?? ""),
        role: (r.role as string | null) ?? null,
        kind: String(r.kind),
        method: (r.method as string | null) ?? null,
        route: String(r.route),
        label: (r.label as string | null) ?? null,
        action: (r.action as string | null) ?? null,
        status: (r.status as number | null) ?? null,
        durationMs: (r.duration_ms as number | null) ?? null,
        ip: (r.ip as string | null) ?? null,
      })) as ActivityEventRow[],
    );
  },
  // Total matching the same filters, for the Events page numbers.
  eventsCount: (filters: ActivityEventFilters) =>
    rawReq<{ total: number }>(`/activity/events/count?${activityFilterParams(filters).toString()}`).then((r) =>
      Number(r.total ?? 0),
    ),
  // One employee's day in time order: events and read counts merged.
  timeline: (userName: string, day: string) => {
    const params = new URLSearchParams({ user_name: userName, day });
    return rawReq<ActivityTimelineItem[]>(`/activity/timeline?${params.toString()}`);
  },
  overview: (day: string) =>
    rawReq<Record<string, unknown>>(`/activity/overview?day=${encodeURIComponent(day)}`).then((d) => {
      const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
      return {
        day: String(d.day ?? day),
        activeUsers: Number(d.active_users ?? 0),
        failedActions: Number(d.failed_actions ?? 0),
        hourly: list(d.hourly).map((h) => ({
          hour: Number(h.hour),
          saves: Number(h.saves ?? 0),
          deletes: Number(h.deletes ?? 0),
          exports: Number(h.exports ?? 0),
          logins: Number(h.logins ?? 0),
          views: Number(h.views ?? 0),
          clicks: Number(h.clicks ?? 0),
          reads: Number(h.reads ?? 0),
        })),
        topScreens: list(d.top_screens).map((s) => ({
          route: String(s.route ?? ""),
          views: Number(s.views ?? 0),
          users: Number(s.users ?? 0),
        })),
        online: list(d.online).map((o) => ({
          userName: String(o.user_name ?? ""),
          role: (o.role as string | null) ?? null,
          status: o.status === "active" ? "active" : "idle",
          lastAt: (o.last_at as string | null) ?? null,
          screen: (o.screen as string | null) ?? null,
        })),
        alerts: list(d.alerts).map((a) => ({
          type: String(a.type ?? ""),
          severity: (a.severity === "high" || a.severity === "medium" ? a.severity : "low") as ActivityAlert["severity"],
          userName: String(a.user_name ?? ""),
          at: (a.at as string | null) ?? null,
          message: String(a.message ?? ""),
        })),
      } as ActivityOverview;
    }),
  summary: (day: string) =>
    rawReq<Record<string, unknown>[]>(`/activity/summary?day=${encodeURIComponent(day)}`).then((rows) =>
      rows.map((r) => ({
        userName: String(r.user_name ?? ""),
        role: (r.role as string | null) ?? null,
        firstAt: (r.first_at as string | null) ?? null,
        lastAt: (r.last_at as string | null) ?? null,
        activeMinutes: Number(r.active_minutes ?? 0),
        saves: Number(r.saves ?? 0),
        deletes: Number(r.deletes ?? 0),
        exports: Number(r.exports ?? 0),
        logins: Number(r.logins ?? 0),
        failedLogins: Number(r.failed_logins ?? 0),
        views: Number(r.views ?? 0),
        clicks: Number(r.clicks ?? 0),
        reads: Number(r.reads ?? 0),
        total: Number(r.total ?? 0),
      })) as ActivitySummaryRow[],
    ),
};

// Shared quick-pick remarks for the Manage Tyres dialog (Attachment, Removal, Swap).
export const tyreRemarkPresetApi = {
  list: () => req<TyreRemarkPreset[]>("/tyre-remark-presets"),
  create: (scenario: TyreRemarkScenario, text: string) =>
    req<TyreRemarkPreset>("/tyre-remark-presets", {
      method: "POST",
      body: JSON.stringify({ scenario, text }),
    }),
  remove: (id: number) => req<void>(`/tyre-remark-presets/${id}`, { method: "DELETE" }),
};

export const tyreApi = {
  listInventory: () => req<B[]>("/tyre-inventory").then((d) => mapList(d, toTyreInventory)),
  // Moves a tyre to the Retread Queue (same record, marked — not copied).
  flagForRetread: (id: string) => req<B>(`/tyre-inventory/${id}/flag-retread`, { method: "POST" }).then((d) => convert(d, toTyreInventory)),
  listRetreadQueue: () => req<B[]>("/tyre-inventory/retread-queue").then((d) => mapList(d, toTyreInventory)),
  // "Flag as Discarded" — writes a tyre off with a required reason.
  flagForDiscard: (id: string, reason: string) =>
    req<B>(`/tyre-inventory/${id}/flag-discard`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }).then((d) => convert(d, toTyreInventory)),
  listDiscarded: () => req<B[]>("/tyre-inventory/discarded").then((d) => mapList(d, toTyreInventory)),
  // Moves a discarded tyre back into Tyre Inventory.
  restoreFromDiscard: (id: string) =>
    req<B>(`/tyre-inventory/${id}/restore-from-discard`, { method: "POST" }).then((d) => convert(d, toTyreInventory)),
  // Everything recorded about one tyre: current record, first-added date and every move.
  getTyreData: (id: string) =>
    req<B>(`/tyre-inventory/${id}/data`).then((d) => ({
      tyre: toTyreInventory(d.tyre),
      addedToInventoryAt: d.added_to_inventory_at ?? null,
      movements: (d.movements ?? []).map((m: B) => ({
        id: m.id,
        event: m.event,
        actorName: m.actor_name ?? "",
        actorRole: m.actor_role ?? null,
        retreadCost: m.retread_cost != null ? String(m.retread_cost) : null,
        expectedRange: m.expected_range ?? null,
        retreadCount: m.retread_count ?? null,
        retreadDoneBy: m.retread_done_by ?? null,
        retreadByType: m.retread_by_type ?? null,
        vendorId: m.vendor_id != null ? String(m.vendor_id) : null,
        invoiceNumber: m.invoice_number ?? null,
        invoiceDate: m.invoice_date ?? null,
        proofFileName: m.proof_file_name ?? null,
        proofSizeBytes: m.proof_size_bytes ?? null,
        createdAt: m.created_at,
      })),
    }) as TyreData),
  // Moves a retread-queue tyre back to inventory; its retread cost becomes purchase cost.
  // Who did it, the invoice and the proof go in ONE request (multipart), so
  // the move and its proof are saved together or not at all.
  moveToInventory: async (id: string, v: RetreadMoveInput): Promise<TyreInventoryItem> => {
    const form = new FormData();
    form.append("retread_cost", v.retreadCost);
    form.append("expected_range", String(parseInt(v.expectedRange, 10)));
    form.append("retread_by_type", v.retreadByType);
    form.append("vendor_id", v.retreadByType === "Vendor" ? v.vendorId : "");
    form.append("retread_done_by", v.retreadByType === "Individual" ? v.retreadDoneBy.trim() : "");
    form.append("invoice_number", v.invoiceNumber.trim());
    form.append("invoice_date", v.invoiceDate);
    if (v.proof) form.append("proof", v.proof, v.proof.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/tyre-inventory/${id}/move-to-inventory`, { method: "POST", headers: authHeaders(), body: form });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not move the tyre: HTTP ${res.status}`));
    cacheInvalidate("/tyre-inventory");
    return toTyreInventory(await res.json());
  },
  /** One retread's Proof of Payment/Invoice — add/replace afterwards, view, remove (Admin). */
  uploadRetreadProof: async (tyreId: string, eventId: string | number, file: File): Promise<void> => {
    const form = new FormData();
    form.append("file", file, file.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/tyre-inventory/${tyreId}/retreads/${eventId}/proof`, { method: "POST", headers: authHeaders(), body: form });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Upload failed: HTTP ${res.status}`));
    cacheInvalidate("/tyre-inventory");
  },
  fetchRetreadProofBlob: async (tyreId: string, eventId: string | number): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/tyre-inventory/${tyreId}/retreads/${eventId}/proof`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the file: HTTP ${res.status}`));
    return res.blob();
  },
  deleteRetreadProof: (tyreId: string, eventId: string | number) =>
    req<B>(`/tyre-inventory/${tyreId}/retreads/${eventId}/proof`, { method: "DELETE" }).then(() => undefined),
  // Page-wide "Edit History" log on Tyre Inventory — every Create/Edit/
  // Delete/Restore across every tyre stock record.
  listInventoryEditEvents: (): Promise<TyreInventoryEditEventRow[]> =>
    req<B[]>(`/tyre-inventory/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        tyreDbId: String(r.tyre_id ?? ""),
        tyreNumber: String(r.tyre_number ?? ""),
        brand: String(r.brand ?? ""),
        event: String(r.event) as TyreInventoryEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  // Page-wide "Edit History" log on Tyre Management — every fit/remove
  // across every truck, derived from TyreFitmentRecord.
  listFitmentEvents: (): Promise<TyreFitmentEventRow[]> =>
    req<B[]>(`/tyre-fitment/events`).then((rows) =>
      rows.map((r) => ({
        id: String(r.id),
        truckDbId: String(r.truck_id ?? ""),
        truckIdStr: String(r.truck_id_str ?? ""),
        registrationNumber: String(r.registration_number ?? ""),
        tyreDbId: String(r.tyre_id ?? ""),
        tyreNumber: String(r.tyre_number ?? ""),
        position: String(r.position ?? ""),
        event: String(r.event) as TyreFitmentEventType,
        actorName: String(r.actor_name ?? ""),
        eventDate: (r.event_date as string | null) ?? null,
        remark: (r.remark as string | null) ?? null,
      }))
    ),
  availableInventory: () => req<B[]>("/tyre-inventory/available").then((d) => mapList(d, toTyreInventory)),
  createTyre: (tyre: TyreInventoryItem) =>
    req<B>("/tyre-inventory", { method: "POST", body: JSON.stringify(fromTyreInventory(tyre)) }).then((d) => convert(d, toTyreInventory)),
  updateTyre: (dbId: string, tyre: TyreInventoryItem) =>
    req<B>(`/tyre-inventory/${dbId}`, { method: "PUT", body: JSON.stringify(fromTyreInventory(tyre)) }).then((d) => convert(d, toTyreInventory)),
  deleteTyre: (dbId: string) => req<void>(`/tyre-inventory/${dbId}`, { method: "DELETE" }),
  restore: (dbId: string) => req<B>(`/tyre-inventory/${dbId}/restore`, { method: "POST" }).then((d) => convert(d, toTyreInventory)),
  // -- Proof of Payment/Invoice (one PDF or image per tyre, 15 MB) -----------
  uploadProof: async (dbId: string, file: File): Promise<TyreInventoryItem> => {
    const form = new FormData();
    form.append("file", file, file.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/tyre-inventory/${dbId}/proof`, { method: "POST", headers: authHeaders(), body: form });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Upload failed: HTTP ${res.status}`));
    return toTyreInventory(await res.json());
  },
  /** Fetched with the auth header (never a token in the URL), returned as a blob. */
  fetchProofBlob: async (dbId: string): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/tyre-inventory/${dbId}/proof`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the file: HTTP ${res.status}`));
    return res.blob();
  },
  deleteProof: (dbId: string) =>
    rawReq<B>(`/tyre-inventory/${dbId}/proof`, { method: "DELETE" }).then((d) => convert(d, toTyreInventory)),
  removePermanent: (dbId: string) => req<void>(`/tyre-inventory/${dbId}/permanent`, { method: "DELETE" }),
  listDeletedIds: () => req<number[]>("/tyre-inventory/deleted-ids"),
  getTyreHistory: (dbId: string) => req<B[]>(`/tyre-inventory/${dbId}/history`).then((d) => mapList(d, toTyreFitment)),

  listFitments: (truckId?: string, activeOnly?: boolean) => {
    const params = new URLSearchParams();
    if (truckId) params.set("truck_id", truckId);
    if (activeOnly) params.set("active_only", "true");
    return req<B[]>(`/tyre-fitment?${params}`).then((d) => mapList(d, toTyreFitment));
  },
  fitTyre: (tyreDbId: string, truckDbId: string, position: string, fittedOdometer: number, fittedDate: string, fittedRemark?: string) =>
    req<B>("/tyre-fitment", {
      method: "POST",
      body: JSON.stringify({
        tyre_id: parseInt(tyreDbId), truck_id: parseInt(truckDbId), position,
        fitted_odometer: fittedOdometer, fitted_date: fittedDate,
        fitted_remark: fittedRemark || null,
      }),
    }).then((d) => convert(d, toTyreFitment)),
  removeTyre: (fitmentId: string, removedOdometer: number, removedDate: string, removalRemark: string) =>
    req<B>(`/tyre-fitment/${fitmentId}/remove`, {
      method: "PATCH",
      body: JSON.stringify({ removed_odometer: removedOdometer, removed_date: removedDate, removal_remark: removalRemark }),
    }).then((d) => convert(d, toTyreFitment)),
  // Removes several tyres from one truck, all or nothing. An empty fitmentIds list removes every fitted tyre on the truck.
  removeTyresBulk: (truckId: string, fitmentIds: string[], removedOdometer: number, removedDate: string, removalRemark: string) =>
    req<B[]>("/tyre-fitment/remove-bulk", {
      method: "POST",
      body: JSON.stringify({
        truck_id: parseInt(truckId, 10),
        fitment_ids: fitmentIds.map((id) => parseInt(id, 10)),
        removed_odometer: removedOdometer,
        removed_date: removedDate,
        removal_remark: removalRemark,
      }),
    }).then((rows) => mapList(rows, toTyreFitment)),
  swapPositions: (truckDbId: string, pairs: [string, string][], odometer: number, remark: string, date: string) =>
    req<B[]>("/tyre-fitment/swap", {
      method: "POST",
      body: JSON.stringify({
        truck_id: parseInt(truckDbId),
        pairs: pairs.map(([a, b]) => ({ position_a: a, position_b: b })),
        odometer,
        remark,
        date,
      }),
    }).then((d) => mapList(d, toTyreFitment)),
};

// ---------------------------------------------------------------------------
// Finance API
// ---------------------------------------------------------------------------

export type EmiRecordEditEventType = "EMI Created" | "EMI Edited" | "EMI Deleted";

// One row in the page-wide "Edit History" log on EMI Tracking — every
// Create/Edit/Delete ever logged, across every EMI record.
export type EmiRecordEditEventRow = {
  id: number;
  emiId: number;
  emiName: string;
  truckRegistration: string | null;
  event: EmiRecordEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type CompensationEditEventType = "Transaction Added" | "Transaction Deleted";

// One row in the page-wide "Edit History" log shared by the Driver
// Compensation and Staff Compensation pages (filtered by personType).
export type CompensationEditEventRow = {
  id: number;
  personType: "driver" | "staff";
  personId: number;
  personName: string | null;
  txType: "Advance" | "Salary";
  amount: string;
  txDate: string | null;
  event: CompensationEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

/** One day of Cleaner / Workshop Batta (see backend finance._daily_batta_rows). */
/** A trip sheet's halt days (Close Trip → Halt Information) and the pay worked out there. */
export type TripHaltRow = {
  date: string | null;
  trip_id: string;
  truck_registration: string | null;
  company_days: number;
  party_days: number;
  amount: number;
};

export type BattaRow = {
  date: string;
  status: string;
  container_specification: string | null;
  truck_id: string | null;
  truck_registration: string | null;
  truck_source: string;
  branch: string | null;
  rate: number;
  amount: number;
  note: string | null;
};

/** One part of a driver's Salary Record (backend finance.salary_statement); rows vary by part. */
export type SalaryStatementPart = {
  key: "trips" | "halt" | "cleaner" | "workshop" | "workshopAdvance";
  label: string;
  sign: 1 | -1;
  unit: string;
  amount: number;
  count: number;
  rows: any[];
};
export type SalaryStatement = { driverId: string; fromDate: string | null; toDate: string | null; parts: SalaryStatementPart[]; netPayable: number };

export type DetentionStatus = "Not billed" | "Missed on invoice" | "Invoice waived" | "Billed" | "Paid";
export type DetentionRow = {
  tripDbId: number;
  tripId: string;
  customer: string;
  completedDate: string | null;
  partyDays: number;
  amount: number;
  invoiceNo: string | null;
  invoiceDate: string | null;
  billedAmount: number;
  status: DetentionStatus;
  paidOn: string | null;
  paidAmount: number | null;
  paidNote: string | null;
  paidBy: string | null;
  paidSavedAt: string | null;
  proofFileName: string | null;
  proofSizeBytes: number | null;
};
export type DetentionTotals = {
  outstandingAmount: number; outstandingTrips: number; missedOnInvoice: number;
  billedTrips: number; billedAmount: number; paidAmount: number; paidThisMonth: number;
};

function toDetentionRow(r: B): DetentionRow {
  return {
    tripDbId: r.trip_db_id, tripId: r.trip_id, customer: r.customer, completedDate: r.completed_date,
    partyDays: r.party_days, amount: r.amount, invoiceNo: r.invoice_no, invoiceDate: r.invoice_date,
    billedAmount: r.billed_amount, status: r.status, paidOn: r.paid_on, paidAmount: r.paid_amount,
    paidNote: r.paid_note, paidBy: r.paid_by, paidSavedAt: r.paid_saved_at,
    proofFileName: r.proof_file_name, proofSizeBytes: r.proof_size_bytes,
  };
}

/** Customer Detention (party halt) — backend routers/party_halt.py. Not cached. */
export const detentionApi = {
  list: (): Promise<{ rows: DetentionRow[]; totals: DetentionTotals }> =>
    rawReq<B>("/party-halt").then((b) => ({
      rows: (b.rows as B[]).map(toDetentionRow),
      totals: {
        outstandingAmount: b.totals.outstanding_amount, outstandingTrips: b.totals.outstanding_trips,
        missedOnInvoice: b.totals.missed_on_invoice, billedTrips: b.totals.billed_trips, billedAmount: b.totals.billed_amount,
        paidAmount: b.totals.paid_amount, paidThisMonth: b.totals.paid_this_month,
      },
    })),
  /** Multipart: the date received, an optional amount and note, and an optional proof file. */
  markPaid: async (tripDbId: number, v: { receivedOn: string; amount: string; note: string; proof: File | null }): Promise<DetentionRow> => {
    const form = new FormData();
    form.append("received_on", v.receivedOn);
    if (v.amount.trim()) form.append("amount", v.amount.trim());
    if (v.note.trim()) form.append("note", v.note.trim());
    if (v.proof) form.append("proof", v.proof, v.proof.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/party-halt/${tripDbId}/paid`, { method: "POST", headers: authHeaders(), body: form });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not save: HTTP ${res.status}`));
    return toDetentionRow(await res.json());
  },
  undoPaid: (tripDbId: number) => rawReq<B | null>(`/party-halt/${tripDbId}/paid`, { method: "DELETE" }),
  fetchProofBlob: async (tripDbId: number): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/party-halt/${tripDbId}/proof`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the file: HTTP ${res.status}`));
    return res.blob();
  },
};

/** Driver Compensation → Salary Record: not cached, so it always matches the records. */
export const compensationApi = {
  salaryStatement: (driverId: string, from: string, to: string): Promise<SalaryStatement> => {
    const qs = new URLSearchParams({ driver_id: driverId, ...(from ? { from_date: from } : {}), ...(to ? { to_date: to } : {}) });
    return rawReq<B>(`/finance/compensation/salary-statement?${qs}`).then((b) => ({
      driverId: b.driver_id, fromDate: b.from_date, toDate: b.to_date, parts: b.parts, netPayable: b.net_payable,
    }));
  },
};

export const financeApi = {
  listEmi: () => req<B[]>("/finance/emi").then((d) => mapList(d, toEmiRecord)),
  listEmiEditEvents: (): Promise<EmiRecordEditEventRow[]> =>
    req<B[]>(`/finance/emi/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        emiId: Number(r.emi_id),
        emiName: String(r.emi_name ?? ""),
        truckRegistration: (r.truck_registration as string | null) ?? null,
        event: String(r.event) as EmiRecordEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  createEmi: (record: EmiRecord) =>
    req<B>("/finance/emi", { method: "POST", body: JSON.stringify(fromEmiRecord(record)) }).then((d) => convert(d, toEmiRecord)),
  updateEmi: (dbId: string, record: EmiRecord) =>
    req<B>(`/finance/emi/${dbId}`, { method: "PUT", body: JSON.stringify(fromEmiRecord(record)) }).then((d) => convert(d, toEmiRecord)),
  deleteEmi: (dbId: string) => req<void>(`/finance/emi/${dbId}`, { method: "DELETE" }),

  listRecurring: () => req<B[]>("/finance/recurring-payments").then((d) => mapList(d, toRecurringPayment)),
  createRecurring: (payment: RecurringPayment) =>
    req<B>("/finance/recurring-payments", { method: "POST", body: JSON.stringify(fromRecurringPayment(payment)) }).then((d) => convert(d, toRecurringPayment)),
  updateRecurring: (dbId: string, payment: RecurringPayment) =>
    req<B>(`/finance/recurring-payments/${dbId}`, { method: "PUT", body: JSON.stringify(fromRecurringPayment(payment)) }).then((d) => convert(d, toRecurringPayment)),
  deleteRecurring: (dbId: string) => req<void>(`/finance/recurring-payments/${dbId}`, { method: "DELETE" }),

  listDriverCompensation: (personId?: string) =>
    req<B[]>(`/finance/compensation/drivers${personId ? `?driver_id=${personId}` : ""}`).then((d) => mapList(d, toCompensationTransaction)),
  // Total Net Payable per driver (keyed by driver_id, e.g. "CGI-D001") for one YYYY-MM month
  driverMonthlyNetPayable: (month: string, driverIds: string[]) => {
    const params = new URLSearchParams({ month, driver_ids: driverIds.join(",") });
    return req<Record<string, number>>(`/finance/compensation/drivers/monthly-net-payable?${params.toString()}`);
  },
  /** Driver Compensation → Cleaner Batta Record: every attendance day that earns Cleaner Batta. */
  getDriverCleanerBatta: (driverCode: string) =>
    rawReq<{ statuses: string[]; rows: BattaRow[] }>(
      `/finance/compensation/cleaner-batta?driver_id=${encodeURIComponent(driverCode)}`,
    ),
  /** Driver Compensation → Halt Pay Record (2026-12-22): every On Halt day at the branch's Halt Fee,
   *  plus the halt days on the trip sheets (the old way) to cross-check. */
  getDriverHaltBatta: (driverCode: string) =>
    rawReq<{ statuses: string[]; rows: BattaRow[]; trip_halts: TripHaltRow[] }>(
      `/finance/compensation/halt-batta?driver_id=${encodeURIComponent(driverCode)}`,
    ),
  /** Driver Compensation → Workshop Batta Record: every On Workshop day. */
  getDriverWorkshopBatta: (driverCode: string) =>
    rawReq<{ statuses: string[]; rows: BattaRow[] }>(
      `/finance/compensation/workshop-batta?driver_id=${encodeURIComponent(driverCode)}`,
    ),
  /** Driver Compensation → Workshop Advance Record: every On Workshop day an advance was paid. */
  getDriverWorkshopAdvance: (driverCode: string) =>
    rawReq<{ statuses: string[]; rows: BattaRow[] }>(
      `/finance/compensation/workshop-advance?driver_id=${encodeURIComponent(driverCode)}`,
    ),
  addDriverCompensation: (personId: string, type: string, amount: number, date: string, note?: string, tripNumber?: string) =>
    req<B>("/finance/compensation/drivers", {
      method: "POST",
      body: JSON.stringify({ person_type: "driver", person_id: parseInt(personId), type, amount, date, note: note ?? null, trip_number: tripNumber ?? null }),
    }).then((d) => convert(d, toCompensationTransaction)),

  listStaffCompensation: (personId?: string) =>
    req<B[]>(`/finance/compensation/staff${personId ? `?staff_id=${personId}` : ""}`).then((d) => mapList(d, toCompensationTransaction)),
  addStaffCompensation: (personId: string, type: string, amount: number, date: string, note?: string) =>
    req<B>("/finance/compensation/staff", {
      method: "POST",
      body: JSON.stringify({ person_type: "staff", person_id: parseInt(personId), type, amount, date, note: note ?? null }),
    }).then((d) => convert(d, toCompensationTransaction)),

  deleteCompensation: (txId: string) => req<void>(`/finance/compensation/${txId}`, { method: "DELETE" }),

  // Page-wide "Edit History" log shared by Driver Compensation and Staff
  // Compensation — pass personType to scope it to that page.
  listCompensationEditEvents: (personType: "driver" | "staff"): Promise<CompensationEditEventRow[]> =>
    req<B[]>(`/finance/compensation/edit-events?person_type=${personType}`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        personType: r.person_type as "driver" | "staff",
        personId: Number(r.person_id),
        personName: (r.person_name as string | null) ?? null,
        txType: r.tx_type as "Advance" | "Salary",
        amount: String(r.amount ?? "0"),
        txDate: (r.tx_date as string | null) ?? null,
        event: String(r.event) as CompensationEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Branches API
// ---------------------------------------------------------------------------

function toBranch(b: B): Branch {
  return {
    id: String(b.id),
    name: b.name ?? "",
    haltDayFee20ft: String(b.halt_day_fee_20ft ?? "0"),
    haltDayFee40ft: String(b.halt_day_fee_40ft ?? "0"),
    partyHaltFee20ft: String(b.party_halt_fee_20ft ?? b.halt_day_fee_20ft ?? "0"),
    partyHaltFee40ft: String(b.party_halt_fee_40ft ?? b.halt_day_fee_40ft ?? "0"),
    haltDayFee2x20: String(b.halt_day_fee_2x20 ?? b.halt_day_fee_20ft ?? "0"),
    haltDayFeeOpenLoad: String(b.halt_day_fee_open_load ?? b.halt_day_fee_20ft ?? "0"),
    partyHaltFee2x20: String(b.party_halt_fee_2x20 ?? b.party_halt_fee_20ft ?? b.halt_day_fee_20ft ?? "0"),
    partyHaltFeeOpenLoad: String(b.party_halt_fee_open_load ?? b.party_halt_fee_20ft ?? b.halt_day_fee_20ft ?? "0"),
    driverHaltDayPercentage: String(b.driver_halt_day_percentage ?? "0"),
    cleanerBattaFee: String(b.cleaner_batta_fee ?? "0"),
    cleanerBattaFee20ft: String(b.cleaner_batta_fee_20ft ?? b.cleaner_batta_fee ?? "0"),
    cleanerBattaFee40ft: String(b.cleaner_batta_fee_40ft ?? b.cleaner_batta_fee ?? "0"),
    cleanerBattaFee2x20: String(b.cleaner_batta_fee_2x20 ?? b.cleaner_batta_fee ?? "0"),
    cleanerBattaFeeOpenLoad: String(b.cleaner_batta_fee_open_load ?? b.cleaner_batta_fee ?? "0"),
    workshopBattaFee: String(b.workshop_batta_fee ?? "0"),
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function fromBranch(f: Branch) {
  return {
    name: f.name,
    halt_day_fee_20ft: f.haltDayFee20ft ? parseFloat(f.haltDayFee20ft) : 0,
    halt_day_fee_40ft: f.haltDayFee40ft ? parseFloat(f.haltDayFee40ft) : 0,
    party_halt_fee_20ft: f.partyHaltFee20ft ? parseFloat(f.partyHaltFee20ft) : 0,
    party_halt_fee_40ft: f.partyHaltFee40ft ? parseFloat(f.partyHaltFee40ft) : 0,
    halt_day_fee_2x20: f.haltDayFee2x20 ? parseFloat(f.haltDayFee2x20) : 0,
    halt_day_fee_open_load: f.haltDayFeeOpenLoad ? parseFloat(f.haltDayFeeOpenLoad) : 0,
    party_halt_fee_2x20: f.partyHaltFee2x20 ? parseFloat(f.partyHaltFee2x20) : 0,
    party_halt_fee_open_load: f.partyHaltFeeOpenLoad ? parseFloat(f.partyHaltFeeOpenLoad) : 0,
    driver_halt_day_percentage: f.driverHaltDayPercentage ? parseFloat(f.driverHaltDayPercentage) : 0,
    cleaner_batta_fee: f.cleanerBattaFee ? parseFloat(f.cleanerBattaFee) : 0,
    cleaner_batta_fee_20ft: f.cleanerBattaFee20ft ? parseFloat(f.cleanerBattaFee20ft) : 0,
    cleaner_batta_fee_40ft: f.cleanerBattaFee40ft ? parseFloat(f.cleanerBattaFee40ft) : 0,
    cleaner_batta_fee_2x20: f.cleanerBattaFee2x20 ? parseFloat(f.cleanerBattaFee2x20) : 0,
    cleaner_batta_fee_open_load: f.cleanerBattaFeeOpenLoad ? parseFloat(f.cleanerBattaFeeOpenLoad) : 0,
    workshop_batta_fee: f.workshopBattaFee ? parseFloat(f.workshopBattaFee) : 0,
    client_version: f.version,
  };
}

// ---------------------------------------------------------------------------
// Repair Types API
// ---------------------------------------------------------------------------

function toRepairType(b: B): RepairType {
  return {
    id: String(b.id ?? ""),
    name: b.name ?? "",
    defaultCost: String(b.default_cost ?? "0"),
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function toSacCode(b: B): SacCode {
  return {
    id: String(b.id ?? ""),
    description: b.description ?? "",
    code: b.code ?? "",
    gstRate: String(b.gst_rate ?? "0"),
    linkedExpense: b.linked_expense ?? undefined,
    autoPopulateInvoiceType: b.auto_populate_invoice_type ?? undefined,
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

export type RepairTypeEditEventType = "Repair Type Created" | "Repair Type Edited" | "Repair Type Deleted";

export type RepairTypeEditEventRow = {
  id: number;
  repairTypeId: number;
  name: string;
  event: RepairTypeEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const repairTypesApi = {
  list: () => req<B[]>("/repair-types").then((d) => mapList(d, toRepairType)),
  listEditEvents: (): Promise<RepairTypeEditEventRow[]> =>
    req<B[]>(`/repair-types/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        repairTypeId: Number(r.repair_type_id),
        name: String(r.name ?? ""),
        event: String(r.event) as RepairTypeEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  create: (payload: Omit<RepairType, "id">) =>
    req<B>("/repair-types", {
      method: "POST",
      body: JSON.stringify({ name: payload.name, default_cost: parseFloat(payload.defaultCost) || 0 }),
    }).then((d) => convert(d, toRepairType)),
  update: (id: string, payload: Partial<RepairType>) =>
    req<B>(`/repair-types/${id}`, {
      method: "PUT",
      body: JSON.stringify({ name: payload.name, default_cost: payload.defaultCost !== undefined ? parseFloat(payload.defaultCost) || 0 : undefined, client_version: payload.version }),
    }).then((d) => convert(d, toRepairType)),
  delete: (id: string) => req<void>(`/repair-types/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// Maintenance Categories API (the "Maintenance Management" admin page —
// categories, each grouping several repair types underneath it)
// ---------------------------------------------------------------------------

function toMaintenanceCategoryRepair(b: B): MaintenanceCategoryRepair {
  return {
    id: String(b.id),
    categoryId: String(b.category_id),
    name: b.name ?? "",
    version: typeof b.version === "number" ? b.version : undefined,
  };
}

function toMaintenanceCategory(b: B): MaintenanceCategory {
  return {
    id: String(b.id),
    name: b.name ?? "",
    version: typeof b.version === "number" ? b.version : undefined,
    repairs: Array.isArray(b.repairs) ? (b.repairs as B[]).map(toMaintenanceCategoryRepair) : [],
  };
}

export type MaintenanceCategoryEditEventType =
  | "Category Created" | "Category Edited" | "Category Deleted"
  | "Repair Created" | "Repair Edited" | "Repair Deleted";

export type MaintenanceCategoryEditEventRow = {
  id: number;
  categoryId: number;
  categoryName: string;
  repairId: number | null;
  repairName: string | null;
  event: MaintenanceCategoryEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const maintenanceCategoriesApi = {
  list: () => req<B[]>("/maintenance-categories").then((d) => mapList(d, toMaintenanceCategory)),
  listEditEvents: (): Promise<MaintenanceCategoryEditEventRow[]> =>
    req<B[]>(`/maintenance-categories/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        categoryId: Number(r.category_id),
        categoryName: String(r.category_name ?? ""),
        repairId: r.repair_id != null ? Number(r.repair_id) : null,
        repairName: (r.repair_name as string | null) ?? null,
        event: String(r.event) as MaintenanceCategoryEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  create: (name: string) =>
    req<B>("/maintenance-categories", { method: "POST", body: JSON.stringify({ name }) }).then((d) => convert(d, toMaintenanceCategory)),
  update: (id: string, name: string, clientVersion?: number) =>
    req<B>(`/maintenance-categories/${id}`, {
      method: "PUT",
      body: JSON.stringify({ name, client_version: clientVersion }),
    }).then((d) => convert(d, toMaintenanceCategory)),
  delete: (id: string) => req<void>(`/maintenance-categories/${id}`, { method: "DELETE" }),

  createRepair: (categoryId: string, name: string) =>
    req<B>(`/maintenance-categories/${categoryId}/repairs`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }).then((d) => convert(d, toMaintenanceCategoryRepair)),
  updateRepair: (categoryId: string, repairId: string, name: string, clientVersion?: number) =>
    req<B>(`/maintenance-categories/${categoryId}/repairs/${repairId}`, {
      method: "PUT",
      body: JSON.stringify({ name, client_version: clientVersion }),
    }).then((d) => convert(d, toMaintenanceCategoryRepair)),
  deleteRepair: (categoryId: string, repairId: string) =>
    req<void>(`/maintenance-categories/${categoryId}/repairs/${repairId}`, { method: "DELETE" }),
};

// The CFS/yard directory behind TripFormDialog's "View All CFS" / "View All
// Yard" — Admin-editable.
function toCfsYardEntry(b: B): CfsYardEntry {
  return { id: String(b.id), kind: b.kind as CfsYardEntry["kind"], name: String(b.name ?? ""), address: (b.address as string | null) ?? null, pincode: (b.pincode as string | null) ?? null, lat: b.lat != null ? Number(b.lat) : null, lon: b.lon != null ? Number(b.lon) : null, pinLabel: (b.pin_label as string | null) ?? null, version: Number(b.version ?? 1), addedFrom: (b.added_from as string | null) ?? null };
}
/** One row of Our Facilities → Edit History (backend CfsYardEditEvent). */
export type CfsYardEditEventRow = {
  id: number;
  entryId: number | null;
  kind: CfsYardEntry["kind"];
  name: string;
  event: "Created" | "Edited" | "Deleted" | "Restored" | "Permanently Deleted";
  detail: string | null;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const cfsYardApi = {
  list: (kind: CfsYardEntry["kind"]) =>
    req<B[]>("/cfs-yard").then((rows) => rows.filter((r) => r.kind === kind).map(toCfsYardEntry)),
  /** Pick on map: what the map calls a pinned spot (for an empty Address box). */
  placeName: (pin: MapPin) =>
    req<{ name: string; state: string }>(`/cfs-yard/place-name?lat=${pin.lat}&lon=${pin.lon}`),
  /** A pin saved before pins were named: look its name up once and save it. */
  fillPinLabel: (id: string) => req<B>(`/cfs-yard/${id}/pin-label`, { method: "POST" }).then((d) => convert(d, toCfsYardEntry)),
  /** Assign Trip form: the truck road distance (one way) between two pinned facilities. */
  distance: (fromId: string, toId: string) =>
    req<{ km: number; minutes: number | null; from: string; to: string }>("/cfs-yard/distance", {
      method: "POST", body: JSON.stringify({ from_id: Number(fromId), to_id: Number(toId) }),
    }),
  /** Both lists at once (Our Facilities shows each tab's count). */
  listAll: () => req<B[]>("/cfs-yard").then((rows) => mapList(rows, toCfsYardEntry)),
  /** Admin: every add / edit / delete / restore, newest first. */
  listEditEvents: (): Promise<CfsYardEditEventRow[]> =>
    req<B[]>("/cfs-yard/edit-events").then((rows) => rows.map((r) => ({
      id: Number(r.id),
      entryId: r.entry_id != null ? Number(r.entry_id) : null,
      kind: String(r.kind) as CfsYardEntry["kind"],
      name: String(r.name ?? ""),
      event: String(r.event) as CfsYardEditEventRow["event"],
      detail: (r.detail as string | null) ?? null,
      actorName: String(r.actor_name ?? ""),
      actorRole: (r.actor_role as string | null) ?? null,
      createdAt: String(r.created_at ?? ""),
    }))),
  create: (kind: CfsYardEntry["kind"], name: string, address = "", pin: MapPin | null = null, pincode = "") =>
    req<B>("/cfs-yard", { method: "POST", body: JSON.stringify({ kind, name, address, pincode, lat: pin?.lat ?? null, lon: pin?.lon ?? null }) }).then((d) => convert(d, toCfsYardEntry)),
  /** address: "" clears it. pin: null removes it, undefined keeps it. */
  update: (id: string, name: string, version?: number, address?: string, pin?: MapPin | null, pincode?: string) =>
    req<B>(`/cfs-yard/${id}`, {
      method: "PUT",
      body: JSON.stringify({
        name, address, pincode, client_version: version,
        ...(pin === undefined ? {} : { lat: pin?.lat ?? null, lon: pin?.lon ?? null }),
      }),
    }).then((d) => convert(d, toCfsYardEntry)),
  delete: (id: string) => req<void>(`/cfs-yard/${id}`, { method: "DELETE" }),
  restore: (id: string) => req<B>(`/cfs-yard/${id}/restore`, { method: "POST" }).then((d) => convert(d, toCfsYardEntry)),
  removePermanent: (id: string) => req<void>(`/cfs-yard/${id}/permanent`, { method: "DELETE" }),
  listDeletedIds: () => req<number[]>("/cfs-yard/deleted-ids"),
};

export type SacCodeEditEventType = "SAC Code Created" | "SAC Code Edited" | "SAC Code Deleted";

export type SacCodeEditEventRow = {
  id: number;
  sacCodeId: number;
  code: string;
  description: string;
  event: SacCodeEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const sacCodesApi = {
  list: () => req<B[]>("/sac-codes").then((d) => mapList(d, toSacCode)),
  listEditEvents: (): Promise<SacCodeEditEventRow[]> =>
    req<B[]>(`/sac-codes/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        sacCodeId: Number(r.sac_code_id),
        code: String(r.code ?? ""),
        description: String(r.description ?? ""),
        event: String(r.event) as SacCodeEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  create: (payload: Omit<SacCode, "id">) =>
    req<B>("/sac-codes", {
      method: "POST",
      body: JSON.stringify({
        description: payload.description, code: payload.code,
        gst_rate: parseFloat(payload.gstRate) || 0,
      }),
    }).then((d) => convert(d, toSacCode)),
  update: (id: string, payload: Partial<SacCode>) =>
    req<B>(`/sac-codes/${id}`, {
      method: "PUT",
      body: JSON.stringify({
        description: payload.description, code: payload.code,
        gst_rate: payload.gstRate !== undefined ? parseFloat(payload.gstRate) || 0 : undefined,
        linked_expense: payload.linkedExpense !== undefined ? payload.linkedExpense : undefined,
        client_version: payload.version,
      }),
    }).then((d) => convert(d, toSacCode)),
  linkExpense: (id: string, expense: string) =>
    req<B>(`/sac-codes/${id}/link-expense`, {
      method: "PATCH",
      body: JSON.stringify({ expense: expense || null }),
    }).then((d) => convert(d, toSacCode)),
  setAutoPopulate: (id: string, invoiceType: string | null) =>
    req<B>(`/sac-codes/${id}/auto-populate`, {
      method: "PATCH",
      body: JSON.stringify({ invoice_type: invoiceType || null }),
    }).then((d) => convert(d, toSacCode)),
  delete: (id: string) => req<void>(`/sac-codes/${id}`, { method: "DELETE" }),
};

export type BranchEditEventType = "Branch Created" | "Branch Edited" | "Branch Deleted";

export type BranchEditEventRow = {
  id: number;
  branchId: number;
  name: string;
  event: BranchEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const branchesApi = {
  list: () => req<B[]>("/branches").then((d) => mapList(d, toBranch)),
  listEditEvents: (): Promise<BranchEditEventRow[]> =>
    req<B[]>(`/branches/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        branchId: Number(r.branch_id),
        name: String(r.name ?? ""),
        event: String(r.event) as BranchEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
  get: (id: string) => req<B>(`/branches/${id}`).then((d) => convert(d, toBranch)),
  create: (branch: Branch) =>
    req<B>("/branches", { method: "POST", body: JSON.stringify(fromBranch(branch)) }).then((d) => convert(d, toBranch)),
  update: (id: string, branch: Branch) =>
    req<B>(`/branches/${id}`, { method: "PUT", body: JSON.stringify(fromBranch(branch)) }).then((d) => convert(d, toBranch)),
  delete: (id: string) => req<void>(`/branches/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// Trip Expense Rates API
// ---------------------------------------------------------------------------

export type TripExpenseRate = {
  id: number;
  name: string;
  portPassExpense: number;
  portPassExpenseAuto: boolean;
  weightSheetExpense: number;
  weightSheetExpenseAuto: boolean;
  mamolExpense: number;
  mamolExpenseAuto: boolean;
  claimableMamolExpense: number;
  claimableMamolExpenseAuto: boolean;
  trafficRtoExpense: number;
  trafficRtoExpenseAuto: boolean;
  liftOnOffExpense: number;
  liftOnOffExpenseAuto: boolean;
  craneOperatorExpense: number;
  craneOperatorExpenseAuto: boolean;
  parkingExpense: number;
  parkingExpenseAuto: boolean;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
};

type TER = Record<string, unknown>;

function toTripExpenseRate(r: TER): TripExpenseRate {
  return {
    id: r.id as number,
    name: String(r.name ?? ""),
    portPassExpense: Number(r.port_pass_expense ?? 0),
    portPassExpenseAuto: Boolean(r.port_pass_expense_auto),
    weightSheetExpense: Number(r.weight_sheet_expense ?? 0),
    weightSheetExpenseAuto: Boolean(r.weight_sheet_expense_auto),
    mamolExpense: Number(r.mamol_expense ?? 0),
    mamolExpenseAuto: Boolean(r.mamol_expense_auto),
    claimableMamolExpense: Number(r.claimable_mamol_expense ?? 0),
    claimableMamolExpenseAuto: Boolean(r.claimable_mamol_expense_auto),
    trafficRtoExpense: Number(r.traffic_rto_expense ?? 0),
    trafficRtoExpenseAuto: Boolean(r.traffic_rto_expense_auto),
    liftOnOffExpense: Number(r.lift_on_off_expense ?? 0),
    liftOnOffExpenseAuto: Boolean(r.lift_on_off_expense_auto),
    craneOperatorExpense: Number(r.crane_operator_expense ?? 0),
    craneOperatorExpenseAuto: Boolean(r.crane_operator_expense_auto),
    parkingExpense: Number(r.parking_expense ?? 0),
    parkingExpenseAuto: Boolean(r.parking_expense_auto),
    version: Number(r.version ?? 1),
    createdAt: (r.created_at as string) ?? null,
    updatedAt: (r.updated_at as string) ?? null,
  };
}

function fromTripExpenseRate(ter: Partial<TripExpenseRate> & { clientVersion?: number }): TER {
  const out: TER = {};
  if (ter.name !== undefined) out.name = ter.name;
  if (ter.portPassExpense !== undefined) out.port_pass_expense = ter.portPassExpense;
  if (ter.portPassExpenseAuto !== undefined) out.port_pass_expense_auto = ter.portPassExpenseAuto;
  if (ter.weightSheetExpense !== undefined) out.weight_sheet_expense = ter.weightSheetExpense;
  if (ter.weightSheetExpenseAuto !== undefined) out.weight_sheet_expense_auto = ter.weightSheetExpenseAuto;
  if (ter.mamolExpense !== undefined) out.mamol_expense = ter.mamolExpense;
  if (ter.mamolExpenseAuto !== undefined) out.mamol_expense_auto = ter.mamolExpenseAuto;
  if (ter.claimableMamolExpense !== undefined) out.claimable_mamol_expense = ter.claimableMamolExpense;
  if (ter.claimableMamolExpenseAuto !== undefined) out.claimable_mamol_expense_auto = ter.claimableMamolExpenseAuto;
  if (ter.trafficRtoExpense !== undefined) out.traffic_rto_expense = ter.trafficRtoExpense;
  if (ter.trafficRtoExpenseAuto !== undefined) out.traffic_rto_expense_auto = ter.trafficRtoExpenseAuto;
  if (ter.liftOnOffExpense !== undefined) out.lift_on_off_expense = ter.liftOnOffExpense;
  if (ter.liftOnOffExpenseAuto !== undefined) out.lift_on_off_expense_auto = ter.liftOnOffExpenseAuto;
  if (ter.craneOperatorExpense !== undefined) out.crane_operator_expense = ter.craneOperatorExpense;
  if (ter.craneOperatorExpenseAuto !== undefined) out.crane_operator_expense_auto = ter.craneOperatorExpenseAuto;
  if (ter.parkingExpense !== undefined) out.parking_expense = ter.parkingExpense;
  if (ter.parkingExpenseAuto !== undefined) out.parking_expense_auto = ter.parkingExpenseAuto;
  if (ter.clientVersion !== undefined) out.client_version = ter.clientVersion;
  return out;
}

export type TripExpenseRateEditEventType = "Trip Expense Rates Updated";

export type TripExpenseRateEditEventRow = {
  id: number;
  event: TripExpenseRateEditEventType;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export const tripExpenseRatesApi = {
  getConfig: () => req<TER>("/trip-expense-rates").then((d) => convert(d, toTripExpenseRate)),
  saveConfig: (data: Partial<TripExpenseRate>, clientVersion?: number) =>
    req<TER>("/trip-expense-rates", {
      method: "PUT",
      body: JSON.stringify(fromTripExpenseRate({ ...data, clientVersion })),
    }).then((d) => convert(d, toTripExpenseRate)),
  listEditEvents: (): Promise<TripExpenseRateEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/trip-expense-rates/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        event: String(r.event) as TripExpenseRateEditEventType,
        actorName: String(r.actor_name ?? ""),
        actorRole: (r.actor_role as string | null) ?? null,
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Dashboard API
// ---------------------------------------------------------------------------

export type TripOverviewRow = {
  tripId: string;
  status: string;
  origin: string;
  destination: string;
  scheduledDate: string;
  truckRegistration: string;
  driverName: string;
};

export type TripsOverview = {
  currentTrips: TripOverviewRow[];
  completedTrips: TripOverviewRow[];
  pendingInvoiceTrips: TripOverviewRow[];
};

function toOverviewRow(b: Record<string, unknown>): TripOverviewRow {
  return {
    tripId: (b.trip_id as string) ?? "",
    status: (b.status as string) ?? "",
    origin: (b.origin as string) ?? "",
    destination: (b.destination as string) ?? "",
    scheduledDate: (b.scheduled_date as string) ?? "",
    truckRegistration: (b.truck_registration as string) ?? "",
    driverName: (b.driver_name as string) ?? "",
  };
}

export const dashboardApi = {
  overview: () => req<Record<string, unknown>>("/dashboard/overview"),
  tripsOverview: (): Promise<TripsOverview> =>
    req<{ current_trips: Record<string, unknown>[]; completed_trips: Record<string, unknown>[]; pending_invoice_trips: Record<string, unknown>[] }>(
      "/dashboard/trips-overview"
    ).then((d) => ({
      currentTrips: d.current_trips.map(toOverviewRow),
      completedTrips: d.completed_trips.map(toOverviewRow),
      pendingInvoiceTrips: d.pending_invoice_trips.map(toOverviewRow),
    })),
};

// ---------------------------------------------------------------------------
// P&L Summary API
// ---------------------------------------------------------------------------

export type TruckPLTripRow = {
  /** trips.id — opens this row's Trip Breakdown. */
  tripId: number | null;
  /** The trip's code, e.g. TRP-1490 ("" for a sheet with no trip). */
  tripCode: string;
  tripDate: string;
  tripSheetNo: string;
  bookingReferenceNo: string;
  fromLocation: string;
  toLocation: string;
  hireAmount: number;
  totalExpense: number;
  /** Hire − Trip Expenses, worked out by the server (only on /pl-summary/computed). */
  tripProfit?: number;
  /** Each trip-sheet line behind totalExpense (driver_pay, toll_charges, …) —
   *  see backend pl_summary.TRIP_EXPENSE_LINES. They add up to totalExpense. */
  expenseLines: Record<string, number>;
  /** The km P&L charges this trip: its Approx KM ("approx"), else its route's
   *  ("route"), else its sheet's ("sheet") - backend pl_km.py. */
  totalKm: number;
  kmSource: "approx" | "route" | "sheet";
  /** What the trip's own sheet ran (odometer). */
  sheetKm: number;
  /** An Approx KM / route km not trusted (a typo: over 3,000 km or 2 x its sheet) - backend pl_km.distrust. */
  kmIgnored: { km: number; what: string; sheetKm: number; why: string } | null;
  /** Set when the sheet ran less than planned: the trip is charged the sheet's km; this is the Approx KM / route km it would have been. */
  plannedKm: number | null;
  // Joined from trips + customers — used for profitability filter pills
  customerName: string;
  tripCategory: string;
  cargoClassification: string;
  containerSpecification: string;
  // Under review by an Auditor — shown for context, but excluded from this
  // truck's totals until resolved (see excludedFromTotals on the entry above).
  flaggedForRecheck: boolean;
  flaggedRemark: string | null;
  excludedFromTotals: boolean;
};

export type TruckPLMaintenanceRow = {
  date: string;
  maintenanceType: string;
  description: string;
  cost: number;
};

export type TruckPLEntry = {
  truckId: string;
  registrationNumber: string;
  /** "Sold" / "Deleted" — a truck no longer in the fleet, shown for its past trips. */
  disposal: string | null;
  tripCount: number;
  flaggedTripCount: number;
  totalHireAmount: number;
  tripExpenses: number;
  maintenanceExpenses: number;
  emiShare: number;
  documentShare: number;
  documentBreakdown: {
    rc: number;
    fc: number;
    road_tax: number;
    insurance: number;
    national_permit: number;
    local_permit: number;
    pollution_certificate: number;
  };
  emiDetails: Array<{
    emiName: string;
    bankName: string;
    monthlyEmi: number;
    shareForPeriod: number;
    /** One instalment for each calendar month the period touches. */
    fullForPeriod: number;
    /** Each part of those instalments not counted, and why (backend emi_alloc.emi_gaps). */
    uncounted: { reason: "outside" | "loan_start" | "loan_end" | "sold" | "future"; from: string; to: string; amount: number }[];
    loanStart: string | null;
    loanEnd: string | null;
    monthlyFinanceCost: number;
    dailyFinanceCost: number;
    periodFinanceCost: number;
  }>;
  totalCost: number;
  netPl: number;
  /** Odometer km: its sheets' km + the km between its sheets (gapKm). */
  totalKm: number;
  sheetKm: number;
  gapKm: number;
  /** Diesel bought in the period (Fuel History). */
  fuelBought: { amount: number; litres: number; fills: number };
  revenuePerKm: number;
  maintenanceCount: number;
  tripRows: TruckPLTripRow[];
  maintenanceRows: TruckPLMaintenanceRow[];
};

/** One mode's Cost/KM for a truck, split into its parts (₹/km). */
export type TripBreakdownCost = {
  total: number | null;
  parts: { emi: number | null; fuel: number | null; adblue: number | null; tyre: number | null; maintenance: number | null; compliance: number | null };
  /** False in Manual until the calculator saves the split. */
  partsKnown: boolean;
  dieselPrice: number | null;
  mileage: number | null;
  mileageSource: string;
  priceSource: string;
};

/** Everything behind one Trip Profitability row (GET /pl-summary/trip-breakdown/{id}). */
export type TripBreakdown = {
  tripId: number;
  tripCode: string;
  tripSheetNo: string;
  truckId: string;
  registrationNumber: string;
  customerName: string;
  fromLocation: string;
  toLocation: string;
  hire: { gross: number; commission: number; net: number };
  expenses: { total: number; items: { label: string; amount: number }[] };
  /** total: the km P&L charges (Approx KM / route km, else the sheet's); sheet: the odometer km. */
  km: { start: number; end: number; total: number; source: "approx" | "route" | "sheet"; sheet: number };
  flaggedForRecheck: boolean;
  flaggedRemark: string | null;
  cost: Record<"Manual" | "Basic" | "Advanced", TripBreakdownCost> | null;
  /** The truck's EMI, documents and normal maintenance for the trip's month,
   *  and the monthly km each mode divides them by (Basic: the km/day setting
   *  × 26; Advanced: its normal km a month) — backend/emi_alloc.py. */
  fixedMonth: {
    month: string; emi: number; documents: number; maintenance: number;
    normalKm: number; monthsUsed: number; settingKm: number;
    rates: Record<"Basic" | "Advanced", { km: number; emi: number | null; documents: number | null; maintenance: number | null }>;
  } | null;
  /** Basic / Advanced diesel and tyres as of the trip's month: that month's
   *  average price paid per litre ÷ the truck's mileage then; tyres fitted then. */
  runningMonth: {
    dieselPrice: number | null; pricePaid: boolean; mileage: number | null;
    dieselRate: number | null; tyreRate: number | null;
  } | null;
};

function toBreakdownCost(c: B): TripBreakdownCost {
  const num = (v: unknown) => (v == null ? null : Number(v));
  const p = (c.parts ?? {}) as B;
  return {
    total: num(c.total),
    parts: { emi: num(p.emi), fuel: num(p.fuel), adblue: num(p.adblue), tyre: num(p.tyre), maintenance: num(p.maintenance), compliance: num(p.compliance) },
    partsKnown: Boolean(c.parts_known),
    dieselPrice: num(c.diesel_price),
    mileage: num(c.mileage),
    mileageSource: String(c.mileage_source ?? ""),
    priceSource: String(c.price_source ?? ""),
  };
}

function toPlTripRow(t: B): TruckPLTripRow {
  return {
          tripId:                 typeof t.trip_id === "number" ? t.trip_id : null,
          tripCode:               String(t.trip_code ?? ""),
          tripDate:               String(t.trip_date ?? ""),
          tripSheetNo:            String(t.trip_sheet_no ?? ""),
          bookingReferenceNo:     String(t.booking_reference_no ?? ""),
          fromLocation:           String(t.from_location ?? ""),
          toLocation:             String(t.to_location ?? ""),
          hireAmount:             Number(t.hire_amount ?? 0),
          totalExpense:           Number(t.total_expense ?? 0),
          tripProfit:             t.trip_profit != null ? Number(t.trip_profit) : undefined,
          expenseLines:           Object.fromEntries(Object.entries((t.expense_lines as B) ?? {}).map(([k, v]) => [k, Number(v ?? 0)])),
          totalKm:                Number(t.total_km ?? 0),
          kmSource:               (["approx", "route"].includes(String(t.km_source)) ? t.km_source : "sheet") as "approx" | "route" | "sheet",
          sheetKm:                Number(t.sheet_km ?? t.total_km ?? 0),
          kmIgnored:              t.km_ignored ? {
            km: Number((t.km_ignored as B).km ?? 0), what: String((t.km_ignored as B).what ?? "Approx KM"),
            sheetKm: Number((t.km_ignored as B).sheet_km ?? 0), why: String((t.km_ignored as B).why ?? ""),
          } : null,
          plannedKm:              t.planned_km != null ? Number(t.planned_km) : null,
          customerName:           String(t.customer_name ?? ""),
          tripCategory:           String(t.trip_category ?? ""),
          cargoClassification:    String(t.cargo_classification ?? ""),
          containerSpecification: String(t.container_specification ?? ""),
          flaggedForRecheck:      Boolean(t.flagged_for_recheck ?? false),
          flaggedRemark:          (t.flagged_remark as string | null) ?? null,
          excludedFromTotals:     Boolean(t.excluded_from_totals ?? false),
        };
}

function toTruckPLEntry(b: B): TruckPLEntry {
  return {
        truckId: String(b.truck_id ?? ""),
        registrationNumber: String(b.registration_number ?? ""),
        disposal: (b.disposal as string | null) ?? null,
        tripCount: Number(b.trip_count ?? 0),
        flaggedTripCount: Number(b.flagged_trip_count ?? 0),
        totalHireAmount: Number(b.total_hire_amount ?? 0),
        tripExpenses: Number(b.trip_expenses ?? 0),
        maintenanceExpenses: Number(b.maintenance_expenses ?? 0),
        emiShare: Number(b.emi_share ?? 0),
        documentShare: Number(b.document_share ?? 0),
        documentBreakdown: {
          rc: Number((b.document_breakdown as B)?.rc ?? 0),
          fc: Number((b.document_breakdown as B)?.fc ?? 0),
          road_tax: Number((b.document_breakdown as B)?.road_tax ?? 0),
          insurance: Number((b.document_breakdown as B)?.insurance ?? 0),
          national_permit: Number((b.document_breakdown as B)?.national_permit ?? 0),
          local_permit: Number((b.document_breakdown as B)?.local_permit ?? 0),
          pollution_certificate: Number((b.document_breakdown as B)?.pollution_certificate ?? 0),
        },
        emiDetails: ((b.emi_details as B[]) ?? []).map((e) => ({
          emiName: String(e.emi_name ?? ""),
          bankName: String(e.bank_name ?? ""),
          monthlyEmi: Number(e.monthly_emi ?? 0),
          shareForPeriod: Number(e.share_for_period ?? 0),
          fullForPeriod: Number(e.full_for_period ?? e.share_for_period ?? 0),
          uncounted: ((e.uncounted as B[]) ?? []).map((u) => ({
            reason: u.reason, from: String(u.from ?? ""), to: String(u.to ?? ""), amount: Number(u.amount ?? 0),
          })),
          loanStart: (e.loan_start as string | null) ?? null,
          loanEnd: (e.loan_end as string | null) ?? null,
          monthlyFinanceCost: Number(e.monthly_finance_cost ?? 0),
          dailyFinanceCost: Number(e.daily_finance_cost ?? 0),
          periodFinanceCost: Number(e.period_finance_cost ?? 0),
        })),
        totalCost: Number(b.total_cost ?? 0),
        netPl: Number(b.net_pl ?? 0),
        totalKm: Number(b.total_km ?? 0),
        sheetKm: Number(b.sheet_km ?? b.total_km ?? 0),
        gapKm: Number(b.gap_km ?? 0),
        fuelBought: {
          amount: Number((b.fuel_bought as B)?.amount ?? 0), litres: Number((b.fuel_bought as B)?.litres ?? 0),
          fills: Number((b.fuel_bought as B)?.fills ?? 0),
        },
        revenuePerKm: Number(b.revenue_per_km ?? 0),
        maintenanceCount: Number(b.maintenance_count ?? 0),
        tripRows: ((b.trip_rows as B[]) ?? []).map(toPlTripRow),
        maintenanceRows: ((b.maintenance_rows as B[]) ?? []).map((m) => ({
          date: String(m.date ?? ""),
          maintenanceType: String(m.maintenance_type ?? ""),
          description: String(m.description ?? ""),
          cost: Number(m.cost ?? 0),
        })),
      };
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** One trip's money, worked out by the server (backend pl_compute.trip_money). */
export type PlTripMoney = {
  tripProfit: number;
  dieselRate: number | null;
  diesel: number | null;
  gross: number | null;
  costPerKm: number | null;
  truckExpenses: number | null;
  /** True when there's no diesel figure, so Truck Expenses is all of Cost/KM. */
  truckExpensesIncludeDiesel: boolean;
  finalProfit: number | null;
  /** Truck Expenses, part by part (null when they can't be split in this mode). */
  split: { emi: number | null; adblue: number | null; tyre: number | null; maintenance: number | null; compliance: number | null } | null;
};

/** One truck's money for the period (backend pl_compute.truck_money). */
export type PlTruckMoney = {
  tripProfit: number;
  dieselRate: number | null;
  diesel: number | null;
  gross: number | null;
  /** KM × AdBlue ₹/km (0 until the truck has 2+ AdBlue fills). */
  adblueRate: number | null;
  adblue: number;
  tyreRate: number | null;
  tyres: number | null;
  running: number;
  fixed: number;
  net: number;
  incomplete: string[];
  /** Trucks tab vs the sum of this truck's trips (Trips tab):
   *  net = tripsFinal + maintenance + emi + documents + other, exactly. */
  reconcile: PlTruckReconcile;
  /** The km between its sheets (on no sheet), each costed at the truck's per-km rates. */
  gaps: { tripId: number; fromTrip: string; toTrip: string; fromEndKm: number; toStartKm: number; km: number; tripDate: string; cost: number | null }[];
  /** Its km split: loaded (trips' own), empty running, between sheets; emptyPct = (empty + between) / total. */
  kmParts: { loaded: number; empty: number; between: number; total: number; emptyPct: number | null };
  /** Fuel bought (Fuel History) vs the diesel estimate; off = more than ±15% apart. */
  fuelCheck: { bought: number; litres: number; fills: number; estimated: number | null; diffPct: number | null; off: boolean };
};

/** Each term is the cost NOT covered by the trips (negative = extra cost). */
export type PlTruckReconcile = {
  tripsFinal: number; tripsJudged: number; tripsCounted: number; tripsFlagged: number; itemised: boolean;
  /** The cost of the km its sheets ran beyond the trips' own (negative). */
  emptyRunning: number; emptyKm: number;
  /** The cost of the km between its sheets - on no sheet; Empty run rows on Trip Profitability (negative). */
  betweenSheets: number; betweenKm: number;
  /** Hire less expenses of counted trips not judged on their own (mostly 0-km Return Loads, judged in their journey). */
  unjudged: number; unjudgedTrips: number; unjudgedReturnLoads: number;
  maintenance: number; emi: number; documents: number; other: number;
  maintenanceActual: number; emiActual: number; documentsActual: number;
  maintenanceOnTrips: number; emiOnTrips: number; documentsOnTrips: number;
};

export type PlComputedTrip = TruckPLTripRow & {
  truckId: string; registrationNumber: string; disposal: string | null; money: PlTripMoney;
  /** In a journey (backend pl_journeys.py): the Import trip's id. */
  journeyId: number | null;
  /** A Return Load whose Import trip counts in another period: that trip's code. */
  journeyOf: string | null;
};

/** An Import trip, the Return Loads linked after it and its sheets' empty km,
 *  as one row of Trip Profitability (backend pl_journeys.py). Its trips are the
 *  trip rows with this journeyId; its empty runs the empty rows with it. */
export type PlJourney = {
  tripId: number; tripCode: string; tripDate: string; endDate: string;
  truckId: string; registrationNumber: string;
  tripIds: number[]; tripCodes: string[]; returnLoads: number;
  /** Return Loads of this journey counted in another period. */
  outside: string[];
  /** Return Loads with no km of their own (the Import trip's sheet holds them). */
  zeroKm: string[];
  /** Its trips under audit review: listed, but left out of the journey's money. */
  underReview: string[];
  km: number; loadedKm: number; emptyKm: number;
  hire: number; tripExpenses: number;
  money: { tripProfit: number; diesel: number | null; gross: number | null; truckExpenses: number | null; finalProfit: number | null };
  excludedFromTotals: boolean;
};

/** Trip Profitability's rows (trips outside a journey + journeys), each counted once. */
export type PlRowTotals = {
  rows: number; counted: number; journeys: number; journeysWithReturnLoads: number;
  judged: number; profitable: number; nonProfitable: number; profitablePct: number | null; nonProfitablePct: number | null;
  unjudged: number; grossRows: number; diesel: number; gross: number; truckExpenses: number; final: number | null;
  /** Empty running left outside journeys. */
  empty: { runs: number; km: number; diesel: number; truckExpenses: number; cost: number; unjudged: number; loadedKm: number };
  finalAfterEmpty: number | null;
};

/** Empty running on one trip sheet: the km it ran beyond its trips' loaded km
 *  (backend pl_km.py), costed at the truck's per-km rates. */
export type PlEmptyRun = {
  /** "sheet": km a trip sheet ran beyond its trips' own; "between": km between two
   *  of the truck's sheets (on no sheet), shown next to the trip they led to. */
  kind: "sheet" | "between";
  /** Where a sheet's empty km were run (to "" = back to base / not explained by a link). */
  legs: { from: string; to: string; km: number; before: string | null }[];
  tripId: number; tripCode: string; trips: string[]; from: string; to: string;
  sheetKm: number; loadedKm: number; km: number; tripDate: string;
  truckId: string; registrationNumber: string; excludedFromTotals: boolean;
  diesel: number | null; truckExpenses: number | null; finalProfit: number | null;
  /** On a journey's own sheets: the journey's (its Import trip's id) - not the Empty running line. */
  journeyId: number | null;
};
export type PlComputedTruck = TruckPLEntry & { money: PlTruckMoney };

/** GET /pl-summary/computed — the Profitability page's finished numbers. */
export type PlComputed = {
  mode: string;
  trips: PlComputedTrip[];
  tripTotals: {
    trips: number; counted: number; flagged: number;
    hire: number; tripExpenses: number; tripProfit: number;
    grossTrips: number; diesel: number; gross: number; truckExpenses: number;
    finalTrips: number; final: number | null;
    profitable: number; nonProfitable: number; profitablePct: number | null; nonProfitablePct: number | null;
    unjudged: number;
    /** Empty running (its own line) and Final Profit after it. */
    empty: { runs: number; km: number; diesel: number; truckExpenses: number; cost: number; unjudged: number; loadedKm: number };
    finalAfterEmpty: number | null;
  };
  empties: PlEmptyRun[];
  /** Journeys and the rows' totals (null from a server not restarted since the update). */
  journeys: PlJourney[];
  rowTotals: PlRowTotals | null;
  allTripCount: number;
  trucks: PlComputedTruck[];
  truckTotals: {
    trucks: number; idle: number; incomplete: number; profitable: number; nonProfitable: number;
    trips: number; km: number; hire: number; tripExpenses: number; tripProfit: number;
    diesel: number; gross: number; running: number; fixed: number; net: number;
    /** Why the tabs' bottom lines differ (no search only):
     *  Trucks' net = tripsFinal + emi + maintenance + documents + other, exactly. */
    whyDiffer: {
      tripsFinal: number; emi: number; maintenance: number; documents: number; other: number;
      emptyRunning: number; betweenSheets: number; idleTrucks: number; noKmTrips: number;
      unjudged: number; unjudgedReturnLoads: number;
    } | null;
  };
  allTruckCount: number;
  /** What in the data holds this period's figures back (backend pl_compute.data_health). */
  dataHealth: { noKmTrips: number; noDieselTrips: number; noDieselTrucks: number; documentsWithoutCost: number;
    /** Trips charged on their sheet's km (no Approx KM, no route km); sheets short of their trips' Approx KM. */
    sheetKmTrips: number; shortSheets: number;
    /** Km between trip sheets (a Start KM above the truck's last End KM) that no sheet covers: not counted. */
    sheetGaps: number; sheetGapKm: number; sheetGapMinKm: number; sheetGapMaxKm: number;
    sheetGapsNotCounted: number; sheetGapNotCountedKm: number;
    /** Trips whose Approx KM / route km wasn't trusted (charged their sheet km instead). */
    kmIgnored: number; kmIgnoredList: { tripCode: string; truckId: string; km: number; what: string; sheetKm: number; why: string }[];
    /** Trucks whose fuel bought is more than fuelOffPct% off the diesel estimate. */
    fuelOffTrucks: number; fuelOffPct: number;
    fuelOffList: { truckId: string; bought: number; estimated: number | null; diffPct: number | null }[];
    sheetGapList: { truckId: string; fromTrip: string; toTrip: string; fromEndKm: number; toStartKm: number; km: number; date: string }[] };
};

/** The server's /pl-summary/computed JSON, as the page uses it (exported for the PDF checks). */
export function toPlComputed(b: B): PlComputed {
  const tt = b.trip_totals as B;
  const kt = b.truck_totals as B;
  return {
    mode: String(b.mode),
    trips: ((b.trips as B[]) ?? []).map((t) => {
      const m = t.money as B;
      return {
        ...toPlTripRow(t),
        truckId: String(t.truck_id ?? ""),
        registrationNumber: String(t.registration_number ?? ""),
        disposal: (t.disposal as string | null) ?? null,
        journeyId: t.journey_id != null ? Number(t.journey_id) : null,
        journeyOf: t.journey_of != null ? String(t.journey_of) : null,
        money: {
          tripProfit: Number(m.trip_profit ?? 0), dieselRate: num(m.diesel_rate), diesel: num(m.diesel),
          gross: num(m.gross), costPerKm: num(m.cost_per_km), truckExpenses: num(m.truck_expenses),
          truckExpensesIncludeDiesel: Boolean(m.truck_expenses_include_diesel), finalProfit: num(m.final_profit),
          split: m.split
            ? ((s: B) => ({ emi: num(s.emi), adblue: num(s.adblue), tyre: num(s.tyre), maintenance: num(s.maintenance), compliance: num(s.compliance) }))(m.split as B)
            : null,
        },
      };
    }),
    tripTotals: {
      trips: Number(tt.trips), counted: Number(tt.counted), flagged: Number(tt.flagged),
      hire: Number(tt.hire), tripExpenses: Number(tt.trip_expenses), tripProfit: Number(tt.trip_profit),
      grossTrips: Number(tt.gross_trips), diesel: Number(tt.diesel), gross: Number(tt.gross),
      truckExpenses: Number(tt.truck_expenses), finalTrips: Number(tt.final_trips), final: num(tt.final),
      profitable: Number(tt.profitable), nonProfitable: Number(tt.non_profitable),
      profitablePct: num(tt.profitable_pct), nonProfitablePct: num(tt.non_profitable_pct), unjudged: Number(tt.unjudged),
      empty: ((e: B) => ({
        runs: Number(e.runs ?? 0), km: Number(e.km ?? 0), diesel: Number(e.diesel ?? 0),
        truckExpenses: Number(e.truck_expenses ?? 0), cost: Number(e.cost ?? 0), unjudged: Number(e.unjudged ?? 0),
        loadedKm: Number(e.loaded_km ?? 0),
      }))((tt.empty ?? {}) as B),
      finalAfterEmpty: num(tt.final_after_empty),
    },
    empties: ((b.empties as B[]) ?? []).map((x) => {
      const m = (x.money ?? {}) as B;
      return {
        kind: x.kind === "between" ? "between" as const : "sheet" as const,
        legs: ((x.legs as B[]) ?? []).map((l) => ({ from: String(l.from ?? ""), to: String(l.to ?? ""), km: Number(l.km ?? 0),
          before: l.before != null ? String(l.before) : null })),
        tripId: Number(x.trip_id), tripCode: String(x.trip_code ?? ""), trips: ((x.trips as string[]) ?? []).map(String),
        from: String(x.from ?? ""), to: String(x.to ?? ""), sheetKm: Number(x.sheet_km ?? 0),
        loadedKm: Number(x.loaded_km ?? 0), km: Number(x.km ?? 0), tripDate: String(x.trip_date ?? ""),
        truckId: String(x.truck_id ?? ""), registrationNumber: String(x.registration_number ?? ""),
        excludedFromTotals: Boolean(x.excluded_from_totals),
        diesel: num(m.diesel), truckExpenses: num(m.truck_expenses), finalProfit: num(m.final_profit),
        journeyId: x.journey_id != null ? Number(x.journey_id) : null,
      };
    }),
    journeys: ((b.journeys as B[]) ?? []).map((j) => {
      const m = (j.money ?? {}) as B;
      return {
        tripId: Number(j.trip_id), tripCode: String(j.trip_code ?? ""), tripDate: String(j.trip_date ?? ""),
        endDate: String(j.end_date ?? j.trip_date ?? ""),
        truckId: String(j.truck_id ?? ""), registrationNumber: String(j.registration_number ?? ""),
        tripIds: ((j.trip_ids as unknown[]) ?? []).map(Number), tripCodes: ((j.trip_codes as unknown[]) ?? []).map(String),
        returnLoads: Number(j.return_loads ?? 0),
        outside: ((j.outside as unknown[]) ?? []).map(String), zeroKm: ((j.zero_km as unknown[]) ?? []).map(String),
        underReview: ((j.under_review as unknown[]) ?? []).map(String),
        km: Number(j.km ?? 0), loadedKm: Number(j.loaded_km ?? 0), emptyKm: Number(j.empty_km ?? 0),
        hire: Number(j.hire ?? 0), tripExpenses: Number(j.trip_expenses ?? 0),
        money: { tripProfit: Number(m.trip_profit ?? 0), diesel: num(m.diesel), gross: num(m.gross),
          truckExpenses: num(m.truck_expenses), finalProfit: num(m.final_profit) },
        excludedFromTotals: Boolean(j.excluded_from_totals),
      };
    }),
    rowTotals: b.row_totals ? ((r: B) => {
      const e = (r.empty ?? {}) as B;
      return {
        rows: Number(r.rows ?? 0), counted: Number(r.counted ?? 0), journeys: Number(r.journeys ?? 0),
        journeysWithReturnLoads: Number(r.journeys_with_return_loads ?? 0),
        judged: Number(r.judged ?? 0), profitable: Number(r.profitable ?? 0), nonProfitable: Number(r.non_profitable ?? 0),
        profitablePct: num(r.profitable_pct), nonProfitablePct: num(r.non_profitable_pct), unjudged: Number(r.unjudged ?? 0),
        grossRows: Number(r.gross_rows ?? 0),
        diesel: Number(r.diesel ?? 0), gross: Number(r.gross ?? 0), truckExpenses: Number(r.truck_expenses ?? 0),
        final: num(r.final),
        empty: { runs: Number(e.runs ?? 0), km: Number(e.km ?? 0), diesel: Number(e.diesel ?? 0),
          truckExpenses: Number(e.truck_expenses ?? 0), cost: Number(e.cost ?? 0), unjudged: Number(e.unjudged ?? 0),
          loadedKm: Number(e.loaded_km ?? 0) },
        finalAfterEmpty: num(r.final_after_empty),
      };
    })(b.row_totals as B) : null,
    allTripCount: Number(b.all_trip_count ?? 0),
    trucks: ((b.trucks as B[]) ?? []).map((e) => {
      const m = e.money as B;
      return {
        ...toTruckPLEntry(e),
        money: {
          tripProfit: Number(m.trip_profit ?? 0), dieselRate: num(m.diesel_rate), diesel: num(m.diesel),
          gross: num(m.gross), adblueRate: num(m.adblue_rate), adblue: Number(m.adblue ?? 0),
          tyreRate: num(m.tyre_rate), tyres: num(m.tyres),
          running: Number(m.running ?? 0), fixed: Number(m.fixed ?? 0), net: Number(m.net ?? 0),
          incomplete: ((m.incomplete as string[]) ?? []).map(String),
          reconcile: ((rc: B) => ({
            tripsFinal: Number(rc.trips_final ?? 0), tripsJudged: Number(rc.trips_judged ?? 0),
            tripsCounted: Number(rc.trips_counted ?? 0), tripsFlagged: Number(rc.trips_flagged ?? 0),
            itemised: Boolean(rc.itemised),
            emptyRunning: Number(rc.empty_running ?? 0), emptyKm: Number(rc.empty_km ?? 0),
            betweenSheets: Number(rc.between_sheets ?? 0), betweenKm: Number(rc.between_km ?? 0),
            unjudged: Number(rc.unjudged ?? 0), unjudgedTrips: Number(rc.unjudged_trips ?? 0),
            unjudgedReturnLoads: Number(rc.unjudged_return_loads ?? 0),
            maintenance: Number(rc.maintenance ?? 0), emi: Number(rc.emi ?? 0),
            documents: Number(rc.documents ?? 0), other: Number(rc.other ?? 0),
            maintenanceActual: Number(rc.maintenance_actual ?? 0), emiActual: Number(rc.emi_actual ?? 0),
            documentsActual: Number(rc.documents_actual ?? 0),
            maintenanceOnTrips: Number(rc.maintenance_on_trips ?? 0), emiOnTrips: Number(rc.emi_on_trips ?? 0),
            documentsOnTrips: Number(rc.documents_on_trips ?? 0),
          }))((m.reconcile ?? {}) as B),
          gaps: ((m.gaps as B[]) ?? []).map((g) => ({
            tripId: Number(g.trip_id), fromTrip: String(g.from_trip ?? ""), toTrip: String(g.to_trip ?? ""),
            fromEndKm: Number(g.from_end_km ?? 0), toStartKm: Number(g.to_start_km ?? 0), km: Number(g.km ?? 0),
            tripDate: String(g.trip_date ?? ""), cost: num(g.cost),
          })),
          kmParts: ((k: B) => ({
            loaded: Number(k.loaded ?? 0), empty: Number(k.empty ?? 0), between: Number(k.between ?? 0),
            total: Number(k.total ?? 0), emptyPct: num(k.empty_pct),
          }))((m.km_parts ?? {}) as B),
          fuelCheck: ((f: B) => ({
            bought: Number(f.bought ?? 0), litres: Number(f.litres ?? 0), fills: Number(f.fills ?? 0),
            estimated: num(f.estimated), diffPct: num(f.diff_pct), off: Boolean(f.off),
          }))((m.fuel_check ?? {}) as B),
        },
      };
    }),
    truckTotals: {
      trucks: Number(kt.trucks), idle: Number(kt.idle), incomplete: Number(kt.incomplete),
      profitable: Number(kt.profitable), nonProfitable: Number(kt.non_profitable),
      trips: Number(kt.trips), km: Number(kt.km), hire: Number(kt.hire), tripExpenses: Number(kt.trip_expenses),
      tripProfit: Number(kt.trip_profit), diesel: Number(kt.diesel), gross: Number(kt.gross),
      running: Number(kt.running), fixed: Number(kt.fixed), net: Number(kt.net),
      whyDiffer: kt.why_differ
        ? ((w: B) => ({
            tripsFinal: Number(w.trips_final ?? 0), emi: Number(w.emi ?? 0), maintenance: Number(w.maintenance ?? 0),
            documents: Number(w.documents ?? 0), other: Number(w.other ?? 0),
            emptyRunning: Number(w.empty_running ?? 0), betweenSheets: Number(w.between_sheets ?? 0),
            idleTrucks: Number(w.idle_trucks ?? 0), noKmTrips: Number(w.no_km_trips ?? 0),
            unjudged: Number(w.unjudged ?? 0), unjudgedReturnLoads: Number(w.unjudged_return_loads ?? 0),
          }))(kt.why_differ as B)
        : null,
    },
    allTruckCount: Number(b.all_truck_count ?? 0),
    dataHealth: ((h: B) => ({
      noKmTrips: Number(h.no_km_trips ?? 0), noDieselTrips: Number(h.no_diesel_trips ?? 0),
      noDieselTrucks: Number(h.no_diesel_trucks ?? 0), documentsWithoutCost: Number(h.documents_without_cost ?? 0),
      sheetKmTrips: Number(h.sheet_km_trips ?? 0), shortSheets: Number(h.short_sheets ?? 0),
      sheetGaps: Number(h.sheet_gaps ?? 0), sheetGapKm: Number(h.sheet_gap_km ?? 0), sheetGapMinKm: Number(h.sheet_gap_min_km ?? 20),
      sheetGapMaxKm: Number(h.sheet_gap_max_km ?? 1500),
      sheetGapsNotCounted: Number(h.sheet_gaps_not_counted ?? 0), sheetGapNotCountedKm: Number(h.sheet_gap_not_counted_km ?? 0),
      kmIgnored: Number(h.km_ignored ?? 0),
      kmIgnoredList: ((h.km_ignored_list ?? []) as B[]).map((r) => ({
        tripCode: String(r.trip_code ?? ""), truckId: String(r.truck_id ?? ""), km: Number(r.km ?? 0),
        what: String(r.what ?? "Approx KM"), sheetKm: Number(r.sheet_km ?? 0), why: String(r.why ?? ""),
      })),
      fuelOffTrucks: Number(h.fuel_off_trucks ?? 0), fuelOffPct: Number(h.fuel_off_pct ?? 15),
      fuelOffList: ((h.fuel_off_list ?? []) as B[]).map((r) => ({
        truckId: String(r.truck_id ?? ""), bought: Number(r.bought ?? 0), estimated: num(r.estimated), diffPct: num(r.diff_pct),
      })),
      sheetGapList: ((h.sheet_gap_list ?? []) as B[]).map((g) => ({
        truckId: String(g.truck_id ?? ""), fromTrip: String(g.from_trip ?? ""), toTrip: String(g.to_trip ?? ""),
        fromEndKm: Number(g.from_end_km ?? 0), toStartKm: Number(g.to_start_km ?? 0), km: Number(g.km ?? 0), date: String(g.date ?? ""),
      })),
    }))((b.data_health ?? {}) as B),
  };
}

export const plSummaryApi = {
  /** The page's numbers, finished on the server for this period + mode (+ search). */
  getComputed: (startDate: string, endDate: string, mode: string, search = ""): Promise<PlComputed> => {
    const params = new URLSearchParams({ start_date: startDate, end_date: endDate, mode, search });
    return rawReq<B>(`/pl-summary/computed?${params}`).then((d) => convert(d, toPlComputed));
  },
  /** The Excel report's sheets as the preview shows them (formulas worked out). */
  getExportPreview: (query: string): Promise<{ filename: string; sheets: { name: string; rows: string[][] }[] }> =>
    rawReq<{ filename: string; sheets: { name: string; rows: string[][] }[] }>(`/pl-summary/export-preview?${query}`),
  /** Earliest trip sheet date on record (or null). */
  getFirstTripDate: (): Promise<string | null> =>
    req<{ first_trip_date: string | null }>("/pl-summary/first-trip-date").then((r) => r.first_trip_date),
  getTripBreakdown: (tripId: number): Promise<TripBreakdown> =>
    rawReq<B>(`/pl-summary/trip-breakdown/${tripId}`).then((b) => ({
      tripId: Number(b.trip_id),
      tripCode: String(b.trip_code ?? ""),
      tripSheetNo: String(b.trip_sheet_no ?? ""),
      truckId: String(b.truck_id ?? ""),
      registrationNumber: String(b.registration_number ?? ""),
      customerName: String(b.customer_name ?? ""),
      fromLocation: String(b.from_location ?? ""),
      toLocation: String(b.to_location ?? ""),
      hire: { gross: Number(b.hire?.gross ?? 0), commission: Number(b.hire?.commission ?? 0), net: Number(b.hire?.net ?? 0) },
      expenses: {
        total: Number(b.expenses?.total ?? 0),
        items: ((b.expenses?.items as B[]) ?? []).map((i) => ({ label: String(i.label ?? ""), amount: Number(i.amount ?? 0) })),
      },
      km: { start: Number(b.km?.start ?? 0), end: Number(b.km?.end ?? 0), total: Number(b.km?.total ?? 0),
        source: (["approx", "route"].includes(String(b.km?.source)) ? b.km.source : "sheet") as "approx" | "route" | "sheet",
        sheet: Number(b.km?.sheet ?? b.km?.total ?? 0) },
      flaggedForRecheck: Boolean(b.flagged_for_recheck),
      flaggedRemark: (b.flagged_remark as string | null) ?? null,
      cost: b.cost
        ? { Manual: toBreakdownCost(b.cost.Manual), Basic: toBreakdownCost(b.cost.Basic), Advanced: toBreakdownCost(b.cost.Advanced) }
        : null,
      fixedMonth: b.fixed_month
        ? ((f: B) => {
            const n = (v: unknown) => (v == null ? null : Number(v));
            const rate = (r: B) => ({ km: Number(r?.km ?? 0), emi: n(r?.emi), documents: n(r?.documents), maintenance: n(r?.maintenance) });
            return {
              month: String(f.month ?? ""), emi: Number(f.emi ?? 0), documents: Number(f.documents ?? 0),
              maintenance: Number(f.maintenance ?? 0), normalKm: Number(f.normal_km ?? 0),
              monthsUsed: Number(f.months_used ?? 0), settingKm: Number(f.setting_km ?? 0),
              rates: { Basic: rate(f.rates?.Basic), Advanced: rate(f.rates?.Advanced) },
            };
          })(b.fixed_month as B)
        : null,
      runningMonth: b.running_month
        ? ((r: B) => {
            const n = (v: unknown) => (v == null ? null : Number(v));
            return { dieselPrice: n(r.diesel_price), pricePaid: Boolean(r.price_paid), mileage: n(r.mileage),
                     dieselRate: n(r.diesel_rate), tyreRate: n(r.tyre_rate) };
          })(b.running_month as B)
        : null,
    })),
  get: (startDate: string, endDate: string, truckId?: string): Promise<TruckPLEntry[]> => {
    const params = new URLSearchParams({ start_date: startDate, end_date: endDate });
    if (truckId) params.set("truck_id", truckId);
    return req<B[]>(`/pl-summary?${params}`).then((data) => mapList(data, toTruckPLEntry));
  },
};

// ---------------------------------------------------------------------------
// Edit Approvals
// ---------------------------------------------------------------------------

function toEditApproval(b: B): EditApprovalRequest {
  return {
    id: String(b.id),
    staffDbId: Number(b.staff_db_id),
    staffName: String(b.staff_name ?? ""),
    staffCode: b.staff_code ?? null,
    resourceType: b.resource_type as EditApprovalResourceType,
    resourceId: Number(b.resource_id),
    resourceName: String(b.resource_name ?? ""),
    action: b.action as EditApprovalAction,
    reason: String(b.reason ?? ""),
    proposedChanges: (b.proposed_changes as Record<string, unknown>) ?? null,
    adminNote: b.admin_note ?? null,
    approvedByName: b.approved_by_name ?? null,
    status: (b.status ?? "Pending") as EditApprovalRequest["status"],
    approvedAt: b.approved_at ?? null,
    expiresAt: b.expires_at ?? null,
    createdAt: b.created_at ?? null,
    usedAt: b.used_at ?? null,
    requesterSeenAt: (b.requester_seen_at as string | null) ?? null,
  };
}

export type EditApprovalEditEventType = "Edit Request Approved" | "Edit Request Rejected";

export type EditApprovalEditEventRow = {
  id: number;
  staffName: string;
  resourceType: string;
  resourceName: string;
  event: EditApprovalEditEventType;
  actorName: string;
  createdAt: string;
};

export const editApprovalsApi = {
  list: (status?: string, resourceType?: string) => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (resourceType) params.set("resource_type", resourceType);
    const qs = params.toString();
    return req<B[]>(`/edit-approvals${qs ? `?${qs}` : ""}`).then((d) => mapList(d, toEditApproval));
  },
  getMyActive: () =>
    req<B[]>("/edit-approvals/my-active").then((d) => mapList(d, toEditApproval)),
  getMine: (status?: string) => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    return req<B[]>(`/edit-approvals/mine${qs}`).then((d) => mapList(d, toEditApproval));
  },
  /** Clears the bell badge for this user's decided edit requests. */
  markMineSeen: (): Promise<void> =>
    req<void>("/edit-approvals/mine/mark-seen", { method: "POST" }),
  create: (payload: {
    resourceType: EditApprovalResourceType;
    resourceId: number;
    resourceName: string;
    action: EditApprovalAction;
    reason: string;
    proposedChanges?: Record<string, unknown>;
  }) =>
    req<B>("/edit-approvals", {
      method: "POST",
      body: JSON.stringify({
        resource_type: payload.resourceType,
        resource_id: payload.resourceId,
        resource_name: payload.resourceName,
        action: payload.action,
        reason: payload.reason,
        proposed_changes: payload.proposedChanges ?? null,
      }),
    }).then((d) => convert(d, toEditApproval)),
  approve: (id: string, adminNote?: string) =>
    req<B>(`/edit-approvals/${id}/approve`, {
      method: "PATCH",
      body: adminNote !== undefined ? JSON.stringify({ admin_note: adminNote }) : undefined,
    }).then((d) => convert(d, toEditApproval)),
  reject: (id: string) =>
    req<B>(`/edit-approvals/${id}/reject`, { method: "PATCH" }).then((d) => convert(d, toEditApproval)),
  remove: (id: string) =>
    req<void>(`/edit-approvals/${id}`, { method: "DELETE" }),
  listEditEvents: (): Promise<EditApprovalEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/edit-approvals/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        staffName: String(r.staff_name ?? ""),
        resourceType: String(r.resource_type ?? ""),
        resourceName: String(r.resource_name ?? ""),
        event: String(r.event) as EditApprovalEditEventType,
        actorName: String(r.actor_name ?? ""),
        createdAt: String(r.created_at ?? ""),
      }))
    ),
};

// ---------------------------------------------------------------------------
// Notifications API (persistent, role-targeted)
// ---------------------------------------------------------------------------

export type ServerNotification = {
  id: number;
  eventType: string;
  title: string;
  message: string;
  tripIdStr: string;
  bookingRef: string;
  createdBy: string;
  createdAt: string;
};

export const notificationsApi = {
  list: (unreadOnly = true) =>
    req<B[]>(`/notifications?unread_only=${unreadOnly}`).then((rows) =>
      rows.map((r) => ({
        id: Number(r.id),
        eventType: String(r.event_type ?? ""),
        title: String(r.title ?? ""),
        message: String(r.message ?? ""),
        tripIdStr: String(r.trip_id_str ?? ""),
        bookingRef: String(r.booking_reference_no ?? ""),
        createdBy: String(r.created_by ?? ""),
        createdAt: String(r.created_at ?? ""),
      }) as ServerNotification)
    ),
  markRead: (id: number) => req<B>(`/notifications/${id}/read`, { method: "POST" }),
  /** What this person removed from their bell (bell only; the Notifications page keeps everything). */
  bellHidden: () => req<string[]>("/notifications/bell-hidden"),
  hideFromBell: (keys: string[]) =>
    req<string[]>("/notifications/bell-hidden", { method: "POST", body: JSON.stringify({ keys }) }),
  /** exclude: event types to leave unread. */
  markAllRead: (exclude: string[] = []) =>
    req<{ ok: boolean }>(
      `/notifications/read-all${exclude.length ? `?exclude=${encodeURIComponent(exclude.join(","))}` : ""}`,
      { method: "POST" },
    ),
};

export type Reminder = {
  kind: string;
  severity: "overdue" | "due_soon";
  title: string;
  detail: string;
  entity: string;
  dueDate: string;
  daysLeft: number;
  href: string;
};

// ---------------------------------------------------------------------------
// Celebrations — staff birthdays, the December season, Founding Day.
// Uncached on purpose (rawReq): the persisted GET cache would keep showing
// yesterday's answer, or one from before a date of birth was corrected.
// previewQuery() adds Admin's Celebrations Management preview, if any.
// ---------------------------------------------------------------------------

export type BirthdayToday = {
  celebrating: boolean; mine: boolean; name: string | null; date: string;
  message: string; signature: string;
};
export const birthdayApi = {
  today: () =>
    rawReq<B>(`/celebrations/birthday${previewQuery()}`).then((r) => ({
      celebrating: !!r.celebrating,
      mine: !!r.mine,
      name: r.name ?? null,
      date: String(r.date ?? ""),
      message: String(r.message ?? ""),
      signature: String(r.signature ?? ""),
    }) as BirthdayToday),
};

export type FestiveSeason = {
  enabled: boolean;
  active: boolean;
  greeting: "christmas" | "newyear" | null;
  newYear: number;
  seasonKey: string;
  date: string;
  messages: { christmas: string; newyear: string; signature: string };
};
export const seasonApi = {
  get: () =>
    rawReq<B>(`/celebrations/season${previewQuery()}`).then((r) => ({
      enabled: !!r.enabled,
      active: !!r.active,
      greeting: r.greeting === "christmas" || r.greeting === "newyear" ? r.greeting : null,
      newYear: Number(r.new_year ?? 0),
      seasonKey: String(r.season_key ?? ""),
      date: String(r.date ?? ""),
      messages: {
        christmas: String(r.messages?.christmas ?? ""),
        newyear: String(r.messages?.newyear ?? ""),
        signature: String(r.messages?.signature ?? ""),
      },
    }) as FestiveSeason),
};

export type FoundingDay = {
  enabled: boolean;
  active: boolean;
  years: number;
  ordinal: string;
  milestone: boolean;
  date: string;
  stats: { tripsCompleted: number; trucks: number; customers: number } | null;
  message: string;
  signature: string;
};
export const foundingApi = {
  get: () =>
    rawReq<B>(`/celebrations/founding${previewQuery()}`).then((r) => ({
      enabled: !!r.enabled,
      active: !!r.active,
      years: Number(r.years ?? 0),
      ordinal: String(r.ordinal ?? ""),
      milestone: !!r.milestone,
      date: String(r.date ?? ""),
      stats: r.stats
        ? { tripsCompleted: Number(r.stats.trips_completed ?? 0), trucks: Number(r.stats.trucks ?? 0), customers: Number(r.stats.customers ?? 0) }
        : null,
      message: String(r.message ?? ""),
      signature: String(r.signature ?? ""),
    }) as FoundingDay),
};

export type CelebrationKey = "birthdays" | "season" | "founding" | "teatime";
export type CelebrationMessages = { birthday: string; christmas: string; newyear: string; founding: string; signature: string };
export type CelebrationsOverview = {
  today: string;
  switches: Record<CelebrationKey, boolean>;
  messages: CelebrationMessages;
  defaults: CelebrationMessages;
  maxMessage: number;
  upcoming: { date: string; days: number; kind: "birthday" | "season" | "founding"; title: string; detail: string }[];
  history: { event: string; actor: string | null; detail: string | null; at: string | null }[];
};
/** What Joshine wears today: the person's birthday, Founding Day (5 Jan) or Christmas (24–25 Dec). */
export type JoshineOutfitKey = "birthday" | "founding" | "christmas";
/** What Joshine's greeting needs to know about the signed-in person today. */
export type GreetingContext = {
  today: string;
  lastSeen: string | null;
  awayDays: number | null;
  firstVisit: boolean;
  birthday: boolean;
  workYears: number | null;
  festival: { key: string; name: string } | null;
  outfit: JoshineOutfitKey | null;
  /** On Founding Day: how many years (for the crown). */
  foundingYears: number | null;
};
/** ID Forge (Admin): the company details on the back of every ID card, and
 *  the company seal (a PNG/JPEG data: URL) on the front above Issuing Authority. */
export type IdCardCompany = { address: string; phone: string; email: string; website: string; seal: string | null };
export const idForgeApi = {
  company: () => rawReq<IdCardCompany>("/id-forge/company").then((c) => ({ ...c, seal: c.seal ?? null })),
  saveCompany: (details: IdCardCompany) =>
    rawReq<IdCardCompany>("/id-forge/company", { method: "PUT", body: JSON.stringify(details) }).then((c) => ({ ...c, seal: c.seal ?? null })),
};
/** Celebrations Management (Admin). */
export const celebrationsApi = {
  overview: () =>
    rawReq<B>("/celebrations").then((r) => ({
      today: String(r.today ?? ""),
      switches: r.switches,
      messages: r.messages,
      defaults: r.defaults,
      maxMessage: Number(r.max_message ?? 250),
      upcoming: r.upcoming ?? [],
      history: r.history ?? [],
    }) as CelebrationsOverview),
  setSwitch: (key: CelebrationKey, enabled: boolean) =>
    rawReq<{ key: string; enabled: boolean }>("/celebrations/switch", { method: "PUT", body: JSON.stringify({ key, enabled }) }),
  setMessages: (messages: Partial<CelebrationMessages>) =>
    rawReq<CelebrationMessages>("/celebrations/messages", { method: "PUT", body: JSON.stringify(messages) }),
  /** Every user: whether Admin has tea time on for everyone. */
  teaTime: (): Promise<boolean> =>
    rawReq<{ enabled: boolean }>("/celebrations/tea-time").then((r) => Boolean(r.enabled)),
  /** Every user: last visit, birthday, work anniversary, Christmas / New Year / Founding Day, and Joshine's outfit. */
  greeting: () =>
    rawReq<B>(`/celebrations/greeting${previewQuery()}`).then((r) => ({
      today: String(r.today ?? ""),
      lastSeen: (r.last_seen as string | null) ?? null,
      awayDays: typeof r.away_days === "number" ? r.away_days : null,
      firstVisit: Boolean(r.first_visit),
      birthday: Boolean(r.birthday),
      workYears: typeof r.work_years === "number" ? r.work_years : null,
      festival: (r.festival as GreetingContext["festival"]) ?? null,
      outfit: (["birthday", "founding", "christmas"] as const).find((k) => k === r.outfit) ?? null,
      foundingYears: typeof r.founding_years === "number" ? r.founding_years : null,
    }) as GreetingContext),
};

/** One document on the daily Documents Expiring pop-up (2026-12-09). */
export type ExpiringDocument = {
  kind: string; label: string; group: "truck" | "driver";
  /** Truck registration or driver name. */
  entity: string; truckCode: string | null;
  dueDate: string; daysLeft: number; windowDays: number; href: string;
};
/** Daily Documents Expiring pop-up: shown once a day, after attendance, to
 *  the people who handle renewals (backend routers/notifications.py). */
export const documentExpiryApi = {
  get: () =>
    req<{ show: boolean; items: B[] }>("/notifications/document-expiry").then((r) => ({
      show: Boolean(r.show),
      items: (r.items ?? []).map((i) => ({
        kind: String(i.kind ?? ""), label: String(i.label ?? ""),
        group: (i.group === "driver" ? "driver" : "truck") as ExpiringDocument["group"],
        entity: String(i.entity ?? ""), truckCode: i.truck_code ? String(i.truck_code) : null,
        dueDate: String(i.due_date ?? ""), daysLeft: Number(i.days_left ?? 0),
        windowDays: Number(i.window_days ?? 30), href: String(i.href ?? "/"),
      }) as ExpiringDocument),
    })),
  /** Closed for today. */
  seen: () => req<{ ok: boolean }>("/notifications/document-expiry/seen", { method: "POST" }),
};

export const remindersApi = {
  list: () =>
    req<B[]>("/notifications/reminders").then((rows) =>
      rows.map((r) => ({
        kind: String(r.kind ?? ""),
        severity: (r.severity === "overdue" ? "overdue" : "due_soon") as Reminder["severity"],
        title: String(r.title ?? ""),
        detail: String(r.detail ?? ""),
        entity: String(r.entity ?? ""),
        dueDate: String(r.due_date ?? ""),
        daysLeft: Number(r.days_left ?? 0),
        href: String(r.href ?? "/"),
      }))
    ),
};

export type AuditLogEntry = {
  id: number;
  event: string;
  outcome: string;
  actorName: string | null;
  actorRole: string | null;
  resource: string | null;
  ipAddress: string | null;
  detail: string | null;
  createdAt: string | null;
};

export type LockoutEntry = {
  ipAddress: string;
  username: string;
  failedAttempts: number;
  lockedUntilSeconds: number;
};

export const securityApi = {
  getAuditLogs: (params?: { skip?: number; limit?: number; event?: string; user?: string; ip?: string; dateFrom?: string; dateTo?: string }) => {
    const qs = new URLSearchParams();
    if (params?.skip !== undefined) qs.set("skip", String(params.skip));
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.event) qs.set("event", params.event);
    if (params?.user) qs.set("user", params.user);
    if (params?.ip) qs.set("ip", params.ip);
    if (params?.dateFrom) qs.set("date_from", params.dateFrom);
    if (params?.dateTo) qs.set("date_to", params.dateTo);
    return req<{ total: number; items: B[] }>(`/auth/audit-logs?${qs.toString()}`).then((r) => ({
      total: r.total,
      items: r.items.map((b) => ({
        id: Number(b.id),
        event: String(b.event ?? ""),
        outcome: String(b.outcome ?? ""),
        actorName: b.actor_name ? String(b.actor_name) : null,
        actorRole: b.actor_role ? String(b.actor_role) : null,
        resource: b.resource ? String(b.resource) : null,
        ipAddress: b.ip_address ? String(b.ip_address) : null,
        detail: b.detail ? String(b.detail) : null,
        createdAt: b.created_at ? String(b.created_at) : null,
      })) as AuditLogEntry[],
    }));
  },
  getLockouts: () =>
    req<{ items: B[] }>("/auth/lockouts").then((r) => ({
      items: r.items.map((b) => ({
        ipAddress: String(b.ip_address ?? ""),
        username: String(b.username ?? ""),
        failedAttempts: Number(b.failed_attempts ?? 0),
        lockedUntilSeconds: Number(b.locked_until_seconds ?? 0),
      })) as LockoutEntry[],
    })),
  resetLockout: (ipAddress: string, username: string) =>
    req<void>("/auth/lockouts/reset", {
      method: "POST",
      body: JSON.stringify({ ip_address: ipAddress, username }),
    }),
  // Longest a staff shift may run from check-in before it is closed automatically.
  getMaxShiftHours: () =>
    req<{ hours: number }>("/settings/max-shift-hours").then((r) => Number(r.hours)),
  updateMaxShiftHours: (hours: number) =>
    req<{ hours: number }>("/settings/max-shift-hours", {
      method: "PUT",
      body: JSON.stringify({ hours }),
    }).then((r) => Number(r.hours)),
  // Whether marking attendance is required — just the stored flag for now,
  // nothing enforces it yet (see SetWorkingHoursDialog.tsx).
  getAttendanceMandatory: () =>
    req<{ mandatory: boolean }>("/settings/attendance-mandatory").then((r) => Boolean(r.mandatory)),
  updateAttendanceMandatory: (mandatory: boolean) =>
    req<{ mandatory: boolean }>("/settings/attendance-mandatory", {
      method: "PUT",
      body: JSON.stringify({ mandatory }),
    }).then((r) => Boolean(r.mandatory)),
  // Most that can be entered as the advance when a driver is marked On Workshop.
  getDriverAdvanceMax: () =>
    req<{ amount: number }>("/settings/driver-advance-max").then((r) => Number(r.amount)),
  updateDriverAdvanceMax: (amount: number) =>
    req<{ amount: number }>("/settings/driver-advance-max", {
      method: "PUT",
      body: JSON.stringify({ amount }),
    }).then((r) => Number(r.amount)),
  // Whether the auto-close-shift background sweep runs at all. Manual
  // "Close Shift" (self or Admin) always works regardless of this flag.
  getAutoCloseEnabled: () =>
    req<{ enabled: boolean }>("/settings/auto-close-enabled").then((r) => Boolean(r.enabled)),
  updateAutoCloseEnabled: (enabled: boolean) =>
    req<{ enabled: boolean }>("/settings/auto-close-enabled", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }).then((r) => Boolean(r.enabled)),
  getDeviceLock: () =>
    req<{ enabled: boolean; admin_limit: number; staff_limit: number }>("/settings/device-lock").then((r) => ({
      enabled: Boolean(r.enabled),
      adminLimit: Number(r.admin_limit),
      staffLimit: Number(r.staff_limit),
    })),
  updateDeviceLock: (payload: { enabled?: boolean; adminLimit?: number; staffLimit?: number }) =>
    req<{ enabled: boolean; admin_limit: number; staff_limit: number }>("/settings/device-lock", {
      method: "PUT",
      body: JSON.stringify({
        enabled: payload.enabled,
        admin_limit: payload.adminLimit,
        staff_limit: payload.staffLimit,
      }),
    }).then((r) => ({ enabled: Boolean(r.enabled), adminLimit: Number(r.admin_limit), staffLimit: Number(r.staff_limit) })),
  resetAllDevices: () =>
    req<{ ok: boolean; cleared: number }>("/settings/device-lock/reset-all", {
      method: "POST",
    }),
};

export type SheetKmNeighbour = {
  tripCode: string; date: string | null; startKm: number; endKm: number;
  /** Where that trip ran (its sheet's From / To, else the booking's) and its Approx KM. */
  origin: string; destination: string; approxKm: number;
  /** Where its End KM was read: its From place for a round-trip sheet (Export), else its To place. */
  endsAt: string; roundTrip: boolean;
};
/** An earlier Closed trip of the truck with no trip sheet yet (enter it first). */
export type SheetKmMissing = { tripDbId: string; tripCode: string; date: string };
/** What the trip should run, one way (backend trip_km.expected_km): its Approx KM, else its route's, else Geoapify. */
export type SheetKmExpected = {
  km: number;
  source: "trip" | "route" | "map";
  /** False for a rough Geoapify match (a place not found exactly): shown, but no reason asked for. */
  sure: boolean;
  detail: string;
  /** The route's one-way km; `km` = this × legs. */
  oneWayKm: number;
  /** 1 or 2 legs; null while the sheet hasn't said if a Return Trip follows. */
  legs: number | null;
  /** True until that's answered: no hint, no check. */
  pending: boolean;
};
export type SheetKmCheck = {
  warnings: { field: "start" | "end"; message: string }[];
  previous: SheetKmNeighbour | null;
  next: SheetKmNeighbour | null;
  highestOtherReading: number | null;
  /** What saving does to the truck's odometer when End KM is lowered on an edit. */
  odometerNote: string | null;
  /** Earlier Closed trips of this truck with no sheet: a new sheet can't be saved over them (Admin: with a reason). */
  missing: SheetKmMissing[];
  /** What this trip should run — the End KM hint and the KM variance check. */
  expected: SheetKmExpected | null;
  /** The truck's next booked trip — a Return Trip there answers "Is there a Return Trip after this one?". */
  nextTrip: { tripCode: string; category: string; date: string } | null;
  /** The trip this one is linked after (Assign Trip) and, for a Return Load, its journey's head. */
  linkedAfter: { code: string; headCode: string | null } | null;
};

// ---------------------------------------------------------------------------
// Proof and Documents — every proof/document in one place (read-only)
// ---------------------------------------------------------------------------

export type DocumentItem = {
  key: string;
  category: string;
  categoryLabel: string;
  date: string | null;
  title: string;
  truckId: string | null;
  registrationNumber: string | null;
  party: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  amount: number | null;
  fileName: string | null;      // null on the Missing proof list
  sizeBytes: number | null;
  uploadedBy: string | null;
  uploadedAt: string | null;
  status: string | null;
  link: string | null;          // the page the document belongs to
  ref: string | null;           // e.g. "Maintenance record #12"
};

function toDocumentItem(b: B): DocumentItem {
  return {
    key: String(b.key), category: String(b.category), categoryLabel: String(b.category_label ?? ""),
    date: b.date ?? null, title: String(b.title ?? ""), truckId: b.truck_id ?? null,
    registrationNumber: b.registration_number ?? null, party: b.party ?? null,
    invoiceNumber: b.invoice_number ?? null, invoiceDate: b.invoice_date ?? null,
    amount: b.amount != null ? Number(b.amount) : null, fileName: b.file_name ?? null,
    sizeBytes: b.size_bytes ?? null, uploadedBy: b.uploaded_by ?? null, uploadedAt: b.uploaded_at ?? null,
    status: b.status ?? null, link: b.link ?? null, ref: b.ref ?? null,
  };
}

/** Reports Center's trip windows: how many trips each pill and each Trip
 *  Category would give (GET /exports/trip-report-counts). */
export type TripReportCounts = {
  stages: Record<string, number>;
  stageTotal: number;
  categories: Record<string, number>;
  categoryTotal: number;
};

/** Reports Center's Tyre Inventory window: tyres per status and per brand (GET /exports/tyre-report-counts). */
export type TyreReportCounts = {
  stages: Record<string, number>;
  stageTotal: number;
  brands: Record<string, number>;
  brandTotal: number;
};

export const tyreReportApi = {
  counts: (params: Record<string, string>): Promise<TyreReportCounts> =>
    rawReq<B>(`/exports/tyre-report-counts?${new URLSearchParams(params)}`).then((d) => ({
      stages: (d.stages ?? {}) as Record<string, number>,
      stageTotal: Number(d.stage_total ?? 0),
      brands: (d.brands ?? {}) as Record<string, number>,
      brandTotal: Number(d.brand_total ?? 0),
    })),
};

export const tripReportApi = {
  counts: (params: Record<string, string>): Promise<TripReportCounts> =>
    rawReq<B>(`/exports/trip-report-counts?${new URLSearchParams(params)}`).then((d) => ({
      stages: (d.stages ?? {}) as Record<string, number>,
      stageTotal: Number(d.stage_total ?? 0),
      categories: (d.categories ?? {}) as Record<string, number>,
      categoryTotal: Number(d.category_total ?? 0),
    })),
};

export type ProofPackSummary = {
  categories: { key: string; label: string }[];
  canIncludeIds: boolean;
  documents: number;
  bytes: number;
  amount: number;
  missing: number;
  maxDocuments: number;
  maxBytes: number;
  tooBig: boolean;
};

export const documentsApi = {
  /** Everything this role may see, plus the types it may filter by. Always fresh. */
  list: (): Promise<{ categories: { key: string; label: string }[]; items: DocumentItem[] }> =>
    rawReq<B>("/documents").then((d) => ({
      categories: ((d.categories as B[]) ?? []).map((c) => ({ key: String(c.key), label: String(c.label) })),
      items: ((d.items as B[]) ?? []).map(toDocumentItem),
    })),
  /** What a Proof Pack with these filters would hold (Reports Center), before building it. */
  packSummary: (params: Record<string, string>): Promise<ProofPackSummary> =>
    rawReq<B>(`/documents/pack/summary?${new URLSearchParams(params)}`).then((d) => ({
      categories: ((d.categories as B[]) ?? []).map((c) => ({ key: String(c.key), label: String(c.label) })),
      canIncludeIds: !!d.can_include_ids,
      documents: Number(d.documents ?? 0),
      bytes: Number(d.bytes ?? 0),
      amount: Number(d.amount ?? 0),
      missing: Number(d.missing ?? 0),
      maxDocuments: Number(d.max_documents ?? 0),
      maxBytes: Number(d.max_bytes ?? 0),
      tooBig: !!d.too_big,
    })),
  /** The Proof Pack itself: one PDF of every document in the selection. */
  pack: (params: Record<string, string>): Promise<{ blob: Blob; filename: string }> =>
    fetchExcel(`/documents/pack?${new URLSearchParams(params)}`, "Proof_Pack.pdf"),
  /** Costs that still have no proof. */
  missing: (): Promise<DocumentItem[]> => rawReq<B[]>("/documents/missing").then((d) => mapList(d, toDocumentItem)),
  /** One document's file, fetched with the auth header (checked by the page's own rules). */
  fetchBlob: async (key: string): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/documents/file/${encodeURIComponent(key)}`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the file: HTTP ${res.status}`));
    return res.blob();
  },
};

// ---------------------------------------------------------------------------
// Running Cost Calculator API
// ---------------------------------------------------------------------------

type RccModeData = {
  costPerLitre: string;
  /** Tyre Cost Configuration quantities: layout → tyre type → quantity. */
  tyreCostConfigQty?: Record<string, Record<string, string>>;
  tyreEntries: Record<string, { cost: string; range: string }>;
  runEntries: Record<string, { month: string; day: string }>;
  /** AdBlue Details: manufacturer id → AdBlue price per litre. */
  adbluePrices?: Record<string, string>;
  truckMetrics: Record<string, {
    emiAmount: string;
    emiPerDay: string;
    emiPerKm: string;
    mileage: string;
    tyreType: string;
    tyrePerKm: string;
    maintenancePerKm: string;
    complianceCostPerYear: string;
    adblueConsumeLKm: string;
    adblueManufacturer: string;
    adbluePerKm: string;
  }>;
};

export type RccState = {
  Manual: RccModeData;
  Basic: RccModeData;
  Advanced: RccModeData;
};

function _parseModeData(d: Record<string, any>): RccModeData {
  return {
    costPerLitre: d.cost_per_litre ?? "",
    tyreCostConfigQty: d.tyre_cost_config_qty ?? {},
    tyreEntries: Object.fromEntries(
      Object.entries(d.tyre_entries ?? {}).map(([k, v]: [string, any]) => [k, { cost: v.cost ?? "", range: v.range ?? "" }])
    ),
    runEntries: Object.fromEntries(
      Object.entries(d.run_entries ?? {}).map(([k, v]: [string, any]) => [k, { month: v.month ?? "", day: v.day ?? "" }])
    ),
    adbluePrices: d.adblue_prices ?? {},
    truckMetrics: Object.fromEntries(
      Object.entries(d.truck_metrics ?? {}).map(([k, v]: [string, any]) => {
        return [k, {
          emiAmount: v.emi_amount ?? "",
          emiPerDay: v.emi_per_day ?? "",
          emiPerKm:  v.emi_per_km  ?? "",
          mileage: v.mileage ?? "",
          tyreType: v.tyre_type ?? "",
          tyrePerKm: v.tyre_per_km ?? "",
          maintenancePerKm: v.maintenance_per_km ?? "",
          complianceCostPerYear: v.compliance_cost_per_year ?? "",
          adblueConsumeLKm: v.adblue_consume_l_per_km ?? "",
          adblueManufacturer: v.adblue_manufacturer_id ?? "",
          adbluePerKm: v.adblue_per_km ?? "",
        }];
      })
    ),
  };
}

function _serializeModeData(d: RccModeData) {
  return {
    cost_per_litre: d.costPerLitre,
    // Saved on the server so Manual Cost/KM can be worked out there.
    tyre_cost_config_qty: d.tyreCostConfigQty ?? {},
    tyre_entries: Object.fromEntries(
      Object.entries(d.tyreEntries).map(([k, v]) => [k, { cost: v.cost, range: v.range }])
    ),
    run_entries: Object.fromEntries(
      Object.entries(d.runEntries).map(([k, v]) => [k, { month: v.month, day: v.day }])
    ),
    adblue_prices: d.adbluePrices ?? {},
    truck_metrics: Object.fromEntries(
      Object.entries(d.truckMetrics).map(([k, v]) => [k, {
        emi_amount:  v.emiAmount,
        emi_per_day: v.emiPerDay,
        emi_per_km:  v.emiPerKm,
        mileage: v.mileage,
        tyre_type: v.tyreType,
        tyre_per_km: v.tyrePerKm,
        maintenance_per_km: v.maintenancePerKm,
        compliance_cost_per_year: v.complianceCostPerYear,
        adblue_consume_l_per_km: v.adblueConsumeLKm,
        adblue_manufacturer_id: v.adblueManufacturer,
        adblue_per_km: v.adbluePerKm,
      }])
    ),
  };
}

const _emptyRccModeData = (): RccModeData => ({
  costPerLitre: "", tyreEntries: {}, runEntries: {}, truckMetrics: {},
});
// _emptyRccModeData is available for callers that need a typed empty state

/** "How is this calculated?" for one truck in one mode (Running Cost Calculator). */
export type CostExplanation = {
  truckId: string;
  registrationNumber: string;
  tyreLayout: string;
  mode: string;
  total: number | null;
  note: string | null;
  distance: { monthlyAvg: number; dailyAvg: number; trips: number; missingSheets: number; configuredKmPerDay: number | null };
  parts: {
    key: string;
    label: string;
    value: number | null;
    formula: string | null;
    missing: string | null;
    inputs: { label: string; value: string; detail: string | null; source: string | null; href: string | null }[];
    /** The rows behind this part (fitted tyres, documents, loans…), if any. */
    table: ExplainTable | null;
  }[];
};

export type ExplainTable = {
  title: string | null;
  columns: string[];
  rows: string[][];
  footer: string[] | null;
  /** Column indexes to right-align (numbers). */
  numeric: number[];
};

/** One truck's Cost/KM and its five parts (₹/km; null = no data). */
export type ServerCostParts = {
  total: number | null;
  emi: number | null;
  fuel: number | null;
  adblue: number | null;
  tyre: number | null;
  maintenance: number | null;
  compliance: number | null;
};

/** A truck's distance stats (Truck Run Record) — see backend truck_run_stats_all. */
export type TruckRunStats = {
  totalDistance: number;
  tripsWithDistance: number;
  /** Completed trips still without a trip sheet — not counted in the average. */
  missingSheets: number;
  firstTripDate: string | null;
  /** The span ends here: the latest trip entered in the whole system. */
  dataUntil: string | null;
  days: number;
  months: number;
  monthlyAvg: number;
  dailyAvg: number;
  avgPerTrip: number;
  longest: number;
  shortest: number;
  /** What Advanced divides monthly costs by: the average km of the months the
   *  truck actually worked, in the last 6 (idle months left out). */
  normalKm: number;
  normalMonths: number;
};

function toRunStats(b: B): TruckRunStats {
  return {
    totalDistance: Number(b.total_distance ?? 0),
    tripsWithDistance: Number(b.trips_with_distance ?? 0),
    missingSheets: Number(b.missing_sheets ?? 0),
    firstTripDate: b.first_trip_date ?? null,
    dataUntil: b.data_until ?? null,
    days: Number(b.days ?? 0),
    months: Number(b.months ?? 0),
    monthlyAvg: Number(b.monthly_avg ?? 0),
    dailyAvg: Number(b.daily_avg ?? 0),
    avgPerTrip: Number(b.avg_per_trip ?? 0),
    longest: Number(b.longest ?? 0),
    shortest: Number(b.shortest ?? 0),
    normalKm: Number(b.normal_km ?? 0),
    normalMonths: Number(b.normal_months ?? 0),
  };
}

export const runningCostApi = {
  getState: (): Promise<RccState> =>
    req<Record<string, any>>("/running-cost/state").then((d) => ({
      Manual:   _parseModeData(d.Manual   ?? {}),
      Basic:    _parseModeData(d.Basic    ?? {}),
      Advanced: _parseModeData(d.Advanced ?? {}),
    })),

  saveState: (state: RccState): Promise<void> =>
    req<void>("/running-cost/state", {
      method: "PUT",
      body: JSON.stringify({
        Manual:   _serializeModeData(state.Manual),
        Basic:    _serializeModeData(state.Basic),
        Advanced: _serializeModeData(state.Advanced),
      }),
    }),

  // Server-persisted cache of each truck's final computed Cost/Km per mode —
  // written live by this calculator, read by P&L Summary's Truck
  // Profitability tab. Replaces the old localStorage hand-off between the
  // two pages, which broke across browsers/devices and mismatched modes.
  getCostPerKm: (): Promise<Record<string, Record<string, number | null>>> =>
    req<Record<string, Record<string, number | null>>>("/running-cost/cost-per-km"),
  /** {mode: {truck fleet ID: diesel cost per km}} — the calculator's "Mileage"
   * line (diesel price ÷ km/L). Profitability's Gross Profit uses it. */
  /** {mode: {truck fleet ID: {fuel, tyre}}} — the calculator's "Mileage" and
   * "Tyre Charges" per km. Truck Profitability's Diesel and Tyres use them. */
  getCostPartsPerKm: (): Promise<Record<string, Record<string, { fuel: number | null; tyre: number | null }>>> =>
    req<Record<string, Record<string, { fuel: number | null; tyre: number | null }>>>("/running-cost/cost-parts-per-km"),
  getMileageCostPerKm: (): Promise<Record<string, Record<string, number>>> =>
    req<Record<string, Record<string, number>>>("/running-cost/mileage-cost-per-km"),
  // Every truck's monthly average km (from trip history), fetched once for the
  // whole fleet — replaces each Advanced-mode truck card independently calling
  // useTruckTripRuns (a full trips list + a per-trip sheet fetch, per card).
  /** Truck Run Record stats per truck (keyed by truck ID) — the server is the
   *  only place the Monthly Distance Average is worked out. */
  /** The server's Basic and Advanced Cost/KM, split into its five parts, per
   *  truck ID — what the calculator shows for those two modes. */
  explain: (truckBusinessId: string, mode: string): Promise<CostExplanation> =>
    req<B>(`/running-cost/explain/${encodeURIComponent(truckBusinessId)}?mode=${encodeURIComponent(mode)}`).then((d) => ({
      truckId: d.truck_id,
      registrationNumber: d.registration_number ?? "",
      tyreLayout: d.tyre_layout ?? "",
      mode: d.mode,
      total: d.total ?? null,
      note: d.note ?? null,
      distance: {
        monthlyAvg: Number(d.distance?.monthly_avg ?? 0),
        dailyAvg: Number(d.distance?.daily_avg ?? 0),
        trips: Number(d.distance?.trips ?? 0),
        missingSheets: Number(d.distance?.missing_sheets ?? 0),
        configuredKmPerDay: d.distance?.configured_km_per_day ?? null,
      },
      parts: (d.parts ?? []).map((p: B) => ({
        key: p.key, label: p.label, value: p.value ?? null, formula: p.formula ?? null, missing: p.missing ?? null,
        table: p.table ? {
          title: p.table.title ?? null, columns: p.table.columns ?? [], rows: p.table.rows ?? [],
          footer: p.table.footer ?? null, numeric: p.table.numeric ?? [],
        } : null,
        inputs: (p.inputs ?? []).map((i: B) => ({
          label: i.label, value: i.value, detail: i.detail ?? null, source: i.source ?? null, href: i.href ?? null,
        })),
      })),
    })),
  getCostBreakdownAll: (): Promise<Record<"Basic" | "Advanced", Record<string, ServerCostParts>>> =>
    req<Record<"Basic" | "Advanced", Record<string, ServerCostParts>>>("/running-cost/cost-breakdown-all"),
  getRunStatsAll: (): Promise<Record<string, TruckRunStats>> =>
    req<Record<string, B>>("/running-cost/run-stats-all").then((m) =>
      Object.fromEntries(Object.entries(m).map(([k, v]) => [k, toRunStats(v)])),
    ),
  getRunStats: (truckBusinessId: string): Promise<TruckRunStats> =>
    req<B>(`/running-cost/run-stats/${encodeURIComponent(truckBusinessId)}`).then((d) => convert(d, toRunStats)),
  saveCostPerKm: (
    mode: string,
    values: Record<string, number | null>,
    parts?: Record<string, { emi: number | null; fuel: number | null; adblue: number | null; tyre: number | null; maintenance: number | null; compliance: number | null }>,
  ): Promise<void> =>
    req<void>("/running-cost/cost-per-km", {
      method: "PUT",
      body: JSON.stringify({ mode, values, ...(parts ? { parts } : {}) }),
    }),
};


// ---------------------------------------------------------------------------
// Canaan Chat
//
// Chat deliberately bypasses the SWR layer used by every other resource. `req`
// persists GET responses to localStorage, which for chat would mean writing
// decrypted private message bodies to disk on the user's machine — undoing the
// point of encrypting them at rest on the server. `chatReq` goes straight to the
// network instead: nothing is cached, nothing is persisted. Freshness comes from
// the WebSocket push, not from polling.
// ---------------------------------------------------------------------------

function chatReq<T>(path: string, options?: RequestInit): Promise<T> {
  return rawReq<T>(path, options);
}

function toChatMember(b: B): ChatMember {
  return {
    staffId: String(b.staff_id),
    name: b.name ?? "",
    designation: b.designation ?? null,
    department: b.department ?? null,
    softwareDesignation: b.software_designation ?? null,
    photoUrl: b.photo_url ? fileUrl("staff", String(b.staff_id), "photo") : null,
    role: (b.role as ChatMember["role"]) ?? null,
  };
}

// Exported so the chat page's WebSocket handlers can decode "chat_message" /
// "chat_message_updated" / "chat_message_deleted" payloads with the exact same
// mapping as a regular API response — both are the same snake_case JSON shape
// off the wire, so hand-rolling a second parser there would just be a second
// place for this list of fields to drift out of sync.
export function toChatMessage(b: B): ChatMessage {
  return {
    id: Number(b.id),
    conversationId: Number(b.conversation_id),
    senderId: b.sender_id == null ? null : Number(b.sender_id),
    senderName: b.sender_name ?? null,
    text: b.text ?? "",
    contentType: b.content_type ?? "text",
    mediaMime: b.media_mime ?? null,
    durationMs: b.duration_ms == null ? null : Number(b.duration_ms),
    mediaFilename: b.media_filename ?? null,
    mediaSize: b.media_size == null ? null : Number(b.media_size),
    paymentStatus: b.payment_status ?? null,
    paymentDecidedBy: b.payment_decided_by == null ? null : Number(b.payment_decided_by),
    paymentDecidedByName: b.payment_decided_by_name ?? null,
    paymentDecidedAt: b.payment_decided_at ?? null,
    replyToId: b.reply_to_id == null ? null : Number(b.reply_to_id),
    createdAt: b.created_at ?? null,
    editedAt: b.edited_at ?? null,
    deleted: Boolean(b.deleted),
    reactions: Array.isArray(b.reactions)
      ? b.reactions.map((r: B) => ({
          staffId: Number(r.staff_id),
          staffName: r.staff_name ?? null,
          emoji: String(r.emoji),
        }))
      : [],
  };
}

function toChatConversation(b: B): ChatConversation {
  return {
    id: Number(b.id),
    kind: (b.kind as ChatConversation["kind"]) ?? "direct",
    title: b.title ?? null,
    peer: b.peer ? toChatMember(b.peer as B) : null,
    hasPhoto: Boolean(b.has_photo),
    memberCount: Number(b.member_count ?? 0),
    unreadCount: Number(b.unread_count ?? 0),
    muted: Boolean(b.muted),
    myRole: (b.my_role as ChatConversation["myRole"]) ?? "member",
    lastMessage: b.last_message ? toChatMessage(b.last_message as B) : null,
    lastMessageAt: b.last_message_at ?? null,
    createdAt: b.created_at ?? null,
    peerLastReadId: Number(b.peer_last_read_id ?? 0),
  };
}

function toChatConversationDetail(b: B): ChatConversationDetail {
  return {
    ...toChatConversation(b),
    members: Array.isArray(b.members) ? (b.members as B[]).map(toChatMember) : [],
  };
}

function toChatOwnerConversation(b: B): ChatOwnerConversation {
  return {
    id: Number(b.id),
    kind: (b.kind as ChatOwnerConversation["kind"]) ?? "direct",
    title: b.title ?? "",
    members: Array.isArray(b.members) ? (b.members as B[]).map(toChatMember) : [],
    lastMessage: b.last_message ? toChatMessage(b.last_message as B) : null,
    lastMessageAt: b.last_message_at ?? null,
    createdAt: b.created_at ?? null,
  };
}

// Canaan Chat — owner view. Admin-only, read-only, gated by a password separate
// from login (see backend/routers/chat_owner_view.py). The unlock token is sent
// as its own header, never as the normal Authorization bearer, and is kept only
// in memory on the frontend — it's never written to localStorage.
export const chatOwnerApi = {
  unlock: (password: string) =>
    req<{ token: string; expires_at: string }>("/chat/owner-view/unlock", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    req<void>("/chat/owner-view/change-password", {
      method: "POST",
      body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
    }),
  listConversations: (token: string) =>
    req<B[]>("/chat/owner-view/conversations", {
      headers: { "X-Owner-View-Token": token },
    }).then((d) => mapList(d, toChatOwnerConversation)),
  listMessages: (conversationId: number, token: string, beforeId?: number) => {
    const params = new URLSearchParams();
    if (beforeId) params.set("before_id", String(beforeId));
    return req<B[]>(`/chat/owner-view/conversations/${conversationId}/messages?${params.toString()}`, {
      headers: { "X-Owner-View-Token": token },
    }).then((d) => mapList(d, toChatMessage));
  },
  /** Revokes the token server-side right away — called when the dialog is
   * closed, so closing it is a real lock and reopening always asks for the
   * password again, instead of silently reusing the token for the rest of
   * its 30-minute window (see backend/security.py:lock_owner_view_token). */
  lock: (token: string) =>
    req<void>("/chat/owner-view/lock", {
      method: "POST",
      headers: { "X-Owner-View-Token": token },
    }),
  /** Every unlock/change-password/view event, for any Admin — not gated by
   * the owner-view token (see backend/routers/chat_owner_view.py:list_history). */
  history: () =>
    req<B[]>("/chat/owner-view/history").then((d) =>
      d.map(
        (b): ChatOwnerHistoryEntry => ({
          id: Number(b.id),
          event: b.event,
          outcome: b.outcome,
          actorName: b.actor_name ?? null,
          resource: b.resource ?? null,
          detail: b.detail ?? null,
          createdAt: b.created_at,
        })
      )
    ),
};

export const chatApi = {
  /** Everyone the current user can start a conversation with. */
  listContacts: (): Promise<ChatMember[]> =>
    chatReq<B[]>("/chat/contacts").then((d) => mapList(d, toChatMember)),

  /** Sidebar: every thread the user is in, most recent activity first. */
  listConversations: (): Promise<ChatConversation[]> =>
    chatReq<B[]>("/chat/conversations").then((d) => mapList(d, toChatConversation)),

  getConversation: (id: number): Promise<ChatConversationDetail> =>
    chatReq<B>(`/chat/conversations/${id}`).then((d) => convert(d, toChatConversationDetail)),

  /** Open (or reopen) the 1:1 thread with someone — safe to call repeatedly. */
  openDirect: (staffId: number): Promise<ChatConversationDetail> =>
    chatReq<B>("/chat/conversations/direct", {
      method: "POST",
      body: JSON.stringify({ staff_id: staffId }),
    }).then((d) => convert(d, toChatConversationDetail)),

  createGroup: (title: string, memberIds: number[]): Promise<ChatConversationDetail> =>
    chatReq<B>("/chat/conversations/group", {
      method: "POST",
      body: JSON.stringify({ title, member_ids: memberIds }),
    }).then((d) => convert(d, toChatConversationDetail)),

  renameGroup: (id: number, title: string): Promise<ChatConversationDetail> =>
    chatReq<B>(`/chat/conversations/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }).then((d) => convert(d, toChatConversationDetail)),

  /**
   * A plain `<img src>` for a group's icon. Served by a dedicated route (not
   * `fileUrl`'s generic `/files/...` pattern) so access stays participant-only,
   * same as every other conversation read — the token travels as `?token=`
   * since an <img> tag can't send an Authorization header.
   */
  groupPhotoUrl: (id: number): string => {
    const base = `${BASE}/chat/conversations/${id}/photo`;
    if (typeof window === "undefined") return base;
    try {
      const stored = localStorage.getItem("canaan_erp_user");
      const token = stored ? (JSON.parse(stored) as { token?: string }).token : undefined;
      return token ? `${base}?token=${encodeURIComponent(token)}` : base;
    } catch {
      return base;
    }
  },

  /** Admin-only. Raw multipart upload like `sendAttachment` — the body is file bytes, not JSON. */
  uploadGroupPhoto: async (id: number, file: File): Promise<ChatConversationDetail> => {
    const form = new FormData();
    form.append("file", file, file.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/chat/conversations/${id}/photo`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (res.status === 413) {
      throw new Error(await extractDetail(res, "Image is too large."));
    }
    if (res.status === 415) {
      throw new Error(await extractDetail(res, "Unsupported file type."));
    }
    if (!res.ok) {
      throw new Error(await extractDetail(res, `Could not upload photo: HTTP ${res.status}`));
    }
    return toChatConversationDetail(await res.json());
  },

  /** Admin-only. */
  removeGroupPhoto: (id: number): Promise<ChatConversationDetail> =>
    chatReq<B>(`/chat/conversations/${id}/photo`, { method: "DELETE" }).then((d) => convert(d, toChatConversationDetail)),

  addMembers: (id: number, memberIds: number[]): Promise<ChatConversationDetail> =>
    chatReq<B>(`/chat/conversations/${id}/members`, {
      method: "POST",
      body: JSON.stringify({ member_ids: memberIds }),
    }).then((d) => convert(d, toChatConversationDetail)),

  removeMember: (id: number, staffId: number): Promise<ChatConversationDetail> =>
    chatReq<B>(`/chat/conversations/${id}/members/${staffId}`, { method: "DELETE" })
      .then((d) => convert(d, toChatConversationDetail)),

  /** One page of history. Pass `beforeId` to walk further back (keyset paging). */
  listMessages: (id: number, opts?: { beforeId?: number; limit?: number }): Promise<ChatMessage[]> => {
    const p = new URLSearchParams();
    if (opts?.beforeId) p.set("before_id", String(opts.beforeId));
    if (opts?.limit) p.set("limit", String(opts.limit));
    const qs = p.toString();
    return chatReq<B[]>(`/chat/conversations/${id}/messages${qs ? `?${qs}` : ""}`)
      .then((d) => mapList(d, toChatMessage));
  },

  /** Backs the Media / Links / Docs tabs on the info panel — a filtered slice
   * of the same message history, not a separate store. */
  listMedia: (
    id: number,
    kind: "image" | "file" | "link",
    opts?: { beforeId?: number; limit?: number }
  ): Promise<ChatMessage[]> => {
    const p = new URLSearchParams({ kind });
    if (opts?.beforeId) p.set("before_id", String(opts.beforeId));
    if (opts?.limit) p.set("limit", String(opts.limit));
    return chatReq<B[]>(`/chat/conversations/${id}/media?${p.toString()}`)
      .then((d) => mapList(d, toChatMessage));
  },

  sendMessage: (id: number, text: string, replyToId?: number): Promise<ChatMessage> =>
    chatReq<B>(`/chat/conversations/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, reply_to_id: replyToId ?? null }),
    }).then((d) => convert(d, toChatMessage)),

  /**
   * Send a WhatsApp-Pay-style payment note — a formatted "₹500, for fuel" card,
   * not a real transfer. Goes through the same text-message endpoint as an
   * ordinary message, just tagged content_type "payment".
   */
  sendPayment: (id: number, amount: number, note?: string): Promise<ChatMessage> =>
    chatReq<B>(`/chat/conversations/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content_type: "payment", amount, note: note?.trim() || undefined }),
    }).then((d) => convert(d, toChatMessage)),

  /** Approve or reject a payment note. The sender can't decide their own; the
   * first decision made by anyone else in the thread is terminal. */
  decidePayment: (messageId: number, status: "approved" | "rejected"): Promise<ChatMessage> =>
    chatReq<B>(`/chat/messages/${messageId}/payment-status`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }).then((d) => convert(d, toChatMessage)),

  editMessage: (messageId: number, text: string): Promise<ChatMessage> =>
    chatReq<B>(`/chat/messages/${messageId}`, {
      method: "PATCH",
      body: JSON.stringify({ text }),
    }).then((d) => convert(d, toChatMessage)),

  deleteMessage: (messageId: number): Promise<ChatMessage> =>
    chatReq<B>(`/chat/messages/${messageId}`, { method: "DELETE" }).then((d) => convert(d, toChatMessage)),

  /** React with an emoji, switch my reaction, or pass null to remove it. */
  setReaction: (messageId: number, emoji: string | null): Promise<ChatMessage> =>
    chatReq<B>(`/chat/messages/${messageId}/reaction`, {
      method: "PUT",
      body: JSON.stringify({ emoji }),
    }).then((d) => convert(d, toChatMessage)),

  markRead: (id: number, messageId: number): Promise<void> =>
    chatReq<void>(`/chat/conversations/${id}/read`, {
      method: "POST",
      body: JSON.stringify({ message_id: messageId }),
    }),

  setMuted: (id: number, muted: boolean): Promise<void> =>
    chatReq<void>(`/chat/conversations/${id}/mute`, {
      method: "POST",
      body: JSON.stringify({ muted }),
    }),

  /** Fire-and-forget "I'm typing" / "stopped" hint to the other participants. */
  sendTyping: (id: number, typing: boolean): Promise<void> =>
    chatReq<void>(`/chat/conversations/${id}/typing`, {
      method: "POST",
      body: JSON.stringify({ typing }),
    }),

  /** Current online roster + last-seen times, for the initial presence paint. */
  getPresence: (): Promise<ChatPresence> =>
    chatReq<B>("/chat/presence").then((d) => ({
      online: Array.isArray(d.online) ? (d.online as number[]).map(Number) : [],
      lastSeen:
        d.lastSeen && typeof d.lastSeen === "object"
          ? (d.lastSeen as Record<string, number>)
          : {},
    })),

  /**
   * Send a recorded voice note. Uses a raw multipart upload (like `uploadFile`)
   * rather than `chatReq` — the body is audio bytes, not JSON, so the browser
   * must set its own multipart Content-Type boundary.
   */
  sendVoiceMessage: async (conversationId: number, blob: Blob, durationMs: number): Promise<ChatMessage> => {
    const ext = blob.type.includes("webm") ? "webm" : blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "audio";
    const form = new FormData();
    form.append("file", blob, `voice.${ext}`);
    form.append("duration_ms", String(Math.max(1, Math.round(durationMs))));
    let res: Response;
    try {
      res = await fetch(`${BASE}/chat/conversations/${conversationId}/voice`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (res.status === 413) {
      throw new Error(await extractDetail(res, "Voice message is too long."));
    }
    if (!res.ok) {
      throw new Error(await extractDetail(res, `Could not send voice message: HTTP ${res.status}`));
    }
    return toChatMessage(await res.json());
  },

  /**
   * Fetch a voice note's decrypted audio as a same-origin blob: URL. Never a
   * plain `<audio src>` to the API — the endpoint requires the same Bearer auth
   * as every other chat route, so the bytes are pulled via fetch() first.
   * Caller is responsible for URL.revokeObjectURL() when done with it.
   */
  getVoiceBlobUrl: async (messageId: number): Promise<string> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/chat/messages/${messageId}/voice`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) {
      throw new Error(await extractDetail(res, "Could not load this voice message."));
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },

  /**
   * Send a file — photo or any other document (the "paperclip" attach button).
   * Raw multipart upload like `sendVoiceMessage`, not `chatReq` — the body is
   * file bytes, not JSON.
   */
  sendAttachment: async (conversationId: number, file: File): Promise<ChatMessage> => {
    const form = new FormData();
    form.append("file", file, file.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/chat/conversations/${conversationId}/attachment`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (res.status === 413) {
      throw new Error(await extractDetail(res, "File is too large."));
    }
    if (!res.ok) {
      throw new Error(await extractDetail(res, `Could not send file: HTTP ${res.status}`));
    }
    return toChatMessage(await res.json());
  },

  /**
   * Fetch an image/file attachment's decrypted bytes as a same-origin blob:
   * URL — same reasoning as `getVoiceBlobUrl`: the file is encrypted at rest,
   * so it's never a plain `<img src>`/`<a href>` to the API. Caller is
   * responsible for URL.revokeObjectURL() when done with it.
   */
  getAttachmentBlobUrl: async (messageId: number): Promise<string> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/chat/messages/${messageId}/attachment`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) {
      throw new Error(await extractDetail(res, "Could not load this attachment."));
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },
};

// ---------------------------------------------------------------------------
// Payment Requests (Accounts/Admin) — finance's second-stage view of chat
// payment notes a colleague has already peer-approved. Unlike chatApi, this
// goes through the normal cached `req()` — the data here is already
// decrypted server-side for this specific narrow purpose, not the general
// chat content that api-cache.ts's localStorage persistence was a concern for.
// ---------------------------------------------------------------------------

function toPaymentRequest(b: B): PaymentRequest {
  return {
    id: Number(b.id),
    conversationId: Number(b.conversation_id),
    amount: b.amount ?? "0",
    description: b.description ?? "",
    askedById: b.asked_by_id == null ? null : Number(b.asked_by_id),
    askedByName: b.asked_by_name ?? null,
    askedAt: b.asked_at ?? null,
    paymentStatus: (b.payment_status as PaymentRequest["paymentStatus"]) ?? "approved",
    approvedById: b.approved_by_id == null ? null : Number(b.approved_by_id),
    approvedByName: b.approved_by_name ?? null,
    approvedAt: b.approved_at ?? null,
    financeStatus: (b.finance_status as PaymentRequest["financeStatus"]) ?? null,
    financeDecidedById: b.finance_decided_by_id == null ? null : Number(b.finance_decided_by_id),
    financeDecidedByName: b.finance_decided_by_name ?? null,
    financeDecidedAt: b.finance_decided_at ?? null,
    paidById: b.paid_by_id == null ? null : Number(b.paid_by_id),
    paidByName: b.paid_by_name ?? null,
    paidAt: b.paid_at ?? null,
    hasProof: b.has_proof === true,
  };
}

export type PaymentRequestEditEventType = "Approved for Payment" | "Rejected by Accounts" | "Marked as Paid";

export type PaymentRequestEditEventRow = {
  id: string;
  description: string;
  amount: string;
  event: PaymentRequestEditEventType;
  actorName: string;
  createdAt: string;
};

export const paymentRequestsApi = {
  list: (): Promise<PaymentRequest[]> =>
    req<B[]>("/payment-requests").then((d) => mapList(d, toPaymentRequest)),
  listEditEvents: (): Promise<PaymentRequestEditEventRow[]> =>
    req<Record<string, unknown>[]>(`/payment-requests/edit-events`).then((rows) =>
      rows.map((r) => ({
        id: String(r.id),
        description: String(r.description ?? ""),
        amount: String(r.amount ?? "0"),
        event: String(r.event) as PaymentRequestEditEventType,
        actorName: String(r.actor_name ?? ""),
        createdAt: String(r.created_at ?? ""),
      }))
    ),

  /** "Approve for Payment" (-> "approved", i.e. Unpaid) or "Reject" (terminal).
   * Once decided, the same request can't be decided again here. */
  decide: (id: number, status: "approved" | "rejected"): Promise<PaymentRequest> =>
    req<B>(`/payment-requests/${id}/decision`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }).then((d) => convert(d, toPaymentRequest)),

  /** Mark an already-approved (Unpaid) request as actually paid — a separate,
   * later action from `decide`, often performed by a different person. A
   * proof-of-payment photo is mandatory, so this is a raw multipart upload
   * like `chatApi.sendAttachment`, not the JSON-only `req()` helper. */
  markPaid: async (id: number, proof: File): Promise<PaymentRequest> => {
    const form = new FormData();
    form.append("proof", proof, proof.name);
    let res: Response;
    try {
      res = await fetch(`${BASE}/payment-requests/${id}/mark-paid`, {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) {
      throw new Error(await extractDetail(res, `Could not mark this as paid: HTTP ${res.status}`));
    }
    return toPaymentRequest(await res.json());
  },

  /** Fetch the decrypted proof-of-payment photo as a same-origin blob: URL —
   * same reasoning as `chatApi.getAttachmentBlobUrl`: the file is encrypted at
   * rest. Caller is responsible for URL.revokeObjectURL() when done with it. */
  getProofBlobUrl: async (id: number): Promise<string> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/payment-requests/${id}/proof`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) {
      throw new Error(await extractDetail(res, "Could not load the proof photo."));
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },
};

// ---------------------------------------------------------------------------
// SW Usage Analytics API
// ---------------------------------------------------------------------------

export type ModuleUsageRow = {
  module: string;
  activeSeconds: number;
  idleSeconds: number;
  visitCount: number;
};

export type UsageSessionRow = {
  id: number;
  loginAt: string;
  logoutAt: string | null;
  endedReason: "logout" | "timeout" | null;
  totalActiveSeconds: number;
  totalIdleSeconds: number;
};

export type ActionLogRow = {
  source: string;
  event: string;
  actorName: string;
  actorRole: string | null;
  createdAt: string;
};

export type UsageOverviewRow = {
  staffId: number;
  staffName: string;
  staffRole: string | null;
  isOnline: boolean;
  lastSeenAt: string | null;
  totalActiveSeconds: number;
  totalIdleSeconds: number;
  totalLoginSeconds: number;
  actionCount: number;
};

export type UsageDetail = {
  staffId: number;
  staffName: string;
  staffRole: string | null;
  totalActiveSeconds: number;
  totalIdleSeconds: number;
  totalLoginSeconds: number;
  actionCount: number;
  modules: ModuleUsageRow[];
  sessions: UsageSessionRow[];
  recentActions: ActionLogRow[];
};

export const usageApi = {
  /** Fire-and-forget: posted every ~5 minutes (+ on tab-hide/unload/module
   * change) by useUsageHeartbeat.ts. Never throws into the caller's render
   * path — the hook itself swallows failures, same as every other
   * best-effort background ping in this app. */
  heartbeat: (module: string, activeSeconds: number, idleSeconds: number) =>
    req<void>("/usage/heartbeat", {
      method: "POST",
      body: JSON.stringify({ module, active_seconds: activeSeconds, idle_seconds: idleSeconds }),
    }),
  /** Real worked time per day (genuine active seconds, idle-filtered,
   * summed across every login session that day) — see Mark Attendance's
   * "Total Working Time". Self-or-Admin only. */
  dailyActive: (staffId: number, dateFrom: string, dateTo: string) =>
    req<{ date: string; active_seconds: number }[]>(
      `/usage/daily-active/${staffId}?date_from=${dateFrom}&date_to=${dateTo}`
    ).then((rows) => new Map(rows.map((r) => [r.date, r.active_seconds]))),
  getOverview: (dateFrom?: string, dateTo?: string): Promise<UsageOverviewRow[]> => {
    const params = new URLSearchParams();
    if (dateFrom) params.set("date_from", dateFrom);
    if (dateTo) params.set("date_to", dateTo);
    const qs = params.toString();
    return req<Record<string, unknown>[]>(`/usage/overview${qs ? `?${qs}` : ""}`).then((rows) =>
      rows.map((r) => ({
        staffId: Number(r.staff_id),
        staffName: String(r.staff_name ?? ""),
        staffRole: (r.staff_role as string | null) ?? null,
        isOnline: Boolean(r.is_online),
        lastSeenAt: (r.last_seen_at as string | null) ?? null,
        totalActiveSeconds: Number(r.total_active_seconds ?? 0),
        totalIdleSeconds: Number(r.total_idle_seconds ?? 0),
        totalLoginSeconds: Number(r.total_login_seconds ?? 0),
        actionCount: Number(r.action_count ?? 0),
      }))
    );
  },
  getDetail: (staffId: number, dateFrom?: string, dateTo?: string): Promise<UsageDetail> => {
    const params = new URLSearchParams();
    if (dateFrom) params.set("date_from", dateFrom);
    if (dateTo) params.set("date_to", dateTo);
    const qs = params.toString();
    return req<Record<string, unknown>>(`/usage/detail/${staffId}${qs ? `?${qs}` : ""}`).then((r) => ({
      staffId: Number(r.staff_id),
      staffName: String(r.staff_name ?? ""),
      staffRole: (r.staff_role as string | null) ?? null,
      totalActiveSeconds: Number(r.total_active_seconds ?? 0),
      totalIdleSeconds: Number(r.total_idle_seconds ?? 0),
      totalLoginSeconds: Number(r.total_login_seconds ?? 0),
      actionCount: Number(r.action_count ?? 0),
      modules: ((r.modules as Record<string, unknown>[]) ?? []).map((m) => ({
        module: String(m.module ?? ""),
        activeSeconds: Number(m.active_seconds ?? 0),
        idleSeconds: Number(m.idle_seconds ?? 0),
        visitCount: Number(m.visit_count ?? 0),
      })),
      sessions: ((r.sessions as Record<string, unknown>[]) ?? []).map((s) => ({
        id: Number(s.id),
        loginAt: String(s.login_at ?? ""),
        logoutAt: (s.logout_at as string | null) ?? null,
        endedReason: (s.ended_reason as "logout" | "timeout" | null) ?? null,
        totalActiveSeconds: Number(s.total_active_seconds ?? 0),
        totalIdleSeconds: Number(s.total_idle_seconds ?? 0),
      })),
      recentActions: ((r.recent_actions as Record<string, unknown>[]) ?? []).map((a) => ({
        source: String(a.source ?? ""),
        event: String(a.event ?? ""),
        actorName: String(a.actor_name ?? ""),
        actorRole: (a.actor_role as string | null) ?? null,
        createdAt: String(a.created_at ?? ""),
      })),
    }));
  },
};

// ---------------------------------------------------------------------------
// Room Summon — Admin-only "come to my room" push (Topbar's BellRing button)
// ---------------------------------------------------------------------------

export type RoomSummon = {
  id: number;
  summonedBy: number | null;
  summonedByName: string | null;
  targetType: "user" | "group";
  targetId: number;
  targetLabel: string;
  recipientIds: number[];
  recipientNames: string[];
  createdAt: string | null;
};

function toRoomSummon(b: B): RoomSummon {
  return {
    id: Number(b.id),
    summonedBy: b.summoned_by != null ? Number(b.summoned_by) : null,
    summonedByName: b.summoned_by_name ?? null,
    targetType: (b.target_type as RoomSummon["targetType"]) ?? "user",
    targetId: Number(b.target_id),
    targetLabel: b.target_label ?? "",
    recipientIds: Array.isArray(b.recipient_ids) ? b.recipient_ids.map(Number) : [],
    recipientNames: Array.isArray(b.recipient_names) ? b.recipient_names.map(String) : [],
    createdAt: b.created_at ?? null,
  };
}

export const roomSummonApi = {
  send: (targetType: "user" | "group", targetId: number): Promise<RoomSummon> =>
    req<B>("/room-summon", {
      method: "POST",
      body: JSON.stringify({ target_type: targetType, target_id: targetId }),
    }).then((d) => convert(d, toRoomSummon)),

  list: (limit = 50): Promise<RoomSummon[]> =>
    req<B[]>(`/room-summon?limit=${limit}`).then((d) => mapList(d, toRoomSummon)),

  /** Invites addressed to me that I haven't seen — polled, since the WebSocket
   * push can't reach browsers in production. rawReq: must never be cached. */
  inbox: (afterId: number | null): Promise<{ items: { id: number; summonedByName: string; createdAt: string | null }[]; latestId: number }> =>
    rawReq<B>(`/room-summon/inbox${afterId != null ? `?after_id=${afterId}` : ""}`).then((d) => ({
      items: (Array.isArray(d.items) ? d.items : []).map((r: B) => ({
        id: Number(r.id),
        summonedByName: String(r.summoned_by_name ?? "The owner"),
        createdAt: r.created_at ?? null,
      })),
      latestId: Number(d.latest_id ?? 0),
    })),
};

// ---------------------------------------------------------------------------
// Events — Admin-scheduled meetings (Topbar's Event button)
// ---------------------------------------------------------------------------

export type CanaanEvent = {
  id: number;
  title: string;
  description: string | null;
  location: string | null;
  startsAt: string | null;
  endsAt: string | null;
  createdBy: number | null;
  createdByName: string | null;
  participantNames: string[];
  createdAt: string | null;
  completedAt: string | null;
  completedByName: string | null;
};

function toEvent(b: B): CanaanEvent {
  return {
    id: Number(b.id),
    title: b.title ?? "",
    description: b.description ?? null,
    location: b.location ?? null,
    startsAt: b.starts_at ?? null,
    endsAt: b.ends_at ?? null,
    createdBy: b.created_by != null ? Number(b.created_by) : null,
    createdByName: b.created_by_name ?? null,
    participantNames: Array.isArray(b.participant_names) ? b.participant_names.map(String) : [],
    createdAt: b.created_at ?? null,
    completedAt: b.completed_at ?? null,
    completedByName: b.completed_by_name ?? null,
  };
}

// ---------------------------------------------------------------------------
// Notes — private per-user notepad (Topbar's Notes button)
// ---------------------------------------------------------------------------

export type Note = {
  id: number;
  title: string;
  body: string;
  pinned: boolean;
  createdAt: string | null;
  updatedAt: string | null;
};

/** List entry — the server never sends note bodies in the list. */
export type NoteSummary = {
  id: number;
  title: string;
  preview: string;
  sizeBytes: number;
  pinned: boolean;
  createdAt: string | null;
  updatedAt: string | null;
};

export type NoteUsage = {
  count: number;
  maxNotes: number;
  bytesUsed: number;
  noteMaxBytes: number;
  writtenToday: number;
  dailyWriteLimit: number;
};

export type NoteAdminUsageRow = {
  staffId: number;
  name: string;
  count: number;
  bytesUsed: number;
  writesToday: number;
  writtenToday: number;
  blockedToday: number;
};

function toNote(b: B): Note {
  return {
    id: Number(b.id),
    title: b.title ?? "",
    body: b.body ?? "",
    pinned: Boolean(b.pinned),
    createdAt: b.created_at ?? null,
    updatedAt: b.updated_at ?? null,
  };
}

function toNoteSummary(b: B): NoteSummary {
  return {
    id: Number(b.id),
    title: b.title ?? "",
    preview: b.preview ?? "",
    sizeBytes: Number(b.size_bytes ?? 0),
    pinned: Boolean(b.pinned),
    createdAt: b.created_at ?? null,
    updatedAt: b.updated_at ?? null,
  };
}

function toNoteUsage(b: B): NoteUsage {
  return {
    count: Number(b.count ?? 0),
    maxNotes: Number(b.max_notes ?? 0),
    bytesUsed: Number(b.bytes_used ?? 0),
    noteMaxBytes: Number(b.note_max_bytes ?? 0),
    writtenToday: Number(b.written_today ?? 0),
    dailyWriteLimit: Number(b.daily_write_limit ?? 0),
  };
}

// rawReq (not the cached req): a note just saved must never come back stale.
// ── Notice Board (B) — backend/routers/notices.py ─────────────────────────────

function toNotice(b: B): Notice {
  return {
    id: Number(b.id),
    staffId: b.staff_id != null ? Number(b.staff_id) : null,
    authorName: String(b.author_name ?? ""),
    authorRole: b.author_role ?? null,
    title: String(b.title ?? ""),
    body: String(b.body ?? ""),
    important: !!b.important,
    pinned: !!b.pinned,
    expiresAt: b.expires_at ?? null,
    editedAt: b.edited_at ?? null,
    createdAt: String(b.created_at ?? ""),
    images: ((b.images ?? []) as B[]).map((i) => ({
      id: Number(i.id), mime: String(i.mime ?? ""), fileName: String(i.file_name ?? "image"), sizeBytes: Number(i.size_bytes ?? 0),
    })),
    reactions: ((b.reactions ?? []) as B[]).map((r) => ({
      emoji: String(r.emoji), count: Number(r.count ?? 0), mine: !!r.mine, names: (r.names ?? []).map(String),
    })),
    seenCount: Number(b.seen_count ?? 0),
    seenByMe: !!b.seen_by_me,
    mine: !!b.mine,
    canEdit: !!b.can_edit,
    canDelete: !!b.can_delete,
    canSeeSeenBy: !!b.can_see_seen_by,
  };
}

/** Uncached (rawReq): the board must never show stale notices. */
export const noticesApi = {
  list: (q?: string): Promise<Notice[]> =>
    rawReq<B[]>(`/notices${q?.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`).then((d) => mapList(d, toNotice)),
  unseen: (): Promise<UnseenNotice[]> =>
    rawReq<B[]>("/notices/unseen").then((d) => d.map((u) => ({
      id: Number(u.id), title: String(u.title ?? ""), preview: String(u.preview ?? ""), authorName: String(u.author_name ?? ""),
      important: !!u.important, imageCount: Number(u.image_count ?? 0), createdAt: String(u.created_at ?? ""),
    }))),
  markSeen: (ids: number[]): Promise<void> =>
    rawReq<void>("/notices/seen", { method: "POST", body: JSON.stringify({ ids }) }),
  seenBy: (id: number): Promise<NoticeSeenRow[]> =>
    rawReq<B[]>(`/notices/${id}/seen`).then((d) => d.map((r) => ({ name: String(r.name ?? ""), role: r.role ?? null, seenAt: String(r.seen_at ?? "") }))),
  create: (payload: { title: string; body: string; important: boolean; expiresInDays: NoticeExpiry; hasImages: boolean }): Promise<Notice> =>
    rawReq<B>("/notices", {
      method: "POST",
      body: JSON.stringify({
        title: payload.title, body: payload.body, important: payload.important,
        expires_in_days: payload.expiresInDays, has_images: payload.hasImages,
      }),
    }).then((d) => convert(d, toNotice)),
  /** expiresInDays: 0 = never, 1 / 7 / 30 = from now; leave out to keep it. */
  update: (id: number, patch: { title?: string; body?: string; important?: boolean; expiresInDays?: 0 | 1 | 7 | 30 }): Promise<Notice> =>
    rawReq<B>(`/notices/${id}`, {
      method: "PATCH",
      body: JSON.stringify({
        title: patch.title, body: patch.body, important: patch.important, expires_in_days: patch.expiresInDays,
      }),
    }).then((d) => convert(d, toNotice)),
  remove: (id: number): Promise<void> => rawReq<void>(`/notices/${id}`, { method: "DELETE" }),
  pin: (id: number, pinned: boolean): Promise<Notice> =>
    rawReq<B>(`/notices/${id}/pin`, { method: "PUT", body: JSON.stringify({ pinned }) }).then((d) => convert(d, toNotice)),
  react: (id: number, emoji: string): Promise<Notice> =>
    rawReq<B>(`/notices/${id}/reactions`, { method: "PUT", body: JSON.stringify({ emoji }) }).then((d) => convert(d, toNotice)),
  uploadImage: async (id: number, file: File): Promise<NoticeImage> => {
    const form = new FormData();
    form.append("file", file, file.name || "image");
    let res: Response;
    try {
      res = await fetch(`${BASE}/notices/${id}/images`, { method: "POST", headers: authHeaders(), body: form });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Upload failed: HTTP ${res.status}`));
    const i = (await res.json()) as B;
    return { id: Number(i.id), mime: String(i.mime ?? ""), fileName: String(i.file_name ?? "image"), sizeBytes: Number(i.size_bytes ?? 0) };
  },
  removeImage: (id: number, imageId: number): Promise<void> =>
    rawReq<void>(`/notices/${id}/images/${imageId}`, { method: "DELETE" }),
  /** A picture as a blob (the route needs the sign-in header, so no plain <img src>). */
  imageBlob: async (id: number, imageId: number): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/notices/${id}/images/${imageId}`, { headers: authHeaders() });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, `Could not open the picture: HTTP ${res.status}`));
    return res.blob();
  },
};

/** A designed report's preview (sheets with formulas worked out) and the
 *  figures behind it, for its PDF — e.g. GET /exports/maintenance-report/preview. */
export function fetchReportPreview<T = unknown>(path: string): Promise<{ filename: string; sheets: { name: string; rows: string[][] }[]; report: T }> {
  return rawReq<{ filename: string; sheets: { name: string; rows: string[][] }[]; report: T }>(path);
}

export const notesApi = {
  list: (): Promise<{ items: NoteSummary[]; usage: NoteUsage }> =>
    rawReq<B>("/notes").then((d) => ({ items: (d.items ?? []).map(toNoteSummary), usage: toNoteUsage(d.usage ?? {}) })),
  get: (id: number): Promise<Note> => rawReq<B>(`/notes/${id}`).then((d) => convert(d, toNote)),
  create: (payload: { title?: string; body?: string } = {}): Promise<Note> =>
    rawReq<B>("/notes", { method: "POST", body: JSON.stringify(payload) }).then((d) => convert(d, toNote)),
  update: (
    id: number,
    patch: { title?: string; body?: string; pinned?: boolean },
    keepalive = false,
  ): Promise<{ note: NoteSummary; usage: NoteUsage }> =>
    rawReq<B>(`/notes/${id}`, { method: "PATCH", body: JSON.stringify(patch), keepalive }).then((d) => ({
      note: toNoteSummary(d.note ?? {}),
      usage: toNoteUsage(d.usage ?? {}),
    })),
  remove: (id: number): Promise<NoteUsage> => rawReq<B>(`/notes/${id}`, { method: "DELETE" }).then((d) => convert(d, toNoteUsage)),
  /** Admin only — counts and sizes per person, never note content. */
  adminUsage: (): Promise<NoteAdminUsageRow[]> =>
    rawReq<B[]>("/notes/admin/usage").then((rows) =>
      rows.map((r) => ({
        staffId: Number(r.staff_id),
        name: String(r.name ?? ""),
        count: Number(r.count ?? 0),
        bytesUsed: Number(r.bytes_used ?? 0),
        writesToday: Number(r.writes_today ?? 0),
        writtenToday: Number(r.written_today ?? 0),
        blockedToday: Number(r.blocked_today ?? 0),
      })),
    ),
};

export type Todo = {
  id: number;
  title: string;
  done: boolean;
  important: boolean;
  /** YYYY-MM-DD (IST day), or null for no due date. */
  dueDate: string | null;
  doneAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export type TodoUsage = { count: number; maxTodos: number };

function toTodo(b: B): Todo {
  return {
    id: Number(b.id),
    title: String(b.title ?? ""),
    done: Boolean(b.done),
    important: Boolean(b.important),
    dueDate: (b.due_date as string | null) ?? null,
    doneAt: (b.done_at as string | null) ?? null,
    createdAt: (b.created_at as string | null) ?? null,
    updatedAt: (b.updated_at as string | null) ?? null,
  };
}

function toTodoUsage(b: B): TodoUsage {
  return { count: Number(b.count ?? 0), maxTodos: Number(b.max_todos ?? 0) };
}

// Private per person (see routers/todos.py). rawReq, not the cached req():
// a task list must never show a stale tick.
export const todosApi = {
  list: (): Promise<{ items: Todo[]; usage: TodoUsage }> =>
    rawReq<B>("/todos").then((d) => ({ items: (d.items ?? []).map(toTodo), usage: toTodoUsage(d.usage ?? {}) })),
  create: (payload: { title: string; dueDate?: string | null; important?: boolean }): Promise<Todo> =>
    rawReq<B>("/todos", {
      method: "POST",
      body: JSON.stringify({ title: payload.title, due_date: payload.dueDate || null, important: !!payload.important }),
    }).then((d) => convert(d, toTodo)),
  /** Only the fields given are changed; dueDate: null clears the due date. */
  update: (id: number, patch: { title?: string; done?: boolean; important?: boolean; dueDate?: string | null }): Promise<Todo> => {
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined) body.title = patch.title;
    if (patch.done !== undefined) body.done = patch.done;
    if (patch.important !== undefined) body.important = patch.important;
    if (patch.dueDate !== undefined) body.due_date = patch.dueDate || null;
    return rawReq<B>(`/todos/${id}`, { method: "PATCH", body: JSON.stringify(body) }).then((d) => convert(d, toTodo));
  },
  remove: (id: number): Promise<TodoUsage> => rawReq<B>(`/todos/${id}`, { method: "DELETE" }).then((d) => convert(d, toTodoUsage)),
  clearCompleted: (): Promise<TodoUsage> => rawReq<B>("/todos/completed", { method: "DELETE" }).then((d) => convert(d, toTodoUsage)),
};

export const eventsApi = {
  create: (payload: {
    title: string;
    description?: string;
    location?: string;
    startsAt: string;
    endsAt?: string;
    targets: { type: "user" | "group"; id: number }[];
  }): Promise<CanaanEvent> =>
    req<B>("/events", {
      method: "POST",
      body: JSON.stringify({
        title: payload.title,
        description: payload.description || undefined,
        location: payload.location || undefined,
        starts_at: payload.startsAt,
        ends_at: payload.endsAt || undefined,
        targets: payload.targets.map((t) => ({ target_type: t.type, target_id: t.id })),
      }),
    }).then((d) => convert(d, toEvent)),

  listUpcoming: (): Promise<CanaanEvent[]> =>
    req<B[]>("/events/upcoming").then((d) => mapList(d, toEvent)),

  listHistory: (): Promise<CanaanEvent[]> =>
    req<B[]>("/events/history").then((d) => mapList(d, toEvent)),

  complete: (id: number): Promise<CanaanEvent> =>
    req<B>(`/events/${id}/complete`, { method: "POST" }).then((d) => convert(d, toEvent)),

  cancel: (id: number): Promise<void> => req<void>(`/events/${id}`, { method: "DELETE" }),
};

// ---------------------------------------------------------------------------
// AI form filling (backend routers/ai_fill.py): Assign Trip's "Paste booking
// details" and the Trip Sheet's "Upload trip sheet". It reads and offers; the
// forms save as they always do.
// ---------------------------------------------------------------------------

const camelKey = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function toAiJob(r: any): AiJob {
  return {
    id: r.id, status: r.status, total: r.total, left: r.left, booked: r.booked ?? [], text: r.text ?? null, files: r.files ?? [],
    customerSaid: r.customer_said ?? null, by: r.by ?? null, at: r.at, like: r.like ?? null,
  };
}

function toAiBooking(r: any): AiBooking {
  const prefill = Object.fromEntries(
    Object.entries(r.values as Record<string, unknown>).filter(([, v]) => v !== null && v !== "")
      .map(([k, v]) => [camelKey(k), typeof v === "boolean" ? v : String(v)]),
  ) as Partial<Trip>;
  return {
    ...toAiJob(r), n: r.n, prefill, problems: r.problems, warnings: r.warnings, unclear: r.unclear, waitingFor: r.waiting_for,
    lines: r.lines.map((l: any) => ({
      key: l.key, label: l.label, status: l.status, said: l.said, shows: l.shows, note: l.note, addPrice: !!l.add_price,
      options: l.options.map((o: any) => ({ value: String(o.value), label: o.label })),
    })),
    newCustomer: r.new_customer,
    newRoute: r.new_route && {
      customerId: String(r.new_route.customer_id), originAddress: r.new_route.origin_address, originState: r.new_route.origin_state,
      destinationAddress: r.new_route.destination_address, cargoClassification: r.new_route.cargo_classification, containerType: r.new_route.container_type,
    },
  };
}

function toAiRest(r: any): AiRest {
  return {
    ...toAiJob(r), both: r.both, trucks: r.trucks,
    rows: r.rows.map((x: any) => ({ n: x.n, vehicleId: x.vehicle_id ?? "", containerNumber: x.container_number ?? "", containerNumber2: x.container_number_2 ?? "", note: x.note })),
  };
}

const fromAiRestRow = (r: AiRestRow) => ({
  n: r.n, vehicle_id: r.vehicleId, container_number: r.containerNumber || null, container_number_2: r.containerNumber2 || null,
});

function toAiSheet(r: any): AiSheet {
  return {
    pictures: r.pictures, papersLeft: r.papers_left ?? 0, sameTrip: r.same_trip, wrongTrip: r.wrong_trip, notSureOfTrip: r.not_sure_of_trip, total: r.total, remarks: r.remarks, unclear: r.unclear, documents: r.documents ?? [],
    fields: r.fields.map((f: any) => ({ ...f, key: camelKey(f.key) as AiSheetKey })), diesel: r.diesel, otherLines: r.other_lines,
  };
}

function toAiPapers(r: any): AiPapers {
  return {
    readId: r.id, tripId: r.trip_id === null ? null : String(r.trip_id), sheet: r.sheet ? toAiSheet({ ...r.sheet, pictures: r.pictures }) : null, why: r.why,
    maybe: r.maybe.map(({ trip_id, ...m }: any) => ({ ...m, tripCode: trip_id })),
  };
}

/** Reading takes 10 to 60 seconds, and it isn't tried again by itself: each try is paid for. */
async function readWithAi(path: string, files: File[], fields: Record<string, string>): Promise<any> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const f of files) form.append("files", f, f.name);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 130_000);
  try {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, { method: "POST", headers: authHeaders(), body: form, signal: controller.signal });
    } catch {
      throw controller.signal.aborted
        ? new NetworkError("timeout", "Reading took too long. Try fewer pictures, or fill in the form by hand.")
        : new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok) throw new Error(await extractDetail(res, "Couldn't read this. Fill in the form by hand."));
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

function toPreparedChange(r: any): PreparedChange {
  return {
    id: r.change_id, action: r.action, title: r.title, record: r.record,
    values: r.changes.map((c: any) => ({ field: c.field, from: c.from, to: c.to, edit: "from" in c })),
    doneFirst: r.done_first ?? [], leftEmpty: r.left_empty ?? [], warnings: r.warnings ?? [], status: "pending",
  };
}

/** The assistant's chat (lib/ai/erpAgent.ts). */
export const aiChatApi = {
  /** `connector`: an Admin's chat, which can work in the ERP itself. */
  status: () => req<{ enabled: boolean; connector?: boolean }>("/ai-chat/status"),
  /** Runs one of the person's tools, as them. Saves nothing: a change comes back prepared. */
  async tool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; failed: boolean; rows?: number; change?: PreparedChange; image?: string }> {
    const { change, ...reply } = await req<any>("/ai-chat/tool", {
      method: "POST", body: JSON.stringify({ name, arguments: args }), signal: AbortSignal.any([signal, AbortSignal.timeout(110_000)]) });
    return { ...reply, change: change && toPreparedChange(change) };
  },
  /** Saves a prepared change, once. Resolves to the saved record's own fields. */
  save: (changeId: string) =>
    req<{ record?: Record<string, unknown> }>(`/ai-chat/changes/${changeId}/save`, { method: "POST", signal: AbortSignal.timeout(110_000) }),
  /**
   * One request to the AI: its answer, or look-ups to run first. `onText` gets each piece
   * of the answer as it's written. Never repeated by itself: each request is paid for.
   */
  async turn<S>(body: { steps: S[]; pages: Record<string, string> }, signal: AbortSignal, onText: (piece: string) => void): Promise<S[]> {
    let steps: S[] | null = null;
    // A line each: {"text"} …, then {"steps"} or {"error"} (backend/routers/ai_chat.py).
    const take = (line: string) => {
      if (!line.trim()) return;
      const said = JSON.parse(line) as { text?: string; steps?: S[]; error?: string };
      if (said.error) throw new Error(said.error);
      if (said.text) onText(said.text);
      if (said.steps) steps = said.steps;
    };
    let res: Response;
    try {
      res = await fetch(`${BASE}/ai-chat/turn`, {
        method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(110_000)]),
      });
    } catch {
      throw new NetworkError("unreachable", UNREACHABLE_MESSAGE);
    }
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error("Session expired. Please log in again.");
    }
    if (!res.ok || !res.body) throw new Error(await extractDetail(res, "The assistant couldn't answer. Try again."));
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let waiting = "";
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw new NetworkError("unreachable", "The answer broke off. Try asking again."); });
      const parts = (waiting + (value ?? "")).split("\n");
      waiting = done ? "" : parts.pop() ?? "";
      parts.forEach(take);
      if (done) break;
    }
    if (!steps) throw new Error("The answer broke off. Try asking again.");
    return steps;
  },
  /** Reads an ERP list as the signed-in person, for filling in a form. */
  lookUp: <T>(path: string) => req<T>(path),
};

export const aiFillApi = {
  status: () => req<{ enabled: boolean }>("/ai-fill/status"),
  readBooking: (text: string, files: File[]) =>
    readWithAi("/ai-fill/bookings", files, { text })
      .then((r) => ({ seenBefore: r.seen_before as string | null, bookings: r.bookings.map(toAiBooking) as AiBooking[] })),
  openBookings: () => rawReq<any[]>("/ai-fill/bookings").then((rows) => rows.map(toAiJob)),
  match: (id: number, picked: AiPicked) => {
    const { customer_id, route_id, ...rest } = picked;
    return rawReq<any>(`/ai-fill/bookings/${id}/match`, { method: "POST", body: JSON.stringify({
      ...rest, ...(customer_id ? { customer_id: Number(customer_id) } : {}), ...(route_id ? { route_id: Number(route_id) } : {}) }) }).then(toAiBooking);
  },
  /** The form saved a trip of this message. */
  booked: (id: number, tripId: string, n: number) =>
    rawReq<any>(`/ai-fill/bookings/${id}/booked`, { method: "POST", body: JSON.stringify({ trip_id: Number(tripId), n }) }).then(toAiJob),
  rest: (id: number) => rawReq<any>(`/ai-fill/bookings/${id}/rest`).then(toAiRest),
  checkRest: (id: number, rows: AiRestRow[]) =>
    rawReq<{ results: AiRestCheck[] }>(`/ai-fill/bookings/${id}/rest/check`, { method: "POST", body: JSON.stringify({ rows: rows.map(fromAiRestRow) }) }).then((r) => r.results),
  /** Books one more trip like the first; its trip code comes back. */
  bookSame: (id: number, row: AiRestRow) =>
    rawReq<any>(`/ai-fill/bookings/${id}/rest`, { method: "POST", body: JSON.stringify(fromAiRestRow(row)) })
      .then((r) => { cacheInvalidate("/trips"); return { job: toAiJob(r), tripCode: r.trip_id as string }; }),
  drop: (id: number) => rawReq<any>(`/ai-fill/bookings/${id}/drop`, { method: "POST" }).then(toAiJob),
  /** `from`: photos the server already has, read too: the trip's saved papers (Snap To Fill), and the driver's from the app. */
  readSheet: (tripId: string, files: File[], from: { papers: boolean; driver: boolean }) =>
    readWithAi(`/ai-fill/sheets/${tripId}`, files, { trip_papers: String(from.papers), driver_photos: String(from.driver) }).then(toAiSheet),
  /** A trip sheet with its bills and other papers, from the chat. The trip is named in `words` or on the paper. */
  readPapers: (files: File[], words: string) => readWithAi("/ai-fill/sheets", files, { words }).then(toAiPapers),
  /** The same papers, now that the trip is known. */
  matchPapers: (readId: number, trip: string) =>
    rawReq<any>(`/ai-fill/sheets/reads/${readId}/match`, { method: "POST", body: JSON.stringify({ trip }) }).then(toAiPapers),
  /** The services of SAC Code Management to add to a trip's new invoice, beside those preset for its type. Free when asked again with nothing changed. */
  pickServices: async (tripId: string, invoiceType: string): Promise<ServicePicks> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooSlow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Choosing the services took too long.")), 30_000); });
    try {
      const r = await Promise.race([rawReq<any>(`/ai-fill/invoices/${tripId}`, { method: "POST", body: JSON.stringify({ invoice_type: invoiceType }) }), tooSlow]);
      return {
        services: r.services.map((s: any) => ({ sacId: String(s.sac_id), description: s.description, amount: String(Number(s.amount)), why: s.why })),
        notBilled: r.not_billed.map((c: any) => ({ name: c.name, amount: Number(c.amount) })),
      };
    } finally { clearTimeout(timer); }
  },
  /** A picture that was given with a message. */
  file: async (id: number): Promise<Blob> => {
    const res = await fetch(`${BASE}/ai-fill/files/${id}`, { headers: authHeaders() });
    if (!res.ok) throw new Error("Couldn't open this picture.");
    return res.blob();
  },
};
