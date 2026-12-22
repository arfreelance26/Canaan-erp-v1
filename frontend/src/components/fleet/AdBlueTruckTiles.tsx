import { useMemo } from "react";
import { useAuth } from "@/context/AuthContext";
import type { Truck } from "@/types/truck";
import type { AdBlueLog } from "@/types/adblue-log";
import type { AdBlueStats } from "@/lib/api";
import { RiHistoryLine as History, RiStickyNoteLine as NotebookPen } from "@remixicon/react";
import { TruckTiles, type TruckView } from "@/components/fleet/TruckTiles";
import { formatDate } from "@/lib/format-date";
import { hasRole } from "@/lib/roles";

/** Truck's Adblue History: the trucks in the same cards / list as Truck's Fuel
 *  History (FuelHistoryTable) - the truck's photo, its last fill, AdBlue km per
 *  litre and days since the fill, View History and Enter Log (2026-12-21). */
export function AdBlueTruckTiles({ trucks, view, logs, stats, onViewHistory, onEnterLog }: {
  trucks: Truck[];
  view: TruckView;
  /** Every AdBlue log, for each truck's last fill (null while loading). */
  logs: AdBlueLog[] | null;
  /** Each truck's AdBlue km per litre (keyed by trucks.id; null while loading). */
  stats: Record<string, AdBlueStats> | null;
  onViewHistory: (truck: Truck) => void;
  onEnterLog: (truck: Truck) => void;
}) {
  const { user: authUser } = useAuth();
  const isAdmin = authUser?.softwareDesignation === "Admin";
  // AdBlue history is open to Admin, the Maintenance team and Trip Sheet Register (2026-12-21).
  const canViewAdblueHistory = isAdmin || hasRole(authUser?.softwareDesignation, ["Maintenance", "Trip Sheet Register"]);

  // Per truck: its newest fill.
  const lastFill = useMemo(() => {
    const map = new Map<string, AdBlueLog>();
    const sorted = [...(logs ?? [])].sort((a, b) => b.date.localeCompare(a.date) || Number(b.odometer) - Number(a.odometer));
    for (const log of sorted) if (!map.has(log.truckId)) map.set(log.truckId, log);
    return map;
  }, [logs]);

  const daysAgo = (date: string) => {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const t = new Date();
    t.setHours(0, 0, 0, 0);
    return Math.round((t.getTime() - d.getTime()) / 86_400_000);
  };

  return (
    <TruckTiles
      trucks={trucks}
      view={view}
      tile="border-accent-border bg-accent-surface text-accent-text"
      emptyTitle="No trucks found"
      emptyDescription="Add a truck in Our Fleet to get started"
      content={(truck) => {
        const last = lastFill.get(truck.id);
        const loading = logs === null;
        const ago = last ? daysAgo(last.date) : null;
        const litres = last ? parseFloat(last.litres) : NaN;
        const kml = stats?.[truck.id]?.kmPerLitre ?? null;
        return {
          facts: [
            {
              label: "Last fill",
              value: loading ? "…" : last ? `${formatDate(last.date)}${Number.isFinite(litres) ? ` · ${litres.toLocaleString("en-IN", { maximumFractionDigits: 1 })} L` : ""}` : "No fills yet",
              tone: !loading && (!last || (ago !== null && ago > 30)) ? "warn" : undefined,
            },
            {
              label: "AdBlue mileage",
              value: stats === null ? "…" : kml != null ? `${kml.toLocaleString("en-IN", { maximumFractionDigits: 1 })} km/L` : "—",
              tone: kml == null ? "muted" : undefined,
            },
            ...(last && ago !== null ? [{ label: "Days since fill", value: ago === 0 ? "Today" : `${ago}`, tone: ago > 30 ? ("warn" as const) : undefined }] : []),
          ],
          actions: [
            ...(canViewAdblueHistory ? [{
              label: "History", icon: History, onClick: () => onViewHistory(truck),
              cls: "border border-purple-border bg-purple-surface text-purple-text hover:bg-purple-surface-strong",
            }] : []),
            {
              label: "Enter Log", icon: NotebookPen, onClick: () => onEnterLog(truck),
              cls: "bg-accent-solid text-on-solid shadow-sm hover:bg-accent-solid-hover",
            },
          ],
        };
      }}
    />
  );
}
