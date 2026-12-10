"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// Truck Maintenance became Maintenance History (2026-12-09). Old links (bell, dashboards,
// bookmarks) land on the new page, keeping ?search=. Done in the browser: the site is a
// static export, so the server can't read the URL.
export default function TruckMaintenanceRedirect() {
  const router = useRouter();
  useEffect(() => {
    const search = new URLSearchParams(window.location.search).get("search");
    router.replace(search ? `/maintenance/history?search=${encodeURIComponent(search)}` : "/maintenance/history");
  }, [router]);
  return null;
}
