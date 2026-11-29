import { canTransition, FLOWS, label, type FlowName } from "@/lib/workflow-states";
import type { Queryable } from "./db";
import {
  AppError, audit, getSetting, nextNo, notify, notifyPractitioner, slaMinutes, type Actor,
} from "./core";

/**
 * Central workflow engine.
 *
 * `transition()` is the only way any status column changes. It locks the row,
 * validates the move against the state machine in lib/workflow-states.ts, applies
 * extra column updates, and writes an audit entry — all inside the caller's transaction.
 *
 * The cross-module hand-offs of the patient journey live here too, so that
 * MA → Radiology → Peer review → QA are connected through one place:
 *   startScan → completeScan → registerImages → ensureReportingTask →
 *   onReportPublished (peer-review eligibility) → closeStudyIfDone
 */

const TABLES: Record<FlowName, { table: string; updatedAt: boolean; noCol?: string }> = {
  order: { table: "radiology_orders", updatedAt: true, noCol: "order_no" },
  appointment: { table: "appointments", updatedAt: true, noCol: "appointment_no" },
  study: { table: "studies", updatedAt: false, noCol: "accession_no" },
  reporting_task: { table: "reporting_tasks", updatedAt: false },
  report: { table: "radiology_reports", updatedAt: true, noCol: "report_no" },
  critical_finding: { table: "critical_findings", updatedAt: false },
  peer_case: { table: "peer_review_cases", updatedAt: false, noCol: "case_no" },
  discrepancy: { table: "discrepancy_records", updatedAt: false },
  qa_audit: { table: "qa_audits", updatedAt: false, noCol: "audit_no" },
  capa: { table: "capa_records", updatedAt: true, noCol: "capa_no" },
  incident: { table: "incidents", updatedAt: false, noCol: "incident_no" },
};

const SAFE_COL = /^[a-z_][a-z0-9_]*$/;

export async function transition(
  c: Queryable,
  actor: Actor,
  flow: FlowName,
  id: string,
  to: string,
  opts: { set?: Record<string, unknown>; summary?: string; details?: Record<string, unknown>; allowSame?: boolean } = {},
): Promise<{ from: string; row: Record<string, unknown> }> {
  const t = TABLES[flow];
  if (!(to in FLOWS[flow])) throw new AppError("INVALID_STATUS", `Unknown ${flow} status ${to}.`);
  const cur = await c.one<Record<string, unknown> & { status: string }>(
    `SELECT * FROM ${t.table} WHERE id=$1 FOR UPDATE`, [id]);
  if (!cur) throw new AppError("NOT_FOUND", `${label(flow)} not found.`, 404);
  if ("hospital_id" in cur && cur.hospital_id && cur.hospital_id !== actor.hospitalId) {
    throw new AppError("NOT_FOUND", `${label(flow)} not found.`, 404);
  }
  const from = cur.status;
  if (!(opts.allowSame && from === to) && !canTransition(flow, from, to)) {
    throw new AppError(
      "INVALID_TRANSITION",
      `${label(flow)} ${t.noCol ? cur[t.noCol] + " " : ""}cannot move from “${label(from)}” to “${label(to)}”.`,
      409,
    );
  }
  const sets = ["status=$2"];
  const params: unknown[] = [id, to];
  for (const [k, v] of Object.entries(opts.set ?? {})) {
    if (!SAFE_COL.test(k)) throw new Error(`Unsafe column ${k}`);
    params.push(v);
    sets.push(`${k}=$${params.length}`);
  }
  if (t.updatedAt) sets.push("updated_at=now()");
  if ("version" in cur) sets.push("version=version+1");
  const row = await c.one<Record<string, unknown>>(`UPDATE ${t.table} SET ${sets.join(", ")} WHERE id=$1 RETURNING *`, params);
  await audit(c, actor, `${flow}.status`, flow, id,
    opts.summary ?? `${label(flow)} ${t.noCol ? cur[t.noCol] : ""}: ${label(from)} → ${label(to)}`,
    { from, to, ...(opts.details ?? {}) });
  return { from, row: row! };
}

// ======================================================================
// Journey hand-offs
// ======================================================================

type ApptRow = {
  id: string; hospital_id: string; order_id: string; patient_id: string; procedure_id: string; equipment_id: string | null;
  radiologist_id: string | null; status: string; appointment_no: string;
};

