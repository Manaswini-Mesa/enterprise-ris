import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, one, query } from "@/server/db";
import { systemActor, type Actor } from "@/server/core";
import { asUser } from "./helpers";
import { claimTask, assignTask, reassignFromUnavailable } from "@/server/radiology/tasks";
import {
  addReportAddendum, addReportCorrection, compareVersions, finalizeReport, openReport, publishReport, saveDraft, sendBack, signReport,
  submitForVerification, verifyReport,
} from "@/server/radiology/reports";
import { acknowledgeCritical, escalateOverdueCriticals, flagCritical, recordNotification, resolveCritical } from "@/server/radiology/critical";
import { markImagesReceived, reconcileImages } from "@/server/radiology/imaging";
import { listWorklist, getWorklistCounts } from "@/server/radiology/worklist";
import { computeTat } from "@/server/radiology/tat";
import { tx } from "@/server/db";

/** Expect a promise to reject with an AppError of the given code. */
async function rejects(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    expect((e as { code?: string }).code, (e as Error).message).toBe(code);
    return (e as Error).message;
  }
  throw new Error(`Expected rejection with ${code}`);
}

const CLAIMERS = [
  "radiologist@demo.ris", "senior@demo.ris", "rohan.kulkarni@demo.ris", "lakshmi.narayan@demo.ris", "vikram.sethi@demo.ris",
  "nikhil.bhat@demo.ris", "head@demo.ris",
];

/** Emails of available radiologists credentialed for a modality. */
async function eligibleEmails(modality: string) {
  const rows = await query<{ email: string }>(
    `SELECT u.email FROM practitioners p JOIN users u ON u.id=p.user_id
     WHERE $1 = ANY(p.modalities) AND p.availability_status='available' AND u.email = ANY($2::text[])`, [modality, CLAIMERS]);
  return CLAIMERS.filter((e) => rows.some((r) => r.email === e));
}

/** An unassigned task (images available, no report) that at least `need` radiologists can claim. */
async function freshTask(need = 1) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const tasks = await query<{ id: string; version: number; study_id: string; modality_id: string }>(
      `SELECT t.id, t.version, t.study_id, s.modality_id FROM reporting_tasks t JOIN studies s ON s.id=t.study_id
       WHERE t.status='UNASSIGNED' AND s.images_status='available' AND s.status='IMAGES_AVAILABLE'
         AND NOT EXISTS (SELECT 1 FROM radiology_reports r WHERE r.study_id=s.id) ORDER BY t.created_at`);
    for (const t of tasks) {
      const emails = await eligibleEmails(t.modality_id);
      if (emails.length >= need) return { ...t, emails };
    }
    // Top up the pool: release assigned tasks without reports.
    await query(`UPDATE reporting_tasks t SET status='UNASSIGNED', assigned_to=NULL, assigned_at=NULL, version=version+1
      WHERE t.status='ASSIGNED' AND NOT EXISTS (SELECT 1 FROM radiology_reports r WHERE r.study_id=t.study_id)`);
  }
  throw new Error("No claimable task left in seed");
}

const FULL = (extra: Record<string, string> = {}) => ({
  clinical_indication: "Headache", examination: "Test exam", technique: "Standard technique.", comparison: "None available.",
  findings: "No acute abnormality.", impression: "Normal study.", recommendations: "", ...extra,
});

/** Claim a fresh task as its first eligible radiologist and open the report. */
async function draftReport() {
  const t = await freshTask(1);
  const author = await asUser(t.emails[0]);
  await claimTask(author, t.id, t.version);
  const { id } = await openReport(author, t.study_id);
  const mrn = (await one<{ mrn: string }>("SELECT p.mrn FROM radiology_reports r JOIN patients p ON p.id=r.patient_id WHERE r.id=$1", [id]))!.mrn;
  return { ...t, author, reportId: id, mrn };
}
const lockOf = async (id: string) => (await one<{ lock_version: number }>("SELECT lock_version FROM radiology_reports WHERE id=$1", [id]))!.lock_version;
const setVerification = (v: boolean) =>
  query("UPDATE system_settings SET value=$1 WHERE key='reporting.require_verification'", [JSON.stringify(v)]);

