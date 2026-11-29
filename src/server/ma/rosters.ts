import "server-only";
import { addDaysStr, fmtDateTime, fmtTime, localDateStr, zonedInstant } from "@/lib/time";
import { tx, type Queryable } from "../db";
import { AppError, assertPerm, audit, invalid, notFound, notify, type Actor } from "../core";
import { LIVE_APPT_SQL, notifyAppointmentStaff, optStr, reqStr, type ApptRow } from "./common";
import { reassignStaffOnAppointment } from "./scheduling";

/** Doctor and technician rosters: shifts, leave/sickness, swaps, temporary replacement, on-call, availability. */

export type RosterKind = "doctor" | "tech";
const T = (k: RosterKind) => k === "doctor"
  ? { table: "doctor_rosters", col: "practitioner_id", repl: "replacement_practitioner_id", people: "practitioners", apptCol: "radiologist_id", res: "radiologist" as const, quals: "modalities" }
  : { table: "technician_rosters", col: "staff_id", repl: "replacement_staff_id", people: "staff", apptCol: "technician_id", res: "technician" as const, quals: "qualifications" };
const SHIFT_TYPES = ["day", "evening", "night", "on_call"];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

type RosterRow = {
  id: string; person_id: string; work_date: string; start_at: Date; end_at: Date; break_start: Date | null; break_end: Date | null;
  shift_type: string; status: string; replacement_id: string | null; notes: string | null; room_id?: string | null;
};

async function loadRoster(c: Queryable, actor: Actor, kind: RosterKind, id: string) {
  const t = T(kind);
  const r = await c.one<RosterRow & { hospital_id: string; person_name: string }>(
    `SELECT r.*, r.${t.col} person_id, r.${t.repl} replacement_id, p.hospital_id, p.full_name person_name
     FROM ${t.table} r JOIN ${t.people} p ON p.id=r.${t.col} WHERE r.id=$1 FOR UPDATE OF r`, [id]);
  if (!r || r.hospital_id !== actor.hospitalId) throw notFound("Roster shift");
  return r;
}

/** Shifts in [from, to] (dates inclusive) with person names. */
export async function listRoster(actor: Actor, kind: RosterKind, from: string, to: string) {
  assertPerm(actor, "roster.read");
  const t = T(kind);
  return tx(async (c) => {
    const people = await c.query<{ id: string; full_name: string; quals: string[]; availability_status: string; on_call?: boolean; is_senior?: boolean }>(
      `SELECT id, full_name, ${t.quals} quals, availability_status ${kind === "doctor" ? ", on_call, is_senior" : ""}
       FROM ${t.people} WHERE hospital_id=$1 ${kind === "tech" ? "AND kind='technician'" : ""} ORDER BY full_name`, [actor.hospitalId]);
    const shifts = await c.query<RosterRow & { replacement_name: string | null; room: string | null; bookings: number }>(
      `SELECT r.id, r.${t.col} person_id, r.work_date, r.start_at, r.end_at, r.break_start, r.break_end, r.shift_type, r.status, r.notes,
         r.${t.repl} replacement_id, rp.full_name replacement_name, ${kind === "tech" ? "rm.code" : "NULL"} room,
         (SELECT count(*)::int FROM appointments a WHERE a.${t.apptCol}=r.${t.col} AND a.status IN ${LIVE_APPT_SQL}
            AND a.start_at < r.end_at AND a.end_at > r.start_at) bookings
       FROM ${t.table} r JOIN ${t.people} p ON p.id=r.${t.col} LEFT JOIN ${t.people} rp ON rp.id=r.${t.repl}
       ${kind === "tech" ? "LEFT JOIN rooms rm ON rm.id=r.room_id" : ""}
       WHERE p.hospital_id=$1 AND r.work_date BETWEEN $2 AND $3 AND r.status <> 'cancelled' ORDER BY r.start_at`,
      [actor.hospitalId, from, to]);
    return { people, shifts };
  });
}

