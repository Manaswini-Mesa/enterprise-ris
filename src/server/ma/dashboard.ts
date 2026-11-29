import "server-only";
import { localDateStr } from "@/lib/time";
import { tx } from "../db";
import { assertPerm, getSetting, type Actor } from "../core";
import { LIVE_APPT_SQL } from "./common";

/** Medical-administration KPIs and attention lists, all computed live. */

const TODAY = `(a.start_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date`;

export async function maKpis(actor: Actor) {
  assertPerm(actor, "schedule.read");
  const today = localDateStr();
  return tx(async (c) => {
    const H = actor.hospitalId;
    const late = await getSetting<number>(c, H, "scheduling.late_threshold_min", 15);
    const a = (await c.one<Record<string, number>>(
      `SELECT count(*) FILTER (WHERE a.status NOT IN ('RESCHEDULED'))::int total,
         count(*) FILTER (WHERE ci.id IS NOT NULL)::int checked_in,
         count(*) FILTER (WHERE a.status IN ('CHECKED_IN','WAITING','IN_PREPARATION','READY_FOR_SCAN'))::int waiting,
         count(*) FILTER (WHERE a.status='IN_PROGRESS')::int in_scan,
         count(*) FILTER (WHERE a.status='SCAN_COMPLETED')::int completed,
         count(*) FILTER (WHERE a.status='CANCELLED')::int cancelled,
         count(*) FILTER (WHERE a.status='NO_SHOW')::int no_show,
         count(*) FILTER (WHERE a.status IN ('BOOKED','CONFIRMED','REMINDER_SENT') AND a.start_at < now() - make_interval(mins => $3))::int delayed,
         count(*) FILTER (WHERE o.priority='EMERGENCY' AND a.status NOT IN ('RESCHEDULED','CANCELLED'))::int emergency
       FROM appointments a JOIN radiology_orders o ON o.id=a.order_id LEFT JOIN patient_checkins ci ON ci.appointment_id=a.id
       WHERE a.hospital_id=$1 AND ${TODAY}`, [H, today, late]))!;
    const rooms = (await c.one<{ total: number; available: number; occupied: number; down: number }>(
      `SELECT count(*)::int total,
         count(*) FILTER (WHERE r.maintenance_status='operational' AND r.is_active AND NOT blocked AND NOT busy)::int available,
         count(*) FILTER (WHERE busy)::int occupied,
         count(*) FILTER (WHERE r.maintenance_status<>'operational' OR NOT r.is_active OR blocked)::int down
       FROM (SELECT r.*,
         EXISTS (SELECT 1 FROM equipment_maintenance m WHERE m.status='active' AND m.room_id=r.id AND now() BETWEEN m.start_at AND m.end_at)
           OR NOT EXISTS (SELECT 1 FROM equipment e WHERE e.room_id=r.id AND e.status='operational'
             AND NOT EXISTS (SELECT 1 FROM equipment_maintenance m WHERE m.status='active' AND m.equipment_id=e.id AND now() BETWEEN m.start_at AND m.end_at)) blocked,
         EXISTS (SELECT 1 FROM appointments a WHERE a.room_id=r.id AND a.status='IN_PROGRESS') busy
         FROM rooms r WHERE r.hospital_id=$1) r`, [H]))!;
    const docs = (await c.one<{ n: number; rostered: number }>(
      `SELECT count(DISTINCT p.id) FILTER (WHERE p.availability_status='available')::int n, count(DISTINCT p.id)::int rostered
       FROM practitioners p JOIN doctor_rosters r ON (r.practitioner_id=p.id AND r.status='scheduled') OR (r.replacement_practitioner_id=p.id AND r.status IN ('leave','sick'))
       WHERE p.hospital_id=$1 AND now() BETWEEN r.start_at AND r.end_at`, [H]))!;
    const techs = (await c.one<{ n: number }>(
      `SELECT count(DISTINCT s.id) FILTER (WHERE s.availability_status='available')::int n
       FROM staff s JOIN technician_rosters r ON (r.staff_id=s.id AND r.status='scheduled') OR (r.replacement_staff_id=s.id AND r.status IN ('leave','sick'))
       WHERE s.hospital_id=$1 AND now() BETWEEN r.start_at AND r.end_at`, [H]))!;
    const orders = (await c.one<{ pending: number; to_schedule: number; validation: number }>(
      `SELECT count(*) FILTER (WHERE status IN ('NEW','PENDING_VALIDATION','ACCEPTED'))::int pending,
         count(*) FILTER (WHERE status='ACCEPTED')::int to_schedule,
         count(*) FILTER (WHERE status IN ('NEW','PENDING_VALIDATION'))::int validation
       FROM radiology_orders WHERE hospital_id=$1`, [H]))!;
    const unassigned = (await c.one<{ n: number }>("SELECT count(*)::int n FROM reporting_tasks WHERE hospital_id=$1 AND status='UNASSIGNED'", [H]))!.n;
    const review = (await c.one<{ n: number }>(
      `SELECT count(*)::int n FROM appointments WHERE hospital_id=$1 AND needs_review AND status IN ${LIVE_APPT_SQL}`, [H]))!.n;
    return { today, lateThreshold: late, appts: a, rooms, doctorsAvailable: docs.n, techniciansAvailable: techs.n, orders, unassignedStudies: unassigned, needsReview: review };
  });
}

