import { afterAll, describe, expect, it } from "vitest";
import { addDaysStr, addMinutes, localDateStr, zonedInstant } from "@/lib/time";
import { closeDb, one, query } from "@/server/db";
import { bookAppointment, cancelAppointment, checkConflicts, rescheduleAppointment, suggestSlots } from "@/server/ma/scheduling";
import { cancelOrder } from "@/server/ma/orders";
import { addBlock } from "@/server/ma/resources";
import { assignReplacement, markAbsence } from "@/server/ma/rosters";
import { maKpis, needsAttention, roomStatus } from "@/server/ma/dashboard";
import { asUser } from "./helpers";
import { acceptedOrder, equipment, futureDate, proc, room, slot } from "./ma-fixtures";

type Err = { code: string; message: string; conflicts?: { code: string; overridable: boolean }[] };
const err = async (p: Promise<unknown>): Promise<Err> => {
  try { await p; } catch (e) { return e as Err; }
  throw new Error("expected failure");
};
const codes = (e: Err) => (e.conflicts ?? []).map((c) => c.code);

afterAll(closeDb);

describe("MA scheduling", () => {
  const D = futureDate(12);

  it("books an accepted order: appointment + resource ledger + order SCHEDULED + notifications + audit", async () => {
    const ma = await asUser("ma@demo.ris");
    const o = await acceptedOrder(ma, "MR-BRN");
    const s = await slot("MR-BRN", "MRI-1", "MR1", D, "10:00");
    const r = await bookAppointment(ma, { orderId: o.orderId, ...s });
    const a = await one<{ status: string; end_at: Date }>("SELECT status, end_at FROM appointments WHERE id=$1", [r.id]);
    expect(a!.status).toBe("BOOKED");
    expect(+a!.end_at).toBe(+s.endAt); // duration + equipment prep buffer
    const res = await query<{ resource_type: string; end_at: Date }>("SELECT resource_type, end_at FROM appointment_resources WHERE appointment_id=$1 AND NOT released", [r.id]);
    expect(res.map((x) => x.resource_type).sort()).toEqual(["equipment", "patient", "radiologist", "room", "technician"]);
    const roomRow = res.find((x) => x.resource_type === "room")!;
    expect(+roomRow.end_at).toBe(+addMinutes(s.endAt, (await room("MRI-1")).cleaning_buffer_min));
    expect((await one<{ status: string }>("SELECT status FROM radiology_orders WHERE id=$1", [o.orderId]))!.status).toBe("SCHEDULED");
    expect(await one("SELECT 1 FROM notifications WHERE entity_id=$1", [r.id])).toBeTruthy();
    expect(await one("SELECT 1 FROM audit_logs WHERE entity_id=$1 AND action='appointment.book'", [r.id])).toBeTruthy();
    // Booking the same order twice is refused
    expect((await err(bookAppointment(ma, { orderId: o.orderId, ...s }))).code).toBe("ORDER_NOT_READY");
  });

  it("rejects double-booking the same room (incl. cleaning buffer)", async () => {
    const ma = await asUser("ma@demo.ris");
    const o = await acceptedOrder(ma, "MR-KNE");
    const start = zonedInstant(D, "10:40"); // first booking ends 10:35 + 15 min cleaning
    const e = await err(bookAppointment(ma, { orderId: o.orderId, roomId: (await room("MRI-1")).id, equipmentId: (await equipment("MR1")).id, startAt: start }));
    expect(e.code).toBe("SCHEDULING_CONFLICT");
    expect(codes(e)).toContain("ROOM_DOUBLE_BOOKED");
    expect(e.conflicts!.find((c) => c.code === "ROOM_DOUBLE_BOOKED")!.overridable).toBe(false);
  });

  it("rejects an MRI exam in a CT room", async () => {
    const ma = await asUser("ma@demo.ris");
    const o = await acceptedOrder(ma, "MR-BRN");
    const e = await err(bookAppointment(ma, { orderId: o.orderId, roomId: (await room("CT-1")).id, startAt: zonedInstant(D, "11:00") }));
    expect(codes(e)).toContain("MODALITY_MISMATCH");
    expect(e.conflicts!.find((c) => c.code === "MODALITY_MISMATCH")!.overridable).toBe(false);
  });

  it("rejects a radiologist on leave and one marked sick (with replacement cover working)", async () => {
    const ma = await asUser("ma@demo.ris");
    const divya = (await one<{ id: string }>("SELECT id FROM practitioners WHERE full_name='Dr. Divya Ramesh'"))!;
    const pr = await proc("US-THY");
    const c1 = await checkConflicts({ query, one }, ma.hospitalId, {
      patientId: (await acceptedOrder(ma, "US-THY")).patientId, procedureId: pr.id, roomId: (await room("US-1")).id,
      radiologistId: divya.id, startAt: zonedInstant(addDaysStr(localDateStr(), 2), "10:00"), priority: "ROUTINE",
    });
    expect(c1.some((c) => c.code === "RAD_ABSENT" && !c.overridable)).toBe(true);

    // Mark a rostered radiologist sick on D, then booking with them is rejected; a replacement can cover.
    const s = await slot("CT-HEAD", "CT-1", "CT1", D, "15:00");
    const roster = (await one<{ id: string }>(
      "SELECT id FROM doctor_rosters WHERE practitioner_id=$1 AND status='scheduled' AND start_at <= $2 AND end_at >= $3", [s.radiologistId, s.startAt, s.endAt]))!;
    const ab = await markAbsence(ma, "doctor", roster.id, "sick", "Fever");
    expect(Array.isArray(ab.affected)).toBe(true);
    const o = await acceptedOrder(ma, "CT-HEAD");
    const e = await err(bookAppointment(ma, { orderId: o.orderId, ...s }));
    expect(codes(e)).toContain("RAD_ABSENT");
    const cover = await one<{ id: string }>(
      `SELECT p.id FROM practitioners p WHERE 'CT' = ANY(p.modalities) AND p.id<>$1 AND NOT EXISTS (
         SELECT 1 FROM doctor_rosters r WHERE r.practitioner_id=p.id AND r.status IN ('leave','sick') AND r.start_at < $3 AND r.end_at > $2)
       AND NOT EXISTS (SELECT 1 FROM appointment_resources ar WHERE ar.resource_type='radiologist' AND ar.resource_id=p.id AND NOT ar.released AND ar.start_at < $3 AND ar.end_at > $2)
       LIMIT 1`, [s.radiologistId, s.startAt, s.endAt]);
    await assignReplacement(ma, "doctor", roster.id, cover!.id, "Cover arranged");
    const ok = await bookAppointment(ma, { orderId: o.orderId, ...s, radiologistId: cover!.id }, "Replacement on break-free cover");
    expect(ok.id).toBeTruthy();
  });

  it("rejects a technician outside their shift", async () => {
    const ma = await asUser("ma@demo.ris");
    const o = await acceptedOrder(ma, "XR-CHE");
    const start = zonedInstant(D, "23:00");
    const tech = (await one<{ id: string }>(
      `SELECT st.id FROM staff st WHERE 'XR' = ANY(st.qualifications) AND NOT EXISTS (
        SELECT 1 FROM technician_rosters r WHERE r.staff_id=st.id AND r.status='scheduled' AND r.start_at <= $1 AND r.end_at >= $2) LIMIT 1`,
      [start, addMinutes(start, 20)]))!;
    const e = await err(bookAppointment(ma, { orderId: o.orderId, roomId: (await room("XR-1")).id, equipmentId: (await equipment("XR1")).id, technicianId: tech.id, startAt: start }));
    expect(codes(e)).toContain("TECH_OFF_SHIFT");
  });

  it("rejects bookings overlapping maintenance; adding a block lists affected bookings", async () => {
    const ma = await asUser("ma@demo.ris");
    const D2 = futureDate(11);
    const s = await slot("MR-BRN", "MRI-2", "MR2", D2, "09:00");
    const o1 = await acceptedOrder(ma, "MR-BRN");
    const b1 = await bookAppointment(ma, { orderId: o1.orderId, ...s });
    const blk = await addBlock(ma, { equipmentId: s.equipmentId, kind: "maintenance", startAt: zonedInstant(D2, "08:30"), endAt: zonedInstant(D2, "12:00"), reason: "Coil replacement" });
    expect(blk.affected.map((a) => a.id)).toContain(b1.id);
    expect((await one<{ needs_review: boolean }>("SELECT needs_review FROM appointments WHERE id=$1", [b1.id]))!.needs_review).toBe(true);
    const o2 = await acceptedOrder(ma, "MR-KNE");
    const e = await err(bookAppointment(ma, { orderId: o2.orderId, roomId: s.roomId, equipmentId: s.equipmentId, startAt: zonedInstant(D2, "11:00") }));
    expect(codes(e)).toContain("RESOURCE_BLOCKED");
    const items = await needsAttention(ma);
    expect(items.some((i) => i.href === `/ma/appointments/${b1.id}`)).toBe(true);
  });

  it("overridable conflicts need schedule.override + justification (audited); FRONT_DESK cannot override", async () => {
    const ma = await asUser("ma@demo.ris");
    const fd = await asUser("frontdesk@demo.ris");
    const D3 = futureDate(13);
    const pr = await proc("CT-HEAD");
    const eq = await equipment("CT1");
    const s = zonedInstant(D3, "13:00"), e = addMinutes(s, pr.duration_min + eq.prep_buffer_min);
    // Radiologist whose break is 13:00–13:30 (day shift) → RAD_BREAK (overridable)
    const rad = (await one<{ id: string }>(
      `SELECT p.id FROM practitioners p JOIN doctor_rosters r ON r.practitioner_id=p.id WHERE 'CT' = ANY(p.modalities) AND r.status='scheduled'
       AND r.start_at <= $1 AND r.end_at >= $2 AND r.break_start < $2 AND r.break_end > $1 LIMIT 1`, [s, e]))!;
    const { techOnShift } = await import("./ma-fixtures");
    const tech = await techOnShift("CT", s, e);
    const input = { roomId: (await room("CT-1")).id, equipmentId: eq.id, radiologistId: rad.id, technicianId: tech.id, startAt: s };
    const o = await acceptedOrder(ma, "CT-HEAD");
    const e1 = await err(bookAppointment(ma, { orderId: o.orderId, ...input }));
    expect(e1.code).toBe("SCHEDULING_CONFLICT");
    expect(e1.conflicts!.every((c) => c.overridable)).toBe(true);
    expect(codes(e1)).toContain("RAD_BREAK");
    const e2 = await err(bookAppointment(fd, { orderId: o.orderId, ...input }, "Patient travelling from far away"));
    expect(e2.message).toMatch(/Medical Administrator/);
    const ok = await bookAppointment(ma, { orderId: o.orderId, ...input }, "Radiologist agreed to shift break by 30 minutes");
    expect(ok.overridden).toBe(true);
    const a = await one<{ details: { overrideReason: string } }>("SELECT details FROM audit_logs WHERE entity_id=$1 AND action='appointment.book.override'", [ok.id]);
    expect(a!.details.overrideReason).toMatch(/shift break/);
    expect((await one<{ override_reason: string }>("SELECT override_reason FROM appointments WHERE id=$1", [ok.id]))!.override_reason).toMatch(/shift break/);
  });

  it("radiologists cannot book (forbidden)", async () => {
    const rad = await asUser("radiologist@demo.ris");
    const e = await err(bookAppointment(rad, { orderId: "00000000-0000-0000-0000-000000000000", roomId: "x", startAt: new Date() }));
    expect(e.code).toBe("FORBIDDEN");
  });

  it("reschedule keeps history and releases the old resources", async () => {
    const ma = await asUser("ma@demo.ris");
    const D4 = futureDate(11);
    const s = await slot("XR-CHE", "XR-1", "XR1", D4, "10:00");
    const o = await acceptedOrder(ma, "XR-CHE");
    const a1 = await bookAppointment(ma, { orderId: o.orderId, ...s });
    const s2 = await slot("XR-CHE", "XR-1", "XR1", D4, "14:00");
    const a2 = await rescheduleAppointment(ma, a1.id, { ...s2, reason: "Patient requested afternoon" });
    const old = await one<{ status: string }>("SELECT status FROM appointments WHERE id=$1", [a1.id]);
    expect(old!.status).toBe("RESCHEDULED");
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM appointment_resources WHERE appointment_id=$1 AND NOT released", [a1.id]))!.n).toBe(0);
    expect((await one<{ rescheduled_from_id: string }>("SELECT rescheduled_from_id FROM appointments WHERE id=$1", [a2.id]))!.rescheduled_from_id).toBe(a1.id);
    expect((await one<{ status: string }>("SELECT status FROM radiology_orders WHERE id=$1", [o.orderId]))!.status).toBe("SCHEDULED");
    // Cancel with rebook → order back to ACCEPTED
    await cancelAppointment(ma, a2.id, "Patient unwell", "rebook");
    expect((await one<{ status: string }>("SELECT status FROM radiology_orders WHERE id=$1", [o.orderId]))!.status).toBe("ACCEPTED");
  });

  it("cancelling an order with an appointment cancels both and releases resources", async () => {
    const ma = await asUser("ma@demo.ris");
    const D5 = futureDate(13);
    const s = await slot("XR-KNE", "XR-1", "XR1", D5, "09:00");
    const o = await acceptedOrder(ma, "XR-KNE");
    const a = await bookAppointment(ma, { orderId: o.orderId, ...s });
    const r = await cancelOrder(ma, o.orderId, "Referrer cancelled the request");
    expect(r.appointmentCancelled).toBe(a.appointmentNo);
    expect((await one<{ status: string }>("SELECT status FROM appointments WHERE id=$1", [a.id]))!.status).toBe("CANCELLED");
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM appointment_resources WHERE appointment_id=$1 AND NOT released", [a.id]))!.n).toBe(0);
  });

  it("suggests conflict-free slots that can be booked", async () => {
    const ma = await asUser("ma@demo.ris");
    const o = await acceptedOrder(ma, "CT-HRCT");
    const sug = await suggestSlots(ma, { procedureId: o.procedureId, date: futureDate(13), patientId: o.patientId, limit: 5 });
    expect(sug.slots.length).toBeGreaterThan(0);
    const first = sug.slots[0];
    const r = await bookAppointment(ma, { orderId: o.orderId, ...first });
    expect(r.overridden).toBe(false);
  });

  it("emergency booking bumps a routine booking only with justification", async () => {
    const ma = await asUser("ma@demo.ris");
    const D6 = futureDate(12);
    const s = await slot("CT-PNS", "CT-1", "CT1", D6, "09:00");
    const routine = await acceptedOrder(ma, "CT-PNS");
    const r1 = await bookAppointment(ma, { orderId: routine.orderId, ...s });
    const em = await acceptedOrder(ma, "CT-HEAD", "EMERGENCY");
    // Same room and scanner; staff left for the duty team to assign (CT staff are already on the routine case).
    const s2 = { roomId: s.roomId, equipmentId: s.equipmentId, startAt: zonedInstant(D6, "09:05") };
    const e = await err(bookAppointment(ma, { orderId: em.orderId, ...s2 }));
    expect(codes(e)).toContain("ROOM_BUMP");
    const ok = await bookAppointment(ma, { orderId: em.orderId, ...s2 }, "Suspected stroke, thrombolysis window");
    expect(ok.bumped).toContain(r1.appointmentNo);
    const b = await one<{ status: string; needs_review: boolean }>("SELECT status, needs_review FROM appointments WHERE id=$1", [r1.id]);
    expect(b).toEqual({ status: "ON_HOLD", needs_review: true });
  });

  it("computes dashboard KPIs and room status live", async () => {
    const ma = await asUser("ma@demo.ris");
    const k = await maKpis(ma);
    const n = (await one<{ n: number }>(
      "SELECT count(*)::int n FROM appointments WHERE status<>'RESCHEDULED' AND (start_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date", [localDateStr()]))!.n;
    expect(k.appts.total).toBe(n);
    expect(k.rooms.total).toBe(6);
    const rs = await roomStatus(ma);
    expect(rs.find((r) => r.code === "PET-1")!.maintenance_status).toBe("down");
  });
});
