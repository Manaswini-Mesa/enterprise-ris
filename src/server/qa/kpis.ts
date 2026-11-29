import "server-only";
import { db, tx, type Queryable } from "../db";
import { assertPerm, type Actor } from "../core";
import { assertDate, daysBetween, rangeInstants } from "./common";

/**
 * QA key performance indicators — every number is computed from stored records.
 *
 * Stable public API (reused by analytics and the daily KPI job):
 *
 *   computeKpis(c: Queryable, hospitalId: string, opts: { from: string; to: string; modalityId?: string | null }): Promise<KpiResult>
 *
 *   - `from` / `to` are local dates 'YYYY-MM-DD' (hospital timezone), inclusive.
 *     Instants: zonedInstant(from,"00:00") ≤ t < zonedInstant(to + 1 day,"00:00").
 *   - `modalityId` (e.g. "CT") filters every KPI where meaningful.
 *   - Each KPI is a KpiValue { key, label, value, unit, numerator, denominator, missing?, note? }.
 *     When the denominator is 0 (no data), `value` is null and `missing` explains why — nothing is invented.
 *
 *   snapshotKpis(c: Queryable, hospitalId: string, date: string): Promise<{ date; metrics; summary }>
 *     Upserts the KPIs for one local day into kpi_snapshots (idempotent).
 */

export type KpiValue = {
  key: string;
  label: string;
  value: number | null;
  unit: "%" | "count" | "min" | "h" | "/h";
  numerator: number | null;
  denominator: number | null;
  missing?: string;
  note?: string;
};
export type RoomUtilRow = { id: string; code: string; name: string; modalityId: string; bookedMin: number; operatingMin: number; utilization: number | null };
export type EquipmentUtilRow = RoomUtilRow & { roomCode: string; downtimeH: number };
export type KpiResult = {
  period: { from: string; to: string; modalityId: string | null };
  operational: KpiValue[];
  clinical: KpiValue[];
  resource: KpiValue[];
  rooms: RoomUtilRow[];
  equipment: EquipmentUtilRow[];
  generatedAt: string;
};

const r1 = (n: number) => Math.round(n * 10) / 10;

function ratio(key: string, label: string, num: number, den: number, missing: string, note?: string): KpiValue {
  return den > 0
    ? { key, label, unit: "%", numerator: num, denominator: den, value: r1((num / den) * 100), ...(note ? { note } : {}) }
    : { key, label, unit: "%", numerator: num, denominator: den, value: null, missing, ...(note ? { note } : {}) };
}
function count(key: string, label: string, n: number, den: number | null = null, note?: string): KpiValue {
  return { key, label, unit: "count", value: n, numerator: n, denominator: den, ...(note ? { note } : {}) };
}

