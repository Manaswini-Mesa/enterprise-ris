import "server-only";
import { db, tx, type Queryable } from "../db";
import { assertAnyPerm, assertPerm, audit, invalid, type Actor } from "../core";
import { closeStudyIfDone, createPeerCase, transition } from "../workflow";
import { conflict, loadCase, liveAssignment, requireText } from "./common";

export const MANUAL_SOURCES = ["manual", "complaint", "followup"] as const;

/** Published reports matching report no. / accession / patient name or MRN, with their peer-review state. */
export async function searchReportsForSelection(actor: Actor, q: string) {
  assertAnyPerm(actor, "peer.configure", "peer.assign");
  const needle = q.trim();
  if (needle.length < 2) return [];
  return db.query<{
    id: string; report_no: string; accession_no: string; modality_id: string; procedure_name: string; published_at: Date;
    patient_mrn: string; live_case: string | null; closed_case: string | null;
  }>(
    `SELECT r.id, r.report_no, s.accession_no, s.modality_id, p.name procedure_name, r.published_at, pt.mrn patient_mrn,
       (SELECT case_no FROM peer_review_cases x WHERE x.report_id=r.id AND x.status NOT IN ('CANCELLED','CLOSED') LIMIT 1) live_case,
       (SELECT case_no FROM peer_review_cases x WHERE x.report_id=r.id AND x.status='CLOSED' ORDER BY closed_at DESC LIMIT 1) closed_case
     FROM radiology_reports r JOIN studies s ON s.id=r.study_id JOIN procedures p ON p.id=s.procedure_id JOIN patients pt ON pt.id=r.patient_id
     WHERE r.hospital_id=$1 AND r.status='PUBLISHED'
       AND (r.report_no ILIKE $2 OR s.accession_no ILIKE $2 OR pt.mrn ILIKE $2 OR pt.full_name ILIKE $2)
     ORDER BY r.published_at DESC LIMIT 25`,
    [actor.hospitalId, `%${needle}%`]);
}

/** Manually select a published report for peer review (manual / complaint / follow-up) with a reason. */
export async function selectCaseManually(actor: Actor, p: { reportId: string; source: string; reason: string; blind?: boolean; dueDays?: number }) {
  assertAnyPerm(actor, "peer.configure", "peer.assign");
  if (!(MANUAL_SOURCES as readonly string[]).includes(p.source)) throw invalid("Choose a selection source: manual, complaint or follow-up.");
  const reason = requireText(p.reason, "Selection reason", 5);
  const dueDays = p.dueDays == null || Number.isNaN(p.dueDays) ? 7 : Math.floor(p.dueDays);
  if (dueDays < 1 || dueDays > 60) throw invalid("Due in (days) must be between 1 and 60.");
  return tx(async (c) => {
    const r = await c.one<{ status: string; report_no: string }>("SELECT status, report_no FROM radiology_reports WHERE id=$1 AND hospital_id=$2",
      [p.reportId, actor.hospitalId]);
    if (!r) throw invalid("Choose a report to review.");
    if (r.status !== "PUBLISHED") throw conflict("NOT_ELIGIBLE", `Report ${r.report_no} is not published yet; only published reports can be peer reviewed.`);
    const id = await createPeerCase(c, actor, { reportId: p.reportId, source: p.source, reason, blind: p.blind ?? true, dueDays });
    return { data: id, message: "Case selected for peer review." };
  });
}

type Rule = { id: string; name: string; method: string; modality_id: string | null; percentage: number | null; sample_size: number | null;
  lookback_days: number; blind: boolean; due_days: number };

/** Same deterministic per-report test as the publication-time eligibility check, so re-runs give the same answer. */
const inPercent = (reportId: string, pct: number) => parseInt(reportId.replace(/-/g, "").slice(0, 8), 16) % 10000 < pct * 100;

/**
 * Apply active sampling rules (random, percentage, modality, high_risk) to recently published reports.
 * Job entry point — runs in the caller's transaction. Idempotent: a report with any non-cancelled case is never
 * selected again; random rules top up to `sample_size` per lookback window (cases already created by the rule count).
 *
 *   runSampling(c: Queryable, actor: Actor, now?: Date, ruleId?: string): Promise<{ created; perRule; summary }>
 */
