"use server";

import { zonedInstant } from "@/lib/time";
import { formObject, runAction } from "@/server/action";
import { actorFor } from "@/server/auth";
import {
  addSamples, cancelAudit, closeAudit, closeFinding, completeAudit, createAudit, disputeFinding, raiseCapaFromFinding, recordFinding,
  reopenAudit, reopenFinding, resolveDispute, skipSample, startAudit,
} from "@/server/qa/audits";
import { advanceCapa, createCapa, reassignOwner, reopenCapa, updateCapaFields, type CapaFields, type CapaSource, type Severity } from "@/server/qa/capa";
import { linkIncident, raiseCapaFromIncident, reportIncident, transitionIncident, updateIncidentNotes } from "@/server/qa/incidents";

const audit = (id: string) => ["/qa", "/qa/audits", `/qa/audits/${id}`];
const capaP = (id: string) => ["/qa", "/qa/capa", `/qa/capa/${id}`];
const incP = (id: string) => ["/qa", "/qa/incidents", `/qa/incidents/${id}`];
const capaFields = (f: Record<string, string>): CapaFields => {
  const out: CapaFields = {};
  for (const k of ["root_cause", "risk_assessment", "corrective_action", "preventive_action", "owner_user_id", "target_date", "evidence", "verification_result", "progress_notes"] as const) {
    if (k in f) out[k] = f[k];
  }
  return out;
};

// ---------------- audits
export async function createAuditAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => {
    const r = await createAudit(await actorFor("qa.audit.manage"), {
      title: f.title, objective: f.objective, category: f.category, checklistId: f.checklist_id || null, auditorUserId: f.auditor_user_id,
      dueDate: f.due_date, periodFrom: f.period_from || null, periodTo: f.period_to || null,
    });
    return { data: r.id, message: `Audit ${r.auditNo} planned.` };
  }, { revalidate: ["/qa/audits"] });
}
export async function addSamplesAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => {
    const r = await addSamples(await actorFor(), id, {
      mode: f.mode as "random" | "modality" | "manual", n: Number(f.n || 0), modalityId: f.modality_id || null,
      accessions: (f.accessions ?? "").split(/[\s,;]+/).filter(Boolean),
    });
    const parts = [`${r.added} added`];
    if (r.duplicates.length) parts.push(`${r.duplicates.length} duplicate(s) skipped: ${r.duplicates.join(", ")}`);
    if (r.notFound.length) parts.push(`not found: ${r.notFound.join(", ")}`);
    return { data: r, message: parts.join(" · ") };
  }, { revalidate: audit(id) });
}
export async function skipSampleAction(auditId: string, sampleId: string, reason: string) {
  return runAction(async () => skipSample(await actorFor(), sampleId, reason), { revalidate: audit(auditId), message: "Sample marked not auditable." });
}
export async function startAuditAction(id: string) {
  return runAction(async () => startAudit(await actorFor(), id), { revalidate: audit(id), message: "Audit started." });
}
export async function recordFindingAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => recordFinding(await actorFor(), id, {
    studyId: f.study_id, item: f.item, result: f.result, grade: f.grade, description: f.description, evidence: f.evidence,
  }), { revalidate: audit(id) });
}
export async function completeAuditAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => completeAudit(await actorFor(), id, f.summary), { revalidate: audit(id), message: "Audit completed." });
}
export async function closeAuditAction(id: string) {
  return runAction(async () => closeAudit(await actorFor("qa.audit.manage"), id), { revalidate: audit(id), message: "Audit closed." });
}
export async function reopenAuditAction(id: string, reason: string) {
  return runAction(async () => reopenAudit(await actorFor("qa.audit.manage"), id, reason), { revalidate: audit(id), message: "Audit reopened." });
}
export async function cancelAuditAction(id: string, reason: string) {
  return runAction(async () => cancelAudit(await actorFor("qa.audit.manage"), id, reason), { revalidate: audit(id), message: "Audit cancelled." });
}
export async function disputeFindingAction(auditId: string, findingId: string, note: string) {
  return runAction(async () => disputeFinding(await actorFor(), findingId, note), { revalidate: audit(auditId), message: "Finding disputed." });
}
export async function resolveDisputeAction(auditId: string, findingId: string, outcome: "upheld" | "withdrawn", note: string) {
  return runAction(async () => resolveDispute(await actorFor("qa.audit.manage"), findingId, outcome, note), { revalidate: audit(auditId), message: "Dispute resolved." });
}
export async function reopenFindingAction(auditId: string, findingId: string, reason: string) {
  return runAction(async () => reopenFinding(await actorFor("qa.audit.manage"), findingId, reason), { revalidate: audit(auditId), message: "Finding reopened." });
}
export async function closeFindingAction(auditId: string, findingId: string, note: string) {
  return runAction(async () => closeFinding(await actorFor("qa.audit.manage"), findingId, note), { revalidate: audit(auditId), message: "Finding closed." });
}
export async function capaFromFindingAction(auditId: string, findingId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => raiseCapaFromFinding(await actorFor("capa.manage"), findingId, {
    problem: f.problem, severity: f.severity as Severity, ownerUserId: f.owner_user_id || null, targetDate: f.target_date || null,
  }), { revalidate: [...audit(auditId), "/qa/capa"] });
}

