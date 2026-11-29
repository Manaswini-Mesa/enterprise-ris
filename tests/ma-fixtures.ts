import { addDaysStr, addMinutes, localDateStr, zonedInstant } from "@/lib/time";
import type { Actor } from "@/server/core";
import { one, query } from "@/server/db";
import { acceptOrder, createOrder } from "@/server/ma/orders";
import { registerPatient } from "@/server/ma/patients";

/** Shared helpers for MA tests: future dates are far from the seeded bookings (seed books up to today+10). */
export const futureDate = (d = 12) => addDaysStr(localDateStr(), d);

export async function proc(code: string) {
  return (await one<{ id: string; duration_min: number; modality_id: string; requires_prep: boolean }>(
    "SELECT id, duration_min, modality_id, requires_prep FROM procedures WHERE code=$1", [code]))!;
}
export async function room(code: string) {
  return (await one<{ id: string; cleaning_buffer_min: number }>("SELECT id, cleaning_buffer_min FROM rooms WHERE code=$1", [code]))!;
}
export async function equipment(code: string) {
  return (await one<{ id: string; prep_buffer_min: number }>("SELECT id, prep_buffer_min FROM equipment WHERE code=$1", [code]))!;
}

/** A radiologist qualified for `modality`, rostered (scheduled) to cover [s,e] outside break, and free. */
export async function radOnShift(modality: string, s: Date, e: Date, exclude: string[] = []) {
  const rows = await query<{ id: string; full_name: string }>(
    `SELECT p.id, p.full_name FROM practitioners p JOIN doctor_rosters r ON r.practitioner_id=p.id
     WHERE $1 = ANY(p.modalities) AND r.status='scheduled' AND r.start_at <= $2 AND r.end_at >= $3
       AND NOT (r.break_start < $3 AND r.break_end > $2)
       AND NOT EXISTS (SELECT 1 FROM appointment_resources ar WHERE ar.resource_type='radiologist' AND ar.resource_id=p.id AND NOT ar.released AND ar.start_at < $3 AND ar.end_at > $2)
     ORDER BY p.full_name`, [modality, s, e]);
  const r = rows.find((x) => !exclude.includes(x.id));
  if (!r) throw new Error(`no ${modality} radiologist on shift`);
  return r;
}
export async function techOnShift(modality: string, s: Date, e: Date, exclude: string[] = []) {
  const rows = await query<{ id: string; full_name: string }>(
    `SELECT st.id, st.full_name FROM staff st JOIN technician_rosters r ON r.staff_id=st.id
     WHERE $1 = ANY(st.qualifications) AND r.status='scheduled' AND r.start_at <= $2 AND r.end_at >= $3
       AND NOT (r.break_start < $3 AND r.break_end > $2)
       AND NOT EXISTS (SELECT 1 FROM appointment_resources ar WHERE ar.resource_type='technician' AND ar.resource_id=st.id AND NOT ar.released AND ar.start_at < $3 AND ar.end_at > $2)
     ORDER BY st.full_name`, [modality, s, e]);
  const r = rows.find((x) => !exclude.includes(x.id));
  if (!r) throw new Error(`no ${modality} technician on shift`);
  return r;
}

let seq = 0;
/** A fresh patient (unique name/DOB/phone so no duplicate warning). */
export async function newPatient(actor: Actor) {
  seq++;
  const tag = `${Date.now().toString(36)}${seq}`.replace(/\d/g, (d) => "abcdefghij"[Number(d)]);
  return registerPatient(actor, {
    fullName: `Testpatient ${tag} Zq${seq}`, gender: seq % 2 ? "male" : "female",
    dob: `19${String(50 + (seq % 40)).padStart(2, "0")}-0${1 + (seq % 8)}-1${seq % 9}`, phone: `+91 7${String(Date.now() + seq).slice(-9)}`,
  });
}

/** Patient + accepted order for a procedure code. */
export async function acceptedOrder(actor: Actor, code: string, priority = "ROUTINE") {
  const p = await newPatient(actor);
  const pr = await proc(code);
  const o = await createOrder(actor, {
    patientId: p.id, procedureId: pr.id, referringDoctor: "Dr. Test Referrer", clinicalIndication: "Test clinical indication", priority,
  });
  if (o.status !== "ACCEPTED") await acceptOrder(actor, o.id);
  return { patientId: p.id, orderId: o.id, procedureId: pr.id, proc: pr };
}

/** Everything needed to book `code` in `roomCode` at local `time` on `date`. */
export async function slot(code: string, roomCode: string, eqCode: string, date: string, time: string, excludeStaff: string[] = []) {
  const pr = await proc(code);
  const eq = await equipment(eqCode);
  const s = zonedInstant(date, time);
  const e = addMinutes(s, pr.duration_min + eq.prep_buffer_min);
  const rad = await radOnShift(pr.modality_id, s, e, excludeStaff);
  const tech = await techOnShift(pr.modality_id, s, e, excludeStaff);
  return { roomId: (await room(roomCode)).id, equipmentId: eq.id, radiologistId: rad.id, technicianId: tech.id, startAt: s, endAt: e };
}

/** Direct insert of a same-day booking (front-desk tests only; scheduling rules are tested separately). */
export async function insertApptNow(o: { orderId: string; patientId: string; procedureId: string }, roomCode: string, startAt: Date, durMin: number) {
  const r = await room(roomCode);
  const eq = await one<{ id: string }>("SELECT id FROM equipment WHERE room_id=$1 ORDER BY code LIMIT 1", [r.id]);
  const a = await one<{ id: string }>(
    `INSERT INTO appointments (hospital_id, appointment_no, order_id, patient_id, procedure_id, room_id, equipment_id, start_at, end_at, status)
     SELECT hospital_id, 'APT-TEST-' || substr(md5(random()::text),1,8), $1, $2, $3, $4, $5, $6, $7, 'BOOKED' FROM rooms WHERE id=$4 RETURNING id`,
    [o.orderId, o.patientId, o.procedureId, r.id, eq!.id, startAt, addMinutes(startAt, durMin)]);
  await query("UPDATE radiology_orders SET status='SCHEDULED' WHERE id=$1", [o.orderId]);
  return a!.id;
}