export async function runSampling(c: Queryable, actor: Actor, now: Date = new Date(), ruleId?: string) {
  assertPerm(actor, "peer.configure");
  const rules = await c.query<Rule>(
    `SELECT * FROM peer_review_rules WHERE hospital_id=$1 AND is_active AND method IN ('random','percentage','modality','high_risk')
       AND ($2::uuid IS NULL OR id=$2) ORDER BY CASE method WHEN 'high_risk' THEN 0 WHEN 'modality' THEN 1 WHEN 'percentage' THEN 2 ELSE 3 END, name`,
    [actor.hospitalId, ruleId ?? null]);
  if (ruleId && !rules.length) throw invalid("That rule is not active or cannot be used for sampling (manual/complaint/follow-up rules are applied by hand).");
  const perRule: { rule: string; created: number }[] = [];
  let created = 0;
  for (const rule of rules) {
    const since = new Date(now.getTime() - rule.lookback_days * 86_400_000);
    const candidates = await c.query<{ id: string; has_critical: boolean; modality_id: string }>(
      `SELECT r.id, r.has_critical, s.modality_id FROM radiology_reports r JOIN studies s ON s.id=r.study_id
       WHERE r.hospital_id=$1 AND r.status='PUBLISHED' AND r.published_at >= $2 AND r.published_at <= $3
         AND ($4::text IS NULL OR s.modality_id=$4)
         AND NOT EXISTS (SELECT 1 FROM peer_review_cases x WHERE x.report_id=r.id AND x.status<>'CANCELLED')
       ORDER BY md5(r.id::text || $5::text)`,
      [actor.hospitalId, since, now, rule.method === "modality" ? rule.modality_id : null, rule.id]);
    let picks: typeof candidates = [];
    let reason = "";
    if (rule.method === "high_risk") { picks = candidates.filter((x) => x.has_critical); reason = "High-risk: report contains a critical finding"; }
    else if (rule.method === "percentage" || rule.method === "modality") {
      if (!rule.percentage) continue;
      picks = candidates.filter((x) => inPercent(x.id, Number(rule.percentage)));
      reason = `${rule.percentage}% ${rule.method === "modality" ? `${rule.modality_id} ` : ""}sampling`;
    } else if (rule.method === "random") {
      const already = (await c.one<{ n: number }>(
        "SELECT count(*)::int n FROM peer_review_cases WHERE rule_id=$1 AND status<>'CANCELLED' AND created_at >= $2", [rule.id, since]))!.n;
      const want = Math.max(0, (rule.sample_size ?? 0) - already);
      picks = candidates.slice(0, want);
      reason = `Random sample (${rule.name})`;
    }
    let n = 0;
    for (const pick of picks) {
      // Guard against a concurrent selection of the same report (unique index peer_cases_one_live).
      const live = await c.one("SELECT 1 FROM peer_review_cases WHERE report_id=$1 AND status<>'CANCELLED'", [pick.id]);
      if (live) continue;
      await createPeerCase(c, actor, { reportId: pick.id, source: rule.method, ruleId: rule.id, reason, blind: rule.blind, dueDays: rule.due_days });
      n++;
    }
    perRule.push({ rule: rule.name, created: n });
    created += n;
  }
  await audit(c, actor, "peer.sampling", "peer_rule", ruleId ?? null, `Peer-review sampling run: ${created} case(s) selected`, { perRule });
  return { created, perRule, summary: `${created} case(s) selected (${perRule.map((p) => `${p.rule}: ${p.created}`).join("; ") || "no active sampling rules"})` };
}

/** Service wrapper for the "Run sampling now" button. */
export async function runSamplingNow(actor: Actor, ruleId?: string) {
  assertPerm(actor, "peer.configure");
  return tx(async (c) => {
    const r = await runSampling(c, actor, new Date(), ruleId || undefined);
    return { data: r, message: r.created ? `${r.created} case(s) selected for peer review.` : "Sampling ran: no new eligible reports (nothing is selected twice)." };
  });
}

/** Cancel a case that has not been reviewed yet (SELECTED / ASSIGNED). */
export async function cancelCase(actor: Actor, caseId: string, reason: string) {
  assertPerm(actor, "peer.configure");
  const why = requireText(reason, "Cancellation reason", 5);
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    const a = await liveAssignment(c, caseId);
    if (a) {
      const res = await c.one("SELECT 1 FROM peer_review_results WHERE assignment_id=$1", [a.id]);
      if (res) throw conflict("REVIEW_SUBMITTED", "The reviewer has already submitted; the case can no longer be cancelled.");
      if (pc.status === "IN_REVIEW") throw conflict("IN_REVIEW", "The review is in progress. Cancel the assignment first (case returns to Selected), then cancel the case.");
      await c.query("UPDATE peer_review_assignments SET status='CANCELLED', cancel_reason=$2 WHERE id=$1", [a.id, `Case cancelled: ${why}`]);
    }
    await transition(c, actor, "peer_case", caseId, "CANCELLED", { set: { closed_at: new Date() }, summary: `Peer-review case ${pc.case_no} cancelled: ${why}`, details: { reason: why } });
    await closeStudyIfDone(c, actor, pc.study_id);
  });
}

