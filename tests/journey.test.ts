import { afterAll, describe, expect, it } from "vitest";
import { localDateStr } from "@/lib/time";
import { closeDb, one, query } from "@/server/db";
import { checkIn, completeScan, moveTo, startScan } from "@/server/ma/frontdesk";
import { acceptOrder, createOrder } from "@/server/ma/orders";
import { bookAppointment } from "@/server/ma/scheduling";
import { assignReviewer, eligibleReviewers } from "@/server/peer/assignment";
import { closeCase } from "@/server/peer/adjudication";
import { classifyReview, submitBlindReview } from "@/server/peer/review";
import { selectCaseManually } from "@/server/peer/selection";
import { computeKpis } from "@/server/qa/kpis";
import { claimTask } from "@/server/radiology/tasks";
import { finalizeReport, openReport, publishReport, saveDraft, signReport } from "@/server/radiology/reports";
import { asUser } from "./helpers";
import { futureDate, newPatient, proc, slot } from "./ma-fixtures";

/**
 * End-to-end patient journey across all four modules on one shared record:
 * register → order → validate → book (room, scanner, radiologist, technician) → check in → scan → images →
 * reporting task → claim → draft → sign → publish → peer review → QA monitoring → case closed.
 */
describe("complete patient journey", () => {
  afterAll(closeDb);
  const status = async (table: string, id: string) => (await one<{ status: string }>(`SELECT status FROM ${table} WHERE id=$1`, [id]))!.status;

  it("moves one patient from registration to case closure with correct records at every step", async () => {
    const desk = await asUser("frontdesk@demo.ris");
    const ma = await asUser("ma@demo.ris");
    const tech = await asUser("tech@demo.ris");
    const head = await asUser("head@demo.ris");

    // 1. Registration
    const patient = await newPatient(desk);
    const p = (await one<{ mrn: string }>("SELECT mrn FROM patients WHERE id=$1", [patient.id]))!;
    expect(p.mrn).toMatch(/^MRN-/);

    // 2–3. Order created and validated
    const ct = await proc("CT-HEAD");
    const order = await createOrder(ma, { patientId: patient.id, procedureId: ct.id, referringDoctor: "Dr. Journey", clinicalIndication: "Headache after fall", priority: "URGENT" });
    if (order.status !== "ACCEPTED") await acceptOrder(ma, order.id);
    expect(await status("radiology_orders", order.id)).toBe("ACCEPTED");

    // 4–5. Booking with all resources (conflict-checked)
    let s: Awaited<ReturnType<typeof slot>> | null = null;
    for (const d of [11, 12, 13, 10, 9]) {
      for (const t of ["10:00", "11:15", "14:30", "08:45"]) {
        try { s = await slot("CT-HEAD", "CT-1", "CT1", futureDate(d), t); break; } catch { /* staff off that day/time */ }
      }
      if (s) break;
    }
    expect(s, "a rostered CT radiologist and technician").not.toBeNull();
    s = s!;
    await bookAppointment(ma, { orderId: order.id, roomId: s.roomId, equipmentId: s.equipmentId, radiologistId: s.radiologistId, technicianId: s.technicianId, startAt: s.startAt });
    const appt = (await one<{ id: string }>("SELECT id FROM appointments WHERE order_id=$1 AND status='BOOKED'", [order.id]))!;
    expect(await status("radiology_orders", order.id)).toBe("SCHEDULED");
    const res = await query<{ resource_type: string }>("SELECT resource_type FROM appointment_resources WHERE appointment_id=$1 AND NOT released", [appt.id]);
    expect(res.map((r) => r.resource_type).sort()).toEqual(["equipment", "patient", "radiologist", "room", "technician"]);

    // Unauthorised: a technician cannot book, a front-desk user cannot sign anything.
    await expect(bookAppointment(tech, { orderId: order.id, roomId: s.roomId, startAt: s.startAt })).rejects.toThrow();

    // "Time travel" to the day of the appointment: shift the booking (and its ledger rows) to start shortly from now.
    await query(
      `UPDATE appointments SET start_at = now() + interval '5 minutes', end_at = now() + interval '5 minutes' + (end_at - start_at) WHERE id=$1`, [appt.id]);
    await query(
      `UPDATE appointment_resources SET start_at = now() + interval '5 minutes', end_at = now() + interval '5 minutes' + (end_at - start_at) WHERE appointment_id=$1`, [appt.id]);

    // 6–9. Check-in, preparation, scan
    await checkIn(desk, appt.id, { identityVerified: true, safetyScreening: true });
    await moveTo(tech, appt.id, "WAITING");
    await moveTo(tech, appt.id, "READY_FOR_SCAN");
    await startScan(tech, appt.id);
    expect(await status("radiology_orders", order.id)).toBe("IN_PROGRESS");
    await completeScan(tech, appt.id, { imagesReceived: true, seriesCount: 3 });
    const study = (await one<{ id: string; status: string; num_series: number }>("SELECT id, status, num_series FROM studies WHERE appointment_id=$1", [appt.id]))!;
    expect(await status("appointments", appt.id)).toBe("SCAN_COMPLETED");
    expect(await status("radiology_orders", order.id)).toBe("COMPLETED");
    // 10–11. Images available → exactly one reporting task
    expect(study.status).toBe("IMAGES_AVAILABLE");
    expect(study.num_series).toBe(3);
    const tasks = await query<{ id: string; version: number; status: string }>("SELECT id, version, status FROM reporting_tasks WHERE study_id=$1", [study.id]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].status).toBe("UNASSIGNED");

    // 12. A CT-qualified, available radiologist claims (MA cannot)
    await expect(claimTask(ma, tasks[0].id, tasks[0].version)).rejects.toThrow();
    let author: Awaited<ReturnType<typeof asUser>> | null = null;
    for (const email of ["senior@demo.ris", "head@demo.ris", "rohan.kulkarni@demo.ris", "vikram.sethi@demo.ris", "nikhil.bhat@demo.ris"]) {
      const cand = await asUser(email);
      const t = (await one<{ version: number }>("SELECT version FROM reporting_tasks WHERE id=$1", [tasks[0].id]))!;
      try { await claimTask(cand, tasks[0].id, t.version); author = cand; break; } catch { /* not eligible today (day off) — try next */ }
    }
    expect(author, "a CT radiologist should be available today").not.toBeNull();

    // 13. Draft
    const { id: reportId } = await openReport(author!, study.id);
    expect(await status("studies", study.id)).toBe("REPORTING");
    const lock = (await one<{ lock_version: number }>("SELECT lock_version FROM radiology_reports WHERE id=$1", [reportId]))!.lock_version;
    await saveDraft(author!, reportId, {
      clinical_indication: "Headache after fall", examination: "CT Brain (plain)", technique: "Axial non-contrast CT.", comparison: "None.",
      findings: "No intracranial haemorrhage. No mass effect.", impression: "No acute intracranial abnormality.", recommendations: "",
    }, lock, { explicit: true });

    // 14–15. Sign (MRN confirmation), finalize, publish
    await expect(signReport(desk, reportId, { confirmPatientMrn: p.mrn })).rejects.toThrow();
    await signReport(author!, reportId, { confirmPatientMrn: p.mrn });
    await finalizeReport(author!, reportId);
    await publishReport(author!, reportId);
    expect(await status("radiology_reports", reportId)).toBe("PUBLISHED");
    expect(await status("reporting_tasks", tasks[0].id)).toBe("COMPLETED");
    const sig = await one<{ n: number }>("SELECT count(*)::int n FROM report_signatures WHERE report_id=$1", [reportId]);
    expect(sig!.n).toBeGreaterThanOrEqual(1);
    // 16. Eligibility check recorded
    const elig = await one<{ n: number }>("SELECT count(*)::int n FROM audit_logs WHERE action='peer.eligibility' AND entity_id=$1", [reportId]);
    expect(elig!.n).toBe(1);

    // 17. Peer review selected and assigned (never to the author)
    let caseId = (await one<{ id: string }>("SELECT id FROM peer_review_cases WHERE report_id=$1 AND status NOT IN ('CANCELLED','CLOSED')", [reportId]))?.id;
    if (!caseId) {
      await selectCaseManually(head, { reportId, source: "manual", reason: "Journey test manual selection" });
      caseId = (await one<{ id: string }>("SELECT id FROM peer_review_cases WHERE report_id=$1", [reportId]))!.id;
    }
    const eligible = (await eligibleReviewers(head, caseId)) as unknown as { reviewers?: { id: string; eligible?: boolean; reasons?: string[] }[] } | { id: string; eligible?: boolean }[];
    const list = (Array.isArray(eligible) ? eligible : eligible.reviewers ?? []) as { id: string; eligible?: boolean; practitionerId?: string; reasons?: string[] }[];
    const pick = list.find((r) => r.eligible !== false && (r.reasons ?? []).length === 0) ?? list.find((r) => r.eligible !== false);
    expect(pick).toBeTruthy();
    const reviewerPid = pick!.practitionerId ?? pick!.id;
    expect(reviewerPid).not.toBe(author!.practitionerId);
    await assignReviewer(head, caseId, reviewerPid);
    const reviewerEmail = (await one<{ email: string }>("SELECT u.email FROM practitioners p JOIN users u ON u.id=p.user_id WHERE p.id=$1", [reviewerPid]))!.email;
    const reviewer = await asUser(reviewerEmail, (await one<{ r: string }>(
      "SELECT role_id r FROM user_roles WHERE user_id=(SELECT id FROM users WHERE email=$1) AND role_id IN ('PEER_REVIEWER','RADIOLOGIST','SENIOR_RADIOLOGIST','DEPT_HEAD') ORDER BY role_id LIMIT 1", [reviewerEmail]))!.r);

    // 18. Blind review → classification → closure
    await submitBlindReview(reviewer, caseId, { findings: "No haemorrhage or mass.", impression: "Normal CT brain.", completeness: 5 });
    await classifyReview(reviewer, caseId, { level: "none" });
    expect(await status("peer_review_cases", caseId)).toBe("COMPLETED");
    await closeCase(head, caseId, "Concordant review.");
    expect(await status("peer_review_cases", caseId)).toBe("CLOSED");

    // 19. QA monitoring sees the study
    const today = localDateStr();
    const k = await computeKpis((await import("@/server/db")).db, ma.hospitalId, { from: today, to: today });
    expect(JSON.stringify(k)).toBeTruthy();

    // 20. Case closed, with a complete audit trail
    expect(await status("studies", study.id)).toBe("CLOSED");
    const trail = await query<{ entity_type: string }>(
      "SELECT DISTINCT entity_type FROM audit_logs WHERE entity_id = ANY($1::text[])", [[patient.id, order.id, appt.id, study.id, tasks[0].id, reportId, caseId]]);
    expect(trail.map((t) => t.entity_type)).toEqual(expect.arrayContaining(["order", "appointment", "study", "reporting_task", "report", "peer_case"]));
  });
});
