import type { RoleId } from "@/lib/rbac";
import { addMinutes } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { tx, type Queryable } from "../db";
import { AppError, assertPerm, audit, getSetting, invalid, notFound, notify, type Actor } from "../core";
import { closeStudyIfDone, transition } from "../workflow";
import { loadReport } from "./common";

export const CRITICAL_SEVERITIES = ["critical", "urgent", "significant"] as const;
export const NOTIFY_METHODS = ["phone", "in_person", "secure_message", "pager"] as const;
export const CRITICAL_CATEGORIES = [
  "Intracranial haemorrhage", "Acute stroke", "Pneumothorax (tension)", "Pulmonary embolism", "Aortic dissection / rupture",
  "Bowel perforation / free air", "Bowel obstruction", "Ectopic pregnancy", "Testicular / ovarian torsion", "Cord compression",
  "Unexpected malignancy", "Misplaced line or tube", "Fracture (unstable / unexpected)", "Other critical",
];

type FindingRow = {
  id: string; hospital_id: string; report_id: string; study_id: string; status: string; escalation_level: number;
  category: string; ack_due_at: Date; report_no: string;
};

async function loadFinding(c: Queryable, actor: Actor, id: string): Promise<FindingRow> {
  const f = await c.one<FindingRow>(
    `SELECT f.id, f.hospital_id, f.report_id, f.study_id, f.status, f.escalation_level, f.category, f.ack_due_at, r.report_no
     FROM critical_findings f JOIN radiology_reports r ON r.id=f.report_id WHERE f.id=$1 AND f.hospital_id=$2 FOR UPDATE OF f`,
    [id, actor.hospitalId]);
  if (!f) throw notFound("Critical finding");
  return f;
}

const ackMinutes = (c: Queryable, h: string) => getSetting<number>(c, h, "critical.ack_minutes", 30);
const chainOf = (c: Queryable, h: string) =>
  getSetting<string[]>(c, h, "critical.escalation_chain", ["Referring doctor", "Department head", "Medical superintendent"]);

/** Map an escalation-chain entry to the role that receives the in-app alert. */
function roleForChainEntry(entry: string): RoleId {
  const e = entry.toLowerCase();
  if (e.includes("superintendent") || e.includes("management") || e.includes("director")) return "MANAGEMENT";
  return "DEPT_HEAD";
}