let hospitalId = "";
beforeAll(async () => {
  hospitalId = (await one<{ id: string }>("SELECT id FROM hospitals LIMIT 1"))!.id;
});
afterAll(closeDb);

describe("background helpers on seeded data", () => {
  it("escalateOverdueCriticals escalates the seeded overdue NOTIFIED finding exactly once per window", async () => {
    const seeded = (await one<{ id: string; escalation_level: number }>(
      "SELECT id, escalation_level FROM critical_findings WHERE status='NOTIFIED' AND ack_due_at < now()"))!;
    expect(seeded).toBeTruthy();
    const sys = systemActor(hospitalId);
    const n1 = await tx((c) => escalateOverdueCriticals(c, sys));
    expect(n1).toBeGreaterThanOrEqual(1);
    const after = (await one<{ status: string; escalation_level: number; due_future: boolean }>(
      "SELECT status, escalation_level, ack_due_at > now() AS due_future FROM critical_findings WHERE id=$1", [seeded.id]))!;
    expect(after.status).toBe("ESCALATED");
    expect(after.escalation_level).toBe(seeded.escalation_level + 1);
    expect(after.due_future).toBe(true);
    const n2 = await tx((c) => escalateOverdueCriticals(c, sys));
    expect(n2).toBe(0);
    const notes = await one<{ n: number }>("SELECT count(*)::int n FROM notifications WHERE dedupe_key=$1", [`crit-esc:${seeded.id}:${after.escalation_level}`]);
    expect(notes!.n).toBe(1);
    const rows = await one<{ n: number }>("SELECT count(*)::int n FROM critical_notifications WHERE critical_finding_id=$1 AND escalation_level=$2", [seeded.id, after.escalation_level]);
    expect(rows!.n).toBe(1);
  });

  it("reconcileImages creates the missing task for the seeded orphan study and alerts on missing images", async () => {
    const orphan = await one<{ id: string }>(
      `SELECT s.id FROM studies s WHERE s.status='IMAGES_AVAILABLE' AND NOT EXISTS (SELECT 1 FROM reporting_tasks t WHERE t.study_id=s.id)`);
    expect(orphan).toBeTruthy();
    const sys = systemActor(hospitalId);
    const r1 = await tx((c) => reconcileImages(c, sys));
    expect(r1.tasksCreated).toBeGreaterThanOrEqual(1);
    expect(r1.missing).toBeGreaterThanOrEqual(1);
    expect(await one("SELECT id FROM reporting_tasks WHERE study_id=$1", [orphan!.id])).toBeTruthy();
    const r2 = await tx((c) => reconcileImages(c, sys));
    expect(r2.tasksCreated).toBe(0);
    expect(r2.alerted).toBe(0); // de-duplicated
  });
});

