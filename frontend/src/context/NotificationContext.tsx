"use client";

import { sameOr, BACKGROUND_RESOURCES } from "@/lib/same";
import { setVisibleInterval } from "@/lib/visible-interval";
import { createContext, useContext, useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { notificationsApi, remindersApi, type Reminder } from "@/lib/api";
import { subscribeRealtime } from "@/lib/realtime";
import { useAuth } from "./AuthContext";
import { showToast } from "@/lib/feedback";
import { hasRole } from "@/lib/roles";

export type SheetAlertNotif = {
  serverId?: number;          // present when persisted in the DB
  tripDbId: number;
  tripIdStr: string;
  bookingRef: string;
  reportedBy: string;
  alertedAt: string;
};

export type KmVarianceNotif = {
  serverId?: number;
  tripDbId: number;
  tripIdStr: string;
  bookingRef: string;
  actualKm: string;
  approxKm: string;
  kmRemark: string;
  alertedAt: string;
};

/** "Notify me when this is due again" on a maintenance record (backend/maintenance_reminders.py). */
export type MaintenanceAlertNotif = {
  serverId: number;
  /** "note": the 6 PM reminder — Active Maintenance records without today's note.
   *  "fuel": a diesel fill saved well below the truck's normal mileage (backend fuel_check.py; Admins). */
  kind: "due" | "soon" | "note" | "fuel";
  /** "fuel" only: the fill and the reason it was saved with. */
  detail?: string;
  title: string;
  /** "note" only: "MNT-0003 (TN69BF6822)"… */
  records?: string[];
  registration: string;
  maintenanceType: string;
  remindAt: number;
  odometer: number;
  alertedAt: string;
};

/** A user sent a verified trip back to the Auditor (Flag for Re-Verification). */
export type ReverificationNotif = {
  serverId: number;
  tripIdStr: string;
  remark: string;
  by: string;
  role: string;
  driverId: string;
  alertedAt: string;
};

export const REVERIFICATION_ALERT_TYPE = "reverification_requested";

/** The Admin morning summary is ready (backend daily_summary.py); opens the dashboard. */
export type SummaryNotif = { serverId: number; title: string; headline: string; attention: number; alertedAt: string };
export const SUMMARY_ALERT_TYPE = "daily_summary";

/** Opens Driver Based Record on the trip's driver. */
export function reverificationAlertHref(driverId: string): string {
  return `/resources/driver-record${driverId ? `?search=${encodeURIComponent(driverId)}` : ""}`;
}

export const FUEL_ALERT_TYPE = "fuel_mileage_alert";
export const MAINTENANCE_ALERT_TYPES = ["maintenance_due", "maintenance_due_soon", "maintenance_note_missing", FUEL_ALERT_TYPE];

/** Where clicking a diesel fill alert goes: Fuel History, searched to the truck. */
export function fuelAlertHref(registration: string): string {
  return `/maintenance/fuel-history${registration ? `?search=${encodeURIComponent(registration)}` : ""}`;
}

/** Where clicking a maintenance alert goes — Commercial Managers can't open Truck Maintenance. */
export function maintenanceAlertHref(role: string | undefined, registration: string): string {
  return hasRole(role, ["Admin", "Maintenance"])
    ? `/maintenance/history?search=${encodeURIComponent(registration)}`
    : "/resources/fleet";
}

type NotificationCtx = {
  sheetAlerts: SheetAlertNotif[];
  kmVarianceAlerts: KmVarianceNotif[];
  maintenanceAlerts: MaintenanceAlertNotif[];
  dismissMaintenanceAlert: (serverId: number) => void;
  reverificationAlerts: ReverificationNotif[];
  dismissReverificationAlert: (serverId: number) => void;
  summaryAlerts: SummaryNotif[];
  dismissSummaryAlert: (serverId: number) => void;
  reminders: Reminder[];
  complianceAlertCount: number;
  setComplianceAlertCount: (n: number) => void;
  pushSheetAlert: (alert: Omit<SheetAlertNotif, "alertedAt">) => void;
  dismissSheetAlert: (index: number) => void;
  clearSheetAlerts: () => void;
  pushKmVarianceAlert: (alert: Omit<KmVarianceNotif, "alertedAt">) => void;
  dismissKmVarianceAlert: (index: number) => void;
};

const NotificationContext = createContext<NotificationCtx | null>(null);

const POLL_MS = 10000;
const REALTIME_DEBOUNCE_MS = 1500;

export function NotificationProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [sheetAlerts, setSheetAlerts] = useState<SheetAlertNotif[]>([]);
  const [kmVarianceAlerts, setKmVarianceAlerts] = useState<KmVarianceNotif[]>([]);
  const [maintenanceAlerts, setMaintenanceAlerts] = useState<MaintenanceAlertNotif[]>([]);
  const [reverificationAlerts, setReverificationAlerts] = useState<ReverificationNotif[]>([]);
  const [summaryAlerts, setSummaryAlerts] = useState<SummaryNotif[]>([]);
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [complianceAlertCount, setComplianceAlertCount] = useState(0);
  const alertsRef = useRef(sheetAlerts);
  const kmVarianceAlertsRef = useRef(kmVarianceAlerts);
  useLayoutEffect(() => { alertsRef.current = sheetAlerts; });
  useLayoutEffect(() => { kmVarianceAlertsRef.current = kmVarianceAlerts; });

  const isAdmin = user?.softwareDesignation === "Admin";
  // Admin + Commercial Manager get sheet alerts; Accounts additionally gets payment reminders.
  const isAuditor = user?.softwareDesignation === "Auditor";
  const canReceive =
    isAdmin ||
    isAuditor ||
    user?.softwareDesignation === "Commercial Manager" ||
    user?.softwareDesignation === "Assistant Commercial Manager" ||
    user?.softwareDesignation === "Accounts" ||
    hasRole(user?.softwareDesignation, "Maintenance");

  // The provider is mounted once in the root layout and stays mounted across
  // a logout→login cycle (logout is a client-side route replace, not a page
  // reload — see AppShell), so without this, whatever an eligible role last
  // fetched here (sheet/KM-variance alerts, reminders, compliance count)
  // would keep leaking into the next, ineligible role that logs in on the
  // same tab (e.g. Trip Sheet Register seeing an Admin's stale Renewals &
  // Payments) until a hard refresh happened to clear React state.
  useEffect(() => {
    if (canReceive) return;
    setSheetAlerts([]);
    setKmVarianceAlerts([]);
    setMaintenanceAlerts([]);
    setReverificationAlerts([]);
    setSummaryAlerts([]);
    setReminders([]);
    setComplianceAlertCount(0);
  }, [canReceive]);

  // Server-backed: fetch on login, poll every 20s, and refetch instantly when
  // the WebSocket reports a data change — works even if the socket is down.
  useEffect(() => {
    if (!canReceive) return;
    let cancelled = false;
    // Maintenance alerts already seen by this tab — only newer ones pop a toast.
    let seenMaintenance: Set<number> | null = null;
    let seenReverification: Set<number> | null = null;

    const load = () => {
      notificationsApi
        .list(true)
        .then((rows) => {
          if (cancelled) return;

          // Split by event_type
          const kmRows    = rows.filter((r) => r.eventType === "km_variance");
          // trip_assigned / trip_closed are shown in the CurrentTripsCard — exclude from sheet alerts
          const TRIP_EVENT_TYPES = new Set(["trip_assigned", "trip_closed"]);
          const maintRows = rows.filter((r) => MAINTENANCE_ALERT_TYPES.includes(r.eventType));
          const reverificationRows = rows.filter((r) => r.eventType === REVERIFICATION_ALERT_TYPE);
          // sameOr: an unchanged refetch keeps the same list, so the bell and
          // dashboards that read these don't re-render for nothing.
          const summary = rows.filter((r) => r.eventType === SUMMARY_ALERT_TYPE).map((r) => {
            let m: { headline?: string; attention?: number } = {};
            try { m = JSON.parse(r.message || "{}"); } catch {}
            return { serverId: r.id, title: r.title, headline: m.headline ?? "", attention: m.attention ?? 0, alertedAt: r.createdAt };
          });
          setSummaryAlerts((p) => sameOr(p, summary));
          const sheetRows = rows.filter((r) =>
            r.eventType !== "km_variance" && r.eventType !== REVERIFICATION_ALERT_TYPE && r.eventType !== SUMMARY_ALERT_TYPE && !TRIP_EVENT_TYPES.has(r.eventType) && !MAINTENANCE_ALERT_TYPES.includes(r.eventType));

          const reverification: ReverificationNotif[] = reverificationRows.map((r) => {
            let m: { remark?: string; by?: string; role?: string; driver_id?: string } = {};
            try { m = JSON.parse(r.message || "{}"); } catch {}
            return {
              serverId: r.id,
              tripIdStr: r.tripIdStr,
              remark: m.remark ?? "",
              by: m.by ?? r.createdBy,
              role: m.role ?? "",
              driverId: m.driver_id ?? "",
              alertedAt: r.createdAt,
            };
          });
          if (seenReverification) {
            for (const a of reverification) {
              if (!seenReverification.has(a.serverId)) {
                showToast(`${a.tripIdStr} — ${a.remark}`, "info", "Sent for Re-Verification");
              }
            }
          }
          seenReverification = new Set(reverification.map((a) => a.serverId));
          setReverificationAlerts((p) => sameOr(p, reverification));

          const maint: MaintenanceAlertNotif[] = maintRows.map((r) => {
            let m: { registration?: string; maintenance_type?: string; remind_at?: number; odometer?: number; records?: string[];
              litres?: number; distance?: number; date?: string; reason?: string; by?: string } = {};
            try { m = JSON.parse(r.message || "{}"); } catch {}
            const fuel = r.eventType === FUEL_ALERT_TYPE;
            return {
              serverId: r.id,
              kind: fuel ? "fuel" : r.eventType === "maintenance_due" ? "due" : r.eventType === "maintenance_note_missing" ? "note" : "soon",
              detail: fuel
                ? `${Number(m.litres ?? 0).toLocaleString("en-IN")} L for ${Number(m.distance ?? 0).toLocaleString("en-IN")} km${m.date ? ` on ${m.date.split("-").reverse().join("-")}` : ""} · saved by ${m.by || "someone"}${m.reason ? `: "${m.reason}"` : " with no reason"}`
                : undefined,
              title: r.title,
              records: m.records ?? [],
              registration: m.registration ?? "",
              maintenanceType: m.maintenance_type ?? "",
              remindAt: Number(m.remind_at ?? 0),
              odometer: Number(m.odometer ?? 0),
              alertedAt: r.createdAt,
            };
          });
          if (seenMaintenance) {
            for (const a of maint) {
              if (!seenMaintenance.has(a.serverId)) {
                showToast(a.title, a.kind === "soon" ? "info" : "warning",
                  a.kind === "due" ? "Maintenance due" : a.kind === "note" ? "Daily notes missing" : a.kind === "fuel" ? "Diesel fill below normal" : "Maintenance due soon");
              }
            }
          }
          seenMaintenance = new Set(maint.map((a) => a.serverId));
          setMaintenanceAlerts((p) => sameOr(p, maint));

          setSheetAlerts((prev) => {
            const fromServer = sheetRows.map((r) => ({
              serverId: r.id,
              tripDbId: 0,
              tripIdStr: r.tripIdStr,
              bookingRef: r.bookingRef,
              reportedBy: r.createdBy,
              alertedAt: r.createdAt,
            }));
            const localOnly = prev.filter(
              (a) =>
                a.serverId === undefined &&
                !fromServer.some((s) => s.tripIdStr === a.tripIdStr && s.bookingRef === a.bookingRef)
            );
            return sameOr(prev, [...fromServer, ...localOnly]);
          });

          setKmVarianceAlerts((prev) => {
            const fromServer: KmVarianceNotif[] = kmRows.map((r) => {
              let parsed: { actualKm?: string; approxKm?: string; kmRemark?: string } = {};
              try { parsed = JSON.parse(r.message || "{}"); } catch {}
              return {
                serverId: r.id,
                tripDbId: 0,
                tripIdStr: r.tripIdStr,
                bookingRef: r.bookingRef,
                actualKm: parsed.actualKm ?? "",
                approxKm: parsed.approxKm ?? "",
                kmRemark: parsed.kmRemark ?? r.message ?? "",
                alertedAt: r.createdAt,
              };
            });
            // keep local (WS-pushed) alerts only if the server copy hasn't arrived yet
            const localOnly = prev.filter(
              (a) =>
                a.serverId === undefined &&
                !fromServer.some((s) => s.tripIdStr === a.tripIdStr && s.bookingRef === a.bookingRef)
            );
            return sameOr(prev, [...fromServer, ...localOnly]);
          });
        })
        .catch(() => {});
      if (isAuditor) return;
      remindersApi
        .list()
        .then((rows) => {
          if (!cancelled) setReminders((p) => sameOr(p, rows));
        })
        .catch(() => {});
    };

    load();
    const stopPoll = setVisibleInterval(load, POLL_MS);

    // Realtime: any data change (truck edited, EMI added, sheet unmarked…)
    // triggers an immediate refetch, debounced against bursts.
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribeRealtime((event) => {
      if (event.type !== "data_changed" && !event.type.startsWith("sheet_")) return;
      if (event.type === "data_changed" && BACKGROUND_RESOURCES.has(String(event.payload?.resource ?? ""))) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(load, REALTIME_DEBOUNCE_MS);
    });

    // Refetch the moment the tab regains focus (user switches back to Admin tab)
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);

    return () => {
      cancelled = true;
      stopPoll();
      if (debounce) clearTimeout(debounce);
      unsub();
      window.removeEventListener("focus", onFocus);
    };
  }, [canReceive, isAuditor]);

  const pushSheetAlert = useCallback((alert: Omit<SheetAlertNotif, "alertedAt">) => {
    setSheetAlerts((prev) => {
      // avoid duplicates (WS event + server poll for the same trip)
      if (prev.some((a) => a.tripIdStr === alert.tripIdStr && a.bookingRef === alert.bookingRef)) {
        return prev;
      }
      return [{ ...alert, alertedAt: new Date().toISOString() }, ...prev];
    });
  }, []);

  const dismissSheetAlert = useCallback((index: number) => {
    const alert = alertsRef.current[index];
    if (alert?.serverId !== undefined) {
      notificationsApi.markRead(alert.serverId).catch(() => {});
    }
    setSheetAlerts((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const clearSheetAlerts = useCallback(() => {
    if (alertsRef.current.some((a) => a.serverId !== undefined)) {
      // Maintenance alerts stay until they're opened themselves.
      notificationsApi.markAllRead(MAINTENANCE_ALERT_TYPES).catch(() => {});
    }
    setSheetAlerts([]);
  }, []);

  const pushKmVarianceAlert = useCallback((alert: Omit<KmVarianceNotif, "alertedAt">) => {
    setKmVarianceAlerts((prev) => {
      if (prev.some((a) => a.tripIdStr === alert.tripIdStr && a.bookingRef === alert.bookingRef)) {
        return prev;
      }
      return [{ ...alert, alertedAt: new Date().toISOString() }, ...prev];
    });
  }, []);

  const dismissKmVarianceAlert = useCallback((index: number) => {
    const alert = kmVarianceAlertsRef.current[index];
    if (alert?.serverId !== undefined) {
      notificationsApi.markRead(alert.serverId).catch(() => {});
    }
    setKmVarianceAlerts((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const dismissMaintenanceAlert = useCallback((serverId: number) => {
    notificationsApi.markRead(serverId).catch(() => {});
    setMaintenanceAlerts((prev) => prev.filter((a) => a.serverId !== serverId));
  }, []);

  const dismissReverificationAlert = useCallback((serverId: number) => {
    notificationsApi.markRead(serverId).catch(() => {});
    setReverificationAlerts((prev) => prev.filter((a) => a.serverId !== serverId));
  }, []);

  const dismissSummaryAlert = useCallback((serverId: number) => {
    notificationsApi.markRead(serverId).catch(() => {});
    setSummaryAlerts((prev) => prev.filter((a) => a.serverId !== serverId));
  }, []);

  // One object while nothing in it changes: every page that reads it re-rendered
  // on each refetch before.
  const value = useMemo(() => ({ sheetAlerts, kmVarianceAlerts, maintenanceAlerts, dismissMaintenanceAlert, reverificationAlerts, dismissReverificationAlert, summaryAlerts, dismissSummaryAlert, reminders, complianceAlertCount, setComplianceAlertCount, pushSheetAlert, dismissSheetAlert, clearSheetAlerts, pushKmVarianceAlert, dismissKmVarianceAlert }),
    [sheetAlerts, kmVarianceAlerts, maintenanceAlerts, dismissMaintenanceAlert, reverificationAlerts, dismissReverificationAlert, summaryAlerts, dismissSummaryAlert, reminders, complianceAlertCount, pushSheetAlert, dismissSheetAlert, clearSheetAlerts, pushKmVarianceAlert, dismissKmVarianceAlert]);

  return (
    <NotificationContext.Provider value={value}>
      {children}
    </NotificationContext.Provider>
  );
}

export function useNotifications() {
  const ctx = useContext(NotificationContext);
  if (!ctx) throw new Error("useNotifications must be used within NotificationProvider");
  return ctx;
}
