"use server";

import { formObject, runAction } from "@/server/action";
import { actorFor } from "@/server/auth";
import { cancelCase, runSamplingNow, saveRule, selectCaseManually } from "@/server/peer/selection";
import { assignReviewer, autoAssignNow, cancelAssignment, reassignReviewer } from "@/server/peer/assignment";
import { classifyReview, startReview, submitBlindReview } from "@/server/peer/review";
import { closeCase, closeDiscrepancy, recordAdjudication, startAdjudication } from "@/server/peer/adjudication";

const PATHS = ["/peer-review", "/peer-review/cases", "/peer-review/my", "/peer-review/discrepancies"];
const withCase = (id: string) => [...PATHS, `/peer-review/cases/${id}`];

export async function runSamplingAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => runSamplingNow(await actorFor("peer.configure"), f.rule_id || undefined), { revalidate: PATHS });
}
export async function autoAssignAction() {
  return runAction(async () => autoAssignNow(await actorFor("peer.assign")), { revalidate: PATHS });
}
export async function selectCaseAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => selectCaseManually(await actorFor(), {
    reportId: f.report_id, source: f.source, reason: f.reason, blind: f.blind === "on", dueDays: Number(f.due_days || 7),
  }), { revalidate: PATHS });
}
export async function assignAction(caseId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => assignReviewer(await actorFor("peer.assign"), caseId, f.reviewer_id, f.reason), { revalidate: withCase(caseId) });
}
export async function reassignAction(caseId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => reassignReviewer(await actorFor("peer.assign"), caseId, f.reviewer_id, f.reason), { revalidate: withCase(caseId) });
}
export async function cancelAssignmentAction(caseId: string, reason: string) {
  return runAction(async () => cancelAssignment(await actorFor("peer.assign"), caseId, reason), { revalidate: withCase(caseId) });
}
export async function cancelCaseAction(caseId: string, reason: string) {
  return runAction(async () => cancelCase(await actorFor("peer.configure"), caseId, reason), { revalidate: withCase(caseId), message: "Case cancelled." });
}
export async function startReviewAction(caseId: string) {
  return runAction(async () => startReview(await actorFor("peer.review"), caseId), { revalidate: withCase(caseId) });
}
export async function submitReviewAction(caseId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => submitBlindReview(await actorFor("peer.review"), caseId, {
    findings: f.findings, interpretation: f.interpretation, impression: f.impression, recommendations: f.recommendations, completeness: Number(f.completeness),
  }), { revalidate: withCase(caseId) });
}
export async function classifyAction(caseId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => classifyReview(await actorFor("peer.review"), caseId, {
    level: f.level, disagreementType: f.disagreement_type, clinicalSignificance: f.clinical_significance, potentialImpact: f.potential_impact,
    comments: f.comments, learningPoints: f.learning_points, escalationRequired: f.escalation_required === "on",
  }), { revalidate: withCase(caseId) });
}
export async function startAdjudicationAction(discId: string, caseId: string) {
  return runAction(async () => startAdjudication(await actorFor("peer.adjudicate"), discId), { revalidate: withCase(caseId) });
}
export async function adjudicateAction(discId: string, caseId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => recordAdjudication(await actorFor("peer.adjudicate"), discId, {
    outcome: f.outcome as "upheld" | "not_upheld", finalLevel: f.final_level, notes: f.notes, learningPoints: f.learning_points,
    createCapa: f.capa_problem ? { problem: f.capa_problem, ownerUserId: f.capa_owner, targetDate: f.capa_target } : null,
  }), { revalidate: withCase(caseId) });
}
export async function closeDiscrepancyAction(discId: string, caseId: string, feedback: string) {
  return runAction(async () => closeDiscrepancy(await actorFor("peer.adjudicate"), discId, feedback), { revalidate: withCase(caseId) });
}
export async function closeCaseAction(caseId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => closeCase(await actorFor("peer.configure"), caseId, f.feedback), { revalidate: withCase(caseId) });
}
export async function saveRuleAction(id: string | null, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => saveRule(await actorFor("peer.configure"), id, {
    name: f.name, method: f.method, modalityId: f.modality_id || null, percentage: f.percentage ? Number(f.percentage) : null,
    sampleSize: f.sample_size ? Number(f.sample_size) : null, lookbackDays: Number(f.lookback_days || 7), blind: f.blind === "on",
    dueDays: Number(f.due_days || 7), isActive: f.is_active === "on",
  }), { revalidate: ["/peer-review/rules"] });
}