describe("claiming and assignment", () => {
  it("two radiologists claiming the same task with the same version: exactly one wins", async () => {
    const t = await freshTask(2);
    const [a, b] = [await asUser(t.emails[0]), await asUser(t.emails[1])];
    const res = await Promise.allSettled([claimTask(a, t.id, t.version), claimTask(b, t.id, t.version)]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason.code).toBe("ALREADY_CLAIMED");
    expect(failed.reason.message).toMatch(/already claimed by/);
    const row = await one<{ status: string; version: number }>("SELECT status, version FROM reporting_tasks WHERE id=$1", [t.id]);
    expect(row).toMatchObject({ status: "ASSIGNED", version: t.version + 1 });
  });

  it("an unqualified radiologist cannot claim", async () => {
    const t = await freshTask(1);
    const unq = await one<{ email: string }>(
      `SELECT u.email FROM practitioners p JOIN users u ON u.id=p.user_id WHERE NOT ($1 = ANY(p.modalities)) AND u.email = ANY($2::text[]) LIMIT 1`,
      [t.modality_id, CLAIMERS]);
    await rejects(claimTask(await asUser(unq!.email), t.id, t.version), "NOT_ELIGIBLE");
  });

  it("an unavailable (sick) radiologist cannot claim", async () => {
    const t = await freshTask(1);
    await query("UPDATE practitioners SET modalities = modalities || $1::text WHERE user_id=(SELECT id FROM users WHERE email='farhan.qureshi@demo.ris') AND NOT ($1 = ANY(modalities))", [t.modality_id]);
    const msg = await rejects(claimTask(await asUser("farhan.qureshi@demo.ris"), t.id, t.version), "NOT_ELIGIBLE");
    expect(msg).toMatch(/sick/);
  });

  it("coordinator can assign, reassign requires a reason, and redistribute a sick radiologist's tasks", async () => {
    const coord = await asUser("coordinator@demo.ris");
    const t = await freshTask(2);
    const p = await one<{ id: string }>("SELECT p.id FROM practitioners p JOIN users u ON u.id=p.user_id WHERE u.email=$1", [t.emails[0]]);
    await assignTask(coord, t.id, p!.id, "");
    const p2 = await one<{ id: string }>("SELECT p.id FROM practitioners p JOIN users u ON u.id=p.user_id WHERE u.email=$1", [t.emails[1]]);
    await rejects(assignTask(coord, t.id, p2!.id, ""), "VALIDATION");
    await assignTask(coord, t.id, p2!.id, "Balancing workload");
    expect((await one<{ assigned_to: string }>("SELECT assigned_to FROM reporting_tasks WHERE id=$1", [t.id]))!.assigned_to).toBe(p2!.id);

    const farhan = await one<{ id: string }>("SELECT p.id FROM practitioners p JOIN users u ON u.id=p.user_id WHERE u.email='farhan.qureshi@demo.ris'");
    const before = await one<{ n: number }>("SELECT count(*)::int n FROM reporting_tasks WHERE assigned_to=$1 AND status IN ('ASSIGNED','IN_PROGRESS')", [farhan!.id]);
    expect(before!.n).toBeGreaterThanOrEqual(1);
    const r = await reassignFromUnavailable(coord, farhan!.id, "Called in sick");
    expect(r.total).toBe(before!.n);
    const after = await one<{ n: number }>("SELECT count(*)::int n FROM reporting_tasks WHERE assigned_to=$1 AND status IN ('ASSIGNED','IN_PROGRESS')", [farhan!.id]);
    expect(after!.n).toBe(0);
    await rejects(reassignFromUnavailable(await asUser("radiologist@demo.ris"), farhan!.id, "Called in sick"), "FORBIDDEN");
  });
});

