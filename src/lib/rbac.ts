/**
 * Role and permission catalogue. This file is the seed source for the `roles`,
 * `permissions` and `role_permissions` tables; at runtime the database is
 * authoritative (admins can change the matrix in Settings → Roles & permissions).
 * Safe to import from client components (no secrets).
 */

export const ROLES = {
  ADMIN: "System Administrator",
  MA: "Medical Administrator",
  DEPT_HEAD: "Radiology Department Head",
  RADIOLOGIST: "Radiologist",
  SENIOR_RADIOLOGIST: "Senior Radiologist",
  REPORTING_COORDINATOR: "Reporting Coordinator",
  PEER_REVIEWER: "Peer Reviewer",
  QA_MANAGER: "QA Manager",
  QA_AUDITOR: "QA Auditor",
  TECHNICIAN: "Radiology Technician",
  FRONT_DESK: "Front Desk / Registration",
  MANAGEMENT: "Hospital Management",
} as const;
export type RoleId = keyof typeof ROLES;

export const PERMISSIONS = {
  // Medical administration
  "patient.read": ["ma", "View patient records"],
  "patient.write": ["ma", "Register and edit patients"],
  "patient.merge.request": ["ma", "Request a duplicate-patient merge"],
  "patient.merge.approve": ["ma", "Approve or reject patient merges"],
  "order.read": ["ma", "View imaging orders"],
  "order.write": ["ma", "Create and edit imaging orders"],
  "order.validate": ["ma", "Validate, reject or hold orders"],
  "schedule.read": ["ma", "View schedules and calendars"],
  "schedule.write": ["ma", "Book, reschedule and cancel appointments"],
  "schedule.override": ["ma", "Override overridable scheduling conflicts (justified + audited)"],
  "checkin.write": ["ma", "Check patients in and move them through preparation"],
  "resource.read": ["ma", "View rooms and equipment"],
  "resource.write": ["ma", "Manage rooms, equipment and resource blocks"],
  "roster.read": ["ma", "View doctor and technician rosters"],
  "roster.write": ["ma", "Manage rosters, leave, swaps and replacements"],
  "study.perform": ["ma", "Start and complete scans"],
  // Reporting
  "worklist.read": ["radiology", "View reporting worklists and studies"],
  "report.claim": ["radiology", "Claim unassigned reporting tasks"],
  "report.assign": ["radiology", "Allocate and reassign reporting work"],
  "report.write": ["radiology", "Draft and edit unsigned reports"],
  "report.verify": ["radiology", "Verify reports pending verification"],
  "report.sign": ["radiology", "Sign, finalize and publish reports"],
  "report.addendum": ["radiology", "Issue addenda and corrections to signed reports"],
  "critical.manage": ["radiology", "Record critical-finding communication and acknowledgement"],
  // Peer review
  "peer.read": ["peer", "View peer-review dashboard and anonymised statistics"],
  "peer.configure": ["peer", "Configure rules and run case sampling"],
  "peer.assign": ["peer", "Assign and reassign reviewers"],
  "peer.review": ["peer", "Complete assigned peer reviews"],
  "peer.adjudicate": ["peer", "Adjudicate escalated discrepancies"],
  "peer.individual": ["peer", "View radiologist-level peer-review results"],
  // QA
  "qa.read": ["qa", "View QA dashboards and KPIs"],
  "qa.audit.manage": ["qa", "Create, assign, close and cancel audits"],
  "qa.audit.perform": ["qa", "Record audit findings"],
  "capa.manage": ["qa", "Create, assign, verify and close CAPA"],
  "capa.work": ["qa", "Update CAPA assigned to me"],
  "incident.report": ["qa", "Report incidents"],
  "incident.manage": ["qa", "Investigate, escalate and close incidents"],
  "incident.sensitive": ["qa", "View sensitive clinical incident detail"],
  // Cross-cutting
  "analytics.read": ["analytics", "View analytics"],
  "analytics.export": ["analytics", "Export reports (CSV, Excel, PDF)"],
  "audit.read": ["admin", "View audit trails"],
  "admin.settings": ["admin", "Manage master data and configuration"],
  "admin.users": ["admin", "Manage users, roles and permissions"],
  "admin.jobs": ["admin", "Manage and manually trigger background jobs"],
  "admin.demo_reset": ["admin", "Reset and re-seed demo data"],
} as const;
export type Permission = keyof typeof PERMISSIONS;

