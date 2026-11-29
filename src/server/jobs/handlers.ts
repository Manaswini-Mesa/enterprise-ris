import { addDaysStr, addMinutes, fmtDateTime, localDateStr } from "@/lib/time";
import type { Queryable } from "../db";
import { audit, getSetting, notify, notifyPractitioner, notifyStaff, type Actor } from "../core";
import { closeStudyIfDone, ensureReportingTask, onReportPublished, transition } from "../workflow";
import { MODULE_HANDLERS } from "./handlers-modules";

/** A job handler runs inside one transaction per hospital and returns a human-readable summary. */
export type JobHandler = (c: Queryable, actor: Actor, now: Date) => Promise<string>;

const hourKey = (now: Date) => now.toISOString().slice(0, 13);
const dayKey = (now: Date) => localDateStr(now);

const LIVE_APPT = `('BOOKED','CONFIRMED','REMINDER_SENT','CHECKED_IN','WAITING','IN_PREPARATION','READY_FOR_SCAN','IN_PROGRESS','ON_HOLD')`;

const CORE_HANDLERS: Record<string, JobHandler> = {
  // ---------------------------------------------------------------- Medical administration
  async "ma.calendar_refresh"(c, a, now) {
    const today = dayKey(now);
    const stale = await c.query<{ id: string; appointment_no: string }>(
      `SELECT id, appointment_no FROM appointments WHERE hospital_id=$1 AND status IN ('BOOKED','CONFIRMED','REMINDER_SENT')
       AND (start_at AT TIME ZONE 'Asia/Kolkata')::date < $2::date`, [a.hospitalId, today]);
    if (stale.length) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "MA", priority: "high", category: "schedule",
        title: `${stale.length} past appointment(s) have no outcome recorded`,
        body: `Mark as no-show, reschedule or cancel: ${stale.slice(0, 8).map((s) => s.appointment_no).join(", ")}${stale.length > 8 ? "…" : ""}`,
        link: "/ma/schedule", dedupeKey: `stale-appts:${today}` });
    }
    const confirmed = await c.query(
      `UPDATE appointments SET status='CONFIRMED', updated_at=now(), version=version+1
       WHERE hospital_id=$1 AND status='REMINDER_SENT' AND (start_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date RETURNING id`,
      [a.hospitalId, today]);
    for (const r of confirmed as { id: string }[]) await audit(c, a, "appointment.status", "appointment", r.id, "Calendar refresh: reminder sent → confirmed for today");
    return `${confirmed.length} reminded appointment(s) confirmed for today; ${stale.length} past appointment(s) without outcome flagged.`;
  },

  async "ma.appointment_reminders"(c, a, now) {
    const rows = await c.query<{ id: string; phone: string | null; appointment_no: string; start_at: Date; status: string }>(
      `SELECT ap.id, p.phone, ap.appointment_no, ap.start_at, ap.status FROM appointments ap JOIN patients p ON p.id=ap.patient_id
       WHERE ap.hospital_id=$1 AND ap.status IN ('BOOKED','CONFIRMED') AND ap.reminder_sent_at IS NULL
       AND ap.start_at BETWEEN $2 AND $3`, [a.hospitalId, addMinutes(now, 12 * 60), addMinutes(now, 36 * 60)]);
    let queued = 0;
    for (const r of rows) {
      await transition(c, a, "appointment", r.id, "REMINDER_SENT", { set: { reminder_sent_at: now }, summary: `Reminder queued for ${r.appointment_no}` });
      if (r.phone) {
        await c.query("INSERT INTO outbound_messages (channel, recipient) VALUES ('sms',$1)", [r.phone]);
        queued++;
      }
    }
    return `${rows.length} reminder(s) processed; ${queued} SMS queued (no SMS provider configured — status queued_no_provider).`;
  },

  async "ma.pending_order_alerts"(c, a, now) {
    const hours = await getSetting<number>(c, a.hospitalId, "orders.pending_alert_hours", 4);
    const r = await c.one<{ pending: number; clar: number; unsched: number; emerg: number }>(
      `SELECT count(*) FILTER (WHERE status IN ('NEW','PENDING_VALIDATION') AND created_at < $2)::int pending,
              count(*) FILTER (WHERE status='REQUIRES_CLARIFICATION')::int clar,
              count(*) FILTER (WHERE status='ACCEPTED' AND updated_at < $2)::int unsched,
              count(*) FILTER (WHERE status IN ('NEW','PENDING_VALIDATION','ACCEPTED') AND priority='EMERGENCY')::int emerg
       FROM radiology_orders WHERE hospital_id=$1`, [a.hospitalId, addMinutes(now, -hours * 60)]);
    const total = r!.pending + r!.clar + r!.unsched;
    if (total) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "orders", priority: r!.emerg ? "critical" : "normal",
        title: `${total} order(s) need attention`, body: `Awaiting validation > ${hours}h: ${r!.pending} · Clarification: ${r!.clar} · Accepted, not scheduled: ${r!.unsched}${r!.emerg ? ` · EMERGENCY unscheduled: ${r!.emerg}` : ""}`,
        link: "/ma/orders", dedupeKey: `pending-orders:${hourKey(now)}` });
    }
    return `Pending ${r!.pending}, clarification ${r!.clar}, unscheduled ${r!.unsched}, emergency ${r!.emerg}.`;
  },

  async "ma.doctor_roster_sync"(c, a, now) {
    return rosterSync(c, a, now, "doctor");
  },
  async "ma.technician_roster_sync"(c, a, now) {
    return rosterSync(c, a, now, "technician");
  },

  async "ma.equipment_check"(c, a, now) {
    const changes: string[] = [];
    const eq = await c.query<{ id: string; name: string; status: string; active_kind: string | null }>(
      `SELECT e.id, e.name, e.status,
        (SELECT m.kind FROM equipment_maintenance m WHERE (m.equipment_id=e.id OR m.room_id=e.room_id) AND m.status='active'
          AND m.kind IN ('breakdown','maintenance') AND now() BETWEEN m.start_at AND m.end_at
          ORDER BY CASE m.kind WHEN 'breakdown' THEN 0 ELSE 1 END LIMIT 1) active_kind
       FROM equipment e WHERE e.hospital_id=$1`, [a.hospitalId]);
    for (const e of eq) {
      const target = e.active_kind === "breakdown" ? "down" : e.active_kind === "maintenance" ? "maintenance" : "operational";
      // Only restore to operational automatically if the current status was set by a block.
      if (target !== e.status && (target !== "operational" || e.active_kind === null)) {
        const hadBlock = await c.one("SELECT 1 FROM equipment_maintenance WHERE equipment_id=$1 AND status IN ('active','completed') AND end_at <= now() AND end_at > now() - interval '1 day'", [e.id]);
        if (target === "operational" && !hadBlock) continue; // manual status, leave it
        await c.query("UPDATE equipment SET status=$2 WHERE id=$1", [e.id, target]);
        await audit(c, a, "equipment.status", "equipment", e.id, `${e.name}: ${e.status} → ${target} (automatic, from resource blocks)`);
        await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "equipment", priority: target === "operational" ? "normal" : "high",
          title: `${e.name} is now ${target}`, link: "/ma/resources", dedupeKey: `eq:${e.id}:${target}:${hourKey(now)}` });
        changes.push(`${e.name}→${target}`);
      }
    }
    const ended = await c.query("UPDATE equipment_maintenance SET status='completed' WHERE hospital_id=$1 AND status='active' AND end_at < now() RETURNING id", [a.hospitalId]);
    return `${changes.length ? changes.join(", ") : "No equipment status changes"}; ${ended.length} block(s) completed.`;
  },

  async "ma.maintenance_alerts"(c, a, now) {
    const rows = await c.query<{ block: string; kind: string; reason: string; start_at: Date; n: number; nos: string }>(
      `SELECT m.id block, m.kind, m.reason, m.start_at, count(ap.id)::int n, string_agg(ap.appointment_no, ', ') nos
       FROM equipment_maintenance m
       JOIN appointments ap ON (ap.equipment_id=m.equipment_id OR ap.room_id=m.room_id OR ap.room_id=(SELECT room_id FROM equipment WHERE id=m.equipment_id))
        AND ap.status IN ${LIVE_APPT} AND ap.start_at < m.end_at AND ap.end_at > m.start_at
       WHERE m.hospital_id=$1 AND m.status='active' AND m.start_at < $2 AND m.end_at > now()
       GROUP BY m.id, m.kind, m.reason, m.start_at`, [a.hospitalId, addMinutes(now, 48 * 60)]);
    for (const r of rows) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "equipment", priority: "high",
        title: `${r.n} booking(s) overlap ${r.kind.replace("_", " ")} from ${fmtDateTime(r.start_at)}`,
        body: `${r.reason}. Reschedule: ${r.nos}`, link: "/ma/resources", dedupeKey: `maint-overlap:${r.block}:${r.n}` });
    }
    return `${rows.length} upcoming block(s) overlap live bookings.`;
  },

  async "ma.conflict_detection"(c, a, now) {
    const found: { id: string; no: string; code: string; msg: string }[] = [];
    const appts = await c.query<{ id: string; appointment_no: string; start_at: Date; end_at: Date; radiologist_id: string | null; technician_id: string | null; eq_status: string | null; rad_status: string | null; rad_name: string | null }>(
      `SELECT ap.id, ap.appointment_no, ap.start_at, ap.end_at, ap.radiologist_id, ap.technician_id, e.status eq_status,
              pr.availability_status rad_status, pr.full_name rad_name
       FROM appointments ap LEFT JOIN equipment e ON e.id=ap.equipment_id LEFT JOIN practitioners pr ON pr.id=ap.radiologist_id
       WHERE ap.hospital_id=$1 AND ap.status IN ('BOOKED','CONFIRMED','REMINDER_SENT','ON_HOLD') AND ap.start_at BETWEEN $2 AND $3`,
      [a.hospitalId, now, addMinutes(now, 7 * 1440)]);
    for (const ap of appts) {
      if (ap.eq_status && ap.eq_status !== "operational") found.push({ id: ap.id, no: ap.appointment_no, code: "EQUIPMENT", msg: `scanner is ${ap.eq_status}` });
      if (ap.radiologist_id) {
        const ros = await c.one(
          `SELECT 1 FROM doctor_rosters WHERE practitioner_id=$1 AND status='scheduled' AND start_at <= $2 AND end_at >= $3`,
          [ap.radiologist_id, ap.start_at, ap.end_at]);
        if (!ros) found.push({ id: ap.id, no: ap.appointment_no, code: "RADIOLOGIST", msg: `${ap.rad_name} not rostered/available` });
      }
      if (ap.technician_id) {
        const ros = await c.one(
          `SELECT 1 FROM technician_rosters WHERE staff_id=$1 AND status='scheduled' AND start_at <= $2 AND end_at >= $3`,
          [ap.technician_id, ap.start_at, ap.end_at]);
        if (!ros) found.push({ id: ap.id, no: ap.appointment_no, code: "TECHNICIAN", msg: "technician not on shift" });
      }
    }
    const doubles = await c.query<{ id: string; appointment_no: string; rtype: string }>(
      `SELECT DISTINCT ap.id, ap.appointment_no, r1.resource_type rtype FROM appointment_resources r1
       JOIN appointment_resources r2 ON r1.resource_type=r2.resource_type AND r1.resource_id=r2.resource_id AND r1.id<>r2.id
        AND NOT r1.released AND NOT r2.released AND r1.start_at < r2.end_at AND r2.start_at < r1.end_at
       JOIN appointments ap ON ap.id=r1.appointment_id
       WHERE ap.hospital_id=$1 AND ap.start_at > $2 AND ap.override_reason IS NULL`, [a.hospitalId, now]);
    for (const d of doubles) found.push({ id: d.id, no: d.appointment_no, code: `DOUBLE_${d.rtype.toUpperCase()}`, msg: `${d.rtype} double-booked` });
    for (const f of found) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "schedule", priority: "high",
        title: `Scheduling conflict: ${f.no}`, body: f.msg, link: `/ma/appointments/${f.id}`, dedupeKey: `conflict:${f.id}:${f.code}` });
    }
    return `${appts.length} upcoming booking(s) checked; ${found.length} conflict(s) found.`;
  },

  async "ma.delayed_patient_alerts"(c, a, now) {
    const late = await getSetting<number>(c, a.hospitalId, "scheduling.late_threshold_min", 15);
    const wait = await getSetting<number>(c, a.hospitalId, "scheduling.wait_alert_min", 30);
    const notArrived = await c.query<{ id: string; appointment_no: string; full_name: string }>(
      `SELECT ap.id, ap.appointment_no, p.full_name FROM appointments ap JOIN patients p ON p.id=ap.patient_id
       WHERE ap.hospital_id=$1 AND ap.status IN ('BOOKED','CONFIRMED','REMINDER_SENT') AND ap.start_at < $2 AND ap.start_at > $3`,
      [a.hospitalId, addMinutes(now, -late), addMinutes(now, -12 * 60)]);
    const waiting = await c.query<{ id: string; appointment_no: string; full_name: string }>(
      `SELECT ap.id, ap.appointment_no, p.full_name FROM appointments ap JOIN patients p ON p.id=ap.patient_id
       JOIN patient_checkins ci ON ci.appointment_id=ap.id
       WHERE ap.hospital_id=$1 AND ap.status IN ('CHECKED_IN','WAITING') AND GREATEST(ci.checked_in_at, ap.start_at) < $2`,
      [a.hospitalId, addMinutes(now, -wait)]);
    for (const r of notArrived) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "schedule", priority: "normal",
        title: `Patient not arrived: ${r.full_name}`, body: `${r.appointment_no} started over ${late} min ago without check-in.`, link: `/ma/appointments/${r.id}`, dedupeKey: `late:${r.id}` });
    }
    for (const r of waiting) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "schedule", priority: "high",
        title: `Long wait: ${r.full_name}`, body: `${r.appointment_no} waiting more than ${wait} min.`, link: `/ma/appointments/${r.id}`, dedupeKey: `wait:${r.id}` });
    }
    return `${notArrived.length} not arrived, ${waiting.length} waiting too long.`;
  },

  async "ma.uncompleted_investigation_alerts"(c, a, now) {
    const over = await getSetting<number>(c, a.hospitalId, "scheduling.overrun_alert_min", 30);
    const rows = await c.query<{ id: string; appointment_no: string; technician_id: string | null }>(
      `SELECT id, appointment_no, technician_id FROM appointments WHERE hospital_id=$1 AND status='IN_PROGRESS' AND end_at < $2`,
      [a.hospitalId, addMinutes(now, -over)]);
    for (const r of rows) {
      const n = { hospitalId: a.hospitalId, category: "schedule", priority: "high" as const, title: `Scan overrunning: ${r.appointment_no}`,
        body: `In progress more than ${over} min beyond expected end. Complete the scan or record the delay.`, link: `/ma/appointments/${r.id}`, dedupeKey: `overrun:${r.id}` };
      await notify(c, { ...n, roleId: "MA" });
      await notifyStaff(c, r.technician_id, { ...n, dedupeKey: `overrun-tech:${r.id}` });
    }
    return `${rows.length} overrunning investigation(s).`;
  },

  // ---------------------------------------------------------------- Reporting
  async "rad.task_generation"(c, a) {
    const orphans = await c.query<{ id: string }>(
      `SELECT s.id FROM studies s WHERE s.hospital_id=$1 AND s.status='IMAGES_AVAILABLE'
       AND NOT EXISTS (SELECT 1 FROM reporting_tasks t WHERE t.study_id=s.id AND t.status<>'CANCELLED')`, [a.hospitalId]);
    let created = 0;
    for (const s of orphans) if ((await ensureReportingTask(c, a, s.id)).created) created++;
    const missing = await c.query<{ id: string; accession_no: string }>(
      `SELECT id, accession_no FROM studies WHERE hospital_id=$1 AND status='COMPLETED' AND images_status IN ('pending','missing','partial')
       AND completed_at < now() - interval '30 minutes'`, [a.hospitalId]);
    for (const s of missing) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "imaging", priority: "high",
        title: `Images not received: ${s.accession_no}`, body: "Scan completed but images have not arrived. Check modality/PACS transfer, then mark images received.",
        link: `/radiology/studies/${s.id}`, dedupeKey: `missing-img:${s.id}` });
    }
    return `${created} missing reporting task(s) created; ${missing.length} study(ies) still without images.`;
  },

  async "rad.unassigned_alerts"(c, a, now) {
    const rows = await c.query<{ n: number; emerg: number; soon: number }>(
      `SELECT count(*)::int n, count(*) FILTER (WHERE priority='EMERGENCY')::int emerg,
              count(*) FILTER (WHERE sla_due_at < $2)::int soon
       FROM reporting_tasks WHERE hospital_id=$1 AND status='UNASSIGNED'`, [a.hospitalId, addMinutes(now, 120)]);
    const r = rows[0];
    if (r.n) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "REPORTING_COORDINATOR", category: "reporting", priority: r.emerg ? "critical" : r.soon ? "high" : "normal",
        title: `${r.n} unassigned reporting task(s)`, body: `${r.emerg} emergency · ${r.soon} due within 2 h or overdue`, link: "/radiology/worklist?assigned=unassigned",
        dedupeKey: `unassigned:${hourKey(now)}` });
    }
    return `${r.n} unassigned (${r.emerg} emergency, ${r.soon} due soon/overdue).`;
  },

  async "rad.sla_monitor"(c, a, now) {
    const rows = await c.query<{ id: string; assigned_to: string | null; accession_no: string; priority: string }>(
      `SELECT t.id, t.assigned_to, s.accession_no, t.priority FROM reporting_tasks t JOIN studies s ON s.id=t.study_id
       WHERE t.hospital_id=$1 AND t.status NOT IN ('COMPLETED','CANCELLED') AND t.sla_due_at < $2`, [a.hospitalId, now]);
    for (const t of rows) {
      const n = { hospitalId: a.hospitalId, category: "reporting", priority: (t.priority === "ROUTINE" ? "high" : "critical") as "high" | "critical",
        title: `Report overdue: ${t.accession_no}`, body: `${t.priority} study past its reporting SLA.`, link: "/radiology/worklist?overdue=1" };
      await notifyPractitioner(c, t.assigned_to, { ...n, dedupeKey: `sla-rad:${t.id}:${dayKey(now)}` });
    }
    if (rows.length) {
      await notify(c, { hospitalId: a.hospitalId, roleId: "DEPT_HEAD", category: "reporting", priority: "high",
        title: `${rows.length} report(s) past SLA`, link: "/radiology/worklist?overdue=1", dedupeKey: `sla-head:${hourKey(now)}` });
    }
    return `${rows.length} overdue reporting task(s).`;
  },

  async "rad.critical_escalation"(c, a, now) {
    const ackMin = await getSetting<number>(c, a.hospitalId, "critical.ack_minutes", 30);
    const chain = await getSetting<string[]>(c, a.hospitalId, "critical.escalation_chain", ["Referring doctor", "Department head", "Medical superintendent"]);
    const due = await c.query<{ id: string; status: string; escalation_level: number; category: string }>(
      `SELECT id, status, escalation_level, category FROM critical_findings
       WHERE hospital_id=$1 AND status IN ('OPEN','NOTIFIED','ESCALATED') AND ack_due_at < $2 FOR UPDATE`, [a.hospitalId, now]);
    for (const f of due) {
      const level = f.escalation_level + 1;
      const target = chain[Math.min(level, chain.length - 1)];
      await transition(c, a, "critical_finding", f.id, "ESCALATED", {
        allowSame: true, set: { escalation_level: level, ack_due_at: addMinutes(now, ackMin) },
        summary: `Critical finding not acknowledged in time — escalated to level ${level} (${target})`,
      });
      await c.query(
        `INSERT INTO critical_notifications (critical_finding_id, notified_person, notified_role, method, escalation_level, notes)
         VALUES ($1,$2,$3,'secure_message',$4,'Automatic escalation: acknowledgement not received within the configured window. Awaiting acknowledgement.')`,
        [f.id, target, `Escalation level ${level}`, level]);
      await notify(c, { hospitalId: a.hospitalId, roleId: "DEPT_HEAD", category: "critical", priority: "critical",
        title: `Critical finding unacknowledged: ${f.category}`, body: `Escalated to level ${level} (${target}). Contact the clinical team and record acknowledgement.`,
        link: "/radiology/critical", dedupeKey: `crit-esc:${f.id}:${level}` });
    }
    return `${due.length} critical finding(s) escalated.`;
  },

  async "rad.publication_retry"(c, a) {
    const rows = await c.query<{ id: string; study_id: string; report_no: string }>(
      `SELECT id, study_id, report_no FROM radiology_reports WHERE hospital_id=$1 AND status='FINALIZED' AND publish_error IS NOT NULL`, [a.hospitalId]);
    for (const r of rows) {
      await transition(c, a, "report", r.id, "PUBLISHED", { set: { published_at: new Date(), publish_error: null },
        summary: `Report ${r.report_no} published on retry (delivered internally; external HIS delivery pending configuration)` });
      await onReportPublished(c, a, r.id);
      await closeStudyIfDone(c, a, r.study_id);
    }
    return `${rows.length} report(s) published on retry.`;
  },

  // ---------------------------------------------------------------- Summaries & closure
  async "summary.ma_daily"(c, a, now) {
    const d = dayKey(now);
    const r = (await c.one<Record<string, number>>(
      `SELECT count(*)::int total,
        count(*) FILTER (WHERE status='SCAN_COMPLETED')::int completed,
        count(*) FILTER (WHERE status='CANCELLED')::int cancelled,
        count(*) FILTER (WHERE status='NO_SHOW')::int no_show,
        count(*) FILTER (WHERE status IN ${LIVE_APPT})::int open
       FROM appointments WHERE hospital_id=$1 AND (start_at AT TIME ZONE 'Asia/Kolkata')::date=$2::date`, [a.hospitalId, d]))!;
    const body = `Appointments ${r.total} · completed ${r.completed} · cancelled ${r.cancelled} · no-show ${r.no_show} · still open ${r.open}`;
    await notify(c, { hospitalId: a.hospitalId, roleId: "MA", category: "summary", title: `Daily operations summary ${d}`, body, link: "/ma", dedupeKey: `sum-ma:${d}` });
    return body;
  },
  async "summary.department_daily"(c, a, now) {
    const d = dayKey(now);
    const r = (await c.one<Record<string, number>>(
      `SELECT (SELECT count(*) FROM radiology_reports WHERE hospital_id=$1 AND (published_at AT TIME ZONE 'Asia/Kolkata')::date=$2::date)::int published,
              (SELECT count(*) FROM reporting_tasks WHERE hospital_id=$1 AND status NOT IN ('COMPLETED','CANCELLED'))::int open_tasks,
              (SELECT count(*) FROM reporting_tasks WHERE hospital_id=$1 AND status NOT IN ('COMPLETED','CANCELLED') AND sla_due_at < now())::int overdue,
              (SELECT count(*) FROM critical_findings WHERE hospital_id=$1 AND status<>'RESOLVED')::int open_crit,
              (SELECT count(*) FROM peer_review_cases WHERE hospital_id=$1 AND status NOT IN ('CLOSED','CANCELLED'))::int open_peer`, [a.hospitalId, d]))!;
    const body = `Published today ${r.published} · open tasks ${r.open_tasks} (overdue ${r.overdue}) · open critical findings ${r.open_crit} · open peer reviews ${r.open_peer}`;
    await notify(c, { hospitalId: a.hospitalId, roleId: "DEPT_HEAD", category: "summary", title: `Department summary ${d}`, body, link: "/radiology", dedupeKey: `sum-dept:${d}` });
    return body;
  },
  async "case.closure"(c, a) {
    const rows = await c.query<{ id: string }>("SELECT id FROM studies WHERE hospital_id=$1 AND status='REPORTED'", [a.hospitalId]);
    let closed = 0;
    for (const s of rows) if (await closeStudyIfDone(c, a, s.id)) closed++;
    return `${closed} of ${rows.length} reported case(s) closed.`;
  },
};