export async function computeKpis(
  c: Queryable, hospitalId: string, opts: { from: string; to: string; modalityId?: string | null },
): Promise<KpiResult> {
  const from = assertDate(opts.from, "From date");
  const to = assertDate(opts.to, "To date");
  const mod = opts.modalityId || null;
  const [start, end] = rangeInstants(from, to);
  const P = [hospitalId, start, end, mod];
  const days = Math.max(1, daysBetween(from, to));

  // ------------------------------------------------------------------ operational
  const st = (await c.one<{ total: number; completed: number; pending: number }>(
    `SELECT
       count(*) FILTER (WHERE COALESCE(s.started_at,s.created_at) >= $2 AND COALESCE(s.started_at,s.created_at) < $3)::int total,
       count(*) FILTER (WHERE s.completed_at >= $2 AND s.completed_at < $3)::int completed,
       count(*) FILTER (WHERE COALESCE(s.started_at,s.created_at) >= $2 AND COALESCE(s.started_at,s.created_at) < $3
                          AND s.status IN ('IN_PROGRESS','COMPLETED','IMAGES_AVAILABLE','REPORTING'))::int pending
     FROM studies s WHERE s.hospital_id=$1 AND ($4::text IS NULL OR s.modality_id=$4)`, P))!;

  const pub = (await c.one<{ published: number; with_tat: number; tat_sum: number; within_sla: number; late: number; amended: number; complete: number }>(
    `WITH pub AS (
       SELECT r.has_addendum, r.technique, r.findings, r.impression, r.comparison,
         CASE WHEN s.completed_at IS NULL THEN NULL ELSE EXTRACT(EPOCH FROM (r.published_at - s.completed_at))/60.0 END AS tat,
         COALESCE((SELECT d.report_minutes FROM sla_definitions d
                   WHERE d.hospital_id=r.hospital_id AND d.priority=o.priority AND (d.modality_id=s.modality_id OR d.modality_id IS NULL)
                   ORDER BY d.modality_id NULLS LAST LIMIT 1),
                  CASE o.priority WHEN 'EMERGENCY' THEN 60 WHEN 'URGENT' THEN 240 ELSE 1440 END) AS sla
       FROM radiology_reports r JOIN studies s ON s.id=r.study_id JOIN radiology_orders o ON o.id=s.order_id
       WHERE r.hospital_id=$1 AND r.published_at >= $2 AND r.published_at < $3 AND ($4::text IS NULL OR s.modality_id=$4))
     SELECT count(*)::int published, count(tat)::int with_tat, COALESCE(sum(tat),0)::float8 tat_sum,
       count(*) FILTER (WHERE tat IS NOT NULL AND tat <= sla)::int within_sla,
       count(*) FILTER (WHERE tat IS NOT NULL AND tat > sla)::int late,
       count(*) FILTER (WHERE has_addendum)::int amended,
       count(*) FILTER (WHERE btrim(COALESCE(technique,''))<>'' AND btrim(COALESCE(findings,''))<>''
                          AND btrim(COALESCE(impression,''))<>'' AND btrim(COALESCE(comparison,''))<>'')::int complete
     FROM pub`, P))!;
  const slaDefs = (await c.one<{ n: number }>("SELECT count(*)::int n FROM sla_definitions WHERE hospital_id=$1", [hospitalId]))!.n;

  const overdueTasks = (await c.one<{ n: number }>(
    `SELECT count(*)::int n FROM reporting_tasks t JOIN studies s ON s.id=t.study_id
     WHERE t.hospital_id=$1 AND t.status NOT IN ('COMPLETED','CANCELLED') AND t.sla_due_at >= $2 AND t.sla_due_at < $3
       AND t.sla_due_at < now() AND ($4::text IS NULL OR s.modality_id=$4)`, P))!.n;

  const ap = (await c.one<{ total: number; cancelled: number; no_show: number; past: number }>(
    `SELECT count(*)::int total,
       count(*) FILTER (WHERE a.status='CANCELLED')::int cancelled,
       count(*) FILTER (WHERE a.status='NO_SHOW')::int no_show,
       count(*) FILTER (WHERE a.start_at < now() AND a.status NOT IN ('CANCELLED','RESCHEDULED'))::int past
     FROM appointments a JOIN procedures p ON p.id=a.procedure_id
     WHERE a.hospital_id=$1 AND a.start_at >= $2 AND a.start_at < $3 AND ($4::text IS NULL OR p.modality_id=$4)`, P))!;

  const operational: KpiValue[] = [
    count("total_studies", "Total studies", st.total),
    count("completed_studies", "Completed studies", st.completed),
    count("pending_studies", "Pending studies", st.pending, st.total, "Studies started in the period that are not yet reported"),
    pub.with_tat > 0
      ? { key: "avg_tat_min", label: "Avg turnaround (scan → publish)", unit: "min", value: Math.round(pub.tat_sum / pub.with_tat),
          numerator: Math.round(pub.tat_sum), denominator: pub.with_tat }
      : { key: "avg_tat_min", label: "Avg turnaround (scan → publish)", unit: "min", value: null, numerator: 0, denominator: 0,
          missing: "No reports with a scan completion time were published in this period" },
    ratio("within_sla_pct", "Reports within SLA", pub.within_sla, pub.within_sla + pub.late, "No published reports with turnaround data in this period",
      slaDefs === 0 ? "No SLA definitions configured — default SLAs (routine 24h, urgent 4h, emergency 1h) applied" : undefined),
    count("delayed_reports", "Delayed reports", pub.late + overdueTasks, pub.published + overdueTasks,
      `${pub.late} published late · ${overdueTasks} open past SLA`),
    count("cancelled_appointments", "Cancelled appointments", ap.cancelled, ap.total),
    ratio("no_show_rate", "No-show rate", ap.no_show, ap.past, "No past appointments in this period"),
  ];

  // ------------------------------------------------------------------ clinical quality
  const pc = (await c.one<{ total: number; done: number }>(
    `SELECT count(*) FILTER (WHERE pc.status<>'CANCELLED')::int total,
       count(*) FILTER (WHERE pc.status IN ('COMPLETED','ESCALATED','ADJUDICATED','CLOSED'))::int done
     FROM peer_review_cases pc JOIN studies s ON s.id=pc.study_id
     WHERE pc.hospital_id=$1 AND pc.created_at >= $2 AND pc.created_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)`, P))!;
  const pr = (await c.one<{ classified: number; disc: number; sig: number }>(
    `SELECT count(*)::int classified,
       count(*) FILTER (WHERE res.discrepancy_level<>'none')::int disc,
       count(*) FILTER (WHERE res.discrepancy_level IN ('major','critical'))::int sig
     FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
     WHERE pc.hospital_id=$1 AND res.discrepancy_level IS NOT NULL AND res.classified_at >= $2 AND res.classified_at < $3
       AND ($4::text IS NULL OR s.modality_id=$4)`, P))!;
  const cf = (await c.one<{ total: number; ok: number }>(
    `SELECT count(*)::int total,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM critical_notifications n WHERE n.critical_finding_id=f.id
                                       AND n.acknowledged_at IS NOT NULL AND n.acknowledged_at <= f.ack_due_at))::int ok
     FROM critical_findings f JOIN studies s ON s.id=f.study_id
     WHERE f.hospital_id=$1 AND f.identified_at >= $2 AND f.identified_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)`, P))!;
  const ci = (await c.one<{ total: number; ok: number }>(
    `SELECT count(*)::int total, count(*) FILTER (WHERE ci.identity_verified AND ci.safety_screening_complete)::int ok
     FROM patient_checkins ci JOIN appointments a ON a.id=ci.appointment_id JOIN procedures p ON p.id=a.procedure_id
     WHERE a.hospital_id=$1 AND ci.checked_in_at >= $2 AND ci.checked_in_at < $3 AND ($4::text IS NULL OR p.modality_id=$4)`, P))!;

  const clinical: KpiValue[] = [
    ratio("peer_completion_rate", "Peer-review completion", pc.done, pc.total, "No peer-review cases were selected in this period"),
    ratio("discrepancy_rate", "Discrepancy rate", pr.disc, pr.classified, "No peer reviews were classified in this period"),
    ratio("significant_discrepancy_rate", "Significant discrepancy rate (major + critical)", pr.sig, pr.classified,
      "No peer reviews were classified in this period", "Reviewer disagreement, not confirmed error, until adjudicated"),
    ratio("critical_comm_compliance", "Critical-finding communication within window", cf.ok, cf.total,
      "No critical findings were identified in this period"),
    ratio("amendment_rate", "Report amendment rate", pub.amended, pub.published, "No reports were published in this period"),
    ratio("report_completeness", "Report completeness", pub.complete, pub.published, "No reports were published in this period",
      "Technique, findings, impression and comparison all documented"),
    ratio("documentation_compliance", "Check-in documentation compliance", ci.ok, ci.total, "No patient check-ins in this period",
      "Identity verified and safety screening complete"),
  ];

  // ------------------------------------------------------------------ resource
  const roomRows = await c.query<{ id: string; code: string; name: string; modality_id: string; open_min: number; booked: number }>(
    `SELECT r.id, r.code, r.name, r.modality_id,
       (EXTRACT(EPOCH FROM (r.close_time - r.open_time))/60)::float8 open_min,
       COALESCE((SELECT sum(EXTRACT(EPOCH FROM (LEAST(a.end_at,$3) - GREATEST(a.start_at,$2)))/60) FROM appointments a
                 WHERE a.room_id=r.id AND a.status NOT IN ('CANCELLED','RESCHEDULED','NO_SHOW') AND a.start_at < $3 AND a.end_at > $2),0)::float8 booked
     FROM rooms r WHERE r.hospital_id=$1 AND r.is_active AND ($4::text IS NULL OR r.modality_id=$4) ORDER BY r.code`, P);
  const rooms: RoomUtilRow[] = roomRows.map((r) => {
    const operatingMin = Math.max(0, r.open_min) * days;
    return { id: r.id, code: r.code, name: r.name, modalityId: r.modality_id, bookedMin: Math.round(r.booked), operatingMin: Math.round(operatingMin),
      utilization: operatingMin > 0 ? r1((r.booked / operatingMin) * 100) : null };
  });
  const eqRows = await c.query<{ id: string; code: string; name: string; modality_id: string; room_code: string; open_min: number; booked: number; down_h: number }>(
    `SELECT e.id, e.code, e.name, e.modality_id, r.code room_code,
       (EXTRACT(EPOCH FROM (r.close_time - r.open_time))/60)::float8 open_min,
       COALESCE((SELECT sum(EXTRACT(EPOCH FROM (LEAST(a.end_at,$3) - GREATEST(a.start_at,$2)))/60) FROM appointments a
                 WHERE a.equipment_id=e.id AND a.status NOT IN ('CANCELLED','RESCHEDULED','NO_SHOW') AND a.start_at < $3 AND a.end_at > $2),0)::float8 booked,
       COALESCE((SELECT sum(EXTRACT(EPOCH FROM (LEAST(m.end_at,$3) - GREATEST(m.start_at,$2)))/3600) FROM equipment_maintenance m
                 WHERE m.equipment_id=e.id AND m.kind IN ('breakdown','maintenance') AND m.status<>'cancelled' AND m.start_at < $3 AND m.end_at > $2),0)::float8 down_h
     FROM equipment e JOIN rooms r ON r.id=e.room_id WHERE e.hospital_id=$1 AND ($4::text IS NULL OR e.modality_id=$4) ORDER BY e.code`, P);
  const equipment: EquipmentUtilRow[] = eqRows.map((e) => {
    const operatingMin = Math.max(0, e.open_min) * days;
    return { id: e.id, code: e.code, name: e.name, modalityId: e.modality_id, roomCode: e.room_code, bookedMin: Math.round(e.booked),
      operatingMin: Math.round(operatingMin), utilization: operatingMin > 0 ? r1((e.booked / operatingMin) * 100) : null, downtimeH: r1(e.down_h) };
  });
  const roomBooked = rooms.reduce((s, r) => s + r.bookedMin, 0), roomOpen = rooms.reduce((s, r) => s + r.operatingMin, 0);
  const eqBooked = equipment.reduce((s, r) => s + r.bookedMin, 0), eqOpen = equipment.reduce((s, r) => s + r.operatingMin, 0);

  const docH = (await c.one<{ h: number }>(
    `SELECT COALESCE(sum(
        GREATEST(0, EXTRACT(EPOCH FROM (LEAST(d.end_at,$3) - GREATEST(d.start_at,$2))))/3600
      - CASE WHEN d.break_start IS NULL OR d.break_end IS NULL THEN 0
             ELSE GREATEST(0, EXTRACT(EPOCH FROM (LEAST(d.break_end,$3) - GREATEST(d.break_start,$2))))/3600 END),0)::float8 h
     FROM doctor_rosters d JOIN practitioners p ON p.id=d.practitioner_id
     WHERE p.hospital_id=$1 AND d.status='scheduled' AND d.start_at < $3 AND d.end_at > $2 AND ($4::text IS NULL OR $4 = ANY(p.modalities))`, P))!.h;
  const tech = (await c.one<{ rostered: number; booked: number }>(
    `SELECT
       COALESCE((SELECT sum(
          GREATEST(0, EXTRACT(EPOCH FROM (LEAST(t.end_at,$3) - GREATEST(t.start_at,$2))))/60
        - CASE WHEN t.break_start IS NULL OR t.break_end IS NULL THEN 0
               ELSE GREATEST(0, EXTRACT(EPOCH FROM (LEAST(t.break_end,$3) - GREATEST(t.break_start,$2))))/60 END)
        FROM technician_rosters t JOIN staff st ON st.id=t.staff_id
        WHERE st.hospital_id=$1 AND t.status='scheduled' AND t.start_at < $3 AND t.end_at > $2
          AND ($4::text IS NULL OR $4 = ANY(st.qualifications))),0)::float8 rostered,
       COALESCE((SELECT sum(EXTRACT(EPOCH FROM (LEAST(a.end_at,$3) - GREATEST(a.start_at,$2)))/60)
        FROM appointments a JOIN procedures p ON p.id=a.procedure_id
        WHERE a.hospital_id=$1 AND a.technician_id IS NOT NULL AND a.status NOT IN ('CANCELLED','RESCHEDULED','NO_SHOW')
          AND a.start_at < $3 AND a.end_at > $2 AND ($4::text IS NULL OR p.modality_id=$4)),0)::float8 booked`, P))!;
  const down = await c.query<{ kind: string; h: number }>(
    `SELECT m.kind, COALESCE(sum(EXTRACT(EPOCH FROM (LEAST(m.end_at,$3) - GREATEST(m.start_at,$2)))/3600),0)::float8 h
     FROM equipment_maintenance m LEFT JOIN equipment e ON e.id=m.equipment_id LEFT JOIN rooms r ON r.id=m.room_id
     WHERE m.hospital_id=$1 AND m.kind IN ('breakdown','maintenance') AND m.status<>'cancelled' AND m.start_at < $3 AND m.end_at > $2
       AND ($4::text IS NULL OR COALESCE(e.modality_id, r.modality_id)=$4)
     GROUP BY m.kind`, P);
  const brk = r1(down.find((d) => d.kind === "breakdown")?.h ?? 0), mnt = r1(down.find((d) => d.kind === "maintenance")?.h ?? 0);

  const resource: KpiValue[] = [
    ratio("room_utilization", "Room utilization", roomBooked, roomOpen, "No active rooms with operating hours for this filter",
      "Booked scan minutes / operating minutes (open–close × days)"),
    ratio("scanner_utilization", "Scanner utilization", eqBooked, eqOpen, "No scanners for this filter",
      "Booked minutes on each scanner / its room's operating minutes"),
    docH > 0
      ? { key: "doctor_utilization", label: "Radiologist productivity", unit: "/h", value: Math.round((pub.published / docH) * 100) / 100,
          numerator: pub.published, denominator: r1(docH), note: "Published reports per rostered hour (breaks excluded)" }
      : { key: "doctor_utilization", label: "Radiologist productivity", unit: "/h", value: null, numerator: pub.published, denominator: 0,
          missing: "No scheduled radiologist roster hours in this period" },
    ratio("technician_utilization", "Technician utilization", Math.round(tech.booked), Math.round(tech.rostered),
      "No scheduled technician roster hours in this period", "Booked minutes with a technician / rostered minutes"),
    { key: "equipment_downtime_h", label: "Equipment downtime", unit: "h", value: r1(brk + mnt), numerator: r1(brk + mnt), denominator: null,
      note: `Breakdown ${brk} h · planned maintenance ${mnt} h` },
  ];

  return { period: { from, to, modalityId: mod }, operational, clinical, resource, rooms, equipment, generatedAt: new Date().toISOString() };
}

