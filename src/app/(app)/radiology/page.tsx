import Link from "next/link";
import { ActionButton } from "@/components/client";
import {
  Alert, Badge, Card, EmptyState, Kpi, KpiGrid, LinkButton, PageHeader, PriorityBadge, StatusBadge, Table, Td, Th,
} from "@/components/ui";
import { fmtDateTime, humanDuration } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { listCriticalFindings } from "@/server/radiology/critical";
import { getTat } from "@/server/radiology/tat";
import { unavailableWithOpenTasks } from "@/server/radiology/tasks";
import { getWorklistCounts, listWorklist } from "@/server/radiology/worklist";
import { claimAction, redistributeAction } from "./actions";

export default async function RadiologyDashboard() {
  const actor = await requireActor("worklist.read");
  const me = actor.practitionerId;
  const [k, queue, crit, tat, unavailable] = await Promise.all([
    getWorklistCounts(actor),
    listWorklist(actor, { limit: 60 }),
    listCriticalFindings(db, actor.hospitalId, { openOnly: true }),
    getTat(actor, { days: 30 }),
    can(actor, "report.assign") ? unavailableWithOpenTasks(db, actor.hospitalId) : Promise.resolve([]),
  ]);
  const myDrafts = me ? await db.query<{ id: string; report_no: string; status: string; updated_at: Date; study_id: string; patient_name: string; procedure_name: string; priority: string }>(
    `SELECT r.id, r.report_no, r.status, r.updated_at, r.study_id, p.full_name AS patient_name, pr.name AS procedure_name, o.priority
     FROM radiology_reports r JOIN patients p ON p.id=r.patient_id JOIN studies s ON s.id=r.study_id JOIN procedures pr ON pr.id=s.procedure_id
     JOIN radiology_orders o ON o.id=s.order_id
     WHERE r.hospital_id=$1 AND r.author_id=$2 AND r.status IN ('DRAFT','IN_PROGRESS','VERIFIED') ORDER BY r.updated_at DESC LIMIT 10`,
    [actor.hospitalId, me]) : [];
  // "Next up": my own work first, then the unassigned pool, in the worklist's priority order.
  const nextUp = queue.filter((r) => (me && r.assigned_to === me) || r.task_status === "UNASSIGNED").slice(0, 8);
  const canClaim = can(actor, "report.claim") && !!me;
  const W = "/radiology/worklist";
  // Sample reporting session: my most recent open report, else any open report (read-only for others).
  const sample = myDrafts[0] ?? await db.one<{ study_id: string }>(
    "SELECT study_id FROM radiology_reports WHERE hospital_id=$1 AND status IN ('IN_PROGRESS','DRAFT') ORDER BY updated_at DESC LIMIT 1", [actor.hospitalId]);
  const stageScan = tat.stages.find((s) => s.key === "scan_to_report")!;

  return (
    <div>
      <PageHeader title="Radiologist workspace" subtitle={actor.name}
        actions={<>
          {sample && <LinkButton href={`/radiology/studies/${sample.study_id}`} variant="primary">Open sample report</LinkButton>}
          <LinkButton href={W} variant={sample ? "secondary" : "primary"}>Worklist</LinkButton>
          <LinkButton href="/radiology/critical">Critical findings</LinkButton>
        </>} />

      {unavailable.map((u) => (
        <div key={u.id} className="mb-3">
          <Alert tone="warn" title={`${u.full_name} is ${u.availability_status === "available" ? "off roster today" : u.availability_status.replace("_", " ")} and holds ${u.n} open stud${u.n === 1 ? "y" : "ies"}`}>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span>Reassign to eligible radiologists by modality and workload (studies without an eligible radiologist return to the pool).</span>
              <ActionButton variant="primary" reasonLabel="Reason (recorded in the audit trail)" action={redistributeAction.bind(null, u.id)}>Redistribute now</ActionButton>
              <Link className="text-brand underline" href={`${W}?assigned=${u.id}`}>View studies</Link>
            </div>
          </Alert>
        </div>
      ))}

      <KpiGrid cols={7}>
        {me && <Kpi label="My assigned" value={k.myAssigned} href={`${W}?assigned=me`} />}
        <Kpi label="Unassigned" value={k.unassigned} href={`${W}?assigned=unassigned`} tone={k.unassigned ? "warn" : undefined} />
        <Kpi label="Pending reports" value={k.pendingReports} href={W} />
        <Kpi label="In progress" value={k.inProgress} href={`${W}?status=IN_PROGRESS`} />
        <Kpi label={me ? "My drafts" : "Drafts"} value={me ? k.myDrafts : k.drafts} href={me ? `${W}?assigned=me&status=IN_PROGRESS` : `${W}?status=DRAFT`} />
        <Kpi label="Awaiting verification" value={k.awaitingVerification} hint={k.awaitingMyVerification ? `${k.awaitingMyVerification} assigned to me` : undefined} href={`${W}?status=PENDING_VERIFICATION`} />
        <Kpi label="Completed today" value={k.completedToday} tone="ok" href={`${W}?status=PUBLISHED&completed=1`} />
      </KpiGrid>
      <KpiGrid cols={4}>
        <Kpi label="Emergency open" value={k.emergency} tone={k.emergency ? "crit" : undefined} href={`${W}?emergency=1`} />
        <Kpi label="Urgent open" value={k.urgent} tone={k.urgent ? "warn" : undefined} href={`${W}?priority=URGENT`} />
        <Kpi label="Overdue (past SLA)" value={k.overdue} tone={k.overdue ? "crit" : "ok"} href={`${W}?overdue=1`} />
        <Kpi label="Avg turnaround (30 d)" value={humanDuration(k.avgTurnaroundMin)} hint={`Scan complete → published · ${k.turnaroundSample} reports`} />
      </KpiGrid>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Next up" className="xl:col-span-2" actions={<Link className="text-xs text-brand hover:underline" href={W}>Full worklist</Link>} bodyClass="p-0">
          {nextUp.length === 0 ? <div className="p-4"><EmptyState title="Nothing waiting">No studies are assigned to you and the unassigned pool is empty.</EmptyState></div> : (
            <Table>
              <thead><tr><Th>Patient</Th><Th>Examination</Th><Th>Priority</Th><Th>Status</Th><Th>SLA</Th><Th>Action</Th></tr></thead>
              <tbody>
                {nextUp.map((r) => (
                  <tr key={r.task_id} className={r.overdue ? "bg-crit-soft/40" : undefined}>
                    <Td><Link href={`/radiology/studies/${r.study_id}`} className="font-medium text-navy hover:underline">{r.patient_name}</Link><div className="text-xs text-muted">{r.mrn}</div></Td>
                    <Td><Badge tone="rad">{r.modality_id}</Badge> {r.procedure_name}</Td>
                    <Td><PriorityBadge priority={r.priority} /></Td>
                    <Td><StatusBadge status={r.reporting_status} /></Td>
                    <Td className="tabular whitespace-nowrap">{r.overdue ? <span className="font-semibold text-crit">Overdue {humanDuration(-r.minutes_to_sla)}</span> : `${humanDuration(r.minutes_to_sla)} left`}</Td>
                    <Td>
                      {r.task_status === "UNASSIGNED" && canClaim
                        ? <ActionButton variant="primary" action={claimAction.bind(null, r.task_id, r.task_version)}>Claim</ActionButton>
                        : <LinkButton href={`/radiology/studies/${r.study_id}`}>Open</LinkButton>}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <div className="space-y-4">
          <Card title="Critical findings needing action" actions={<Link className="text-xs text-brand hover:underline" href="/radiology/critical">All</Link>}>
            {crit.length === 0 ? <p className="text-sm text-muted">No open critical findings.</p> : (
              <ul className="space-y-2">
                {crit.slice(0, 6).map((f) => (
                  <li key={f.id} className="rounded-md border border-line p-2 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <Link href={`/radiology/studies/${f.study_id}`} className="font-medium text-navy hover:underline">{f.category}</Link>
                      <StatusBadge status={f.status} />
                    </div>
                    <div className="text-xs text-muted">{f.patient_name} · {f.report_no}</div>
                    <div className="text-xs">{f.overdue ? <span className="font-semibold text-crit">Acknowledgement overdue since {fmtDateTime(f.ack_due_at)}</span>
                      : `Ack due ${fmtDateTime(f.ack_due_at)}`}{f.escalation_level ? ` · escalation level ${f.escalation_level}` : ""}</div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {me && (
            <Card title="My drafts">
              {myDrafts.length === 0 ? <p className="text-sm text-muted">No unsigned reports.</p> : (
                <ul className="divide-y divide-line text-sm">
                  {myDrafts.map((d) => (
                    <li key={d.id} className="flex items-center justify-between gap-2 py-1.5">
                      <div className="min-w-0">
                        <Link href={`/radiology/studies/${d.study_id}`} className="font-medium text-navy hover:underline">{d.patient_name}</Link>
                        <div className="truncate text-xs text-muted">{d.procedure_name} · edited {fmtDateTime(d.updated_at)}</div>
                      </div>
                      <StatusBadge status={d.status === "VERIFIED" ? "VERIFIED" : d.status} />
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}
        </div>
      </div>

      <Card title="Turnaround by modality (last 30 days)" className="mt-4" bodyClass="p-0">
        {tat.modalities.length === 0 ? <div className="p-4 text-sm text-muted">No signed reports in the last 30 days.</div> : (
          <Table>
            <thead><tr><Th>Modality</Th><Th className="text-right">Reports signed</Th><Th className="text-right">Median scan → signed</Th><Th className="text-right">90th percentile</Th><Th className="text-right">Within SLA</Th></tr></thead>
            <tbody>
              {tat.modalities.map((m) => {
                const st = stageScan.byModality[m];
                const sla = tat.sla.byModality[m];
                return (
                  <tr key={m}>
                    <Td><Badge tone="rad">{m}</Badge></Td>
                    <Td className="tabular text-right">{st?.n ?? 0}</Td>
                    <Td className="tabular text-right">{humanDuration(st?.median)}</Td>
                    <Td className="tabular text-right">{humanDuration(st?.p90)}</Td>
                    <Td className="tabular text-right">{sla?.pct == null ? "—" : <span className={sla.pct < 80 ? "font-semibold text-crit" : sla.pct < 95 ? "text-warn" : "text-ok"}>{sla.pct}% ({sla.met}/{sla.total})</span>}</Td>
                  </tr>
                );
              })}
              <tr className="bg-canvas font-medium">
                <Td>All</Td><Td className="tabular text-right">{stageScan.overall.n}</Td><Td className="tabular text-right">{humanDuration(stageScan.overall.median)}</Td>
                <Td className="tabular text-right">{humanDuration(stageScan.overall.p90)}</Td>
                <Td className="tabular text-right">{tat.sla.overall.pct == null ? "—" : `${tat.sla.overall.pct}% (${tat.sla.overall.met}/${tat.sla.overall.total})`}</Td>
              </tr>
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}
