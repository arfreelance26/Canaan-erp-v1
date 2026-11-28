export type LeaveRequestStatus = "Pending" | "Approved" | "Rejected";

export type LeaveApplicantCategory = "Driver" | "Commercial Manager" | "Assistant Commercial Manager" | "Accounts" | "Maintenance" | "Trip Sheet Register" | "Yard Supervisor" | "Yard Coordinator" | "Auditor";

export type LeaveRequest = {
  id: string;
  category: LeaveApplicantCategory;
  applicantId: string;
  applicantName: string;
  applicantCode: string;
  fromDate: string;
  toDate: string;
  reason: string;
  status: LeaveRequestStatus;
  appliedAt: string;
  /** Set once an admin approves or rejects it (Leave Approvals). */
  decidedAt?: string | null;
  decidedByName?: string | null;
};
