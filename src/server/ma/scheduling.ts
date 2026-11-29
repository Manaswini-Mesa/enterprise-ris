import "server-only";
import { canTransition, label } from "@/lib/workflow-states";
import { addMinutes, fmtDateTime, fmtTime, localDateStr, zonedInstant } from "@/lib/time";
import { tx, type Queryable } from "../db";
import {
  AppError, assertPerm, audit, can, getSetting, invalid, nextNo, notFound, type Actor, type Conflict,
} from "../core";
import { transition } from "../workflow";
import {
  LIVE_APPT_SQL, PRE_ARRIVAL, hhmm, loadAppointment, notifyAppointmentStaff, optStr, parseInstant, releaseResources, reqStr, toMin,
  type ApptRow,
} from "./common";

/**
 * Scheduling engine: conflict detection, transactional booking with advisory locks,
 * reschedule / cancel / no-show / hold, slot suggestions and emergency bumping.
 */

export type MaConflict = Conflict & { appointmentId?: string };

export type ConflictInput = {
  patientId: string;
  procedureId: string;
  roomId: string;
  equipmentId?: string | null;
  radiologistId?: string | null;
  technicianId?: string | null;
  startAt: Date;
  priority: string;
  excludeAppointmentId?: string | null;
  prepNote?: string | null;
};

type Proc = { id: string; code: string; name: string; modality_id: string; duration_min: number; requires_prep: boolean; is_active: boolean };
type Room = {
  id: string; code: string; name: string; modality_id: string; open_time: string; close_time: string; cleaning_buffer_min: number;
  maintenance_status: string; is_active: boolean; emergency_available: boolean;
};
type Equip = { id: string; room_id: string; code: string; name: string; modality_id: string; status: string; prep_buffer_min: number; cleaning_buffer_min: number };

export type Evaluation = {
  conflicts: MaConflict[];
  endAt: Date;
  /** end incl. cleaning buffer, used for the room/equipment ledger rows */
  roomEndAt: Date;
  equipEndAt: Date;
  equipmentId: string | null;
  procedure: Proc;
  room: Room | null;
  bumpable: string[];
};

const is24h = (r: Room) => r.open_time.startsWith("00:00") && r.close_time.startsWith("23:59");

