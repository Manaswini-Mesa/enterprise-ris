import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, one, query, tx } from "@/server/db";
import { systemActor, type Actor } from "@/server/core";
import { runSampling, selectCaseManually } from "@/server/peer/selection";
import { assignReviewer, autoAssign, cancelAssignment, eligibleReviewers } from "@/server/peer/assignment";
import { classifyReview, getReviewView, submitBlindReview } from "@/server/peer/review";
import { closeCase, recordAdjudication, startAdjudication } from "@/server/peer/adjudication";
import { peerDashboard, peerDeadlineMonitor, radiologistStats } from "@/server/peer/stats";
import { listCases } from "@/server/peer/cases";
import { asUser } from "./helpers";

const prac = async (email: string) =>
  (await one<{ id: string }>("SELECT p.id FROM practitioners p JOIN users u ON u.id=p.user_id WHERE u.email=$1", [email]))!.id;
const caseStatus = async (id: string) => (await one<{ status: string }>("SELECT status FROM peer_review_cases WHERE id=$1", [id]))!.status;
async function err(p: Promise<unknown>) {
  try { await p; } catch (e) { return e as { code: string; message: string }; }
  throw new Error("expected an error");
}

let head: Actor, senior: Actor, H: string;
let caseId: string, reportId: string, authorId: string;

