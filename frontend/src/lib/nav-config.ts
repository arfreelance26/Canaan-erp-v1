import { RiTimerLine as Timer, RiFolderOpenLine as FolderOpen, RiCake3Line as PartyPopper, RiDashboardLine as LayoutDashboard, RiClipboardLine as ClipboardCheck, RiFileList3Line as ClipboardList, RiCalendarCheckLine as CalendarCheck, RiRouteLine as Route, RiSendPlaneLine as Send, RiGroupLine as Users, RiProfileLine as IdCard, RiToolsLine as Wrench, RiTruckLine as Truck, RiBuilding2Line as Building2, RiBuilding4Line as Facility, RiShakeHandsLine as Handshake, RiRecordCircleLine as CircleDot, RiStackLine as Boxes, RiShieldCheckLine as ShieldCheck, RiBankLine as Landmark, RiWallet3Line as Wallet, RiMoneyRupeeCircleLine as Banknote, RiGasStationLine as Fuel, RiGitBranchLine as GitBranch, RiArrowRightUpLine as TrendingUp, RiPriceTag3Line as Tag, RiHistoryLine as History, RiBarChartBoxLine as BarChart3, RiFileShieldLine as FileCheck, RiShieldFlashLine as ShieldAlert, RiShieldCrossLine as ShieldX, RiBarChart2Line as BarChart2, RiReceiptLine as Receipt, RiUserFollowLine as UserCheck, RiCalendarCloseLine as CalendarOff, RiCalculatorLine as Calculator, RiDropLine as Droplets, RiLockLine as Lock, RiCoinsLine as Coins, RiDashboard3Line as Gauge, RiPieChartLine as PieChart, RiMap2Line as Map, RiNavigationLine as Navigation, RiMoneyDollarCircleLine as DollarSign, RiLineChartLine as LineChart, RiMessage3Line as MessageSquare, RiMoneyRupeeCircleLine as IndianRupee, RiDeleteBinLine as Trash2, RiRefreshLine as RefreshCw, RiArchiveLine as Archive, RiPulseLine as Activity, RiFlagLine as Flag, RiVerifiedBadgeLine as BadgeCheck, RiHourglassLine as Hourglass, RiComputerLine as Monitor, RiNotification3Line as Bell, RiFileChart2Line as FileChart, RiFolderChartLine as FolderChart, RiCalendarScheduleLine as CalendarSchedule, RiHammerLine as Hammer, RiCheckboxCircleLine as CheckboxCircle, RiSteering2Line as Steering, RiFileTransferLine as FileTransfer, RiFlashlightLine as Flash, RiUserAddLine as UserAdd, RiTeamLine as Team, type RemixiconComponentType as LucideIcon } from "@remixicon/react";
import { ROLE_INCLUDES } from "@/lib/roles";

export type NavItem = {
  label: string;
  href: string;
  icon: LucideIcon;
};

export type NavSection = {
  title: string;
  items: NavItem[];
};