/** Full evaluation (conflicts + computed interval + resolved equipment). */
export async function evaluateBooking(c: Queryable, hospitalId: string, input: ConflictInput): Promise<Evaluation> {
  const conflicts: MaConflict[] = [];
  const hard = (code: string, message: string, extra: Partial<MaConflict> = {}) => conflicts.push({ code, message, overridable: false, ...extra });
  const soft = (code: string, message: string, extra: Partial<MaConflict> = {}) => conflicts.push({ code, message, overridable: true, ...extra });
  const emergency = input.priority === "EMERGENCY";
  const exclude = input.excludeAppointmentId ?? "00000000-0000-0000-0000-000000000000";

  const proc = await c.one<Proc>("SELECT * FROM procedures WHERE id=$1 AND hospital_id=$2", [input.procedureId, hospitalId]);
  if (!proc) throw notFound("Procedure");
  if (!proc.is_active) hard("PROCEDURE_INACTIVE", `${proc.name} is no longer offered.`);

  const room = await c.one<Room>("SELECT * FROM rooms WHERE id=$1 AND hospital_id=$2", [input.roomId, hospitalId]);
  const start = input.startAt;
  let eq: Equip | null = null;
  if (!room) {
    hard("ROOM_NOT_FOUND", "Selected room does not exist.");
  } else {
    if (!room.is_active) hard("ROOM_INACTIVE", `${room.name} is not active.`);
    if (room.maintenance_status !== "operational") {
      hard("ROOM_UNAVAILABLE", `${room.name} is marked “${room.maintenance_status}” and cannot take bookings.`);
    }
    if (input.equipmentId) {
      eq = await c.one<Equip>("SELECT * FROM equipment WHERE id=$1 AND hospital_id=$2", [input.equipmentId, hospitalId]);
      if (!eq) hard("EQUIPMENT_NOT_FOUND", "Selected equipment does not exist.");
      else if (eq.room_id !== room.id) hard("EQUIPMENT_NOT_IN_ROOM", `${eq.name} is not installed in ${room.name}.`);
    } else {
      const all = await c.query<Equip>("SELECT * FROM equipment WHERE room_id=$1 AND modality_id=$2 ORDER BY (status='operational') DESC, code",
        [room.id, proc.modality_id]);
      eq = all[0] ?? null;
    }
    if (!eq || eq.modality_id !== proc.modality_id) {
      hard("MODALITY_MISMATCH",
        `${proc.name} is a ${proc.modality_id} exam and cannot be performed in ${room.name} (${eq ? `${eq.name} is ${eq.modality_id}` : `no ${proc.modality_id} equipment`}).`);
    } else if (eq.status !== "operational") {
      hard("EQUIPMENT_UNAVAILABLE", `${eq.name} is marked “${eq.status}”.`);
    }
  }
  const endAt = addMinutes(start, proc.duration_min + (eq?.prep_buffer_min ?? 0));
  const roomEndAt = addMinutes(endAt, room?.cleaning_buffer_min ?? 0);
  const equipEndAt = addMinutes(endAt, eq?.cleaning_buffer_min ?? room?.cleaning_buffer_min ?? 0);
  const date = localDateStr(start);
  const today = localDateStr(new Date());
  const span = `${fmtTime(start)}–${fmtTime(endAt)}`;
  const bumpable: string[] = [];

  if (+start < Date.now() - 15 * 60_000) hard("PAST_START", `The start time ${fmtDateTime(start)} is in the past.`);

  if (room) {
    // Operating hours
    if (!is24h(room)) {
      const sameDay = localDateStr(endAt) === date;
      const s = toMin(hhmm(start)), e = toMin(hhmm(endAt));
      if (!sameDay || s < toMin(room.open_time) || e > toMin(room.close_time)) {
        soft("OUTSIDE_HOURS", `${room.name} operates ${room.open_time.slice(0, 5)}–${room.close_time.slice(0, 5)}; ${span} falls outside operating hours.`);
      }
    }
    const hol = await c.one<{ name: string }>("SELECT name FROM holidays WHERE hospital_id=$1 AND holiday_date=$2", [hospitalId, date]);
    if (hol) soft("HOLIDAY", `${date} is a hospital holiday (${hol.name}).`);

    // Resource blocks
    const blocks = await c.query<{ kind: string; reason: string; start_at: Date; end_at: Date }>(
      `SELECT kind, reason, start_at, end_at FROM equipment_maintenance
       WHERE hospital_id=$1 AND status='active' AND (room_id=$2 OR equipment_id=$3) AND start_at < $5 AND end_at > $4`,
      [hospitalId, room.id, eq?.id ?? null, start, roomEndAt]);
    for (const b of blocks) {
      const msg = `${label(b.kind)} block ${fmtDateTime(b.start_at)}–${fmtTime(b.end_at)} on ${eq && b.kind !== "infection_control" ? eq.name : room.name}: ${b.reason}`;
      if (b.kind === "emergency_hold") {
        if (emergency) soft("EMERGENCY_HOLD", `${msg} (reserved slot; emergency may use it with justification)`);
        else hard("EMERGENCY_HOLD", `${msg} (reserved for emergencies)`);
      } else hard("RESOURCE_BLOCKED", msg);
    }

    // Room / equipment overlap (ledger includes cleaning buffer)
    const clashes = await c.query<{ id: string; appointment_no: string; status: string; priority: string; start_at: Date; end_at: Date; resource_type: string }>(
      `SELECT DISTINCT a.id, a.appointment_no, a.status, o.priority, a.start_at, a.end_at, ar.resource_type
       FROM appointment_resources ar JOIN appointments a ON a.id=ar.appointment_id JOIN radiology_orders o ON o.id=a.order_id
       WHERE NOT ar.released AND a.id<>$5 AND
         ((ar.resource_type='room' AND ar.resource_id=$1) OR (ar.resource_type='equipment' AND ar.resource_id=$2))
         AND ar.start_at < $4 AND ar.end_at > $3`,
      [room.id, eq?.id ?? "00000000-0000-0000-0000-000000000000", start, roomEndAt, exclude]);
    const seen = new Set<string>();
    for (const x of clashes) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      const msg = `${room.name} is already booked ${fmtTime(x.start_at)}–${fmtTime(x.end_at)} (${x.appointment_no}, ${label(x.status)}) incl. ${room.cleaning_buffer_min} min cleaning buffer.`;
      if (emergency && x.priority !== "EMERGENCY" && PRE_ARRIVAL.includes(x.status) && x.status !== "ON_HOLD") {
        soft("ROOM_BUMP", `${msg} Emergency booking will bump ${x.appointment_no} (patient flagged for rebooking).`, { appointmentId: x.id });
        bumpable.push(x.id);
      } else hard("ROOM_DOUBLE_BOOKED", msg, { appointmentId: x.id });
    }
  }

  // Radiologist
  if (input.radiologistId) {
    const p = await c.one<{ id: string; full_name: string; modalities: string[]; availability_status: string; max_daily_workload: number }>(
      "SELECT id, full_name, modalities, availability_status, max_daily_workload FROM practitioners WHERE id=$1 AND hospital_id=$2",
      [input.radiologistId, hospitalId]);
    if (!p) hard("RAD_NOT_FOUND", "Selected radiologist does not exist.");
    else {
      await staffChecks(c, {
        kind: "radiologist", name: p.full_name, id: p.id, quals: p.modalities, modality: proc.modality_id, availability: p.availability_status,
        start, end: endAt, date, today, exclude, hard, soft, span,
      });
      const load = await c.one<{ n: number }>(
        `SELECT count(*)::int n FROM appointments WHERE radiologist_id=$1 AND id<>$3 AND status IN ${LIVE_APPT_SQL}
         AND (start_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date`, [p.id, date, exclude]);
      if ((load?.n ?? 0) >= p.max_daily_workload) {
        soft("RAD_WORKLOAD", `${p.full_name} already has ${load!.n} bookings on ${date} (daily maximum ${p.max_daily_workload}).`);
      }
    }
  }
  // Technician
  if (input.technicianId) {
    const s = await c.one<{ id: string; full_name: string; qualifications: string[]; availability_status: string; kind: string }>(
      "SELECT id, full_name, qualifications, availability_status, kind FROM staff WHERE id=$1 AND hospital_id=$2",
      [input.technicianId, hospitalId]);
    if (!s || s.kind !== "technician") hard("TECH_NOT_FOUND", "Selected technician does not exist.");
    else {
      await staffChecks(c, {
        kind: "technician", name: s.full_name, id: s.id, quals: s.qualifications, modality: proc.modality_id, availability: s.availability_status,
        start, end: endAt, date, today, exclude, hard, soft, span,
      });
    }
  }

  // Patient
  const pat = await c.one<{ full_name: string; status: string }>("SELECT full_name, status FROM patients WHERE id=$1 AND hospital_id=$2",
    [input.patientId, hospitalId]);
  if (!pat) hard("PATIENT_NOT_FOUND", "Patient not found.");
  else {
    if (pat.status !== "active") hard("PATIENT_INACTIVE", `Patient record is ${pat.status}; book against the surviving record.`);
    const pc = await c.one<{ appointment_no: string; start_at: Date; end_at: Date }>(
      `SELECT a.appointment_no, a.start_at, a.end_at FROM appointment_resources ar JOIN appointments a ON a.id=ar.appointment_id
       WHERE NOT ar.released AND ar.resource_type='patient' AND ar.resource_id=$1 AND a.id<>$4 AND ar.start_at < $3 AND ar.end_at > $2 LIMIT 1`,
      [input.patientId, start, endAt, exclude]);
    if (pc) hard("PATIENT_DOUBLE_BOOKED", `${pat.full_name} already has ${pc.appointment_no} at ${fmtTime(pc.start_at)}–${fmtTime(pc.end_at)}.`);
  }

  // Preparation notice
  if (proc.requires_prep && +start - Date.now() < 24 * 3600_000 && !optStr(input.prepNote)) {
    soft("PREP_NOTICE", `${proc.name} requires patient preparation and starts in under 24 hours. Add a preparation note confirming the patient has been instructed.`);
  }

  return { conflicts, endAt, roomEndAt, equipEndAt, equipmentId: eq?.id ?? null, procedure: proc, room, bumpable };
}

