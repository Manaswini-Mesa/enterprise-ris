import "server-only";
import { label } from "@/lib/workflow-states";
import { tx, type Queryable } from "../db";
import { AppError, assertPerm, audit, getSetting, invalid, nextNo, notFound, notify, type Actor } from "../core";
import { transition } from "../workflow";
import { LIVE_APPT_SQL, diff, notifyAppointmentStaff, optStr, releaseResources, reqStr, type ApptRow } from "./common";

/** Imaging order lifecycle: create → validate/accept (or clarify / reject / hold) → schedule → … → cancel. */

export type OrderInput = {
  patientId: string;
  procedureId: string;
  referringDoctor: string;
  clinicalIndication: string;
  priority?: string;
  laterality?: string;
  bodyPart?: string | null;
  contrastRequired?: boolean;
  specialPreparation?: string | null;
  requestedCompletionDate?: string | null;
  clinicalNotes?: string | null;
  submitForValidation?: boolean;
};

const PRIORITIES = ["ROUTINE", "URGENT", "EMERGENCY"];
const LATERALITY = ["LEFT", "RIGHT", "BILATERAL", "NA"];

type OrderRow = {
  id: string; order_no: string; hospital_id: string; patient_id: string; procedure_id: string; priority: string; status: string;
  referring_doctor: string; clinical_indication: string; laterality: string; body_part: string; contrast_required: boolean;
  special_preparation: string | null; requested_completion_date: string | null; clinical_notes: string | null; version: number;
};