export type AttentionItem = { kind: string; severity: "crit" | "warn"; title: string; detail: string; href: string; at: Date | null };

/** Things the MA should act on now. */
export async function needsAttention(actor: Actor): Promise<AttentionItem[]> {
  assertPerm(actor, "schedule.read");
  const today = localDateStr();
  return tx(async (c) => {
    const H = actor.hospitalId;
    const late = await getSetting<number>(c, H, "scheduling.late_threshold_min", 15);
    const pendingHours = await getSetting<number>(c, H, "orders.pending_alert_hours", 4);
    const items: AttentionItem[] = [];
    const delayed = await c.query<{ id: string; appointment_no: string; patient: string; start_at: Date; room: string }>(
      `SELECT a.id, a.appointment_no, p.full_name patient, a.start_at, r.code room FROM appointments a JOIN patients p ON p.id=a.patient_id JOIN rooms r ON r.id=a.room_id
       WHERE a.hospital_id=$1 AND ${TODAY} AND a.status IN ('BOOKED','CONFIRMED','REMINDER_SENT') AND a.start_at < now() - make_interval(mins => $3) ORDER BY a.start_at`,
      [H, today, late]);
    for (const d of delayed) items.push({ kind: "Delayed", severity: "warn", title: `${d.patient} not checked in`, detail: `${d.appointment_no} · ${d.room}`, href: `/ma/appointments/${d.id}`, at: d.start_at });
    const conflicts = await c.query<{ id: string; appointment_no: string; patient: string; start_at: Date; why: string }>(
      `SELECT a.id, a.appointment_no, p.full_name patient, a.start_at,
         CASE WHEN e.status<>'operational' THEN e.name||' is '||e.status
              WHEN r.maintenance_status<>'operational' THEN r.name||' is '||r.maintenance_status
              WHEN EXISTS (SELECT 1 FROM equipment_maintenance m WHERE m.status='active' AND (m.equipment_id=a.equipment_id OR m.room_id=a.room_id)
                AND m.start_at < a.end_at AND m.end_at > a.start_at) THEN 'Resource block overlaps this booking'
              WHEN EXISTS (SELECT 1 FROM doctor_rosters dr WHERE dr.practitioner_id=a.radiologist_id AND dr.status IN ('leave','sick')
                AND dr.replacement_practitioner_id IS NULL AND dr.start_at < a.end_at AND dr.end_at > a.start_at) THEN 'Assigned radiologist is on leave / sick'
              WHEN EXISTS (SELECT 1 FROM technician_rosters tr WHERE tr.staff_id=a.technician_id AND tr.status IN ('leave','sick')
                AND tr.replacement_staff_id IS NULL AND tr.start_at < a.end_at AND tr.end_at > a.start_at) THEN 'Assigned technician is on leave / sick'
              ELSE coalesce(a.review_note, 'Flagged for review') END why
       FROM appointments a JOIN patients p ON p.id=a.patient_id JOIN rooms r ON r.id=a.room_id LEFT JOIN equipment e ON e.id=a.equipment_id
       WHERE a.hospital_id=$1 AND a.status IN ${LIVE_APPT_SQL} AND a.status<>'IN_PROGRESS' AND a.end_at > now() AND (
         a.needs_review OR e.status<>'operational' OR r.maintenance_status<>'operational'
         OR EXISTS (SELECT 1 FROM equipment_maintenance m WHERE m.status='active' AND (m.equipment_id=a.equipment_id OR m.room_id=a.room_id)
              AND m.start_at < a.end_at AND m.end_at > a.start_at)
         OR EXISTS (SELECT 1 FROM doctor_rosters dr WHERE dr.practitioner_id=a.radiologist_id AND dr.status IN ('leave','sick') AND dr.replacement_practitioner_id IS NULL
              AND dr.start_at < a.end_at AND dr.end_at > a.start_at)
         OR EXISTS (SELECT 1 FROM technician_rosters tr WHERE tr.staff_id=a.technician_id AND tr.status IN ('leave','sick') AND tr.replacement_staff_id IS NULL
              AND tr.start_at < a.end_at AND tr.end_at > a.start_at))
       ORDER BY a.start_at LIMIT 50`, [H]);
    for (const x of conflicts) items.push({ kind: "Conflict", severity: "crit", title: `${x.appointment_no}: ${x.patient}`, detail: x.why, href: `/ma/appointments/${x.id}`, at: x.start_at });
    const pend = await c.query<{ id: string; order_no: string; patient: string; created_at: Date; priority: string; status: string }>(
      `SELECT o.id, o.order_no, p.full_name patient, o.created_at, o.priority, o.status FROM radiology_orders o JOIN patients p ON p.id=o.patient_id
       WHERE o.hospital_id=$1 AND (o.status IN ('NEW','PENDING_VALIDATION') OR (o.status='ACCEPTED' AND o.priority<>'ROUTINE'))
       ORDER BY CASE o.priority WHEN 'EMERGENCY' THEN 0 WHEN 'URGENT' THEN 1 ELSE 2 END, o.created_at LIMIT 30`, [H]);
    for (const o of pend) {
      const old = Date.now() - +new Date(o.created_at) > pendingHours * 3600_000;
      items.push({
        kind: o.status === "ACCEPTED" ? "To schedule" : "Validation", severity: o.priority === "EMERGENCY" || old ? "crit" : "warn",
        title: `${o.order_no}: ${o.patient}`, detail: `${o.priority === "ROUTINE" ? "Routine" : o.priority.toLowerCase()} · ${o.status === "ACCEPTED" ? "accepted, not scheduled" : "awaiting validation"}${old ? ` > ${pendingHours} h` : ""}`,
        href: `/ma/orders/${o.id}`, at: o.created_at,
      });
    }
    const merges = await c.query<{ target_patient_id: string; source_mrn: string; target_mrn: string; created_at: Date }>(
      `SELECT m.target_patient_id, s.mrn source_mrn, t.mrn target_mrn, m.created_at FROM patient_merge_requests m
       JOIN patients s ON s.id=m.source_patient_id JOIN patients t ON t.id=m.target_patient_id WHERE m.hospital_id=$1 AND m.status='requested'`, [H]);
    for (const m of merges) items.push({ kind: "Merge", severity: "warn", title: `Merge ${m.source_mrn} → ${m.target_mrn}`, detail: "Awaiting second-person approval", href: `/ma/patients/${m.target_patient_id}`, at: m.created_at });
    const temps = await c.query<{ id: string; mrn: string; full_name: string; created_at: Date }>(
      "SELECT id, mrn, full_name, created_at FROM patients WHERE hospital_id=$1 AND is_temporary AND status='active'", [H]);
    for (const t of temps) items.push({ kind: "Identity", severity: "warn", title: `${t.full_name} (${t.mrn})`, detail: "Temporary identity awaiting reconciliation", href: `/ma/patients/${t.id}`, at: t.created_at });
    return items;
  });
}

