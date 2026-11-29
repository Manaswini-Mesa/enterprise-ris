import { tx, type Queryable } from "../db";
import { assertAnyPerm, type Actor } from "../core";

/**
 * Turnaround-time metrics computed from stored timestamps (no cached numbers). Exported for reuse by QA and analytics:
 * call `computeTat(c, hospitalId, { days })` inside your own transaction/connection.
 */
export const TAT_STAGES = [
  { key: "order_to_schedule", label: "Order → scheduled" },
  { key: "appointment_to_scan", label: "Appointment → scan start" },
  { key: "scan_to_report", label: "Scan complete → report signed" },
  { key: "report_to_verification", label: "Submitted → verified" },
  { key: "verification_to_publication", label: "Signed/verified → published" },
] as const;
export type TatStageKey = (typeof TAT_STAGES)[number]["key"];

export type TatStat = { n: number; avg: number | null; median: number | null; p90: number | null };
export type SlaStat = { met: number; total: number; pct: number | null };

function stat(xs: number[]): TatStat {
  if (!xs.length) return { n: 0, avg: null, median: null, p90: null };
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  return { n: s.length, avg: Math.round(s.reduce((a, b) => a + b, 0) / s.length), median: Math.round(q(0.5)), p90: Math.round(q(0.9)) };
}

type Sample = { stage: TatStageKey; modality: string; priority: string; minutes: number };

export async function computeTat(c: Queryable, hospitalId: string, opts: { days?: number; from?: string; to?: string } = {}) {
  const days = opts.days ?? 30;
  const from = opts.from ? new Date(opts.from) : new Date(Date.now() - days * 86_400_000);
  const to = opts.to ? new Date(new Date(opts.to).getTime() + 86_400_000) : new Date(Date.now() + 60_000);
  const p = [hospitalId, from, to];
  const samples = await c.query<Sample>(
    `SELECT 'order_to_schedule' AS stage, pr.modality_id AS modality, o.priority,
            EXTRACT(EPOCH FROM (a.first_booked - o.created_at))/60 AS minutes
       FROM radiology_orders o JOIN procedures pr ON pr.id=o.procedure_id
       JOIN LATERAL (SELECT min(created_at) AS first_booked FROM appointments WHERE order_id=o.id) a ON a.first_booked IS NOT NULL
      WHERE o.hospital_id=$1 AND o.created_at >= $2 AND o.created_at < $3
     UNION ALL
     SELECT 'appointment_to_scan', pr.modality_id, o.priority, EXTRACT(EPOCH FROM (a.actual_start_at - a.start_at))/60
       FROM appointments a JOIN procedures pr ON pr.id=a.procedure_id JOIN radiology_orders o ON o.id=a.order_id
      WHERE a.hospital_id=$1 AND a.actual_start_at IS NOT NULL AND a.start_at >= $2 AND a.start_at < $3
     UNION ALL
     SELECT 'scan_to_report', s.modality_id, o.priority, EXTRACT(EPOCH FROM (r.signed_at - s.completed_at))/60
       FROM radiology_reports r JOIN studies s ON s.id=r.study_id JOIN radiology_orders o ON o.id=s.order_id
      WHERE r.hospital_id=$1 AND r.signed_at IS NOT NULL AND s.completed_at IS NOT NULL AND r.signed_at >= $2 AND r.signed_at < $3
     UNION ALL
     SELECT 'report_to_verification', s.modality_id, o.priority, EXTRACT(EPOCH FROM (r.verified_at - r.submitted_at))/60
       FROM radiology_reports r JOIN studies s ON s.id=r.study_id JOIN radiology_orders o ON o.id=s.order_id
      WHERE r.hospital_id=$1 AND r.verified_at IS NOT NULL AND r.submitted_at IS NOT NULL AND r.verified_at >= $2 AND r.verified_at < $3
     UNION ALL
     SELECT 'verification_to_publication', s.modality_id, o.priority, EXTRACT(EPOCH FROM (r.published_at - COALESCE(r.verified_at, r.signed_at)))/60
       FROM radiology_reports r JOIN studies s ON s.id=r.study_id JOIN radiology_orders o ON o.id=s.order_id
      WHERE r.hospital_id=$1 AND r.published_at IS NOT NULL AND COALESCE(r.verified_at, r.signed_at) IS NOT NULL
        AND r.published_at >= $2 AND r.published_at < $3`, p);

  const sla = await c.query<{ modality: string; priority: string; minutes: number; sla: number }>(
    `SELECT s.modality_id AS modality, o.priority, EXTRACT(EPOCH FROM (r.signed_at - s.completed_at))/60 AS minutes,
            COALESCE(d.report_minutes, CASE o.priority WHEN 'EMERGENCY' THEN 60 WHEN 'URGENT' THEN 240 ELSE 1440 END) AS sla
       FROM radiology_reports r JOIN studies s ON s.id=r.study_id JOIN radiology_orders o ON o.id=s.order_id
       LEFT JOIN LATERAL (SELECT report_minutes FROM sla_definitions sd WHERE sd.hospital_id=r.hospital_id AND sd.priority=o.priority
                          AND (sd.modality_id=s.modality_id OR sd.modality_id IS NULL) ORDER BY sd.modality_id NULLS LAST LIMIT 1) d ON true
      WHERE r.hospital_id=$1 AND r.signed_at IS NOT NULL AND s.completed_at IS NOT NULL AND r.signed_at >= $2 AND r.signed_at < $3`, p);

  const modalities = [...new Set(samples.map((s) => s.modality).concat(sla.map((s) => s.modality)))].sort();
  const priorities = ["EMERGENCY", "URGENT", "ROUTINE"];
  const stages = TAT_STAGES.map((st) => {
    const xs = samples.filter((s) => s.stage === st.key);
    const by = (k: "modality" | "priority", vals: string[]) =>
      Object.fromEntries(vals.map((v) => [v, stat(xs.filter((x) => x[k] === v).map((x) => Number(x.minutes)))]));
    return { ...st, overall: stat(xs.map((x) => Number(x.minutes))), byModality: by("modality", modalities), byPriority: by("priority", priorities) };
  });
  const slaStat = (rows: typeof sla): SlaStat => {
    const met = rows.filter((r) => Number(r.minutes) <= Number(r.sla)).length;
    return { met, total: rows.length, pct: rows.length ? Math.round((met / rows.length) * 1000) / 10 : null };
  };
  return {
    window: { from, to, days },
    modalities,
    priorities,
    stages,
    sla: {
      overall: slaStat(sla),
      byModality: Object.fromEntries(modalities.map((m) => [m, slaStat(sla.filter((r) => r.modality === m))])) as Record<string, SlaStat>,
      byPriority: Object.fromEntries(priorities.map((m) => [m, slaStat(sla.filter((r) => r.priority === m))])) as Record<string, SlaStat>,
    },
  };
}
export type TatResult = Awaited<ReturnType<typeof computeTat>>;

export async function getTat(actor: Actor, opts: { days?: number; from?: string; to?: string } = {}) {
  assertAnyPerm(actor, "worklist.read", "analytics.read", "qa.read");
  return tx((c) => computeTat(c, actor.hospitalId, opts));
}