export const sidebarSections: NavSection[] = [
  {
    title: "Overview",
    items: [
      { label: "Dashboard", href: "/", icon: LayoutDashboard },
      { label: "Quick Summary", href: "/overview/quick-summary", icon: Flash },
      { label: "Recap Report", href: "/overview/recap-report", icon: FileChart },
      { label: "Reports Center", href: "/overview/reports-center", icon: FolderChart },
    ],
  },
  {
    title: "Personal",
    items: [
      { label: "Mark Attendance", href: "/attendance/mark", icon: UserCheck },
      { label: "Leave Requests", href: "/attendance/leave-requests", icon: Send },
      { label: "My Requests", href: "/personal/edit-delete-requests", icon: FileCheck },
      { label: "Notifications", href: "/personal/notifications", icon: Bell },
    ],
  },
  {
    title: "Connect",
    items: [
      { label: "Canaan Chat", href: "/connect/chat", icon: MessageSquare },
      { label: "Document Movement", href: "/connect/document-movement", icon: FileTransfer },
    ],
  },
  {
    title: "Insights",
    items: [
      { label: "Profitability", href: "/insights/pl-summary", icon: TrendingUp },
      { label: "Running Cost Calculator", href: "/insights/running-cost-calculator", icon: Calculator },
      { label: "Trip Profitability Calculator", href: "/insights/trip-profitability-calculator", icon: PieChart },
      { label: "Trip Planner", href: "/insights/trip-planner", icon: Route },
      { label: "Customer Profitability Analytics", href: "/insights/customer-profitability-analytics", icon: LineChart },
    ],
  },
  {
    // Read-only views of what's entered elsewhere, one card per truck.
    title: "Records",
    items: [
      { label: "Fleet Summary", href: "/insights/fleet-summary", icon: Map },
      { label: "Trip Summary", href: "/trips/pnl-mileage", icon: BarChart2 },
      { label: "Truck Maintenance Record", href: "/maintenance/truck-records", icon: Wrench },
      { label: "Truck Fuel Record", href: "/maintenance/truck-fuel-record", icon: Fuel },
      { label: "Truck Run Record", href: "/maintenance/truck-run-record", icon: Activity },
      { label: "Truck EMI Record", href: "/finance/truck-emi-record", icon: Landmark },
      { label: "Truck Compliance Record", href: "/maintenance/truck-compliance-record", icon: ShieldCheck },
      { label: "Proof and Documents", href: "/finance/documents", icon: FolderOpen },
    ],
  },
  {
    title: "Monitoring",
    items: [
      { label: "SW Usage Analytics", href: "/admin/usage-analytics", icon: Monitor },
      { label: "Activity Log", href: "/admin/activity-log", icon: Activity },
      { label: "Security Log", href: "/admin/security", icon: Lock },
    ],
  },
  {
    title: "Attendance",
    items: [
      { label: "Driver Attendance", href: "/attendance/drivers", icon: ClipboardCheck },
      { label: "Staff Attendance", href: "/attendance/staff", icon: ClipboardList },
      { label: "Staff Holidays", href: "/attendance/holidays", icon: CalendarOff },
      { label: "Leave Approvals", href: "/attendance/leave-approvals", icon: CalendarCheck },
      { label: "Attendance Report", href: "/attendance/report", icon: BarChart3 },
    ],
  },
  {
    title: "Approvals",
    items: [
      { label: "Payment Requests", href: "/attendance/payment-requests", icon: IndianRupee },
      { label: "Edit Approvals", href: "/attendance/edit-approvals", icon: ShieldAlert },
      { label: "Deletion Approvals", href: "/attendance/deletion-approvals", icon: ShieldX },
      { label: "Maintenance Approvals", href: "/attendance/maintenance-approvals", icon: Wrench },
    ],
  },
  {
    title: "Trip and Driver Management",
    items: [
      { label: "Assign Drivers", href: "/trips/assign-drivers", icon: IdCard },
      { label: "Assign Trips", href: "/trips/assign", icon: Send },
      { label: "Available Trips", href: "/trips/available", icon: Navigation },
      { label: "Current Trips", href: "/trips/current", icon: Route },
      { label: "Completed Trips", href: "/trips/completed", icon: Route },
      { label: "Trip Sheet Collection", href: "/trips/sheet-collection", icon: FileCheck },
      { label: "Trip Reconciliation", href: "/trips/reconciliation", icon: ClipboardList },
      { label: "Verification & Invoicing", href: "/trips/verification", icon: ClipboardCheck },
      { label: "Trip History", href: "/trips/history", icon: History },
      { label: "Deleted Trips", href: "/trips/deleted", icon: Trash2 },
    ],
  },
  {
    title: "Audit Outcomes",
    items: [
      { label: "Pending Audit", href: "/trips/pending-audit", icon: Hourglass },
      { label: "Audit Flagged Trips", href: "/trips/flagged", icon: Flag },
      { label: "Audit Verified Trips", href: "/trips/audit-verified", icon: BadgeCheck },
    ],
  },
  {
    title: "Resource Hub",
    items: [
      { label: "Our Staff", href: "/resources/staff", icon: Users },
      { label: "Our Drivers", href: "/resources/drivers", icon: IdCard },
      { label: "Our Fleet", href: "/resources/fleet", icon: Truck },
      { label: "Our Customers", href: "/resources/customers", icon: Building2 },
      { label: "Our Facilities", href: "/resources/facilities", icon: Facility },
      { label: "Our Vendors", href: "/resources/vendors", icon: Handshake },
      { label: "Archive", href: "/resources/archive", icon: Archive },
    ],
  },
  {
    title: "Auditor Pages",
    items: [
      { label: "Driver Based Record", href: "/resources/driver-record", icon: IdCard },
      { label: "Vehicle Based Record", href: "/resources/vehicle-record", icon: Truck },
    ],
  },
  {
    title: "Maintenance Hub",
    items: [
      { label: "Assign Maintenance", href: "/maintenance/assign", icon: CalendarSchedule },
      { label: "Active Maintenance", href: "/maintenance/active", icon: Hammer },
      { label: "Resolved Maintenance", href: "/maintenance/resolved", icon: CheckboxCircle },
      { label: "In Trip Maintenance", href: "/maintenance/in-trip", icon: Steering },
      { label: "Maintenance History", href: "/maintenance/history", icon: History },
    ],
  },
  {
    title: "Maintenance and Care",
    items: [
      { label: "Truck's Fuel History", href: "/maintenance/fuel-history", icon: Fuel },
      { label: "Truck's Adblue History", href: "/admin/adblue", icon: Droplets },
      { label: "Tyre Archive", href: "/maintenance/tyre-archive", icon: Archive },
    ],
  },
  {
    title: "Tyre Records",
    items: [
      { label: "Tyre Management", href: "/maintenance/tyre-management", icon: CircleDot },
      { label: "Tyre Inventory", href: "/maintenance/tyre-inventory", icon: Boxes },
      { label: "Retread Queue", href: "/maintenance/retread-queue", icon: RefreshCw },
      { label: "Discarded Tyres", href: "/maintenance/discarded-tyres", icon: Trash2 },
    ],
  },
  {
    title: "Finance Hub",
    items: [
      { label: "Driver Compensation", href: "/finance/driver-compensation", icon: Wallet },
      { label: "Customer Detention", href: "/finance/customer-detention", icon: Timer },
      { label: "Staff Compensation", href: "/finance/staff-compensation", icon: Banknote },
      { label: "EMI Tracking", href: "/finance/emi-tracking", icon: Landmark },
      { label: "Compliance & Renewals", href: "/maintenance/compliance", icon: ShieldCheck },
    ],
  },
  {
    title: "Administration",
    items: [
      { label: "Branch Management", href: "/admin/branches", icon: GitBranch },
      { label: "Trip Expenses", href: "/admin/trip-expenses", icon: Receipt },
      { label: "Maintenance Management", href: "/admin/maintenance", icon: Wrench },
      { label: "Truck Run Configuration", href: "/admin/truck-run-config", icon: Gauge },
      { label: "Tyre Cost Configuration", href: "/admin/tyre-cost-config", icon: DollarSign },
      { label: "Tyre Range Configuration", href: "/admin/tyre-range-config", icon: CircleDot },
      { label: "SAC Code Management", href: "/admin/sac-codes", icon: Tag },
      { label: "Default Batta Management", href: "/admin/default-batta", icon: Coins },
      { label: "Celebrations Management", href: "/admin/celebrations", icon: PartyPopper },
    ],
  },
  {
    title: "Tools",
    items: [
      { label: "ID Forge", href: "/tools/id-forge", icon: IdCard },
      { label: "Driver Enrollment", href: "/tools/driver-enrollment", icon: UserAdd },
      { label: "Staff Enrollment", href: "/tools/staff-enrollment", icon: Team },
    ],
  },
];

