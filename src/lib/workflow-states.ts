/**
 * Central workflow state machines. Every status change in the system goes through
 * `assertTransition()` (server/workflow.ts), so no record can jump to an invalid status.
 * Client-safe: also used to decide which action buttons to show.
 */

export const ORDER_FLOW = {
  NEW: ["PENDING_VALIDATION", "ACCEPTED", "REQUIRES_CLARIFICATION", "CANCELLED", "ON_HOLD"],
  PENDING_VALIDATION: ["ACCEPTED", "REQUIRES_CLARIFICATION", "CANCELLED", "ON_HOLD"],
  REQUIRES_CLARIFICATION: ["PENDING_VALIDATION", "CANCELLED"],
  ON_HOLD: ["PENDING_VALIDATION", "ACCEPTED", "CANCELLED"],
  ACCEPTED: ["SCHEDULED", "ON_HOLD", "CANCELLED"],
  SCHEDULED: ["IN_PROGRESS", "ACCEPTED", "ON_HOLD", "CANCELLED"], // ACCEPTED = appointment cancelled → needs rebooking
  IN_PROGRESS: ["COMPLETED", "SCHEDULED"],
  COMPLETED: [],
  CANCELLED: [],
} as const;

export const APPOINTMENT_FLOW = {
  BOOKED: ["CONFIRMED", "REMINDER_SENT", "CHECKED_IN", "CANCELLED", "NO_SHOW", "RESCHEDULED", "ON_HOLD"],
  CONFIRMED: ["REMINDER_SENT", "CHECKED_IN", "CANCELLED", "NO_SHOW", "RESCHEDULED", "ON_HOLD"],
  REMINDER_SENT: ["CONFIRMED", "CHECKED_IN", "CANCELLED", "NO_SHOW", "RESCHEDULED", "ON_HOLD"],
  ON_HOLD: ["BOOKED", "CANCELLED", "RESCHEDULED"],
  CHECKED_IN: ["WAITING", "IN_PREPARATION", "CANCELLED", "RESCHEDULED"],
  WAITING: ["IN_PREPARATION", "READY_FOR_SCAN", "CANCELLED", "RESCHEDULED"],
  IN_PREPARATION: ["READY_FOR_SCAN", "WAITING", "CANCELLED", "RESCHEDULED"],
  READY_FOR_SCAN: ["IN_PROGRESS", "WAITING", "CANCELLED", "RESCHEDULED"],
  IN_PROGRESS: ["SCAN_COMPLETED"],
  SCAN_COMPLETED: [],
  CANCELLED: [],
  NO_SHOW: ["RESCHEDULED"],
  RESCHEDULED: [],
} as const;

export const STUDY_FLOW = {
  IN_PROGRESS: ["COMPLETED", "CANCELLED"],
  COMPLETED: ["IMAGES_AVAILABLE"],
  IMAGES_AVAILABLE: ["REPORTING"],
  REPORTING: ["REPORTED", "IMAGES_AVAILABLE"],
  REPORTED: ["CLOSED"],
  CLOSED: [],
  CANCELLED: [],
} as const;

export const TASK_FLOW = {
  UNASSIGNED: ["ASSIGNED", "CANCELLED"],
  ASSIGNED: ["IN_PROGRESS", "UNASSIGNED", "ASSIGNED", "CANCELLED"],
  IN_PROGRESS: ["PENDING_VERIFICATION", "COMPLETED", "UNASSIGNED", "ASSIGNED"],
  PENDING_VERIFICATION: ["COMPLETED", "IN_PROGRESS"],
  COMPLETED: [],
  CANCELLED: [],
} as const;

/** Draft → In Progress → Pending Verification → Verified → Signed → Finalized → Published.
 *  When the verification stage is disabled (setting `reporting.require_verification`), IN_PROGRESS → SIGNED is allowed. */
export const REPORT_FLOW = {
  DRAFT: ["IN_PROGRESS", "PENDING_VERIFICATION", "SIGNED"],
  IN_PROGRESS: ["PENDING_VERIFICATION", "SIGNED"],
  PENDING_VERIFICATION: ["VERIFIED", "IN_PROGRESS"],
  VERIFIED: ["SIGNED"],
  SIGNED: ["FINALIZED"],
  FINALIZED: ["PUBLISHED"],
  PUBLISHED: [],
} as const;

