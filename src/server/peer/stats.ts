import "server-only";
import { addDaysStr, localDateStr, zonedInstant } from "@/lib/time";
import { db, type Queryable } from "../db";
import { assertAnyPerm, assertPerm, can, notify, notifyPractitioner, type Actor } from "../core";

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

export function peerRange(from?: string | null, to?: string | null) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const t = to && re.test(to) ? to : localDateStr();
  const f = from && re.test(from) ? from : addDaysStr(t, -89);
  return { from: f <= t ? f : t, to: t, start: zonedInstant(f <= t ? f : t, "00:00"), end: zonedInstant(addDaysStr(t, 1), "00:00") };
}

/** Peer-review dashboard metrics for a period (default: last 90 days). All counts from stored records. */
export async function peerDashboard(actor: Actor, opts: { from?: string | null; to?: string | null; modalityId?: string | null } = {}) {
  assertPerm(actor, "peer.read");
  const r = peerRange(opts.from, opts.to);
  const mod = opts.modalityId || null;
  const P = [actor.hospitalId, r.start, r.end, mod];
  const k = (await db.one<{ eligible: number; selected: number; pending: number; completed: number; overdue: number; classified: number; disc: number; sig: number;
    adj_open: number }>(
    `SELECT
       (SELECT count(*)::int FROM radiology_reports x JOIN studies s ON s.id=x.study_id WHERE x.hospital_id=$1 AND x.status='PUBLISHED'
          AND x.published_at >= $2 AND x.published_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)) eligible,
       (SELECT count(*)::int FROM peer_review_cases pc JOIN studies s ON s.id=pc.study_id WHERE pc.hospital_id=$1 AND pc.status<>'CANCELLED'
          AND pc.created_at >= $2 AND pc.created_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)) selected,
       (SELECT count(*)::int FROM peer_review_cases pc JOIN studies s ON s.id=pc.study_id WHERE pc.hospital_id=$1
          AND pc.status IN ('SELECTED','ASSIGNED','IN_REVIEW') AND ($4::text IS NULL OR s.modality_id=$4)) pending,
       (SELECT count(*)::int FROM peer_review_cases pc JOIN studies s ON s.id=pc.study_id WHERE pc.hospital_id=$1
          AND pc.status IN ('COMPLETED','ESCALATED','ADJUDICATED','CLOSED') AND pc.created_at >= $2 AND pc.created_at < $3
          AND ($4::text IS NULL OR s.modality_id=$4)) completed,
       (SELECT count(*)::int FROM peer_review_assignments a JOIN peer_review_cases pc ON pc.id=a.case_id JOIN studies s ON s.id=pc.study_id
          WHERE pc.hospital_id=$1 AND a.status IN ('ASSIGNED','IN_PROGRESS') AND a.due_at < now() AND ($4::text IS NULL OR s.modality_id=$4)) overdue,
       (SELECT count(*)::int FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
          WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)) classified,
       (SELECT count(*)::int FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
          WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 AND res.discrepancy_level<>'none'
          AND ($4::text IS NULL OR s.modality_id=$4)) disc,
       (SELECT count(*)::int FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
          WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 AND res.discrepancy_level IN ('major','critical')
          AND ($4::text IS NULL OR s.modality_id=$4)) sig,
       (SELECT count(*)::int FROM discrepancy_records d WHERE d.hospital_id=$1 AND d.status IN ('OPEN','UNDER_ADJUDICATION')) adj_open`, P))!;

  const named = can(actor, "peer.individual") || can(actor, "peer.assign");
  const workload = await db.query<{ id: string; name: string; open: number; overdue: number; completed: number; availability: string }>(
    `SELECT p.id, p.full_name name, p.availability_status availability,
       count(*) FILTER (WHERE a.status IN ('ASSIGNED','IN_PROGRESS'))::int open,
       count(*) FILTER (WHERE a.status IN ('ASSIGNED','IN_PROGRESS') AND a.due_at < now())::int overdue,
       count(*) FILTER (WHERE a.status='COMPLETED' AND a.completed_at >= $2 AND a.completed_at < $3)::int completed
     FROM practitioners p JOIN peer_review_assignments a ON a.reviewer_id=p.id
     WHERE p.hospital_id=$1 GROUP BY p.id HAVING count(*) FILTER (WHERE a.status IN ('ASSIGNED','IN_PROGRESS')) > 0
       OR count(*) FILTER (WHERE a.status='COMPLETED' AND a.completed_at >= $2 AND a.completed_at < $3) > 0
     ORDER BY open DESC, name`, [actor.hospitalId, r.start, r.end]);
  const byModality = await db.query<{ modality_id: string; reviewed: number; disc: number; sig: number }>(
    `SELECT s.modality_id, count(*)::int reviewed, count(*) FILTER (WHERE res.discrepancy_level<>'none')::int disc,
       count(*) FILTER (WHERE res.discrepancy_level IN ('major','critical'))::int sig
     FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
     WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 GROUP BY s.modality_id ORDER BY s.modality_id`,
    [actor.hospitalId, r.start, r.end]);
  const byMonth = await db.query<{ month: string; reviewed: number; disc: number; sig: number }>(
    `SELECT to_char(res.classified_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month, count(*)::int reviewed,
       count(*) FILTER (WHERE res.discrepancy_level<>'none')::int disc, count(*) FILTER (WHERE res.discrepancy_level IN ('major','critical'))::int sig
     FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
     WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)
     GROUP BY 1 ORDER BY 1`, P);
  const byLevel = await db.query<{ level: string; n: number }>(
    `SELECT res.discrepancy_level level, count(*)::int n FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id
     JOIN studies s ON s.id=pc.study_id
     WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)
     GROUP BY 1`, P);
  return {
    range: { from: r.from, to: r.to },
    kpis: {
      eligible: k.eligible, selected: k.selected, pending: k.pending, completed: k.completed, overdue: k.overdue, classified: k.classified,
      discrepancies: k.disc, significant: k.sig, openAdjudication: k.adj_open,
      selectionRate: pct(k.selected, k.eligible), discrepancyRate: pct(k.disc, k.classified), significantRate: pct(k.sig, k.classified),
    },
    workload: workload.map((w, i) => ({ ...w, name: named || w.id === actor.practitionerId ? w.name : `Reviewer ${String.fromCharCode(65 + (i % 26))}` })),
    byModality, byMonth, byLevel,
  };
}