/** Flag a critical finding on a report: sets has_critical and opens a finding with an acknowledgement deadline. */
export async function flagCritical(
  actor: Actor, reportId: string, input: { category: string; severity: string; description: string },
) {
  assertPerm(actor, "critical.manage");
  if (!input.category?.trim()) throw invalid("Choose the critical finding category.");
  if (!CRITICAL_SEVERITIES.includes(input.severity as (typeof CRITICAL_SEVERITIES)[number])) throw invalid("Choose a severity (critical, urgent or significant).");
  if ((input.description ?? "").trim().length < 5) throw invalid("Describe the finding (at least 5 characters).");
  return tx(async (c) => {
    const r = await loadReport(c, actor, reportId, true);
    const mins = await ackMinutes(c, actor.hospitalId);
    const row = await c.one<{ id: string }>(
      `INSERT INTO critical_findings (hospital_id, report_id, study_id, patient_id, category, severity, description, identified_by, ack_due_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [actor.hospitalId, r.id, r.study_id, r.patient_id, input.category.trim(), input.severity, input.description.trim(),
       actor.practitionerId, addMinutes(new Date(), mins)]);
    await c.query("UPDATE radiology_reports SET has_critical=true, updated_at=now() WHERE id=$1", [r.id]);
    await audit(c, actor, "critical.flag", "critical_finding", row!.id,
      `Critical finding flagged on ${r.report_no}: ${input.category} (${input.severity}); acknowledgement due in ${mins} min`);
    await notify(c, {
      hospitalId: actor.hospitalId, roleId: "DEPT_HEAD", category: "critical", priority: "critical",
      title: `Critical finding identified: ${input.category}`, body: `Report ${r.report_no}. Communication must be recorded within ${mins} min.`,
      link: "/radiology/critical", entityType: "critical_finding", entityId: row!.id, dedupeKey: `crit-new:${row!.id}`,
    });
    return { id: row!.id };
  });
}

/** Record that a named person was told about the finding (who, role, how). Moves OPEN/ESCALATED → NOTIFIED. */
export async function recordNotification(
  actor: Actor, findingId: string, input: { person: string; role: string; method: string; notes?: string },
) {
  assertPerm(actor, "critical.manage");
  if ((input.person ?? "").trim().length < 3) throw invalid("Enter the name of the person you notified.");
  if (!NOTIFY_METHODS.includes(input.method as (typeof NOTIFY_METHODS)[number])) throw invalid("Choose how they were notified.");
  return tx(async (c) => {
    const f = await loadFinding(c, actor, findingId);
    if (["ACKNOWLEDGED", "RESOLVED"].includes(f.status)) {
      throw new AppError("INVALID_TRANSITION", `This finding is already ${label(f.status).toLowerCase()}; no further notification is needed.`, 409);
    }
    const n = await c.one<{ id: string }>(
      `INSERT INTO critical_notifications (critical_finding_id, notified_person, notified_role, method, notified_by, escalation_level, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [f.id, input.person.trim(), input.role?.trim() || null, input.method, actor.userId || null, f.escalation_level, input.notes?.trim() || null]);
    if (f.status !== "NOTIFIED") {
      await transition(c, actor, "critical_finding", f.id, "NOTIFIED", {
        summary: `Critical finding on ${f.report_no}: ${input.person.trim()} notified by ${label(input.method).toLowerCase()}`,
      });
    } else {
      await audit(c, actor, "critical.notify", "critical_finding", f.id, `Additional notification: ${input.person.trim()} (${input.method})`);
    }
    return { id: n!.id };
  });
}

/** Acknowledgement with mandatory read-back. Requires a prior notification record. */
export async function acknowledgeCritical(
  actor: Actor, findingId: string, input: { acknowledgedByName: string; readBack: boolean },
) {
  assertPerm(actor, "critical.manage");
  if ((input.acknowledgedByName ?? "").trim().length < 3) throw invalid("Enter the name of the clinician who acknowledged the result.");
  if (input.readBack !== true) {
    throw invalid("Read-back is mandatory: ask the recipient to repeat the finding back, then tick “Read-back confirmed”. If they could not, keep the finding open and escalate.");
  }
  return tx(async (c) => {
    const f = await loadFinding(c, actor, findingId);
    if (!["NOTIFIED", "ESCALATED"].includes(f.status)) {
      throw new AppError("NOT_NOTIFIED", f.status === "OPEN"
        ? "Record who was notified before recording an acknowledgement."
        : `This finding is already ${label(f.status).toLowerCase()}.`, 409);
    }
    const last = await c.one<{ id: string }>(
      `SELECT id FROM critical_notifications WHERE critical_finding_id=$1 AND acknowledged_at IS NULL ORDER BY notified_at DESC LIMIT 1`, [f.id]);
    if (!last) throw new AppError("NOT_NOTIFIED", "No open notification record found. Record the notification first.", 409);
    await c.query(
      "UPDATE critical_notifications SET acknowledged_at=now(), acknowledged_by_name=$2, read_back=true WHERE id=$1",
      [last.id, input.acknowledgedByName.trim()]);
    await transition(c, actor, "critical_finding", f.id, "ACKNOWLEDGED", {
      summary: `Critical finding on ${f.report_no}: acknowledged by ${input.acknowledgedByName.trim()} with read-back`,
    });
    return { id: f.id };
  });
}

/** Escalate one level (shared by manual escalation and the job). Notifies the next person in the chain. */
async function escalateOne(c: Queryable, actor: Actor, f: FindingRow, reason: string, auto: boolean) {
  const [mins, chain] = [await ackMinutes(c, f.hospital_id), await chainOf(c, f.hospital_id)];
  const level = f.escalation_level + 1;
  const target = chain[Math.min(level, chain.length - 1)] ?? "Department head";
  const role = roleForChainEntry(target);
  const head = role === "DEPT_HEAD"
    ? await c.one<{ full_name: string }>(
      `SELECT p.full_name FROM practitioners p JOIN user_roles ur ON ur.user_id=p.user_id WHERE p.hospital_id=$1 AND ur.role_id='DEPT_HEAD' LIMIT 1`, [f.hospital_id])
    : null;
  await transition(c, actor, "critical_finding", f.id, "ESCALATED", {
    allowSame: true, set: { escalation_level: level, ack_due_at: addMinutes(new Date(), mins) },
    summary: `Critical finding on ${f.report_no} escalated to level ${level} (${target})${auto ? " — not acknowledged in time" : ""}: ${reason}`,
  });
  const sent = await notify(c, {
    hospitalId: f.hospital_id, roleId: role, category: "critical", priority: "critical",
    title: `Critical finding unacknowledged: ${f.category}`,
    body: `Report ${f.report_no}. Escalated to level ${level} (${target}). Contact the clinical team and record acknowledgement.`,
    link: "/radiology/critical", entityType: "critical_finding", entityId: f.id, dedupeKey: `crit-esc:${f.id}:${level}`,
  });
  if (sent) {
    await c.query(
      `INSERT INTO critical_notifications (critical_finding_id, notified_person, notified_role, method, notified_by, escalation_level, notes)
       VALUES ($1,$2,$3,'secure_message',$4,$5,$6)`,
      [f.id, head ? `${head.full_name}` : target, `${target} (escalation level ${level})`, actor.userId || null, level,
       `${auto ? "Automatic" : "Manual"} escalation via in-app secure message: ${reason}. Awaiting acknowledgement.`]);
  }
  return level;
}

export async function escalateCritical(actor: Actor, findingId: string, reason: string) {
  assertPerm(actor, "critical.manage");
  if (reason.trim().length < 5) throw invalid("Give the reason for escalation (at least 5 characters).");
  return tx(async (c) => {
    const f = await loadFinding(c, actor, findingId);
    if (!["OPEN", "NOTIFIED", "ESCALATED"].includes(f.status)) {
      throw new AppError("INVALID_TRANSITION", `A ${label(f.status).toLowerCase()} finding cannot be escalated.`, 409);
    }
    return { level: await escalateOne(c, actor, f, reason.trim(), false) };
  });
}

export async function resolveCritical(actor: Actor, findingId: string, resolution: string) {
  assertPerm(actor, "critical.manage");
  if (resolution.trim().length < 5) throw invalid("Describe how the finding was resolved (at least 5 characters).");
  return tx(async (c) => {
    const f = await loadFinding(c, actor, findingId);
    if (f.status !== "ACKNOWLEDGED") {
      throw new AppError("NOT_ACKNOWLEDGED", "A critical finding can only be resolved after the clinician's acknowledgement (with read-back) is recorded.", 409);
    }
    await transition(c, actor, "critical_finding", f.id, "RESOLVED", { set: { resolution: resolution.trim(), resolved_at: new Date() } });
    const closed = await closeStudyIfDone(c, actor, f.study_id);
    return { id: f.id, studyClosed: closed };
  });
}

/**
 * Background job (rad.critical_escalation): every OPEN / NOTIFIED / ESCALATED finding past its acknowledgement
 * deadline is escalated one level and its deadline pushed forward, so a re-run in the same window is a no-op.
 * Notifications are de-duplicated per finding+level. Returns the number escalated.
 */
export async function escalateOverdueCriticals(c: Queryable, actor: Actor): Promise<number> {
  const due = await c.query<FindingRow>(
    `SELECT f.id, f.hospital_id, f.report_id, f.study_id, f.status, f.escalation_level, f.category, f.ack_due_at, r.report_no
     FROM critical_findings f JOIN radiology_reports r ON r.id=f.report_id
     WHERE f.hospital_id=$1 AND f.status IN ('OPEN','NOTIFIED','ESCALATED') AND f.ack_due_at < now()
     ORDER BY f.ack_due_at FOR UPDATE OF f`, [actor.hospitalId]);
  for (const f of due) await escalateOne(c, actor, f, "acknowledgement not received within the configured window", true);
  return due.length;
}

/** Critical findings for the list page and dashboard. */
export async function listCriticalFindings(c: Queryable, hospitalId: string, opts: { openOnly?: boolean; reportId?: string } = {}) {
  return c.query<{
    id: string; report_id: string; study_id: string; status: string; category: string; severity: string; description: string;
    identified_at: Date; ack_due_at: Date; escalation_level: number; resolution: string | null; resolved_at: Date | null;
    report_no: string; accession_no: string; patient_name: string; mrn: string; identified_by_name: string | null;
    overdue: boolean; notifications: number; last_notified: string | null;
  }>(
    `SELECT f.id, f.report_id, f.study_id, f.status, f.category, f.severity, f.description, f.identified_at, f.ack_due_at,
            f.escalation_level, f.resolution, f.resolved_at, r.report_no, s.accession_no, p.full_name AS patient_name, p.mrn,
            pr.full_name AS identified_by_name,
            (f.status IN ('OPEN','NOTIFIED','ESCALATED') AND f.ack_due_at < now()) AS overdue,
            (SELECT count(*)::int FROM critical_notifications n WHERE n.critical_finding_id=f.id) AS notifications,
            (SELECT n.notified_person || ' (' || n.method || ')' FROM critical_notifications n WHERE n.critical_finding_id=f.id ORDER BY n.notified_at DESC LIMIT 1) AS last_notified
     FROM critical_findings f JOIN radiology_reports r ON r.id=f.report_id JOIN studies s ON s.id=f.study_id
     JOIN patients p ON p.id=f.patient_id LEFT JOIN practitioners pr ON pr.id=f.identified_by
     WHERE f.hospital_id=$1 ${opts.openOnly ? "AND f.status<>'RESOLVED'" : ""} ${opts.reportId ? "AND f.report_id=$2" : ""}
     ORDER BY (f.status='RESOLVED'), (f.status IN ('OPEN','NOTIFIED','ESCALATED') AND f.ack_due_at < now()) DESC, f.identified_at DESC`,
    opts.reportId ? [hospitalId, opts.reportId] : [hospitalId]);
}

export async function listCriticalNotifications(c: Queryable, findingIds: string[]) {
  if (!findingIds.length) return [];
  return c.query<{
    id: string; critical_finding_id: string; notified_person: string; notified_role: string | null; method: string; notified_at: Date;
    acknowledged_at: Date | null; acknowledged_by_name: string | null; read_back: boolean; escalation_level: number; notes: string | null;
  }>("SELECT * FROM critical_notifications WHERE critical_finding_id = ANY($1::uuid[]) ORDER BY notified_at", [findingIds]);
}
