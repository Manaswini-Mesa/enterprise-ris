import "server-only";
import { addDaysStr, localDateStr, zonedInstant } from "@/lib/time";
import type { Queryable } from "./db";
import { can, type Actor } from "./core";

/**
 * Analytics datasets. Every number is computed from stored records at request time
 * for the selected period, department (branch) and modality. Nothing is hardcoded.
 */
export type Filters = { from: string; to: string; branch?: string; modality?: string };
export type Row = Record<string, string | number | null>;
export type Dataset = { key: string; title: string; subtitle: string; columns: { key: string; label: string }[]; rows: Row[] };

export function parseFilters(sp: Record<string, string | undefined>): Filters {
  const today = localDateStr();
  const iso = (s?: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined);
  return { from: iso(sp.from) ?? addDaysStr(today, -29), to: iso(sp.to) ?? today, branch: sp.branch || undefined, modality: sp.modality || undefined };
}

function scope(f: Filters, hospitalId: string, alias: { appt?: string; study?: string } = {}) {
  const params: unknown[] = [hospitalId, zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00")];
  const conds: string[] = [];
  if (f.branch) { params.push(f.branch); conds.push(`EXISTS (SELECT 1 FROM rooms rr WHERE rr.id=${alias.appt ?? "a"}.room_id AND rr.branch_id=$${params.length})`); }
  if (f.modality) { params.push(f.modality); conds.push(`${alias.study ? alias.study + ".modality_id" : `(SELECT modality_id FROM procedures pp WHERE pp.id=${alias.appt ?? "a"}.procedure_id)`}=$${params.length}`); }
  return { params, extra: conds.length ? " AND " + conds.join(" AND ") : "" };
}

export const DATASETS = ["volume", "modality", "rooms", "doctors", "technicians", "tat", "sla", "peer", "discrepancy", "audits", "capa", "incidents"] as const;
export type DatasetKey = (typeof DATASETS)[number];

export async function dataset(c: Queryable, a: Actor, key: DatasetKey, f: Filters): Promise<Dataset> {
  const H = a.hospitalId;
  const tz = "Asia/Kolkata";
  switch (key) {
    case "volume": {
      const s = scope(f, H);
      const rows = await c.query<Row>(
        `SELECT to_char((a.start_at AT TIME ZONE '${tz}')::date, 'YYYY-MM-DD') AS day, count(*)::int total,
                count(*) FILTER (WHERE a.status='SCAN_COMPLETED')::int completed, count(*) FILTER (WHERE a.status='CANCELLED')::int cancelled,
                count(*) FILTER (WHERE a.status='NO_SHOW')::int no_show
         FROM appointments a WHERE a.hospital_id=$1 AND a.start_at >= $2 AND a.start_at < $3 AND a.status<>'RESCHEDULED' ${s.extra}
         GROUP BY 1 ORDER BY 1`, s.params);
      return { key, title: "Appointment volume", subtitle: "Appointments per day (rescheduled bookings counted once, at their new time)",
        columns: [{ key: "day", label: "Date" }, { key: "total", label: "Appointments" }, { key: "completed", label: "Completed" }, { key: "cancelled", label: "Cancelled" }, { key: "no_show", label: "No-show" }], rows };
    }
    case "modality": {
      const s = scope(f, H);
      const rows = await c.query<Row>(
        `SELECT m.name modality, count(a.id)::int appointments, count(a.id) FILTER (WHERE a.status='SCAN_COMPLETED')::int completed,
                coalesce(round(sum(EXTRACT(EPOCH FROM (coalesce(a.actual_end_at,a.end_at) - coalesce(a.actual_start_at,a.start_at)))/60) FILTER (WHERE a.status='SCAN_COMPLETED')),0)::int scan_minutes
         FROM appointments a JOIN procedures p ON p.id=a.procedure_id JOIN modalities m ON m.id=p.modality_id
         WHERE a.hospital_id=$1 AND a.start_at >= $2 AND a.start_at < $3 AND a.status<>'RESCHEDULED' ${s.extra}
         GROUP BY m.name ORDER BY appointments DESC`, s.params);
      return { key, title: "Modality utilisation", subtitle: "Appointments and completed scan minutes by modality",
        columns: [{ key: "modality", label: "Modality" }, { key: "appointments", label: "Appointments" }, { key: "completed", label: "Completed" }, { key: "scan_minutes", label: "Scan minutes" }], rows };
    }
    case "rooms": {
      const s = scope(f, H);
      const days = Math.max(1, Math.round((zonedInstant(addDaysStr(f.to, 1), "00:00").getTime() - zonedInstant(f.from, "00:00").getTime()) / 86_400_000));
      s.params.push(days);
      const dIdx = s.params.length;
      const rows = await c.query<Row>(
        `SELECT r.name room,
           coalesce(sum(EXTRACT(EPOCH FROM (a.end_at - a.start_at))/60) FILTER (WHERE a.status NOT IN ('CANCELLED','NO_SHOW','RESCHEDULED')),0)::int booked_minutes,
           (CASE WHEN r.close_time='23:59' THEN 1440 ELSE EXTRACT(EPOCH FROM (r.close_time - r.open_time))/60 END * $${dIdx})::int operating_minutes,
           coalesce((SELECT round(sum(EXTRACT(EPOCH FROM (least(m.end_at,$3) - greatest(m.start_at,$2)))/3600)::numeric,1) FROM equipment_maintenance m
              WHERE (m.room_id=r.id OR m.equipment_id IN (SELECT id FROM equipment WHERE room_id=r.id)) AND m.kind IN ('breakdown','maintenance')
              AND m.start_at < $3 AND m.end_at > $2),0) downtime_hours
         FROM rooms r LEFT JOIN appointments a ON a.room_id=r.id AND a.start_at >= $2 AND a.start_at < $3 ${s.extra}
         WHERE r.hospital_id=$1 ${f.branch ? `AND r.branch_id=$4` : ""}
         GROUP BY r.id, r.name, r.close_time, r.open_time ORDER BY r.name`, s.params);
      for (const r of rows) r.utilisation_pct = Number(r.operating_minutes) ? Math.round((Number(r.booked_minutes) / Number(r.operating_minutes)) * 1000) / 10 : null;
      return { key, title: "Room utilisation", subtitle: "Booked minutes Ã· operating minutes in the period; downtime from breakdown/maintenance blocks",
        columns: [{ key: "room", label: "Room" }, { key: "utilisation_pct", label: "Utilisation %" }, { key: "booked_minutes", label: "Booked min" }, { key: "operating_minutes", label: "Operating min" }, { key: "downtime_hours", label: "Downtime h" }], rows };
    }
    case "doctors": {
      const named = can(a, "peer.individual") || can(a, "report.assign") || can(a, "analytics.export");
      const params: unknown[] = [H, zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00")];
      if (f.modality) params.push(f.modality);
      const rows = await c.query<Row>(
        `SELECT pr.full_name radiologist, count(r.id) FILTER (WHERE r.signed_at >= $2 AND r.signed_at < $3)::int reports_signed,
           round(avg(EXTRACT(EPOCH FROM (r.signed_at - s.completed_at))/60) FILTER (WHERE r.signed_at >= $2 AND r.signed_at < $3))::int avg_tat_min,
           (SELECT count(*) FROM reporting_tasks t WHERE t.assigned_to=pr.id AND t.status NOT IN ('COMPLETED','CANCELLED'))::int open_tasks
         FROM practitioners pr
         LEFT JOIN radiology_reports r ON r.author_id=pr.id
         LEFT JOIN studies s ON s.id=r.study_id
         WHERE pr.hospital_id=$1 ${f.modality ? "AND (s.id IS NULL OR s.modality_id=$4)" : ""}
         GROUP BY pr.id, pr.full_name ORDER BY reports_signed DESC`, params);
      if (!named) rows.forEach((r, i) => (r.radiologist = `Radiologist ${String.fromCharCode(65 + i)}`));
      return { key, title: "Doctor workload", subtitle: named ? "Reports signed, average scan-to-signature time and open tasks per radiologist" : "Anonymised for your role",
        columns: [{ key: "radiologist", label: "Radiologist" }, { key: "reports_signed", label: "Reports signed" }, { key: "avg_tat_min", label: "Avg TAT (min)" }, { key: "open_tasks", label: "Open tasks" }], rows };
    }
    case "technicians": {
      const s = scope(f, H);
      const rows = await c.query<Row>(
        `SELECT st.full_name technician, count(a.id) FILTER (WHERE a.status='SCAN_COMPLETED')::int scans,
           coalesce(round(sum(EXTRACT(EPOCH FROM (a.end_at - a.start_at))/60) FILTER (WHERE a.status='SCAN_COMPLETED')),0)::int scan_minutes
         FROM staff st LEFT JOIN appointments a ON a.technician_id=st.id AND a.start_at >= $2 AND a.start_at < $3 ${s.extra}
         WHERE st.hospital_id=$1 AND st.kind='technician' GROUP BY st.id, st.full_name ORDER BY scans DESC`, s.params);
      return { key, title: "Technician workload", subtitle: "Completed scans and scan minutes",
        columns: [{ key: "technician", label: "Technician" }, { key: "scans", label: "Scans" }, { key: "scan_minutes", label: "Scan minutes" }], rows };
    }
    case "tat": {
      const s = scope(f, H, { study: "s" });
      const rows = await c.query<Row>(
        `SELECT to_char((r.published_at AT TIME ZONE '${tz}')::date,'YYYY-MM-DD') AS day, count(*)::int reports,
           round(avg(EXTRACT(EPOCH FROM (r.published_at - s.completed_at))/60))::int avg_scan_to_publish_min,
           round(percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (r.published_at - s.completed_at))/60))::int p90_min
         FROM radiology_reports r JOIN studies s ON s.id=r.study_id JOIN appointments a ON a.id=s.appointment_id
         WHERE r.hospital_id=$1 AND r.published_at >= $2 AND r.published_at < $3 ${s.extra} GROUP BY 1 ORDER BY 1`, s.params);
      return { key, title: "Reporting turnaround trend", subtitle: "Scan completed â†’ report published, per publication day",
        columns: [{ key: "day", label: "Date" }, { key: "reports", label: "Reports" }, { key: "avg_scan_to_publish_min", label: "Average (min)" }, { key: "p90_min", label: "90th percentile (min)" }], rows };
    }
    case "sla": {
      const s = scope(f, H, { study: "s" });
      const rows = await c.query<Row>(
        `SELECT s.modality_id modality, t.priority, count(*)::int reports,
           count(*) FILTER (WHERE r.signed_at <= t.sla_due_at)::int within_sla
         FROM radiology_reports r JOIN reporting_tasks t ON t.id=r.task_id JOIN studies s ON s.id=r.study_id JOIN appointments a ON a.id=s.appointment_id
         WHERE r.hospital_id=$1 AND r.signed_at >= $2 AND r.signed_at < $3 ${s.extra}
         GROUP BY 1,2 ORDER BY 1,2`, s.params);
      for (const r of rows) r.compliance_pct = Number(r.reports) ? Math.round((Number(r.within_sla) / Number(r.reports)) * 1000) / 10 : null;
      return { key, title: "SLA compliance", subtitle: "Reports signed within the reporting SLA, by modality and priority",
        columns: [{ key: "modality", label: "Modality" }, { key: "priority", label: "Priority" }, { key: "reports", label: "Reports" }, { key: "within_sla", label: "Within SLA" }, { key: "compliance_pct", label: "Compliance %" }], rows };
    }
    case "peer": {
      const rows = await c.query<Row>(
        `SELECT coalesce(res.discrepancy_level,'pending') outcome, count(*)::int cases
         FROM peer_review_cases pc LEFT JOIN peer_review_results res ON res.case_id=pc.id
         JOIN studies s ON s.id=pc.study_id
         WHERE pc.hospital_id=$1 AND pc.created_at >= $2 AND pc.created_at < $3 AND pc.status<>'CANCELLED' ${f.modality ? "AND s.modality_id=$4" : ""}
         GROUP BY 1 ORDER BY array_position(ARRAY['none','minor','moderate','major','critical','pending'], coalesce(res.discrepancy_level,'pending'))`,
        [H, zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00"), ...(f.modality ? [f.modality] : [])]);
      return { key, title: "Peer-review outcomes", subtitle: "Cases selected in the period by classification (pending = not yet classified)",
        columns: [{ key: "outcome", label: "Outcome" }, { key: "cases", label: "Cases" }], rows };
    }
    case "discrepancy": {
      const rows = await c.query<Row>(
        `SELECT s.modality_id modality, count(res.id)::int reviewed,
           count(*) FILTER (WHERE res.discrepancy_level IN ('minor','moderate','major','critical'))::int discrepancies,
           count(*) FILTER (WHERE res.discrepancy_level IN ('major','critical'))::int significant
         FROM peer_review_results res JOIN peer_review_cases pc ON pc.id=res.case_id JOIN studies s ON s.id=pc.study_id
         WHERE pc.hospital_id=$1 AND res.submitted_at >= $2 AND res.submitted_at < $3 ${f.modality ? "AND s.modality_id=$4" : ""}
         GROUP BY 1 ORDER BY 1`, [H, zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00"), ...(f.modality ? [f.modality] : [])]);
      for (const r of rows) r.rate_pct = Number(r.reviewed) ? Math.round((Number(r.discrepancies) / Number(r.reviewed)) * 1000) / 10 : null;
      return { key, title: "Discrepancy trends", subtitle: "Reviewer disagreement by modality (not confirmed errors until adjudicated)",
        columns: [{ key: "modality", label: "Modality" }, { key: "reviewed", label: "Reviewed" }, { key: "discrepancies", label: "Discrepancies" }, { key: "significant", label: "Major/critical" }, { key: "rate_pct", label: "Rate %" }], rows };
    }
    case "audits": {
      const rows = await c.query<Row>(
        `SELECT status, count(*)::int audits, count(*) FILTER (WHERE due_date < (now() AT TIME ZONE '${tz}')::date AND status IN ('PLANNED','IN_PROGRESS'))::int overdue
         FROM qa_audits WHERE hospital_id=$1 AND (created_at < $3 AND coalesce(closed_at, now()) >= $2) GROUP BY status ORDER BY status`,
        [H, zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00")]);
      return { key, title: "QA audit completion", subtitle: "Audits active during the period by status",
        columns: [{ key: "status", label: "Status" }, { key: "audits", label: "Audits" }, { key: "overdue", label: "Overdue" }], rows };
    }
    case "capa": {
      const rows = await c.query<Row>(
        `SELECT status, count(*)::int capa, count(*) FILTER (WHERE status<>'CLOSED' AND target_date < (now() AT TIME ZONE '${tz}')::date)::int overdue
         FROM capa_records WHERE hospital_id=$1 AND created_at < $3 AND coalesce(closed_at, now()) >= $2 GROUP BY status
         ORDER BY array_position(ARRAY['IDENTIFIED','RISK_ASSESSED','ACTION_ASSIGNED','IMPLEMENTATION','VERIFICATION','CLOSED'], status)`,
        [H, zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00")]);
      return { key, title: "CAPA closure", subtitle: "Corrective and preventive actions open during the period, by stage",
        columns: [{ key: "status", label: "Stage" }, { key: "capa", label: "CAPA" }, { key: "overdue", label: "Overdue" }], rows };
    }
    case "incidents": {
      const rows = await c.query<Row>(
        `SELECT category, count(*)::int incidents, count(*) FILTER (WHERE severity IN ('high','critical'))::int high_or_critical,
           count(*) FILTER (WHERE status NOT IN ('RESOLVED','CLOSED'))::int open
         FROM incidents WHERE hospital_id=$1 AND occurred_at >= $2 AND occurred_at < $3 GROUP BY category ORDER BY incidents DESC`,
        [H, zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00")]);
      return { key, title: "Incident trends", subtitle: "Incidents by category in the period",
        columns: [{ key: "category", label: "Category" }, { key: "incidents", label: "Incidents" }, { key: "high_or_critical", label: "High/critical" }, { key: "open", label: "Open" }], rows };
    }
  }
}

/** Excel-compatible SpreadsheetML 2003 workbook (opens in Excel/LibreOffice). */
export function toSpreadsheetML(sheets: Dataset[]) {
  const x = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const cell = (v: unknown) => typeof v === "number" ? `<Cell><Data ss:Type="Number">${v}</Data></Cell>` : `<Cell><Data ss:Type="String">${x(v)}</Data></Cell>`;
  const ws = sheets.map((d) => `<Worksheet ss:Name="${x(d.title.slice(0, 31).replace(/[\\/?*[\]:]/g, " "))}"><Table>
<Row>${d.columns.map((c) => `<Cell ss:StyleID="h"><Data ss:Type="String">${x(c.label)}</Data></Cell>`).join("")}</Row>
${d.rows.map((r) => `<Row>${d.columns.map((c) => cell(r[c.key])).join("")}</Row>`).join("\n")}
</Table></Worksheet>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/></Style></Styles>
${ws}
</Workbook>`;
}

export function toCsv(d: Dataset) {
  const e = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return "ï»¿" + [d.columns.map((c) => e(c.label)).join(","), ...d.rows.map((r) => d.columns.map((c) => e(r[c.key])).join(","))].join("\r\n");
}
