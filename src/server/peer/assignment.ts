import "server-only";
import { localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { db, tx, type Queryable } from "../db";
import { assertPerm, audit, getSetting, invalid, notify, notifyPractitioner, type Actor } from "../core";
import { transition } from "../workflow";
import { conflict, liveAssignment, loadCase, requireText, type PeerCaseRow } from "./common";

export type ReviewerOption = {
  id: string; name: string; subspecialization: string | null; modalities: string[]; availability: string;
  open: number; capacity: number; modalityMatch: boolean; subspecialtyMatch: boolean; eligible: boolean; reasons: string[];
};

/**
 * Every radiologist with the exclusion reasons that apply for this case, eligible ones first, ranked by
 * modality match, subspecialty match, then lowest open peer-review workload.
 * Exclusions: original radiologist (never), unavailable, conflict of interest (verified the report or is assigned
 * to this study's reporting task), no peer.review permission, at capacity (setting peer.reviewer_max_open), current reviewer.
 */
export async function eligibleReviewersFor(c: Queryable, hospitalId: string, pc: PeerCaseRow): Promise<ReviewerOption[]> {
  const capacity = Number(await getSetting<number>(c, hospitalId, "peer.reviewer_max_open", 5));
  const ctx = (await c.one<{ modality_id: string; verifier_id: string | null; author_sub: string | null; task_assignee: string | null }>(
    `SELECT s.modality_id, r.verifier_id, ap.subspecialization author_sub,
       (SELECT t.assigned_to FROM reporting_tasks t WHERE t.study_id=s.id AND t.status<>'CANCELLED' LIMIT 1) task_assignee
     FROM peer_review_cases pc JOIN studies s ON s.id=pc.study_id JOIN radiology_reports r ON r.id=pc.report_id
     JOIN practitioners ap ON ap.id=pc.original_radiologist_id WHERE pc.id=$1`, [pc.id]))!;
  const live = await liveAssignment(c, pc.id);
  const pracs = await c.query<{ id: string; full_name: string; subspecialization: string | null; modalities: string[]; availability_status: string;
    can_review: boolean; open: number }>(
    `SELECT p.id, p.full_name, p.subspecialization, p.modalities, p.availability_status,
       EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN users u ON u.id=ur.user_id
               WHERE ur.user_id=p.user_id AND u.is_active AND rp.permission_id='peer.review') can_review,
       (SELECT count(*)::int FROM peer_review_assignments a WHERE a.reviewer_id=p.id AND a.status IN ('ASSIGNED','IN_PROGRESS')) open
     FROM practitioners p WHERE p.hospital_id=$1 ORDER BY p.full_name`, [hospitalId]);
  const out = pracs.map((p): ReviewerOption => {
    const reasons: string[] = [];
    if (p.id === pc.original_radiologist_id) reasons.push("Original reporting radiologist (cannot review own case)");
    if (live && live.reviewer_id === p.id) reasons.push("Currently assigned to this case");
    if (p.availability_status !== "available") reasons.push(`Unavailable (${label(p.availability_status)})`);
    if (ctx.verifier_id && ctx.verifier_id === p.id) reasons.push("Conflict of interest: verified the original report");
    if (ctx.task_assignee && ctx.task_assignee === p.id && p.id !== pc.original_radiologist_id) {
      reasons.push("Conflict of interest: assigned to this study's reporting task");
    }
    if (!p.can_review) reasons.push("No peer-review permission");
    if (p.open >= capacity) reasons.push(`At capacity (${p.open}/${capacity} open reviews)`);
    return {
      id: p.id, name: p.full_name, subspecialization: p.subspecialization, modalities: p.modalities, availability: p.availability_status,
      open: p.open, capacity, modalityMatch: p.modalities.includes(ctx.modality_id),
      subspecialtyMatch: !!p.subspecialization && p.subspecialization === ctx.author_sub, eligible: reasons.length === 0, reasons,
    };
  });
  return out.sort((a, b) =>
    Number(b.eligible) - Number(a.eligible) || Number(b.modalityMatch) - Number(a.modalityMatch) ||
    Number(b.subspecialtyMatch) - Number(a.subspecialtyMatch) || a.open - b.open || a.name.localeCompare(b.name));
}

export async function eligibleReviewers(actor: Actor, caseId: string) {
  assertPerm(actor, "peer.assign");
  const pc = await loadCase(db, actor, caseId);
  return eligibleReviewersFor(db, actor.hospitalId, pc);
}

async function createAssignment(c: Queryable, actor: Actor, pc: PeerCaseRow, reviewerId: string, method: "manual" | "auto", reason?: string | null) {
  const options = await eligibleReviewersFor(c, actor.hospitalId, pc);
  const opt = options.find((o) => o.id === reviewerId);
  if (!opt) throw invalid("Choose a reviewer from the list.");
  if (!opt.eligible) throw conflict("REVIEWER_NOT_ELIGIBLE", `${opt.name} cannot review this case: ${opt.reasons.join("; ")}. Choose another reviewer.`);
  const asg = await c.one<{ id: string }>(
    `INSERT INTO peer_review_assignments (case_id, reviewer_id, assigned_by, method, due_at) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [pc.id, reviewerId, actor.userId || null, method, pc.due_at]);
  await transition(c, actor, "peer_case", pc.id, "ASSIGNED", {
    allowSame: true, summary: `Peer-review case ${pc.case_no} assigned to a reviewer (${method})${reason ? `: ${reason}` : ""}`,
    details: { assignment_id: asg!.id, reviewer_id: reviewerId, method },
  });
  await notifyPractitioner(c, reviewerId, {
    hospitalId: actor.hospitalId, category: "peer_review", title: `Peer review ${pc.case_no} assigned to you`,
    body: `Due ${localDateStr(pc.due_at)}${pc.blind ? " · blind review" : ""}`, link: `/peer-review/cases/${pc.id}`,
    entityType: "peer_case", entityId: pc.id, dedupeKey: `peer-assigned:${asg!.id}`,
  });
  return asg!.id;
}

/** Manual assignment (peer.assign). The case must be Selected (no live reviewer). */
export async function assignReviewer(actor: Actor, caseId: string, reviewerId: string, reason?: string | null) {
  assertPerm(actor, "peer.assign");
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    if (pc.status !== "SELECTED") {
      throw conflict("NOT_SELECTABLE", `Case ${pc.case_no} is ${label(pc.status).toLowerCase()}; only selected cases can be assigned. Use “Reassign” to change the reviewer.`);
    }
    if (await liveAssignment(c, caseId)) throw conflict("ALREADY_ASSIGNED", "This case already has a reviewer. Use “Reassign”.");
    await createAssignment(c, actor, pc, reviewerId, "manual", reason);
    return { message: "Reviewer assigned." };
  });
}

/**
 * Job entry point: auto-assign every SELECTED case (earliest due first) to the top-ranked eligible reviewer.
 * Cases with no eligible reviewer are left Selected and the department head is told once per day.
 *
 *   autoAssign(c: Queryable, actor: Actor, now?: Date): Promise<{ assigned; unassigned; summary }>
 */
export async function autoAssign(c: Queryable, actor: Actor, now: Date = new Date()) {
  assertPerm(actor, "peer.assign");
  const cases = await c.query<PeerCaseRow>(
    "SELECT * FROM peer_review_cases WHERE hospital_id=$1 AND status='SELECTED' ORDER BY due_at, created_at FOR UPDATE", [actor.hospitalId]);
  let assigned = 0;
  const stuck: string[] = [];
  for (const pc of cases) {
    if (await liveAssignment(c, pc.id)) continue;
    const best = (await eligibleReviewersFor(c, actor.hospitalId, pc)).find((o) => o.eligible);
    if (!best) { stuck.push(pc.case_no); continue; }
    await createAssignment(c, actor, pc, best.id, "auto");
    assigned++;
  }
  if (stuck.length) {
    await notify(c, {
      hospitalId: actor.hospitalId, roleId: "DEPT_HEAD", category: "peer_review", priority: "high",
      title: `${stuck.length} peer-review case(s) have no eligible reviewer`,
      body: `${stuck.slice(0, 10).join(", ")}. All reviewers are excluded (author, unavailable, conflict or at capacity). Assign manually or raise capacity.`,
      link: "/peer-review/cases?status=SELECTED", dedupeKey: `peer-noreviewer:${actor.hospitalId}:${localDateStr(now)}`,
    });
  }
  return { assigned, unassigned: stuck.length, summary: `${assigned} case(s) auto-assigned · ${stuck.length} without an eligible reviewer` };
}

export async function autoAssignNow(actor: Actor) {
  assertPerm(actor, "peer.assign");
  return tx(async (c) => {
    const r = await autoAssign(c, actor);
    return { data: r, message: r.summary };
  });
}

async function cancelLive(c: Queryable, caseId: string, reason: string) {
  const a = await liveAssignment(c, caseId);
  if (!a) throw conflict("NO_ASSIGNMENT", "This case has no active reviewer assignment.");
  const res = await c.one("SELECT 1 FROM peer_review_results WHERE assignment_id=$1", [a.id]);
  if (res) throw conflict("REVIEW_SUBMITTED", "The reviewer has already submitted their review; the assignment can no longer be changed.");
  await c.query("UPDATE peer_review_assignments SET status='CANCELLED', cancel_reason=$2 WHERE id=$1", [a.id, reason]);
  return a;
}

/** Replace the reviewer (e.g. reviewer unavailable). Cancels the live assignment with the reason. */
export async function reassignReviewer(actor: Actor, caseId: string, reviewerId: string, reason: string) {
  assertPerm(actor, "peer.assign");
  const why = requireText(reason, "Reason for reassignment", 5);
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    if (!["ASSIGNED", "IN_REVIEW"].includes(pc.status)) throw conflict("NOT_ASSIGNED", `Case ${pc.case_no} is ${label(pc.status).toLowerCase()} and has no reviewer to replace.`);
    const old = await cancelLive(c, caseId, `Reassigned: ${why}`);
    if (old.reviewer_id === reviewerId) throw invalid("Choose a different reviewer.");
    await audit(c, actor, "peer_assignment.cancel", "peer_case", caseId, `Reviewer assignment cancelled (reassignment): ${why}`, { assignment_id: old.id });
    await createAssignment(c, actor, pc, reviewerId, "manual", why);
    await notifyPractitioner(c, old.reviewer_id, {
      hospitalId: actor.hospitalId, category: "peer_review", title: `Peer review ${pc.case_no} reassigned`, body: why, link: "/peer-review/my",
    });
    return { message: "Reviewer reassigned." };
  });
}

/** Cancel the live assignment; the case returns to Selected for a new reviewer. */
export async function cancelAssignment(actor: Actor, caseId: string, reason: string) {
  assertPerm(actor, "peer.assign");
  const why = requireText(reason, "Reason", 5);
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    const old = await cancelLive(c, caseId, why);
    await transition(c, actor, "peer_case", caseId, "SELECTED", {
      summary: `Peer-review case ${pc.case_no}: reviewer assignment cancelled (${why}); back to Selected`, details: { assignment_id: old.id, reason: why },
    });
    await notifyPractitioner(c, old.reviewer_id, {
      hospitalId: actor.hospitalId, category: "peer_review", title: `Peer review ${pc.case_no} withdrawn from you`, body: why, link: "/peer-review/my",
    });
    return { message: "Assignment cancelled. The case is back in Selected." };
  });
}
