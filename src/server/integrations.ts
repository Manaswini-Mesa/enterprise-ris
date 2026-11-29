import "server-only";
import type { Queryable } from "./db";
import { AppError } from "./core";

/**
 * Integration adapters (readiness layer).
 * - HL7 v2.5 message builders: ADT^A04 (registration), ORM^O01 (order), ORU^R01 (result).
 * - FHIR R4 resource mappers: Patient, Practitioner, ServiceRequest, Appointment, ImagingStudy, DiagnosticReport, Task.
 * - DICOM Modality Worklist entries derived from appointments.
 * These build standards-shaped payloads from RIS records. No external system is contacted unless configured.
 */

const esc = (s: unknown) => String(s ?? "").replace(/[|^~\\&\r\n]/g, " ").trim();
const ts = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().replace(/[-:T]/g, "").slice(0, 14) : "");
const hl7Date = (d: string | null | undefined) => (d ? d.replace(/-/g, "") : "");
const sex = (g: string) => ({ male: "M", female: "F", other: "O" }[g] ?? "U");

function msh(type: string, control: string) {
  return `MSH|^~\\&|NORTHGATE_RIS|NMH|HIS|NMH|${ts(new Date())}||${type}|${control}|P|2.5`;
}

export async function hl7ForOrder(c: Queryable, hospitalId: string, orderId: string, kind: "ADT^A04" | "ORM^O01" | "ORU^R01") {
  const o = await c.one<Record<string, string & Date>>(
    `SELECT o.*, p.mrn, p.full_name, p.dob, p.gender, p.phone, p.address, p.patient_type, pr.code proc_code, pr.name proc_name, pr.modality_id,
            s.accession_no, s.study_uid, r.report_no, r.findings, r.impression, r.status report_status, r.published_at, a.start_at
     FROM radiology_orders o JOIN patients p ON p.id=o.patient_id JOIN procedures pr ON pr.id=o.procedure_id
     LEFT JOIN studies s ON s.order_id=o.id LEFT JOIN radiology_reports r ON r.study_id=s.id
     LEFT JOIN appointments a ON a.order_id=o.id AND a.status NOT IN ('CANCELLED','RESCHEDULED')
     WHERE o.id=$1 AND o.hospital_id=$2 LIMIT 1`, [orderId, hospitalId]);
  if (!o) throw new AppError("NOT_FOUND", "Order not found.", 404);
  const [last, first] = [esc(o.full_name).split(" ").slice(-1)[0], esc(o.full_name).split(" ").slice(0, -1).join(" ")];
  const pid = `PID|1||${esc(o.mrn)}^^^NMH^MR||${last}^${first}||${hl7Date(o.dob as unknown as string)}|${sex(o.gender)}|||${esc(o.address)}||${esc(o.phone)}`;
  const pv1 = `PV1|1|${o.patient_type === "IP" ? "I" : o.patient_type === "EMERGENCY" ? "E" : "O"}|||||^${esc(o.referring_doctor)}`;
  const segs = [msh(kind, String(o.order_no)), kind === "ADT^A04" ? "EVN|A04|" + ts(new Date()) : null, pid, pv1];
  if (kind !== "ADT^A04") {
    segs.push(`ORC|${kind === "ORM^O01" ? "NW" : "RE"}|${esc(o.order_no)}|${esc(o.accession_no)}||${esc(o.status)}`);
    segs.push(`OBR|1|${esc(o.order_no)}|${esc(o.accession_no)}|${esc(o.proc_code)}^${esc(o.proc_name)}^NMH|${o.priority === "EMERGENCY" ? "S" : o.priority === "URGENT" ? "A" : "R"}||${ts(o.start_at)}|||||||||^${esc(o.referring_doctor)}||||||${ts(o.published_at)}||${esc(o.modality_id)}|${kind === "ORU^R01" ? (o.report_status === "PUBLISHED" ? "F" : "P") : ""}`);
    if (kind === "ORU^R01") {
      if (!o.report_no) throw new AppError("NO_REPORT", "No report exists for this order yet.", 409);
      segs.push(`OBX|1|TX|FINDINGS^Findings||${esc(o.findings)}||||||${o.report_status === "PUBLISHED" ? "F" : "P"}`);
      segs.push(`OBX|2|TX|IMPRESSION^Impression||${esc(o.impression)}||||||${o.report_status === "PUBLISHED" ? "F" : "P"}`);
    }
  }
  return segs.filter(Boolean).join("\r");
}