/** Service wrapper for pages (qa.read). */
export async function getKpis(actor: Actor, opts: { from: string; to: string; modalityId?: string | null }) {
  assertPerm(actor, "qa.read");
  return computeKpis(db, actor.hospitalId, opts);
}

/** Flatten a KpiResult into { key: {value, numerator, denominator, unit, missing?} } for storage. */
export function flattenKpis(k: KpiResult) {
  const out: Record<string, { value: number | null; numerator: number | null; denominator: number | null; unit: string; missing?: string }> = {};
  for (const v of [...k.operational, ...k.clinical, ...k.resource]) {
    out[v.key] = { value: v.value, numerator: v.numerator, denominator: v.denominator, unit: v.unit, ...(v.missing ? { missing: v.missing } : {}) };
  }
  return out;
}

/** Daily job: compute one local day's KPIs and upsert them into kpi_snapshots (idempotent). */
export async function snapshotKpis(c: Queryable, hospitalId: string, date: string) {
  assertDate(date, "Snapshot date");
  const k = await computeKpis(c, hospitalId, { from: date, to: date });
  const metrics = flattenKpis(k);
  await c.query(
    `INSERT INTO kpi_snapshots (hospital_id, snapshot_date, metrics) VALUES ($1,$2,$3)
     ON CONFLICT (hospital_id, snapshot_date) DO UPDATE SET metrics=EXCLUDED.metrics, created_at=now()`,
    [hospitalId, date, JSON.stringify(metrics)]);
  const missing = Object.values(metrics).filter((m) => m.value == null).length;
  return { date, metrics, summary: `KPI snapshot for ${date}: ${Object.keys(metrics).length} KPIs stored (${missing} without data)` };
}

/** Convenience for pages that need a transaction-free read with explicit permission. */
export async function snapshotKpisNow(actor: Actor, date: string) {
  assertPerm(actor, "qa.audit.manage");
  return tx((c) => snapshotKpis(c, actor.hospitalId, date));
}
