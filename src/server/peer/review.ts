import "server-only";
import { ageFromDob } from "@/lib/time";
import { db, tx, type Queryable } from "../db";
import { assertAnyPerm, assertPerm, audit, can, forbidden, getSetting, invalid, notFound, notify, type Actor } from "../core";
import { transition } from "../workflow";
import { DEFAULT_SCORING, LEVELS, SIGNIFICANT, conflict, liveAssignment, loadCase, optText, requireText, type Level, type ScoringFramework } from "./common";

export async function getScoringFramework(c: Queryable, hospitalId: string): Promise<ScoringFramework> {
  const f = await getSetting<ScoringFramework | null>(c, hospitalId, "peer.scoring", null);
  if (f && Array.isArray(f.levels) && f.levels.length) return f;
  return DEFAULT_SCORING;
}

/** Assignment of the acting reviewer (live first, then the completed one). */
async function myAssignment(c: Queryable, actor: Actor, caseId: string) {
  if (!actor.practitionerId) return null;
  return c.one<{ id: string; status: string; reviewer_id: string; due_at: Date; assigned_at: Date; completed_at: Date | null }>(
    `SELECT id, status, reviewer_id, due_at, assigned_at, completed_at FROM peer_review_assignments
     WHERE case_id=$1 AND reviewer_id=$2 AND status<>'CANCELLED' ORDER BY (status IN ('ASSIGNED','IN_PROGRESS')) DESC, assigned_at DESC LIMIT 1`,
    [caseId, actor.practitionerId]);
}

export async function startReview(actor: Actor, caseId: string) {
  assertPerm(actor, "peer.review");
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    const a = await liveAssignment(c, caseId);
    if (!a || !actor.practitionerId || a.reviewer_id !== actor.practitionerId) throw forbidden("Only the assigned reviewer can start this review.");
    if (a.status === "IN_PROGRESS") return { message: "Review already in progress." };
    await c.query("UPDATE peer_review_assignments SET status='IN_PROGRESS' WHERE id=$1", [a.id]);
    await transition(c, actor, "peer_case", caseId, "IN_REVIEW", { summary: `Peer-review case ${pc.case_no}: review started` });
    return { message: "Review started." };
  });
}

export type ReviewView = Awaited<ReturnType<typeof getReviewView>>;

/**
 * Everything the case page may show to this viewer.
 * BLINDING: while the case is blind and the viewer is the assigned reviewer who has not submitted, the original report
 * text and the original radiologist's identity are NOT returned (study and clinical information only).
 * Original radiologist identity is shown only with peer.individual (or to the radiologist themself).
 * Access: peer.read, the (current or past) assigned reviewer, or the original radiologist once the review is completed (feedback).
 */