/** Step 8: technician starts the scan. Creates the study record (DICOM Study Instance UID + accession). */
export async function startScan(c: Queryable, actor: Actor, appointmentId: string) {
  const a = await c.one<ApptRow & { prep_confirmed: boolean; requires_prep: boolean; modality_id: string }>(
    `SELECT a.*, p.requires_prep, p.modality_id FROM appointments a JOIN procedures p ON p.id=a.procedure_id
     WHERE a.id=$1 AND a.hospital_id=$2`, [appointmentId, actor.hospitalId]);
  if (!a) throw new AppError("NOT_FOUND", "Appointment not found.", 404);
  if (a.requires_prep && !a.prep_confirmed) {
    throw new AppError("PREP_INCOMPLETE",
      "Required preparation has not been confirmed for this patient. Confirm preparation (or reschedule) before starting the scan.", 409);
  }
  const eq = a.equipment_id
    ? await c.one<{ status: string; name: string }>("SELECT status, name FROM equipment WHERE id=$1", [a.equipment_id]) : null;
  if (eq && eq.status !== "operational") {
    throw new AppError("EQUIPMENT_UNAVAILABLE", `${eq.name} is marked “${eq.status}”. Move the appointment to another scanner before starting.`, 409);
  }
  await transition(c, actor, "appointment", appointmentId, "IN_PROGRESS", { set: { actual_start_at: new Date() } });
  await transition(c, actor, "order", a.order_id, "IN_PROGRESS");
  const accession = await nextNo(c, "ACC");
  const uid = `2.25.${BigInt("0x" + crypto.randomUUID().replace(/-/g, "")).toString()}`;
  const study = await c.one<{ id: string }>(
    `INSERT INTO studies (hospital_id, study_uid, accession_no, order_id, appointment_id, patient_id, procedure_id, modality_id, equipment_id, started_at, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),'IN_PROGRESS') RETURNING id`,
    [actor.hospitalId, uid, accession, a.order_id, a.id, a.patient_id, a.procedure_id, a.modality_id, a.equipment_id]);
  await audit(c, actor, "study.create", "study", study!.id, `Study ${accession} started for ${a.appointment_no}`);
  return study!.id;
}

/**
 * Step 9: scan completed. If `imagesReceived` (demo modality / PACS confirmed) the images are
 * registered and a reporting task is generated; otherwise the study waits in COMPLETED with
 * images_status = 'pending' and the image-reconciliation job raises an alert.
 */
export async function completeScan(
  c: Queryable, actor: Actor, appointmentId: string, opts: { imagesReceived?: boolean; seriesCount?: number } = {},
) {
  const a = await c.one<ApptRow>("SELECT * FROM appointments WHERE id=$1 AND hospital_id=$2", [appointmentId, actor.hospitalId]);
  if (!a) throw new AppError("NOT_FOUND", "Appointment not found.", 404);
  const study = await c.one<{ id: string }>("SELECT id FROM studies WHERE appointment_id=$1", [appointmentId]);
  if (!study) throw new AppError("NO_STUDY", "No study is in progress for this appointment. Start the scan first.", 409);
  await transition(c, actor, "appointment", appointmentId, "SCAN_COMPLETED", { set: { actual_end_at: new Date() } });
  await transition(c, actor, "order", a.order_id, "COMPLETED");
  await transition(c, actor, "study", study.id, "COMPLETED", { set: { completed_at: new Date() } });
  if (opts.imagesReceived !== false) await registerImages(c, actor, study.id, opts.seriesCount ?? 3);
  return study.id;
}

const SERIES_NAMES: Record<string, string[]> = {
  MR: ["Localiser", "T1 SAG", "T2 AX", "FLAIR AX", "DWI", "T1 POST-C"],
  CT: ["Scout", "Axial 5mm", "Axial 1mm", "Coronal MPR", "Sagittal MPR"],
  XR: ["PA", "Lateral"],
  US: ["Grayscale", "Doppler"],
  MG: ["RCC", "LCC", "RMLO", "LMLO"],
  PET: ["CT AC", "PET AC", "Fused"],
  FL: ["Spot", "Run"],
  DEXA: ["Lumbar spine", "Hip"],
};

/** Step 10: images available (demo-mode synthetic series metadata, or PACS confirmation). */
export async function registerImages(c: Queryable, actor: Actor, studyId: string, seriesCount = 3) {
  const s = await c.one<{ id: string; modality_id: string; study_uid: string; status: string; image_source: string }>(
    "SELECT id, modality_id, study_uid, status, image_source FROM studies WHERE id=$1", [studyId]);
  if (!s) throw new AppError("NOT_FOUND", "Study not found.", 404);
  const names = SERIES_NAMES[s.modality_id] ?? ["Series"];
  const n = Math.max(1, Math.min(seriesCount, names.length));
  let total = 0;
  for (let i = 0; i < n; i++) {
    const imgs = s.modality_id === "CT" || s.modality_id === "MR" ? 40 + i * 25 : 2 + i;
    total += imgs;
    await c.query(
      `INSERT INTO study_series (study_id, series_uid, series_number, description, modality, num_images)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (series_uid) DO NOTHING`,
      [s.id, `${s.study_uid}.${i + 1}`, i + 1, names[i], s.modality_id, imgs]);
  }
  await transition(c, actor, "study", s.id, "IMAGES_AVAILABLE", {
    set: { images_status: "available", images_available_at: new Date(), num_series: n, num_images: total },
    summary: `Images available (${n} series, ${total} images, source: ${s.image_source === "demo" ? "demonstration metadata" : "PACS"})`,
  });
  await ensureReportingTask(c, actor, s.id);
}