// ---------------- CAPA
export async function createCapaAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => {
    const r = await createCapa(await actorFor("capa.manage"), {
      sourceType: (f.source_type || "other") as CapaSource, problem: f.problem, severity: f.severity as Severity,
      ownerUserId: f.owner_user_id || null, targetDate: f.target_date || null,
    });
    return { data: r.id, message: `CAPA ${r.capaNo} raised.` };
  }, { revalidate: ["/qa/capa", "/qa"] });
}
export async function advanceCapaAction(id: string, to: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => advanceCapa(await actorFor(), id, to, capaFields(f), f.reason), { revalidate: capaP(id), message: "CAPA updated." });
}
export async function saveCapaAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => updateCapaFields(await actorFor(), id, capaFields(f)), { revalidate: capaP(id), message: "Progress saved." });
}
export async function reassignCapaAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => reassignOwner(await actorFor("capa.manage"), id, f.owner_user_id, f.reason), { revalidate: capaP(id), message: "Owner reassigned." });
}
export async function reopenCapaAction(id: string, reason: string) {
  return runAction(async () => reopenCapa(await actorFor("capa.manage"), id, reason), { revalidate: capaP(id), message: "CAPA reopened." });
}

// ---------------- incidents
export async function reportIncidentAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => {
    const r = await reportIncident(await actorFor("incident.report"), {
      occurredAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(f.occurred_at ?? "") ? zonedInstant(f.occurred_at.slice(0, 10), f.occurred_at.slice(11, 16)).toISOString() : f.occurred_at, category: f.category, severity: f.severity, description: f.description,
      patientMrn: f.patient_mrn, accession: f.accession, isSensitive: f.is_sensitive === "on",
    });
    return { data: r.id, message: `Incident ${r.incidentNo} reported.` };
  }, { revalidate: ["/qa/incidents", "/qa"] });
}
export async function incidentTransitionAction(id: string, to: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => transitionIncident(await actorFor("incident.manage"), id, to, {
    investigation: f.investigation, resolution: f.resolution, preventive_measures: f.preventive_measures, owner_user_id: f.owner_user_id, reason: f.reason,
  }), { revalidate: incP(id), message: "Incident updated." });
}
export async function incidentNotesAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => updateIncidentNotes(await actorFor("incident.manage"), id, {
    investigation: f.investigation, resolution: f.resolution, preventive_measures: f.preventive_measures,
  }), { revalidate: incP(id), message: "Notes saved." });
}
export async function linkIncidentAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => linkIncident(await actorFor("incident.manage"), id, { patientMrn: f.patient_mrn, accession: f.accession }),
    { revalidate: incP(id), message: "Linked." });
}
export async function capaFromIncidentAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => raiseCapaFromIncident(await actorFor("capa.manage"), id, {
    problem: f.problem, severity: f.severity as Severity, ownerUserId: f.owner_user_id || null, targetDate: f.target_date || null,
  }), { revalidate: [...incP(id), "/qa/capa"] });
}
