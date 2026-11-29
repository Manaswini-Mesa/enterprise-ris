import { tx, type Queryable } from "../db";
import { AppError, assertAnyPerm, assertPerm, audit, notFound, notify, notifyStaff, type Actor } from "../core";
import { ensureReportingTask, registerImages } from "../workflow";

/**
 * Image integration layer. In this demonstration system images are *metadata only* (synthetic series rows
 * created by registerImages). A real viewer link is offered only when a DICOMweb endpoint and viewer are configured.
 */
export type StudyImaging = {
  study: {
    id: string; study_uid: string; accession_no: string; modality_id: string; status: string; images_status: string;
    images_available_at: Date | null; num_series: number; num_images: number; image_source: string; completed_at: Date | null;
    equipment_name: string | null; ae_title: string | null;
  };
  series: { id: string; series_uid: string; series_number: number; description: string | null; modality: string; num_images: number }[];
  integrations: { kind: string; name: string; status: string; last_message: string | null }[];
  viewerUrl: string | null;
  viewerNote: string;
  isDemo: boolean;
};

export async function getStudyImaging(actor: Actor, studyId: string, c?: Queryable): Promise<StudyImaging> {
  assertPerm(actor, "worklist.read");
  const run = async (q: Queryable) => {
    const study = await q.one<StudyImaging["study"]>(
      `SELECT s.id, s.study_uid, s.accession_no, s.modality_id, s.status, s.images_status, s.images_available_at, s.num_series,
              s.num_images, s.image_source, s.completed_at, e.name AS equipment_name, e.ae_title
       FROM studies s LEFT JOIN equipment e ON e.id=s.equipment_id WHERE s.id=$1 AND s.hospital_id=$2`, [studyId, actor.hospitalId]);
    if (!study) throw notFound("Study");
    const series = await q.query<StudyImaging["series"][number]>(
      "SELECT id, series_uid, series_number, description, modality, num_images FROM study_series WHERE study_id=$1 ORDER BY series_number", [studyId]);
    const integrations = await q.query<StudyImaging["integrations"][number]>(
      "SELECT kind, name, status, last_message FROM integrations WHERE hospital_id=$1 AND kind IN ('pacs','dicomweb') ORDER BY kind DESC", [actor.hospitalId]);
    const base = process.env.DICOMWEB_BASE_URL, viewer = process.env.DICOMWEB_VIEWER_URL;
    const viewerUrl = base && viewer && study.images_status !== "missing" && study.image_source === "pacs"
      ? `${viewer}?StudyInstanceUIDs=${encodeURIComponent(study.study_uid)}` : null;
    const viewerNote = viewerUrl
      ? "Opens the configured external DICOM viewer."
      : !base ? "No DICOMweb endpoint configured (DICOMWEB_BASE_URL). Images cannot be viewed from this system."
      : !viewer ? "DICOMweb is configured but no viewer URL (DICOMWEB_VIEWER_URL) is set."
      : "This study has demonstration metadata only; there are no pixel data to view.";
    return { study, series, integrations, viewerUrl, viewerNote, isDemo: study.image_source === "demo" };
  };
  return c ? run(c) : tx(run);
}

/**
 * Background job: (1) completed studies whose images have not arrived after 30 min → alert MA and the technician
 * (de-duplicated per study); (2) studies with images available but no reporting task → create the task.
 */
export async function reconcileImages(c: Queryable, actor: Actor) {
  const missing = await c.query<{ id: string; accession_no: string; images_status: string; technician_id: string | null }>(
    `SELECT s.id, s.accession_no, s.images_status, a.technician_id FROM studies s LEFT JOIN appointments a ON a.id=s.appointment_id
     WHERE s.hospital_id=$1 AND s.status='COMPLETED' AND s.images_status IN ('pending','missing')
       AND s.completed_at < now() - interval '30 minutes'`, [actor.hospitalId]);
  let alerted = 0;
  for (const s of missing) {
    const n = {
      hospitalId: actor.hospitalId, category: "imaging", priority: "high" as const, title: `Images not received: ${s.accession_no}`,
      body: "Scan completed over 30 minutes ago but images have not arrived. Check the modality → PACS transfer, then mark images received.",
      link: `/radiology/studies/${s.id}`, entityType: "study", entityId: s.id,
    };
    if (await notify(c, { ...n, roleId: "MA", dedupeKey: `missing-img:${s.id}` })) alerted++;
    await notifyStaff(c, s.technician_id, { ...n, dedupeKey: `missing-img-tech:${s.id}` });
  }
  const orphans = await c.query<{ id: string }>(
    `SELECT s.id FROM studies s WHERE s.hospital_id=$1 AND s.status='IMAGES_AVAILABLE'
     AND NOT EXISTS (SELECT 1 FROM reporting_tasks t WHERE t.study_id=s.id AND t.status<>'CANCELLED')`, [actor.hospitalId]);
  let tasksCreated = 0;
  for (const s of orphans) if ((await ensureReportingTask(c, actor, s.id)).created) tasksCreated++;
  return { missing: missing.length, alerted, tasksCreated };
}

/** Manual recovery: images confirmed on the modality/PACS → register them and create the reporting task. */
export async function markImagesReceived(actor: Actor, studyId: string, seriesCount = 3) {
  assertAnyPerm(actor, "study.perform", "report.assign");
  return tx(async (c) => {
    const s = await c.one<{ status: string; accession_no: string; images_status: string }>(
      "SELECT status, accession_no, images_status FROM studies WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [studyId, actor.hospitalId]);
    if (!s) throw notFound("Study");
    if (s.status !== "COMPLETED") {
      throw new AppError("INVALID_TRANSITION", s.status === "IN_PROGRESS"
        ? `Study ${s.accession_no} is still being scanned. Complete the scan first.`
        : `Images for study ${s.accession_no} are already registered (status ${s.images_status}).`, 409);
    }
    await registerImages(c, actor, studyId, seriesCount);
    await audit(c, actor, "study.images_recovered", "study", studyId, `Images marked as received for ${s.accession_no} (manual recovery)`, { previous: s.images_status });
    return { id: studyId };
  });
}