// ------------------------------------------------------------------ FHIR R4
const ref = (type: string, id: string | null | undefined) => (id ? { reference: `${type}/${id}` } : undefined);

export async function fhirResource(c: Queryable, hospitalId: string, type: string, id: string): Promise<Record<string, unknown>> {
  switch (type) {
    case "Patient": {
      const p = await c.one<Record<string, string>>("SELECT * FROM patients WHERE id=$1 AND hospital_id=$2", [id, hospitalId]);
      if (!p) break;
      return {
        resourceType: "Patient", id: p.id, active: p.status === "active",
        identifier: [{ system: "urn:nmh:mrn", value: p.mrn }],
        name: [{ text: p.full_name }], gender: p.gender, birthDate: p.dob ?? undefined,
        telecom: p.phone ? [{ system: "phone", value: p.phone }] : undefined,
        ...(p.merged_into_id ? { link: [{ other: ref("Patient", p.merged_into_id), type: "replaced-by" }] } : {}),
      };
    }
    case "Practitioner": {
      const p = await c.one<Record<string, string>>("SELECT * FROM practitioners WHERE id=$1 AND hospital_id=$2", [id, hospitalId]);
      if (!p) break;
      return { resourceType: "Practitioner", id: p.id, name: [{ text: p.full_name }], qualification: [{ code: { text: `${p.specialization} — ${p.subspecialization ?? ""}` } }] };
    }
    case "ServiceRequest": {
      const o = await c.one<Record<string, string>>(
        "SELECT o.*, pr.code, pr.name FROM radiology_orders o JOIN procedures pr ON pr.id=o.procedure_id WHERE o.id=$1 AND o.hospital_id=$2", [id, hospitalId]);
      if (!o) break;
      const status = { NEW: "draft", PENDING_VALIDATION: "draft", REQUIRES_CLARIFICATION: "on-hold", ON_HOLD: "on-hold", ACCEPTED: "active", SCHEDULED: "active", IN_PROGRESS: "active", COMPLETED: "completed", CANCELLED: "revoked" }[o.status];
      return {
        resourceType: "ServiceRequest", id: o.id, identifier: [{ system: "urn:nmh:order", value: o.order_no }], status, intent: "order",
        priority: { ROUTINE: "routine", URGENT: "urgent", EMERGENCY: "stat" }[o.priority], code: { coding: [{ system: "urn:nmh:procedure", code: o.code, display: o.name }] },
        subject: ref("Patient", o.patient_id), authoredOn: o.created_at, reasonCode: [{ text: o.clinical_indication }], bodySite: [{ text: o.body_part }],
      };
    }
    case "Appointment": {
      const a = await c.one<Record<string, string>>("SELECT * FROM appointments WHERE id=$1 AND hospital_id=$2", [id, hospitalId]);
      if (!a) break;
      const status = { BOOKED: "booked", CONFIRMED: "booked", REMINDER_SENT: "booked", CHECKED_IN: "checked-in", WAITING: "arrived", IN_PREPARATION: "arrived", READY_FOR_SCAN: "arrived", IN_PROGRESS: "arrived", SCAN_COMPLETED: "fulfilled", CANCELLED: "cancelled", NO_SHOW: "noshow", RESCHEDULED: "cancelled", ON_HOLD: "pending" }[a.status];
      return {
        resourceType: "Appointment", id: a.id, identifier: [{ value: a.appointment_no }], status, start: a.start_at, end: a.end_at, basedOn: [ref("ServiceRequest", a.order_id)],
        participant: [
          { actor: ref("Patient", a.patient_id), status: "accepted" },
          a.radiologist_id ? { actor: ref("Practitioner", a.radiologist_id), status: "accepted" } : null,
          { actor: { display: `Room ${a.room_id}` }, status: "accepted" },
        ].filter(Boolean),
      };
    }
    case "ImagingStudy": {
      const s = await c.one<Record<string, string>>("SELECT * FROM studies WHERE id=$1 AND hospital_id=$2", [id, hospitalId]);
      if (!s) break;
      const series = await c.query<Record<string, string | number>>("SELECT * FROM study_series WHERE study_id=$1 ORDER BY series_number", [id]);
      return {
        resourceType: "ImagingStudy", id: s.id, identifier: [{ system: "urn:dicom:uid", value: `urn:oid:${s.study_uid}` }, { type: { text: "Accession" }, value: s.accession_no }],
        status: s.status === "CANCELLED" ? "cancelled" : s.status === "IN_PROGRESS" ? "registered" : "available", subject: ref("Patient", s.patient_id),
        started: s.started_at, basedOn: [ref("ServiceRequest", s.order_id)], numberOfSeries: s.num_series, numberOfInstances: s.num_images,
        modality: [{ system: "http://dicom.nema.org/resources/ontology/DCM", code: s.modality_id }],
        series: series.map((x) => ({ uid: x.series_uid, number: x.series_number, description: x.description, numberOfInstances: x.num_images, modality: { code: x.modality } })),
        note: s.image_source === "demo" ? [{ text: "Demonstration metadata — no diagnostic images." }] : undefined,
      };
    }
    case "DiagnosticReport": {
      const r = await c.one<Record<string, string>>("SELECT * FROM radiology_reports WHERE id=$1 AND hospital_id=$2", [id, hospitalId]);
      if (!r) break;
      const status = { DRAFT: "preliminary", IN_PROGRESS: "preliminary", PENDING_VERIFICATION: "preliminary", VERIFIED: "preliminary", SIGNED: "final", FINALIZED: "final", PUBLISHED: r.has_addendum ? "amended" : "final" }[r.status];
      return {
        resourceType: "DiagnosticReport", id: r.id, identifier: [{ value: r.report_no }], status, category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0074", code: "RAD" }] }],
        code: { text: r.examination }, subject: ref("Patient", r.patient_id), imagingStudy: [ref("ImagingStudy", r.study_id)],
        resultsInterpreter: [ref("Practitioner", r.author_id)], issued: r.published_at ?? r.signed_at ?? undefined,
        conclusion: r.impression, presentedForm: [{ contentType: "text/plain", data: Buffer.from(`FINDINGS:\n${r.findings ?? ""}\n\nIMPRESSION:\n${r.impression ?? ""}`).toString("base64") }],
      };
    }
    case "Task": {
      const t = await c.one<Record<string, string>>("SELECT * FROM reporting_tasks WHERE id=$1 AND hospital_id=$2", [id, hospitalId]);
      if (!t) break;
      return {
        resourceType: "Task", id: t.id, intent: "order", code: { text: "Report imaging study" },
        status: { UNASSIGNED: "ready", ASSIGNED: "accepted", IN_PROGRESS: "in-progress", PENDING_VERIFICATION: "in-progress", COMPLETED: "completed", CANCELLED: "cancelled" }[t.status],
        priority: { ROUTINE: "routine", URGENT: "urgent", EMERGENCY: "stat" }[t.priority], focus: ref("ImagingStudy", t.study_id), owner: ref("Practitioner", t.assigned_to),
        restriction: { period: { end: t.sla_due_at } },
      };
    }
    default:
      throw new AppError("UNSUPPORTED", `Resource type ${type} is not supported.`, 400);
  }
  throw new AppError("NOT_FOUND", `${type}/${id} not found.`, 404);
}

