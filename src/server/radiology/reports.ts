import { fmtDate, fmtDateTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { tx, type Queryable } from "../db";
import {
  AppError, assertPerm, audit, can, forbidden, invalid, nextNo, notFound, notify, notifyPractitioner, type Actor,
} from "../core";
import { closeStudyIfDone, ensureReportingTask, onReportPublished, requiresVerification, transition } from "../workflow";
import {
  assertRequired, contentHash, EDITABLE_REPORT, eligibility, loadReport, nextVersionNo, normaliseSections, practitionerName,
  requirePractitioner, SECTION_KEYS, SECTION_LABELS, sectionsOf, SIGNED_STATES, type ReportRow, type Sections,
} from "./common";

const IMAGES_OK = ["available", "partial"];

// ====================================================================== open / author

/**
 * Open (or create) the report for a study. Creates a DRAFT from the procedure's template the first time,
 * moves the task to IN_PROGRESS and the study to REPORTING. Only the assigned radiologist may author;
 * a department head / coordinator-radiologist (report.assign) may take the study over.
 */
export async function openReport(actor: Actor, studyId: string): Promise<{ id: string; created: boolean }> {
  assertPerm(actor, "report.write");
  const me = requirePractitioner(actor);
  return tx(async (c) => {
    const s = await c.one<{
      id: string; status: string; images_status: string; accession_no: string; patient_id: string; modality_id: string;
      clinical_indication: string; proc_name: string; template_id: string | null; created_at: Date; procedure_id: string;
    }>(
      `SELECT s.id, s.status, s.images_status, s.accession_no, s.patient_id, s.modality_id, s.created_at, s.procedure_id,
              o.clinical_indication, pr.name AS proc_name, pr.template_id
       FROM studies s JOIN radiology_orders o ON o.id=s.order_id JOIN procedures pr ON pr.id=s.procedure_id
       WHERE s.id=$1 AND s.hospital_id=$2 FOR UPDATE OF s`, [studyId, actor.hospitalId]);
    if (!s) throw notFound("Study");
    if (!IMAGES_OK.includes(s.images_status) || ["IN_PROGRESS", "COMPLETED", "CANCELLED"].includes(s.status)) {
      throw new AppError("IMAGES_NOT_AVAILABLE",
        `Images for study ${s.accession_no} are not available (image status: ${s.images_status}). Reporting cannot start without images. ` +
        `Ask the technologist / medical administration to check the modality-to-PACS transfer; once the images are confirmed, use “Mark images received” on this study.`, 409);
    }

    let task = await c.one<{ id: string; status: string; assigned_to: string | null }>(
      "SELECT id, status, assigned_to FROM reporting_tasks WHERE study_id=$1 AND status<>'CANCELLED' FOR UPDATE", [studyId]);
    if (!task && s.status === "IMAGES_AVAILABLE") {
      const t = await ensureReportingTask(c, actor, studyId);
      task = await c.one("SELECT id, status, assigned_to FROM reporting_tasks WHERE id=$1", [t.id]);
    }
    if (!task) throw new AppError("NO_TASK", "This study has no reporting task. Ask the reporting coordinator to regenerate it.", 409);

    const existing = await c.one<{ id: string; author_id: string; status: string }>(
      "SELECT id, author_id, status FROM radiology_reports WHERE study_id=$1", [studyId]);

    if (task.status !== "COMPLETED" && task.assigned_to !== me) {
      if (task.status === "UNASSIGNED") {
        throw new AppError("NOT_ASSIGNED", `Study ${s.accession_no} is not assigned to you. Claim it first (Claim button on the worklist or this page).`, 409);
      }
      if (!can(actor, "report.assign")) {
        const who = await practitionerName(c, task.assigned_to);
        throw new AppError("ASSIGNED_TO_OTHER", `Study ${s.accession_no} is assigned to ${who ?? "another radiologist"}. Ask the reporting coordinator to reassign it if you should report it.`, 403);
      }
      if (!["ASSIGNED", "IN_PROGRESS"].includes(task.status)) {
        throw new AppError("ASSIGNED_TO_OTHER", `Study ${s.accession_no} is ${label(task.status).toLowerCase()} with another radiologist and cannot be taken over now.`, 409);
      }
      const el = await eligibility(c, actor.hospitalId, me, s.modality_id);
      if (el.hard.length) throw new AppError("NOT_ELIGIBLE", el.hard.join(" "), 409);
      await transition(c, actor, "reporting_task", task.id, "ASSIGNED", {
        allowSame: true, set: { assigned_to: me, assigned_by: actor.userId || null, assigned_at: new Date() },
        summary: `Task ${s.accession_no}: taken over by ${actor.name}`, details: { previous: task.assigned_to },
      });
      await notifyPractitioner(c, task.assigned_to, {
        hospitalId: actor.hospitalId, category: "reporting", title: `Study ${s.accession_no} taken over by ${actor.name}`, link: "/radiology/worklist",
      });
      task = { ...task, status: "ASSIGNED", assigned_to: me };
    }

    if (existing) {
      if (EDITABLE_REPORT.includes(existing.status) && existing.author_id !== me && task.assigned_to === me) {
        await c.query("UPDATE radiology_reports SET author_id=$2, updated_at=now(), lock_version=lock_version+1 WHERE id=$1", [existing.id, me]);
        await audit(c, actor, "report.takeover", "report", existing.id, `Unsigned draft taken over by ${actor.name}`, { previous_author: existing.author_id });
      }
      if (task.status === "ASSIGNED" && task.assigned_to === me) await transition(c, actor, "reporting_task", task.id, "IN_PROGRESS");
      if (s.status === "IMAGES_AVAILABLE") await transition(c, actor, "study", studyId, "REPORTING");
      return { id: existing.id, created: false };
    }

    const tpl = s.template_id
      ? await c.one<{ sections: Record<string, string> }>("SELECT sections FROM report_templates WHERE id=$1", [s.template_id]) : null;
    const prior = await c.one<{ accession_no: string; created_at: Date; name: string }>(
      `SELECT s2.accession_no, s2.created_at, pr.name FROM studies s2 JOIN procedures pr ON pr.id=s2.procedure_id
       WHERE s2.patient_id=$1 AND s2.id<>$2 AND s2.modality_id=$3 AND s2.created_at < $4 AND s2.status IN ('REPORTED','CLOSED','REPORTING')
       ORDER BY s2.created_at DESC LIMIT 1`, [s.patient_id, studyId, s.modality_id, s.created_at]);
    const sections: Sections = normaliseSections({
      clinical_indication: s.clinical_indication,
      examination: s.proc_name,
      technique: tpl?.sections?.technique ?? "",
      comparison: prior ? `Compared with ${prior.name} of ${fmtDate(prior.created_at)} (${prior.accession_no}).` : "None available.",
      findings: tpl?.sections?.findings ?? "",
      impression: tpl?.sections?.impression ?? "",
      recommendations: tpl?.sections?.recommendations ?? "",
    });
    const reportNo = await nextNo(c, "RPT");
    const row = await c.one<{ id: string }>(
      `INSERT INTO radiology_reports (hospital_id, report_no, study_id, task_id, patient_id, author_id, template_id, status,
         clinical_indication, examination, technique, comparison, findings, impression, recommendations)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [actor.hospitalId, reportNo, studyId, task.id, s.patient_id, me, s.template_id, ...SECTION_KEYS.map((k) => sections[k])]);
    await audit(c, actor, "report.create", "report", row!.id, `Report ${reportNo} drafted from template for ${s.accession_no}`);
    if (task.status === "ASSIGNED") await transition(c, actor, "reporting_task", task.id, "IN_PROGRESS");
    if (s.status === "IMAGES_AVAILABLE") await transition(c, actor, "study", studyId, "REPORTING");
    return { id: row!.id, created: true };
  });
}

function assertAuthor(r: ReportRow, me: string, verb: string) {
  if (r.author_id !== me) throw forbidden(`Only the reporting radiologist can ${verb} report ${r.report_no}.`);
}

function assertEditable(r: ReportRow) {
  if (SIGNED_STATES.includes(r.status)) {
    throw new AppError("REPORT_SIGNED", `Report ${r.report_no} is signed and can no longer be edited. Issue an addendum or a correction instead (the signed version is preserved).`, 409);
  }
  if (!EDITABLE_REPORT.includes(r.status)) {
    throw new AppError("REPORT_LOCKED", `Report ${r.report_no} is ${label(r.status).toLowerCase()} and locked for editing. The verifier can send it back to you for changes.`, 409);
  }
}

/**
 * Save the report text. Optimistic locking on `lock_version`. Autosave (explicit=false) updates the row and bumps
 * lock_version without creating a version; an explicit save also writes a `draft` version snapshot.
 */
export async function saveDraft(
  actor: Actor, reportId: string, input: Partial<Record<string, unknown>>, lockVersion: number, opts: { explicit?: boolean } = {},
) {
  assertPerm(actor, "report.write");
  const me = requirePractitioner(actor);
  const s = normaliseSections(input);
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    assertEditable(r);
    assertAuthor(r, me, "edit");
    const upd = await c.one<{ lock_version: number; updated_at: Date }>(
      `UPDATE radiology_reports SET clinical_indication=$3, examination=$4, technique=$5, comparison=$6, findings=$7, impression=$8,
         recommendations=$9, lock_version=lock_version+1, updated_at=now()
       WHERE id=$1 AND lock_version=$2 RETURNING lock_version, updated_at`,
      [reportId, lockVersion, ...SECTION_KEYS.map((k) => s[k])]);
    if (!upd) {
      throw new AppError("EDIT_CONFLICT",
        `Report was changed elsewhere (last saved ${fmtDateTime(r.updated_at)}). Nothing was overwritten. Your text is still in the editor: copy anything you need, then reload to see the latest version and re-apply your changes.`, 409);
    }
    if (r.status === "DRAFT") await transition(c, actor, "report", reportId, "IN_PROGRESS", { summary: `Report ${r.report_no}: drafting started` });
    let versionNo: number | null = null;
    if (opts.explicit) {
      versionNo = await nextVersionNo(c, reportId);
      await c.query(
        `INSERT INTO report_versions (report_id, version_no, kind, content, author_user_id, author_name) VALUES ($1,$2,'draft',$3,$4,$5)`,
        [reportId, versionNo, JSON.stringify(s), actor.userId || null, actor.name]);
      await c.query("UPDATE radiology_reports SET current_version=$2 WHERE id=$1", [reportId, versionNo]);
      await audit(c, actor, "report.save", "report", reportId, `Report ${r.report_no}: draft saved (version ${versionNo})`);
    }
    return { lockVersion: upd.lock_version, savedAt: upd.updated_at, versionNo };
  });
}

// ====================================================================== verification

async function assertVerifierPractitioner(c: Queryable, hospitalId: string, practitionerId: string) {
  const v = await c.one<{ full_name: string; ok: boolean }>(
    `SELECT p.full_name, EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id
        WHERE ur.user_id=p.user_id AND rp.permission_id='report.verify') AS ok
     FROM practitioners p WHERE p.id=$1 AND p.hospital_id=$2`, [practitionerId, hospitalId]);
  if (!v) throw notFound("Verifier");
  if (!v.ok) throw invalid(`${v.full_name} is not authorised to verify reports. Choose a senior radiologist or the department head.`);
  return v.full_name;
}

/** Radiologists who may verify (report.verify), excluding the author. */
export async function verifierOptions(c: Queryable, hospitalId: string, excludePractitionerId: string | null) {
  return c.query<{ id: string; full_name: string; availability_status: string }>(
    `SELECT p.id, p.full_name, p.availability_status FROM practitioners p
     WHERE p.hospital_id=$1 AND p.id IS DISTINCT FROM $2 AND EXISTS (
       SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id WHERE ur.user_id=p.user_id AND rp.permission_id='report.verify')
     ORDER BY (p.availability_status='available') DESC, p.full_name`, [hospitalId, excludePractitionerId]);
}

export async function submitForVerification(actor: Actor, reportId: string, verifierId: string) {
  assertPerm(actor, "report.write");
  const me = requirePractitioner(actor);
  if (!verifierId) throw invalid("Choose the radiologist who should verify this report.");
  if (verifierId === me) throw invalid("You cannot verify your own report. Choose a different senior radiologist.");
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    assertEditable(r);
    assertAuthor(r, me, "submit");
    const s = sectionsOf(r);
    assertRequired(s);
    const name = await assertVerifierPractitioner(c, actor.hospitalId, verifierId);
    const mod = await c.one<{ modality_id: string }>("SELECT modality_id FROM studies WHERE id=$1", [r.study_id]);
    // Verifiers must be available today; credentialing for the modality is the author's, verification is a senior second read.
    const el = await eligibility(c, actor.hospitalId, verifierId, mod!.modality_id);
    const unavailable = el.hard.filter((h) => !h.includes("not credentialed"));
    if (unavailable.length) throw new AppError("NOT_ELIGIBLE", `${unavailable.join(" ")} Choose another verifier.`, 409);
    const v = await nextVersionNo(c, reportId);
    await c.query(
      `INSERT INTO report_versions (report_id, version_no, kind, content, reason, author_user_id, author_name) VALUES ($1,$2,'draft',$3,$4,$5,$6)`,
      [reportId, v, JSON.stringify(s), `Submitted for verification to ${name}`, actor.userId || null, actor.name]);
    await transition(c, actor, "report", reportId, "PENDING_VERIFICATION", {
      set: { submitted_at: new Date(), verifier_id: verifierId, current_version: v },
      summary: `Report ${r.report_no}: submitted for verification to ${name}`,
    });
    if (r.task_id) {
      const t = await c.one<{ status: string }>("SELECT status FROM reporting_tasks WHERE id=$1", [r.task_id]);
      if (t?.status === "ASSIGNED") await transition(c, actor, "reporting_task", r.task_id, "IN_PROGRESS");
      if (t && ["ASSIGNED", "IN_PROGRESS"].includes(t.status)) await transition(c, actor, "reporting_task", r.task_id, "PENDING_VERIFICATION");
    }
    await notifyPractitioner(c, verifierId, {
      hospitalId: actor.hospitalId, category: "reporting", priority: "high", title: `Report ${r.report_no} awaiting your verification`,
      body: `Submitted by ${actor.name}`, link: `/radiology/studies/${r.study_id}`, entityType: "report", entityId: reportId,
    });
    return { id: reportId };
  });
}

export async function verifyReport(actor: Actor, reportId: string, note = "") {
  assertPerm(actor, "report.verify");
  const me = requirePractitioner(actor);
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    if (r.status !== "PENDING_VERIFICATION") throw new AppError("INVALID_TRANSITION", `Report ${r.report_no} is ${label(r.status).toLowerCase()}, not awaiting verification.`, 409);
    if (r.author_id === me) throw forbidden("You authored this report. A different radiologist must verify it.");
    if (r.verifier_id && r.verifier_id !== me && !can(actor, "report.assign")) {
      const who = await practitionerName(c, r.verifier_id);
      throw forbidden(`This report was sent to ${who ?? "another radiologist"} for verification.`);
    }
    const s = sectionsOf(r);
    assertRequired(s);
    await transition(c, actor, "report", reportId, "VERIFIED", {
      set: { verified_at: new Date(), verifier_id: me }, summary: `Report ${r.report_no}: verified by ${actor.name}`,
    });
    await c.query(
      `INSERT INTO report_signatures (report_id, version_no, signer_practitioner_id, signer_user_id, role, method, content_hash)
       VALUES ($1,$2,$3,$4,'verifier','internal',$5)`, [reportId, r.current_version, me, actor.userId || null, contentHash(s)]);
    if (note.trim()) {
      await c.query("INSERT INTO report_comments (report_id, kind, body, author_user_id, author_name) VALUES ($1,'verification_note',$2,$3,$4)",
        [reportId, note.trim(), actor.userId || null, actor.name]);
    }
    await notifyPractitioner(c, r.author_id, {
      hospitalId: actor.hospitalId, category: "reporting", title: `Report ${r.report_no} verified — ready to sign`,
      body: note.trim() || `Verified by ${actor.name}`, link: `/radiology/studies/${r.study_id}`, entityType: "report", entityId: reportId,
    });
    return { id: reportId };
  });
}

export async function sendBack(actor: Actor, reportId: string, comment: string) {
  assertPerm(actor, "report.verify");
  const me = requirePractitioner(actor);
  if (comment.trim().length < 5) throw invalid("Explain what needs to change (at least 5 characters). The author sees this comment.");
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    if (r.status !== "PENDING_VERIFICATION") throw new AppError("INVALID_TRANSITION", `Report ${r.report_no} is not awaiting verification.`, 409);
    if (r.author_id === me) throw forbidden("You cannot send back your own report.");
    await transition(c, actor, "report", reportId, "IN_PROGRESS", { summary: `Report ${r.report_no}: sent back by ${actor.name}`, details: { comment } });
    if (r.task_id) {
      const t = await c.one<{ status: string }>("SELECT status FROM reporting_tasks WHERE id=$1", [r.task_id]);
      if (t?.status === "PENDING_VERIFICATION") await transition(c, actor, "reporting_task", r.task_id, "IN_PROGRESS");
    }
    await c.query("INSERT INTO report_comments (report_id, kind, body, author_user_id, author_name) VALUES ($1,'send_back',$2,$3,$4)",
      [reportId, comment.trim(), actor.userId || null, actor.name]);
    await notifyPractitioner(c, r.author_id, {
      hospitalId: actor.hospitalId, category: "reporting", priority: "high", title: `Report ${r.report_no} sent back for changes`,
      body: comment.trim(), link: `/radiology/studies/${r.study_id}`, entityType: "report", entityId: reportId,
    });
    return { id: reportId };
  });
}

// ====================================================================== sign / finalize / publish

const normMrn = (s: string) => s.replace(/\s+/g, "").toUpperCase();

/**
 * Sign the report. Wrong-patient guard: the signer must re-type the patient's MRN. A report flagged as critical
 * cannot be signed until a critical finding with at least one communication record exists.
 */
export async function signReport(actor: Actor, reportId: string, opts: { confirmPatientMrn: string }) {
  assertPerm(actor, "report.sign");
  const me = requirePractitioner(actor);
  const typed = normMrn(opts.confirmPatientMrn ?? "");
  if (!typed) throw invalid("Re-type the patient's MRN to confirm you are signing the correct patient's report.");
  const pat = await tx((c) => c.one<{ mrn: string; full_name: string; report_no: string }>(
    `SELECT p.mrn, p.full_name, r.report_no FROM radiology_reports r JOIN patients p ON p.id=r.patient_id WHERE r.id=$1 AND r.hospital_id=$2`,
    [reportId, actor.hospitalId]));
  if (!pat) throw notFound("Report");
  if (normMrn(pat.mrn) !== typed) {
    // Record the near-miss (separate transaction: the sign attempt itself is refused).
    await tx((c) => audit(c, actor, "report.sign_blocked", "report", reportId,
      `Signing of ${pat.report_no} blocked: MRN confirmation did not match the report's patient`, { typed: opts.confirmPatientMrn }));
    throw new AppError("WRONG_PATIENT",
      `The MRN you entered (${opts.confirmPatientMrn.trim()}) does not match this report's patient. Signing was blocked. Check that the images and report belong to the patient shown in the banner, then re-type the MRN exactly.`, 409);
  }
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    if (SIGNED_STATES.includes(r.status)) throw new AppError("ALREADY_SIGNED", `Report ${r.report_no} is already signed. Use an addendum or correction to change it.`, 409);
    if (r.status === "PENDING_VERIFICATION") throw new AppError("AWAITING_VERIFICATION", `Report ${r.report_no} is awaiting verification and cannot be signed yet.`, 409);
    const needVerify = await requiresVerification(c, actor.hospitalId);
    if (needVerify && r.status !== "VERIFIED") {
      throw new AppError("VERIFICATION_REQUIRED", "Department policy requires verification by a second radiologist before signing. Submit the report for verification first.", 409);
    }
    if (r.status === "VERIFIED") {
      if (r.author_id !== me && r.verifier_id !== me) throw forbidden("Only the author or the verifying radiologist can sign this report.");
    } else {
      assertAuthor(r, me, "sign");
    }
    const s = sectionsOf(r);
    assertRequired(s);
    if (r.has_critical) {
      const comms = await c.one<{ findings: number; notes: number }>(
        `SELECT count(DISTINCT f.id)::int findings, count(n.id)::int notes
         FROM critical_findings f LEFT JOIN critical_notifications n ON n.critical_finding_id=f.id WHERE f.report_id=$1`, [reportId]);
      if (!comms?.findings) {
        throw new AppError("CRITICAL_NOT_RECORDED", "This report is marked as containing a critical finding, but no critical finding record exists. Record the critical finding (category, severity, description) in the Critical finding panel before signing.", 409);
      }
      if (!comms.notes) {
        throw new AppError("CRITICAL_NOT_COMMUNICATED", "This report contains a critical finding that has not been communicated. Record who was notified, how and when (Critical finding panel → Record notification) before signing.", 409);
      }
    }
    const v = await nextVersionNo(c, reportId);
    const hash = contentHash(s);
    const sigInt = await c.one<{ status: string }>("SELECT status FROM integrations WHERE hospital_id=$1 AND kind='signature'", [actor.hospitalId]);
    const method = sigInt?.status === "connected" ? "external_pending" : "internal";
    await c.query(
      `INSERT INTO report_versions (report_id, version_no, kind, content, author_user_id, author_name) VALUES ($1,$2,'signed',$3,$4,$5)`,
      [reportId, v, JSON.stringify(s), actor.userId || null, actor.name]);
    await c.query(
      `INSERT INTO report_signatures (report_id, version_no, signer_practitioner_id, signer_user_id, role, method, content_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [reportId, v, me, actor.userId || null, r.author_id === me ? "author" : "verifier", method, hash]);
    await transition(c, actor, "report", reportId, "SIGNED", {
      set: { signed_at: new Date(), current_version: v }, summary: `Report ${r.report_no}: signed by ${actor.name} (v${v}, ${method === "internal" ? "internal signature" : "external signature pending"})`,
      details: { content_hash: hash, mrn_confirmed: true },
    });
    return { id: reportId, versionNo: v, hash, method };
  });
}

function assertSignerOrHead(actor: Actor, r: ReportRow, verb: string) {
  const me = actor.practitionerId;
  if (me && (r.author_id === me || r.verifier_id === me)) return;
  if (can(actor, "report.assign")) return;
  throw forbidden(`Only the signing radiologist (or the department head) can ${verb} report ${r.report_no}.`);
}

export async function finalizeReport(actor: Actor, reportId: string) {
  assertPerm(actor, "report.sign");
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    assertSignerOrHead(actor, r, "finalize");
    await transition(c, actor, "report", reportId, "FINALIZED", { set: { finalized_at: new Date() } });
    return { id: reportId };
  });
}

/** Deliver a FINALIZED report: internal publication always; the HIS result interface per the `hl7` integration. */
async function deliver(c: Queryable, actor: Actor, r: ReportRow): Promise<{ published: boolean; message: string }> {
  const hl7 = await c.one<{ status: string; last_message: string | null }>(
    "SELECT status, last_message FROM integrations WHERE hospital_id=$1 AND kind='hl7'", [r.hospital_id]);
  if (hl7?.status === "error") {
    const err = `HIS result interface reported an error${hl7.last_message ? `: ${hl7.last_message}` : ""}. The report stays finalized; retry publication once the interface is restored.`;
    await c.query("UPDATE radiology_reports SET publish_error=$2, updated_at=now() WHERE id=$1", [r.id, err]);
    await c.query("INSERT INTO report_deliveries (report_id, channel, status, message, version_no, created_by) VALUES ($1,'hl7','failed',$2,$3,$4)",
      [r.id, err, r.current_version, actor.userId || null]);
    await audit(c, actor, "report.publish_failed", "report", r.id, `Report ${r.report_no}: publication failed`, { error: err });
    return { published: false, message: err };
  }
  await transition(c, actor, "report", r.id, "PUBLISHED", {
    set: { published_at: new Date(), publish_error: null },
    summary: `Report ${r.report_no} published (delivered internally; external HIS delivery ${hl7?.status === "pending_configuration" || !hl7 ? "pending configuration" : "simulated"})`,
  });
  await c.query("INSERT INTO report_deliveries (report_id, channel, status, message, version_no, created_by) VALUES ($1,'internal','delivered',$2,$3,$4)",
    [r.id, "Available to clinicians in the RIS result view.", r.current_version, actor.userId || null]);
  const hl7Status = !hl7 || hl7.status === "pending_configuration" ? "pending_configuration" : "delivered";
  const hl7Msg = hl7Status === "pending_configuration"
    ? "External HIS delivery pending configuration (no HL7 interface engine configured)."
    : "Simulated ORU^R01 result message recorded (demonstration interface; no external system contacted).";
  await c.query("INSERT INTO report_deliveries (report_id, channel, status, message, version_no, created_by) VALUES ($1,'hl7',$2,$3,$4,$5)",
    [r.id, hl7Status, hl7Msg, r.current_version, actor.userId || null]);
  await onReportPublished(c, actor, r.id);
  await closeStudyIfDone(c, actor, r.study_id);
  await notifyPractitioner(c, r.author_id, {
    hospitalId: r.hospital_id, category: "reporting", title: `Report ${r.report_no} published`, body: hl7Msg,
    link: `/radiology/studies/${r.study_id}`, entityType: "report", entityId: r.id, dedupeKey: `published:${r.id}`,
  });
  return { published: true, message: `Report published. Delivered internally; ${hl7Status === "pending_configuration" ? "external HIS delivery pending configuration" : "HIS delivery simulated"}.` };
}

export async function publishReport(actor: Actor, reportId: string) {
  assertPerm(actor, "report.sign");
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    assertSignerOrHead(actor, r, "publish");
    if (r.status !== "FINALIZED") throw new AppError("INVALID_TRANSITION", `Report ${r.report_no} must be finalized before publication (current: ${label(r.status)}).`, 409);
    return deliver(c, actor, r);
  });
}

/** Manual retry of a failed publication (FINALIZED report with publish_error). */
export async function retryPublish(actor: Actor, reportId: string) {
  if (!can(actor, "report.sign") && !can(actor, "report.assign")) assertPerm(actor, "report.sign");
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    if (r.status !== "FINALIZED") throw new AppError("INVALID_TRANSITION", `Report ${r.report_no} is ${label(r.status).toLowerCase()}; only finalized reports can be (re)published.`, 409);
    await audit(c, actor, "report.publish_retry", "report", reportId, `Publication retry for ${r.report_no}`, { previous_error: r.publish_error });
    return deliver(c, actor, r);
  });
}

/** For the background job runner (rad.publication_retry). Returns the number published. */
export async function retryFailedPublications(c: Queryable, actor: Actor) {
  const rows = await c.query<ReportRow>(
    "SELECT * FROM radiology_reports WHERE hospital_id=$1 AND status='FINALIZED' AND publish_error IS NOT NULL FOR UPDATE", [actor.hospitalId]);
  let n = 0;
  for (const r of rows) if ((await deliver(c, actor, r)).published) n++;
  return n;
}

// ====================================================================== addenda & corrections

async function notifyAmendment(c: Queryable, actor: Actor, r: ReportRow, kind: "Addendum" | "Correction", reason: string) {
  const live = await c.query<{ id: string; case_no: string; reviewer_id: string | null }>(
    `SELECT pc.id, pc.case_no, pa.reviewer_id FROM peer_review_cases pc
     LEFT JOIN peer_review_assignments pa ON pa.case_id=pc.id AND pa.status IN ('ASSIGNED','IN_PROGRESS')
     WHERE pc.report_id=$1 AND pc.status NOT IN ('CLOSED','CANCELLED')`, [r.id]);
  for (const pc of live) {
    await notifyPractitioner(c, pc.reviewer_id, {
      hospitalId: r.hospital_id, category: "peer_review", priority: "high", title: `${kind} issued on a report under review (${pc.case_no})`,
      body: reason, link: `/peer-review/cases/${pc.id}`, entityType: "peer_case", entityId: pc.id,
    });
    await notify(c, {
      hospitalId: r.hospital_id, roleId: "DEPT_HEAD", category: "peer_review", title: `${kind} on ${r.report_no} while under peer review (${pc.case_no})`,
      body: reason, link: `/peer-review/cases/${pc.id}`, entityType: "peer_case", entityId: pc.id,
    });
  }
  if (r.status === "PUBLISHED") {
    const ref = await c.one<{ referring_doctor: string }>(
      "SELECT o.referring_doctor FROM studies s JOIN radiology_orders o ON o.id=s.order_id WHERE s.id=$1", [r.study_id]);
    await notify(c, {
      hospitalId: r.hospital_id, roleId: "MA", category: "reporting", priority: kind === "Correction" ? "high" : "normal",
      title: `${kind} to published report ${r.report_no}: inform ${ref?.referring_doctor ?? "the referring doctor"}`,
      body: reason, link: `/radiology/reports/${r.id}/print`, entityType: "report", entityId: r.id,
    });
  }
}

export async function addReportAddendum(actor: Actor, reportId: string, text: string, reason: string) {
  assertPerm(actor, "report.addendum");
  const me = requirePractitioner(actor);
  if (text.trim().length < 5) throw invalid("Write the addendum text (at least 5 characters).");
  if (reason.trim().length < 5) throw invalid("Give the reason for the addendum (at least 5 characters).");
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    if (!SIGNED_STATES.includes(r.status)) throw new AppError("NOT_SIGNED", `Report ${r.report_no} is not signed yet — edit the draft directly instead of adding an addendum.`, 409);
    const v = await nextVersionNo(c, reportId);
    const content = { addendum: text.trim() };
    await c.query(
      `INSERT INTO report_versions (report_id, version_no, kind, content, reason, author_user_id, author_name) VALUES ($1,$2,'addendum',$3,$4,$5,$6)`,
      [reportId, v, JSON.stringify(content), reason.trim(), actor.userId || null, actor.name]);
    await c.query(
      `INSERT INTO report_signatures (report_id, version_no, signer_practitioner_id, signer_user_id, role, method, content_hash)
       VALUES ($1,$2,$3,$4,'addendum','internal',$5)`, [reportId, v, me, actor.userId || null, contentHash(content)]);
    await c.query("UPDATE radiology_reports SET has_addendum=true, current_version=$2, updated_at=now(), lock_version=lock_version+1 WHERE id=$1", [reportId, v]);
    await audit(c, actor, "report.addendum", "report", reportId, `Addendum (v${v}) issued on ${r.report_no}: ${reason.trim()}`);
    await notifyAmendment(c, actor, r, "Addendum", reason.trim());
    return { id: reportId, versionNo: v };
  });
}

/** Correct a signed report: the signed text is preserved in report_versions; the corrected text becomes current. */
export async function addReportCorrection(actor: Actor, reportId: string, input: Partial<Record<string, unknown>>, reason: string) {
  assertPerm(actor, "report.addendum");
  const me = requirePractitioner(actor);
  if (reason.trim().length < 10) throw invalid("A correction requires a reason of at least 10 characters (it is shown on the report and audited).");
  const s = normaliseSections(input);
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    if (!SIGNED_STATES.includes(r.status)) throw new AppError("NOT_SIGNED", `Report ${r.report_no} is not signed yet — edit the draft directly.`, 409);
    assertRequired(s);
    const before = sectionsOf(r);
    const changed = SECTION_KEYS.filter((k) => before[k].trim() !== s[k].trim());
    if (!changed.length) throw invalid("No section was changed. Edit the text that needs correcting, then submit.");
    const v = await nextVersionNo(c, reportId);
    await c.query(
      `INSERT INTO report_versions (report_id, version_no, kind, content, reason, author_user_id, author_name) VALUES ($1,$2,'correction',$3,$4,$5,$6)`,
      [reportId, v, JSON.stringify(s), reason.trim(), actor.userId || null, actor.name]);
    await c.query(
      `INSERT INTO report_signatures (report_id, version_no, signer_practitioner_id, signer_user_id, role, method, content_hash)
       VALUES ($1,$2,$3,$4,'addendum','internal',$5)`, [reportId, v, me, actor.userId || null, contentHash(s)]);
    await c.query(
      `UPDATE radiology_reports SET clinical_indication=$3, examination=$4, technique=$5, comparison=$6, findings=$7, impression=$8,
         recommendations=$9, has_addendum=true, current_version=$2, updated_at=now(), lock_version=lock_version+1 WHERE id=$1`,
      [reportId, v, ...SECTION_KEYS.map((k) => s[k])]);
    await audit(c, actor, "report.correction", "report", reportId,
      `Correction (v${v}) issued on ${r.report_no}: ${reason.trim()}`, { changed: changed.map((k) => SECTION_LABELS[k]) });
    await notifyAmendment(c, actor, r, "Correction", reason.trim());
    return { id: reportId, versionNo: v, changed };
  });
}

// ====================================================================== versions & diff

export type DiffPart = { t: "same" | "add" | "del"; s: string };

/** Word-level diff (LCS). Falls back to a whole replace for very large inputs. */
export function diffWords(a: string, b: string): DiffPart[] {
  const A = a.split(/(\s+)/).filter((x) => x !== ""), B = b.split(/(\s+)/).filter((x) => x !== "");
  if (A.length * B.length > 2_000_000) return [...(a ? [{ t: "del" as const, s: a }] : []), ...(b ? [{ t: "add" as const, s: b }] : [])];
  const n = A.length, m = B.length;
  const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: DiffPart[] = [];
  const push = (t: DiffPart["t"], s: string) => { const last = out[out.length - 1]; if (last?.t === t) last.s += s; else out.push({ t, s }); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { push("same", A[i]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) { push("del", A[i]); i++; } else { push("add", B[j]); j++; }
  }
  while (i < n) push("del", A[i++]);
  while (j < m) push("add", B[j++]);
  return out;
}

export type VersionRow = { id: string; version_no: number; kind: string; content: Record<string, string>; reason: string | null; author_name: string | null; created_at: Date };

export async function listVersions(c: Queryable, reportId: string) {
  return c.query<VersionRow>(
    "SELECT id, version_no, kind, content, reason, author_name, created_at FROM report_versions WHERE report_id=$1 ORDER BY version_no", [reportId]);
}

/** Section-by-section comparison of two versions of a report. */
export async function compareVersions(actor: Actor, reportId: string, fromNo: number, toNo: number) {
  assertPerm(actor, "worklist.read");
  return tx(async (c) => {
    await loadReport(c, actor, reportId);
    const vs = await c.query<VersionRow>(
      "SELECT id, version_no, kind, content, reason, author_name, created_at FROM report_versions WHERE report_id=$1 AND version_no = ANY($2::int[])",
      [reportId, [fromNo, toNo]]);
    const a = vs.find((v) => v.version_no === fromNo), b = vs.find((v) => v.version_no === toNo);
    if (!a || !b) throw invalid("Choose two existing versions to compare.");
    const keys = [...SECTION_KEYS, "addendum"].filter((k) => (a.content?.[k] ?? "") !== "" || (b.content?.[k] ?? "") !== "");
    return {
      from: a, to: b,
      sections: keys.map((k) => {
        const x = String(a.content?.[k] ?? ""), y = String(b.content?.[k] ?? "");
        return { key: k, label: (SECTION_LABELS as Record<string, string>)[k] ?? "Addendum", changed: x.trim() !== y.trim(), parts: diffWords(x, y) };
      }),
    };
  });
}

export { type ReportRow };
