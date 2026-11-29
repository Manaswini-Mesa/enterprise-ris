import "server-only";
import { fmtDateTime, fmtTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { tx, type Queryable } from "../db";
import { assertPerm, audit, invalid, notFound, notify, type Actor } from "../core";
import { LIVE_APPT_SQL, diff, notifyAppointmentStaff, parseInstant, reqStr } from "./common";

/** Rooms, equipment and resource blocks (maintenance, cleaning, breakdown, infection control, emergency hold). */

const BLOCK_KINDS = ["maintenance", "cleaning", "breakdown", "infection_control", "emergency_hold"];
const STATUSES = ["operational", "maintenance", "down"];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export type AffectedAppointment = { id: string; appointment_no: string; start_at: Date; status: string; patient: string; room: string };

/** Live bookings on a room/equipment in a window. */
async function affectedBookings(c: Queryable, hospitalId: string, p: { roomId?: string | null; equipmentId?: string | null; from: Date; to: Date | null }) {
  return c.query<AffectedAppointment & { radiologist_id: string | null; technician_id: string | null }>(
    `SELECT DISTINCT a.id, a.appointment_no, a.start_at, a.status, pt.full_name patient, r.name room, a.radiologist_id, a.technician_id
     FROM appointments a JOIN patients pt ON pt.id=a.patient_id JOIN rooms r ON r.id=a.room_id
     WHERE a.hospital_id=$1 AND a.status IN ${LIVE_APPT_SQL} AND a.status <> 'IN_PROGRESS'
       AND (($2::uuid IS NOT NULL AND a.room_id=$2) OR ($3::uuid IS NOT NULL AND a.equipment_id=$3))
       AND a.end_at > $4 AND ($5::timestamptz IS NULL OR a.start_at < $5)
     ORDER BY a.start_at`, [hospitalId, p.roomId ?? null, p.equipmentId ?? null, p.from, p.to]);
}

async function flagAffected(c: Queryable, actor: Actor, list: Awaited<ReturnType<typeof affectedBookings>>, note: string) {
  for (const a of list) {
    await c.query("UPDATE appointments SET needs_review=true, review_note=$2, updated_at=now() WHERE id=$1", [a.id, note]);
    await audit(c, actor, "appointment.flag_review", "appointment", a.id, `${a.appointment_no} flagged: ${note}`, {});
    await notifyAppointmentStaff(c, actor.hospitalId, a, `Booking ${a.appointment_no} affected`, note, { priority: "high" });
  }
  if (list.length) {
    await notify(c, {
      hospitalId: actor.hospitalId, roleId: "MA", category: "scheduling", priority: "high",
      title: `${list.length} booking${list.length > 1 ? "s" : ""} need rescheduling`, body: note, link: "/ma?attention=review",
    });
  }
}

export async function listResources(actor: Actor) {
  assertPerm(actor, "resource.read");
  return tx(async (c) => {
    const rooms = await c.query<{
      id: string; code: string; name: string; modality_id: string; open_time: string; close_time: string; cleaning_buffer_min: number;
      maintenance_status: string; is_active: boolean; emergency_available: boolean; branch: string | null; upcoming: number;
    }>(
      `SELECT r.*, b.name branch,
         (SELECT count(*)::int FROM appointments a WHERE a.room_id=r.id AND a.start_at > now() AND a.status IN ${LIVE_APPT_SQL}) upcoming
       FROM rooms r LEFT JOIN branches b ON b.id=r.branch_id WHERE r.hospital_id=$1 ORDER BY r.code`, [actor.hospitalId]);
    const equipment = await c.query<{
      id: string; code: string; name: string; modality_id: string; room_id: string; room: string; status: string; manufacturer: string | null;
      model: string | null; ae_title: string | null; avg_procedure_min: number; prep_buffer_min: number; cleaning_buffer_min: number;
    }>(
      `SELECT e.*, r.code room FROM equipment e JOIN rooms r ON r.id=e.room_id WHERE e.hospital_id=$1 ORDER BY r.code, e.code`, [actor.hospitalId]);
    const blocks = await c.query<{
      id: string; kind: string; start_at: Date; end_at: Date; reason: string; status: string; room: string | null; equipment: string | null;
      room_id: string | null; equipment_id: string | null; created_by_name: string | null; affected: number;
    }>(
      `SELECT m.id, m.kind, m.start_at, m.end_at, m.reason, m.status, r.code room, e.name equipment, m.room_id, m.equipment_id, u.full_name created_by_name,
         (SELECT count(*)::int FROM appointments a WHERE a.status IN ${LIVE_APPT_SQL} AND (a.room_id=m.room_id OR a.equipment_id=m.equipment_id)
            AND a.start_at < m.end_at AND a.end_at > m.start_at) affected
       FROM equipment_maintenance m LEFT JOIN rooms r ON r.id=m.room_id LEFT JOIN equipment e ON e.id=m.equipment_id LEFT JOIN users u ON u.id=m.created_by
       WHERE m.hospital_id=$1 AND (m.end_at > now() - interval '7 days') ORDER BY m.start_at DESC`, [actor.hospitalId]);
    return { rooms, equipment, blocks };
  });
}

export async function updateRoom(actor: Actor, id: string, patch: {
  openTime?: string; closeTime?: string; cleaningBufferMin?: number; maintenanceStatus?: string; isActive?: boolean; emergencyAvailable?: boolean;
}) {
  assertPerm(actor, "resource.write");
  const next: Record<string, unknown> = {};
  if (patch.openTime !== undefined) { if (!TIME.test(patch.openTime)) throw invalid("Opening time must be HH:MM."); next.open_time = patch.openTime + ":00"; }
  if (patch.closeTime !== undefined) { if (!TIME.test(patch.closeTime)) throw invalid("Closing time must be HH:MM."); next.close_time = patch.closeTime + ":00"; }
  if (next.open_time && next.close_time && String(next.open_time) >= String(next.close_time)) throw invalid("Closing time must be after opening time.");
  if (patch.cleaningBufferMin !== undefined) {
    const n = Number(patch.cleaningBufferMin);
    if (!Number.isInteger(n) || n < 0 || n > 120) throw invalid("Cleaning buffer must be 0–120 minutes.");
    next.cleaning_buffer_min = n;
  }
  if (patch.maintenanceStatus !== undefined) {
    if (!STATUSES.includes(patch.maintenanceStatus)) throw invalid("Invalid room status.");
    next.maintenance_status = patch.maintenanceStatus;
  }
  if (patch.isActive !== undefined) next.is_active = !!patch.isActive;
  if (patch.emergencyAvailable !== undefined) next.emergency_available = !!patch.emergencyAvailable;
  return tx(async (c) => {
    const before = await c.one<Record<string, unknown> & { code: string; name: string }>("SELECT * FROM rooms WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
    if (!before) throw notFound("Room");
    const changes = diff(before, next);
    const keys = Object.keys(changes);
    if (!keys.length) return { id, affected: [] as AffectedAppointment[] };
    await c.query(`UPDATE rooms SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(", ")} WHERE id=$1`, [id, ...keys.map((k) => next[k])]);
    await audit(c, actor, "room.update", "room", id, `Room ${before.code} updated (${keys.join(", ")})`, { changes });
    let affected: Awaited<ReturnType<typeof affectedBookings>> = [];
    if ((changes.maintenance_status && next.maintenance_status !== "operational") || (changes.is_active && next.is_active === false)) {
      affected = await affectedBookings(c, actor.hospitalId, { roomId: id, from: new Date(), to: null });
      await flagAffected(c, actor, affected, `${before.name} is now ${next.is_active === false ? "inactive" : label(String(next.maintenance_status)).toLowerCase()}. Reschedule to another room.`);
    }
    return { id, affected };
  });
}

export async function updateEquipment(actor: Actor, id: string, patch: { status?: string; prepBufferMin?: number; cleaningBufferMin?: number }) {
  assertPerm(actor, "resource.write");
  const next: Record<string, unknown> = {};
  if (patch.status !== undefined) { if (!STATUSES.includes(patch.status)) throw invalid("Invalid equipment status."); next.status = patch.status; }
  for (const [k, col] of [["prepBufferMin", "prep_buffer_min"], ["cleaningBufferMin", "cleaning_buffer_min"]] as const) {
    if (patch[k] !== undefined) {
      const n = Number(patch[k]);
      if (!Number.isInteger(n) || n < 0 || n > 120) throw invalid("Buffers must be 0–120 minutes.");
      next[col] = n;
    }
  }
  return tx(async (c) => {
    const before = await c.one<Record<string, unknown> & { code: string; name: string }>("SELECT * FROM equipment WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
    if (!before) throw notFound("Equipment");
    const changes = diff(before, next);
    const keys = Object.keys(changes);
    if (!keys.length) return { id, affected: [] as AffectedAppointment[] };
    await c.query(`UPDATE equipment SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(", ")} WHERE id=$1`, [id, ...keys.map((k) => next[k])]);
    await audit(c, actor, "equipment.update", "equipment", id, `Equipment ${before.code} updated (${keys.join(", ")})`, { changes });
    let affected: Awaited<ReturnType<typeof affectedBookings>> = [];
    if (changes.status && next.status !== "operational") {
      affected = await affectedBookings(c, actor.hospitalId, { equipmentId: id, from: new Date(), to: null });
      await flagAffected(c, actor, affected, `${before.name} is now “${next.status}”. Move the booking to another scanner.`);
    }
    return { id, affected };
  });
}

/** Add a resource block. Overlapping live bookings are listed, flagged and notified (never moved silently). */
export async function addBlock(actor: Actor, input: { roomId?: string | null; equipmentId?: string | null; kind: string; startAt: Date | string; endAt: Date | string; reason: string }) {
  assertPerm(actor, "resource.write");
  if (!BLOCK_KINDS.includes(input.kind)) throw invalid("Choose a block type.");
  const s = parseInstant(input.startAt, "Block start"), e = parseInstant(input.endAt, "Block end");
  if (+e <= +s) throw invalid("Block end must be after its start.");
  const reason = reqStr(input.reason, "Reason", 5);
  if (!input.roomId && !input.equipmentId) throw invalid("Choose a room or a piece of equipment to block.");
  return tx(async (c) => {
    let roomId = input.roomId || null;
    const equipmentId = input.equipmentId || null;
    if (equipmentId) {
      const eq = await c.one<{ room_id: string }>("SELECT room_id FROM equipment WHERE id=$1 AND hospital_id=$2", [equipmentId, actor.hospitalId]);
      if (!eq) throw notFound("Equipment");
      if (roomId && roomId !== eq.room_id) throw invalid("That equipment is not in the selected room.");
      if (input.kind === "infection_control" || input.kind === "cleaning") roomId = eq.room_id;
    } else {
      const r = await c.one("SELECT 1 FROM rooms WHERE id=$1 AND hospital_id=$2", [roomId, actor.hospitalId]);
      if (!r) throw notFound("Room");
    }
    const row = await c.one<{ id: string }>(
      `INSERT INTO equipment_maintenance (hospital_id, room_id, equipment_id, kind, start_at, end_at, reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [actor.hospitalId, equipmentId ? (input.kind === "infection_control" || input.kind === "cleaning" ? roomId : null) : roomId, equipmentId, input.kind, s, e, reason, actor.userId || null]);
    const affected = await affectedBookings(c, actor.hospitalId, { roomId: equipmentId ? (input.kind === "infection_control" || input.kind === "cleaning" ? roomId : null) : roomId, equipmentId, from: s, to: e });
    await audit(c, actor, "resource.block.add", "resource_block", row!.id,
      `${label(input.kind)} block ${fmtDateTime(s)}–${fmtTime(e)} added (${affected.length} booking(s) affected)`,
      { roomId, equipmentId, kind: input.kind, reason, affected: affected.map((a) => a.appointment_no) });
    if (input.kind === "breakdown" && equipmentId) {
      await c.query("UPDATE equipment SET status='down' WHERE id=$1 AND status='operational'", [equipmentId]);
      await audit(c, actor, "equipment.update", "equipment", equipmentId, "Equipment marked down (breakdown block)", {});
    }
    await flagAffected(c, actor, affected, `${label(input.kind)} block ${fmtDateTime(s)}–${fmtTime(e)}: ${reason}. Reschedule this booking.`);
    return { id: row!.id, affected: affected.map((a) => ({ id: a.id, appointment_no: a.appointment_no, start_at: a.start_at, status: a.status, patient: a.patient, room: a.room })) };
  });
}

export async function cancelBlock(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "resource.write");
  const why = reqStr(reason, "Reason", 5);
  return tx(async (c) => {
    const b = await c.one<{ id: string; status: string; kind: string; equipment_id: string | null }>(
      "SELECT * FROM equipment_maintenance WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
    if (!b) throw notFound("Resource block");
    if (b.status !== "active") throw invalid(`This block is already ${b.status}.`);
    await c.query("UPDATE equipment_maintenance SET status='cancelled' WHERE id=$1", [id]);
    await audit(c, actor, "resource.block.cancel", "resource_block", id, `${label(b.kind)} block cancelled`, { reason: why });
    return { id };
  });
}

export async function completeBlock(actor: Actor, id: string) {
  assertPerm(actor, "resource.write");
  return tx(async (c) => {
    const b = await c.one<{ status: string; kind: string; equipment_id: string | null }>(
      "SELECT * FROM equipment_maintenance WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
    if (!b) throw notFound("Resource block");
    if (b.status !== "active") throw invalid(`This block is already ${b.status}.`);
    await c.query("UPDATE equipment_maintenance SET status='completed', end_at=LEAST(end_at, now()) WHERE id=$1 AND start_at < now()", [id]);
    await c.query("UPDATE equipment_maintenance SET status='completed' WHERE id=$1", [id]);
    await audit(c, actor, "resource.block.complete", "resource_block", id, `${label(b.kind)} block completed; resource back in service`, {});
    return { id };
  });
}
