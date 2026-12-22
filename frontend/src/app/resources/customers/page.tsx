"use client";

import { useEffect, useMemo, useState } from "react";
import { RiAddLine as Plus, RiPencilLine as Pencil, RiDeleteBinLine as Trash2, RiBuilding2Line as Building2, RiHistoryLine as History } from "@remixicon/react";
import { CustomerTable } from "@/components/customers/CustomerTable";
import { CustomerFormDialog, DRAFT_KEY as CUSTOMER_DRAFT_KEY } from "@/components/customers/CustomerFormDialog";
import { CustomerPricingTable } from "@/components/customers/CustomerPricingTable";
import { CustomerPricingFormDialog, DRAFT_KEY as PRICING_DRAFT_KEY } from "@/components/customers/CustomerPricingFormDialog";
import { CustomerDestinationTable } from "@/components/customers/CustomerDestinationTable";
import { CustomerDestinationFormDialog, DRAFT_KEY as DESTINATION_DRAFT_KEY } from "@/components/customers/CustomerDestinationFormDialog";
import { TablePagination } from "@/components/ui/TablePagination";
import { clearFormDraft } from "@/hooks/useFormDraft";
import { customersApi, editApprovalsApi } from "@/lib/api";
import { CustomerEditHistoryDialog } from "@/components/customers/CustomerEditHistoryDialog";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/lib/utils";
import type { Customer } from "@/types/customer";
import type { CustomerPricing } from "@/types/customer-pricing";
import type { CustomerDestination } from "@/types/customer-destination";
import type { FinalCustomerPricing } from "@/types/final-customer-pricing";
import type { EditApprovalRequest, EditApprovalAction } from "@/types/edit-approval";
import { confirmDelete, showSuccess, showError } from "@/lib/feedback";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { PillSearch } from "@/components/ui/PillSearch";
import { useAuth } from "@/context/AuthContext";

import { EmptyState } from "@/components/ui/EmptyState";
import dynamic from "next/dynamic";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const FinalCustomerPricingFormDialog = dynamic(() => import("@/components/customers/FinalCustomerPricingFormDialog").then((m) => m.FinalCustomerPricingFormDialog));
const EditRequestDialog = dynamic(() => import("@/components/attendance/EditRequestDialog").then((m) => m.EditRequestDialog));
const TABS = [
  { id: "list", label: "Customer List" },
  { id: "destinations", label: "Our Customer Destinations" },
  { id: "pricing", label: "Our Customer Pricing" },
  { id: "finalPricing", label: "Final Customer Pricing (For Accounts)" },
] as const;

type TabId = (typeof TABS)[number]["id"];

const PAGE_SIZE = 10;