async function staffChecks(c: Queryable, o: {
  kind: "radiologist" | "technician"; name: string; id: string; quals: string[]; modality: string; availability: string;
  start: Date; end: Date; date: string; today: string; exclude: string; span: string;
  hard: (code: string, m: string) => void; soft: (code: string, m: string) => void;
}) {
  const P = o.kind === "radiologist" ? "RAD" : "TECH";
  const table = o.kind === "radiologist" ? "doctor_rosters" : "technician_rosters";
  const col = o.kind === "radiologist" ? "practitioner_id" : "staff_id";
  const repl = o.kind === "radiologist" ? "replacement_practitioner_id" : "replacement_staff_id";
  if (!o.quals.includes(o.modality)) o.hard(`${P}_NOT_QUALIFIED`, `${o.name} is not credentialed for ${o.modality}.`);
  if (o.date === o.today && o.availability !== "available") {
    o.hard(`${P}_UNAVAILABLE`, `${o.name} is currently ${label(o.availability).toLowerCase()}.`);
  }
  // A shift counts if it is the person's own scheduled shift, or a leave/sick shift they are covering as replacement.
  const shift = await c.one<{ start_at: Date; end_at: Date; break_start: Date | null; break_end: Date | null }>(
    `SELECT start_at, end_at, break_start, break_end FROM ${table}
     WHERE ((${col}=$1 AND status='scheduled') OR (${repl}=$1 AND status IN ('leave','sick'))) AND start_at <= $2 AND end_at >= $3
     ORDER BY start_at LIMIT 1`, [o.id, o.start, o.end]);
  if (!shift) {
    const absent = await c.one<{ status: string }>(
      `SELECT status FROM ${table} WHERE ${col}=$1 AND status IN ('leave','sick') AND start_at < $3 AND end_at > $2 LIMIT 1`,
      [o.id, o.start, o.end]);
    if (absent) o.hard(`${P}_ABSENT`, `${o.name} is on ${absent.status === "sick" ? "sick leave" : "leave"} on ${o.date}.`);
    else {
      const part = await c.one<{ start_at: Date; end_at: Date }>(
        `SELECT start_at, end_at FROM ${table} WHERE ${col}=$1 AND status='scheduled' AND start_at < $3 AND end_at > $2 LIMIT 1`,
        [o.id, o.start, o.end]);
      o.hard(`${P}_OFF_SHIFT`, part
        ? `${o.name}'s shift (${fmtTime(part.start_at)}–${fmtTime(part.end_at)}) does not cover ${o.span}.`
        : `${o.name} is not rostered for ${o.span} on ${o.date}.`);
    }
  } else if (shift.break_start && shift.break_end && +o.start < +shift.break_end && +shift.break_start < +o.end) {
    o.soft(`${P}_BREAK`, `${o.span} overlaps ${o.name}'s break (${fmtTime(shift.break_start)}–${fmtTime(shift.break_end)}).`);
  }
  const clash = await c.one<{ appointment_no: string; start_at: Date; end_at: Date }>(
    `SELECT a.appointment_no, a.start_at, a.end_at FROM appointment_resources ar JOIN appointments a ON a.id=ar.appointment_id
     WHERE NOT ar.released AND ar.resource_type=$4 AND ar.resource_id=$1 AND a.id<>$5 AND ar.start_at < $3 AND ar.end_at > $2 LIMIT 1`,
    [o.id, o.start, o.end, o.kind, o.exclude]);
  if (clash) o.hard(`${P}_DOUBLE_BOOKED`, `${o.name} is already assigned to ${clash.appointment_no} (${fmtTime(clash.start_at)}–${fmtTime(clash.end_at)}).`);
}

/** Public conflict check (used by the booking UI before confirming). */
export async function checkConflicts(c: Queryable, hospitalId: string, input: ConflictInput): Promise<MaConflict[]> {
  return (await evaluateBooking(c, hospitalId, input)).conflicts;
}

/** Service wrapper for the UI "check conflicts" button. */
export async function previewConflicts(actor: Actor, input: { orderId?: string; appointmentId?: string } & Omit<ConflictInput, "patientId" | "procedureId" | "priority">) {
  assertPerm(actor, "schedule.read");
  return tx(async (c) => {
    const o = await resolveOrderForBooking(c, actor, input.orderId, input.appointmentId);
    const ev = await evaluateBooking(c, actor.hospitalId, {
      ...input, patientId: o.patient_id, procedureId: o.procedure_id, priority: o.priority,
      excludeAppointmentId: input.appointmentId ?? null,
    });
    return { conflicts: ev.conflicts, endAt: ev.endAt.toISOString(), equipmentId: ev.equipmentId };
  });
}

