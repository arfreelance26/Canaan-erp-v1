"use client";

import { CelebrationPreviewBar } from "./CelebrationPreviewBar";
import { JoshinePet } from "@/components/joshine/JoshinePet";
import { DocumentExpiryDialog } from "@/components/layout/DocumentExpiryDialog";
import { useState, useEffect, useRef, useCallback } from "react";
import { TOUR_SIDEBAR_EVENT } from "@/lib/tours";
import { usePathname, useRouter } from "next/navigation";
import { Sidebar } from "./Sidebar";
import { Topbar } from "./Topbar";
import { useAuth } from "@/context/AuthContext";
import { useIdleTimer } from "@/hooks/useIdleTimer";
import { useUsageHeartbeat } from "@/hooks/useUsageHeartbeat";
import { useActivityTracking } from "@/hooks/useActivityTracking";
import { useAttendanceGate } from "@/hooks/useAttendanceGate";
import { showToast } from "@/lib/feedback";
import { useChatMessageToasts } from "@/hooks/useChatMessageToasts";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { LOGOUT_REASON_KEY } from "@/lib/api";
import { RoomSummonListener } from "./RoomSummonListener";
import { EventReminderListener } from "./EventReminderListener";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { cn } from "@/lib/utils";
import { isSnapPage } from "@/lib/snap-phone";
import { useEnter } from "@/lib/motion";
import { AssistantChat } from "@/components/ai/AssistantChat";