/** Step 11: create the reporting task exactly once per study (enforced by a partial unique index). */
export async function ensureReportingTask(c: Queryable, actor: Actor, studyId: string) {
  const existing = await c.one<{ id: string }>(
    "SELECT id FROM reporting_tasks WHERE study_id=$1 AND status<>'CANCELLED'", [studyId]);
  if (existing) return { id: existing.id, created: false };
  const s = await c.one<{ hospital_id: string; modality_id: string; priority: string; accession_no: string; completed_at: Date; status: string }>(
    `SELECT s.hospital_id, s.modality_id, o.priority, s.accession_no, s.completed_at, s.status
     FROM studies s JOIN radiology_orders o ON o.id=s.order_id WHERE s.id=$1`, [studyId]);
  if (!s) throw new AppError("NOT_FOUND", "Study not found.", 404);
  if (s.status !== "IMAGES_AVAILABLE") {
    throw new AppError("IMAGES_NOT_AVAILABLE", "A reporting task can only be created once images are available.", 409);
  }
  const mins = await slaMinutes(c, s.hospital_id, s.modality_id, s.priority);
  const base = s.completed_at ? new Date(s.completed_at) : new Date();
  const task = await c.one<{ id: string }>(
    `INSERT INTO reporting_tasks (hospital_id, study_id, priority, sla_due_at)
     VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
    [s.hospital_id, studyId, s.priority, new Date(base.getTime() + mins * 60_000)]);
  if (!task) {
    const again = await c.one<{ id: string }>("SELECT id FROM reporting_tasks WHERE study_id=$1 AND status<>'CANCELLED'", [studyId]);
    return { id: again!.id, created: false };
  }
  await audit(c, actor, "reporting_task.create", "reporting_task", task.id, `Reporting task created for ${s.accession_no} (SLA ${mins} min)`);
  await notify(c, {
    hospitalId: s.hospital_id, roleId: "RADIOLOGIST", category: "reporting",
    priority: s.priority === "EMERGENCY" ? "critical" : s.priority === "URGENT" ? "high" : "normal",
    title: `${label(s.priority)} ${s.modality_id} study ready for reporting`,
    body: `Accession ${s.accession_no}`, link: `/radiology/worklist`, entityType: "reporting_task", entityId: task.id,
    dedupeKey: `task-created:${task.id}`,
  });
  return { id: task.id, created: true };
}

/**
 * Steps 15–16: after publication, mark the study reported, complete the task and run the
 * peer-review eligibility check against active rules (high-risk/critical always, else % sampling).
 */
export async function onReportPublished(c: Queryable, actor: Actor, reportId: string) {
  const r = await c.one<{ id: string; study_id: string; task_id: string | null; author_id: string; has_critical: boolean; hospital_id: string; modality_id: string; report_no: string }>(
    `SELECT r.id, r.study_id, r.task_id, r.author_id, r.has_critical, r.hospital_id, s.modality_id, r.report_no
     FROM radiology_reports r JOIN studies s ON s.id=r.study_id WHERE r.id=$1`, [reportId]);
  if (!r) throw new AppError("NOT_FOUND", "Report not found.", 404);
  const st = await c.one<{ status: string }>("SELECT status FROM studies WHERE id=$1", [r.study_id]);
  if (st?.status === "REPORTING") await transition(c, actor, "study", r.study_id, "REPORTED");
  if (r.task_id) {
    const t = await c.one<{ status: string }>("SELECT status FROM reporting_tasks WHERE id=$1", [r.task_id]);
    if (t && t.status !== "COMPLETED") {
      await transition(c, actor, "reporting_task", r.task_id, "COMPLETED", { set: { completed_at: new Date() } });
    }
  }
  return peerReviewEligibility(c, actor, r);
}

async function peerReviewEligibility(
  c: Queryable, actor: Actor,
  r: { id: string; study_id: string; author_id: string; has_critical: boolean; hospital_id: string; modality_id: string; report_no: string },
) {
  const rules = await c.query<{ id: string; method: string; modality_id: string | null; percentage: number | null; blind: boolean; due_days: number }>(
    "SELECT * FROM peer_review_rules WHERE hospital_id=$1 AND is_active AND method IN ('high_risk','percentage','modality')",
    [r.hospital_id]);
  let chosen: (typeof rules)[number] | undefined;
  let reason = "";
  for (const rule of rules) {
    if (rule.method === "high_risk" && r.has_critical) { chosen = rule; reason = "High-risk: report contains a critical finding"; break; }
  }
  if (!chosen) {
    for (const rule of rules) {
      if ((rule.method === "percentage" || (rule.method === "modality" && rule.modality_id === r.modality_id)) && rule.percentage) {
        // Deterministic per report so a retried check gives the same answer.
        const h = parseInt(r.id.replace(/-/g, "").slice(0, 8), 16) % 10000;
        if (h < Number(rule.percentage) * 100) { chosen = rule; reason = `${rule.percentage}% ${rule.method === "modality" ? r.modality_id + " " : ""}sampling`; break; }
      }
    }
  }
  await audit(c, actor, "peer.eligibility", "report", r.id,
    chosen ? `Selected for peer review: ${reason}` : "Peer-review eligibility checked: not sampled");
  if (!chosen) return { selected: false as const };
  const caseId = await createPeerCase(c, actor, {
    reportId: r.id, source: chosen.method, ruleId: chosen.id, reason, blind: chosen.blind, dueDays: chosen.due_days,
  });
  return { selected: true as const, caseId };
}

/** Create a peer-review case (used by eligibility check, sampling job and manual selection). */
export async function createPeerCase(
  c: Queryable, actor: Actor,
  p: { reportId: string; source: string; ruleId?: string | null; reason: string; blind?: boolean; dueDays?: number },
): Promise<string> {
  const r = await c.one<{ id: string; study_id: string; author_id: string; hospital_id: string; status: string; report_no: string }>(
    "SELECT id, study_id, author_id, hospital_id, status, report_no FROM radiology_reports WHERE id=$1 AND hospital_id=$2",
    [p.reportId, actor.hospitalId]);
  if (!r) throw new AppError("NOT_FOUND", "Report not found.", 404);
  if (!["SIGNED", "FINALIZED", "PUBLISHED"].includes(r.status)) {
    throw new AppError("NOT_ELIGIBLE", "Only signed reports can be selected for peer review.", 409);
  }
  const live = await c.one<{ case_no: string }>(
    "SELECT case_no FROM peer_review_cases WHERE report_id=$1 AND status NOT IN ('CANCELLED','CLOSED')", [r.id]);
  if (live) throw new AppError("ALREADY_IN_REVIEW", `Report ${r.report_no} is already under peer review (${live.case_no}).`, 409);
  if (p.source !== "followup" && p.source !== "complaint") {
    const done = await c.one<{ case_no: string }>("SELECT case_no FROM peer_review_cases WHERE report_id=$1 AND status='CLOSED'", [r.id]);
    if (done) throw new AppError("ALREADY_REVIEWED", `Report ${r.report_no} was already reviewed (${done.case_no}). Use a follow-up review instead.`, 409);
  }
  const caseNo = await nextNo(c, "PR");
  const row = await c.one<{ id: string }>(
    `INSERT INTO peer_review_cases (hospital_id, case_no, report_id, study_id, original_radiologist_id, rule_id, source, selection_reason, blind, due_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + ($10 || ' days')::interval, $11) RETURNING id`,
    [r.hospital_id, caseNo, r.id, r.study_id, r.author_id, p.ruleId ?? null, p.source, p.reason, p.blind ?? true,
     String(p.dueDays ?? 7), actor.userId || null]);
  await audit(c, actor, "peer_case.create", "peer_case", row!.id, `Peer-review case ${caseNo} selected (${p.reason})`);
  await notify(c, {
    hospitalId: r.hospital_id, roleId: "DEPT_HEAD", category: "peer_review", title: `Peer-review case ${caseNo} awaiting reviewer`,
    body: p.reason, link: `/peer-review/cases/${row!.id}`, entityType: "peer_case", entityId: row!.id, dedupeKey: `peer-new:${row!.id}`,
  });
  return row!.id;
}

/** Step 20: close the study when the report is published and no peer review is still open. */
export async function closeStudyIfDone(c: Queryable, actor: Actor, studyId: string) {
  const s = await c.one<{ status: string }>("SELECT status FROM studies WHERE id=$1", [studyId]);
  if (s?.status !== "REPORTED") return false;
  const openPeer = await c.one("SELECT 1 FROM peer_review_cases WHERE study_id=$1 AND status NOT IN ('CLOSED','CANCELLED')", [studyId]);
  if (openPeer) return false;
  const openCrit = await c.one("SELECT 1 FROM critical_findings WHERE study_id=$1 AND status<>'RESOLVED'", [studyId]);
  if (openCrit) return false;
  await transition(c, actor, "study", studyId, "CLOSED", { summary: "Case closed: report published, reviews and critical findings resolved" });
  return true;
}

/** Whether the separate verification stage is required (configurable per hospital). */
export const requiresVerification = (c: Queryable, hospitalId: string) =>
  getSetting<boolean>(c, hospitalId, "reporting.require_verification", false);

export { notifyPractitioner };
