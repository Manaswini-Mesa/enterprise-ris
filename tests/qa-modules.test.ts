import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, db, one, query, tx } from "@/server/db";
import { systemActor } from "@/server/core";
import { addDaysStr, localDateStr } from "@/lib/time";
import { computeKpis, snapshotKpis } from "@/server/qa/kpis";
import { rangeInstants } from "@/server/qa/common";
import { addSamples, completeAudit, createAudit, recordFinding, startAudit, auditReminders } from "@/server/qa/audits";
import { advanceCapa, capaDeadlineCheck, createCapa } from "@/server/qa/capa";
import { getIncident, listIncidents, transitionIncident } from "@/server/qa/incidents";
import { generateQaReport } from "@/server/qa/reports";
import { asUser } from "./helpers";

async function err(p: Promise<unknown>) {
  try { await p; } catch (e) { return e as { code: string; message: string }; }
  throw new Error("expected an error");
}
const uid = async (email: string) => (await one<{ id: string }>("SELECT id FROM users WHERE email=$1", [email]))!.id;

describe("QA module", () => {
  // First query migrates + seeds the in-memory database; give it room on a busy machine.
  beforeAll(async () => { await one("SELECT 1"); }, 600_000);
  afterAll(closeDb);

  it("computeKpis matches direct SQL counts on seeded data", async () => {
    const qa = await asUser("qa@demo.ris");
    const to = localDateStr(), from = addDaysStr(to, -29);
    const k = await computeKpis(db, qa.hospitalId, { from, to });
    const [s, e] = rangeInstants(from, to);
    const get = (key: string) => [...k.operational, ...k.clinical, ...k.resource].find((x) => x.key === key)!;
    const total = (await one<{ n: number }>(
      "SELECT count(*)::int n FROM studies WHERE hospital_id=$1 AND COALESCE(started_at,created_at) >= $2 AND COALESCE(started_at,created_at) < $3",
      [qa.hospitalId, s, e]))!.n;
    expect(get("total_studies").value).toBe(total);
    const pub = (await one<{ n: number; amended: number }>(
      "SELECT count(*)::int n, count(*) FILTER (WHERE has_addendum)::int amended FROM radiology_reports WHERE hospital_id=$1 AND published_at >= $2 AND published_at < $3",
      [qa.hospitalId, s, e]))!;
    expect(get("amendment_rate").denominator).toBe(pub.n);
    expect(get("amendment_rate").numerator).toBe(pub.amended);
    const appts = (await one<{ n: number; c: number }>(
      "SELECT count(*)::int n, count(*) FILTER (WHERE status='CANCELLED')::int c FROM appointments WHERE hospital_id=$1 AND start_at >= $2 AND start_at < $3",
      [qa.hospitalId, s, e]))!;
    expect(get("cancelled_appointments").value).toBe(appts.c);
    expect(get("cancelled_appointments").denominator).toBe(appts.n);
    const crit = (await one<{ n: number }>("SELECT count(*)::int n FROM critical_findings WHERE hospital_id=$1 AND identified_at >= $2 AND identified_at < $3",
      [qa.hospitalId, s, e]))!.n;
    expect(get("critical_comm_compliance").denominator).toBe(crit);
  }, 300_000);

  it("reports missing data instead of inventing a value", async () => {
    const qa = await asUser("qa@demo.ris");
    const k = await computeKpis(db, qa.hospitalId, { from: "2001-01-01", to: "2001-01-02" });
    const pc = k.clinical.find((x) => x.key === "peer_completion_rate")!;
    expect(pc.value).toBeNull();
    expect(pc.missing).toBeTruthy();
  });

  it("snapshotKpis is idempotent", async () => {
    const qa = await asUser("qa@demo.ris");
    const d = addDaysStr(localDateStr(), -1);
    await tx((c) => snapshotKpis(c, qa.hospitalId, d));
    await tx((c) => snapshotKpis(c, qa.hospitalId, d));
    const n = (await one<{ n: number }>("SELECT count(*)::int n FROM kpi_snapshots WHERE hospital_id=$1 AND snapshot_date=$2", [qa.hospitalId, d]))!.n;
    expect(n).toBe(1);
  });

  it("prevents duplicate audit samples and blocks completion with missing findings", async () => {
    const qa = await asUser("qa@demo.ris");
    const auditor = await asUser("auditor@demo.ris");
    const { id } = await createAudit(qa, {
      title: "Test documentation audit", objective: "Check documentation completeness", category: "documentation",
      auditorUserId: auditor.userId, dueDate: addDaysStr(localDateStr(), 10), periodFrom: addDaysStr(localDateStr(), -60), periodTo: localDateStr(),
    });
    const r1 = await addSamples(auditor, id, { mode: "random", n: 2 });
    expect(r1.added).toBe(2);
    const acc = (await query<{ accession_no: string }>(
      "SELECT st.accession_no FROM qa_audit_samples s JOIN studies st ON st.id=s.study_id WHERE s.audit_id=$1", [id]))[0].accession_no;
    const r2 = await addSamples(auditor, id, { mode: "manual", accessions: [acc] });
    expect(r2.added).toBe(0);
    expect(r2.duplicates).toEqual([acc]);
    await startAudit(auditor, id);
    const study = (await one<{ study_id: string }>("SELECT study_id FROM qa_audit_samples WHERE audit_id=$1 LIMIT 1", [id]))!.study_id;
    await recordFinding(auditor, id, { studyId: study, item: "Comparison stated", result: "pass" });
    expect((await err(recordFinding(auditor, id, { studyId: study, item: "Comparison stated", result: "fail", grade: "major" }))).code).toBe("VALIDATION");
    const e = await err(completeAudit(auditor, id));
    expect(e.code).toBe("FINDINGS_MISSING");
    const reminders = await tx((c) => auditReminders(c, systemActor(qa.hospitalId)));
    expect(reminders.open).toBeGreaterThan(0);
  });

  it("enforces CAPA step requirements and closure by an approver who is not the owner", async () => {
    const qa = await asUser("qa@demo.ris");
    const { id } = await createCapa(qa, { sourceType: "other", problem: "Test problem statement", severity: "medium" });
    expect((await err(advanceCapa(qa, id, "RISK_ASSESSED", {}))).message).toMatch(/Risk assessment/);
    await advanceCapa(qa, id, "RISK_ASSESSED", { risk_assessment: "Moderate", root_cause: "No checklist" });
    expect((await err(advanceCapa(qa, id, "ACTION_ASSIGNED", { corrective_action: "Retrain" }))).message).toMatch(/Owner/);
    await advanceCapa(qa, id, "ACTION_ASSIGNED", { corrective_action: "Retrain", owner_user_id: qa.userId, target_date: addDaysStr(localDateStr(), 20) });
    await advanceCapa(qa, id, "IMPLEMENTATION");
    expect((await err(advanceCapa(qa, id, "VERIFICATION"))).message).toMatch(/Evidence/);
    await advanceCapa(qa, id, "VERIFICATION", { evidence: "Training log" });
    const e = await err(advanceCapa(qa, id, "CLOSED", { verification_result: "10/10 compliant" }));
    expect(e.code).toBe("FORBIDDEN");
    const admin = await asUser("admin@demo.ris");
    await advanceCapa(admin, id, "CLOSED", { verification_result: "10/10 compliant" });
    const r = await one<{ status: string; closure_approved_by: string }>("SELECT status, closure_approved_by FROM capa_records WHERE id=$1", [id]);
    expect(r).toEqual({ status: "CLOSED", closure_approved_by: admin.userId });
  });

  it("capaDeadlineCheck escalates overdue CAPA once (dedupe)", async () => {
    const qa = await asUser("qa@demo.ris");
    await query("UPDATE capa_records SET escalated=false, escalated_at=NULL WHERE hospital_id=$1", [qa.hospitalId]);
    const sys = systemActor(qa.hospitalId);
    const first = await tx((c) => capaDeadlineCheck(c, sys));
    expect(first.overdue).toBeGreaterThan(0);
    expect(first.newlyEscalated).toBe(first.overdue);
    const second = await tx((c) => capaDeadlineCheck(c, sys));
    expect(second.newlyEscalated).toBe(0);
    expect(second.notified).toBe(0);
  });

  it("hides sensitive incidents from auditor and technician but not the QA manager", async () => {
    const tech = await asUser("tech@demo.ris");
    const sens = (await one<{ id: string; description: string }>(
      "SELECT id, description FROM incidents WHERE is_sensitive AND reported_by=$1 LIMIT 1", [await uid("tech@demo.ris")]))!;
    const t = await getIncident(tech, sens.id);
    expect(t.incident.restricted).toBe(true);
    expect(t.incident.description).not.toBe(sens.description);
    expect((await listIncidents(tech)).every((i) => !i.is_sensitive || i.restricted)).toBe(true);
    const auditor = await asUser("auditor@demo.ris");
    const a = await getIncident(auditor, sens.id);
    expect(a.incident.restricted).toBe(true);
    expect(a.incident.patient_id).toBeNull();
    const qa = await asUser("qa@demo.ris");
    const q = await getIncident(qa, sens.id);
    expect(q.incident.restricted).toBe(false);
    expect(q.incident.description).toBe(sens.description);
  });

  it("rejects an invalid incident transition", async () => {
    const qa = await asUser("qa@demo.ris");
    const inc = (await one<{ id: string }>("SELECT id FROM incidents WHERE status='REPORTED' LIMIT 1"))!;
    const e = await err(transitionIncident(qa, inc.id, "RESOLVED", { investigation: "x", resolution: "y" }));
    expect(e.code).toBe("INVALID_TRANSITION");
  });

  it("generates reports and guards doctor-wise analysis", async () => {
    const qa = await asUser("qa@demo.ris");
    const to = localDateStr(), from = addDaysStr(to, -60);
    const r = await generateQaReport(qa, "capa_status", { from, to });
    expect(r.rows.length).toBeGreaterThan(0);
    expect((await generateQaReport(qa, "monthly_quality", { from, to })).rows.length).toBeGreaterThan(0);
    const auditor = await asUser("auditor@demo.ris");
    expect((await err(generateQaReport(auditor, "doctor", { from, to }))).code).toBe("FORBIDDEN");
  });
});

describe("Excel export", () => {
  it("escapes XML special characters and control characters", async () => {
    const { toSpreadsheetML } = await import("@/server/qa/spreadsheet");
    const out = toSpreadsheetML({ type: "capa_status", title: "T & <x>", from: "2026-01-01", to: "2026-01-31", notes: [],
      columns: [{ key: "a", label: "A\"'" }, { key: "n", label: "N" }], rows: [{ a: "<b>&\u0001", n: 3 }] });
    expect(out).toContain("T &amp; &lt;x&gt;");
    expect(out).toContain("A&quot;&apos;");
    expect(out).toContain("&lt;b&gt;&amp;</Data>");
    expect(out).toContain('<Data ss:Type="Number">3</Data>');
  });
});