const ALL = Object.keys(PERMISSIONS) as Permission[];
const MA_CORE: Permission[] = [
  "patient.read", "patient.write", "patient.merge.request", "order.read", "order.write", "order.validate",
  "schedule.read", "schedule.write", "schedule.override", "checkin.write", "resource.read", "resource.write",
  "roster.read", "roster.write", "incident.report", "analytics.read",
];
const RAD_CORE: Permission[] = [
  "patient.read", "order.read", "schedule.read", "roster.read", "resource.read", "worklist.read",
  "report.claim", "report.write", "report.sign", "report.addendum", "critical.manage", "incident.report",
];

export const ROLE_PERMISSIONS: Record<RoleId, Permission[]> = {
  ADMIN: ALL.filter((p) => !["report.write", "report.sign", "report.verify", "report.addendum", "peer.review"].includes(p)),
  MA: [...MA_CORE, "patient.merge.approve"],
  DEPT_HEAD: [
    ...RAD_CORE, "report.assign", "report.verify", "peer.read", "peer.configure", "peer.assign", "peer.review",
    "peer.adjudicate", "peer.individual", "qa.read", "capa.work", "incident.manage", "incident.sensitive",
    "analytics.read", "analytics.export", "audit.read", "study.perform",
  ],
  RADIOLOGIST: [...RAD_CORE, "peer.review", "capa.work"],
  SENIOR_RADIOLOGIST: [...RAD_CORE, "report.verify", "peer.read", "peer.review", "peer.adjudicate", "capa.work"],
  REPORTING_COORDINATOR: ["patient.read", "order.read", "schedule.read", "worklist.read", "report.assign", "roster.read", "analytics.read", "incident.report"],
  PEER_REVIEWER: ["patient.read", "worklist.read", "peer.read", "peer.review"],
  QA_MANAGER: [
    "patient.read", "order.read", "schedule.read", "worklist.read", "resource.read", "peer.read", "peer.individual",
    "qa.read", "qa.audit.manage", "qa.audit.perform", "capa.manage", "capa.work", "incident.report", "incident.manage",
    "incident.sensitive", "analytics.read", "analytics.export", "audit.read",
  ],
  QA_AUDITOR: ["patient.read", "worklist.read", "qa.read", "qa.audit.perform", "capa.work", "incident.report", "analytics.read"],
  TECHNICIAN: ["patient.read", "order.read", "schedule.read", "checkin.write", "study.perform", "resource.read", "roster.read", "incident.report"],
  FRONT_DESK: ["patient.read", "patient.write", "patient.merge.request", "order.read", "order.write", "schedule.read", "schedule.write", "checkin.write", "incident.report"],
  MANAGEMENT: ["qa.read", "peer.read", "analytics.read", "analytics.export", "resource.read", "schedule.read"],
};

/** Which workspace a role lands on after login. */
export const ROLE_HOME: Record<RoleId, string> = {
  ADMIN: "/admin",
  MA: "/ma",
  DEPT_HEAD: "/radiology",
  RADIOLOGIST: "/radiology",
  SENIOR_RADIOLOGIST: "/radiology",
  REPORTING_COORDINATOR: "/radiology",
  PEER_REVIEWER: "/peer-review",
  QA_MANAGER: "/qa",
  QA_AUDITOR: "/qa",
  TECHNICIAN: "/ma/today",
  FRONT_DESK: "/ma/patients",
  MANAGEMENT: "/analytics",
};