type OrderRow = { id: string; order_no: string; patient_id: string; procedure_id: string; priority: string; status: string; special_preparation: string | null };

async function resolveOrderForBooking(c: Queryable, actor: Actor, orderId?: string, appointmentId?: string) {
  let id = orderId;
  if (!id && appointmentId) id = (await loadAppointment(c, actor, appointmentId)).order_id;
  if (!id) throw invalid("Choose an order to schedule.");
  const o = await c.one<OrderRow>("SELECT * FROM radiology_orders WHERE id=$1 AND hospital_id=$2", [id, actor.hospitalId]);
  if (!o) throw notFound("Order");
  return o;
}

export type BookInput = {
  orderId: string;
  roomId: string;
  equipmentId?: string | null;
  radiologistId?: string | null;
  technicianId?: string | null;
  startAt: Date | string;
  prepNote?: string | null;
};

/** Take advisory locks on every resource touched (sorted → no deadlocks between concurrent bookings). */
async function lockResources(c: Queryable, keys: (string | null | undefined)[]) {
  const ks = [...new Set(keys.filter(Boolean) as string[])].sort();
  for (const k of ks) await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [k]);
}

function enforce(actor: Actor, conflicts: MaConflict[], overrideReason?: string | null) {
  const hard = conflicts.filter((x) => !x.overridable);
  if (hard.length) {
    throw new AppError("SCHEDULING_CONFLICT",
      `This booking cannot be made: ${hard.length} conflict${hard.length > 1 ? "s" : ""} cannot be overridden. Choose another time or resource.`, 409, conflicts);
  }
  if (conflicts.length) {
    const reason = (overrideReason ?? "").trim();
    if (!can(actor, "schedule.override")) {
      throw new AppError("SCHEDULING_CONFLICT",
        `This booking has ${conflicts.length} warning${conflicts.length > 1 ? "s" : ""} that only a Medical Administrator can override. Choose another slot or ask an MA.`, 409, conflicts);
    }
    if (reason.length < 10) {
      throw new AppError("SCHEDULING_CONFLICT",
        "This booking has overridable conflicts. Provide an override justification (at least 10 characters) to proceed.", 409, conflicts);
    }
  }
}

/** Shared core of book + reschedule. Runs inside the caller's transaction. */
async function placeBooking(
  c: Queryable, actor: Actor, order: OrderRow, input: BookInput, overrideReason: string | null | undefined,
  opts: { excludeAppointmentId?: string; rescheduledFromId?: string },
) {
  const startAt = parseInstant(input.startAt);
  const roomId = reqStr(input.roomId, "Room");
  await lockResources(c, [
    `room:${roomId}`, input.equipmentId && `equipment:${input.equipmentId}`, input.radiologistId && `radiologist:${input.radiologistId}`,
    input.technicianId && `technician:${input.technicianId}`, `patient:${order.patient_id}`,
  ]);
  const ev = await evaluateBooking(c, actor.hospitalId, {
    patientId: order.patient_id, procedureId: order.procedure_id, roomId, equipmentId: input.equipmentId || null,
    radiologistId: input.radiologistId || null, technicianId: input.technicianId || null, startAt, priority: order.priority,
    excludeAppointmentId: opts.excludeAppointmentId, prepNote: input.prepNote,
  });
  // Equipment resolved automatically → lock it too and re-check (another booking could have raced on it).
  if (!input.equipmentId && ev.equipmentId) await lockResources(c, [`equipment:${ev.equipmentId}`]);
  enforce(actor, ev.conflicts, overrideReason);
  const overridden = ev.conflicts.length > 0;
  const aptNo = await nextNo(c, "APT");
  const appt = await c.one<{ id: string }>(
    `INSERT INTO appointments (hospital_id, appointment_no, order_id, patient_id, procedure_id, room_id, equipment_id, radiologist_id,
       technician_id, start_at, end_at, status, prep_confirmed, override_reason, overridden_by, rescheduled_from_id, created_by, prep_note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'BOOKED',false,$12,$13,$14,$15,$16) RETURNING id`,
    [actor.hospitalId, aptNo, order.id, order.patient_id, order.procedure_id, roomId, ev.equipmentId, input.radiologistId || null,
      input.technicianId || null, startAt, ev.endAt, overridden ? overrideReason!.trim() : null, overridden ? actor.userId || null : null,
      opts.rescheduledFromId ?? null, actor.userId || null, optStr(input.prepNote)]);
  const rows: [string, string | null | undefined, Date][] = [
    ["room", roomId, ev.roomEndAt], ["equipment", ev.equipmentId, ev.equipEndAt], ["radiologist", input.radiologistId, ev.endAt],
    ["technician", input.technicianId, ev.endAt], ["patient", order.patient_id, ev.endAt],
  ];
  for (const [type, rid, end] of rows) {
    if (!rid) continue;
    await c.query("INSERT INTO appointment_resources (appointment_id, resource_type, resource_id, start_at, end_at) VALUES ($1,$2,$3,$4,$5)",
      [appt!.id, type, rid, startAt, end]);
  }
  // Emergency bump: displaced routine bookings go on hold, release their slot, and are flagged for rebooking.
  const bumped: string[] = [];
  for (const bid of ev.bumpable) {
    const b = await loadAppointment(c, actor, bid, true);
    await releaseResources(c, b.id);
    await transition(c, actor, "appointment", b.id, "ON_HOLD", {
      set: { needs_review: true, review_note: `Bumped by emergency booking ${aptNo}. Rebook this patient.` },
      summary: `Appointment ${b.appointment_no} bumped by emergency ${aptNo}`, details: { overrideReason },
    });
    await notifyAppointmentStaff(c, actor.hospitalId, b, `Appointment ${b.appointment_no} bumped by emergency`,
      `Displaced by emergency booking ${aptNo}. The patient must be contacted and rebooked.`, { priority: "high", includeMa: true });
    bumped.push(b.appointment_no);
  }
  await audit(c, actor, overridden ? "appointment.book.override" : "appointment.book", "appointment", appt!.id,
    `Booked ${aptNo} for order ${order.order_no}: ${ev.room?.name} ${fmtDateTime(startAt)}–${fmtTime(ev.endAt)}${overridden ? " (conflicts overridden)" : ""}`,
    {
      orderId: order.id, roomId, equipmentId: ev.equipmentId, radiologistId: input.radiologistId ?? null, technicianId: input.technicianId ?? null,
      startAt: startAt.toISOString(), endAt: ev.endAt.toISOString(), overrideReason: overridden ? overrideReason : null,
      overriddenConflicts: overridden ? ev.conflicts : undefined, bumped, rescheduledFromId: opts.rescheduledFromId ?? null,
    });
  return { id: appt!.id, appointmentNo: aptNo, endAt: ev.endAt, bumped, room: ev.room, overridden };
}