export async function getReviewView(actor: Actor, caseId: string) {
  assertAnyPerm(actor, "peer.read", "peer.review");
  const pc = await loadCase(db, actor, caseId);
  const mine = await myAssignment(db, actor, caseId);
  const isAuthor = !!actor.practitionerId && actor.practitionerId === pc.original_radiologist_id;
  const managerView = can(actor, "peer.read");
  const feedbackReady = ["COMPLETED", "ESCALATED", "ADJUDICATED", "CLOSED"].includes(pc.status);
  if (!mine && !managerView && !(isAuthor && feedbackReady)) throw notFound("Peer-review case");
  const viewer: "reviewer" | "author" | "manager" = mine ? "reviewer" : isAuthor && !managerView ? "author" : "manager";

  const result = await db.one<{
    id: string; assignment_id: string; reviewer_id: string; findings: string; interpretation: string | null; impression: string; recommendations: string | null;
    completeness_score: number | null; submitted_at: Date; revealed_at: Date | null; discrepancy_level: Level | null; score: number | null;
    disagreement_type: string | null; clinical_significance: string | null; potential_impact: string | null; comments: string | null;
    learning_points: string | null; escalation_required: boolean; classified_at: Date | null;
  }>(
    `SELECT res.* FROM peer_review_results res JOIN peer_review_assignments a ON a.id=res.assignment_id
     WHERE res.case_id=$1 AND a.status<>'CANCELLED' ORDER BY res.submitted_at DESC LIMIT 1`, [caseId]);
  const viewerSubmitted = !!result && !!mine && result.assignment_id === mine.id;
  const blinded = viewer === "reviewer" && pc.blind && !viewerSubmitted;

  const study = (await db.one<{
    accession_no: string; modality_id: string; procedure_name: string; body_part: string; clinical_indication: string | null; priority: string;
    gender: string; dob: string | null; patient_name: string; mrn: string; completed_at: Date | null; num_series: number; num_images: number; image_source: string;
    report_no: string; published_at: Date | null;
  }>(
    `SELECT s.accession_no, s.modality_id, p.name procedure_name, p.body_part, o.clinical_indication, o.priority, pt.gender, pt.dob,
       pt.full_name patient_name, pt.mrn, s.completed_at, s.num_series, s.num_images, s.image_source, r.report_no, r.published_at
     FROM studies s JOIN procedures p ON p.id=s.procedure_id JOIN radiology_orders o ON o.id=s.order_id JOIN patients pt ON pt.id=s.patient_id
     JOIN radiology_reports r ON r.id=$2 WHERE s.id=$1`, [pc.study_id, pc.report_id]))!;
  const priorStudies = (await db.one<{ n: number }>(
    `SELECT count(*)::int n FROM studies s2 WHERE s2.patient_id=(SELECT patient_id FROM studies WHERE id=$1) AND s2.id<>$1 AND s2.created_at < (SELECT created_at FROM studies WHERE id=$1)`,
    [pc.study_id]))!.n;

  const original = blinded ? null : await db.one<{
    clinical_indication: string | null; examination: string | null; technique: string | null; comparison: string | null; findings: string | null;
    impression: string | null; recommendations: string | null; has_addendum: boolean; has_critical: boolean;
  }>("SELECT clinical_indication, examination, technique, comparison, findings, impression, recommendations, has_addendum, has_critical FROM radiology_reports WHERE id=$1", [pc.report_id]);
  const showAuthor = !blinded && (can(actor, "peer.individual") || isAuthor);
  const author = showAuthor
    ? await db.one<{ id: string; full_name: string }>("SELECT id, full_name FROM practitioners WHERE id=$1", [pc.original_radiologist_id])
    : null;

  // Reviewer identity: visible to managers with peer.assign/peer.individual and to the reviewer; anonymised for the author.
  const assignments = viewer === "author" ? [] : await db.query<{ id: string; reviewer_id: string; reviewer_name: string; status: string; method: string;
    due_at: Date; assigned_at: Date; completed_at: Date | null; cancel_reason: string | null; assigned_by_name: string | null }>(
    `SELECT a.id, a.reviewer_id, p.full_name reviewer_name, a.status, a.method, a.due_at, a.assigned_at, a.completed_at, a.cancel_reason, u.full_name assigned_by_name
     FROM peer_review_assignments a JOIN practitioners p ON p.id=a.reviewer_id LEFT JOIN users u ON u.id=a.assigned_by
     WHERE a.case_id=$1 ORDER BY a.assigned_at`, [caseId]);
  const showReviewerNames = viewer === "reviewer" || can(actor, "peer.assign") || can(actor, "peer.individual") || can(actor, "peer.adjudicate");
  const discrepancies = await db.query<{ id: string; level: string; status: string; original_finding: string | null; reviewer_finding: string | null;
    adjudicator_id: string | null; adjudicator_name: string | null; adjudication_notes: string | null; final_level: string | null; learning_points: string | null;
    feedback: string | null; capa_id: string | null; capa_no: string | null; created_at: Date; adjudicated_at: Date | null; closed_at: Date | null }>(
    `SELECT d.*, p.full_name adjudicator_name, cr.capa_no FROM discrepancy_records d LEFT JOIN practitioners p ON p.id=d.adjudicator_id
     LEFT JOIN capa_records cr ON cr.id=d.capa_id WHERE d.case_id=$1 ORDER BY d.created_at`, [caseId]);
  const history = viewer === "manager" ? await db.query<{ id: number; created_at: Date; user_name: string | null; role_id: string | null; action: string; summary: string | null }>(
    `SELECT id, created_at, user_name, role_id, action, summary FROM audit_logs
     WHERE (entity_type='peer_case' AND entity_id=$1) OR (entity_type='discrepancy' AND entity_id = ANY($2::text[]))
     ORDER BY created_at, id`, [caseId, discrepancies.map((d) => d.id)]) : [];
  const live = await liveAssignment(db, caseId);
  const framework = await getScoringFramework(db, actor.hospitalId);

  return {
    case: { ...pc, original_radiologist_id: showAuthor ? pc.original_radiologist_id : null }, viewer, blinded, isAssignee: !!mine && !!live && live.id === mine.id, myAssignment: mine, viewerSubmitted,
    study: {
      ...study,
      patient_name: viewer === "manager" ? study.patient_name : null, mrn: viewer === "manager" ? study.mrn : null,
      age: ageFromDob(study.dob), dob: undefined, priorStudies,
    },
    original, author, authorHidden: !showAuthor,
    result: viewer === "author" && result ? { ...result, reviewer_id: null } : result,
    assignments: assignments.map((a) => ({ ...a, reviewer_name: showReviewerNames ? a.reviewer_name : "Reviewer (anonymised)" })),
    liveAssignment: live, discrepancies, history, framework,
  };
}

