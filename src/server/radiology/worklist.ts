import { localDateStr } from "@/lib/time";
import { tx, type Queryable } from "../db";
import { assertPerm, type Actor } from "../core";

export type WorklistFilters = {
  modality?: string;
  priority?: string;
  /** Reporting status: task status when no report yet, otherwise the report status. */
  status?: string;
  /** 'me' | 'unassigned' | practitioner id */
  assigned?: string;
  from?: string;
  to?: string;
  overdue?: boolean;
  emergency?: boolean;
  department?: string;
  /** Include completed (published) work. Implied by status=PUBLISHED or a completed filter. */
  includeCompleted?: boolean;
  limit?: number;
};

export type WorklistRow = {
  task_id: string; task_version: number; task_status: string; priority: string; sla_due_at: Date; assigned_at: Date | null;
  assigned_to: string | null; assigned_name: string | null; completed_at: Date | null;
  study_id: string; accession_no: string; study_status: string; modality_id: string; study_date: Date; images_status: string;
  patient_id: string; mrn: string; patient_name: string; dob: string | null; gender: string; patient_type: string;
  procedure_name: string; body_part: string; department: string | null;
  report_id: string | null; report_status: string | null; report_no: string | null; has_critical: boolean | null; author_id: string | null;
  reporting_status: string; overdue: boolean; minutes_pending: number; minutes_to_sla: number; age: number | null;
};

const ORDER = `CASE WHEN w.priority='EMERGENCY' THEN 0 WHEN w.overdue THEN 1 WHEN w.priority='URGENT' THEN 2 ELSE 3 END, w.sla_due_at`;

/** Base query (one row per live reporting task). Exported so dashboards can reuse the same computed columns. */
const BASE = `
  SELECT t.id AS task_id, t.version AS task_version, t.status AS task_status, t.priority, t.sla_due_at, t.assigned_at, t.assigned_to,
         pa.full_name AS assigned_name, t.completed_at,
         s.id AS study_id, s.accession_no, s.status AS study_status, s.modality_id, COALESCE(s.completed_at, s.started_at, s.created_at) AS study_date,
         s.images_status, p.id AS patient_id, p.mrn, p.full_name AS patient_name, p.dob::text AS dob, p.gender, p.patient_type,
         pr.name AS procedure_name, o.body_part, d.name AS department, d.id AS department_id,
         r.id AS report_id, r.status AS report_status, r.report_no, r.has_critical, r.author_id,
         COALESCE(r.status, t.status) AS reporting_status,
         (t.status NOT IN ('COMPLETED','CANCELLED') AND t.sla_due_at < now()) AS overdue,
         (EXTRACT(EPOCH FROM (COALESCE(t.completed_at, now()) - COALESCE(s.completed_at, t.created_at)))/60)::int AS minutes_pending,
         (EXTRACT(EPOCH FROM (t.sla_due_at - now()))/60)::int AS minutes_to_sla,
         CASE WHEN p.dob IS NULL THEN NULL ELSE date_part('year', age(p.dob))::int END AS age
  FROM reporting_tasks t
  JOIN studies s ON s.id=t.study_id
  JOIN patients p ON p.id=s.patient_id
  JOIN procedures pr ON pr.id=s.procedure_id
  JOIN radiology_orders o ON o.id=s.order_id
  LEFT JOIN appointments a ON a.id=s.appointment_id
  LEFT JOIN rooms rm ON rm.id=a.room_id
  LEFT JOIN departments d ON d.id=rm.department_id
  LEFT JOIN practitioners pa ON pa.id=t.assigned_to
  LEFT JOIN radiology_reports r ON r.study_id=s.id
  WHERE t.hospital_id=$1 AND t.status<>'CANCELLED'`;