describe("report authoring", () => {
  it("opening a report for a study without images fails with a recovery hint; marking images received recovers", async () => {
    const s = await one<{ id: string }>("SELECT id FROM studies WHERE images_status='missing' AND status='COMPLETED' LIMIT 1");
    const rad = await asUser("radiologist@demo.ris");
    const msg = await rejects(openReport(rad, s!.id), "IMAGES_NOT_AVAILABLE");
    expect(msg).toMatch(/Mark images received/);
    await rejects(markImagesReceived(rad, s!.id), "FORBIDDEN");
    await markImagesReceived(await asUser("tech@demo.ris"), s!.id);
    const st = await one<{ status: string; images_status: string }>("SELECT status, images_status FROM studies WHERE id=$1", [s!.id]);
    expect(st).toMatchObject({ status: "IMAGES_AVAILABLE", images_status: "available" });
    expect(await one("SELECT id FROM reporting_tasks WHERE study_id=$1 AND status='UNASSIGNED'", [s!.id])).toBeTruthy();
  });

  it("creates a draft from the template; autosave vs explicit save; optimistic-lock conflict", async () => {
    const d = await draftReport();
    const r0 = await one<{ status: string; findings: string; lock_version: number }>("SELECT status, findings, lock_version FROM radiology_reports WHERE id=$1", [d.reportId]);
    expect(r0!.status).toBe("DRAFT");
    expect(r0!.findings.length).toBeGreaterThan(10); // template text
    expect((await one<{ status: string }>("SELECT status FROM studies WHERE id=$1", [d.study_id]))!.status).toBe("REPORTING");
    expect((await one<{ status: string }>("SELECT status FROM reporting_tasks WHERE id=$1", [d.id]))!.status).toBe("IN_PROGRESS");

    const auto = await saveDraft(d.author, d.reportId, FULL(), r0!.lock_version);
    expect(auto.versionNo).toBeNull();
    expect(auto.lockVersion).toBe(r0!.lock_version + 1);
    expect((await one<{ status: string }>("SELECT status FROM radiology_reports WHERE id=$1", [d.reportId]))!.status).toBe("IN_PROGRESS");
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM report_versions WHERE report_id=$1", [d.reportId]))!.n).toBe(0);

    const explicit = await saveDraft(d.author, d.reportId, FULL({ findings: "Edited findings." }), auto.lockVersion, { explicit: true });
    expect(explicit.versionNo).toBe(1);
    // Stale lock version (another tab saved meanwhile) → conflict, nothing overwritten.
    await rejects(saveDraft(d.author, d.reportId, FULL({ findings: "Stale" }), auto.lockVersion), "EDIT_CONFLICT");
    expect((await one<{ findings: string }>("SELECT findings FROM radiology_reports WHERE id=$1", [d.reportId]))!.findings).toBe("Edited findings.");
  });

  it("signing requires findings and impression", async () => {
    const d = await draftReport();
    await saveDraft(d.author, d.reportId, FULL({ impression: "  " }), await lockOf(d.reportId));
    await rejects(signReport(d.author, d.reportId, { confirmPatientMrn: d.mrn }), "REQUIRED_FIELDS");
  });

  it("wrong MRN blocks signing (and the near-miss is audited)", async () => {
    const d = await draftReport();
    await saveDraft(d.author, d.reportId, FULL(), await lockOf(d.reportId));
    await rejects(signReport(d.author, d.reportId, { confirmPatientMrn: "MRN-0000-999999" }), "WRONG_PATIENT");
    expect((await one<{ status: string }>("SELECT status FROM radiology_reports WHERE id=$1", [d.reportId]))!.status).toBe("IN_PROGRESS");
    expect(await one("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='report.sign_blocked'", [d.reportId])).toBeTruthy();
  });

  it("a critical report cannot be signed until the communication is recorded; then the finding can be closed", async () => {
    const d = await draftReport();
    await saveDraft(d.author, d.reportId, FULL({ impression: "Large pneumothorax." }), await lockOf(d.reportId));
    const f = await flagCritical(d.author, d.reportId, { category: "Pneumothorax (tension)", severity: "critical", description: "Large right pneumothorax" });
    await rejects(signReport(d.author, d.reportId, { confirmPatientMrn: d.mrn }), "CRITICAL_NOT_COMMUNICATED");
    await rejects(acknowledgeCritical(d.author, f.id, { acknowledgedByName: "Dr. Test", readBack: true }), "NOT_NOTIFIED");
    await recordNotification(d.author, f.id, { person: "Dr. A. Rao", role: "Referring doctor", method: "phone" });
    await rejects(acknowledgeCritical(d.author, f.id, { acknowledgedByName: "Dr. A. Rao", readBack: false }), "VALIDATION");
    await acknowledgeCritical(d.author, f.id, { acknowledgedByName: "Dr. A. Rao", readBack: true });
    const s = await signReport(d.author, d.reportId, { confirmPatientMrn: d.mrn.toLowerCase() });
    expect(s.method).toBe("internal");
    await resolveCritical(d.author, f.id, "Chest drain inserted in ED.");
    expect((await one<{ status: string }>("SELECT status FROM critical_findings WHERE id=$1", [f.id]))!.status).toBe("RESOLVED");
  });
});