function shiftTimes(date: string, start: string, end: string, bs?: string | null, be?: string | null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw invalid("Choose a valid date.");
  if (!HHMM.test(start) || !HHMM.test(end)) throw invalid("Shift start and end must be HH:MM.");
  const s = zonedInstant(date, start);
  let e = zonedInstant(date, end);
  if (+e <= +s) e = zonedInstant(addDaysStr(date, 1), end); // overnight shift
  let bS: Date | null = null, bE: Date | null = null;
  if (bs && be) {
    if (!HHMM.test(bs) || !HHMM.test(be)) throw invalid("Break times must be HH:MM.");
    bS = zonedInstant(date, bs); bE = zonedInstant(date, be);
    if (+bS < +s) { bS = zonedInstant(addDaysStr(date, 1), bs); bE = zonedInstant(addDaysStr(date, 1), be); }
    if (+bE <= +bS || +bS < +s || +bE > +e) throw invalid("The break must fall inside the shift.");
  }
  return { s, e, bS, bE };
}

export async function addShift(actor: Actor, kind: RosterKind, input: {
  personId: string; date: string; start: string; end: string; breakStart?: string | null; breakEnd?: string | null; shiftType?: string; roomId?: string | null; notes?: string | null;
}) {
  assertPerm(actor, "roster.write");
  const t = T(kind);
  const type = input.shiftType || "day";
  if (!SHIFT_TYPES.includes(type)) throw invalid("Invalid shift type.");
  const { s, e, bS, bE } = shiftTimes(input.date, input.start, input.end, optStr(input.breakStart), optStr(input.breakEnd));
  return tx(async (c) => {
    const p = await c.one<{ full_name: string }>(`SELECT full_name FROM ${t.people} WHERE id=$1 AND hospital_id=$2`, [input.personId, actor.hospitalId]);
    if (!p) throw notFound(kind === "doctor" ? "Radiologist" : "Technician");
    const clash = await c.one<{ start_at: Date; end_at: Date }>(
      `SELECT start_at, end_at FROM ${t.table} WHERE ${t.col}=$1 AND status IN ('scheduled','leave','sick') AND start_at < $3 AND end_at > $2`,
      [input.personId, s, e]);
    if (clash) throw new AppError("ROSTER_OVERLAP", `${p.full_name} already has a shift ${fmtDateTime(clash.start_at)}–${fmtTime(clash.end_at)} overlapping this one.`, 409);
    const cols = [t.col, "work_date", "start_at", "end_at", "break_start", "break_end", "shift_type", "notes"];
    const vals: unknown[] = [input.personId, input.date, s, e, bS, bE, type, optStr(input.notes)];
    if (kind === "tech") { cols.push("room_id"); vals.push(input.roomId || null); }
    const row = await c.one<{ id: string }>(
      `INSERT INTO ${t.table} (${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`, vals);
    await audit(c, actor, "roster.add", t.table, row!.id, `Shift added for ${p.full_name}: ${fmtDateTime(s)}–${fmtTime(e)} (${type})`, { kind, date: input.date });
    return { id: row!.id };
  });
}

export async function editShift(actor: Actor, kind: RosterKind, id: string, input: {
  start: string; end: string; breakStart?: string | null; breakEnd?: string | null; shiftType?: string; notes?: string | null;
}) {
  assertPerm(actor, "roster.write");
  const t = T(kind);
  return tx(async (c) => {
    const r = await loadRoster(c, actor, kind, id);
    if (r.status !== "scheduled") throw invalid(`This shift is “${r.status}”; mark the person available again before editing times.`);
    const { s, e, bS, bE } = shiftTimes(r.work_date, input.start, input.end, optStr(input.breakStart), optStr(input.breakEnd));
    const type = input.shiftType || r.shift_type;
    if (!SHIFT_TYPES.includes(type)) throw invalid("Invalid shift type.");
    const clash = await c.one(
      `SELECT 1 FROM ${t.table} WHERE ${t.col}=$1 AND id<>$4 AND status IN ('scheduled','leave','sick') AND start_at < $3 AND end_at > $2`,
      [r.person_id, s, e, id]);
    if (clash) throw new AppError("ROSTER_OVERLAP", "The new times overlap another shift for the same person.", 409);
    await c.query(`UPDATE ${t.table} SET start_at=$2, end_at=$3, break_start=$4, break_end=$5, shift_type=$6, notes=coalesce($7, notes) WHERE id=$1`,
      [id, s, e, bS, bE, type, optStr(input.notes)]);
    // Bookings that fell out of the new window become conflicts.
    const uncovered = await c.query<ApptRow>(
      `SELECT * FROM appointments WHERE ${t.apptCol}=$1 AND status IN ${LIVE_APPT_SQL} AND start_at < $3 AND end_at > $2
       AND (start_at < $4 OR end_at > $5)`, [r.person_id, r.start_at, r.end_at, s, e]);
    await flag(c, actor, uncovered, `${r.person_name}'s shift on ${r.work_date} changed to ${input.start}–${input.end}; this booking is no longer covered.`);
    await audit(c, actor, "roster.edit", t.table, id, `Shift for ${r.person_name} on ${r.work_date} changed`, {
      from: { start: r.start_at, end: r.end_at }, to: { start: s, end: e }, uncovered: uncovered.map((a) => a.appointment_no),
    });
    return { id, affected: uncovered.map((a) => ({ id: a.id, appointment_no: a.appointment_no, start_at: a.start_at })) };
  });
}

