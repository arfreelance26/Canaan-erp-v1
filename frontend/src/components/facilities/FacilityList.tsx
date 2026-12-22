"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import {
  RiAddLine as Plus, RiPencilLine as Pencil, RiDeleteBinLine as Trash2,
  RiBuilding2Line as CfsIcon, RiStore2Line as YardIcon, RiMapPin2Line as MapPin,
  RiMap2Line as MapIcon, RiGasStationLine as FuelIcon,
} from "@remixicon/react";
import { facilityNoun, facilityPlural, type CfsYardEntry } from "@/types/cfs-yard";
import { cfsYardApi } from "@/lib/api";
import { confirmAction, showError, showSuccess } from "@/lib/feedback";
import { PillSearch } from "@/components/ui/PillSearch";
import { EmptyState } from "@/components/ui/EmptyState";
import { Segmented } from "@/components/ui/Segmented";
import { FacilityFormDialog } from "./FacilityFormDialog";
import { cn } from "@/lib/utils";

const FacilityPinViewer = dynamic(() => import("./FacilityPinViewer").then((m) => m.FacilityPinViewer), { ssr: false });
const FacilityMapView = dynamic(() => import("./FacilityMapView").then((m) => m.FacilityMapView), {
  ssr: false,
  loading: () => <div className="h-[60vh] min-h-[340px] animate-pulse rounded-xl border border-separator-border bg-fill-1" />,
});

export type FacilityView = "cards" | "map";

type Props = {
  kind: CfsYardEntry["kind"];
  entries: CfsYardEntry[];
  loading: boolean;
  isAdmin: boolean;
  /** Admin, or a non-Admin holding an approved edit request for this entry. */
  canEdit: (entry: CfsYardEntry) => boolean;
  onRequestEdit: (entry: CfsYardEntry) => void;
  onRequestDelete: (entry: CfsYardEntry) => void;
  onChanged: () => void;
  view: FacilityView;
  onViewChange: (v: FacilityView) => void;
};

/**
 * One tab of Our Facilities (CFS or Yards): search, Add New, and the cards with
 * Edit / Delete. Add New and Edit open FacilityFormDialog. Not Admin: Edit asks
 * for an edit request first (until Admin approves it) and Delete sends a
 * deletion request — the backend checks too.
 */