describe("peer review workflow", () => {
  beforeAll(async () => {
    head = await asUser("head@demo.ris");
    senior = await asUser("senior@demo.ris");
    H = head.hospitalId;
    await query("UPDATE system_settings SET value='20' WHERE hospital_id=$1 AND key='peer.reviewer_max_open'", [H]);
    // A published report with no peer case, written by someone other than the head / senior radiologist.
    const r = await one<{ id: string; author_id: string }>(
      `SELECT r.id, r.author_id FROM radiology_reports r WHERE r.status='PUBLISHED'
         AND NOT EXISTS (SELECT 1 FROM peer_review_cases c WHERE c.report_id=r.id)
         AND r.author_id NOT IN ($1,$2) ORDER BY r.published_at DESC LIMIT 1`, [head.practitionerId, senior.practitionerId]);
    expect(r).toBeTruthy();
    reportId = r!.id; authorId = r!.author_id;
    await query("UPDATE radiology_reports SET verifier_id=NULL WHERE id=$1", [reportId]);
    const res = await selectCaseManually(head, { reportId, source: "complaint", reason: "Referrer queried the impression", blind: true, dueDays: 5 });
    caseId = (res as { data: string }).data;
  }, 600_000);
  afterAll(closeDb);

  it("rejects re-selecting a report that is already under review", async () => {
    const e = await err(selectCaseManually(head, { reportId, source: "manual", reason: "Second attempt at selection" }));
    expect(e.code).toBe("ALREADY_IN_REVIEW");
  });

  it("never assigns the original radiologist to their own case", async () => {
    const e = await err(assignReviewer(head, caseId, authorId));
    expect(e.code).toBe("REVIEWER_NOT_ELIGIBLE");
    expect(e.message).toMatch(/Original reporting radiologist/);
    const opts = await eligibleReviewers(head, caseId);
    expect(opts.find((o) => o.id === authorId)?.eligible).toBe(false);
  });

  it("rejects an unavailable reviewer", async () => {
    const farhan = await prac("farhan.qureshi@demo.ris"); // sick today
    const e = await err(assignReviewer(head, caseId, farhan));
    expect(e.message).toMatch(/Unavailable/);
  });

  it("rejects a reviewer with a conflict of interest (verified the report)", async () => {
    const vikram = await prac("vikram.sethi@demo.ris");
    await query("UPDATE radiology_reports SET verifier_id=$2 WHERE id=$1", [reportId, vikram]);
    const e = await err(assignReviewer(head, caseId, vikram));
    expect(e.message).toMatch(/Conflict of interest/);
    await query("UPDATE radiology_reports SET verifier_id=NULL WHERE id=$1", [reportId]);
  });

  it("cancelling an assignment returns the case to Selected", async () => {
    await assignReviewer(head, caseId, senior.practitionerId!);
    expect(await caseStatus(caseId)).toBe("ASSIGNED");
    await cancelAssignment(head, caseId, "Reviewer unavailable this week");
    expect(await caseStatus(caseId)).toBe("SELECTED");
    const live = await one("SELECT 1 FROM peer_review_assignments WHERE case_id=$1 AND status IN ('ASSIGNED','IN_PROGRESS')", [caseId]);
    expect(live).toBeNull();
  });

  it("blind view hides the original report and author until the reviewer submits", async () => {
    await assignReviewer(head, caseId, senior.practitionerId!);
    const before = await getReviewView(senior, caseId);
    expect(before.blinded).toBe(true);
    expect(before.original).toBeNull();
    expect(before.author).toBeNull();
    expect(JSON.stringify(before)).not.toContain(authorId);
    await submitBlindReview(senior, caseId, {
      findings: "Independent findings: 9 mm nodule in right lower lobe.", impression: "Pulmonary nodule requiring follow-up.", completeness: 4,
    });
    const after = await getReviewView(senior, caseId);
    expect(after.blinded).toBe(false);
    expect(after.original).not.toBeNull();
  });

  it("radiologists without peer.read cannot open a case that is not theirs", async () => {
    const other = await asUser("nikhil.bhat@demo.ris");
    if (other.practitionerId === authorId) return;
    const e = await err(getReviewView(other, caseId));
    expect(e.code).toBe("NOT_FOUND");
  });

  it("classifying major escalates the case, opens a discrepancy and notifies the department head", async () => {
    await classifyReview(senior, caseId, {
      level: "major", disagreementType: "Perception (missed finding)", clinicalSignificance: "Likely clinically significant",
      potentialImpact: "Could alter management", comments: "Nodule not described in the original report.",
    });
    expect(await caseStatus(caseId)).toBe("ESCALATED");
    const d = await one<{ status: string; level: string }>("SELECT status, level FROM discrepancy_records WHERE case_id=$1", [caseId]);
    expect(d).toEqual({ status: "OPEN", level: "major" });
    const n = await one("SELECT 1 FROM notifications WHERE dedupe_key=$1 AND role_id='DEPT_HEAD'", [`peer-escalated:${caseId}`]);
    expect(n).toBeTruthy();
  });

  it("adjudication: unauthorised role forbidden; reviewer cannot adjudicate; head can, with CAPA", async () => {
    const d = (await one<{ id: string }>("SELECT id FROM discrepancy_records WHERE case_id=$1", [caseId]))!;
    const rad = await asUser("radiologist@demo.ris");
    expect((await err(startAdjudication(rad, d.id))).code).toBe("FORBIDDEN");
    const e = await err(startAdjudication(senior, d.id));
    expect(e.code).toBe("FORBIDDEN");
    expect(e.message).toMatch(/reviewed this case/);
    await startAdjudication(head, d.id);
    const qa = (await one<{ id: string }>("SELECT id FROM users WHERE email='qa@demo.ris'"))!.id;
    await recordAdjudication(head, d.id, {
      outcome: "upheld", finalLevel: "major", notes: "Nodule clearly visible on axial images; upheld.", learningPoints: "Review lung bases.",
      createCapa: { problem: "Lung nodules missed at lung bases", ownerUserId: qa, targetDate: "2027-01-31" },
    });
    expect(await caseStatus(caseId)).toBe("ADJUDICATED");
    const dd = await one<{ status: string; capa_id: string | null }>("SELECT status, capa_id FROM discrepancy_records WHERE id=$1", [d.id]);
    expect(dd!.status).toBe("UPHELD");
    expect(dd!.capa_id).toBeTruthy();
    const capa = await one<{ source_type: string }>("SELECT source_type FROM capa_records WHERE id=$1", [dd!.capa_id]);
    expect(capa!.source_type).toBe("peer_review");
    await closeCase(head, caseId, "Discussed at the monthly discrepancy meeting.");
    expect(await caseStatus(caseId)).toBe("CLOSED");
  });

  it("adjudicator cannot be the original radiologist", async () => {
    const d = (await one<{ id: string; case_id: string }>("SELECT id, case_id FROM discrepancy_records WHERE status='OPEN' LIMIT 1"))!;
    const reviewers = (await query<{ reviewer_id: string }>("SELECT reviewer_id FROM peer_review_assignments WHERE case_id=$1", [d.case_id])).map((r) => r.reviewer_id);
    const vikram = await asUser("vikram.sethi@demo.ris");
    const adj = [head, senior, vikram].find((a) => !reviewers.includes(a.practitionerId!))!;
    await query("UPDATE peer_review_cases SET original_radiologist_id=$2 WHERE id=$1", [d.case_id, adj.practitionerId]);
    const e = await err(startAdjudication(adj, d.id));
    expect(e.code).toBe("FORBIDDEN");
    expect(e.message).toMatch(/reported the original study/);
  });

  it("runSampling is idempotent and never double-selects a report", async () => {
    const sys = systemActor(H);
    await tx((c) => runSampling(c, sys));
    const second = await tx((c) => runSampling(c, sys));
    expect(second.created).toBe(0);
    const dups = await one<{ n: number }>(
      "SELECT count(*)::int n FROM (SELECT report_id FROM peer_review_cases WHERE status NOT IN ('CANCELLED','CLOSED') GROUP BY report_id HAVING count(*)>1) x");
    expect(dups!.n).toBe(0);
  });

  it("autoAssign never picks the author and the deadline monitor dedupes per day", async () => {
    const sys = systemActor(H);
    await tx((c) => autoAssign(c, sys));
    const bad = await one<{ n: number }>(
      `SELECT count(*)::int n FROM peer_review_assignments a JOIN peer_review_cases pc ON pc.id=a.case_id WHERE a.reviewer_id=pc.original_radiologist_id`);
    expect(bad!.n).toBe(0);
    const first = await tx((c) => peerDeadlineMonitor(c, sys));
    expect(first.overdue).toBeGreaterThan(0);
    expect(first.notified).toBeGreaterThan(0);
    const second = await tx((c) => peerDeadlineMonitor(c, sys));
    expect(second.notified).toBe(0);
  });

  it("dashboard and individual stats are access-controlled", async () => {
    const dash = await peerDashboard(head);
    expect(dash.kpis.eligible).toBeGreaterThan(0);
    const mgmt = await asUser("management@demo.ris");
    const rows = await radiologistStats(mgmt);
    expect(rows.every((r) => r.name.startsWith("Radiologist ") && r.id === null)).toBe(true);
    const cases = await listCases(mgmt);
    expect(cases.every((c) => c.author_name === null)).toBe(true);
    const rad = await asUser("radiologist@demo.ris");
    await expect(listCases(rad)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