/** Pages reached from somewhere other than the Sidebar (e.g. the profile
 *  menu), with the title the Topbar breadcrumb shows for them. */
export const EXTRA_PAGE_LABELS: Record<string, string> = {
  "/personal/profile": "My profile",
};

export type TopNavItem = {
  label: string;
  href: string;
  hasDropdown: boolean;
};

export const topNavItems: TopNavItem[] = [
  { label: "Overview", href: "/", hasDropdown: false },
  { label: "Current Trips", href: "/trips/current", hasDropdown: false },
  { label: "Assign Trip", href: "/trips/assign", hasDropdown: false },
  { label: "Maintenance History", href: "/maintenance/history", hasDropdown: false },
  { label: "Tyre Management", href: "/maintenance/tyre-management", hasDropdown: false },
  { label: "Driver Attendance", href: "/attendance/drivers", hasDropdown: false },
];

// ── Who sees what (used by the Sidebar and the universal search) ──

// Allowed hrefs per software designation (Admin gets everything)
export const ROLE_HREFS: Record<string, string[] | "all"> = {
  Admin: "all",
  "Commercial Manager": [
    "/",
    "/connect/chat",
    "/connect/document-movement",
    "/trips/assign-drivers",
    "/trips/assign",
    "/trips/current",
    "/trips/completed",
    "/trips/history",
    "/insights/trip-planner",
    "/resources/customers",
    "/resources/facilities",
    "/resources/drivers",
    "/resources/fleet",
    "/attendance/mark",
    "/attendance/drivers",
    "/attendance/leave-requests",
    "/attendance/edit-approvals",
    "/attendance/report",
    "/admin/default-batta",
    "/personal/edit-delete-requests",
    "/personal/notifications",
  ],
  // Assistant Commercial Manager has EQUAL access to Commercial Manager.
  "Assistant Commercial Manager": [
    "/",
    "/connect/chat",
    "/connect/document-movement",
    "/trips/assign-drivers",
    "/trips/assign",
    "/trips/current",
    "/trips/completed",
    "/trips/history",
    "/insights/trip-planner",
    "/resources/customers",
    "/resources/facilities",
    "/resources/drivers",
    "/resources/fleet",
    "/attendance/mark",
    "/attendance/drivers",
    "/attendance/leave-requests",
    "/attendance/edit-approvals",
    "/attendance/report",
    "/admin/default-batta",
    "/personal/edit-delete-requests",
    "/personal/notifications",
  ],
  Accounts: [
    "/",
    "/finance/documents",
    "/finance/customer-detention",
    "/connect/chat",
    "/connect/document-movement",
    "/trips/verification",
    "/trips/history",
    "/trips/flagged",
    "/trips/audit-verified",
    "/resources/customers",
    "/finance/driver-compensation",
    "/finance/emi-tracking",
    "/maintenance/compliance",
    "/attendance/mark",
    "/attendance/leave-requests",
    "/attendance/payment-requests",
    "/attendance/maintenance-approvals",
    // In-trip repairs moved here from Maintenance Approvals (2026-12-09).
    "/maintenance/in-trip",
    "/admin/sac-codes",
    "/trips/pending-audit",
    "/personal/edit-delete-requests",
    "/personal/notifications",
  ],
  Maintenance: [
    "/",
    "/connect/chat",
    "/connect/document-movement",
    "/maintenance/tyre-management",
    "/maintenance/tyre-inventory",
    "/maintenance/tyre-archive",
    "/maintenance/retread-queue",
    "/maintenance/discarded-tyres",
    "/maintenance/trucks",            // old address: redirects to /maintenance/history
    "/maintenance/assign",
    "/maintenance/active",
    "/maintenance/resolved",
    "/maintenance/in-trip",
    "/maintenance/history",
    "/maintenance/requests",
    "/maintenance/fuel-history",
    "/admin/adblue",
    "/admin/maintenance",
    "/resources/vendors",
    "/attendance/mark",
    "/attendance/leave-requests",
    "/personal/edit-delete-requests",
    "/personal/notifications",
  ],
  "Yard Supervisor": [
    "/",
    "/connect/chat",
    "/connect/document-movement",
    "/trips/sheet-collection",
    "/attendance/mark",
    "/attendance/leave-requests",
    "/trips/pending-audit",
    "/personal/edit-delete-requests",
    "/personal/notifications",
  ],
  "Trip Sheet Register": [
    "/",
    "/connect/chat",
    "/connect/document-movement",
    "/trips/reconciliation",
    "/trips/flagged",
    "/trips/audit-verified",
    "/maintenance/fuel-history",
    "/admin/adblue",
    "/attendance/mark",
    "/attendance/leave-requests",
    "/trips/pending-audit",
    "/maintenance/requests",
    "/personal/edit-delete-requests",
    "/personal/notifications",
  ],
  // Auditor gets a bare dashboard + chat + their own Driver / Vehicle Record.
  Auditor: [
    "/",
    "/connect/chat",
    "/resources/driver-record",
    "/resources/vehicle-record",
    "/personal/edit-delete-requests",
    "/personal/notifications",
  ],
};

