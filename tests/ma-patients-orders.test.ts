import { afterAll, describe, expect, it } from "vitest";
import { closeDb, one, query } from "@/server/db";
import {
  approveMerge, getPatient, registerEmergencyPatient, registerPatient, rejectMerge, requestMerge, searchPatients, updatePatient,
} from "@/server/ma/patients";
import { acceptOrder, cancelOrder, createOrder, rejectOrder, requestClarification, submitOrder, updateOrder } from "@/server/ma/orders";
import { asUser } from "./helpers";
import { newPatient, proc } from "./ma-fixtures";

const err = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e as { code: string; message: string; candidates?: { mrn: string; reasons: string[] }[] }; }
  throw new Error("expected failure");
};

afterAll(closeDb);

describe("MA patients", () => {

  it("registers a patient with an auto MRN and audit entry", async () => {
    const ma = await asUser("ma@demo.ris");
    const r = await registerPatient(ma, { fullName: "Kiran Unique Testcase", dob: "1979-06-02", gender: "male", phone: "+91 98765 11111" });
    expect(r.mrn).toMatch(/^MRN-\d{4}-\d{6}$/);
    const a = await one("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='patient.register'", [r.id]);
    expect(a).toBeTruthy();
  });

  it("rejects invalid input with a clear message", async () => {
    const ma = await asUser("ma@demo.ris");
    expect((await err(registerPatient(ma, { fullName: "A", gender: "male" }))).code).toBe("VALIDATION");
    expect((await err(registerPatient(ma, { fullName: "Future Baby", gender: "male", dob: "2999-01-01" }))).message).toMatch(/future/);
  });

  it("detects duplicates (same name+DOB, similar name+DOB, same phone) and allows audited override", async () => {
    const fd = await asUser("frontdesk@demo.ris");
    const e1 = await err(registerPatient(fd, { fullName: "anita  SHARMA", dob: "1985-03-14", gender: "female" }));
    expect(e1.code).toBe("POSSIBLE_DUPLICATE");
    expect(e1.candidates!.length).toBeGreaterThanOrEqual(2); // Anita + Anitha Sharma
    const e2 = await err(registerPatient(fd, { fullName: "Anitta Sharmaa", dob: "1985-03-14", gender: "female" }));
    expect(e2.candidates!.some((c) => c.reasons.some((r) => /Similar name/.test(r)))).toBe(true);
    const e3 = await err(registerPatient(fd, { fullName: "Completely Different", gender: "male", phone: "+91 90000 99117" }));
    expect(e3.candidates!.some((c) => c.reasons.includes("Same phone number"))).toBe(true);
    // Override requires a reason
    expect((await err(registerPatient(fd, { fullName: "Anita Sharma", dob: "1985-03-14", gender: "female", confirmNotDuplicate: true }))).code).toBe("VALIDATION");
    const ok = await registerPatient(fd, {
      fullName: "Anita Sharma", dob: "1985-03-14", gender: "female", confirmNotDuplicate: true, duplicateReason: "Different mother's name and address verified with ID card",
    });
    expect(ok.duplicateOverridden).toBe(true);
    expect(await one("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='patient.duplicate_override'", [ok.id])).toBeTruthy();
  });

  it("updates demographics with an audited before/after diff and searches", async () => {
    const ma = await asUser("ma@demo.ris");
    const p = await newPatient(ma);
    const r = await updatePatient(ma, p.id, { phone: "+91 99999 00001", allergies: "Latex" });
    expect(r.changed).toBe(2);
    const a = await one<{ details: { changes: Record<string, { from: unknown; to: unknown }> } }>(
      "SELECT details FROM audit_logs WHERE entity_id=$1 AND action='patient.update'", [p.id]);
    expect(a!.details.changes.allergies.to).toBe("Latex");
    const found = await searchPatients(ma, "99999 00001");
    expect(found.some((x) => x.id === p.id)).toBe(true);
    const hist = await getPatient(ma, p.id);
    expect(hist.audit.length).toBeGreaterThanOrEqual(2);
  });

  it("issues a temporary emergency identity", async () => {
    const ma = await asUser("ma@demo.ris");
    const r = await registerEmergencyPatient(ma, { gender: "female", notes: "Brought by ambulance" });
    expect(r.name).toMatch(/^Unknown Female EMG-\d{4}$/);
    expect((await one<{ is_temporary: boolean }>("SELECT is_temporary FROM patients WHERE id=$1", [r.id]))!.is_temporary).toBe(true);
  });

  it("merge: approver must differ from requester; approval re-points records and never deletes", async () => {
    const fd = await asUser("frontdesk@demo.ris");
    const ma = await asUser("ma@demo.ris");
    const src = await newPatient(ma), tgt = await newPatient(ma);
    const pr = await proc("XR-CHE");
    const o = await createOrder(ma, { patientId: src.id, procedureId: pr.id, referringDoctor: "Dr. X", clinicalIndication: "Cough for 3 weeks" });
    const req = await requestMerge(ma, src.id, tgt.id, "Same person registered twice at two desks");
    const e = await err(approveMerge(ma, req.id));
    expect(e.code).toBe("FORBIDDEN");
    expect(e.message).toMatch(/different person/);
    // Front desk cannot approve at all
    expect((await err(approveMerge(fd, req.id))).code).toBe("FORBIDDEN");
    const admin = await asUser("admin@demo.ris");
    const res = await approveMerge(admin, req.id, "Verified");
    expect(res.moved.radiology_orders).toBe(1);
    const s = await one<{ status: string; merged_into_id: string }>("SELECT status, merged_into_id FROM patients WHERE id=$1", [src.id]);
    expect(s).toEqual({ status: "merged", merged_into_id: tgt.id });
    expect((await one<{ patient_id: string }>("SELECT patient_id FROM radiology_orders WHERE id=$1", [o.id]))!.patient_id).toBe(tgt.id);
    // Rejecting a decided request fails
    expect((await err(rejectMerge(admin, req.id, "too late"))).code).toBe("INVALID_TRANSITION");
  });
});

