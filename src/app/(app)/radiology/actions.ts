"use server";

import { formObject, runAction } from "@/server/action";
import { actorFor } from "@/server/auth";
import { AppError } from "@/server/core";
import {
  acknowledgeCritical, escalateCritical, flagCritical, recordNotification, resolveCritical,
} from "@/server/radiology/critical";
import { markImagesReceived } from "@/server/radiology/imaging";
import {
  addReportAddendum, addReportCorrection, finalizeReport, openReport, publishReport, retryPublish, saveDraft, sendBack, signReport,
  submitForVerification, verifyReport,
} from "@/server/radiology/reports";
import { assignTask, claimTask, reassignFromUnavailable, unassignTask } from "@/server/radiology/tasks";

const ALL = { revalidate: ["layout"] };

// ---------------------------------------------------------------- tasks
export async function claimAction(taskId: string, version: number, _reason?: string) {
  return runAction(async () => claimTask(await actorFor("report.claim"), taskId, version), { ...ALL, message: "Study claimed — it is now on your list." });
}
export async function claimWithOverrideAction(taskId: string, version: number, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => claimTask(await actorFor("report.claim"), taskId, version, { overrideReason: f.override_reason }),
    { ...ALL, message: "Study claimed" });
}
export async function assignAction(taskId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => assignTask(await actorFor("report.assign"), taskId, f.practitioner_id ?? "", f.reason ?? "", { overrideReason: f.override_reason }),
    { ...ALL, message: "Study assigned and radiologist notified" });
}
export async function unassignAction(taskId: string, reason: string) {
  return runAction(async () => unassignTask(await actorFor(), taskId, reason), { ...ALL, message: "Study returned to the unassigned pool" });
}
export async function redistributeAction(practitionerId: string, reason: string) {
  return runAction(async () => {
    const r = await reassignFromUnavailable(await actorFor("report.assign"), practitionerId, reason);
    return { message: `${r.moved.length} study(ies) reassigned, ${r.pooled.length} returned to the pool.` };
  }, ALL);
}

// ---------------------------------------------------------------- authoring
export async function openReportAction(studyId: string, _reason?: string) {
  return runAction(async () => openReport(await actorFor("report.write"), studyId), { ...ALL, message: "Report opened" });
}
export async function saveDraftAction(reportId: string, sections: Record<string, string>, lockVersion: number, explicit: boolean) {
  return runAction(async () => saveDraft(await actorFor("report.write"), reportId, sections, lockVersion, { explicit }),
    { revalidate: explicit ? ["layout"] : [], message: explicit ? "Draft saved" : undefined });
}
export async function submitAction(reportId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => submitForVerification(await actorFor("report.write"), reportId, f.verifier_id ?? ""), { ...ALL, message: "Submitted for verification" });
}
export async function verifyAction(reportId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => verifyReport(await actorFor("report.verify"), reportId, f.note ?? ""), { ...ALL, message: "Report verified" });
}
export async function sendBackAction(reportId: string, comment: string) {
  return runAction(async () => sendBack(await actorFor("report.verify"), reportId, comment), { ...ALL, message: "Sent back to the author" });
}
export async function signAction(reportId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => signReport(await actorFor("report.sign"), reportId, { confirmPatientMrn: f.mrn ?? "" }), { ...ALL, message: "Report signed" });
}
export async function finalizeAction(reportId: string, _reason?: string) {
  return runAction(async () => finalizeReport(await actorFor("report.sign"), reportId), { ...ALL, message: "Report finalized" });
}
export async function publishAction(reportId: string, _reason?: string) {
  return runAction(async () => {
    const r = await publishReport(await actorFor("report.sign"), reportId);
    // The failure state (publish_error) is committed; surface it as an error with the retry hint.
    if (!r.published) throw new AppError("PUBLISH_FAILED", r.message, 502);
    return { message: r.message };
  }, ALL);
}
export async function retryPublishAction(reportId: string, _reason?: string) {
  return runAction(async () => {
    const r = await retryPublish(await actorFor(), reportId);
    if (!r.published) throw new AppError("PUBLISH_FAILED", r.message, 502);
    return { message: r.message };
  }, ALL);
}
export async function addendumAction(reportId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => addReportAddendum(await actorFor("report.addendum"), reportId, f.text ?? "", f.reason ?? ""), { ...ALL, message: "Addendum signed and added" });
}
export async function correctionAction(reportId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => addReportCorrection(await actorFor("report.addendum"), reportId, f, f.reason ?? ""), { ...ALL, message: "Correction issued; the original signed version is preserved" });
}

// ---------------------------------------------------------------- critical findings
export async function flagCriticalAction(reportId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => flagCritical(await actorFor("critical.manage"), reportId, { category: f.category ?? "", severity: f.severity ?? "", description: f.description ?? "" }),
    { ...ALL, message: "Critical finding recorded. Notify the responsible clinician now." });
}
export async function notifyCriticalAction(findingId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => recordNotification(await actorFor("critical.manage"), findingId, { person: f.person ?? "", role: f.role ?? "", method: f.method ?? "", notes: f.notes }),
    { ...ALL, message: "Notification recorded" });
}
export async function ackCriticalAction(findingId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => acknowledgeCritical(await actorFor("critical.manage"), findingId, { acknowledgedByName: f.name ?? "", readBack: f.read_back === "on" }),
    { ...ALL, message: "Acknowledgement recorded" });
}
export async function escalateCriticalAction(findingId: string, reason: string) {
  return runAction(async () => escalateCritical(await actorFor("critical.manage"), findingId, reason), { ...ALL, message: "Escalated to the next person in the chain" });
}
export async function resolveCriticalAction(findingId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => resolveCritical(await actorFor("critical.manage"), findingId, f.resolution ?? ""), { ...ALL, message: "Critical finding resolved" });
}

// ---------------------------------------------------------------- imaging
export async function markImagesAction(studyId: string, _reason?: string) {
  return runAction(async () => markImagesReceived(await actorFor(), studyId), { ...ALL, message: "Images registered; reporting task created" });
}
