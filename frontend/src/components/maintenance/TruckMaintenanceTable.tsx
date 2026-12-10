"use client";

import { useMemo } from "react";
import Link from "next/link";
import { RiEyeLine as Eye, RiPulseLine as Activity } from "@remixicon/react";
import type { Truck } from "@/types/truck";
import type { MaintenanceRecord } from "@/types/truck-maintenance";
import { TruckTiles, type TruckView } from "@/components/fleet/TruckTiles";
import { formatDate } from "@/lib/format-date";

type TruckMaintenanceTableProps = {
  trucks: Truck[];
  view: TruckView;
  records: MaintenanceRecord[];
  /** In-trip expenses sent back to fix (on In Trip Maintenance), by truck id. */
  sentBackCounts?: Record<string, number>;
  onViewRecord: (truck: Truck) => void;
  onViewStatus: (truck: Truck) => void;
};

export function TruckMaintenanceTable({
  trucks,
  view,
  records,
  sentBackCounts = {},
  onViewRecord,
  onViewStatus,
}: TruckMaintenanceTableProps) {
  // Per truck: how many records, and the newest one (its last service).
  const byTruck = useMemo(() => {
    const map = new Map<string, { count: number; last: MaintenanceRecord }>();
    for (const r of records) {
      const cur = map.get(r.truckId);
      if (!cur) map.set(r.truckId, { count: 1, last: r });
      else {
        cur.count += 1;
        if (r.date > cur.last.date) cur.last = r;
      }
    }
    return map;
  }, [records]);

  return (
    <TruckTiles
      trucks={trucks}
      view={view}
      tile="border-orange-border bg-orange-surface text-orange-text"
      emptyTitle="No trucks yet"
      emptyDescription="Add a truck under “Our Fleet” to get started"
      content={(truck) => {
        const m = byTruck.get(truck.id);
        const back = sentBackCounts[truck.id] ?? 0;
        return {
          facts: [
            { label: "Records", value: m ? `${m.count}` : "None yet", tone: m ? undefined : "muted" },
            { label: "Last service", value: m ? `${formatDate(m.last.date)} · ${m.last.maintenanceType}` : "—", tone: m ? undefined : "muted" },
            { label: "In-trip sent back", value: back
              ? <Link href={`/maintenance/in-trip?tab=rejected&search=${encodeURIComponent(truck.registrationNumber || truck.truckId)}`} className="underline underline-offset-2">{back} trip{back === 1 ? "" : "s"} — fix</Link>
              : "None", tone: back ? "bad" : "muted" },
          ],
          actions: [
            { label: "View Record", icon: Eye, onClick: () => onViewRecord(truck),
              cls: "bg-accent-solid text-on-solid shadow-sm hover:bg-accent-solid-hover" },
            // Two equal buttons side by side: filled primary + outlined secondary.
            { label: "Full Status", icon: Activity, onClick: () => onViewStatus(truck),
              cls: "border border-accent-border bg-background-primary-default text-accent-text hover:bg-accent-surface" },
          ],
        };
      }}
    />
  );
}