async function flag(c: Queryable, actor: Actor, list: ApptRow[], note: string) {
  for (const a of list) {
    await c.query("UPDATE appointments SET needs_review=true, review_note=$2, updated_at=now() WHERE id=$1", [a.id, note]);
    await audit(c, actor, "appointment.flag_review", "appointment", a.id, `${a.appointment_no} flagged: ${note}`, {});
  }
  if (list.length) {
    await notify(c, {
      hospitalId: actor.hospitalId, roleId: "MA", category: "staffing", priority: "high",
      title: `${list.length} booking${list.length > 1 ? "s" : ""} affected by a roster change`, body: note, link: "/ma?attention=review",
    });
  }
}

/** Keep practitioners/staff.availability_status in step with today's roster. */
export async function syncAvailability(c: Queryable, kind: RosterKind, personId: string) {
  const t = T(kind);
  const today = localDateStr();
  const r = await c.one<{ status: string }>(
    `SELECT status FROM ${t.table} WHERE ${t.col}=$1 AND work_date=$2 AND status IN ('leave','sick','scheduled') ORDER BY (status='scheduled') LIMIT 1`, [personId, today]);
  const status = r?.status === "sick" ? "sick" : r?.status === "leave" ? "on_leave" : "available";
  const cur = await c.one<{ availability_status: string }>(`SELECT availability_status FROM ${t.people} WHERE id=$1`, [personId]);
  if (cur && cur.availability_status !== status && !(cur.availability_status === "off_duty" && status === "available")) {
    await c.query(`UPDATE ${t.people} SET availability_status=$2 WHERE id=$1`, [personId, status]);
  }
  return status;
}

/** Mark a shift as leave or sick. Live bookings in that window are listed, flagged and notified. */
export async function markAbsence(actor: Actor, kind: RosterKind, rosterId: string, status: "leave" | "sick", note: string) {
  assertPerm(actor, "roster.write");
  if (!["leave", "sick"].includes(status)) throw invalid("Choose leave or sick.");
  const why = reqStr(note, "Note", 3);
  const t = T(kind);
  return tx(async (c) => {
    const r = await loadRoster(c, actor, kind, rosterId);
    if (r.status !== "scheduled") throw invalid(`This shift is already “${r.status}”.`);
    await c.query(`UPDATE ${t.table} SET status=$2, notes=$3 WHERE id=$1`, [rosterId, status, why]);
    const affected = await c.query<ApptRow>(
      `SELECT * FROM appointments WHERE ${t.apptCol}=$1 AND status IN ${LIVE_APPT_SQL} AND start_at < $3 AND end_at > $2 ORDER BY start_at`,
      [r.person_id, r.start_at, r.end_at]);
    await flag(c, actor, affected, `${r.person_name} is ${status === "sick" ? "sick" : "on leave"} on ${r.work_date}. Assign a replacement or reschedule.`);
    await syncAvailability(c, kind, r.person_id);
    await audit(c, actor, `roster.${status}`, t.table, rosterId, `${r.person_name} marked ${status} for ${r.work_date}`,
      { note: why, affected: affected.map((a) => a.appointment_no) });
    return { id: rosterId, affected: affected.map((a) => ({ id: a.id, appointment_no: a.appointment_no, start_at: a.start_at })) };
  });
}