// ------------------------------------------------------------------ rules

export type RuleInput = {
  name: string; method: string; modalityId?: string | null; percentage?: number | null; sampleSize?: number | null;
  lookbackDays?: number | null; blind: boolean; dueDays: number; isActive: boolean;
};
const METHODS = ["random", "percentage", "modality", "high_risk", "manual", "complaint", "followup"];

function validateRule(p: RuleInput) {
  const name = requireText(p.name, "Rule name", 3);
  if (!METHODS.includes(p.method)) throw invalid("Choose a selection method.");
  if ((p.method === "percentage" || p.method === "modality") && !(Number(p.percentage) > 0 && Number(p.percentage) <= 100)) {
    throw invalid("Percentage must be between 0 and 100.");
  }
  if (p.method === "modality" && !p.modalityId) throw invalid("Choose the modality for a modality rule.");
  if (p.method === "random" && !(Number(p.sampleSize) >= 1 && Number(p.sampleSize) <= 500)) throw invalid("Sample size must be between 1 and 500.");
  const lookback = Math.floor(Number(p.lookbackDays ?? 7));
  if (!(lookback >= 1 && lookback <= 365)) throw invalid("Lookback must be between 1 and 365 days.");
  const due = Math.floor(Number(p.dueDays));
  if (!(due >= 1 && due <= 60)) throw invalid("Due days must be between 1 and 60.");
  return {
    name, method: p.method, modality_id: p.method === "modality" ? p.modalityId : p.modalityId || null,
    percentage: p.method === "percentage" || p.method === "modality" ? Number(p.percentage) : null,
    sample_size: p.method === "random" ? Math.floor(Number(p.sampleSize)) : null, lookback_days: lookback, blind: !!p.blind, due_days: due, is_active: !!p.isActive,
  };
}

export async function listRules(actor: Actor) {
  assertAnyPerm(actor, "peer.read", "peer.configure");
  return db.query<{ id: string; name: string; method: string; modality_id: string | null; percentage: number | null; sample_size: number | null;
    lookback_days: number; blind: boolean; due_days: number; is_active: boolean; cases: number }>(
    `SELECT r.*, (SELECT count(*)::int FROM peer_review_cases c WHERE c.rule_id=r.id) cases
     FROM peer_review_rules r WHERE r.hospital_id=$1 ORDER BY r.is_active DESC, r.name`, [actor.hospitalId]);
}

export async function saveRule(actor: Actor, id: string | null, p: RuleInput) {
  assertPerm(actor, "peer.configure");
  const v = validateRule(p);
  return tx(async (c) => {
    if (id) {
      const old = await c.one<Record<string, unknown>>("SELECT * FROM peer_review_rules WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
      if (!old) throw invalid("Rule not found.");
      await c.query(
        `UPDATE peer_review_rules SET name=$2, method=$3, modality_id=$4, percentage=$5, sample_size=$6, lookback_days=$7, blind=$8, due_days=$9,
           is_active=$10, updated_at=now() WHERE id=$1`,
        [id, v.name, v.method, v.modality_id, v.percentage, v.sample_size, v.lookback_days, v.blind, v.due_days, v.is_active]);
      await audit(c, actor, "peer_rule.update", "peer_rule", id, `Peer-review rule “${v.name}” updated`, { before: old, after: v });
      return { data: id, message: "Rule saved." };
    }
    const row = await c.one<{ id: string }>(
      `INSERT INTO peer_review_rules (hospital_id, name, method, modality_id, percentage, sample_size, lookback_days, blind, due_days, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [actor.hospitalId, v.name, v.method, v.modality_id, v.percentage, v.sample_size, v.lookback_days, v.blind, v.due_days, v.is_active]);
    await audit(c, actor, "peer_rule.create", "peer_rule", row!.id, `Peer-review rule “${v.name}” created`, { after: v });
    return { data: row!.id, message: "Rule created." };
  });
}