/**
 * Radiologist-level results. Names only with peer.individual, or the radiologist's own row; others anonymised.
 * Without peer.read the caller only receives their own row.
 */
export async function radiologistStats(actor: Actor, opts: { from?: string | null; to?: string | null } = {}) {
  assertAnyPerm(actor, "peer.read", "peer.review");
  const r = peerRange(opts.from, opts.to);
  const rows = await db.query<{ id: string; name: string; reviewed: number; disc: number; sig: number; upheld: number }>(
    `SELECT p.id, p.full_name name, count(*)::int reviewed, count(*) FILTER (WHERE res.discrepancy_level<>'none')::int disc,
       count(*) FILTER (WHERE res.discrepancy_level IN ('major','critical'))::int sig,
       count(DISTINCT d.id) FILTER (WHERE d.status='UPHELD' OR (d.status='CLOSED' AND d.adjudicated_at IS NOT NULL AND d.final_level IN ('major','critical')))::int upheld
     FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN practitioners p ON p.id=pc.original_radiologist_id
     LEFT JOIN discrepancy_records d ON d.result_id=res.id
     WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 GROUP BY p.id ORDER BY p.full_name`,
    [actor.hospitalId, r.start, r.end]);
  const individual = can(actor, "peer.individual");
  const visible = can(actor, "peer.read") ? rows : rows.filter((x) => x.id === actor.practitionerId);
  return visible.map((x, i) => ({
    ...x, id: individual || x.id === actor.practitionerId ? x.id : null,
    name: individual || x.id === actor.practitionerId ? x.name : `Radiologist ${i + 1}`,
    discrepancyRate: pct(x.disc, x.reviewed), self: x.id === actor.practitionerId,
  }));
}

