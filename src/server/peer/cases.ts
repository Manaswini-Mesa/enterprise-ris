import "server-only";
import { db } from "../db";
import { assertPerm, can, type Actor } from "../core";

/** Case list for peer.read. The original radiologist's name is returned only with peer.individual. */
export async function listCases(actor: Actor, f: { status?: string; source?: string; modality?: string; overdue?: boolean } = {}) {
  assertPerm(actor, "peer.read");
  const params: unknown[] = [actor.hospitalId];
  const where = ["pc.hospital_id=$1"];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace("?", `$${params.length}`)); };
  if (f.status) add("pc.status=?", f.status);
  if (f.source) add("pc.source=?", f.source);
  if (f.modality) add("s.modality_id=?", f.modality);
  if (f.overdue) where.push("a.id IS NOT NULL AND a.due_at < now()");
  const rows = await db.query<{ id: string; case_no: string; status: string; source: string; selection_reason: string | null; blind: boolean;
    due_at: Date; created_at: Date; modality_id: string; procedure_name: string; accession_no: string; author_id: string; author_name: string;
    reviewer_name: string | null; asg_due: Date | null; level: string | null }>(
    `SELECT pc.id, pc.case_no, pc.status, pc.source, pc.selection_reason, pc.blind, pc.due_at, pc.created_at, s.modality_id, p.name procedure_name,
       s.accession_no, pc.original_radiologist_id author_id, ap.full_name author_name, rp.full_name reviewer_name, a.due_at asg_due,
       (SELECT res.discrepancy_level FROM peer_review_results res WHERE res.case_id=pc.id AND res.classified_at IS NOT NULL ORDER BY res.classified_at DESC LIMIT 1) level
     FROM peer_review_cases pc JOIN studies s ON s.id=pc.study_id JOIN procedures p ON p.id=s.procedure_id
     JOIN practitioners ap ON ap.id=pc.original_radiologist_id
     LEFT JOIN peer_review_assignments a ON a.case_id=pc.id AND a.status IN ('ASSIGNED','IN_PROGRESS')
     LEFT JOIN practitioners rp ON rp.id=a.reviewer_id
     WHERE ${where.join(" AND ")} ORDER BY pc.created_at DESC`, params);
  const named = can(actor, "peer.individual");
  const reviewerNamed = named || can(actor, "peer.assign");
  const now = Date.now();
  return rows.map((r) => ({
    ...r, author_name: named || r.author_id === actor.practitionerId ? r.author_name : null,
    reviewer_name: r.reviewer_name ? (reviewerNamed ? r.reviewer_name : "Assigned") : null,
    overdue: !!r.asg_due && new Date(r.asg_due).getTime() < now,
  }));
}
