import "server-only";
import { DEFAULT_TZ, localDateStr } from "@/lib/time";
import type { Queryable } from "../db";
import { invalid, notFound, notify, notifyPractitioner, notifyStaff, type Actor } from "../core";

/** Appointment statuses that still hold (or may hold) resources. */
export const LIVE_APPT = [
  "BOOKED", "CONFIRMED", "REMINDER_SENT", "ON_HOLD", "CHECKED_IN", "WAITING", "IN_PREPARATION", "READY_FOR_SCAN", "IN_PROGRESS",
] as const;
export const LIVE_APPT_SQL = `(${LIVE_APPT.map((s) => `'${s}'`).join(",")})`;
/** Statuses before the patient arrives (safe to move / bump). */
export const PRE_ARRIVAL = ["BOOKED", "CONFIRMED", "REMINDER_SENT", "ON_HOLD"];

/** 'HH:MM' (24h, 00–23) of an instant in the hospital timezone. */
export function hhmm(d: Date | string, tz = DEFAULT_TZ) {
  const x = d instanceof Date ? d : new Date(d);
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(x);
}
export const toMin = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + (m || 0);
};
export const localDate = (d: Date | string) => localDateStr(d);
export const overlaps = (aS: Date, aE: Date, bS: Date, bE: Date) => +aS < +bE && +bS < +aE;

export function reqStr(v: unknown, field: string, min = 1): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < min) throw invalid(min > 1 ? `${field} is required (at least ${min} characters).` : `${field} is required.`);
  return s;
}
export const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

export function parseInstant(v: unknown, field = "Start time"): Date {
  const d = v instanceof Date ? v : new Date(String(v ?? ""));
  if (Number.isNaN(d.getTime())) throw invalid(`${field} is not a valid date/time.`);
  return d;
}

/** Notify everyone with the MA role plus the staff on an appointment. */
export async function notifyAppointmentStaff(
  c: Queryable, hospitalId: string,
  a: { id: string; radiologist_id?: string | null; technician_id?: string | null },
  title: string, body: string, opts: { priority?: "low" | "normal" | "high" | "critical"; includeMa?: boolean; dedupe?: string } = {},
) {
  const n = { hospitalId, title, body, category: "scheduling", link: `/ma/appointments/${a.id}`, entityType: "appointment", entityId: a.id, priority: opts.priority ?? "normal" };
  await notifyPractitioner(c, a.radiologist_id, { ...n, dedupeKey: opts.dedupe ? `${opts.dedupe}:rad` : undefined });
  await notifyStaff(c, a.technician_id, { ...n, dedupeKey: opts.dedupe ? `${opts.dedupe}:tech` : undefined });
  if (opts.includeMa) await notify(c, { ...n, roleId: "MA", dedupeKey: opts.dedupe ? `${opts.dedupe}:ma` : undefined });
}

export async function loadAppointment(c: Queryable, actor: Actor, id: string, lock = false) {
  const a = await c.one<ApptRow>(
    `SELECT * FROM appointments WHERE id=$1 AND hospital_id=$2 ${lock ? "FOR UPDATE" : ""}`, [id, actor.hospitalId]);
  if (!a) throw notFound("Appointment");
  return a;
}

export type ApptRow = {
  id: string; hospital_id: string; appointment_no: string; order_id: string; patient_id: string; procedure_id: string;
  room_id: string; equipment_id: string | null; radiologist_id: string | null; technician_id: string | null;
  start_at: Date; end_at: Date; status: string; prep_confirmed: boolean; rescheduled_from_id: string | null;
  needs_review: boolean; review_note: string | null; prep_note: string | null; version: number;
};

/** Release the booking ledger for an appointment (cancel / reschedule / no-show / bump). */
export async function releaseResources(c: Queryable, appointmentId: string) {
  await c.query("UPDATE appointment_resources SET released=true WHERE appointment_id=$1 AND NOT released", [appointmentId]);
}

/** Compact before/after diff for audit details. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of Object.keys(after)) {
    const a = before[k] instanceof Date ? (before[k] as Date).toISOString() : before[k] ?? null;
    const b = after[k] instanceof Date ? (after[k] as Date).toISOString() : after[k] ?? null;
    if (String(a) !== String(b)) out[k] = { from: a, to: b };
  }
  return out;
}