/** Room status strip: status label + current and next patient. */
export async function roomStatus(actor: Actor) {
  assertPerm(actor, "schedule.read");
  return tx((c) => c.query<{
    id: string; code: string; name: string; modality_id: string; maintenance_status: string; is_active: boolean; block_kind: string | null; block_until: Date | null;
    eq_down: number; eq_total: number; current_patient: string | null; current_appt: string | null; current_status: string | null;
    next_patient: string | null; next_appt: string | null; next_start: Date | null; open_time: string; close_time: string;
  }>(
    `SELECT r.id, r.code, r.name, r.modality_id, r.maintenance_status, r.is_active, r.open_time, r.close_time,
       blk.kind block_kind, blk.end_at block_until,
       (SELECT count(*)::int FROM equipment e WHERE e.room_id=r.id AND e.status<>'operational') eq_down,
       (SELECT count(*)::int FROM equipment e WHERE e.room_id=r.id) eq_total,
       cur.patient current_patient, cur.id current_appt, cur.status current_status,
       nxt.patient next_patient, nxt.id next_appt, nxt.start_at next_start
     FROM rooms r
     LEFT JOIN LATERAL (SELECT m.kind, m.end_at FROM equipment_maintenance m WHERE m.status='active' AND (m.room_id=r.id OR m.equipment_id IN (SELECT id FROM equipment WHERE room_id=r.id))
        AND now() BETWEEN m.start_at AND m.end_at ORDER BY m.end_at DESC LIMIT 1) blk ON true
     LEFT JOIN LATERAL (SELECT a.id, a.status, p.full_name patient FROM appointments a JOIN patients p ON p.id=a.patient_id
        WHERE a.room_id=r.id AND a.status IN ('IN_PROGRESS','READY_FOR_SCAN') ORDER BY (a.status='IN_PROGRESS') DESC, a.start_at LIMIT 1) cur ON true
     LEFT JOIN LATERAL (SELECT a.id, a.start_at, p.full_name patient FROM appointments a JOIN patients p ON p.id=a.patient_id
        WHERE a.room_id=r.id AND a.status IN ('BOOKED','CONFIRMED','REMINDER_SENT','CHECKED_IN','WAITING','IN_PREPARATION') AND a.start_at > now() - interval '30 minutes'
        AND (a.start_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date ORDER BY a.start_at LIMIT 1) nxt ON true
     WHERE r.hospital_id=$1 ORDER BY r.code`, [actor.hospitalId]));
}
