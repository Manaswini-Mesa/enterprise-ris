import "server-only";
import { fmtTime, localDateStr, minutesBetween } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { tx, type Queryable } from "../db";
import { AppError, assertPerm, audit, getSetting, invalid, type Actor } from "../core";
import { completeScan as wfCompleteScan, startScan as wfStartScan, transition } from "../workflow";
import { loadAppointment, optStr, type ApptRow } from "./common";

/** Patient journey on the day: check-in → waiting / preparation → ready → scan → completed. */

async function shiftWarning(c: Queryable, a: ApptRow): Promise<string | null> {
  if (!a.technician_id) return "No technician is assigned to this appointment.";
  const sh = await c.one<{ end_at: Date }>(
    `SELECT end_at FROM technician_rosters WHERE ((staff_id=$1 AND status='scheduled') OR (replacement_staff_id=$1 AND status IN ('leave','sick')))
     AND start_at <= $2 AND end_at > $2 ORDER BY end_at DESC LIMIT 1`, [a.technician_id, new Date(Math.max(+a.start_at, Date.now()))]);
  if (!sh) return "The assigned technician is not on shift now. Reassign a technician before scanning.";
  const expectedEnd = new Date(Math.max(+a.end_at, Date.now() + (+a.end_at - +a.start_at)));
  if (+sh.end_at < +expectedEnd) return `The assigned technician's shift ends at ${fmtTime(sh.end_at)}, before this scan is expected to finish. Arrange a handover.`;
  return null;
}