/** Book an accepted order into a slot. One transaction, resource locks, re-validated inside the lock. */
export async function bookAppointment(actor: Actor, input: BookInput, overrideReason?: string | null) {
  assertPerm(actor, "schedule.write");
  return tx(async (c) => {
    const order = await c.one<OrderRow>("SELECT * FROM radiology_orders WHERE id=$1 AND hospital_id=$2 FOR UPDATE",
      [reqStr(input.orderId, "Order"), actor.hospitalId]);
    if (!order) throw notFound("Order");
    if (order.status !== "ACCEPTED") {
      throw new AppError("ORDER_NOT_READY", order.status === "SCHEDULED"
        ? `Order ${order.order_no} already has an appointment. Reschedule the existing appointment instead.`
        : `Order ${order.order_no} is “${label(order.status)}”. Only accepted (validated) orders can be scheduled.`, 409);
    }
    const r = await placeBooking(c, actor, order, input, overrideReason, {});
    await transition(c, actor, "order", order.id, "SCHEDULED");
    const a = await c.one<ApptRow>("SELECT * FROM appointments WHERE id=$1", [r.id]);
    await notifyAppointmentStaff(c, actor.hospitalId, a!, `New booking ${r.appointmentNo}`,
      `${fmtDateTime(a!.start_at)} in ${r.room?.name}. Order ${order.order_no}${order.priority !== "ROUTINE" ? ` (${label(order.priority)})` : ""}.`,
      { priority: order.priority === "EMERGENCY" ? "critical" : "normal" });
    return r;
  });
}

/** Move an appointment: new booking (same checks) + old one marked RESCHEDULED with resources released. */
export async function rescheduleAppointment(
  actor: Actor, appointmentId: string,
  input: { roomId?: string | null; equipmentId?: string | null; radiologistId?: string | null; technicianId?: string | null; startAt: Date | string; prepNote?: string | null; reason?: string | null },
  overrideReason?: string | null,
) {
  assertPerm(actor, "schedule.write");
  return tx(async (c) => {
    const old = await loadAppointment(c, actor, appointmentId, true);
    if (!canTransition("appointment", old.status, "RESCHEDULED")) {
      throw new AppError("INVALID_TRANSITION", `Appointment ${old.appointment_no} is “${label(old.status)}” and cannot be rescheduled.`, 409);
    }
    const order = await c.one<OrderRow>("SELECT * FROM radiology_orders WHERE id=$1 FOR UPDATE", [old.order_id]);
    if (!order || ["CANCELLED", "COMPLETED", "IN_PROGRESS"].includes(order.status)) {
      throw new AppError("ORDER_NOT_READY", `Order ${order?.order_no ?? ""} is ${label(order?.status)}; it cannot be rebooked.`, 409);
    }
    const resourcesHeld = (await c.one<{ n: number }>(
      "SELECT count(*)::int n FROM appointment_resources WHERE appointment_id=$1 AND NOT released", [old.id]))!.n > 0;
    const pick = <T,>(v: T | undefined, d: T) => (v === undefined ? d : v);
    const roomId = input.roomId || old.room_id;
    const r = await placeBooking(c, actor, order, {
      orderId: order.id, roomId,
      equipmentId: input.equipmentId || (roomId === old.room_id ? old.equipment_id : null),
      radiologistId: pick(input.radiologistId, old.radiologist_id) || null,
      technicianId: pick(input.technicianId, old.technician_id) || null,
      startAt: input.startAt, prepNote: input.prepNote ?? old.prep_note,
    }, overrideReason, { excludeAppointmentId: old.id, rescheduledFromId: old.id });
    if (resourcesHeld) await releaseResources(c, old.id);
    await transition(c, actor, "appointment", old.id, "RESCHEDULED", {
      set: { cancel_reason: `Rescheduled to ${r.appointmentNo}${optStr(input.reason) ? `: ${optStr(input.reason)}` : ""}`, needs_review: false },
      summary: `Appointment ${old.appointment_no} rescheduled to ${r.appointmentNo}`, details: { newAppointmentId: r.id, reason: input.reason ?? null },
    });
    if (order.status === "ON_HOLD") await transition(c, actor, "order", order.id, "ACCEPTED");
    if (order.status === "ACCEPTED" || order.status === "ON_HOLD") await transition(c, actor, "order", order.id, "SCHEDULED");
    const fresh = await c.one<ApptRow>("SELECT * FROM appointments WHERE id=$1", [r.id]);
    await notifyAppointmentStaff(c, actor.hospitalId, old, `Appointment ${old.appointment_no} moved`,
      `Was ${fmtDateTime(old.start_at)}; now ${r.appointmentNo} at ${fmtDateTime(fresh!.start_at)}.`);
    if (fresh!.radiologist_id !== old.radiologist_id || fresh!.technician_id !== old.technician_id) {
      await notifyAppointmentStaff(c, actor.hospitalId, fresh!, `New booking ${r.appointmentNo}`, `${fmtDateTime(fresh!.start_at)} in ${r.room?.name}.`);
    }
    return r;
  });
}

