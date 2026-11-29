import { tx } from "../db";
import { assertPerm, getSetting, notFound, type Actor } from "../core";
import { requiresVerification } from "../workflow";
import { listCriticalFindings, listCriticalNotifications } from "./critical";
import { getStudyImaging } from "./imaging";
import { listVersions, verifierOptions, type ReportRow } from "./reports";

/** Everything the study workspace page needs, read in one transaction (consistent snapshot). */
export async function getStudyWorkspace(actor: Actor, studyId: string) {
  assertPerm(actor, "worklist.read");
  return tx(async (c) => {
    const study = await c.one<{
      id: string; accession_no: string; study_uid: string; status: string; modality_id: string; images_status: string;
      started_at: Date | null; completed_at: Date | null; created_at: Date; num_series: number; num_images: number;
      patient_id: string; mrn: string; patient_name: string; dob: string | null; gender: string; patient_type: string; phone: string | null;
      clinical_history: string | null; allergies: string | null; safety_info: string | null; is_temporary: boolean;
      order_no: string; referring_doctor: string; referring_department: string | null; clinical_indication: string; clinical_notes: string | null;
      priority: string; laterality: string; contrast_required: boolean; body_part: string; procedure_name: string; procedure_code: string;
      modality_name: string; appointment_no: string | null; technician_name: string | null; room_name: string | null;
    }>(
      `SELECT s.id, s.accession_no, s.study_uid, s.status, s.modality_id, s.images_status, s.started_at, s.completed_at, s.created_at,
              s.num_series, s.num_images, p.id AS patient_id, p.mrn, p.full_name AS patient_name, p.dob::text AS dob, p.gender, p.patient_type,
              p.phone, p.clinical_history, p.allergies, p.safety_info, p.is_temporary, o.order_no, o.referring_doctor, p.referring_department,
              o.clinical_indication, o.clinical_notes, o.priority, o.laterality, o.contrast_required, o.body_part,
              pr.name AS procedure_name, pr.code AS procedure_code, m.name AS modality_name, a.appointment_no,
              st.full_name AS technician_name, rm.name AS room_name
       FROM studies s JOIN patients p ON p.id=s.patient_id JOIN radiology_orders o ON o.id=s.order_id
       JOIN procedures pr ON pr.id=s.procedure_id JOIN modalities m ON m.id=s.modality_id
       LEFT JOIN appointments a ON a.id=s.appointment_id LEFT JOIN staff st ON st.id=a.technician_id LEFT JOIN rooms rm ON rm.id=a.room_id
       WHERE s.id=$1 AND s.hospital_id=$2`, [studyId, actor.hospitalId]);
    if (!study) throw notFound("Study");

    const task = await c.one<{ id: string; status: string; version: number; priority: string; sla_due_at: Date; assigned_to: string | null; assigned_name: string | null; assigned_at: Date | null; completed_at: Date | null }>(
      `SELECT t.id, t.status, t.version, t.priority, t.sla_due_at, t.assigned_to, p.full_name AS assigned_name, t.assigned_at, t.completed_at
       FROM reporting_tasks t LEFT JOIN practitioners p ON p.id=t.assigned_to WHERE t.study_id=$1 AND t.status<>'CANCELLED'`, [studyId]);

    const report = await c.one<ReportRow & { author_name: string; verifier_name: string | null }>(
      `SELECT r.*, a.full_name AS author_name, v.full_name AS verifier_name FROM radiology_reports r
       JOIN practitioners a ON a.id=r.author_id LEFT JOIN practitioners v ON v.id=r.verifier_id WHERE r.study_id=$1`, [studyId]);

    const versions = report ? await listVersions(c, report.id) : [];
    const signatures = report ? await c.query<{ id: string; version_no: number; role: string; method: string; content_hash: string; signed_at: Date; signer: string }>(
      `SELECT s.id, s.version_no, s.role, s.method, s.content_hash, s.signed_at, p.full_name AS signer FROM report_signatures s
       JOIN practitioners p ON p.id=s.signer_practitioner_id WHERE s.report_id=$1 ORDER BY s.signed_at`, [report.id]) : [];
    const comments = report ? await c.query<{ id: string; kind: string; body: string; author_name: string; created_at: Date }>(
      "SELECT id, kind, body, author_name, created_at FROM report_comments WHERE report_id=$1 ORDER BY created_at DESC", [report.id]) : [];
    const deliveries = report ? await c.query<{ id: string; channel: string; status: string; message: string | null; created_at: Date }>(
      "SELECT id, channel, status, message, created_at FROM report_deliveries WHERE report_id=$1 ORDER BY created_at DESC LIMIT 10", [report.id]) : [];
    const criticals = report ? await listCriticalFindings(c, actor.hospitalId, { reportId: report.id }) : [];
    const critNotes = await listCriticalNotifications(c, criticals.map((f) => f.id));

    const priors = await c.query<{
      id: string; accession_no: string; created_at: Date; procedure_name: string; modality_id: string; status: string;
      report_id: string | null; report_status: string | null; impression: string | null; findings: string | null; signed_at: Date | null; author_name: string | null;
    }>(
      `SELECT s.id, s.accession_no, s.created_at, pr.name AS procedure_name, s.modality_id, s.status,
              r.id AS report_id, r.status AS report_status, r.impression, r.findings, r.signed_at, a.full_name AS author_name
       FROM studies s JOIN procedures pr ON pr.id=s.procedure_id LEFT JOIN radiology_reports r ON r.study_id=s.id
       LEFT JOIN practitioners a ON a.id=r.author_id
       WHERE s.patient_id=$1 AND s.id<>$2 AND s.hospital_id=$3 ORDER BY s.created_at DESC LIMIT 20`, [study.patient_id, studyId, actor.hospitalId]);

    const templates = await c.query<{ id: string; code: string; name: string; modality_id: string; body_part: string | null; sections: Record<string, string> }>(
      `SELECT id, code, name, modality_id, body_part, sections FROM report_templates WHERE hospital_id=$1 AND is_active
       ORDER BY (modality_id=$2) DESC, name`, [actor.hospitalId, study.modality_id]);

    const verifiers = await verifierOptions(c, actor.hospitalId, report?.author_id ?? actor.practitionerId);
    const needVerify = await requiresVerification(c, actor.hospitalId);
    const autosaveSeconds = await getSetting<number>(c, actor.hospitalId, "reporting.autosave_seconds", 20);
    const criticalCfg = {
      ackMinutes: await getSetting<number>(c, actor.hospitalId, "critical.ack_minutes", 30),
      chain: await getSetting<string[]>(c, actor.hospitalId, "critical.escalation_chain", []),
    };
    const imaging = await getStudyImaging(actor, studyId, c);
    const peerCase = report ? await c.one<{ id: string; case_no: string; status: string }>(
      "SELECT id, case_no, status FROM peer_review_cases WHERE report_id=$1 ORDER BY created_at DESC LIMIT 1", [report.id]) : null;

    return { study, task, report, versions, signatures, comments, deliveries, criticals, critNotes, priors, templates, verifiers,
      needVerify, autosaveSeconds, criticalCfg, imaging, peerCase };
  });
}
export type StudyWorkspace = Awaited<ReturnType<typeof getStudyWorkspace>>;