export async function submitBlindReview(actor: Actor, caseId: string, p: {
  findings: string; interpretation?: string | null; impression: string; recommendations?: string | null; completeness: number;
}) {
  assertPerm(actor, "peer.review");
  const findings = requireText(p.findings, "Findings", 5);
  const impression = requireText(p.impression, "Impression", 3);
  const completeness = Math.floor(Number(p.completeness));
  if (!(completeness >= 1 && completeness <= 5)) throw invalid("Rate the completeness of the original study information from 1 to 5.");
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    const a = await liveAssignment(c, caseId);
    if (!a || !actor.practitionerId || a.reviewer_id !== actor.practitionerId) throw forbidden("Only the assigned reviewer can submit this review.");
    if (await c.one("SELECT 1 FROM peer_review_results WHERE assignment_id=$1", [a.id])) throw conflict("ALREADY_SUBMITTED", "You have already submitted this review.");
    if (a.status === "ASSIGNED") {
      await c.query("UPDATE peer_review_assignments SET status='IN_PROGRESS' WHERE id=$1", [a.id]);
      await transition(c, actor, "peer_case", caseId, "IN_REVIEW", { summary: `Peer-review case ${pc.case_no}: review started` });
    }
    const now = new Date();
    await c.query(
      `INSERT INTO peer_review_results (case_id, assignment_id, reviewer_id, findings, interpretation, impression, recommendations, completeness_score, submitted_at, revealed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
      [caseId, a.id, a.reviewer_id, findings, optText(p.interpretation), impression, optText(p.recommendations), completeness, now]);
    await audit(c, actor, "peer_review.submit", "peer_case", caseId,
      `Peer-review case ${pc.case_no}: ${pc.blind ? "blind " : ""}review submitted; original report revealed for comparison`);
    return { message: "Review submitted. The original report is now shown for comparison — classify any discrepancy." };
  });
}

export async function classifyReview(actor: Actor, caseId: string, p: {
  level: string; disagreementType?: string | null; clinicalSignificance?: string | null; potentialImpact?: string | null;
  comments?: string | null; learningPoints?: string | null; escalationRequired?: boolean;
}) {
  assertPerm(actor, "peer.review");
  if (!(LEVELS as readonly string[]).includes(p.level)) throw invalid("Choose a discrepancy level.");
  const level = p.level as Level;
  if (level !== "none" && !optText(p.disagreementType)) throw invalid("Describe the type of disagreement.");
  if (level !== "none" && !optText(p.clinicalSignificance)) throw invalid("State the clinical significance.");
  if (SIGNIFICANT.includes(level) && !optText(p.comments)) throw invalid("Major and critical discrepancies need comments explaining the disagreement.");
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    const a = await liveAssignment(c, caseId);
    if (!a || !actor.practitionerId || a.reviewer_id !== actor.practitionerId) throw forbidden("Only the assigned reviewer can classify this review.");
    const res = await c.one<{ id: string; impression: string; classified_at: Date | null }>(
      "SELECT id, impression, classified_at FROM peer_review_results WHERE assignment_id=$1", [a.id]);
    if (!res) throw conflict("NOT_SUBMITTED", "Submit your independent review before classifying (the original report is revealed after submission).");
    if (res.classified_at) throw conflict("ALREADY_CLASSIFIED", "This review has already been classified.");
    const fw = await getScoringFramework(c, actor.hospitalId);
    const score = fw.levels.find((l) => l.level === level)?.score ?? DEFAULT_SCORING.levels.find((l) => l.level === level)!.score;
    const escalate = !!p.escalationRequired || SIGNIFICANT.includes(level);
    const now = new Date();
    await c.query(
      `UPDATE peer_review_results SET discrepancy_level=$2, score=$3, disagreement_type=$4, clinical_significance=$5, potential_impact=$6,
         comments=$7, learning_points=$8, escalation_required=$9, classified_at=$10 WHERE id=$1`,
      [res.id, level, score, optText(p.disagreementType), optText(p.clinicalSignificance), optText(p.potentialImpact), optText(p.comments),
       optText(p.learningPoints), escalate, now]);
    await c.query("UPDATE peer_review_assignments SET status='COMPLETED', completed_at=$2 WHERE id=$1", [a.id, now]);
    await transition(c, actor, "peer_case", caseId, "COMPLETED", {
      summary: `Peer-review case ${pc.case_no}: classified “${level}” (score ${score}, ${fw.name})`, details: { level, score },
    });
    let discrepancyId: string | null = null;
    if (level !== "none") {
      const orig = await c.one<{ impression: string | null }>("SELECT impression FROM radiology_reports WHERE id=$1", [pc.report_id]);
      const d = await c.one<{ id: string }>(
        `INSERT INTO discrepancy_records (hospital_id, case_id, result_id, level, original_finding, reviewer_finding)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [actor.hospitalId, caseId, res.id, level, orig?.impression ?? null, res.impression]);
      discrepancyId = d!.id;
      await audit(c, actor, "discrepancy.create", "discrepancy", d!.id,
        `Reviewer disagreement (${level}) recorded for ${pc.case_no}${SIGNIFICANT.includes(level) ? " — pending adjudication" : ""}`);
    }
    if (escalate) {
      await transition(c, actor, "peer_case", caseId, "ESCALATED", {
        summary: `Peer-review case ${pc.case_no} escalated: reviewer disagreement (${level}), pending adjudication`,
      });
      await notify(c, {
        hospitalId: actor.hospitalId, roleId: "DEPT_HEAD", category: "peer_review", priority: level === "critical" ? "critical" : "high",
        title: `Peer review ${pc.case_no}: ${level} reviewer disagreement pending adjudication`,
        body: "A reviewer disagreement is not a confirmed error until adjudicated.", link: `/peer-review/cases/${caseId}`,
        entityType: "peer_case", entityId: caseId, dedupeKey: `peer-escalated:${caseId}`,
      });
    }
    return {
      data: { discrepancyId, escalated: escalate },
      message: escalate ? "Classified and escalated: reviewer disagreement, pending adjudication." : "Classification saved. Review completed.",
    };
  });
}