/** Cancel an appointment. The order goes back to ACCEPTED (needs rebooking) or is cancelled. */
export async function cancelAppointment(actor: Actor, appointmentId: string, reason: string, orderOutcome: "rebook" | "cancel" = "rebook") {
  assertPerm(actor, "schedule.write");
  const why = reqStr(reason, "Cancellation reason", 5);
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    await transition(c, actor, "appointment", a.id, "CANCELLED", { set: { cancel_reason: why, needs_review: false }, details: { reason: why, orderOutcome } });
    await releaseResources(c, a.id);
    const o = await c.one<{ status: string }>("SELECT status FROM radiology_orders WHERE id=$1", [a.order_id]);
    if (o?.status === "SCHEDULED" || o?.status === "ON_HOLD") {
      if (orderOutcome === "cancel") await transition(c, actor, "order", a.order_id, "CANCELLED", { set: { cancel_reason: why } });
      else if (o.status === "SCHEDULED") await transition(c, actor, "order", a.order_id, "ACCEPTED");
    }
    await notifyAppointmentStaff(c, actor.hospitalId, a, `Appointment ${a.appointment_no} cancelled`, why);
    return { id: a.id };
  });
}

export async function markNoShow(actor: Actor, appointmentId: string) {
  assertPerm(actor, "checkin.write");
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    if (+a.start_at > Date.now()) throw invalid(`${a.appointment_no} starts at ${fmtTime(a.start_at)}; a no-show can only be recorded after the start time.`);
    await transition(c, actor, "appointment", a.id, "NO_SHOW");
    await releaseResources(c, a.id);
    const o = await c.one<{ status: string }>("SELECT status FROM radiology_orders WHERE id=$1", [a.order_id]);
    if (o?.status === "SCHEDULED") await transition(c, actor, "order", a.order_id, "ACCEPTED", { summary: "Order returned to queue after no-show" });
    await notifyAppointmentStaff(c, actor.hospitalId, a, `No-show: ${a.appointment_no}`, `Patient did not attend the ${fmtTime(a.start_at)} slot. Slot released.`);
    return { id: a.id };
  });
}

/** Put a booking on hold (slot stays reserved) or release the hold. */
export async function holdAppointment(actor: Actor, appointmentId: string, reason: string) {
  assertPerm(actor, "schedule.write");
  const why = reqStr(reason, "Hold reason", 5);
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    await transition(c, actor, "appointment", a.id, "ON_HOLD", { set: { review_note: `On hold: ${why}` }, details: { reason: why } });
    return { id: a.id };
  });
}
export async function releaseHold(actor: Actor, appointmentId: string) {
  assertPerm(actor, "schedule.write");
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    const held = (await c.one<{ n: number }>("SELECT count(*)::int n FROM appointment_resources WHERE appointment_id=$1 AND NOT released", [a.id]))!.n;
    if (!held) throw new AppError("SLOT_RELEASED", `The slot for ${a.appointment_no} was released (bumped or blocked). Reschedule it to a new slot instead.`, 409);
    if (+a.start_at < Date.now()) throw new AppError("SLOT_PASSED", `The slot for ${a.appointment_no} has passed. Reschedule it instead.`, 409);
    await transition(c, actor, "appointment", a.id, "BOOKED", { set: { review_note: null, needs_review: false } });
    return { id: a.id };
  });
}
export async function confirmAppointment(actor: Actor, appointmentId: string) {
  assertPerm(actor, "schedule.write");
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    await transition(c, actor, "appointment", a.id, "CONFIRMED", { summary: `Appointment ${a.appointment_no} confirmed with patient` });
    return { id: a.id };
  });
}
export async function clearReviewFlag(actor: Actor, appointmentId: string, note: string) {
  assertPerm(actor, "schedule.write");
  const why = reqStr(note, "Resolution note", 5);
  return tx(async (c) => {
    const a = await loadAppointment(c, actor, appointmentId, true);
    await c.query("UPDATE appointments SET needs_review=false, review_note=NULL, updated_at=now() WHERE id=$1", [a.id]);
    await audit(c, actor, "appointment.review_cleared", "appointment", a.id, `Review flag cleared on ${a.appointment_no}`, { note: why, previous: a.review_note });
    return { id: a.id };
  });
}

// ------------------------------------------------------------------ slot suggestions

export type Slot = {
  startAt: string; endAt: string; roomId: string; roomName: string; equipmentId: string; equipmentName: string;
  radiologistId: string | null; radiologistName: string | null; technicianId: string; technicianName: string;
};

type Iv = { s: number; e: number };
const ov = (a: Iv, b: Iv) => a.s < b.e && b.s < a.e;

/**
 * Next N conflict-free slots for a procedure on a date across compatible rooms, with a qualified,
 * rostered, free radiologist and technician. Computed in memory from one read of the day's data;
 * the chosen slot is re-validated by bookAppointment inside the lock.
 */