/** DICOM Modality Worklist (MWL) entries for a scanner (AE title) and day — what a modality C-FIND would receive. */
export async function modalityWorklist(c: Queryable, hospitalId: string, aeTitle: string, from: Date, to: Date) {
  return c.query(
    `SELECT p.full_name "PatientName", p.mrn "PatientID", p.dob "PatientBirthDate", p.gender "PatientSex",
            o.order_no "RequestedProcedureID", coalesce(s.accession_no, o.order_no) "AccessionNumber", pr.name "RequestedProcedureDescription",
            e.modality_id "Modality", e.ae_title "ScheduledStationAETitle", a.start_at "ScheduledProcedureStepStartDateTime", a.appointment_no "ScheduledProcedureStepID"
     FROM appointments a JOIN patients p ON p.id=a.patient_id JOIN radiology_orders o ON o.id=a.order_id JOIN procedures pr ON pr.id=a.procedure_id
     JOIN equipment e ON e.id=a.equipment_id LEFT JOIN studies s ON s.appointment_id=a.id
     WHERE a.hospital_id=$1 AND e.ae_title=$2 AND a.start_at BETWEEN $3 AND $4 AND a.status NOT IN ('CANCELLED','RESCHEDULED','NO_SHOW','SCAN_COMPLETED')
     ORDER BY a.start_at`, [hospitalId, aeTitle, from, to]);
}