async function loadOrder(c: Queryable, actor: Actor, id: string) {
  const o = await c.one<OrderRow>("SELECT * FROM radiology_orders WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
  if (!o) throw notFound("Order");
  return o;
}
async function activeAppointment(c: Queryable, orderId: string) {
  return c.one<ApptRow>(`SELECT * FROM appointments WHERE order_id=$1 AND status IN ${LIVE_APPT_SQL} ORDER BY start_at DESC LIMIT 1`, [orderId]);
}

export async function createOrder(actor: Actor, input: OrderInput) {
  assertPerm(actor, "order.write");
  const priority = input.priority || "ROUTINE";
  if (!PRIORITIES.includes(priority)) throw invalid("Priority must be routine, urgent or emergency.");
  const laterality = input.laterality || "NA";
  if (!LATERALITY.includes(laterality)) throw invalid("Laterality must be left, right, bilateral or not applicable.");
  const referring = reqStr(input.referringDoctor, "Referring doctor", 2);
  const indication = reqStr(input.clinicalIndication, "Clinical indication", 5);
  const due = optStr(input.requestedCompletionDate);
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw invalid("Requested completion date must be a valid date.");
  return tx(async (c) => {
    const p = await c.one<{ id: string; status: string; mrn: string; full_name: string; allergies: string | null }>(
      "SELECT id, status, mrn, full_name, allergies FROM patients WHERE id=$1 AND hospital_id=$2", [reqStr(input.patientId, "Patient"), actor.hospitalId]);
    if (!p) throw notFound("Patient");
    if (p.status !== "active") throw invalid(`Patient record ${p.mrn} is ${p.status}; order against the surviving record.`);
    const proc = await c.one<{ id: string; name: string; body_part: string; requires_contrast: boolean; requires_prep: boolean; prep_instructions: string | null; is_active: boolean; modality_id: string }>(
      "SELECT * FROM procedures WHERE id=$1 AND hospital_id=$2", [reqStr(input.procedureId, "Procedure"), actor.hospitalId]);
    if (!proc || !proc.is_active) throw invalid("Choose an active procedure.");
    const warnings: string[] = [];
    const dup = await c.one<{ order_no: string }>(
      `SELECT order_no FROM radiology_orders WHERE patient_id=$1 AND procedure_id=$2 AND status NOT IN ('CANCELLED')
       AND created_at > now() - interval '14 days' LIMIT 1`, [p.id, proc.id]);
    if (dup) warnings.push(`Same examination was already ordered for this patient within 14 days (${dup.order_no}). Validator should check for duplication.`);
    const contrast = input.contrastRequired ?? proc.requires_contrast;
    if (contrast && p.allergies && /contrast/i.test(p.allergies)) warnings.push(`Patient has a recorded contrast allergy: ${p.allergies}.`);
    const orderNo = await nextNo(c, "ORD");
    const initial = input.submitForValidation === false ? "NEW" : "PENDING_VALIDATION";
    const row = await c.one<{ id: string }>(
      `INSERT INTO radiology_orders (hospital_id, order_no, patient_id, procedure_id, referring_doctor, body_part, laterality, clinical_indication,
         priority, contrast_required, special_preparation, requested_completion_date, clinical_notes, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [actor.hospitalId, orderNo, p.id, proc.id, referring, optStr(input.bodyPart) ?? proc.body_part, laterality, indication, priority, contrast,
        optStr(input.specialPreparation) ?? (proc.requires_prep ? proc.prep_instructions : null), due, optStr(input.clinicalNotes), initial, actor.userId || null]);
    await audit(c, actor, "order.create", "order", row!.id, `Order ${orderNo} created: ${proc.name} for ${p.mrn} (${label(priority)})`,
      { patientId: p.id, procedureId: proc.id, priority, warnings });
    let status = initial;
    if (priority === "EMERGENCY" && (await getSetting<boolean>(c, actor.hospitalId, "orders.emergency_bypass_validation", false))) {
      await transition(c, actor, "order", row!.id, "ACCEPTED", {
        set: { validated_by: actor.userId || null, validated_at: new Date() },
        summary: `Order ${orderNo} auto-accepted: emergency validation bypass`, details: { exception: "orders.emergency_bypass_validation" },
      });
      await audit(c, actor, "order.emergency_bypass", "order", row!.id, `Emergency order ${orderNo} bypassed validation (setting enabled)`, {});
      status = "ACCEPTED";
    }
    await notify(c, {
      hospitalId: actor.hospitalId, roleId: "MA", category: "orders", priority: priority === "EMERGENCY" ? "critical" : priority === "URGENT" ? "high" : "normal",
      title: status === "ACCEPTED" ? `Emergency order ${orderNo} ready to schedule` : `Order ${orderNo} awaiting validation`,
      body: `${proc.name} for ${p.full_name}`, link: `/ma/orders/${row!.id}`, entityType: "order", entityId: row!.id, dedupeKey: `order-new:${row!.id}`,
    });
    return { id: row!.id, orderNo, status, warnings };
  });
}

/** Edit an order. Allowed before the scan starts; once scheduled, procedure/priority changes flag the appointment. */
export async function updateOrder(actor: Actor, id: string, patch: Partial<OrderInput> & { version?: number }) {
  assertPerm(actor, "order.write");
  return tx(async (c) => {
    const o = await loadOrder(c, actor, id);
    if (["IN_PROGRESS", "COMPLETED", "CANCELLED"].includes(o.status)) {
      throw new AppError("ORDER_LOCKED", `Order ${o.order_no} is “${label(o.status)}” and can no longer be edited.`, 409);
    }
    if (patch.version != null && Number(patch.version) !== o.version) {
      throw new AppError("STALE", `Order ${o.order_no} was changed by someone else. Reload to see the latest version, then re-apply your edit.`, 409);
    }
    const next: Record<string, unknown> = {};
    if (patch.procedureId !== undefined) {
      const proc = await c.one<{ id: string; is_active: boolean }>("SELECT id, is_active FROM procedures WHERE id=$1 AND hospital_id=$2", [patch.procedureId, actor.hospitalId]);
      if (!proc?.is_active) throw invalid("Choose an active procedure.");
      next.procedure_id = proc.id;
    }
    if (patch.priority !== undefined) {
      if (!PRIORITIES.includes(patch.priority)) throw invalid("Priority must be routine, urgent or emergency.");
      next.priority = patch.priority;
    }
    if (patch.laterality !== undefined) {
      if (!LATERALITY.includes(patch.laterality)) throw invalid("Invalid laterality.");
      next.laterality = patch.laterality;
    }
    if (patch.referringDoctor !== undefined) next.referring_doctor = reqStr(patch.referringDoctor, "Referring doctor", 2);
    if (patch.clinicalIndication !== undefined) next.clinical_indication = reqStr(patch.clinicalIndication, "Clinical indication", 5);
    if (patch.bodyPart !== undefined) next.body_part = reqStr(patch.bodyPart, "Body part");
    if (patch.contrastRequired !== undefined) next.contrast_required = !!patch.contrastRequired;
    if (patch.specialPreparation !== undefined) next.special_preparation = optStr(patch.specialPreparation);
    if (patch.requestedCompletionDate !== undefined) next.requested_completion_date = optStr(patch.requestedCompletionDate);
    if (patch.clinicalNotes !== undefined) next.clinical_notes = optStr(patch.clinicalNotes);
    const changes = diff(o, next);
    const keys = Object.keys(changes);
    if (!keys.length) return { id, changed: 0, flagged: null };
    await c.query(`UPDATE radiology_orders SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(", ")}, updated_at=now(), version=version+1 WHERE id=$1`,
      [id, ...keys.map((k) => next[k])]);
    let flagged: string | null = null;
    if (o.status === "SCHEDULED" && (changes.procedure_id || changes.priority)) {
      const a = await activeAppointment(c, id);
      if (a) {
        const note = `Order changed after scheduling (${keys.filter((k) => k === "procedure_id" || k === "priority").join(", ")}). Check duration, room and preparation.`;
        await c.query("UPDATE appointments SET needs_review=true, review_note=$2, procedure_id=coalesce($3, procedure_id), updated_at=now() WHERE id=$1",
          [a.id, note, (next.procedure_id as string) ?? null]);
        await audit(c, actor, "appointment.flag_review", "appointment", a.id, `${a.appointment_no} flagged for review: ${note}`, { changes });
        await notifyAppointmentStaff(c, actor.hospitalId, a, `Order ${o.order_no} changed after scheduling`, note, { priority: "high", includeMa: true });
        flagged = a.appointment_no;
      }
    }
    await audit(c, actor, "order.update", "order", id, `Order ${o.order_no} edited (${keys.join(", ")})`, { changes, flaggedAppointment: flagged });
    return { id, changed: keys.length, flagged };
  });
}

export async function submitOrder(actor: Actor, id: string) {
  assertPerm(actor, "order.write");
  return tx(async (c) => {
    const o = await loadOrder(c, actor, id);
    await transition(c, actor, "order", id, "PENDING_VALIDATION", { summary: `Order ${o.order_no} submitted for validation` });
    return { id };
  });
}

export async function acceptOrder(actor: Actor, id: string, note?: string | null) {
  assertPerm(actor, "order.validate");
  return tx(async (c) => {
    const o = await loadOrder(c, actor, id);
    await transition(c, actor, "order", id, "ACCEPTED", {
      set: { validated_by: actor.userId || null, validated_at: new Date(), clarification_note: null },
      summary: `Order ${o.order_no} validated and accepted`, details: { note: optStr(note) },
    });
    return { id };
  });
}

export async function requestClarification(actor: Actor, id: string, note: string) {
  assertPerm(actor, "order.validate");
  const why = reqStr(note, "Clarification note", 5);
  return tx(async (c) => {
    const o = await loadOrder(c, actor, id);
    await transition(c, actor, "order", id, "REQUIRES_CLARIFICATION", { set: { clarification_note: why }, details: { note: why } });
    await notify(c, { hospitalId: actor.hospitalId, roleId: "FRONT_DESK", category: "orders", title: `Order ${o.order_no} needs clarification`, body: why, link: `/ma/orders/${id}`, entityType: "order", entityId: id });
    return { id };
  });
}

export async function rejectOrder(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "order.validate");
  const why = reqStr(reason, "Rejection reason", 5);
  return tx(async (c) => {
    const o = await loadOrder(c, actor, id);
    if (!["NEW", "PENDING_VALIDATION", "REQUIRES_CLARIFICATION", "ON_HOLD"].includes(o.status)) {
      throw new AppError("INVALID_TRANSITION", `Order ${o.order_no} is “${label(o.status)}”; only orders awaiting validation can be rejected. Cancel it instead.`, 409);
    }
    await transition(c, actor, "order", id, "CANCELLED", {
      set: { rejection_reason: why, cancel_reason: `Rejected at validation: ${why}` }, summary: `Order ${o.order_no} rejected`, details: { reason: why },
    });
    return { id };
  });
}

export async function holdOrder(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "order.validate");
  const why = reqStr(reason, "Hold reason", 5);
  return tx(async (c) => {
    const o = await loadOrder(c, actor, id);
    const a = o.status === "SCHEDULED" ? await activeAppointment(c, id) : null;
    await transition(c, actor, "order", id, "ON_HOLD", { set: { clarification_note: `On hold: ${why}` }, details: { reason: why } });
    if (a) {
      await transition(c, actor, "appointment", a.id, "ON_HOLD", { set: { review_note: `Order on hold: ${why}`, needs_review: true } });
      await notifyAppointmentStaff(c, actor.hospitalId, a, `Appointment ${a.appointment_no} on hold`, why);
    }
    return { id };
  });
}

/** Release an order hold → back to validation (never validated) or accepted. */
export async function releaseOrderHold(actor: Actor, id: string) {
  assertPerm(actor, "order.validate");
  return tx(async (c) => {
    const o = await c.one<OrderRow & { validated_at: Date | null }>("SELECT * FROM radiology_orders WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
    if (!o) throw notFound("Order");
    await transition(c, actor, "order", id, o.validated_at ? "ACCEPTED" : "PENDING_VALIDATION", { set: { clarification_note: null } });
    return { id };
  });
}

/** Cancel an order; any live appointment is cancelled and its resources released in the same transaction. */
export async function cancelOrder(actor: Actor, id: string, reason: string) {
  assertPerm(actor, "order.write");
  const why = reqStr(reason, "Cancellation reason", 5);
  return tx(async (c) => {
    const o = await loadOrder(c, actor, id);
    const a = await activeAppointment(c, id);
    if (a) {
      if (["IN_PROGRESS"].includes(a.status)) throw new AppError("SCAN_IN_PROGRESS", `${a.appointment_no} is being scanned now; the order cannot be cancelled.`, 409);
      await transition(c, actor, "appointment", a.id, "CANCELLED", { set: { cancel_reason: `Order cancelled: ${why}`, needs_review: false } });
      await releaseResources(c, a.id);
      await notifyAppointmentStaff(c, actor.hospitalId, a, `Appointment ${a.appointment_no} cancelled`, `Order ${o.order_no} cancelled: ${why}`, { includeMa: true });
    }
    await transition(c, actor, "order", id, "CANCELLED", { set: { cancel_reason: why }, details: { reason: why, appointmentCancelled: a?.appointment_no ?? null } });
    return { id, appointmentCancelled: a?.appointment_no ?? null };
  });
}

export async function listOrders(actor: Actor, f: { status?: string; priority?: string; modality?: string; q?: string; patientId?: string } = {}) {
  assertPerm(actor, "order.read");
  const params: unknown[] = [actor.hospitalId];
  const where = ["o.hospital_id=$1"];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace("?", `$${params.length}`)); };
  if (f.status === "UNSCHEDULED") where.push("o.status IN ('NEW','PENDING_VALIDATION','ACCEPTED','REQUIRES_CLARIFICATION','ON_HOLD')");
  else if (f.status) add("o.status=?", f.status);
  if (f.priority) add("o.priority=?", f.priority);
  if (f.modality) add("pr.modality_id=?", f.modality);
  if (f.patientId) add("o.patient_id=?", f.patientId);
  if (f.q) {
    params.push(f.q.toLowerCase());
    const n = `$${params.length}`;
    where.push(`(lower(o.order_no) LIKE '%'||${n}||'%' OR lower(p.full_name) LIKE '%'||${n}||'%' OR lower(p.mrn) LIKE '%'||${n}||'%')`);
  }
  return tx((c) => c.query<{
    id: string; order_no: string; status: string; priority: string; created_at: Date; patient_id: string; patient: string; mrn: string;
    procedure: string; modality_id: string; referring_doctor: string; next_appt: Date | null; appt_id: string | null;
  }>(
    `SELECT o.id, o.order_no, o.status, o.priority, o.created_at, p.id patient_id, p.full_name patient, p.mrn, pr.name procedure, pr.modality_id,
       o.referring_doctor, a.start_at next_appt, a.id appt_id
     FROM radiology_orders o JOIN patients p ON p.id=o.patient_id JOIN procedures pr ON pr.id=o.procedure_id
     LEFT JOIN LATERAL (SELECT id, start_at FROM appointments x WHERE x.order_id=o.id AND x.status IN ${LIVE_APPT_SQL} ORDER BY start_at DESC LIMIT 1) a ON true
     WHERE ${where.join(" AND ")}
     ORDER BY CASE o.priority WHEN 'EMERGENCY' THEN 0 WHEN 'URGENT' THEN 1 ELSE 2 END, o.created_at DESC LIMIT 1000`, params));
}

export async function getOrder(actor: Actor, id: string) {
  assertPerm(actor, "order.read");
  return tx(async (c) => {
    const o = await c.one<OrderRow & {
      created_at: Date; updated_at: Date; validated_at: Date | null; validator: string | null; creator: string | null; rejection_reason: string | null;
      clarification_note: string | null; cancel_reason: string | null; patient: string; mrn: string; dob: string | null; gender: string; allergies: string | null;
      safety_info: string | null; procedure: string; modality_id: string; duration_min: number; requires_prep: boolean; prep_instructions: string | null; is_temporary: boolean;
    }>(
      `SELECT o.*, p.full_name patient, p.mrn, p.dob, p.gender, p.allergies, p.safety_info, p.is_temporary, pr.name procedure, pr.modality_id, pr.duration_min,
         pr.requires_prep, pr.prep_instructions, v.full_name validator, cu.full_name creator
       FROM radiology_orders o JOIN patients p ON p.id=o.patient_id JOIN procedures pr ON pr.id=o.procedure_id
       LEFT JOIN users v ON v.id=o.validated_by LEFT JOIN users cu ON cu.id=o.created_by
       WHERE o.id=$1 AND o.hospital_id=$2`, [id, actor.hospitalId]);
    if (!o) throw notFound("Order");
    const appts = await c.query<{ id: string; appointment_no: string; status: string; start_at: Date; end_at: Date; room: string; needs_review: boolean; review_note: string | null }>(
      `SELECT a.id, a.appointment_no, a.status, a.start_at, a.end_at, r.name room, a.needs_review, a.review_note
       FROM appointments a JOIN rooms r ON r.id=a.room_id WHERE a.order_id=$1 ORDER BY a.created_at DESC`, [id]);
    const history = await c.query<{ id: number; action: string; summary: string; user_name: string | null; created_at: Date }>(
      "SELECT id, action, summary, user_name, created_at FROM audit_logs WHERE entity_type='order' AND entity_id=$1 ORDER BY created_at DESC LIMIT 100", [id]);
    return { order: o, appointments: appts, history };
  });
}