describe("MA orders", () => {
  it("runs the order lifecycle and rejects invalid transitions", async () => {
    const ma = await asUser("ma@demo.ris");
    const p = await newPatient(ma);
    const pr = await proc("CT-HEAD");
    const o = await createOrder(ma, { patientId: p.id, procedureId: pr.id, referringDoctor: "Dr. Y", clinicalIndication: "Headache, rule out bleed", submitForValidation: false });
    expect(o.status).toBe("NEW");
    expect((await err(requestClarification(ma, o.id, ""))).code).toBe("VALIDATION"); // note mandatory
    await requestClarification(ma, o.id, "Please specify duration of symptoms");
    await submitOrder(ma, o.id);
    await acceptOrder(ma, o.id);
    // ACCEPTED → rejection is not allowed (must cancel)
    expect((await err(rejectOrder(ma, o.id, "duplicate request"))).code).toBe("INVALID_TRANSITION");
    const u = await updateOrder(ma, o.id, { clinicalIndication: "Headache, rule out bleed; on anticoagulants" });
    expect(u.changed).toBe(1);
    await cancelOrder(ma, o.id, "Referrer withdrew request");
    expect((await one<{ status: string }>("SELECT status FROM radiology_orders WHERE id=$1", [o.id]))!.status).toBe("CANCELLED");
    expect((await err(acceptOrder(ma, o.id))).code).toBe("INVALID_TRANSITION");
    expect((await err(updateOrder(ma, o.id, { priority: "URGENT" }))).code).toBe("ORDER_LOCKED");
  });

  it("rejects with mandatory reason, and auto-accepts emergency orders when the bypass setting is on", async () => {
    const ma = await asUser("ma@demo.ris");
    const p = await newPatient(ma);
    const pr = await proc("CT-HEAD");
    const o = await createOrder(ma, { patientId: p.id, procedureId: pr.id, referringDoctor: "Dr. Y", clinicalIndication: "Routine check request" });
    expect(o.status).toBe("PENDING_VALIDATION");
    expect((await err(rejectOrder(ma, o.id, ""))).code).toBe("VALIDATION");
    await rejectOrder(ma, o.id, "Not clinically indicated");
    const em = await createOrder(ma, { patientId: p.id, procedureId: pr.id, referringDoctor: "Dr. ER", clinicalIndication: "Head injury, GCS 12", priority: "EMERGENCY" });
    expect(em.status).toBe("ACCEPTED");
    expect(await one("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='order.emergency_bypass'", [em.id])).toBeTruthy();
  });

  it("radiologist cannot create orders (forbidden)", async () => {
    const rad = await asUser("radiologist@demo.ris");
    const pr = await proc("CT-HEAD");
    const p = (await query<{ id: string }>("SELECT id FROM patients LIMIT 1"))[0];
    expect((await err(createOrder(rad, { patientId: p.id, procedureId: pr.id, referringDoctor: "Dr", clinicalIndication: "Something" }))).code).toBe("FORBIDDEN");
  });
});