export async function suggestSlots(
  actor: Actor, p: { procedureId: string; date: string; priority?: string; patientId?: string | null; limit?: number; roomId?: string | null; excludeAppointmentId?: string | null },
): Promise<{ slots: Slot[]; note?: string }> {
  assertPerm(actor, "schedule.read");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date)) throw invalid("Choose a valid date.");
  const limit = p.limit ?? 8;
  return tx(async (c) => {
    const H = actor.hospitalId;
    const proc = await c.one<Proc>("SELECT * FROM procedures WHERE id=$1 AND hospital_id=$2", [p.procedureId, H]);
    if (!proc) throw notFound("Procedure");
    const hol = await c.one<{ name: string }>("SELECT name FROM holidays WHERE hospital_id=$1 AND holiday_date=$2", [H, p.date]);
    if (hol && p.priority !== "EMERGENCY") return { slots: [], note: `${p.date} is a holiday (${hol.name}). Choose another date.` };
    const dayS = zonedInstant(p.date, "00:00"), dayE = addMinutes(dayS, 1440);
    const excl = p.excludeAppointmentId ?? "00000000-0000-0000-0000-000000000000";
    const rooms = await c.query<Room & { eq_id: string; eq_name: string; prep_buffer_min: number; eq_clean: number }>(
      `SELECT r.*, e.id eq_id, e.name eq_name, e.prep_buffer_min, e.cleaning_buffer_min eq_clean FROM rooms r JOIN equipment e ON e.room_id=r.id
       WHERE r.hospital_id=$1 AND r.is_active AND r.maintenance_status='operational' AND e.status='operational' AND e.modality_id=$2
       ${p.roomId ? "AND r.id=$3" : ""} ORDER BY r.code`, p.roomId ? [H, proc.modality_id, p.roomId] : [H, proc.modality_id]);
    if (!rooms.length) return { slots: [], note: `No operational ${proc.modality_id} room/equipment is available.` };
    const blocks = await c.query<{ room_id: string | null; equipment_id: string | null; kind: string; start_at: Date; end_at: Date }>(
      `SELECT room_id, equipment_id, kind, start_at, end_at FROM equipment_maintenance WHERE hospital_id=$1 AND status='active' AND start_at < $3 AND end_at > $2`,
      [H, dayS, dayE]);
    const ledger = await c.query<{ resource_type: string; resource_id: string; start_at: Date; end_at: Date }>(
      `SELECT ar.resource_type, ar.resource_id, ar.start_at, ar.end_at FROM appointment_resources ar JOIN appointments a ON a.id=ar.appointment_id
       WHERE a.hospital_id=$1 AND NOT ar.released AND a.id<>$4 AND ar.start_at < $3 AND ar.end_at > $2`, [H, dayS, addMinutes(dayE, 120), excl]);
    const rads = await c.query<{ id: string; full_name: string; max_daily_workload: number; availability_status: string; s: Date; e: Date; bs: Date | null; be: Date | null }>(
      `SELECT p.id, p.full_name, p.max_daily_workload, p.availability_status, r.start_at s, r.end_at e, r.break_start bs, r.break_end be
       FROM practitioners p JOIN doctor_rosters r ON (r.practitioner_id=p.id AND r.status='scheduled') OR (r.replacement_practitioner_id=p.id AND r.status IN ('leave','sick'))
       WHERE p.hospital_id=$1 AND $2 = ANY(p.modalities) AND r.start_at < $4 AND r.end_at > $3`, [H, proc.modality_id, dayS, dayE]);
    const techs = await c.query<{ id: string; full_name: string; availability_status: string; s: Date; e: Date; bs: Date | null; be: Date | null }>(
      `SELECT st.id, st.full_name, st.availability_status, r.start_at s, r.end_at e, r.break_start bs, r.break_end be
       FROM staff st JOIN technician_rosters r ON (r.staff_id=st.id AND r.status='scheduled') OR (r.replacement_staff_id=st.id AND r.status IN ('leave','sick'))
       WHERE st.hospital_id=$1 AND st.kind='technician' AND $2 = ANY(st.qualifications) AND r.start_at < $4 AND r.end_at > $3`, [H, proc.modality_id, dayS, dayE]);
    const loads = await c.query<{ radiologist_id: string; n: number }>(
      `SELECT radiologist_id, count(*)::int n FROM appointments WHERE hospital_id=$1 AND status IN ${LIVE_APPT_SQL} AND start_at >= $2 AND start_at < $3
       AND radiologist_id IS NOT NULL GROUP BY radiologist_id`, [H, dayS, dayE]);
    const load = new Map(loads.map((l) => [l.radiologist_id, l.n]));
    const busy = (type: string, id: string, iv: Iv) =>
      ledger.some((l) => l.resource_type === type && l.resource_id === id && ov(iv, { s: +l.start_at, e: +l.end_at }));
    const isToday = p.date === localDateStr(new Date());
    const fits = (x: { s: Date; e: Date; bs: Date | null; be: Date | null; availability_status: string }, iv: Iv) =>
      +x.s <= iv.s && +x.e >= iv.e && !(x.bs && x.be && ov(iv, { s: +x.bs, e: +x.be })) && (!isToday || x.availability_status === "available");

    const earliest = Math.max(+dayS, Math.ceil((Date.now() + 10 * 60_000) / 900_000) * 900_000);
    const prepCut = proc.requires_prep ? Date.now() + 24 * 3600_000 : 0;
    const out: Slot[] = [];
    for (let t = +dayS; t < +dayE && out.length < limit; t += 15 * 60_000) {
      if (t < earliest || t < prepCut) continue;
      for (const r of rooms) {
        if (out.length >= limit) break;
        const end = t + (proc.duration_min + r.prep_buffer_min) * 60_000;
        const rIv = { s: t, e: end + r.cleaning_buffer_min * 60_000 };
        const pIv = { s: t, e: end };
        if (!is24h(r)) {
          const sm = toMin(hhmm(new Date(t))), em = toMin(hhmm(new Date(end)));
          if (localDateStr(new Date(end)) !== p.date || sm < toMin(r.open_time) || em > toMin(r.close_time)) continue;
        }
        if (blocks.some((b) => (b.room_id === r.id || b.equipment_id === r.eq_id) && ov(rIv, { s: +b.start_at, e: +b.end_at }))) continue;
        if (busy("room", r.id, rIv) || busy("equipment", r.eq_id, { s: t, e: end + r.eq_clean * 60_000 })) continue;
        if (p.patientId && busy("patient", p.patientId, pIv)) continue;
        const rad = rads.find((x) => fits(x, pIv) && !busy("radiologist", x.id, pIv) && (load.get(x.id) ?? 0) < x.max_daily_workload);
        const tech = techs.find((x) => fits(x, pIv) && !busy("technician", x.id, pIv));
        if (!rad || !tech) continue;
        out.push({
          startAt: new Date(t).toISOString(), endAt: new Date(end).toISOString(), roomId: r.id, roomName: r.name, equipmentId: r.eq_id,
          equipmentName: r.eq_name, radiologistId: rad.id, radiologistName: rad.full_name, technicianId: tech.id, technicianName: tech.full_name,
        });
      }
    }
    return {
      slots: out,
      note: out.length ? undefined : proc.requires_prep && +dayE < prepCut
        ? `${proc.name} needs preparation; earliest suggested slots are 24 h ahead. Try a later date, or book manually with a preparation note.`
        : "No conflict-free slot with qualified, rostered staff on this date. Try another date or room.",
    };
  });
}

