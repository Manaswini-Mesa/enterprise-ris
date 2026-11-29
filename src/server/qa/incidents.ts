import "server-only";
import { label } from "@/lib/workflow-states";
import { db, tx, type Queryable } from "../db";
import { AppError, assertAnyPerm, assertPerm, audit, can, invalid, nextNo, notFound, notify, type Actor } from "../core";
import { transition } from "../workflow";
import { optText, requireText } from "./common";
import { insertCapa, type Severity } from "./capa";

export const INCIDENT_CATEGORIES = [
  "incorrect_patient", "wrong_exam", "scheduling_conflict", "equipment_failure", "reporting_delay", "report_correction",
  "critical_communication_failure", "missing_images", "other",
] as const;
export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export const RESTRICTED = "Restricted — sensitive incident (requires incident.sensitive)";

type Raw = {
  id: string; incident_no: string; occurred_at: Date; category: string; severity: string; description: string; patient_id: string | null;
  study_id: string | null; is_sensitive: boolean; reported_by: string | null; owner_user_id: string | null; status: string;
  investigation: string | null; resolution: string | null; preventive_measures: string | null; created_at: Date; closed_at: Date | null;
  patient_name: string | null; patient_mrn: string | null; accession_no: string | null; reporter_name: string | null; owner_name: string | null;
};
export type IncidentView = Raw & { restricted: boolean };

/** Sensitive incidents: clinical detail only with incident.sensitive. Others see category / severity / status. */
export function redactIncident(actor: Actor, r: Raw): IncidentView {
  if (!r.is_sensitive || can(actor, "incident.sensitive")) return { ...r, restricted: false };
  return {
    ...r, restricted: true, description: "Restricted", patient_id: null, patient_name: null, patient_mrn: null, study_id: null, accession_no: null,
    investigation: r.investigation ? "Restricted" : null, resolution: r.resolution ? "Restricted" : null,
    preventive_measures: r.preventive_measures ? "Restricted" : null,
  };
}

const SELECT = `SELECT i.*, p.full_name patient_name, p.mrn patient_mrn, s.accession_no, ru.full_name reporter_name, ou.full_name owner_name
  FROM incidents i LEFT JOIN patients p ON p.id=i.patient_id LEFT JOIN studies s ON s.id=i.study_id
  LEFT JOIN users ru ON ru.id=i.reported_by LEFT JOIN users ou ON ou.id=i.owner_user_id`;

const seesAll = (a: Actor) => can(a, "incident.manage") || can(a, "qa.read");