const IDLE_TIMEOUT_MS = 25 * 60 * 1000; // 25 minutes
const SIDEBAR_AUTO_COLLAPSE_MS = 4000;

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { user, ready, logout } = useAuth();
  const [collapsed, setCollapsed] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarHovered, setSidebarHovered] = useState(false);
  // Stable, so the memoised Topbar isn't re-rendered by the shell's own state.
  const toggleMobileMenu = useCallback(() => setMobileMenuOpen((v) => !v), []);
  // Joshine's app tour points at the menu: it opens the sidebar (the drawer
  // on phones) and holds it open, then puts it back as it was.
  const [tourHold, setTourHold] = useState(false);
  const beforeTour = useRef({ collapsed: true, mobile: false });
  useEffect(() => {
    const onHold = (e: Event) => {
      const hold = (e as CustomEvent<boolean>).detail;
      const phone = window.matchMedia("(max-width: 767px)").matches;
      if (hold) {
        setCollapsed((c) => {
          beforeTour.current.collapsed = c;
          return false;
        });
        setMobileMenuOpen((m) => {
          beforeTour.current.mobile = m;
          return phone ? true : m;
        });
      } else {
        setCollapsed(beforeTour.current.collapsed);
        setMobileMenuOpen(beforeTour.current.mobile);
      }
      setTourHold(hold);
    };
    window.addEventListener(TOUR_SIDEBAR_EVENT, onHold);
    return () => window.removeEventListener(TOUR_SIDEBAR_EVENT, onHold);
  }, []);
  // One entrance per route: the page content condenses into place (lib/motion).
  const mainRef = useRef<HTMLDivElement>(null);
  useEnter(mainRef, pathname);

  // initialIdle=false — otherwise the hook reports "idle" on first render and
  // the effect below would log the user out immediately on every refresh.
  const isIdle = useIdleTimer(IDLE_TIMEOUT_MS, false);
  useUsageHeartbeat(Boolean(user));
  useActivityTracking(Boolean(user), pathname);

  useChatMessageToasts();

  // Freeze Account (Our Staff): the server ends this person's sessions and
  // tells their open screens right away — log out and say why on the login page.
  useWebSocketEvent("account_frozen", (payload) => {
    const msg = typeof payload?.message === "string" ? payload.message : "Your account has been frozen by the Admin.";
    try { sessionStorage.setItem(LOGOUT_REASON_KEY, `${msg} Please contact the Admin.`); } catch {}
    logout();
  });

  // "Set Marking Attendance as Mandatory" (SetWorkingHoursDialog) — while on
  // and today unmarked, every route but Mark Attendance and Chat bounces back
  // to it. Admin is exempt (see useAttendanceGate).
  const { locked: attendanceLocked, settled: attendanceSettled } = useAttendanceGate();
  useEffect(() => {
    if (!attendanceLocked) return;
    // next.config's trailingSlash:true means usePathname() reports
    // "/attendance/mark/" — comparing against only the bare path never
    // matched this guard, so every check re-fired the replace() below,
    // which itself resolved to "/attendance/mark/" and re-triggered the
    // effect: an infinite redirect loop instead of a one-time bounce. Fix
    // is on the comparison only — router.replace() itself must still take
    // the bare path (no trailing slash): the App Router matches routes on
    // the canonical path and 404s on a manually-slashed target, even
    // though trailingSlash:true is what makes usePathname() report one.
    if (pathname === "/attendance/mark" || pathname === "/attendance/mark/" || pathname?.startsWith("/connect/chat")) return;
    router.replace("/attendance/mark");
  }, [attendanceLocked, pathname, router]);

  // The moment the lock lifts (they've just marked), send them on to their
  // Dashboard — where login would have taken them if the lock hadn't been on.
  // Only on that transition: opening Mark Attendance later is left alone.
  const wasLocked = useRef(false);
  useEffect(() => {
    if (attendanceLocked) { wasLocked.current = true; return; }
    if (!wasLocked.current) return;
    wasLocked.current = false;
    if (pathname === "/attendance/mark" || pathname === "/attendance/mark/") router.replace("/");
  }, [attendanceLocked, pathname, router]);

  useEffect(() => {
    if (isIdle && user) {
      logout();
    }
  }, [isIdle, user, logout]);

  // An expanded sidebar folds itself away after 4s. The clock only runs while the
  // pointer is off it, so it never closes under someone who is still using it.
  useEffect(() => {
    if (collapsed || sidebarHovered || tourHold) return;
    const id = window.setTimeout(() => setCollapsed(true), SIDEBAR_AUTO_COLLAPSE_MS);
    return () => window.clearTimeout(id);
  }, [collapsed, sidebarHovered, tourHold]);

  useEffect(() => {
    if (pathname?.startsWith("/connect/chat")) {
      setCollapsed(true);
    }
  }, [pathname]);

  // Catch NetworkError instances that escape page-level useEffect calls
  // (pages that call Promise.all without a .catch()). Prevents a crash and
  // shows a non-blocking toast instead.
  useEffect(() => {
    const handler = (e: PromiseRejectionEvent) => {
      if (e.reason?.name === "NetworkError") {
        e.preventDefault();
        showToast(e.reason.message, "error", "Connection error");
      }
    };
    window.addEventListener("unhandledrejection", handler);
    return () => window.removeEventListener("unhandledrejection", handler);
  }, []);

  if (pathname === "/login" || pathname === "/login/" || isSnapPage(pathname)) {
    return <>{children}</>;
  }

  if (!ready) return null;
  if (!user) return null;

  return (
    <div className="flex h-full">
      <Sidebar
        collapsed={collapsed}
        onToggle={() => setCollapsed((v) => !v)}
        mobileOpen={mobileMenuOpen}
        onMobileClose={() => setMobileMenuOpen(false)}
        onHoverChange={setSidebarHovered}
        locked={attendanceLocked}
      />
      {/* Sidebar is `position: fixed` at every breakpoint (see Sidebar.tsx),
          so it no longer participates in this flex row — this spacer exists
          purely to reserve its footprint. Its width snaps instantly (no
          transition) instead of animating alongside the sidebar: a single
          one-off reflow of main content at click-time is imperceptible,
          versus reflowing it on every frame of a 200ms transition. The fixed
          sidebar sits above (z-50) and visually covers this boundary while
          it animates, so the instant snap underneath is never seen. */}
      <div className={cn("hidden shrink-0 md:block", collapsed ? "md:w-16" : "md:w-64")} />
      {/* @container/page: the Topbar fits itself to this column's width, not the
          window's, which stays wide when the sidebar and the chat are both open. */}
      <div className="@container/page flex min-w-0 flex-1 flex-col [contain:layout_style]">
        <CelebrationPreviewBar />
        <Topbar onMenuOpen={toggleMobileMenu} attendanceLocked={attendanceLocked} />
        {/* The bottom padding keeps room for Joshine (--joshine-space, set by
            JoshinePet), so the last rows and buttons scroll clear of it. */}
        <main className="flex-1 overflow-y-auto bg-background-full p-4 pb-[max(1rem,var(--joshine-space,0px))] md:p-6 md:pb-[max(1.5rem,var(--joshine-space,0px))]">
          <div ref={mainRef} className="h-full w-full">{children}</div>
        </main>
      </div>
      {/* The assistant's chat, on the right; opened from the Topbar. */}
      {!attendanceLocked && <AssistantChat />}
      {/* Daily Documents Expiring pop-up: on the Dashboard, once attendance is marked. */}
      <DocumentExpiryDialog enabled={attendanceSettled && (pathname === "/" || pathname === "")} />
      <RoomSummonListener />
      <EventReminderListener />
      {/* D dark mode, T to-do, N notes (lib/shortcuts.ts). */}
      <KeyboardShortcuts />
      {/* Joshine, the assistant, in the bottom-right corner; its chat is AssistantChat above. */}
      <JoshinePet />
    </div>
  );
}