export default function CustomersPage() {
  const { user: authUser } = useAuth();
  const isAdmin = authUser?.softwareDesignation === "Admin";
  const { user } = useAuth();
  // Every role except Admin must file an edit request to change customer records.
  const isGated = user?.softwareDesignation !== "Admin";
  const canSeeFinalPricing =
    user?.softwareDesignation === "Admin" || user?.softwareDesignation === "Accounts";

  const [activeTab, setActiveTab] = useState<TabId>("list");
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [listPage, setListPage] = useState(1);             // Customer List pagination
  const [destinationsPage, setDestinationsPage] = useState(1);
  const [pricingPage, setPricingPage] = useState(1);
  const [finalPricingPage, setFinalPricingPage] = useState(1);

  // Edit History: every change across every customer (CustomerEditHistoryDialog fetches it on open).
  const [editHistoryOpen, setEditHistoryOpen] = useState(false);
  function openEditHistory() {
    setEditHistoryOpen(true);
  }

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerDialogOpen, setCustomerDialogOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);

  // Edit approval state (non-Admin roles)
  const [activeApprovals, setActiveApprovals] = useState<EditApprovalRequest[]>([]);
  const [editRequestOpen, setEditRequestOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ type: EditApprovalAction; resourceId: string; resourceName: string } | null>(null);

  const [pricing, setPricing] = useState<CustomerPricing[]>([]);
  const [loadingPricing, setLoadingPricing] = useState(false);
  const [pricingDialogOpen, setPricingDialogOpen] = useState(false);
  const [editingPricing, setEditingPricing] = useState<CustomerPricing | null>(null);

  const [destinations, setDestinations] = useState<CustomerDestination[]>([]);
  const [loadingDestinations, setLoadingDestinations] = useState(false);
  const [destinationDialogOpen, setDestinationDialogOpen] = useState(false);
  const [editingDestination, setEditingDestination] = useState<CustomerDestination | null>(null);

  const [finalPricing, setFinalPricing] = useState<FinalCustomerPricing[]>([]);
  const [loadingFinalPricing, setLoadingFinalPricing] = useState(false);
  const [finalPricingDialogOpen, setFinalPricingDialogOpen] = useState(false);
  const [editingFinalPricing, setEditingFinalPricing] = useState<FinalCustomerPricing | null>(null);

  const filteredCustomers = customers.filter(c =>
    !searchQuery ||
    c.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
    c.gstin?.toLowerCase().includes(searchQuery.toLowerCase())
  );

  // Pagination for the Customer List tab — 10 per page, matching the trip
  // reconciliation/verification screens. Client-side slice: the full list is
  // already fetched, so this only limits how many rows render at once.
  const listTotalPages = Math.max(1, Math.ceil(filteredCustomers.length / PAGE_SIZE));
  const listSafePage = Math.min(listPage, listTotalPages);
  const paginatedCustomers = useMemo(
    () => filteredCustomers.slice((listSafePage - 1) * PAGE_SIZE, listSafePage * PAGE_SIZE),
    [filteredCustomers, listSafePage],
  );

  // Jump every tab back to its first page whenever the search narrows a list,
  // so the user isn't stranded on a now-empty page.
  useEffect(() => {
    setListPage(1);
    setDestinationsPage(1);
    setPricingPage(1);
    setFinalPricingPage(1);
  }, [searchQuery]);

  const filteredPricing = pricing.filter(p => {
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    const c = customers.find(cust => cust.id === p.customerId);
    const d = p.customerDestinationId ? destinations.find(x => x.id === p.customerDestinationId) : undefined;
    return (
      (c?.name.toLowerCase().includes(q)) ||
      p.customerDestination?.toLowerCase().includes(q) ||
      // Container type / cargo type come from the linked destination (shown as columns too).
      [d?.containerType, d?.cargoClassification].some((v) => v?.toLowerCase().includes(q))
    );
  });

  const filteredFinalPricing = finalPricing.filter(fp => {
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    const c = customers.find(cust => cust.id === fp.customerId);
    const d = fp.customerDestinationId ? destinations.find(x => x.id === fp.customerDestinationId) : undefined;
    return (
      (c?.name.toLowerCase().includes(q)) ||
      fp.customerDestination?.toLowerCase().includes(q) ||
      [d?.containerType, d?.cargoClassification].some((v) => v?.toLowerCase().includes(q))
    );
  });

  const filteredDestinations = destinations.filter(d => {
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    const c = customers.find(cust => cust.id === d.customerId);
    return (
      (c?.name.toLowerCase().includes(q)) ||
      d.destinationName?.toLowerCase().includes(q) ||
      d.destinationState?.toLowerCase().includes(q) ||
      d.cargoClassification?.toLowerCase().includes(q) ||
      d.containerType?.toLowerCase().includes(q)
    );
  });

  // Pagination slices for the remaining three tabs — same 10-per-page, client-side.
  const destinationsTotalPages = Math.max(1, Math.ceil(filteredDestinations.length / PAGE_SIZE));
  const destinationsSafePage = Math.min(destinationsPage, destinationsTotalPages);
  const paginatedDestinations = useMemo(
    () => filteredDestinations.slice((destinationsSafePage - 1) * PAGE_SIZE, destinationsSafePage * PAGE_SIZE),
    [filteredDestinations, destinationsSafePage],
  );

  const pricingTotalPages = Math.max(1, Math.ceil(filteredPricing.length / PAGE_SIZE));
  const pricingSafePage = Math.min(pricingPage, pricingTotalPages);
  const paginatedPricing = useMemo(
    () => filteredPricing.slice((pricingSafePage - 1) * PAGE_SIZE, pricingSafePage * PAGE_SIZE),
    [filteredPricing, pricingSafePage],
  );

  const finalPricingTotalPages = Math.max(1, Math.ceil(filteredFinalPricing.length / PAGE_SIZE));
  const finalPricingSafePage = Math.min(finalPricingPage, finalPricingTotalPages);
  const paginatedFinalPricing = useMemo(
    () => filteredFinalPricing.slice((finalPricingSafePage - 1) * PAGE_SIZE, finalPricingSafePage * PAGE_SIZE),
    [filteredFinalPricing, finalPricingSafePage],
  );

  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
        customersApi.list().then(setCustomers).catch(() => {}).finally(() => setLoading(false));
      }, [refreshKey]);
      useAutoRefresh(() => setRefreshKey(k => k + 1), 5000);

  useWebSocketEvent("customer_updated", () => setRefreshKey(k => k + 1));

  // Load and refresh active edit approvals for non-Admin roles
  useEffect(() => {
    if (!isGated) return;
    editApprovalsApi.getMyActive().then(setActiveApprovals).catch(() => {});
  }, [isGated]);
  useWebSocketEvent("edit_approval_updated", () => {
    if (!isGated) return;
    editApprovalsApi.getMyActive().then(setActiveApprovals).catch(() => {});
  });

  function hasActiveApproval(resourceId: string, action: EditApprovalAction): boolean {
    return activeApprovals.some((a) =>
      a.resourceType === "Customer" &&
      String(a.resourceId) === resourceId &&
      a.action === action &&
      a.expiresAt != null &&
      new Date(a.expiresAt.endsWith("Z") ? a.expiresAt : a.expiresAt + "Z") > new Date()
    );
  }

  // Load pricing and destinations lazily when tab is opened.
  // Destinations are also loaded on the pricing tab because the pricing form
  // needs them to populate the destination dropdown.
  useEffect(() => {
    // Each tab needs its data across all customers (the lists are aggregated), so
    // each is one bulk request instead of one request per customer. Rows are
    // re-grouped in the customer list's order, same as the per-customer fetch was.
    const order = new Map(customers.map((c, i) => [c.id, i]));
    const byCustomer = <T extends { customerId: string }>(rows: T[]) =>
      rows
        .filter((r) => order.has(r.customerId))
        .sort((a, b) => order.get(a.customerId)! - order.get(b.customerId)!);

    if (activeTab === "pricing" && customers.length > 0 && pricing.length === 0) {
      setLoadingPricing(true);
      customersApi.listAllPricing()
        .then((rows) => setPricing(byCustomer(rows)))
        .catch(() => {}).finally(() => setLoadingPricing(false));
    }
    if ((activeTab === "destinations" || activeTab === "pricing" || activeTab === "finalPricing") && customers.length > 0 && destinations.length === 0) {
      setLoadingDestinations(true);
      customersApi.listAllDestinations()
        .then((rows) => setDestinations(byCustomer(rows)))
        .catch(() => {}).finally(() => setLoadingDestinations(false));
    }
    if (activeTab === "finalPricing" && customers.length > 0 && finalPricing.length === 0) {
      setLoadingFinalPricing(true);
      customersApi.listAllFinalPricing()
        .then((rows) => setFinalPricing(byCustomer(rows)))
        .catch(() => {}).finally(() => setLoadingFinalPricing(false));
    }
  }, [activeTab, customers, pricing.length, destinations.length, finalPricing.length]);

  function handleAddCustomer() {
    setEditingCustomer(null);
    setCustomerDialogOpen(true);
  }

  function handleEditCustomer(customer: Customer) {
    if (isGated && !hasActiveApproval(customer.id, "Edit")) {
      setPendingAction({ type: "Edit", resourceId: customer.id, resourceName: customer.name });
      setEditRequestOpen(true);
      return;
    }
    setEditingCustomer(customer);
    setCustomerDialogOpen(true);
  }

  async function handleDeleteCustomer(id: string) {
    const customer = customers.find((c) => c.id === id);
    if (isGated && !hasActiveApproval(id, "Delete")) {
      setPendingAction({ type: "Delete", resourceId: id, resourceName: customer?.name ?? id });
      setEditRequestOpen(true);
      return;
    }
    const result = await confirmDelete("customer");
    if (!result.isConfirmed) return;
    try {
      await customersApi.delete(id);
      setCustomers((prev) => prev.filter((customer) => customer.id !== id));
      showSuccess("Customer deleted successfully.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to delete customer.");
    }
  }

  async function handleEditRequestSubmit(reason: string) {
    if (!pendingAction) return;
    try {
      await editApprovalsApi.create({
        resourceType: "Customer",
        resourceId: parseInt(pendingAction.resourceId),
        resourceName: pendingAction.resourceName,
        action: pendingAction.type,
        reason,
      });
      showSuccess("Edit request has been sent.");
      setEditRequestOpen(false);
      setPendingAction(null);
    } catch (err) {
      showError(err instanceof Error ? err.message : "Failed to send edit request.");
    }
  }

  async function handleSaveCustomer(customer: Customer) {
    try {
      const exists = customers.some((existing) => existing.id === customer.id);
      if (exists) {
        const updated = await customersApi.update(customer.id, customer);
        setCustomers((prev) => prev.map((existing) => (existing.id === customer.id ? updated : existing)));
        showSuccess("Customer updated successfully.");
      } else {
        const created = await customersApi.create(customer);
        setCustomers((prev) => [...prev, created]);
        clearFormDraft(CUSTOMER_DRAFT_KEY);
        showSuccess("Customer created successfully.");
      }
      setCustomerDialogOpen(false);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save customer.");
    }
  }

  function handleAddPricing() {
    setEditingPricing(null);
    setPricingDialogOpen(true);
  }

  function handleEditPricing(entry: CustomerPricing) {
    setEditingPricing(entry);
    setPricingDialogOpen(true);
  }

  async function handleDeletePricing(pricingId: string) {
    const result = await confirmDelete("pricing entry");
    if (!result.isConfirmed) return;
    const entry = pricing.find((p) => p.id === pricingId);
    if (!entry) return;
    try {
      await customersApi.deletePricing(entry.customerId, pricingId);
      setPricing((prev) => prev.filter((p) => p.id !== pricingId));
      showSuccess("Pricing entry deleted successfully.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to delete pricing entry.");
    }
  }

  async function handleSavePricing(entry: CustomerPricing) {
    try {
      const exists = pricing.some((existing) => existing.id === entry.id);
      if (exists) {
        const updated = await customersApi.updatePricing(entry.customerId, entry.id, entry);
        setPricing((prev) => prev.map((existing) => (existing.id === entry.id ? updated : existing)));
        showSuccess("Pricing entry updated successfully.");
      } else {
        const created = await customersApi.createPricing(entry.customerId, entry);
        setPricing((prev) => [...prev, created]);
        clearFormDraft(PRICING_DRAFT_KEY);
        showSuccess("Pricing entry created successfully.");
      }
      setPricingDialogOpen(false);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save pricing entry.");
    }
  }

  function handleAddDestination() {
    setEditingDestination(null);
    setDestinationDialogOpen(true);
  }

  function handleEditDestination(entry: CustomerDestination) {
    setEditingDestination(entry);
    setDestinationDialogOpen(true);
  }

  async function handleDeleteDestination(destId: string) {
    const result = await confirmDelete("destination");
    if (!result.isConfirmed) return;
    const entry = destinations.find((d) => d.id === destId);
    if (!entry) return;
    try {
      await customersApi.deleteDestination(entry.customerId, destId);
      setDestinations((prev) => prev.filter((d) => d.id !== destId));
      showSuccess("Destination deleted successfully.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to delete destination.");
    }
  }

  async function handleSaveDestination(entry: CustomerDestination) {
    try {
      const exists = destinations.some((existing) => existing.id === entry.id);
      if (exists) {
        const updated = await customersApi.updateDestination(entry.customerId, entry.id, entry);
        setDestinations((prev) => prev.map((existing) => (existing.id === entry.id ? updated : existing)));
        showSuccess("Destination updated successfully.");
      } else {
        const created = await customersApi.createDestination(entry.customerId, entry);
        setDestinations((prev) => [...prev, created]);
        clearFormDraft(DESTINATION_DRAFT_KEY);
        showSuccess("Destination created successfully.");
      }
      setDestinationDialogOpen(false);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save destination.");
    }
  }

  async function handleSaveFinalPricing(customerId: string, data: { customerDestinationId: string; customerDestination: string; actualHireAmount: string | null; accountsHireAmount: string | null }) {
    try {
      if (editingFinalPricing) {
        // Route is locked once linked — only the amounts can change on a
        // normal edit. customerDestinationId is still forwarded because a
        // legacy unlinked row (see the dialog's "Confirm Route" flow) needs
        // this same call to actually persist the route it was just resolved
        // to; for an already-linked row it's just the same value again.
        const updated = await customersApi.updateFinalPricing(editingFinalPricing.customerId, editingFinalPricing.id, {
          actualHireAmount: data.actualHireAmount,
          accountsHireAmount: data.accountsHireAmount,
          clientVersion: editingFinalPricing.version,
          customerDestinationId: data.customerDestinationId,
        });
        setFinalPricing((prev) => prev.map((fp) => (fp.id === editingFinalPricing.id ? updated : fp)));
        showSuccess("Final pricing updated successfully.");
      } else {
        const created = await customersApi.createFinalPricing(customerId, data);
        setFinalPricing((prev) => [...prev, created]);
        showSuccess("Final pricing added successfully.");
      }
      setFinalPricingDialogOpen(false);
      setEditingFinalPricing(null);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save final pricing.");
    }
  }

  async function handleDeleteFinalPricing(id: string) {
    const entry = finalPricing.find((fp) => fp.id === id);
    if (!entry) return;
    const result = await confirmDelete("final pricing entry");
    if (!result.isConfirmed) return;
    try {
      await customersApi.deleteFinalPricing(entry.customerId, id);
      setFinalPricing((prev) => prev.filter((fp) => fp.id !== id));
      showSuccess("Final pricing deleted successfully.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to delete final pricing.");
    }
  }

  if (loading) return <PageSkeleton hasButton hasSearch columns={5} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-teal-border bg-teal-surface text-teal-text shadow-sm">
          <Building2 className="h-5 w-5" />
        </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Our Customers</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Manage customer records, pricing, and destinations</p>
          </div>
        </div>
        <div className="flex items-center gap-4">
          {isAdmin && (
<button
            type="button"
            onClick={openEditHistory}
            className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
          >
            <History className="h-4 w-4" />
            Edit History
          </button>
)}
          <div className="flex flex-col items-end rounded-xl border border-separator-border bg-background-primary-default px-4 py-3 shadow-sm">
            <p className="text-caption-1-semibold text-text-secondary">
              {activeTab === "list" ? "Total Customers" : activeTab === "destinations" ? "Total Destinations" : activeTab === "pricing" ? "Total Pricing Rules" : "Final Pricing Entries"}
            </p>
            <p className="text-title-1-semibold text-accent-text">
              {activeTab === "list" ? customers.length : activeTab === "destinations" ? destinations.length : activeTab === "pricing" ? pricing.length : finalPricing.length}
            </p>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 border-b border-separator-border">
        {TABS.filter((tab) => tab.id !== "finalPricing" || canSeeFinalPricing).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={cn(
              "border-b-2 px-4 py-2 text-body-medium transition-colors",
              activeTab === tab.id
                ? "border-accent-solid text-accent-text"
                : "border-transparent text-text-secondary hover:text-text-primary"
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === "list" && (
        <div className="animate-stagger flex flex-col gap-6">
          {/* Toolbar: search on the left, View + Add on the right */}
          <div className="flex flex-wrap items-center gap-3">
            <PillSearch placeholder="Search customers..." value={searchQuery} onChange={setSearchQuery} />
            <div className="ml-auto flex flex-wrap items-center gap-3">
            {/* Summary + a sheet per customer type, Destinations, Pricing (+ Final Pricing for Admin/Accounts), 12 months' trips (+ its PDF). */}
            <ReportViewButton
              path="/exports/resource-report"
              filename="Our_Customers.xlsx"
              title={`Our Customers Report — last 12 months${searchQuery.trim() ? ` — "${searchQuery.trim()}"` : ""}`}
              params={{ kind: "customers", ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}) }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
            <button
              type="button"
              onClick={handleAddCustomer}
              className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
            >
              <Plus className="h-4 w-4" />
              Add Customer
            </button>
          </div>
          </div>

          <CustomerTable customers={paginatedCustomers} onEdit={handleEditCustomer} onDelete={handleDeleteCustomer} />

          <TablePagination
            page={listSafePage}
            totalPages={listTotalPages}
            pageSize={PAGE_SIZE}
            totalItems={filteredCustomers.length}
            onPageChange={setListPage}
            itemLabel="customers"
          />

          <CustomerFormDialog
            open={customerDialogOpen}
            onClose={() => setCustomerDialogOpen(false)}
            onSave={handleSaveCustomer}
            initialData={editingCustomer}
          />
        </div>
      )}

      {activeTab === "pricing" && loadingPricing && (
        <PageSkeleton hasButton hasSearch columns={5} />
      )}

      {activeTab === "pricing" && !loadingPricing && (
        <div className="animate-stagger flex flex-col gap-6">
          {/* Toolbar: search on the left, View + Add on the right */}
          <div className="flex flex-wrap items-center gap-3">
            <PillSearch placeholder="Search pricing..." value={searchQuery} onChange={setSearchQuery} />
            <div className="ml-auto flex flex-wrap items-center gap-3">
            {/* Summary + a sheet per customer type, Destinations, Pricing (+ Final Pricing for Admin/Accounts), 12 months' trips (+ its PDF). */}
            <ReportViewButton
              path="/exports/resource-report"
              filename="Our_Customers.xlsx"
              title={`Our Customers Report — last 12 months${searchQuery.trim() ? ` — "${searchQuery.trim()}"` : ""}`}
              params={{ kind: "customers", ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}) }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
            <button
              type="button"
              onClick={handleAddPricing}
              className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
            >
              <Plus className="h-4 w-4" />
              Add Pricing
            </button>
          </div>
          </div>

          <CustomerPricingTable
            pricing={paginatedPricing}
            customers={customers}
            destinations={destinations}
            onEdit={handleEditPricing}
            onDelete={handleDeletePricing}
          />

          <TablePagination
            page={pricingSafePage}
            totalPages={pricingTotalPages}
            pageSize={PAGE_SIZE}
            totalItems={filteredPricing.length}
            onPageChange={setPricingPage}
            itemLabel="pricing rows"
          />

          <CustomerPricingFormDialog
            open={pricingDialogOpen}
            onClose={() => setPricingDialogOpen(false)}
            onSave={handleSavePricing}
            initialData={editingPricing}
            customers={customers}
            destinations={destinations}
            existingPricing={pricing}
          />
        </div>
      )}

      {activeTab === "destinations" && loadingDestinations && (
        <PageSkeleton hasButton hasSearch columns={5} />
      )}

      {activeTab === "destinations" && !loadingDestinations && (
        <div className="animate-stagger flex flex-col gap-6">
          {/* Toolbar: search on the left, View + Add on the right */}
          <div className="flex flex-wrap items-center gap-3">
            <PillSearch placeholder="Search destinations..." value={searchQuery} onChange={setSearchQuery} />
            <div className="ml-auto flex flex-wrap items-center gap-3">
            {/* Summary + a sheet per customer type, Destinations, Pricing (+ Final Pricing for Admin/Accounts), 12 months' trips (+ its PDF). */}
            <ReportViewButton
              path="/exports/resource-report"
              filename="Our_Customers.xlsx"
              title={`Our Customers Report — last 12 months${searchQuery.trim() ? ` — "${searchQuery.trim()}"` : ""}`}
              params={{ kind: "customers", ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}) }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
            <button
              type="button"
              onClick={handleAddDestination}
              className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
            >
              <Plus className="h-4 w-4" />
              Add Destination
            </button>
          </div>
          </div>

          <CustomerDestinationTable
            destinations={paginatedDestinations}
            customers={customers}
            onEdit={handleEditDestination}
            onDelete={handleDeleteDestination}
          />

          <TablePagination
            page={destinationsSafePage}
            totalPages={destinationsTotalPages}
            pageSize={PAGE_SIZE}
            totalItems={filteredDestinations.length}
            onPageChange={setDestinationsPage}
            itemLabel="destinations"
          />

          <CustomerDestinationFormDialog
            open={destinationDialogOpen}
            onClose={() => setDestinationDialogOpen(false)}
            onSave={handleSaveDestination}
            initialData={editingDestination}
            customers={customers}
            destinations={destinations}
          />
        </div>
      )}

      {activeTab === "finalPricing" && loadingFinalPricing && (
        <PageSkeleton hasButton hasSearch columns={4} />
      )}

      {activeTab === "finalPricing" && !loadingFinalPricing && (
        <div className="animate-stagger flex flex-col gap-6">
          <div className="flex flex-wrap items-center gap-3">
            <PillSearch placeholder="Search final pricing..." value={searchQuery} onChange={setSearchQuery} />
            <p className="text-sm text-text-secondary">
              Accounts-adjusted hire amounts used for Driver Batta calculation.
            </p>
            <div className="ml-auto flex flex-wrap items-center gap-3">
              {/* Summary + a sheet per customer type, Destinations, Pricing (+ Final Pricing for Admin/Accounts), 12 months' trips (+ its PDF). */}
            <ReportViewButton
              path="/exports/resource-report"
              filename="Our_Customers.xlsx"
              title={`Our Customers Report — last 12 months${searchQuery.trim() ? ` — "${searchQuery.trim()}"` : ""}`}
              params={{ kind: "customers", ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}) }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
              <button
                type="button"
                onClick={() => { setEditingFinalPricing(null); setFinalPricingDialogOpen(true); }}
                className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
              >
                <Plus className="h-4 w-4" />
                Add Final Pricing
              </button>
            </div>
          </div>

          {finalPricing.length === 0 ? (
            <EmptyState size="compact" illustration="no-data" title="No final pricing entries yet" description="Click &ldquo;Add Final Pricing&rdquo; to create one" />
          ) : filteredFinalPricing.length === 0 ? (
            <EmptyState size="compact" illustration="not-found" title="No final pricing matches this search" />
          ) : (
            <div className="overflow-auto max-h-[75vh] rounded-xl border border-separator-border bg-background-primary-default shadow-[0_8px_30px_rgba(0,0,0,0.06)]">
              <table className="w-full min-w-[1000px] text-left text-sm whitespace-nowrap">
                <thead className="sticky top-0 z-10">
                  <tr className="border-b border-separator-border bg-fill-1">
                    <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Customer Name</th>
                    <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Route</th>
                    <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Container Type</th>
                    <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Cargo Type</th>
                    <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Actual Hire Amount (₹)</th>
                    <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Hire Amount as per Accounts (₹)</th>
                    <th className="px-4 py-3 text-caption-1-semibold text-text-secondary">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-separator-border">
                  {paginatedFinalPricing.map((entry) => {
                    const customer = customers.find((c) => c.id === entry.customerId);
                    // Container type / cargo type come from the linked destination, like on Our Customer Pricing.
                    const dest = entry.customerDestinationId ? destinations.find((d) => d.id === entry.customerDestinationId) : undefined;
                    return (
                      <tr key={entry.id} className="hover:bg-fill-2">
                        <td className="px-4 py-3 font-medium text-text-primary">{customer?.name ?? "—"}</td>
                        <td className="px-4 py-3 text-text-secondary">{entry.customerDestination ?? "—"}</td>
                        <td className="px-4 py-3 text-text-secondary">{dest?.containerType || "—"}</td>
                        <td className="px-4 py-3 text-text-secondary">{dest?.cargoClassification || "—"}</td>
                        <td className="px-4 py-3 text-text-primary">
                          {entry.actualHireAmount ? `₹${parseFloat(entry.actualHireAmount).toLocaleString("en-IN")}` : "—"}
                        </td>
                        <td className="px-4 py-3 font-semibold text-accent-text">
                          {entry.accountsHireAmount ? `₹${parseFloat(entry.accountsHireAmount).toLocaleString("en-IN")}` : "—"}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => { setEditingFinalPricing(entry); setFinalPricingDialogOpen(true); }}
                              className="rounded p-1 text-accent-text hover:bg-accent-surface-strong"
                              title="Edit"
                            >
                              <Pencil className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteFinalPricing(entry.id)}
                              className="rounded p-1 text-danger-text hover:bg-danger-surface-strong"
                              title="Delete"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <TablePagination
            page={finalPricingSafePage}
            totalPages={finalPricingTotalPages}
            pageSize={PAGE_SIZE}
            totalItems={filteredFinalPricing.length}
            onPageChange={setFinalPricingPage}
            itemLabel="pricing rows"
          />

          <FinalCustomerPricingFormDialog
            open={finalPricingDialogOpen}
            onClose={() => { setFinalPricingDialogOpen(false); setEditingFinalPricing(null); }}
            onSave={handleSaveFinalPricing}
            initialData={editingFinalPricing}
            customers={customers}
          />
        </div>
      )}

      {/* Edit approval request dialog — shown when Staff clicks Edit/Delete without active approval */}
      {pendingAction && (
        <EditRequestDialog
          open={editRequestOpen}
          resourceType="Customer"
          resourceName={pendingAction.resourceName}
          action={pendingAction.type}
          onSubmit={handleEditRequestSubmit}
          onClose={() => { setEditRequestOpen(false); setPendingAction(null); }}
        />
      )}

      {/* Edit History — every change across every customer, with before → after. */}
      <CustomerEditHistoryDialog open={editHistoryOpen} onClose={() => setEditHistoryOpen(false)} />
    </div>
  );
}
