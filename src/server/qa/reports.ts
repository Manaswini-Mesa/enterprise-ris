import "server-only";
import { addDaysStr, localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { db } from "../db";
import { assertAnyPerm, can, forbidden, invalid, type Actor } from "../core";
import { assertDate, daysBetween, rangeInstants } from "./common";
import { computeKpis, type KpiResult } from "./kpis";

export const REPORT_TYPES = {
  daily_qa: "Daily QA summary",
  weekly_performance: "Weekly performance summary",
  monthly_quality: "Monthly quality report",
  quarterly_department: "Quarterly departmental report",
  modality: "Modality-wise analysis",
  doctor: "Doctor-wise analysis",
  peer_review: "Peer-review report",
  capa_status: "CAPA status report",
  incident_trend: "Incident trend report",
} as const;
export type ReportType = keyof typeof REPORT_TYPES;

export type QaReport = {
  type: ReportType; title: string; from: string; to: string;
  columns: { key: string; label: string }[]; rows: Record<string, string | number | null>[]; notes: string[];
};

const KPI_COLS: [string, string][] = [
  ["total_studies", "Studies"], ["completed_studies", "Completed"], ["avg_tat_min", "Avg TAT (min)"], ["within_sla_pct", "Within SLA %"],
  ["delayed_reports", "Delayed reports"], ["no_show_rate", "No-show %"], ["peer_completion_rate", "Peer completion %"],
  ["discrepancy_rate", "Discrepancy %"], ["significant_discrepancy_rate", "Significant disc. %"], ["critical_comm_compliance", "Critical comm. %"],
  ["amendment_rate", "Amendment %"], ["report_completeness", "Completeness %"], ["room_utilization", "Room util. %"], ["equipment_downtime_h", "Downtime (h)"],
];
function kpiRow(k: KpiResult): Record<string, number | null> {
  const all = [...k.operational, ...k.clinical, ...k.resource];
  return Object.fromEntries(KPI_COLS.map(([key]) => [key, all.find((x) => x.key === key)?.value ?? null]));
}

function buckets(from: string, to: string, kind: "day" | "week" | "month" | "quarter") {
  const out: { label: string; from: string; to: string }[] = [];
  let cur = from;
  while (cur <= to) {
    const [y, m] = cur.split("-").map(Number);
    let end: string;
    let lab: string;
    if (kind === "day") { end = cur; lab = cur; }
    else if (kind === "week") { end = addDaysStr(cur, 6); lab = `Week of ${cur}`; }
    else if (kind === "month") {
      end = addDaysStr(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`, -1); lab = cur.slice(0, 7);
    } else {
      const q = Math.floor((m - 1) / 3);
      const nm = q * 3 + 4;
      end = addDaysStr(`${nm > 12 ? y + 1 : y}-${String(nm > 12 ? 1 : nm).padStart(2, "0")}-01`, -1); lab = `${y} Q${q + 1}`;
    }
    if (end > to) end = to;
    out.push({ label: lab, from: cur, to: end });
    cur = addDaysStr(end, 1);
  }
  return out;
}

export async function generateQaReport(actor: Actor, type: string, opts: { from: string; to: string; modalityId?: string | null }): Promise<QaReport> {
  assertAnyPerm(actor, "qa.read", "analytics.export");
  if (!(type in REPORT_TYPES)) throw invalid("Choose a report type.");
  const t = type as ReportType;
  const from = assertDate(opts.from, "From date"), to = assertDate(opts.to, "To date");
  if (from > to) throw invalid("The start date must be on or before the end date.");
  if (daysBetween(from, to) > 730) throw invalid("Choose a period of at most two years.");
  const mod = opts.modalityId || null;
  const base = { type: t, title: REPORT_TYPES[t], from, to, notes: [] as string[] };
  const H = actor.hospitalId;

  if (t === "daily_qa" || t === "weekly_performance" || t === "monthly_quality" || t === "quarterly_department") {
    const kind = t === "daily_qa" ? "day" : t === "weekly_performance" ? "week" : t === "monthly_quality" ? "month" : "quarter";
    const bs = buckets(from, to, kind);
    if (bs.length > 62) throw invalid(`That range gives ${bs.length} ${kind}s. Choose a shorter period (at most 62 rows).`);
    const rows: QaReport["rows"] = [];
    for (const b of bs) {
      const k = await computeKpis(db, H, { from: b.from, to: b.to, modalityId: mod });
      const inc = (await db.one<{ n: number }>("SELECT count(*)::int n FROM incidents WHERE hospital_id=$1 AND occurred_at >= $2 AND occurred_at < $3",
        [H, ...rangeInstants(b.from, b.to)]))!.n;
      rows.push({ period: b.label, ...kpiRow(k), incidents: inc });
    }
    base.notes.push("Blank cells mean no data for that period (no denominator), not zero.");
    return { ...base, columns: [{ key: "period", label: "Period" }, ...KPI_COLS.map(([key, l]) => ({ key, label: l })), { key: "incidents", label: "Incidents" }], rows };
  }
  if (t === "modality") {
    const mods = await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id");
    const rows: QaReport["rows"] = [];
    for (const m of mods) {
      if (mod && m.id !== mod) continue;
      rows.push({ modality: `${m.id} — ${m.name}`, ...kpiRow(await computeKpis(db, H, { from, to, modalityId: m.id })) });
    }
    return { ...base, columns: [{ key: "modality", label: "Modality" }, ...KPI_COLS.map(([key, l]) => ({ key, label: l }))], rows };
  }
  const [start, end] = rangeInstants(from, to);
  if (t === "doctor") {
    if (!can(actor, "peer.individual") && !can(actor, "qa.audit.manage")) throw forbidden("Doctor-wise analysis requires peer.individual or qa.audit.manage.");
    const rows = await db.query<Record<string, string | number | null>>(
      `SELECT p.full_name radiologist,
         count(r.id)::int published,
         round(avg(EXTRACT(EPOCH FROM (r.published_at - s.completed_at))/60))::int avg_tat_min,
         count(r.id) FILTER (WHERE r.has_addendum)::int amended,
         count(r.id) FILTER (WHERE r.has_critical)::int critical_reports,
         (SELECT count(*)::int FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id
            WHERE pc.original_radiologist_id=p.id AND res.classified_at >= $2 AND res.classified_at < $3) peer_reviewed,
         (SELECT count(*)::int FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id
            WHERE pc.original_radiologist_id=p.id AND res.classified_at >= $2 AND res.classified_at < $3 AND res.discrepancy_level<>'none') discrepancies,
         (SELECT count(*)::int FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id
            WHERE pc.original_radiologist_id=p.id AND res.classified_at >= $2 AND res.classified_at < $3 AND res.discrepancy_level IN ('major','critical')) significant
       FROM practitioners p LEFT JOIN radiology_reports r ON r.author_id=p.id AND r.published_at >= $2 AND r.published_at < $3
         AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM studies s2 WHERE s2.id=r.study_id AND s2.modality_id=$4))
       LEFT JOIN studies s ON s.id=r.study_id
       WHERE p.hospital_id=$1 GROUP BY p.id ORDER BY p.full_name`, [H, start, end, mod]);
    base.notes.push("Peer-review discrepancies are reviewer disagreements; only adjudicated, upheld discrepancies are confirmed.");
    return { ...base, columns: [
      { key: "radiologist", label: "Radiologist" }, { key: "published", label: "Reports published" }, { key: "avg_tat_min", label: "Avg TAT (min)" },
      { key: "amended", label: "Amended" }, { key: "critical_reports", label: "With critical finding" }, { key: "peer_reviewed", label: "Peer reviewed" },
      { key: "discrepancies", label: "Discrepancies" }, { key: "significant", label: "Major/critical" }], rows };
  }
  if (t === "peer_review") {
    const rows = await db.query<Record<string, string | number | null>>(
      `SELECT to_char(res.classified_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month, count(*)::int reviewed,
         count(*) FILTER (WHERE res.discrepancy_level='none')::int AS none, count(*) FILTER (WHERE res.discrepancy_level='minor')::int minor,
         count(*) FILTER (WHERE res.discrepancy_level='moderate')::int moderate, count(*) FILTER (WHERE res.discrepancy_level='major')::int major,
         count(*) FILTER (WHERE res.discrepancy_level='critical')::int critical,
         round(100.0 * count(*) FILTER (WHERE res.discrepancy_level<>'none') / NULLIF(count(*),0), 1)::float8 discrepancy_pct
       FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
       WHERE pc.hospital_id=$1 AND res.classified_at >= $2 AND res.classified_at < $3 AND ($4::text IS NULL OR s.modality_id=$4)
       GROUP BY 1 ORDER BY 1`, [H, start, end, mod]);
    return { ...base, columns: [{ key: "month", label: "Month" }, { key: "reviewed", label: "Reviewed" }, { key: "none", label: "Concordant" },
      { key: "minor", label: "Minor" }, { key: "moderate", label: "Moderate" }, { key: "major", label: "Major" }, { key: "critical", label: "Critical" },
      { key: "discrepancy_pct", label: "Discrepancy %" }], rows };
  }
  if (t === "capa_status") {
    const today = localDateStr();
    const raw = await db.query<{ capa_no: string; problem: string; source_type: string; severity: string; status: string; owner: string | null;
      target_date: string | null; escalated: boolean; created: string }>(
      `SELECT c.capa_no, c.problem, c.source_type, c.severity, c.status, u.full_name owner, c.target_date, c.escalated,
         to_char(c.created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') created
       FROM capa_records c LEFT JOIN users u ON u.id=c.owner_user_id
       WHERE c.hospital_id=$1 AND (c.created_at < $3 AND (c.closed_at IS NULL OR c.closed_at >= $2)) ORDER BY c.status='CLOSED', c.target_date`, [H, start, end]);
    const rows = raw.map((r) => ({ ...r, source_type: label(r.source_type), status: label(r.status),
      overdue: r.status !== "CLOSED" && !!r.target_date && r.target_date < today ? "Yes" : "No", escalated: r.escalated ? "Yes" : "No" }));
    base.notes.push("CAPA open at any time during the period.");
    return { ...base, columns: [{ key: "capa_no", label: "CAPA" }, { key: "problem", label: "Problem" }, { key: "source_type", label: "Source" },
      { key: "severity", label: "Severity" }, { key: "status", label: "Status" }, { key: "owner", label: "Owner" }, { key: "target_date", label: "Target" },
      { key: "overdue", label: "Overdue" }, { key: "escalated", label: "Escalated" }, { key: "created", label: "Raised" }], rows };
  }
  // incident_trend
  const cats = ["incorrect_patient", "wrong_exam", "scheduling_conflict", "equipment_failure", "reporting_delay", "report_correction",
    "critical_communication_failure", "missing_images", "other"];
  const raw = await db.query<{ month: string; category: string; severity: string; n: number }>(
    `SELECT to_char(occurred_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month, category, severity, count(*)::int n FROM incidents
     WHERE hospital_id=$1 AND occurred_at >= $2 AND occurred_at < $3 GROUP BY 1,2,3 ORDER BY 1`, [H, start, end]);
  const months = [...new Set(raw.map((r) => r.month))];
  const rows = months.map((m) => {
    const rs = raw.filter((r) => r.month === m);
    const row: Record<string, string | number | null> = { month: m, total: rs.reduce((s, r) => s + r.n, 0),
      high_critical: rs.filter((r) => r.severity === "high" || r.severity === "critical").reduce((s, r) => s + r.n, 0) };
    for (const c of cats) row[c] = rs.filter((r) => r.category === c).reduce((s, r) => s + r.n, 0);
    return row;
  });
  base.notes.push("Counts only; sensitive incident details are never included in reports.");
  return { ...base, columns: [{ key: "month", label: "Month" }, { key: "total", label: "Total" }, { key: "high_critical", label: "High/critical" },
    ...cats.map((c) => ({ key: c, label: label(c) }))], rows };
}