export async function queryWorklist(c: Queryable, actor: Actor, f: WorklistFilters = {}): Promise<WorklistRow[]> {
  const params: unknown[] = [actor.hospitalId];
  const where: string[] = [];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace("?", `$${params.length}`)); };
  if (f.modality) add("w.modality_id = ?", f.modality);
  if (f.priority) add("w.priority = ?", f.priority);
  if (f.status) add("w.reporting_status = ?", f.status);
  if (f.assigned === "me") add("w.assigned_to = ?", actor.practitionerId ?? "00000000-0000-0000-0000-000000000000");
  else if (f.assigned === "unassigned") where.push("w.assigned_to IS NULL");
  else if (f.assigned && /^[0-9a-f-]{36}$/i.test(f.assigned)) add("w.assigned_to = ?", f.assigned);
  if (f.from && /^\d{4}-\d{2}-\d{2}$/.test(f.from)) add("(w.study_date AT TIME ZONE 'Asia/Kolkata')::date >= ?::date", f.from);
  if (f.to && /^\d{4}-\d{2}-\d{2}$/.test(f.to)) add("(w.study_date AT TIME ZONE 'Asia/Kolkata')::date <= ?::date", f.to);
  if (f.overdue) where.push("w.overdue");
  if (f.emergency) where.push("w.priority='EMERGENCY'");
  if (f.department && /^[0-9a-f-]{36}$/i.test(f.department)) add("w.department_id = ?", f.department);
  const showCompleted = f.includeCompleted || f.status === "PUBLISHED" || f.status === "COMPLETED";
  if (!showCompleted) where.push("w.task_status <> 'COMPLETED'");
  params.push(Math.min(f.limit ?? 500, 2000));
  return c.query<WorklistRow>(
    `SELECT w.* FROM (${BASE}) w ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${ORDER} LIMIT $${params.length}`, params);
}

export async function listWorklist(actor: Actor, filters: WorklistFilters = {}) {
  assertPerm(actor, "worklist.read");
  return tx((c) => queryWorklist(c, actor, filters));
}

export type WorklistCounts = {
  myAssigned: number; unassigned: number; pendingReports: number; inProgress: number; drafts: number; myDrafts: number;
  awaitingVerification: number; awaitingMyVerification: number; completedToday: number; urgent: number; emergency: number; overdue: number;
  avgTurnaroundMin: number | null; turnaroundSample: number;
};

export async function worklistCounts(c: Queryable, actor: Actor): Promise<WorklistCounts> {
  const me = actor.practitionerId;
  const today = localDateStr();
  const t = (await c.one<Record<string, number>>(
    `SELECT
       count(*) FILTER (WHERE assigned_to=$2 AND status IN ('ASSIGNED','IN_PROGRESS','PENDING_VERIFICATION'))::int my_assigned,
       count(*) FILTER (WHERE status='UNASSIGNED')::int unassigned,
       count(*) FILTER (WHERE status NOT IN ('COMPLETED','CANCELLED'))::int pending,
       count(*) FILTER (WHERE status='COMPLETED' AND (completed_at AT TIME ZONE 'Asia/Kolkata')::date=$3::date)::int completed_today,
       count(*) FILTER (WHERE priority='URGENT' AND status NOT IN ('COMPLETED','CANCELLED'))::int urgent,
       count(*) FILTER (WHERE priority='EMERGENCY' AND status NOT IN ('COMPLETED','CANCELLED'))::int emergency,
       count(*) FILTER (WHERE status NOT IN ('COMPLETED','CANCELLED') AND sla_due_at < now())::int overdue
     FROM reporting_tasks WHERE hospital_id=$1`, [actor.hospitalId, me, today]))!;
  const r = (await c.one<Record<string, number>>(
    `SELECT
       count(*) FILTER (WHERE status='IN_PROGRESS')::int in_progress,
       count(*) FILTER (WHERE status='DRAFT')::int drafts,
       count(*) FILTER (WHERE status IN ('DRAFT','IN_PROGRESS') AND author_id=$2)::int my_drafts,
       count(*) FILTER (WHERE status='PENDING_VERIFICATION')::int awaiting,
       count(*) FILTER (WHERE status='PENDING_VERIFICATION' AND verifier_id=$2)::int awaiting_mine
     FROM radiology_reports WHERE hospital_id=$1`, [actor.hospitalId, me]))!;
  const tat = await c.one<{ avg: number | null; n: number }>(
    `SELECT round(avg(EXTRACT(EPOCH FROM (r.published_at - s.completed_at))/60))::int AS avg, count(*)::int n
     FROM radiology_reports r JOIN studies s ON s.id=r.study_id
     WHERE r.hospital_id=$1 AND r.published_at IS NOT NULL AND s.completed_at IS NOT NULL AND r.published_at >= now() - interval '30 days'`,
    [actor.hospitalId]);
  return {
    myAssigned: t.my_assigned, unassigned: t.unassigned, pendingReports: t.pending, inProgress: r.in_progress, drafts: r.drafts,
    myDrafts: r.my_drafts, awaitingVerification: r.awaiting, awaitingMyVerification: r.awaiting_mine, completedToday: t.completed_today,
    urgent: t.urgent, emergency: t.emergency, overdue: t.overdue, avgTurnaroundMin: tat?.avg ?? null, turnaroundSample: tat?.n ?? 0,
  };
}

export async function getWorklistCounts(actor: Actor) {
  assertPerm(actor, "worklist.read");
  return tx((c) => worklistCounts(c, actor));
}
