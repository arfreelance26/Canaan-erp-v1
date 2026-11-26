import { tripsApi } from "@/lib/api";
import { confirm } from "@/lib/feedback";

/** Before detaching, cancelling or deleting a trip: when its journey's
 * Outstation sheet already holds the km (the whole journey), say what breaks
 * and ask. true = go ahead (also when the check itself can't be made). */
export async function confirmJourneyBreak(tripDbId: string, action: "Detach" | "Cancel" | "Delete"): Promise<boolean> {
  if (!/^\d+$/.test(tripDbId)) return true;
  const r = await tripsApi.journeyImpact(tripDbId).catch(() => null);
  if (!r?.message) return true;
  return confirm({
    title: "This trip is part of a journey",
    description: r.message,
    confirmLabel: `${action} anyway`,
    cancelLabel: "Go back",
  });
}
