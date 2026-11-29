import type { Permission } from "./rbac";

export type NavItem = {
  key: string;
  label: string;
  href: string;
  icon: string; // lucide icon name, resolved in the Sidebar
  any: Permission[]; // shown if the role has any of these
  module?: "ma" | "rad" | "peer" | "qa";
  children?: { label: string; href: string; any: Permission[] }[];
};

export const NAV: NavItem[] = [
  { key: "home", label: "Hospital dashboard", href: "/", icon: "LayoutDashboard", any: [] },
  {
    key: "ma", label: "Medical Administration", href: "/ma", icon: "CalendarClock", module: "ma",
    any: ["schedule.read", "patient.read", "checkin.write"],
    children: [
      { label: "Overview", href: "/ma", any: ["schedule.read"] },
      { label: "Today's patients", href: "/ma/today", any: ["checkin.write", "study.perform"] },
      { label: "Patients", href: "/ma/patients", any: ["patient.read"] },
      { label: "Orders", href: "/ma/orders", any: ["order.read"] },
      { label: "Schedule", href: "/ma/schedule", any: ["schedule.read"] },
      { label: "Rooms & equipment", href: "/ma/resources", any: ["resource.read"] },
      { label: "Rosters", href: "/ma/rosters", any: ["roster.read"] },
    ],
  },
  {
    key: "rad", label: "Radiologist", href: "/radiology", icon: "ScanLine", module: "rad", any: ["worklist.read"],
    children: [
      { label: "Overview", href: "/radiology", any: ["worklist.read"] },
      { label: "Worklist", href: "/radiology/worklist", any: ["worklist.read"] },
      { label: "Critical findings", href: "/radiology/critical", any: ["critical.manage", "report.assign"] },
    ],
  },
  {
    key: "peer", label: "Peer Review", href: "/peer-review", icon: "Users", module: "peer", any: ["peer.read", "peer.review"],
    children: [
      { label: "Overview", href: "/peer-review", any: ["peer.read"] },
      { label: "My reviews", href: "/peer-review/my", any: ["peer.review"] },
      { label: "Cases", href: "/peer-review/cases", any: ["peer.read"] },
      { label: "Discrepancies", href: "/peer-review/discrepancies", any: ["peer.adjudicate", "peer.individual"] },
      { label: "Learning", href: "/peer-review/learning", any: ["peer.read", "peer.review"] },
      { label: "Rules", href: "/peer-review/rules", any: ["peer.configure"] },
    ],
  },
  {
    key: "qa", label: "Quality Assurance", href: "/qa", icon: "ShieldCheck", module: "qa", any: ["qa.read", "incident.report", "capa.work"],
    children: [
      { label: "Overview", href: "/qa", any: ["qa.read"] },
      { label: "Audits", href: "/qa/audits", any: ["qa.read"] },
      { label: "CAPA", href: "/qa/capa", any: ["capa.work", "capa.manage"] },
      { label: "Incidents", href: "/qa/incidents", any: ["incident.report"] },
      { label: "Reports", href: "/qa/reports", any: ["qa.read"] },
    ],
  },
  { key: "analytics", label: "Reports & Analytics", href: "/analytics", icon: "BarChart3", any: ["analytics.read"] },
  { key: "notifications", label: "Notifications", href: "/notifications", icon: "Bell", any: [] },
  {
    key: "admin", label: "Settings", href: "/admin", icon: "Settings", any: ["admin.settings", "admin.users", "admin.jobs", "audit.read"],
    children: [
      { label: "Overview", href: "/admin", any: ["admin.settings", "audit.read"] },
      { label: "Master data", href: "/admin/master", any: ["admin.settings"] },
      { label: "Users & roles", href: "/admin/users", any: ["admin.users"] },
      { label: "Scheduler", href: "/admin/scheduler", any: ["admin.jobs"] },
      { label: "Integrations", href: "/admin/integrations", any: ["admin.settings"] },
      { label: "Audit trail", href: "/admin/audit", any: ["audit.read"] },
    ],
  },
];