export function FacilityList({ kind, entries, loading, isAdmin, canEdit, onRequestEdit, onRequestDelete, onChanged, view, onViewChange }: Props) {
  const noun = facilityNoun(kind);
  const plural = facilityPlural(kind);
  const [search, setSearch] = useState("");
  // The form window: closed, adding (entry null) or editing an entry.
  const [form, setForm] = useState<{ entry: CfsYardEntry | null } | null>(null);
  const [viewing, setViewing] = useState<CfsYardEntry | null>(null);   // the card whose Map is open

  const q = search.trim().toLowerCase();
  const shown = q ? entries.filter((e) => `${e.name} ${e.address ?? ""}`.toLowerCase().includes(q)) : entries;

  function startEdit(entry: CfsYardEntry) {
    if (!canEdit(entry)) {
      onRequestEdit(entry);
      return;
    }
    setForm({ entry });
  }

  async function handleDelete(entry: CfsYardEntry) {
    if (!isAdmin) {
      onRequestDelete(entry);
      return;
    }
    const res = await confirmAction(`Delete "${entry.name}"?`, "It moves to the Archive page, where Admin can restore it.", "Delete");
    if (!res.isConfirmed) return;
    try {
      await cfsYardApi.delete(entry.id);
      showSuccess(`"${entry.name}" deleted.`);
      onChanged();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : `Could not delete this ${noun}.`);
    }
  }

  const KindIcon = kind === "CFS" ? CfsIcon : kind === "YARD" ? YardIcon : FuelIcon;

  return (
    <div className="flex flex-col gap-4">
      {/* Toolbar: search on the left, Add New on the right */}
      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder={`Search ${plural} by name or address…`} value={search} onChange={setSearch} />
        <div data-tour="facilities-view">
          <Segmented<FacilityView>
            value={view}
            onChange={onViewChange}
            label="View"
            size="md"
            options={[
              { value: "cards", label: "Cards" },
              { value: "map", label: "Map" },
            ]}
          />
        </div>
        <button
          type="button"
          onClick={() => setForm({ entry: null })}
          data-tour="facilities-add"
          className="ml-auto flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full bg-accent-solid px-4 text-body-semibold text-on-solid shadow-sm transition-colors hover:bg-accent-solid-hover"
        >
          <Plus className="h-4 w-4" />
          Add New {noun}
        </button>
      </div>

      {loading ? (
        <p className="py-10 text-center text-sm text-text-tertiary">Loading…</p>
      ) : view === "map" ? (
        <FacilityMapView entries={shown} />
      ) : shown.length === 0 ? (
        <EmptyState
          size="compact"
          illustration={entries.length === 0 ? "no-data" : "not-found"}
          title={entries.length === 0 ? `No ${plural} yet` : "Nothing matches this search"}
          description={entries.length === 0 ? `Press "Add New ${noun}" to add the first one.` : undefined}
        />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {shown.map((entry) => {
            const approved = !isAdmin && canEdit(entry);
            const pinned = entry.lat != null && entry.lon != null;
            const editLabel = isAdmin || approved ? "Edit" : "Request edit";
            const deleteLabel = isAdmin ? "Delete" : "Request deletion";
            // One place line: the typed address, else what the map calls the pin.
            const place = entry.address || entry.pinLabel;
            // The map's name too, when it says something the address doesn't.
            const mapName = entry.address && entry.pinLabel && !entry.address.toLowerCase().includes(entry.pinLabel.toLowerCase())
              ? entry.pinLabel : null;
            return (
              <div
                key={entry.id}
                className="group flex flex-col rounded-2xl border border-separator-border bg-background-primary-default shadow-sm transition hover:border-border-button-hover hover:shadow-md"
              >
                {/* Name and actions */}
                <div className="flex items-start gap-3 p-4 pb-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-surface text-accent-text">
                    <KindIcon className="h-[18px] w-[18px]" />
                  </span>
                  <div className="min-w-0 flex-1 pt-0.5">
                    <p className="line-clamp-2 text-body-semibold leading-snug text-text-primary" title={entry.name}>{entry.name}</p>
                    {entry.addedFrom && (
                      <p className="mt-0.5 text-caption-1-regular text-warning-text" title="Typed in a fuel log, not added here. Check the name.">{entry.addedFrom}</p>
                    )}
                    {approved && (
                      <span className="mt-1 inline-block rounded-full bg-success-surface px-2 py-0.5 text-caption-2-semibold text-success-text">Edit approved</span>
                    )}
                  </div>
                  <div className="-mr-1 -mt-1 flex shrink-0 items-center">
                    <button
                      type="button"
                      onClick={() => startEdit(entry)}
                      title={editLabel}
                      aria-label={`${editLabel}: ${entry.name}`}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-fill-2 hover:text-text-primary"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(entry)}
                      title={deleteLabel}
                      aria-label={`${deleteLabel}: ${entry.name}`}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-danger-surface hover:text-danger-text"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* Where it is */}
                <div className="mt-auto flex items-center gap-2.5 border-t border-separator-border px-4 py-3">
                  <MapPin className={cn("h-4 w-4 shrink-0", pinned ? "text-success-text" : "text-text-placeholder")} />
                  <div className="min-w-0 flex-1">
                    {place ? (
                      <p className="truncate text-body-regular text-text-secondary" title={place}>{place}</p>
                    ) : (
                      <p className="text-body-regular text-text-placeholder">No address or location yet</p>
                    )}
                    {mapName && <p className="truncate text-caption-1-regular text-text-tertiary" title={mapName}>On map: {mapName}</p>}
                  </div>
                  {pinned ? (
                    <button
                      type="button"
                      onClick={() => setViewing(entry)}
                      title="See it on the map"
                      className="flex shrink-0 items-center gap-1 rounded-full bg-success-surface px-2.5 py-1 text-caption-1-semibold text-success-text transition-colors hover:bg-success-surface-strong"
                    >
                      <MapIcon className="h-3.5 w-3.5" /> Map
                    </button>
                  ) : (
                    <span className="shrink-0 rounded-full bg-fill-2 px-2.5 py-1 text-caption-1-semibold text-text-tertiary">Not pinned</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {viewing && viewing.lat != null && viewing.lon != null && (
        <FacilityPinViewer
          open
          onClose={() => setViewing(null)}
          name={viewing.name}
          kind={viewing.kind}
          pin={{ lat: viewing.lat, lon: viewing.lon }}
          place={viewing.address || viewing.pinLabel}
        />
      )}

      <FacilityFormDialog
        open={form != null}
        kind={kind}
        entry={form?.entry ?? null}
        onClose={() => setForm(null)}
        onSaved={onChanged}
      />
    </div>
  );
}
