import "server-only";
import { localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { db, tx, type Queryable } from "../db";
import {
  AppError, assertAnyPerm, assertPerm, audit, can, forbidden, invalid, nextNo, notFound, notify, type Actor,
} from "../core";
import { transition } from "../workflow";
import { DATE_RE, optText, requireText } from "./common";

export type CapaSource = "audit" | "incident" | "peer_review" | "other";
export type Severity = "low" | "medium" | "high" | "critical";
const SEVERITIES: Severity[] = ["low", "medium", "high", "critical"];
const SOURCES: CapaSource[] = ["audit", "incident", "peer_review", "other"];

export type CapaRow = {
  id: string; capa_no: string; source_type: CapaSource; source_id: string | null; finding_id: string | null; problem: string;
  root_cause: string | null; severity: Severity; risk_assessment: string | null; corrective_action: string | null;
  preventive_action: string | null; owner_user_id: string | null; target_date: string | null; status: string; evidence: string | null;
  verification_result: string | null; closure_approved_by: string | null; escalated: boolean; escalated_at: Date | null;
  created_by: string | null; created_at: Date; updated_at: Date; closed_at: Date | null; reopen_reason: string | null; progress_notes: string | null;
};

/** What each CAPA step needs before the record may enter it (shown in the UI and enforced by advanceCapa). */
export const CAPA_STEPS: Record<string, { label: string; requires: string[]; managerOnly: boolean; hint: string }> = {
  RISK_ASSESSED: { label: "Risk assessed", requires: ["risk_assessment", "root_cause"], managerOnly: false,
    hint: "Record the risk assessment and the root cause." },
  ACTION_ASSIGNED: { label: "Action assigned", requires: ["corrective_or_preventive", "owner_user_id", "target_date"], managerOnly: true,
    hint: "Define a corrective and/or preventive action, an owner and a target date." },
  IMPLEMENTATION: { label: "Implementation", requires: [], managerOnly: false, hint: "The owner starts implementing the actions." },
  VERIFICATION: { label: "Verification", requires: ["evidence"], managerOnly: false, hint: "Attach evidence that the actions were implemented." },
  CLOSED: { label: "Closed", requires: ["verification_result", "approver_not_owner"], managerOnly: true,
    hint: "Record the verification result. Closure must be approved by a CAPA manager who is not the owner." },
};

const FIELD_LABEL: Record<string, string> = {
  risk_assessment: "Risk assessment", root_cause: "Root cause", corrective_action: "Corrective action", preventive_action: "Preventive action",
  owner_user_id: "Owner", target_date: "Target date", evidence: "Evidence", verification_result: "Verification result",
};

export type CapaFields = Partial<{
  root_cause: string; risk_assessment: string; corrective_action: string; preventive_action: string;
  owner_user_id: string; target_date: string; evidence: string; verification_result: string; progress_notes: string;
}>;

async function assertOwner(c: Queryable, hospitalId: string, userId: string) {
  const u = await c.one<{ id: string; full_name: string; ok: boolean }>(
    `SELECT u.id, u.full_name,
       EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id
               WHERE ur.user_id=u.id AND rp.permission_id IN ('capa.work','capa.manage')) ok
     FROM users u WHERE u.id=$1 AND u.hospital_id=$2 AND u.is_active`, [userId, hospitalId]);
  if (!u) throw invalid("The selected owner is not an active user of this hospital. Choose another owner.");
  if (!u.ok) throw invalid(`${u.full_name} cannot work on CAPA (their roles lack the "capa.work" permission). Choose another owner.`);
  return u;
}

/** Shared helper: create a CAPA record (used by audits, incidents and peer-review adjudication). Runs inside the caller's transaction. */
export async function insertCapa(
  c: Queryable, actor: Actor,
  p: { sourceType: CapaSource; sourceId?: string | null; findingId?: string | null; problem: string; severity: Severity;
       ownerUserId?: string | null; targetDate?: string | null },
): Promise<{ id: string; capaNo: string }> {
  if (!SOURCES.includes(p.sourceType)) throw invalid("Unknown CAPA source.");
  if (!SEVERITIES.includes(p.severity)) throw invalid("Choose a severity (low, medium, high or critical).");
  const problem = requireText(p.problem, "Problem statement", 5);
  if (p.targetDate && !DATE_RE.test(p.targetDate)) throw invalid("Target date must be a valid date.");
  if (p.ownerUserId) await assertOwner(c, actor.hospitalId, p.ownerUserId);
  const capaNo = await nextNo(c, "CAPA");
  const row = await c.one<{ id: string }>(
    `INSERT INTO capa_records (hospital_id, capa_no, source_type, source_id, finding_id, problem, severity, owner_user_id, target_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [actor.hospitalId, capaNo, p.sourceType, p.sourceId ?? null, p.findingId ?? null, problem, p.severity, p.ownerUserId || null,
     p.targetDate || null, actor.userId || null]);
  await audit(c, actor, "capa.create", "capa", row!.id, `CAPA ${capaNo} raised (${label(p.sourceType)}): ${problem.slice(0, 80)}`,
    { source_type: p.sourceType, source_id: p.sourceId ?? null, finding_id: p.findingId ?? null });
  if (p.ownerUserId) {
    await notify(c, { hospitalId: actor.hospitalId, userId: p.ownerUserId, category: "capa", priority: p.severity === "critical" ? "high" : "normal",
      title: `CAPA ${capaNo} assigned to you`, body: problem.slice(0, 140), link: `/qa/capa/${row!.id}`, entityType: "capa", entityId: row!.id,
      dedupeKey: `capa-owner:${row!.id}:${p.ownerUserId}` });
  }
  return { id: row!.id, capaNo };
}

export async function createCapa(actor: Actor, p: Parameters<typeof insertCapa>[2]) {
  assertPerm(actor, "capa.manage");
  return tx((c) => insertCapa(c, actor, p));
}

async function load(c: Queryable, actor: Actor, id: string, lock = false) {
  const r = await c.one<CapaRow>(`SELECT * FROM capa_records WHERE id=$1 AND hospital_id=$2 ${lock ? "FOR UPDATE" : ""}`, [id, actor.hospitalId]);
  if (!r) throw notFound("CAPA");
  return r;
}

function access(actor: Actor, r: CapaRow) {
  const manager = can(actor, "capa.manage");
  const owner = !!actor.userId && r.owner_user_id === actor.userId && can(actor, "capa.work");
  return { manager, owner };
}

function cleanFields(f: CapaFields, manager: boolean): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const k of ["root_cause", "risk_assessment", "corrective_action", "preventive_action", "evidence", "verification_result", "progress_notes"] as const) {
    if (f[k] !== undefined) out[k] = optText(f[k]);
  }
  if (manager) {
    if (f.owner_user_id !== undefined && f.owner_user_id !== "") out.owner_user_id = f.owner_user_id;
    if (f.target_date !== undefined && f.target_date !== "") {
      if (!DATE_RE.test(f.target_date)) throw invalid("Target date must be a valid date.");
      out.target_date = f.target_date;
    }
  }
  return out;
}

/** Save progress on a CAPA without changing its step (owner or CAPA manager; not when closed). */
export async function updateCapaFields(actor: Actor, id: string, fields: CapaFields) {
  assertAnyPerm(actor, "capa.manage", "capa.work");
  return tx(async (c) => {
    const r = await load(c, actor, id, true);
    const { manager, owner } = access(actor, r);
    if (!manager && !owner) throw forbidden("Only the CAPA owner or a CAPA manager can update this record.");
    if (r.status === "CLOSED") throw new AppError("CLOSED", `CAPA ${r.capa_no} is closed. Reopen it to make changes.`, 409);
    const set = cleanFields(fields, manager);
    if (set.owner_user_id && set.owner_user_id !== r.owner_user_id) throw invalid("Use “Reassign owner” to change the owner (a reason is required).");
    delete set.owner_user_id;
    if (!Object.keys(set).length) throw invalid("Nothing to save.");
    const extra: string[] = [];
    if (set.target_date && set.target_date !== r.target_date && set.target_date >= localDateStr()) extra.push("escalated=false", "escalated_at=NULL");
    const cols = Object.keys(set);
    await c.query(`UPDATE capa_records SET ${[...cols.map((k, i) => `${k}=$${i + 2}`), ...extra, "updated_at=now()"].join(", ")} WHERE id=$1`,
      [id, ...cols.map((k) => set[k])]);
    await audit(c, actor, "capa.update", "capa", id, `CAPA ${r.capa_no}: updated ${cols.map((k) => FIELD_LABEL[k] ?? label(k)).join(", ")}`,
      { fields: cols });
  });
}

/** Move a CAPA to the next step, enforcing the step's required fields and who may perform it. */
export async function advanceCapa(actor: Actor, id: string, to: string, fields: CapaFields = {}, reason?: string) {
  assertAnyPerm(actor, "capa.manage", "capa.work");
  return tx(async (c) => {
    const r = await load(c, actor, id, true);
    const { manager, owner } = access(actor, r);
    if (!manager && !owner) throw forbidden("Only the CAPA owner or a CAPA manager can progress this record.");
    if (r.status === "CLOSED") throw new AppError("CLOSED", `CAPA ${r.capa_no} is closed. Use “Reopen” (with a reason) instead.`, 409);
    const failedVerification = r.status === "VERIFICATION" && to === "IMPLEMENTATION";
    const step = CAPA_STEPS[to];
    if (!step) throw invalid("Unknown CAPA step.");
    if ((step.managerOnly || failedVerification) && !manager) {
      throw forbidden(`Only a CAPA manager can move a CAPA to “${failedVerification ? "Implementation (verification failed)" : step.label}”.`);
    }
    const set: Record<string, unknown> = cleanFields(fields, manager);
    const merged = { ...r, ...set } as CapaRow;
    const missing: string[] = [];
    const need = (k: keyof CapaRow) => { if (!merged[k] || String(merged[k]).trim() === "") missing.push(FIELD_LABEL[k as string] ?? String(k)); };
    if (to === "RISK_ASSESSED") { need("risk_assessment"); need("root_cause"); }
    if (to === "ACTION_ASSIGNED") {
      if (!merged.corrective_action && !merged.preventive_action) missing.push("Corrective or preventive action");
      need("owner_user_id"); need("target_date");
    }
    if (to === "VERIFICATION") need("evidence");
    if (to === "CLOSED") need("verification_result");
    if (missing.length) throw invalid(`Before moving to “${step.label}”, complete: ${missing.join(", ")}.`);
    if (failedVerification && (!reason || reason.trim().length < 5)) throw invalid("Explain why verification failed (at least 5 characters).");
    if (to === "ACTION_ASSIGNED" && merged.owner_user_id) await assertOwner(c, actor.hospitalId, merged.owner_user_id);
    if (to === "CLOSED") {
      if (!actor.userId) throw forbidden("Closure must be approved by a named CAPA manager.");
      if (merged.owner_user_id === actor.userId) {
        throw forbidden("Closure must be approved by a CAPA manager who is not the CAPA owner. Ask another QA manager to approve.");
      }
      set.closure_approved_by = actor.userId;
      set.closed_at = new Date();
    }
    if (failedVerification) {
      set.verification_result = `Verification failed: ${reason!.trim()}`;
    }
    if (to === "ACTION_ASSIGNED" && merged.target_date && merged.target_date >= localDateStr()) { set.escalated = false; set.escalated_at = null; }
    await transition(c, actor, "capa", id, to, {
      set, summary: `CAPA ${r.capa_no}: ${label(r.status)} → ${label(to)}${failedVerification ? " (verification failed)" : ""}`,
      details: { reason: reason ?? null, fields: Object.keys(set) },
    });
    const link = `/qa/capa/${id}`;
    if (to === "ACTION_ASSIGNED" && merged.owner_user_id) {
      await notify(c, { hospitalId: actor.hospitalId, userId: merged.owner_user_id, category: "capa", title: `CAPA ${r.capa_no}: actions assigned to you`,
        body: `Target date ${merged.target_date}`, link, entityType: "capa", entityId: id, dedupeKey: `capa-assigned:${id}:${merged.owner_user_id}:${merged.target_date}` });
    }
    if (to === "VERIFICATION") {
      await notify(c, { hospitalId: actor.hospitalId, roleId: "QA_MANAGER", category: "capa", title: `CAPA ${r.capa_no} ready for verification`,
        body: r.problem.slice(0, 140), link, entityType: "capa", entityId: id });
    }
    if ((to === "CLOSED" || failedVerification) && merged.owner_user_id) {
      await notify(c, { hospitalId: actor.hospitalId, userId: merged.owner_user_id, category: "capa",
        title: to === "CLOSED" ? `CAPA ${r.capa_no} closed` : `CAPA ${r.capa_no}: verification failed`, body: reason ?? undefined, link,
        entityType: "capa", entityId: id });
    }
  });
}

/** Reassign the CAPA owner (e.g. owner unavailable). */
export async function reassignOwner(actor: Actor, id: string, ownerUserId: string, reason: string) {
  assertPerm(actor, "capa.manage");
  const why = requireText(reason, "Reason for reassignment", 5);
  return tx(async (c) => {
    const r = await load(c, actor, id, true);
    if (r.status === "CLOSED") throw new AppError("CLOSED", `CAPA ${r.capa_no} is closed. Reopen it before reassigning.`, 409);
    if (!ownerUserId) throw invalid("Choose the new owner.");
    if (ownerUserId === r.owner_user_id) throw invalid("That user already owns this CAPA.");
    const u = await assertOwner(c, actor.hospitalId, ownerUserId);
    await c.query("UPDATE capa_records SET owner_user_id=$2, updated_at=now() WHERE id=$1", [id, ownerUserId]);
    await audit(c, actor, "capa.reassign", "capa", id, `CAPA ${r.capa_no}: owner reassigned to ${u.full_name} (${why})`,
      { from: r.owner_user_id, to: ownerUserId, reason: why });
    await notify(c, { hospitalId: actor.hospitalId, userId: ownerUserId, category: "capa", title: `CAPA ${r.capa_no} reassigned to you`,
      body: why, link: `/qa/capa/${id}`, entityType: "capa", entityId: id, dedupeKey: `capa-owner:${id}:${ownerUserId}:${Date.now()}` });
  });
}

/** Reopen a closed CAPA (CLOSED → IMPLEMENTATION). Clears the closure approval. */
export async function reopenCapa(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "capa.manage");
  const why = requireText(reason, "Reason for reopening", 5);
  return tx(async (c) => {
    const r = await load(c, actor, id, true);
    await transition(c, actor, "capa", id, "IMPLEMENTATION", {
      set: { reopen_reason: why, closure_approved_by: null, closed_at: null, verification_result: null },
      summary: `CAPA ${r.capa_no} reopened: ${why}`, details: { reason: why },
    });
    if (r.owner_user_id) {
      await notify(c, { hospitalId: actor.hospitalId, userId: r.owner_user_id, category: "capa", priority: "high",
        title: `CAPA ${r.capa_no} reopened`, body: why, link: `/qa/capa/${id}`, entityType: "capa", entityId: id });
    }
  });
}

// ------------------------------------------------------------------ reads

export type CapaListRow = CapaRow & { owner_name: string | null; overdue: boolean };

export async function listCapa(actor: Actor, f: { status?: string; severity?: string; source?: string; overdue?: boolean; mine?: boolean } = {}) {
  assertAnyPerm(actor, "capa.manage", "capa.work", "qa.read");
  const seeAll = can(actor, "capa.manage") || can(actor, "qa.read");
  const today = localDateStr();
  const where = ["c.hospital_id=$1"];
  const params: unknown[] = [actor.hospitalId, today];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace("?", `$${params.length}`)); };
  if (!seeAll || f.mine) add("c.owner_user_id=?", actor.userId);
  if (f.status) add("c.status=?", f.status);
  if (f.severity) add("c.severity=?", f.severity);
  if (f.source) add("c.source_type=?", f.source);
  if (f.overdue) where.push("c.status<>'CLOSED' AND c.target_date < $2");
  return db.query<CapaListRow>(
    `SELECT c.*, u.full_name owner_name, (c.status<>'CLOSED' AND c.target_date < $2) overdue
     FROM capa_records c LEFT JOIN users u ON u.id=c.owner_user_id
     WHERE ${where.join(" AND ")}
     ORDER BY (c.status='CLOSED'), (c.status<>'CLOSED' AND c.target_date < $2) DESC, c.target_date NULLS LAST, c.created_at DESC`, params);
}

export async function getCapa(actor: Actor, id: string) {
  assertAnyPerm(actor, "capa.manage", "capa.work", "qa.read");
  const r = await db.one<CapaRow & { owner_name: string | null; approver_name: string | null; creator_name: string | null }>(
    `SELECT c.*, o.full_name owner_name, a.full_name approver_name, cr.full_name creator_name FROM capa_records c
     LEFT JOIN users o ON o.id=c.owner_user_id LEFT JOIN users a ON a.id=c.closure_approved_by LEFT JOIN users cr ON cr.id=c.created_by
     WHERE c.id=$1 AND c.hospital_id=$2`, [id, actor.hospitalId]);
  if (!r) throw notFound("CAPA");
  if (!can(actor, "capa.manage") && !can(actor, "qa.read") && r.owner_user_id !== actor.userId) throw notFound("CAPA");
  const history = await db.query<{ id: number; created_at: Date; user_name: string | null; summary: string | null; action: string }>(
    "SELECT id, created_at, user_name, summary, action FROM audit_logs WHERE entity_type='capa' AND entity_id=$1 ORDER BY created_at, id", [id]);
  let source: { label: string; href: string | null } | null = null;
  if (r.finding_id) {
    const f = await db.one<{ audit_id: string; audit_no: string; checklist_item: string }>(
      "SELECT f.audit_id, a.audit_no, f.checklist_item FROM qa_findings f JOIN qa_audits a ON a.id=f.audit_id WHERE f.id=$1", [r.finding_id]);
    if (f) source = { label: `Audit ${f.audit_no}: ${f.checklist_item}`, href: `/qa/audits/${f.audit_id}` };
  } else if (r.source_type === "incident" && r.source_id) {
    const i = await db.one<{ incident_no: string }>("SELECT incident_no FROM incidents WHERE id=$1", [r.source_id]);
    if (i) source = { label: `Incident ${i.incident_no}`, href: `/qa/incidents/${r.source_id}` };
  } else if (r.source_type === "peer_review") {
    const d = await db.one<{ case_id: string; case_no: string }>(
      `SELECT d.case_id, pc.case_no FROM discrepancy_records d JOIN peer_review_cases pc ON pc.id=d.case_id
       WHERE d.capa_id=$1 OR d.id=$2 LIMIT 1`, [id, r.source_id]);
    if (d) source = { label: `Peer review ${d.case_no} (discrepancy)`, href: can(actor, "peer.read") ? `/peer-review/cases/${d.case_id}` : null };
  }
  return { capa: r, history, source, overdue: r.status !== "CLOSED" && !!r.target_date && r.target_date < localDateStr() };
}

/** Users who can own CAPA (capa.work / capa.manage). */
export async function capaOwnerOptions(actor: Actor) {
  return db.query<{ id: string; full_name: string }>(
    `SELECT DISTINCT u.id, u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN role_permissions rp ON rp.role_id=ur.role_id
     WHERE u.hospital_id=$1 AND u.is_active AND rp.permission_id IN ('capa.work','capa.manage') ORDER BY u.full_name`, [actor.hospitalId]);
}

// ------------------------------------------------------------------ job

/**
 * Daily job: overdue CAPA (not closed, target date before today) are flagged `escalated` once and the
 * QA manager + owner are notified at most once per CAPA per day (dedupe keys).
 */
export async function capaDeadlineCheck(c: Queryable, actor: Actor, now = new Date()) {
  assertPerm(actor, "capa.manage");
  const today = localDateStr(now);
  const rows = await c.query<{ id: string; capa_no: string; problem: string; owner_user_id: string | null; escalated: boolean; target_date: string; severity: string }>(
    `SELECT id, capa_no, problem, owner_user_id, escalated, target_date, severity FROM capa_records
     WHERE hospital_id=$1 AND status<>'CLOSED' AND target_date IS NOT NULL AND target_date < $2 ORDER BY target_date`, [actor.hospitalId, today]);
  let newlyEscalated = 0, notified = 0;
  for (const r of rows) {
    if (!r.escalated) {
      await c.query("UPDATE capa_records SET escalated=true, escalated_at=$2, updated_at=now() WHERE id=$1", [r.id, now]);
      await audit(c, actor, "capa.escalate", "capa", r.id, `CAPA ${r.capa_no} escalated: target date ${r.target_date} passed`);
      newlyEscalated++;
    }
    const base = { hospitalId: actor.hospitalId, category: "capa", priority: (r.severity === "critical" || r.severity === "high" ? "high" : "normal") as "high" | "normal",
      title: `CAPA ${r.capa_no} overdue (target ${r.target_date})`, body: r.problem.slice(0, 140), link: `/qa/capa/${r.id}`, entityType: "capa", entityId: r.id };
    if (await notify(c, { ...base, roleId: "QA_MANAGER", dedupeKey: `capa-overdue:${r.id}:${today}` })) notified++;
    if (r.owner_user_id && await notify(c, { ...base, userId: r.owner_user_id, dedupeKey: `capa-overdue-owner:${r.id}:${today}` })) notified++;
  }
  return { overdue: rows.length, newlyEscalated, notified,
    summary: `${rows.length} overdue CAPA · ${newlyEscalated} newly escalated · ${notified} notifications sent` };
}
