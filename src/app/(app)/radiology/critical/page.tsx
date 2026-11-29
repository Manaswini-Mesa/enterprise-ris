import Link from "next/link";
import { ActionButton, DataTable, type Column, type Row } from "@/components/client";
import { Badge, Kpi, KpiGrid, PageHeader, StatusBadge, Tabs, btnCls } from "@/components/ui";
import { fmtDateTime, humanDuration, minutesBetween } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { listCriticalFindings } from "@/server/radiology/critical";
import { escalateCriticalAction } from "../actions";

export default async function CriticalPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const actor = await requireActor("worklist.read");
  const { view } = await searchParams;
  const all = view === "all";
  const rows = await listCriticalFindings(db, actor.hospitalId, { openOnly: !all });
  const allRows = all ? rows : await listCriticalFindings(db, actor.hospitalId);
  const canManage = can(actor, "critical.manage");
  const now = new Date();
  const open = allRows.filter((r) => r.status !== "RESOLVED");

  const columns: Column[] = [
    { key: "patient", label: "Patient" }, { key: "category", label: "Finding" }, { key: "severity", label: "Severity" },
    { key: "status", label: "Status" }, { key: "since", label: "Since identified", align: "right" }, { key: "ack", label: "Acknowledgement due" },
    { key: "comms", label: "Last communication" }, { key: "actions", label: "Actions" },
  ];
  const data: Row[] = rows.map((f) => ({
    id: f.id, href: `/radiology/studies/${f.study_id}#critical`, tone: f.overdue ? "crit" : undefined,
    values: {
      patient: `${f.patient_name} ${f.mrn}`, category: f.category, severity: f.severity, status: f.status,
      since: minutesBetween(f.identified_at, f.resolved_at ?? now), ack: new Date(f.ack_due_at).toISOString(), comms: f.last_notified ?? "", actions: "",
    },
    cells: {
      patient: <div><div className="font-medium text-navy">{f.patient_name}</div><div className="text-xs text-muted">{f.mrn} · {f.report_no}</div></div>,
      category: <div><div>{f.category}</div><div className="max-w-xs truncate text-xs text-muted" title={f.description}>{f.description}</div></div>,
      severity: <Badge tone={f.severity === "critical" ? "crit" : "warn"}>{f.severity}</Badge>,
      status: <div className="space-y-0.5"><StatusBadge status={f.status} />{f.escalation_level > 0 && <div className="text-xs text-muted">Level {f.escalation_level}</div>}</div>,
      since: <span className="tabular">{humanDuration(minutesBetween(f.identified_at, f.resolved_at ?? now))}</span>,
      ack: f.status === "RESOLVED" || f.status === "ACKNOWLEDGED" ? <span className="text-xs text-ok">Acknowledged</span>
        : f.overdue ? <span className="font-semibold text-crit">Overdue — was due {fmtDateTime(f.ack_due_at)}</span>
        : <span className="tabular">{fmtDateTime(f.ack_due_at)}</span>,
      comms: f.last_notified ? <span className="text-xs">{f.last_notified} · {f.notifications} record(s)</span> : <span className="text-xs font-semibold text-crit">Not yet communicated</span>,
      actions: (
        <div className="flex flex-wrap gap-1">
          <Link href={`/radiology/studies/${f.study_id}#critical`} className={btnCls.secondary}>{canManage && f.status !== "RESOLVED" ? "Record / manage" : "Open"}</Link>
          {canManage && ["OPEN", "NOTIFIED", "ESCALATED"].includes(f.status) && (
            <ActionButton variant="danger" reasonLabel="Reason for escalation" action={escalateCriticalAction.bind(null, f.id)}>Escalate</ActionButton>
          )}
        </div>
      ),
    },
  }));

  return (
    <div>
      <PageHeader title="Critical findings" crumbs={[{ href: "/radiology", label: "Radiologist" }, { label: "Critical findings" }]}
        subtitle="Every critical result must be communicated to a named clinician and acknowledged with read-back. Unacknowledged findings escalate automatically." />
      <KpiGrid cols={4}>
        <Kpi label="Open" value={open.length} tone={open.length ? "warn" : "ok"} />
        <Kpi label="Not yet communicated" value={open.filter((f) => f.notifications === 0).length} tone={open.some((f) => f.notifications === 0) ? "crit" : "ok"} />
        <Kpi label="Acknowledgement overdue" value={open.filter((f) => f.overdue).length} tone={open.some((f) => f.overdue) ? "crit" : "ok"} />
        <Kpi label="Escalated" value={open.filter((f) => f.status === "ESCALATED").length} />
      </KpiGrid>
      <Tabs tabs={[
        { href: "/radiology/critical", label: "Needing action", active: !all, count: open.length },
        { href: "/radiology/critical?view=all", label: "All", active: all, count: allRows.length },
      ]} />
      <DataTable columns={columns} rows={data} exportName="critical-findings" empty="No critical findings." />
    </div>
  );
}