/** Undo leave/sick (person is back). */
export async function markAvailable(actor: Actor, kind: RosterKind, rosterId: string) {
  assertPerm(actor, "roster.write");
  const t = T(kind);
  return tx(async (c) => {
    const r = await loadRoster(c, actor, kind, rosterId);
    if (!["leave", "sick"].includes(r.status)) throw invalid("Only leave or sick shifts can be restored.");
    if (r.replacement_id) throw invalid("A replacement is covering this shift; remove the replacement arrangement first by editing the replacement's shift.");
    await c.query(`UPDATE ${t.table} SET status='scheduled' WHERE id=$1`, [rosterId]);
    await syncAvailability(c, kind, r.person_id);
    await audit(c, actor, "roster.restore", t.table, rosterId, `${r.person_name} available again on ${r.work_date}`, {});
    return { id: rosterId };
  });
}

async function moveBookings(c: Queryable, actor: Actor, kind: RosterKind, fromId: string, toId: string, s: Date, e: Date) {
  const t = T(kind);
  const list = await c.query<ApptRow>(
    `SELECT * FROM appointments WHERE ${t.apptCol}=$1 AND status IN ${LIVE_APPT_SQL} AND status<>'IN_PROGRESS' AND start_at < $3 AND end_at > $2 ORDER BY start_at`,
    [fromId, s, e]);
  const moved: string[] = [], flagged: { appointment_no: string; reason: string }[] = [];
  for (const a of list) {
    const r = await reassignStaffOnAppointment(c, actor, a, t.res, toId);
    if (r.ok) {
      moved.push(a.appointment_no);
      if (a.needs_review) await c.query("UPDATE appointments SET needs_review=false, review_note=NULL WHERE id=$1", [a.id]);
      const fresh = (await c.one<ApptRow>("SELECT * FROM appointments WHERE id=$1", [a.id]))!;
      await notifyAppointmentStaff(c, actor.hospitalId, kind === "doctor" ? { id: a.id, radiologist_id: toId } : { id: a.id, technician_id: toId },
        `You have been assigned ${a.appointment_no}`, `${fmtDateTime(fresh.start_at)} (cover arrangement).`);
    } else {
      const reason = r.conflicts.map((x) => x.message).join(" ");
      flagged.push({ appointment_no: a.appointment_no, reason });
      await c.query("UPDATE appointments SET needs_review=true, review_note=$2 WHERE id=$1", [a.id, `Cover could not be assigned: ${reason}`]);
    }
  }
  return { moved, flagged };
}

/** Temporary replacement for a leave/sick shift: record cover and reassign affected bookings in one transaction. */
export async function assignReplacement(actor: Actor, kind: RosterKind, rosterId: string, replacementId: string, note?: string | null) {
  assertPerm(actor, "roster.write");
  const t = T(kind);
  return tx(async (c) => {
    const r = await loadRoster(c, actor, kind, rosterId);
    if (!["leave", "sick"].includes(r.status)) throw invalid("Mark the shift as leave or sick before assigning a replacement.");
    if (replacementId === r.person_id) throw invalid("The replacement must be a different person.");
    const rep = await c.one<{ full_name: string }>(`SELECT full_name FROM ${t.people} WHERE id=$1 AND hospital_id=$2`, [replacementId, actor.hospitalId]);
    if (!rep) throw notFound("Replacement");
    const own = await c.one(`SELECT 1 FROM ${t.table} WHERE ${t.col}=$1 AND status IN ('leave','sick') AND start_at < $3 AND end_at > $2`, [replacementId, r.start_at, r.end_at]);
    if (own) throw invalid(`${rep.full_name} is also absent during this shift.`);
    await c.query(`UPDATE ${t.table} SET ${t.repl}=$2, notes=concat_ws(' · ', notes, $3::text) WHERE id=$1`, [rosterId, replacementId, `Covered by ${rep.full_name}${optStr(note) ? `: ${optStr(note)}` : ""}`]);
    const res = await moveBookings(c, actor, kind, r.person_id, replacementId, r.start_at, r.end_at);
    await audit(c, actor, "roster.replacement", t.table, rosterId, `${rep.full_name} covers ${r.person_name} on ${r.work_date}`, { ...res, note: optStr(note) });
    return res;
  });
}