/** Report + context for the print page. */
export async function getReportForPrint(actor: Actor, reportId: string) {
  assertPerm(actor, "worklist.read");
  return tx(async (c) => {
    const r = await c.one<ReportRow & {
      author_name: string; verifier_name: string | null; mrn: string; patient_name: string; dob: string | null; gender: string;
      accession_no: string; procedure_name: string; referring_doctor: string; order_no: string; priority: string; completed_at: Date | null;
      hospital_name: string; study_uid: string;
    }>(
      `SELECT r.*, a.full_name AS author_name, v.full_name AS verifier_name, p.mrn, p.full_name AS patient_name, p.dob::text AS dob, p.gender,
              s.accession_no, s.study_uid, pr.name AS procedure_name, o.referring_doctor, o.order_no, o.priority, s.completed_at, h.name AS hospital_name
       FROM radiology_reports r JOIN practitioners a ON a.id=r.author_id LEFT JOIN practitioners v ON v.id=r.verifier_id
       JOIN patients p ON p.id=r.patient_id JOIN studies s ON s.id=r.study_id JOIN procedures pr ON pr.id=s.procedure_id
       JOIN radiology_orders o ON o.id=s.order_id JOIN hospitals h ON h.id=r.hospital_id
       WHERE r.id=$1 AND r.hospital_id=$2`, [reportId, actor.hospitalId]);
    if (!r) throw notFound("Report");
    const versions = await listVersions(c, reportId);
    const signatures = await c.query<{ version_no: number; role: string; method: string; content_hash: string; signed_at: Date; signer: string }>(
      `SELECT s.version_no, s.role, s.method, s.content_hash, s.signed_at, p.full_name AS signer FROM report_signatures s
       JOIN practitioners p ON p.id=s.signer_practitioner_id WHERE s.report_id=$1 ORDER BY s.signed_at`, [reportId]);
    return { report: r, versions, signatures };
  });
}