export async function listIncidents(actor: Actor, f: { status?: string; category?: string; severity?: string; limit?: number } = {}) {
  assertAnyPerm(actor, "incident.report", "incident.manage", "qa.read");
  const params: unknown[] = [actor.hospitalId];
  const where = ["i.hospital_id=$1"];
  const add = (col: string, v: unknown) => { params.push(v); where.push(`${col}=$${params.length}`); };
  if (!seesAll(actor)) add("i.reported_by", actor.userId);
  if (f.status) add("i.status", f.status);
  if (f.category) add("i.category", f.category);
  if (f.severity) add("i.severity", f.severity);
  params.push(f.limit ?? 500);
  const rows = await db.query<Raw>(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY i.occurred_at DESC LIMIT $${params.length}`, params);
  return rows.map((r) => redactIncident(actor, r));
}

async function loadRaw(c: Queryable, actor: Actor, id: string) {
  const r = await c.one<Raw>(`${SELECT} WHERE i.id=$1 AND i.hospital_id=$2`, [id, actor.hospitalId]);
  if (!r) throw notFound("Incident");
  if (!seesAll(actor) && r.reported_by !== actor.userId) throw notFound("Incident");
  return r;
}

export async function getIncident(actor: Actor, id: string) {
  assertAnyPerm(actor, "incident.report", "incident.manage", "qa.read");
  const r = redactIncident(actor, await loadRaw(db, actor, id));
  const capas = await db.query<{ id: string; capa_no: string; status: string; problem: string }>(
    "SELECT id, capa_no, status, problem FROM capa_records WHERE hospital_id=$1 AND source_type='incident' AND source_id=$2 ORDER BY created_at", [actor.hospitalId, id]);
  const history = r.restricted && !seesAll(actor) ? [] : await db.query<{ id: number; created_at: Date; user_name: string | null; summary: string | null }>(
    "SELECT id, created_at, user_name, summary FROM audit_logs WHERE entity_type='incident' AND entity_id=$1 ORDER BY created_at, id", [id]);
  return { incident: r, capas, history: r.restricted ? history.map((h) => ({ ...h, summary: h.summary?.split(":")[0] ?? null })) : history };
}

async function lookup(c: Queryable, hospitalId: string, mrn?: string | null, accession?: string | null) {
  let patientId: string | null = null, studyId: string | null = null;
  if (accession) {
    const s = await c.one<{ id: string; patient_id: string }>("SELECT id, patient_id FROM studies WHERE hospital_id=$1 AND upper(accession_no)=upper($2)", [hospitalId, accession]);
    if (!s) throw invalid(`No study with accession “${accession}” was found. Check the number or leave it blank.`);
    studyId = s.id; patientId = s.patient_id;
  }
  if (mrn) {
    const p = await c.one<{ id: string }>("SELECT id FROM patients WHERE hospital_id=$1 AND upper(mrn)=upper($2)", [hospitalId, mrn]);
    if (!p) throw invalid(`No patient with MRN “${mrn}” was found. Check the number or leave it blank.`);
    if (patientId && patientId !== p.id) throw invalid("The MRN and accession number belong to different patients.");
    patientId = p.id;
  }
  return { patientId, studyId };
}

export async function reportIncident(actor: Actor, p: {
  occurredAt: string; category: string; severity: string; description: string; patientMrn?: string | null; accession?: string | null; isSensitive?: boolean;
}) {
  assertPerm(actor, "incident.report");
  if (!(INCIDENT_CATEGORIES as readonly string[]).includes(p.category)) throw invalid("Choose an incident category.");
  if (!(SEVERITIES as readonly string[]).includes(p.severity)) throw invalid("Choose a severity.");
  const description = requireText(p.description, "Description", 10);
  const occurred = new Date(p.occurredAt);
  if (!p.occurredAt || Number.isNaN(occurred.getTime())) throw invalid("Enter when the incident occurred.");
  if (occurred.getTime() > Date.now() + 5 * 60_000) throw invalid("The incident time cannot be in the future.");
  return tx(async (c) => {
    const { patientId, studyId } = await lookup(c, actor.hospitalId, optText(p.patientMrn), optText(p.accession));
    const no = await nextNo(c, "INC");
    const row = await c.one<{ id: string }>(
      `INSERT INTO incidents (hospital_id, incident_no, occurred_at, category, severity, description, patient_id, study_id, is_sensitive, reported_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [actor.hospitalId, no, occurred, p.category, p.severity, description, patientId, studyId, !!p.isSensitive, actor.userId || null]);
    await audit(c, actor, "incident.report", "incident", row!.id, `Incident ${no} reported: ${label(p.category)} (${p.severity})${p.isSensitive ? " [sensitive]" : ""}`);
    await notify(c, { hospitalId: actor.hospitalId, roleId: "QA_MANAGER", category: "incident",
      priority: p.severity === "critical" ? "critical" : p.severity === "high" ? "high" : "normal",
      title: `Incident ${no} reported: ${label(p.category)}`, body: p.isSensitive ? "Sensitive incident — open to view detail." : description.slice(0, 140),
      link: `/qa/incidents/${row!.id}`, entityType: "incident", entityId: row!.id, dedupeKey: `incident-new:${row!.id}` });
    return { id: row!.id, incidentNo: no };
  });
}

