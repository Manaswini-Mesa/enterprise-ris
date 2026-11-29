import "server-only";
import { localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { db, tx, type Queryable } from "../db";
import {
  AppError, assertAnyPerm, assertPerm, audit, can, forbidden, invalid, nextNo, notFound, notify, type Actor,
} from "../core";
import { transition } from "../workflow";
import { assertDate, optText, rangeInstants, requireText } from "./common";
import { insertCapa, type Severity } from "./capa";

export const AUDIT_CATEGORIES = [
  "documentation", "report_completeness", "turnaround", "patient_identification", "protocol_compliance",
  "critical_communication", "equipment_maintenance", "scheduling_accuracy", "peer_review_compliance",
] as const;
export const GRADES = ["observation", "minor", "major", "critical"] as const;

export type AuditRow = {
  id: string; audit_no: string; title: string; objective: string; category: string; checklist_id: string | null; status: string;
  auditor_user_id: string | null; due_date: string; period_from: string | null; period_to: string | null; summary: string | null;
  cancel_reason: string | null; created_by: string | null; created_at: Date; completed_at: Date | null; closed_at: Date | null;
};
export type FindingRow = {
  id: string; audit_id: string; study_id: string | null; checklist_item: string; result: "pass" | "fail" | "na"; grade: string | null;
  description: string | null; evidence: string | null; status: string; dispute_note: string | null; resolution_note: string | null;
  created_at: Date; updated_at: Date; created_by_name: string | null; capa_id: string | null; capa_no: string | null;
};

async function loadAudit(c: Queryable, actor: Actor, id: string, lock = false) {
  const a = await c.one<AuditRow>(`SELECT * FROM qa_audits WHERE id=$1 AND hospital_id=$2 ${lock ? "FOR UPDATE" : ""}`, [id, actor.hospitalId]);
  if (!a) throw notFound("Audit");
  return a;
}
/** Auditor of record or QA manager. */
function assertAuditWork(actor: Actor, a: AuditRow) {
  if (can(actor, "qa.audit.manage")) return;
  if (can(actor, "qa.audit.perform") && a.auditor_user_id === actor.userId) return;
  throw forbidden("Only the assigned auditor or a QA manager can work on this audit.");
}
async function checklistItems(c: Queryable, checklistId: string | null): Promise<{ key: string; label: string }[]> {
  if (!checklistId) return [];
  const r = await c.one<{ items: { key: string; label: string }[] }>("SELECT items FROM qa_checklists WHERE id=$1", [checklistId]);
  return r?.items ?? [];
}

// ------------------------------------------------------------------ reads

export async function listAudits(actor: Actor, f: { status?: string; category?: string } = {}) {
  assertPerm(actor, "qa.read");
  const params: unknown[] = [actor.hospitalId];
  const where = ["a.hospital_id=$1"];
  if (f.status) { params.push(f.status); where.push(`a.status=$${params.length}`); }
  if (f.category) { params.push(f.category); where.push(`a.category=$${params.length}`); }
  return db.query<AuditRow & { auditor_name: string | null; samples: number; findings: number; fails: number; open_findings: number }>(
    `SELECT a.*, u.full_name auditor_name,
       (SELECT count(*)::int FROM qa_audit_samples s WHERE s.audit_id=a.id) samples,
       (SELECT count(*)::int FROM qa_findings f WHERE f.audit_id=a.id) findings,
       (SELECT count(*)::int FROM qa_findings f WHERE f.audit_id=a.id AND f.result='fail') fails,
       (SELECT count(*)::int FROM qa_findings f WHERE f.audit_id=a.id AND f.status IN ('OPEN','REOPENED','DISPUTED')) open_findings
     FROM qa_audits a LEFT JOIN users u ON u.id=a.auditor_user_id
     WHERE ${where.join(" AND ")} ORDER BY CASE a.status WHEN 'IN_PROGRESS' THEN 0 WHEN 'PLANNED' THEN 1 WHEN 'COMPLETED' THEN 2 ELSE 3 END, a.due_date`, params);
}

export async function getAudit(actor: Actor, id: string) {
  assertPerm(actor, "qa.read");
  const a = await loadAudit(db, actor, id);
  const meta = await db.one<{ auditor_name: string | null; checklist_name: string | null; creator_name: string | null }>(
    `SELECT u.full_name auditor_name, cl.name checklist_name, cr.full_name creator_name FROM qa_audits a
     LEFT JOIN users u ON u.id=a.auditor_user_id LEFT JOIN qa_checklists cl ON cl.id=a.checklist_id LEFT JOIN users cr ON cr.id=a.created_by
     WHERE a.id=$1`, [id]);
  const items = await checklistItems(db, a.checklist_id);
  const samples = await db.query<{ id: string; study_id: string; accession_no: string; modality_id: string; procedure_name: string;
    published_at: Date | null; report_no: string | null; skip_reason: string | null; selection_method: string | null; added_at: Date }>(
    `SELECT s.id, s.study_id, st.accession_no, st.modality_id, p.name procedure_name, r.published_at, r.report_no, s.skip_reason, s.selection_method, s.added_at
     FROM qa_audit_samples s JOIN studies st ON st.id=s.study_id JOIN procedures p ON p.id=st.procedure_id
     LEFT JOIN radiology_reports r ON r.study_id=st.id
     WHERE s.audit_id=$1 ORDER BY s.added_at, st.accession_no`, [id]);
  const findings = await db.query<FindingRow>(
    `SELECT f.*, u.full_name created_by_name, c.id capa_id, c.capa_no FROM qa_findings f
     LEFT JOIN users u ON u.id=f.created_by
     LEFT JOIN LATERAL (SELECT id, capa_no FROM capa_records WHERE finding_id=f.id ORDER BY created_at DESC LIMIT 1) c ON true
     WHERE f.audit_id=$1 ORDER BY f.created_at`, [id]);
  const history = await db.query<{ id: number; created_at: Date; user_name: string | null; summary: string | null }>(
    "SELECT id, created_at, user_name, summary FROM audit_logs WHERE entity_type IN ('qa_audit') AND entity_id=$1 ORDER BY created_at, id", [id]);
  const missing = missingFindings(items, samples, findings);
  return { audit: { ...a, ...meta }, items, samples, findings, history, missing };
}

function missingFindings(items: { label: string }[], samples: { study_id: string; skip_reason: string | null }[], findings: { study_id: string | null; checklist_item: string }[]) {
  let n = 0;
  for (const s of samples) {
    if (s.skip_reason) continue;
    for (const it of items) if (!findings.some((f) => f.study_id === s.study_id && f.checklist_item === it.label)) n++;
  }
  return n;
}

export async function auditFormOptions(actor: Actor) {
  assertPerm(actor, "qa.read");
  const [checklists, auditors, modalities] = await Promise.all([
    db.query<{ id: string; category: string; name: string }>(
      "SELECT id, category, name FROM qa_checklists WHERE hospital_id=$1 AND is_active ORDER BY category, name", [actor.hospitalId]),
    db.query<{ id: string; full_name: string }>(
      `SELECT DISTINCT u.id, u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN role_permissions rp ON rp.role_id=ur.role_id
       WHERE u.hospital_id=$1 AND u.is_active AND rp.permission_id='qa.audit.perform' ORDER BY u.full_name`, [actor.hospitalId]),
    db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id"),
  ]);
  return { checklists, auditors, modalities };
}

// ------------------------------------------------------------------ lifecycle

export async function createAudit(actor: Actor, p: {
  title: string; objective: string; category: string; checklistId?: string | null; auditorUserId: string; dueDate: string;
  periodFrom?: string | null; periodTo?: string | null;
}) {
  assertPerm(actor, "qa.audit.manage");
  const title = requireText(p.title, "Title", 3);
  const objective = requireText(p.objective, "Objective", 5);
  if (!(AUDIT_CATEGORIES as readonly string[]).includes(p.category)) throw invalid("Choose an audit category.");
  const due = assertDate(p.dueDate, "Due date");
  const pf = p.periodFrom ? assertDate(p.periodFrom, "Period start") : null;
  const pt = p.periodTo ? assertDate(p.periodTo, "Period end") : null;
  if (pf && pt && pf > pt) throw invalid("The audit period start must be on or before its end.");
  if (!p.auditorUserId) throw invalid("Choose an auditor.");
  return tx(async (c) => {
    const aud = await c.one<{ full_name: string; ok: boolean }>(
      `SELECT u.full_name, EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id
                                   WHERE ur.user_id=u.id AND rp.permission_id='qa.audit.perform') ok
       FROM users u WHERE u.id=$1 AND u.hospital_id=$2 AND u.is_active`, [p.auditorUserId, actor.hospitalId]);
    if (!aud) throw invalid("The selected auditor is not an active user. Choose another auditor.");
    if (!aud.ok) throw invalid(`${aud.full_name} is not permitted to perform audits (needs "qa.audit.perform").`);
    let checklistId = p.checklistId || null;
    if (checklistId) {
      const cl = await c.one<{ category: string }>("SELECT category FROM qa_checklists WHERE id=$1 AND hospital_id=$2 AND is_active", [checklistId, actor.hospitalId]);
      if (!cl) throw invalid("The selected checklist is not available.");
    } else {
      const cl = await c.one<{ id: string }>("SELECT id FROM qa_checklists WHERE hospital_id=$1 AND category=$2 AND is_active ORDER BY name LIMIT 1",
        [actor.hospitalId, p.category]);
      if (!cl) throw invalid(`No active checklist exists for “${label(p.category)}”. Create one in Settings first.`);
      checklistId = cl.id;
    }
    const no = await nextNo(c, "QA");
    const row = await c.one<{ id: string }>(
      `INSERT INTO qa_audits (hospital_id, audit_no, title, objective, category, checklist_id, auditor_user_id, due_date, period_from, period_to, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [actor.hospitalId, no, title, objective, p.category, checklistId, p.auditorUserId, due, pf, pt, actor.userId || null]);
    await audit(c, actor, "qa_audit.create", "qa_audit", row!.id, `Audit ${no} planned: ${title} (auditor ${aud.full_name}, due ${due})`);
    await notify(c, { hospitalId: actor.hospitalId, userId: p.auditorUserId, category: "qa", title: `Audit ${no} assigned to you`,
      body: `${title} — due ${due}`, link: `/qa/audits/${row!.id}`, entityType: "qa_audit", entityId: row!.id, dedupeKey: `qa-audit-assigned:${row!.id}` });
    return { id: row!.id, auditNo: no };
  });
}

export async function addSamples(actor: Actor, auditId: string, p: {
  mode: "random" | "modality" | "manual"; n?: number; modalityId?: string | null; accessions?: string[];
}) {
  assertAnyPerm(actor, "qa.audit.manage", "qa.audit.perform");
  return tx(async (c) => {
    const a = await loadAudit(c, actor, auditId, true);
    assertAuditWork(actor, a);
    if (!["PLANNED", "IN_PROGRESS"].includes(a.status)) throw new AppError("AUDIT_LOCKED", `Samples can only be added while the audit is planned or in progress (now ${label(a.status)}).`, 409);
    const duplicates: string[] = [], notFoundList: string[] = [];
    let added = 0;
    const insert = async (studyId: string, accession: string, method: string) => {
      const r = await c.one<{ id: string }>(
        `INSERT INTO qa_audit_samples (audit_id, study_id, selection_method, added_by) VALUES ($1,$2,$3,$4)
         ON CONFLICT (audit_id, study_id) DO NOTHING RETURNING id`, [auditId, studyId, method, actor.userId || null]);
      if (r) added++; else duplicates.push(accession);
    };
    if (p.mode === "manual") {
      const accs = [...new Set((p.accessions ?? []).map((x) => x.trim()).filter(Boolean))];
      if (!accs.length) throw invalid("Enter at least one accession number.");
      for (const acc of accs) {
        const s = await c.one<{ id: string }>("SELECT id FROM studies WHERE hospital_id=$1 AND upper(accession_no)=upper($2)", [actor.hospitalId, acc]);
        if (!s) { notFoundList.push(acc); continue; }
        await insert(s.id, acc, "manual");
      }
    } else {
      const n = Math.floor(Number(p.n ?? 0));
      if (!(n >= 1 && n <= 100)) throw invalid("Sample size must be between 1 and 100.");
      if (p.mode === "modality" && !p.modalityId) throw invalid("Choose the modality to sample.");
      const pf = a.period_from ?? localDateStr(new Date(Date.now() - 30 * 86_400_000));
      const pt = a.period_to ?? localDateStr();
      const [start, end] = rangeInstants(pf, pt);
      const rows = await c.query<{ id: string; accession_no: string }>(
        `SELECT s.id, s.accession_no FROM studies s JOIN radiology_reports r ON r.study_id=s.id
         WHERE s.hospital_id=$1 AND s.status IN ('REPORTED','CLOSED') AND r.published_at >= $2 AND r.published_at < $3
           AND ($4::text IS NULL OR s.modality_id=$4)
           AND NOT EXISTS (SELECT 1 FROM qa_audit_samples x WHERE x.audit_id=$5 AND x.study_id=s.id)
         ORDER BY md5(s.id::text || $5::text) LIMIT $6`,
        [actor.hospitalId, start, end, p.mode === "modality" ? p.modalityId : null, auditId, n]);
      if (!rows.length) {
        throw invalid(`No further reported studies are available in the audit period (${pf} to ${pt})${p.mode === "modality" ? ` for ${p.modalityId}` : ""}. Widen the period or add studies manually.`);
      }
      for (const r of rows) await insert(r.id, r.accession_no, p.mode === "modality" ? `modality:${p.modalityId}` : "random");
    }
    await audit(c, actor, "qa_audit.sample", "qa_audit", auditId,
      `Audit ${a.audit_no}: ${added} studies added to sample (${p.mode})${duplicates.length ? `, ${duplicates.length} duplicates skipped` : ""}${notFoundList.length ? `, ${notFoundList.length} not found` : ""}`,
      { duplicates, notFound: notFoundList });
    return { added, duplicates, notFound: notFoundList };
  });
}

export async function skipSample(actor: Actor, sampleId: string, reason: string) {
  assertAnyPerm(actor, "qa.audit.manage", "qa.audit.perform");
  const why = requireText(reason, "Reason the study cannot be audited", 5);
  return tx(async (c) => {
    const s = await c.one<{ audit_id: string; accession_no: string }>(
      `SELECT x.audit_id, st.accession_no FROM qa_audit_samples x JOIN studies st ON st.id=x.study_id JOIN qa_audits a ON a.id=x.audit_id
       WHERE x.id=$1 AND a.hospital_id=$2`, [sampleId, actor.hospitalId]);
    if (!s) throw notFound("Sample");
    const a = await loadAudit(c, actor, s.audit_id);
    assertAuditWork(actor, a);
    if (a.status !== "IN_PROGRESS" && a.status !== "PLANNED") throw new AppError("AUDIT_LOCKED", "The audit is no longer open.", 409);
    await c.query("UPDATE qa_audit_samples SET skip_reason=$2 WHERE id=$1", [sampleId, why]);
    await audit(c, actor, "qa_audit.sample_skip", "qa_audit", s.audit_id, `Audit ${a.audit_no}: ${s.accession_no} not auditable — ${why}`);
  });
}

export async function startAudit(actor: Actor, id: string) {
  assertAnyPerm(actor, "qa.audit.manage", "qa.audit.perform");
  return tx(async (c) => {
    const a = await loadAudit(c, actor, id, true);
    assertAuditWork(actor, a);
    const n = (await c.one<{ n: number }>("SELECT count(*)::int n FROM qa_audit_samples WHERE audit_id=$1", [id]))!.n;
    if (n === 0) throw invalid("Add at least one study to the sample before starting the audit.");
    await transition(c, actor, "qa_audit", id, "IN_PROGRESS");
  });
}

export async function recordFinding(actor: Actor, auditId: string, p: {
  studyId: string; item: string; result: string; grade?: string | null; description?: string | null; evidence?: string | null;
}) {
  assertAnyPerm(actor, "qa.audit.perform", "qa.audit.manage");
  if (!["pass", "fail", "na"].includes(p.result)) throw invalid("Choose a result: pass, fail or not applicable.");
  const grade = optText(p.grade);
  const description = optText(p.description);
  const evidence = optText(p.evidence);
  if (grade && !(GRADES as readonly string[]).includes(grade)) throw invalid("Unknown grade.");
  if (p.result === "fail" && !grade) throw invalid("A failed item needs a grade (observation, minor, major or critical).");
  if (p.result === "fail" && (grade === "major" || grade === "critical") && !description) {
    throw invalid(`A ${grade} failure needs a description of what was found.`);
  }
  return tx(async (c) => {
    const a = await loadAudit(c, actor, auditId, true);
    assertAuditWork(actor, a);
    if (a.status !== "IN_PROGRESS") throw new AppError("AUDIT_NOT_IN_PROGRESS", `Findings can only be recorded while the audit is in progress (now ${label(a.status)}). Start the audit first.`, 409);
    const sample = await c.one<{ accession_no: string; skip_reason: string | null }>(
      "SELECT st.accession_no, x.skip_reason FROM qa_audit_samples x JOIN studies st ON st.id=x.study_id WHERE x.audit_id=$1 AND x.study_id=$2", [auditId, p.studyId]);
    if (!sample) throw invalid("That study is not in this audit's sample.");
    const items = await checklistItems(c, a.checklist_id);
    if (!items.some((i) => i.label === p.item)) throw invalid("That checklist item is not part of this audit's checklist.");
    const status = p.result === "fail" ? "OPEN" : "CLOSED";
    const existing = await c.one<{ id: string }>("SELECT id FROM qa_findings WHERE audit_id=$1 AND study_id=$2 AND checklist_item=$3", [auditId, p.studyId, p.item]);
    const row = await c.one<{ id: string }>(
      `INSERT INTO qa_findings (audit_id, study_id, checklist_item, result, grade, description, evidence, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (audit_id, study_id, checklist_item) DO UPDATE SET result=EXCLUDED.result, grade=EXCLUDED.grade,
         description=EXCLUDED.description, evidence=EXCLUDED.evidence, status=EXCLUDED.status, dispute_note=NULL, updated_at=now()
       RETURNING id`,
      [auditId, p.studyId, p.item, p.result, p.result === "fail" ? grade : grade, description, evidence, status, actor.userId || null]);
    if (sample.skip_reason) await c.query("UPDATE qa_audit_samples SET skip_reason=NULL WHERE audit_id=$1 AND study_id=$2", [auditId, p.studyId]);
    await audit(c, actor, existing ? "qa_finding.update" : "qa_finding.create", "qa_audit", auditId,
      `Audit ${a.audit_no}: ${sample.accession_no} · ${p.item} → ${p.result.toUpperCase()}${grade ? ` (${grade})` : ""}`, { finding_id: row!.id });
    const evidenceMissing = p.result === "fail" && !evidence;
    return {
      data: { id: row!.id, evidenceMissing },
      message: evidenceMissing ? "Finding saved. Evidence is missing — attach a reference before closing the audit." : "Finding saved.",
    };
  });
}

export async function completeAudit(actor: Actor, id: string, summary?: string | null) {
  assertAnyPerm(actor, "qa.audit.manage", "qa.audit.perform");
  return tx(async (c) => {
    const a = await loadAudit(c, actor, id, true);
    assertAuditWork(actor, a);
    const items = await checklistItems(c, a.checklist_id);
    const samples = await c.query<{ study_id: string; skip_reason: string | null }>("SELECT study_id, skip_reason FROM qa_audit_samples WHERE audit_id=$1", [id]);
    if (!samples.length) throw invalid("The audit has no samples.");
    const findings = await c.query<{ study_id: string | null; checklist_item: string }>("SELECT study_id, checklist_item FROM qa_findings WHERE audit_id=$1", [id]);
    const missing = missingFindings(items, samples, findings);
    if (missing > 0) {
      throw new AppError("FINDINGS_MISSING",
        `${missing} checklist ${missing === 1 ? "item has" : "items have"} no finding yet. Record a result (pass / fail / not applicable) for every item, or mark a sample as not auditable with a reason.`, 409);
    }
    await transition(c, actor, "qa_audit", id, "COMPLETED", { set: { completed_at: new Date(), summary: optText(summary) ?? a.summary } });
    await notify(c, { hospitalId: actor.hospitalId, roleId: "QA_MANAGER", category: "qa", title: `Audit ${a.audit_no} completed`,
      body: `${a.title} — ready for closure review`, link: `/qa/audits/${id}`, entityType: "qa_audit", entityId: id, dedupeKey: `qa-audit-completed:${id}:${Date.now()}` });
  });
}

export async function closeAudit(actor: Actor, id: string) {
  assertPerm(actor, "qa.audit.manage");
  return tx(async (c) => {
    const a = await loadAudit(c, actor, id, true);
    const disputed = (await c.one<{ n: number }>("SELECT count(*)::int n FROM qa_findings WHERE audit_id=$1 AND status='DISPUTED'", [id]))!.n;
    if (disputed) throw new AppError("DISPUTES_OPEN", `${disputed} disputed ${disputed === 1 ? "finding is" : "findings are"} unresolved. Resolve disputes before closing.`, 409);
    await transition(c, actor, "qa_audit", id, "CLOSED", { set: { closed_at: new Date() }, summary: `Audit ${a.audit_no} closed` });
  });
}

export async function reopenAudit(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "qa.audit.manage");
  const why = requireText(reason, "Reason", 5);
  return tx(async (c) => {
    const a = await loadAudit(c, actor, id, true);
    await transition(c, actor, "qa_audit", id, "IN_PROGRESS", { set: { completed_at: null }, summary: `Audit ${a.audit_no} reopened: ${why}`, details: { reason: why } });
  });
}

export async function cancelAudit(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "qa.audit.manage");
  const why = requireText(reason, "Cancellation reason", 5);
  return tx(async (c) => {
    const a = await loadAudit(c, actor, id, true);
    await transition(c, actor, "qa_audit", id, "CANCELLED", { set: { cancel_reason: why }, summary: `Audit ${a.audit_no} cancelled: ${why}` });
    if (a.auditor_user_id) {
      await notify(c, { hospitalId: actor.hospitalId, userId: a.auditor_user_id, category: "qa", title: `Audit ${a.audit_no} cancelled`, body: why,
        link: `/qa/audits/${id}`, entityType: "qa_audit", entityId: id });
    }
  });
}

// ------------------------------------------------------------------ findings

async function loadFinding(c: Queryable, actor: Actor, id: string) {
  const f = await c.one<FindingRow & { audit_no: string; audit_status: string; auditor_user_id: string | null }>(
    `SELECT f.*, a.audit_no, a.status audit_status, a.auditor_user_id FROM qa_findings f JOIN qa_audits a ON a.id=f.audit_id
     WHERE f.id=$1 AND a.hospital_id=$2 FOR UPDATE OF f`, [id, actor.hospitalId]);
  if (!f) throw notFound("Finding");
  return f;
}
async function setFindingStatus(c: Queryable, actor: Actor, f: { id: string; audit_id: string; audit_no: string; checklist_item: string; status: string },
  to: string, cols: Record<string, unknown>, why: string) {
  const keys = Object.keys(cols);
  await c.query(`UPDATE qa_findings SET status=$2, updated_at=now()${keys.map((k, i) => `, ${k}=$${i + 3}`).join("")} WHERE id=$1`,
    [f.id, to, ...keys.map((k) => cols[k])]);
  await audit(c, actor, "qa_finding.status", "qa_audit", f.audit_id,
    `Audit ${f.audit_no}: finding “${f.checklist_item}” ${label(f.status)} → ${label(to)} — ${why}`, { finding_id: f.id, from: f.status, to });
}

export async function disputeFinding(actor: Actor, id: string, note: string) {
  assertAnyPerm(actor, "qa.read", "qa.audit.perform");
  const why = requireText(note, "Dispute note", 5);
  return tx(async (c) => {
    const f = await loadFinding(c, actor, id);
    if (f.result !== "fail") throw invalid("Only failed findings can be disputed.");
    if (!["OPEN", "REOPENED"].includes(f.status)) throw new AppError("INVALID_TRANSITION", `A ${label(f.status).toLowerCase()} finding cannot be disputed.`, 409);
    await setFindingStatus(c, actor, f, "DISPUTED", { dispute_note: why }, why);
    await notify(c, { hospitalId: actor.hospitalId, roleId: "QA_MANAGER", category: "qa", title: `Finding disputed in audit ${f.audit_no}`, body: why,
      link: `/qa/audits/${f.audit_id}`, entityType: "qa_audit", entityId: f.audit_id });
  });
}

export async function resolveDispute(actor: Actor, id: string, outcome: "upheld" | "withdrawn", note: string) {
  assertPerm(actor, "qa.audit.manage");
  const why = requireText(note, "Resolution note", 5);
  if (outcome !== "upheld" && outcome !== "withdrawn") throw invalid("Choose whether the finding is upheld or withdrawn.");
  return tx(async (c) => {
    const f = await loadFinding(c, actor, id);
    if (f.status !== "DISPUTED") throw new AppError("INVALID_TRANSITION", "Only disputed findings can be resolved.", 409);
    await setFindingStatus(c, actor, f, outcome === "upheld" ? "OPEN" : "CLOSED",
      { resolution_note: `Dispute ${outcome === "upheld" ? "rejected — finding upheld" : "accepted — finding withdrawn"}: ${why}` }, `dispute ${outcome}: ${why}`);
  });
}

export async function reopenFinding(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "qa.audit.manage");
  const why = requireText(reason, "Reason", 5);
  return tx(async (c) => {
    const f = await loadFinding(c, actor, id);
    if (f.status !== "CLOSED") throw new AppError("INVALID_TRANSITION", "Only closed findings can be reopened.", 409);
    await setFindingStatus(c, actor, f, "REOPENED", { resolution_note: `Reopened: ${why}` }, why);
  });
}

export async function closeFinding(actor: Actor, id: string, note: string) {
  assertPerm(actor, "qa.audit.manage");
  const why = requireText(note, "Closure note", 5);
  return tx(async (c) => {
    const f = await loadFinding(c, actor, id);
    if (!["OPEN", "REOPENED"].includes(f.status)) throw new AppError("INVALID_TRANSITION", `A ${label(f.status).toLowerCase()} finding cannot be closed here.`, 409);
    await setFindingStatus(c, actor, f, "CLOSED", { resolution_note: why }, why);
  });
}

export async function raiseCapaFromFinding(actor: Actor, findingId: string, p: { problem: string; severity: Severity; ownerUserId?: string | null; targetDate?: string | null }) {
  assertPerm(actor, "capa.manage");
  return tx(async (c) => {
    const f = await loadFinding(c, actor, findingId);
    if (f.result !== "fail") throw invalid("CAPA can only be raised from a failed finding.");
    const dup = await c.one<{ capa_no: string }>("SELECT capa_no FROM capa_records WHERE finding_id=$1 AND status<>'CLOSED'", [findingId]);
    if (dup) throw new AppError("DUPLICATE", `An open CAPA (${dup.capa_no}) already exists for this finding.`, 409);
    const capa = await insertCapa(c, actor, { sourceType: "audit", sourceId: f.audit_id, findingId, ...p });
    await audit(c, actor, "qa_finding.capa", "qa_audit", f.audit_id, `Audit ${f.audit_no}: CAPA ${capa.capaNo} raised for “${f.checklist_item}”`);
    return { data: capa, message: `CAPA ${capa.capaNo} raised.` };
  });
}

// ------------------------------------------------------------------ job

/** Monthly job: remind auditors of open audits that are overdue or due this month (once per audit per month). */
export async function auditReminders(c: Queryable, actor: Actor, now = new Date()) {
  assertPerm(actor, "qa.audit.manage");
  const today = localDateStr(now);
  const month = today.slice(0, 7);
  const rows = await c.query<{ id: string; audit_no: string; title: string; due_date: string; auditor_user_id: string | null; status: string }>(
    `SELECT id, audit_no, title, due_date, auditor_user_id, status FROM qa_audits
     WHERE hospital_id=$1 AND status IN ('PLANNED','IN_PROGRESS') AND (due_date < $2 OR to_char(due_date,'YYYY-MM') = $3)
     ORDER BY due_date`, [actor.hospitalId, today, month]);
  let notified = 0, unassigned = 0;
  for (const r of rows) {
    const overdue = r.due_date < today;
    const n = { hospitalId: actor.hospitalId, category: "qa", priority: (overdue ? "high" : "normal") as "high" | "normal",
      title: `${overdue ? "Overdue" : "Due this month"}: audit ${r.audit_no}`, body: `${r.title} — due ${r.due_date} (${label(r.status)})`,
      link: `/qa/audits/${r.id}`, entityType: "qa_audit", entityId: r.id, dedupeKey: `qa-audit-remind:${r.id}:${month}` };
    if (r.auditor_user_id) { if (await notify(c, { ...n, userId: r.auditor_user_id })) notified++; }
    else { unassigned++; if (await notify(c, { ...n, roleId: "QA_MANAGER" })) notified++; }
  }
  return { open: rows.length, notified, unassigned, summary: `${rows.length} audits due/overdue · ${notified} reminders sent` };
}
