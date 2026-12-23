export type AttendanceStatus = "Present" | "Absent" | "On Leave" | "Not Marked" | "On Trip" | "On Halt" | "Leave" | "On Workshop";

export type AttendanceSource = "Web" | "App";

export type DriverAttendanceRecord = {
  id: string;
  driverId: string;
  date: string;
  status: AttendanceStatus;
  checkInTime: string | null;
  markedAt: string | null;
  /** The vehicle type picked for this day — sets its Cleaner Batta Fee. */
  containerSpecification?: string | null;
  /** The advance entered when marking the day On Workshop. */
  workshopAdvance?: number | null;
  /** The selfie the driver sent from the app that day ("Proof"), if any. */
  proof?: DriverAttendanceProof | null;
};

export type DriverAttendanceProof = {
  takenAt: string | null;
  latitude: number | null;
  longitude: number | null;
  accuracyM: number | null;
};

export type StaffAttendanceRecord = {
  id: string;
  staffId: string;
  /** Snapshot of the staff member's name taken when this record was created —
   * stays populated even if that staff member is later deleted (staffId then
   * comes back as "", since the backend column goes NULL). Prefer this over
   * looking the name up by staffId when it's available. */
  staffName?: string | null;
  date: string;
  status: AttendanceStatus;
  checkInTime: string | null;
  checkOutTime: string | null;
  autoClosed?: boolean;
  markedAt: string | null;
  source: AttendanceSource;
  adminOverride: boolean;
  /** Only populated when fetched with includeLastActive, and only for an
   * open shift — their real last logged activity (see backend's
   * activity_tracker.last_activity_at), shown as a staleness cue next to
   * the Close Shift button, not a claim they're still actively working. */
  lastActiveAt?: string | null;
  /** Who closed this shift — "self" is final; "admin"/"auto" are guesses on
   * the person's behalf and can be resumed (see attendanceApi.resumeShift). */
  closedBy?: "self" | "admin" | "auto" | null;
};

export type DriverAttendanceRemark = {
  id: string;
  driverId: string;
  date: string;
  remark: string;
  isLateEntry: boolean;
  createdAt: string | null;
};

export type AttendanceSummaryRow = {
  id: string;
  code: string;
  name: string;
  present: number;
  absent: number;
  onLeave: number;
  onTrip: number;
  onHalt: number;
  leave: number;
  onWorkshop: number;
  notMarked: number;
  totalDays: number;
  /** First day their attendance counts; days before show "Not joined". */
  attendanceFrom?: string;
};

export type StaffSelfSummary = {
  present: number;
  absent: number;
  onLeave: number;
  notMarked: number;
  holidays: number;
  daysElapsed: number;
  workingDays: number;
  percentage: number;
};

export type Holiday = {
  id: string;
  date: string;        // YYYY-MM-DD
  name: string;
  type: "Government" | "Company";
  createdAt: string | null;
};
