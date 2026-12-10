import { redirect } from "next/navigation";

// Journey Profitability was folded into Profitability (2026-12-09): each Import
// trip is a Journey row there. Old links and bookmarks land on it.
export default function JourneyProfitabilityRedirect() {
  redirect("/insights/pl-summary");
}