/** Anonymised learning cases (no patient identifiers, no radiologist names) and monthly summary. */
export async function learningLibrary(actor: Actor) {
  assertAnyPerm(actor, "peer.read", "peer.review");
  const cases = await db.query<{ id: string; modality_id: string; procedure_name: string; body_part: string; level: string; final_level: string | null;
    status: string; learning: string | null; clinical_significance: string | null; disagreement_type: string | null; month: string }>(
    `SELECT d.id, s.modality_id, p.name procedure_name, p.body_part, d.level, d.final_level, d.status,
       COALESCE(d.learning_points, res.learning_points) learning, res.clinical_significance, res.disagreement_type,
       to_char(d.created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month
     FROM discrepancy_records d JOIN peer_review_results res ON res.id=d.result_id JOIN peer_review_cases pc ON pc.id=d.case_id
     JOIN studies s ON s.id=pc.study_id JOIN procedures p ON p.id=s.procedure_id
     WHERE d.hospital_id=$1 AND (d.status='UPHELD' OR (d.status='CLOSED' AND COALESCE(d.learning_points, res.learning_points) IS NOT NULL))
     ORDER BY d.created_at DESC LIMIT 100`, [actor.hospitalId]);
  const summary = await db.query<{ month: string; modality_id: string; none: number; minor: number; moderate: number; major: number; critical: number }>(
    `SELECT to_char(res.classified_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month, s.modality_id,
       count(*) FILTER (WHERE res.discrepancy_level='none')::int AS none, count(*) FILTER (WHERE res.discrepancy_level='minor')::int minor,
       count(*) FILTER (WHERE res.discrepancy_level='moderate')::int moderate, count(*) FILTER (WHERE res.discrepancy_level='major')::int major,
       count(*) FILTER (WHERE res.discrepancy_level='critical')::int critical
     FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
     WHERE pc.hospital_id=$1 AND res.classified_at IS NOT NULL AND res.classified_at >= now() - interval '12 months'
     GROUP BY 1,2 ORDER BY 1 DESC, 2`, [actor.hospitalId]);
  return { cases, summary };
}

/**
 * Job entry point: remind reviewers of overdue reviews (once per assignment per day) and tell the department head
 * (once per day). Runs in the caller's transaction.
 *
 *   peerDeadlineMonitor(c: Queryable, actor: Actor, now?: Date): Promise<{ overdue; notified; summary }>
 */
export async function peerDeadlineMonitor(c: Queryable, actor: Actor, now: Date = new Date()) {
  assertPerm(actor, "peer.assign");
  const day = localDateStr(now);
  const rows = await c.query<{ id: string; case_id: string; case_no: string; reviewer_id: string; due_at: Date }>(
    `SELECT a.id, a.case_id, pc.case_no, a.reviewer_id, a.due_at FROM peer_review_assignments a JOIN peer_review_cases pc ON pc.id=a.case_id
     WHERE pc.hospital_id=$1 AND a.status IN ('ASSIGNED','IN_PROGRESS') AND a.due_at < $2 ORDER BY a.due_at`, [actor.hospitalId, now]);
  let notified = 0;
  for (const r of rows) {
    const before = (await c.one<{ n: number }>("SELECT count(*)::int n FROM notifications WHERE dedupe_key=$1", [`peer-overdue:${r.id}:${day}`]))!.n;
    await notifyPractitioner(c, r.reviewer_id, {
      hospitalId: actor.hospitalId, category: "peer_review", priority: "high", title: `Peer review ${r.case_no} is overdue`,
      body: `Was due ${localDateStr(r.due_at)}.`, link: `/peer-review/cases/${r.case_id}`, entityType: "peer_case", entityId: r.case_id,
      dedupeKey: `peer-overdue:${r.id}:${day}`,
    });
    const after = (await c.one<{ n: number }>("SELECT count(*)::int n FROM notifications WHERE dedupe_key=$1", [`peer-overdue:${r.id}:${day}`]))!.n;
    if (after > before) notified++;
  }
  if (rows.length) {
    if (await notify(c, {
      hospitalId: actor.hospitalId, roleId: "DEPT_HEAD", category: "peer_review", priority: "high",
      title: `${rows.length} peer review(s) overdue`, body: rows.slice(0, 10).map((r) => r.case_no).join(", "),
      link: "/peer-review/cases?overdue=1", dedupeKey: `peer-overdue-head:${actor.hospitalId}:${day}`,
    })) notified++;
  }
  return { overdue: rows.length, notified, summary: `${rows.length} overdue peer review(s) · ${notified} notification(s) sent` };
}

export type { Queryable };