/** Reviewer's own queue (assignments of the acting practitioner). */
export async function myQueue(actor: Actor) {
  assertPerm(actor, "peer.review");
  if (!actor.practitionerId) return { open: [], done: [] };
  const rows = await db.query<{ case_id: string; case_no: string; status: string; case_status: string; due_at: Date; assigned_at: Date; completed_at: Date | null;
    blind: boolean; modality_id: string; procedure_name: string; priority: string; submitted: boolean; level: string | null }>(
    `SELECT pc.id case_id, pc.case_no, a.status, pc.status case_status, a.due_at, a.assigned_at, a.completed_at, pc.blind, s.modality_id, p.name procedure_name,
       o.priority, (res.id IS NOT NULL) submitted, res.discrepancy_level level
     FROM peer_review_assignments a JOIN peer_review_cases pc ON pc.id=a.case_id JOIN studies s ON s.id=pc.study_id
     JOIN procedures p ON p.id=s.procedure_id JOIN radiology_orders o ON o.id=s.order_id
     LEFT JOIN peer_review_results res ON res.assignment_id=a.id
     WHERE a.reviewer_id=$1 AND pc.hospital_id=$2 AND a.status<>'CANCELLED' ORDER BY a.due_at`, [actor.practitionerId, actor.hospitalId]);
  return { open: rows.filter((r) => r.status === "ASSIGNED" || r.status === "IN_PROGRESS"), done: rows.filter((r) => r.status === "COMPLETED") };
}

/** Feedback on the actor's own reports (reviewer anonymised; only once the review is completed). */
export async function myFeedback(actor: Actor) {
  assertAnyPerm(actor, "peer.review", "peer.read");
  if (!actor.practitionerId) return [];
  return db.query<{ case_id: string; case_no: string; case_status: string; modality_id: string; procedure_name: string; level: string | null;
    classified_at: Date | null; comments: string | null; learning_points: string | null; disc_status: string | null; final_level: string | null;
    adjudication_notes: string | null; disc_learning: string | null; feedback: string | null }>(
    `SELECT pc.id case_id, pc.case_no, pc.status case_status, s.modality_id, p.name procedure_name, res.discrepancy_level level, res.classified_at,
       res.comments, res.learning_points, d.status disc_status, d.final_level, d.adjudication_notes, d.learning_points disc_learning, d.feedback
     FROM peer_review_cases pc JOIN studies s ON s.id=pc.study_id JOIN procedures p ON p.id=s.procedure_id
     JOIN peer_review_results res ON res.case_id=pc.id AND res.classified_at IS NOT NULL
     LEFT JOIN discrepancy_records d ON d.result_id=res.id
     WHERE pc.original_radiologist_id=$1 AND pc.hospital_id=$2 AND pc.status IN ('COMPLETED','ESCALATED','ADJUDICATED','CLOSED')
     ORDER BY res.classified_at DESC`, [actor.practitionerId, actor.hospitalId]);
}