/** Booking options for the manual booking form (staff qualified for the modality). */
export async function bookingOptions(actor: Actor, modality: string) {
  assertPerm(actor, "schedule.read");
  return tx(async (c) => {
    const rooms = await c.query<{ id: string; name: string; code: string; maintenance_status: string; equipment: { id: string; name: string; modality_id: string; status: string }[] }>(
      `SELECT r.id, r.name, r.code, r.maintenance_status,
        coalesce(json_agg(json_build_object('id',e.id,'name',e.name,'modality_id',e.modality_id,'status',e.status) ORDER BY e.code) FILTER (WHERE e.id IS NOT NULL), '[]') equipment
       FROM rooms r LEFT JOIN equipment e ON e.room_id=r.id WHERE r.hospital_id=$1 AND r.is_active GROUP BY r.id ORDER BY r.code`, [actor.hospitalId]);
    const rads = await c.query<{ id: string; full_name: string; availability_status: string }>(
      "SELECT id, full_name, availability_status FROM practitioners WHERE hospital_id=$1 AND $2 = ANY(modalities) ORDER BY full_name", [actor.hospitalId, modality]);
    const techs = await c.query<{ id: string; full_name: string; availability_status: string }>(
      "SELECT id, full_name, availability_status FROM staff WHERE hospital_id=$1 AND kind='technician' AND $2 = ANY(qualifications) ORDER BY full_name",
      [actor.hospitalId, modality]);
    return { rooms, rads, techs };
  });
}

/** Read the scheduling setting used for delays (exported for dashboard / front desk). */
export const lateThreshold = (c: Queryable, hospitalId: string) => getSetting<number>(c, hospitalId, "scheduling.late_threshold_min", 15);

/** Reassign the radiologist or technician on a live appointment (used by roster replacement/swap). */
export async function reassignStaffOnAppointment(
  c: Queryable, actor: Actor, a: ApptRow, kind: "radiologist" | "technician", toId: string,
): Promise<{ ok: boolean; conflicts: MaConflict[] }> {
  const o = await c.one<{ priority: string }>("SELECT priority FROM radiology_orders WHERE id=$1", [a.order_id]);
  const ev = await evaluateBooking(c, actor.hospitalId, {
    patientId: a.patient_id, procedureId: a.procedure_id, roomId: a.room_id, equipmentId: a.equipment_id,
    radiologistId: kind === "radiologist" ? toId : null, technicianId: kind === "technician" ? toId : null,
    startAt: a.start_at, priority: o?.priority ?? "ROUTINE", excludeAppointmentId: a.id, prepNote: "n/a",
  });
  const relevant = ev.conflicts.filter((x) => x.code.startsWith(kind === "radiologist" ? "RAD_" : "TECH_") && !x.overridable);
  if (relevant.length) return { ok: false, conflicts: relevant };
  const col = kind === "radiologist" ? "radiologist_id" : "technician_id";
  await c.query(`UPDATE appointments SET ${col}=$2, updated_at=now() WHERE id=$1`, [a.id, toId]);
  await c.query("UPDATE appointment_resources SET resource_id=$2 WHERE appointment_id=$1 AND resource_type=$3 AND NOT released", [a.id, toId, kind]);
  const has = await c.one("SELECT 1 FROM appointment_resources WHERE appointment_id=$1 AND resource_type=$2 AND NOT released", [a.id, kind]);
  if (!has) {
    await c.query("INSERT INTO appointment_resources (appointment_id, resource_type, resource_id, start_at, end_at) VALUES ($1,$2,$3,$4,$5)",
      [a.id, kind, toId, a.start_at, a.end_at]);
  }
  await audit(c, actor, "appointment.reassign", "appointment", a.id, `${label(kind)} reassigned on ${a.appointment_no}`,
    { from: kind === "radiologist" ? a.radiologist_id : a.technician_id, to: toId });
  return { ok: true, conflicts: [] };
}