export const CRITICAL_FLOW = {
  OPEN: ["NOTIFIED", "ESCALATED"],
  NOTIFIED: ["ACKNOWLEDGED", "ESCALATED"],
  ESCALATED: ["NOTIFIED", "ACKNOWLEDGED", "ESCALATED"],
  ACKNOWLEDGED: ["RESOLVED"],
  RESOLVED: [],
} as const;

export const PEER_CASE_FLOW = {
  SELECTED: ["ASSIGNED", "CANCELLED"],
  ASSIGNED: ["IN_REVIEW", "SELECTED", "ASSIGNED", "CANCELLED"],
  IN_REVIEW: ["COMPLETED", "SELECTED", "ASSIGNED"],
  COMPLETED: ["ESCALATED", "CLOSED"],
  ESCALATED: ["ADJUDICATED"],
  ADJUDICATED: ["CLOSED"],
  CLOSED: [],
  CANCELLED: [],
} as const;

export const DISCREPANCY_FLOW = {
  OPEN: ["UNDER_ADJUDICATION", "CLOSED"],
  UNDER_ADJUDICATION: ["UPHELD", "NOT_UPHELD"],
  UPHELD: ["CLOSED"],
  NOT_UPHELD: ["CLOSED"],
  CLOSED: [],
} as const;

export const AUDIT_FLOW = {
  PLANNED: ["IN_PROGRESS", "CANCELLED"],
  IN_PROGRESS: ["COMPLETED", "CANCELLED"],
  COMPLETED: ["CLOSED", "IN_PROGRESS"],
  CLOSED: [],
  CANCELLED: [],
} as const;

export const CAPA_FLOW = {
  IDENTIFIED: ["RISK_ASSESSED"],
  RISK_ASSESSED: ["ACTION_ASSIGNED"],
  ACTION_ASSIGNED: ["IMPLEMENTATION"],
  IMPLEMENTATION: ["VERIFICATION"],
  VERIFICATION: ["CLOSED", "IMPLEMENTATION"], // failed verification goes back
  CLOSED: ["IMPLEMENTATION"], // reopened
} as const;

export const INCIDENT_FLOW = {
  REPORTED: ["INVESTIGATING", "ESCALATED", "CLOSED"],
  INVESTIGATING: ["ESCALATED", "RESOLVED"],
  ESCALATED: ["INVESTIGATING", "RESOLVED"],
  RESOLVED: ["CLOSED", "INVESTIGATING"],
  CLOSED: [],
} as const;

export const FLOWS = {
  order: ORDER_FLOW,
  appointment: APPOINTMENT_FLOW,
  study: STUDY_FLOW,
  reporting_task: TASK_FLOW,
  report: REPORT_FLOW,
  critical_finding: CRITICAL_FLOW,
  peer_case: PEER_CASE_FLOW,
  discrepancy: DISCREPANCY_FLOW,
  qa_audit: AUDIT_FLOW,
  capa: CAPA_FLOW,
  incident: INCIDENT_FLOW,
} as const;
export type FlowName = keyof typeof FLOWS;

export function canTransition(flow: FlowName, from: string, to: string): boolean {
  const map = FLOWS[flow] as Record<string, readonly string[]>;
  return (map[from] ?? []).includes(to);
}

/** The 20-step patient journey shown on the workflow map and case timeline. */
export const JOURNEY = [
  "Patient registered", "Order created", "Order validated", "Appointment scheduled",
  "Room, modality & staff allocated", "Patient checked in", "Patient preparation", "Investigation in progress",
  "Investigation completed", "Images available", "Reporting task created", "Radiologist claims case",
  "Report drafted", "Report verified / signed", "Report published", "Peer-review eligibility check",
  "Peer review assigned", "Review completed", "QA monitoring", "Case closed",
] as const;

export const label = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/_/g, " ").replace(/^\w/, (m) => m.toUpperCase());