/** Extend rosters 14 days ahead from the same weekday one week earlier, and sync today's availability. */
async function rosterSync(c: Queryable, a: Actor, now: Date, kind: "doctor" | "technician") {
  const table = kind === "doctor" ? "doctor_rosters" : "technician_rosters";
  const fk = kind === "doctor" ? "practitioner_id" : "staff_id";
  const people = kind === "doctor" ? "practitioners" : "staff";
  const today = dayKey(now);
  let created = 0;
  for (let d = 0; d <= 14; d++) {
    const date = addDaysStr(today, d);
    const src = addDaysStr(date, -7);
    const extra = kind === "technician" ? ", room_id" : "";
    const ins = await c.query(
      `INSERT INTO ${table} (${fk}, work_date, start_at, end_at, break_start, break_end, shift_type, status${extra})
       SELECT r.${fk}, $2::date, r.start_at + interval '7 days', r.end_at + interval '7 days', r.break_start + interval '7 days',
              r.break_end + interval '7 days', r.shift_type, 'scheduled'${extra ? ", r.room_id" : ""}
       FROM ${table} r JOIN ${people} p ON p.id=r.${fk}
       WHERE p.hospital_id=$1 AND r.work_date=$3::date AND r.status IN ('scheduled','leave','sick','swapped')
       AND NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.${fk}=r.${fk} AND x.work_date=$2::date) RETURNING id`,
      [a.hospitalId, date, src]);
    created += ins.length;
  }
  // Availability from today's roster (leave/sick); restore people whose leave has ended.
  const sync = await c.query<{ id: string; full_name: string; old: string; new: string }>(
    `WITH t AS (
       SELECT p.id, p.full_name, p.availability_status old,
         CASE WHEN EXISTS (SELECT 1 FROM ${table} r WHERE r.${fk}=p.id AND r.work_date=$2::date AND r.status='sick') THEN 'sick'
              WHEN EXISTS (SELECT 1 FROM ${table} r WHERE r.${fk}=p.id AND r.work_date=$2::date AND r.status='leave') THEN 'on_leave'
              WHEN p.availability_status IN ('sick','on_leave') THEN 'available'
              ELSE p.availability_status END new
       FROM ${people} p WHERE p.hospital_id=$1 ${kind === "technician" ? "AND p.kind='technician'" : ""})
     UPDATE ${people} p SET availability_status=t.new FROM t WHERE p.id=t.id AND t.old<>t.new RETURNING p.id, t.full_name, t.old, t.new`,
    [a.hospitalId, today]);
  for (const s of sync) await audit(c, a, `${kind}.availability`, kind === "doctor" ? "practitioner" : "staff", s.id, `${s.full_name}: ${s.old} → ${s.new} (roster sync)`);
  return `${created} roster row(s) generated; ${sync.length} availability change(s).`;
}

export const HANDLERS: Record<string, JobHandler> = { ...CORE_HANDLERS, ...MODULE_HANDLERS };