/** Swap two shifts between two people (same kind). Bookings follow the shift; unmovable ones are flagged. */
export async function swapShifts(actor: Actor, kind: RosterKind, rosterIdA: string, rosterIdB: string, note: string) {
  assertPerm(actor, "roster.write");
  const why = reqStr(note, "Swap reason", 3);
  const t = T(kind);
  return tx(async (c) => {
    const a = await loadRoster(c, actor, kind, rosterIdA);
    const b = await loadRoster(c, actor, kind, rosterIdB);
    if (a.person_id === b.person_id) throw invalid("Choose shifts belonging to two different people.");
    if (a.status !== "scheduled" || b.status !== "scheduled") throw invalid("Only scheduled shifts can be swapped.");
    // Neither person may end up with overlapping shifts.
    for (const [who, shift, other] of [[a.person_id, b, a], [b.person_id, a, b]] as const) {
      const clash = await c.one(`SELECT 1 FROM ${t.table} WHERE ${t.col}=$1 AND id<>$4 AND status IN ('scheduled','leave','sick') AND start_at < $3 AND end_at > $2`,
        [who, shift.start_at, shift.end_at, other.id]);
      if (clash) throw new AppError("ROSTER_OVERLAP", "The swap would give someone two overlapping shifts.", 409);
    }
    await c.query(`UPDATE ${t.table} SET ${t.col}=$2, notes=concat_ws(' · ', notes, $3::text) WHERE id=$1`, [a.id, b.person_id, `Swapped with ${a.person_name}: ${why}`]);
    await c.query(`UPDATE ${t.table} SET ${t.col}=$2, notes=concat_ws(' · ', notes, $3::text) WHERE id=$1`, [b.id, a.person_id, `Swapped with ${b.person_name}: ${why}`]);
    const r1 = await moveBookings(c, actor, kind, a.person_id, b.person_id, a.start_at, a.end_at);
    const r2 = await moveBookings(c, actor, kind, b.person_id, a.person_id, b.start_at, b.end_at);
    await audit(c, actor, "roster.swap", t.table, a.id, `${a.person_name} (${a.work_date}) ⇄ ${b.person_name} (${b.work_date})`, { reason: why, a: r1, b: r2, otherRosterId: b.id });
    return { moved: [...r1.moved, ...r2.moved], flagged: [...r1.flagged, ...r2.flagged] };
  });
}

export async function toggleOnCall(actor: Actor, practitionerId: string, on: boolean) {
  assertPerm(actor, "roster.write");
  return tx(async (c) => {
    const p = await c.one<{ full_name: string }>("SELECT full_name FROM practitioners WHERE id=$1 AND hospital_id=$2", [practitionerId, actor.hospitalId]);
    if (!p) throw notFound("Radiologist");
    await c.query("UPDATE practitioners SET on_call=$2 WHERE id=$1", [practitionerId, on]);
    await audit(c, actor, "roster.on_call", "practitioner", practitionerId, `${p.full_name} ${on ? "set on call" : "removed from on-call"}`, {});
    return { id: practitionerId };
  });
}

export async function setAvailability(actor: Actor, kind: RosterKind, personId: string, status: string) {
  assertPerm(actor, "roster.write");
  if (!["available", "on_leave", "sick", "off_duty"].includes(status)) throw invalid("Invalid availability status.");
  const t = T(kind);
  return tx(async (c) => {
    const p = await c.one<{ full_name: string; availability_status: string }>(`SELECT full_name, availability_status FROM ${t.people} WHERE id=$1 AND hospital_id=$2`, [personId, actor.hospitalId]);
    if (!p) throw notFound("Person");
    await c.query(`UPDATE ${t.people} SET availability_status=$2 WHERE id=$1`, [personId, status]);
    await audit(c, actor, "roster.availability", t.people, personId, `${p.full_name}: ${p.availability_status} → ${status}`, {});
    return { id: personId };
  });
}

/** Re-sync every person's availability with today's roster (button on the roster page). */
export async function syncAllAvailability(actor: Actor) {
  assertPerm(actor, "roster.write");
  return tx(async (c) => {
    let changed = 0;
    for (const kind of ["doctor", "tech"] as RosterKind[]) {
      const t = T(kind);
      const people = await c.query<{ id: string; availability_status: string }>(`SELECT id, availability_status FROM ${t.people} WHERE hospital_id=$1`, [actor.hospitalId]);
      for (const p of people) if ((await syncAvailability(c, kind, p.id)) !== p.availability_status && p.availability_status !== "off_duty") changed++;
    }
    await audit(c, actor, "roster.sync", "roster", null, `Availability synced with today's roster (${changed} change(s))`, {});
    return { changed, message: `Availability synced (${changed} change${changed === 1 ? "" : "s"}).` };
  });
}