describe("full lifecycle", () => {
  it("require_verification=false: author signs, finalizes and publishes → task completed, study reported, peer eligibility audited", async () => {
    await setVerification(false);
    const d = await draftReport();
    await saveDraft(d.author, d.reportId, FULL(), await lockOf(d.reportId), { explicit: true });
    const sig = await signReport(d.author, d.reportId, { confirmPatientMrn: d.mrn });
    expect(sig.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await one("SELECT 1 FROM report_signatures WHERE report_id=$1 AND role='author'", [d.reportId])).toBeTruthy();
    expect(await one("SELECT 1 FROM report_versions WHERE report_id=$1 AND kind='signed'", [d.reportId])).toBeTruthy();
    await finalizeReport(d.author, d.reportId);
    const pub = await publishReport(d.author, d.reportId);
    expect(pub.published).toBe(true);
    expect(pub.message).toMatch(/pending configuration/);
    expect((await one<{ status: string }>("SELECT status FROM reporting_tasks WHERE id=$1", [d.id]))!.status).toBe("COMPLETED");
    expect(["REPORTED", "CLOSED"]).toContain((await one<{ status: string }>("SELECT status FROM studies WHERE id=$1", [d.study_id]))!.status);
    expect(await one("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='study.status' AND details->>'to'='REPORTED'", [d.study_id])).toBeTruthy();
    expect(await one("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='peer.eligibility'", [d.reportId])).toBeTruthy();
    expect(await one("SELECT 1 FROM report_deliveries WHERE report_id=$1 AND channel='hl7' AND status='pending_configuration'", [d.reportId])).toBeTruthy();

    // Signed → no direct edits; addendum preserves v1 (the signed version).
    await rejects(saveDraft(d.author, d.reportId, FULL({ findings: "Changed" }), await lockOf(d.reportId)), "REPORT_SIGNED");
    const signedV = (await one<{ version_no: number; content: { findings: string } }>(
      "SELECT version_no, content FROM report_versions WHERE report_id=$1 AND kind='signed'", [d.reportId]))!;
    const add = await addReportAddendum(d.author, d.reportId, "Outside comparison reviewed; stable.", "Prior imaging received");
    expect(add.versionNo).toBe(signedV.version_no + 1);
    const still = await one<{ content: { findings: string } }>("SELECT content FROM report_versions WHERE report_id=$1 AND version_no=$2", [d.reportId, signedV.version_no]);
    expect(still!.content.findings).toBe(signedV.content.findings);
    expect((await one<{ has_addendum: boolean }>("SELECT has_addendum FROM radiology_reports WHERE id=$1", [d.reportId]))!.has_addendum).toBe(true);

    await rejects(addReportCorrection(d.author, d.reportId, FULL({ impression: "Corrected." }), "short"), "VALIDATION");
    const corr = await addReportCorrection(d.author, d.reportId, FULL({ impression: "Corrected impression." }), "Laterality error in impression");
    const diff = await compareVersions(d.author, d.reportId, signedV.version_no, corr.versionNo);
    expect(diff.sections.find((s) => s.key === "impression")!.changed).toBe(true);
    expect(await one("SELECT 1 FROM report_signatures WHERE report_id=$1 AND role='addendum' AND version_no=$2", [d.reportId, corr.versionNo])).toBeTruthy();
  });

  it("require_verification=true: must be verified by someone other than the author before signing", async () => {
    await setVerification(true);
    try {
      const d = await draftReport();
      await saveDraft(d.author, d.reportId, FULL(), await lockOf(d.reportId));
      await rejects(signReport(d.author, d.reportId, { confirmPatientMrn: d.mrn }), "VERIFICATION_REQUIRED");
      const verifierEmail = d.author.email === "senior@demo.ris" ? "vikram.sethi@demo.ris" : "senior@demo.ris";
      const verifier = await asUser(verifierEmail);
      await submitForVerification(d.author, d.reportId, verifier.practitionerId!);
      expect((await one<{ status: string }>("SELECT status FROM reporting_tasks WHERE id=$1", [d.id]))!.status).toBe("PENDING_VERIFICATION");
      await rejects(saveDraft(d.author, d.reportId, FULL(), await lockOf(d.reportId)), "REPORT_LOCKED");
      // Send back, fix, resubmit.
      await sendBack(verifier, d.reportId, "Please describe the technique in more detail.");
      expect((await one<{ status: string }>("SELECT status FROM radiology_reports WHERE id=$1", [d.reportId]))!.status).toBe("IN_PROGRESS");
      await saveDraft(d.author, d.reportId, FULL({ technique: "Detailed technique." }), await lockOf(d.reportId));
      await submitForVerification(d.author, d.reportId, verifier.practitionerId!);
      // Author cannot verify own report (if the author also holds report.verify).
      if (d.author.permissions.has("report.verify")) await rejects(verifyReport(d.author, d.reportId), "FORBIDDEN");
      await verifyReport(verifier, d.reportId, "Agree.");
      await signReport(d.author, d.reportId, { confirmPatientMrn: d.mrn });
      await finalizeReport(d.author, d.reportId);
      expect((await publishReport(d.author, d.reportId)).published).toBe(true);
      expect((await one<{ status: string }>("SELECT status FROM reporting_tasks WHERE id=$1", [d.id]))!.status).toBe("COMPLETED");
      expect(await one("SELECT 1 FROM report_signatures WHERE report_id=$1 AND role='verifier'", [d.reportId])).toBeTruthy();
    } finally {
      await setVerification(false);
    }
  });
});