// Yard Coordinator = Yard Supervisor + Maintenance (lib/roles.ts): both roles' pages.
for (const [role, inner] of Object.entries(ROLE_INCLUDES)) {
  const hrefs = inner.flatMap((r) => { const h = ROLE_HREFS[r]; return Array.isArray(h) ? h : []; });
  ROLE_HREFS[role] = [...new Set(hrefs)];
}

/** Can this role open the page at `href`? (query string ignored) */
export function canOpenPage(role: string | null | undefined, href: string): boolean {
  const allowed = ROLE_HREFS[role ?? ""];
  if (allowed === "all") return true;
  return !!allowed && allowed.includes(href.split("?")[0]);
}

export function getFilteredSections(role: string): NavSection[] {
  const allowed = ROLE_HREFS[role] ?? ["/"];
  if (allowed === "all") return sidebarSections;

  return sidebarSections
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => allowed.includes(item.href)),
    }))
    .filter((section) => section.items.length > 0);
}


// Strips one trailing slash, but never reduces "/" itself to "" — used to
// compare a route href against usePathname() under next.config.ts's
// trailingSlash: true (see isActive below).

export const ATTENDANCE_LOCK_HREFS = ["/attendance/mark", "/connect/chat"];

/**
 * The pages this person can open, grouped as in the Sidebar. While the
 * attendance lock is on, only Mark Attendance and Chat.
 */
export function visibleSections(role: string | undefined, locked = false): NavSection[] {
  if (locked) {
    return sidebarSections
      .map((section) => ({ ...section, items: section.items.filter((item) => ATTENDANCE_LOCK_HREFS.includes(item.href)) }))
      .filter((section) => section.items.length > 0);
  }
  return getFilteredSections(role ?? "Trip Sheet Register");
}
