import "server-only";
import type { Queryable } from "./db";
import { can, type Actor } from "./core";

export type SearchHit = { type: string; id: string; title: string; subtitle: string; href: string; status?: string };

/**
 * Global search across patients, orders, appointments, studies, reports and doctors.
 * Each result type is only searched when the actor's role may view it, and all queries
 * are scoped to the actor's hospital.
 */
export async function globalSearch(c: Queryable, a: Actor, raw: string): Promise<Record<string, SearchHit[]>> {
  const q = raw.trim().slice(0, 100);
  if (q.length < 2) return {};
  const like = `%${q.toLowerCase()}%`;
  const digits = q.replace(/\D/g, "");
  const H = a.hospitalId;
  const out: Record<string, SearchHit[]> = {};
  const when = (d: Date) => new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

  if (can(a, "patient.read")) {
    const rows = await c.query<{ id: string; mrn: string; full_name: string; dob: string | null; phone: string | null; status: string; is_temporary: boolean }>(
      `SELECT id, mrn, full_name, dob, phone, status, is_temporary FROM patients WHERE hospital_id=$1 AND
       (lower(full_name) LIKE $2 OR lower(mrn) LIKE $2 OR (length($3) >= 4 AND regexp_replace(coalesce(phone,''), '[^0-9]', '', 'g') LIKE '%' || $3 || '%'))
       ORDER BY status='active' DESC, full_name LIMIT 15`, [H, like, digits]);
    out.Patients = rows.map((p) => ({
      type: "patient", id: p.id, title: p.full_name, href: `/ma/patients/${p.id}`, status: p.status === "active" ? undefined : p.status,
      subtitle: [p.mrn, p.dob && `DOB ${p.dob}`, p.phone, p.is_temporary && "temporary identity"].filter(Boolean).join(" · "),
    }));
  }
  if (can(a, "order.read")) {
    const rows = await c.query<{ id: string; order_no: string; status: string; full_name: string; name: string }>(
      `SELECT o.id, o.order_no, o.status, p.full_name, pr.name FROM radiology_orders o JOIN patients p ON p.id=o.patient_id JOIN procedures pr ON pr.id=o.procedure_id
       WHERE o.hospital_id=$1 AND (lower(o.order_no) LIKE $2 OR lower(p.full_name) LIKE $2) ORDER BY o.created_at DESC LIMIT 10`, [H, like]);
    out.Orders = rows.map((o) => ({ type: "order", id: o.id, title: o.order_no, subtitle: `${o.full_name} · ${o.name}`, href: `/ma/orders/${o.id}`, status: o.status }));
  }
  if (can(a, "schedule.read")) {
    const rows = await c.query<{ id: string; appointment_no: string; status: string; full_name: string; start_at: Date }>(
      `SELECT ap.id, ap.appointment_no, ap.status, p.full_name, ap.start_at FROM appointments ap JOIN patients p ON p.id=ap.patient_id
       WHERE ap.hospital_id=$1 AND lower(ap.appointment_no) LIKE $2 ORDER BY ap.start_at DESC LIMIT 10`, [H, like]);
    out.Appointments = rows.map((r) => ({ type: "appointment", id: r.id, title: r.appointment_no, subtitle: `${r.full_name} · ${when(r.start_at)}`, href: `/ma/appointments/${r.id}`, status: r.status }));
  }
  if (can(a, "worklist.read")) {
    const studies = await c.query<{ id: string; accession_no: string; status: string; full_name: string; name: string }>(
      `SELECT s.id, s.accession_no, s.status, p.full_name, pr.name FROM studies s JOIN patients p ON p.id=s.patient_id JOIN procedures pr ON pr.id=s.procedure_id
       WHERE s.hospital_id=$1 AND (lower(s.accession_no) LIKE $2 OR s.study_uid LIKE $2) ORDER BY s.created_at DESC LIMIT 10`, [H, like]);
    out.Studies = studies.map((s) => ({ type: "study", id: s.id, title: s.accession_no, subtitle: `${s.full_name} · ${s.name}`, href: `/radiology/studies/${s.id}`, status: s.status }));
    const reports = await c.query<{ id: string; report_no: string; status: string; full_name: string; study_id: string; examination: string | null }>(
      `SELECT r.id, r.report_no, r.status, p.full_name, r.study_id, r.examination FROM radiology_reports r JOIN patients p ON p.id=r.patient_id
       WHERE r.hospital_id=$1 AND lower(r.report_no) LIKE $2 ORDER BY r.created_at DESC LIMIT 10`, [H, like]);
    out.Reports = reports.map((r) => ({ type: "report", id: r.id, title: r.report_no, subtitle: `${r.full_name} · ${r.examination ?? ""}`, href: `/radiology/studies/${r.study_id}`, status: r.status }));
  }
  if (can(a, "roster.read") || can(a, "worklist.read")) {
    const docs = await c.query<{ id: string; full_name: string; subspecialization: string | null; availability_status: string }>(
      `SELECT id, full_name, subspecialization, availability_status FROM practitioners WHERE hospital_id=$1 AND lower(full_name) LIKE $2 LIMIT 10`, [H, like]);
    out.Doctors = docs.map((d) => ({ type: "doctor", id: d.id, title: d.full_name, subtitle: d.subspecialization ?? "Radiology", href: `/ma/rosters?person=${d.id}`, status: d.availability_status }));
  }
  for (const k of Object.keys(out)) if (!out[k].length) delete out[k];
  return out;
}