describe("RBAC", () => {
  it("MA cannot sign; peer reviewer cannot edit; coordinator cannot author", async () => {
    const d = await draftReport();
    await rejects(signReport(await asUser("ma@demo.ris"), d.reportId, { confirmPatientMrn: d.mrn }), "FORBIDDEN");
    await rejects(saveDraft(await asUser("reviewer@demo.ris", "PEER_REVIEWER"), d.reportId, FULL(), await lockOf(d.reportId)), "FORBIDDEN");
    await rejects(openReport(await asUser("coordinator@demo.ris"), d.study_id), "FORBIDDEN");
    // Another radiologist cannot edit someone else's draft.
    const other = CLAIMERS.find((e) => e !== d.author.email && e !== "head@demo.ris")!;
    await rejects(saveDraft(await asUser(other), d.reportId, FULL(), await lockOf(d.reportId)), "FORBIDDEN");
  });
});

describe("worklist and metrics", () => {
  it("lists prioritised work with SLA columns and computes counts and TAT from records", async () => {
    const rad: Actor = await asUser("radiologist@demo.ris");
    const rows = await listWorklist(rad, {});
    expect(rows.length).toBeGreaterThan(0);
    const rank = (r: (typeof rows)[number]) => (r.priority === "EMERGENCY" ? 0 : r.overdue ? 1 : r.priority === "URGENT" ? 2 : 3);
    for (let i = 1; i < rows.length; i++) expect(rank(rows[i])).toBeGreaterThanOrEqual(rank(rows[i - 1]));
    expect((await listWorklist(rad, { overdue: true })).every((r) => r.overdue)).toBe(true);
    expect((await listWorklist(rad, { assigned: "unassigned" })).every((r) => r.assigned_to === null)).toBe(true);
    const counts = await getWorklistCounts(rad);
    expect(counts.pendingReports).toBeGreaterThan(0);
    expect(counts.avgTurnaroundMin).not.toBeNull();
    await rejects(listWorklist(await asUser("frontdesk@demo.ris"), {}), "FORBIDDEN");
    const tat = await tx((c) => computeTat(c, hospitalId, { days: 30 }));
    expect(tat.stages.find((s) => s.key === "scan_to_report")!.overall.n).toBeGreaterThan(0);
    expect(tat.sla.overall.total).toBeGreaterThan(0);
  });
});