export async function checkIn(actor: Actor, appointmentId: string, input: { identityVerified: boolean; safetyScreening: boolean; notes?: string | null }) {
  assertPerm(actor, "checkin.write");
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    const p = await c.one<{ is_temporary: boolean; full_name: string }>("SELECT is_temporary, full_name FROM patients WHERE id=$1", [a.patient_id]);
    if (localDateStr(a.start_at) !== localDateStr()) {
      throw invalid(`${a.appointment_no} is booked for ${localDateStr(a.start_at)}. Patients can only be checked in on the day of the appointment; reschedule if needed.`);
    }
    if (!input.identityVerified && !p?.is_temporary) {
      throw invalid("Confirm the patient's identity with two identifiers (name + DOB or MRN) before check-in.");
    }
    const late = Math.max(0, minutesBetween(a.start_at, new Date()) ?? 0);
    await transition(c, actor, "appointment", a.id, "CHECKED_IN", { details: { minutesLate: late } });
    await c.query(
      `INSERT INTO patient_checkins (appointment_id, checked_in_by, minutes_late, identity_verified, safety_screening_complete, notes)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [a.id, actor.userId || null, late, !!input.identityVerified, !!input.safetyScreening, optStr(input.notes)]);
    const warnings: string[] = [];
    const threshold = await getSetting<number>(c, actor.hospitalId, "scheduling.late_threshold_min", 15);
    if (late > threshold) warnings.push(`Patient arrived ${late} min late (threshold ${threshold} min). Check whether the slot still fits before scanning.`);
    if (!input.safetyScreening) warnings.push("Safety screening is not complete; complete it before the scan.");
    if (p?.is_temporary) warnings.push("Temporary (emergency) identity: reconcile with the real record when identity is established.");
    const sw = await shiftWarning(c, a);
    if (sw) warnings.push(sw);
    if (warnings.length) await audit(c, actor, "appointment.checkin_warning", "appointment", a.id, `Check-in warnings for ${a.appointment_no}`, { warnings });
    return { id: a.id, minutesLate: late, warnings, message: warnings.length ? `Checked in. ${warnings.join(" ")}` : "Patient checked in." };
  });
}

/** Move the patient between waiting / preparation / ready. */
export async function moveTo(actor: Actor, appointmentId: string, to: "WAITING" | "IN_PREPARATION" | "READY_FOR_SCAN") {
  assertPerm(actor, "checkin.write");
  if (!["WAITING", "IN_PREPARATION", "READY_FOR_SCAN"].includes(to)) throw invalid("Unsupported step.");
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    if (to === "READY_FOR_SCAN") {
      const pr = await c.one<{ requires_prep: boolean }>("SELECT requires_prep FROM procedures WHERE id=$1", [a.procedure_id]);
      if (pr?.requires_prep && !a.prep_confirmed) {
        throw new AppError("PREP_INCOMPLETE", "This exam requires preparation. Confirm preparation before marking the patient ready for scan.", 409);
      }
    }
    await transition(c, actor, "appointment", a.id, to);
    return { id: a.id };
  });
}

export async function confirmPrep(actor: Actor, appointmentId: string, note?: string | null) {
  assertPerm(actor, "checkin.write");
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    if (!["CHECKED_IN", "WAITING", "IN_PREPARATION", "READY_FOR_SCAN"].includes(a.status)) {
      throw new AppError("INVALID_STATE", `Preparation can be confirmed only after check-in (currently “${label(a.status)}”).`, 409);
    }
    if (a.prep_confirmed) return { id: a.id };
    await c.query("UPDATE appointments SET prep_confirmed=true, updated_at=now() WHERE id=$1", [a.id]);
    await audit(c, actor, "appointment.prep_confirmed", "appointment", a.id, `Preparation confirmed for ${a.appointment_no}`, { note: optStr(note) });
    return { id: a.id };
  });
}

export async function startScan(actor: Actor, appointmentId: string) {
  assertPerm(actor, "study.perform");
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    const warning = await shiftWarning(c, a);
    const studyId = await wfStartScan(c, actor, a.id);
    if (warning) await audit(c, actor, "appointment.shift_warning", "appointment", a.id, warning, {});
    return { studyId, warnings: warning ? [warning] : [], message: warning ? `Scan started. Warning: ${warning}` : "Scan started; study created." };
  });
}

export async function completeScan(actor: Actor, appointmentId: string, opts: { imagesReceived: boolean; seriesCount?: number }) {
  assertPerm(actor, "study.perform");
  return tx(async (c) => {
    const studyId = await wfCompleteScan(c, actor, appointmentId, { imagesReceived: opts.imagesReceived, seriesCount: opts.seriesCount });
    return {
      studyId,
      message: opts.imagesReceived
        ? "Scan completed; images registered (demonstration metadata) and a reporting task was created."
        : "Scan completed. Images are marked as not received; the study waits for image reconciliation before reporting.",
    };
  });
}

/** Today's board (front desk / technicians). */
export async function todayBoard(actor: Actor, opts: { roomId?: string; date?: string } = {}) {
  assertPerm(actor, "schedule.read");
  const date = opts.date ?? localDateStr();
  return tx((c) => c.query<{
    id: string; appointment_no: string; status: string; start_at: Date; end_at: Date; prep_confirmed: boolean; needs_review: boolean; review_note: string | null;
    patient_id: string; patient: string; mrn: string; is_temporary: boolean; procedure: string; modality_id: string; requires_prep: boolean;
    room_id: string; room: string; priority: string; radiologist: string | null; technician: string | null; checked_in_at: Date | null; minutes_late: number | null;
    study_id: string | null; images_status: string | null; order_id: string;
  }>(
    `SELECT a.id, a.appointment_no, a.status, a.start_at, a.end_at, a.prep_confirmed, a.needs_review, a.review_note,
       p.id patient_id, p.full_name patient, p.mrn, p.is_temporary, pr.name procedure, pr.modality_id, pr.requires_prep,
       r.id room_id, r.code room, o.priority, d.full_name radiologist, t.full_name technician, ci.checked_in_at, ci.minutes_late,
       s.id study_id, s.images_status, a.order_id
     FROM appointments a JOIN patients p ON p.id=a.patient_id JOIN procedures pr ON pr.id=a.procedure_id JOIN rooms r ON r.id=a.room_id
     JOIN radiology_orders o ON o.id=a.order_id LEFT JOIN practitioners d ON d.id=a.radiologist_id LEFT JOIN staff t ON t.id=a.technician_id
     LEFT JOIN patient_checkins ci ON ci.appointment_id=a.id LEFT JOIN studies s ON s.appointment_id=a.id
     WHERE a.hospital_id=$1 AND (a.start_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date ${opts.roomId ? "AND a.room_id=$3" : ""}
       AND a.status <> 'RESCHEDULED'
     ORDER BY a.start_at`, opts.roomId ? [actor.hospitalId, date, opts.roomId] : [actor.hospitalId, date]));
}

