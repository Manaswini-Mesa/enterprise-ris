import Link from "next/link";
import { ActionButton, DataTable, FilterBar, type Column, type Row } from "@/components/client";
import { Badge, PageHeader, PriorityBadge, StatusBadge, btnCls } from "@/components/ui";
import { fmtDateTime, humanDuration } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { saveFilterAction } from "@/app/actions";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { assignableRadiologists } from "@/server/radiology/tasks";
import { listWorklist, type WorklistFilters } from "@/server/radiology/worklist";
import { AssignControl, type RadOption } from "../_components/controls";
import { assignAction, claimAction } from "../actions";

const STATUSES = ["UNASSIGNED", "ASSIGNED", "DRAFT", "IN_PROGRESS", "PENDING_VERIFICATION", "VERIFIED", "SIGNED", "FINALIZED", "PUBLISHED"];

export default async function WorklistPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("worklist.read");
  const sp = await searchParams;
  const filters: WorklistFilters = {
    modality: sp.modality || undefined, priority: sp.priority || undefined, status: sp.status || undefined, assigned: sp.assigned || undefined,
    from: sp.from || undefined, to: sp.to || undefined, overdue: sp.overdue === "1", emergency: sp.emergency === "1",
    department: sp.department || undefined, includeCompleted: sp.completed === "1",
  };
  const [rows, modalities, rads, depts, saved] = await Promise.all([
    listWorklist(actor, filters),
    db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY name"),
    db.query<{ id: string; full_name: string }>("SELECT id, full_name FROM practitioners WHERE hospital_id=$1 ORDER BY full_name", [actor.hospitalId]),
    db.query<{ id: string; name: string }>("SELECT id, name FROM departments WHERE hospital_id=$1 ORDER BY name", [actor.hospitalId]),
    db.query<{ name: string; query: string }>("SELECT name, query FROM saved_filters WHERE user_id=$1 AND page='/radiology/worklist' ORDER BY name", [actor.userId]),
  ]);
  const canClaim = can(actor, "report.claim") && !!actor.practitionerId;
  const canAssign = can(actor, "report.assign");
  // Eligible-radiologist options per modality (only for modalities on screen, only for assigners).
  const optsByModality: Record<string, RadOption[]> = {};
  if (canAssign) {
    for (const m of [...new Set(rows.filter((r) => ["UNASSIGNED", "ASSIGNED", "IN_PROGRESS"].includes(r.task_status)).map((r) => r.modality_id))]) {
      optsByModality[m] = await assignableRadiologists(db, actor.hospitalId, m);
    }
  }

  const columns: Column[] = [
    { key: "mrn", label: "Patient ID" }, { key: "name", label: "Patient" }, { key: "age", label: "Age", align: "right" },
    { key: "modality", label: "Mod." }, { key: "exam", label: "Examination" }, { key: "body", label: "Body part" },
    { key: "priority", label: "Priority" }, { key: "date", label: "Study date" }, { key: "assigned", label: "Radiologist" },
    { key: "status", label: "Reporting status" }, { key: "sla", label: "SLA deadline" }, { key: "pending", label: "Time pending", align: "right" },
    { key: "actions", label: "Actions" },
  ];
  const data: Row[] = rows.map((r) => {
    const open = !["COMPLETED", "CANCELLED"].includes(r.task_status);
    return {
      id: r.task_id,
      href: `/radiology/studies/${r.study_id}`,
      tone: r.overdue ? "crit" : r.priority === "EMERGENCY" ? "warn" : undefined,
      values: {
        mrn: r.mrn, name: r.patient_name, age: r.age, modality: r.modality_id, exam: r.procedure_name, body: r.body_part, priority: r.priority,
        date: new Date(r.study_date).toISOString(), assigned: r.assigned_name ?? "Unassigned", status: label(r.reporting_status),
        sla: new Date(r.sla_due_at).toISOString(), pending: r.minutes_pending, actions: "",
      },
      cells: {
        mrn: <span className="tabular text-xs">{r.mrn}</span>,
        name: <span className="font-medium text-navy">{r.patient_name}</span>,
        age: r.age ?? "—",
        modality: <Badge tone="rad">{r.modality_id}</Badge>,
        exam: <span>{r.procedure_name}{r.has_critical && <Badge tone="crit" className="ml-1">Critical</Badge>}</span>,
        body: r.body_part,
        priority: <PriorityBadge priority={r.priority} />,
        date: <span className="tabular whitespace-nowrap">{fmtDateTime(r.study_date)}</span>,
        assigned: r.assigned_name ?? <span className="text-muted">Unassigned</span>,
        status: <StatusBadge status={r.reporting_status} />,
        sla: <span className="tabular whitespace-nowrap">{fmtDateTime(r.sla_due_at)}</span>,
        pending: (
          <span className="tabular whitespace-nowrap">
            {humanDuration(r.minutes_pending)}
            {r.overdue ? <span className="ml-1 font-semibold text-crit">Overdue {humanDuration(-r.minutes_to_sla)}</span>
              : open ? <span className="ml-1 text-xs text-muted">({humanDuration(r.minutes_to_sla)} left)</span> : null}
          </span>
        ),
        actions: (
          <div className="flex flex-wrap items-start gap-1">
            {canClaim && r.task_status === "UNASSIGNED" && (
              <ActionButton variant="primary" action={claimAction.bind(null, r.task_id, r.task_version)}>Claim</ActionButton>
            )}
            <Link href={`/radiology/studies/${r.study_id}`} className={btnCls.secondary}>Open</Link>
            {canAssign && ["UNASSIGNED", "ASSIGNED", "IN_PROGRESS"].includes(r.task_status) && (
              <AssignControl compact action={assignAction.bind(null, r.task_id)} options={optsByModality[r.modality_id] ?? []} currentId={r.assigned_to} />
            )}
          </div>
        ),
      },
    };
  });

  return (
    <div>
      <PageHeader title="Reporting worklist" crumbs={[{ href: "/radiology", label: "Radiologist" }, { label: "Worklist" }]}
        subtitle="Ordered by emergency, overdue, urgent, then SLA deadline. Overdue rows are highlighted and labelled." />
      <FilterBar
        filters={[
          { name: "modality", label: "Modality", type: "select", options: modalities.map((m) => ({ value: m.id, label: m.name })) },
          { name: "priority", label: "Priority", type: "select", options: ["EMERGENCY", "URGENT", "ROUTINE"].map((p) => ({ value: p, label: label(p) })) },
          { name: "status", label: "Status", type: "select", options: STATUSES.map((s) => ({ value: s, label: label(s) })) },
          { name: "assigned", label: "Assigned", type: "select", options: [
            ...(actor.practitionerId ? [{ value: "me", label: "Me" }] : []), { value: "unassigned", label: "Unassigned" },
            ...rads.map((p) => ({ value: p.id, label: p.full_name }))] },
          { name: "department", label: "Department", type: "select", options: depts.map((d) => ({ value: d.id, label: d.name })) },
          { name: "from", label: "From", type: "date" },
          { name: "to", label: "To", type: "date" },
          { name: "overdue", label: "Overdue", type: "select", options: [{ value: "1", label: "Overdue only" }] },
          { name: "emergency", label: "Emergency", type: "select", options: [{ value: "1", label: "Emergency only" }] },
          { name: "completed", label: "Completed", type: "select", options: [{ value: "1", label: "Include published" }] },
        ]}
        savedFilters={saved}
        onSave={saveFilterAction.bind(null, "/radiology/worklist")}
      />
      <DataTable columns={columns} rows={data} exportName="reporting-worklist" pageSize={30}
        searchPlaceholder="Search MRN, name, exam…"
        empty={<span>No studies match these filters. <Link className="text-brand underline" href="/radiology/worklist">Clear filters</Link></span>} />
    </div>
  );
}