export async function transitionIncident(actor: Actor, id: string, to: string, f: {
  investigation?: string | null; resolution?: string | null; preventive_measures?: string | null; owner_user_id?: string | null; reason?: string | null;
} = {}) {
  assertPerm(actor, "incident.manage");
  return tx(async (c) => {
    const r = await loadRaw(c, actor, id);
    const set: Record<string, unknown> = {};
    for (const k of ["investigation", "resolution", "preventive_measures"] as const) if (optText(f[k])) set[k] = optText(f[k]);
    const merged = { ...r, ...set } as Raw;
    const reason = optText(f.reason);
    if (to === "INVESTIGATING") {
      const owner = optText(f.owner_user_id) ?? r.owner_user_id ?? actor.userId;
      if (!owner) throw invalid("Choose who owns the investigation.");
      const u = await c.one("SELECT 1 FROM users WHERE id=$1 AND hospital_id=$2 AND is_active", [owner, actor.hospitalId]);
      if (!u) throw invalid("The selected owner is not an active user.");
      set.owner_user_id = owner;
      if (r.status === "RESOLVED" && !reason) throw invalid("Give a reason for reopening the investigation.");
    }
    if (to === "RESOLVED") {
      if (!merged.investigation) throw invalid("Record the investigation before resolving.");
      if (!merged.resolution) throw invalid("Record the resolution before resolving.");
    }
    if (to === "CLOSED") {
      if (r.status === "REPORTED") {
        if (!reason || reason.length < 5) throw invalid("Closing without investigation needs a reason (at least 5 characters).");
        set.resolution = `Closed without investigation: ${reason}`;
      } else if (!merged.resolution) throw invalid("Record the resolution before closing.");
      set.closed_at = new Date();
    }
    if (to === "ESCALATED" && !reason) throw invalid("Give a reason for escalation.");
    await transition(c, actor, "incident", id, to, {
      set, summary: `Incident ${r.incident_no}: ${label(r.status)} → ${label(to)}${reason ? `: ${r.is_sensitive ? "(reason recorded)" : reason}` : ""}`,
      details: { reason: r.is_sensitive ? undefined : reason },
    });
    const link = `/qa/incidents/${id}`;
    if (to === "ESCALATED") {
      for (const roleId of ["DEPT_HEAD", "QA_MANAGER"] as const) {
        await notify(c, { hospitalId: actor.hospitalId, roleId, category: "incident", priority: "high", title: `Incident ${r.incident_no} escalated`,
          body: r.is_sensitive ? "Sensitive incident." : reason ?? undefined, link, entityType: "incident", entityId: id });
      }
    }
    if (to === "INVESTIGATING" && set.owner_user_id && set.owner_user_id !== actor.userId) {
      await notify(c, { hospitalId: actor.hospitalId, userId: set.owner_user_id as string, category: "incident", title: `Incident ${r.incident_no} assigned to you`,
        link, entityType: "incident", entityId: id });
    }
  });
}

/** Save investigation notes without changing status. */
export async function updateIncidentNotes(actor: Actor, id: string, f: { investigation?: string | null; resolution?: string | null; preventive_measures?: string | null }) {
  assertPerm(actor, "incident.manage");
  return tx(async (c) => {
    const r = await loadRaw(c, actor, id);
    if (r.status === "CLOSED") throw new AppError("CLOSED", "The incident is closed.", 409);
    const cols = (["investigation", "resolution", "preventive_measures"] as const).filter((k) => f[k] !== undefined);
    if (!cols.length) throw invalid("Nothing to save.");
    await c.query(`UPDATE incidents SET ${cols.map((k, i) => `${k}=$${i + 2}`).join(", ")} WHERE id=$1`, [id, ...cols.map((k) => optText(f[k]))]);
    await audit(c, actor, "incident.update", "incident", id, `Incident ${r.incident_no}: notes updated (${cols.map(label).join(", ")})`);
  });
}

export async function linkIncident(actor: Actor, id: string, p: { patientMrn?: string | null; accession?: string | null }) {
  assertPerm(actor, "incident.manage");
  const mrn = optText(p.patientMrn), acc = optText(p.accession);
  if (!mrn && !acc) throw invalid("Enter a patient MRN or an accession number.");
  return tx(async (c) => {
    const r = await loadRaw(c, actor, id);
    const { patientId, studyId } = await lookup(c, actor.hospitalId, mrn, acc);
    await c.query("UPDATE incidents SET patient_id=COALESCE($2, patient_id), study_id=COALESCE($3, study_id) WHERE id=$1", [id, patientId, studyId]);
    await audit(c, actor, "incident.link", "incident", id, `Incident ${r.incident_no}: linked to ${[mrn && "patient", acc && "study"].filter(Boolean).join(" and ")}`);
  });
}

export async function raiseCapaFromIncident(actor: Actor, id: string, p: { problem: string; severity: Severity; ownerUserId?: string | null; targetDate?: string | null }) {
  assertPerm(actor, "capa.manage");
  return tx(async (c) => {
    const r = await loadRaw(c, actor, id);
    const capa = await insertCapa(c, actor, { sourceType: "incident", sourceId: id, ...p });
    await audit(c, actor, "incident.capa", "incident", id, `Incident ${r.incident_no}: CAPA ${capa.capaNo} raised`);
    return { data: capa, message: `CAPA ${capa.capaNo} raised.` };
  });
}

export async function incidentOwnerOptions(actor: Actor) {
  return db.query<{ id: string; full_name: string }>(
    `SELECT DISTINCT u.id, u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN role_permissions rp ON rp.role_id=ur.role_id
     WHERE u.hospital_id=$1 AND u.is_active AND rp.permission_id='incident.manage' ORDER BY u.full_name`, [actor.hospitalId]);
}
