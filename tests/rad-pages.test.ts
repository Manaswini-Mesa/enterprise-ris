import { afterAll, describe, expect, it } from "vitest";
import { closeDb, db, one } from "@/server/db";
import { asUser } from "./helpers";
import { getReportForPrint, getStudyWorkspace } from "@/server/radiology/workspace";
import { listCriticalFindings, listCriticalNotifications } from "@/server/radiology/critical";
import { assignableRadiologists, unavailableWithOpenTasks } from "@/server/radiology/tasks";
import { getStudyImaging } from "@/server/radiology/imaging";
import { getTat } from "@/server/radiology/tat";

afterAll(closeDb);

/** Smoke tests for the read models behind the radiology pages (SQL correctness on seeded data). */
describe("radiology page read models", () => {
  it("loads the study workspace for a published report with critical finding, priors and versions", async () => {
    const head = await asUser("head@demo.ris");
    const r = await one<{ id: string; study_id: string }>(
      "SELECT r.id, r.study_id FROM radiology_reports r JOIN critical_findings f ON f.report_id=r.id LIMIT 1");
    const w = await getStudyWorkspace(head, r!.study_id);
    expect(w.report?.id).toBe(r!.id);
    expect(w.criticals.length).toBeGreaterThan(0);
    expect(w.critNotes.length).toBeGreaterThan(0);
    expect(w.versions.length).toBeGreaterThan(0);
    expect(w.templates.length).toBeGreaterThan(0);
    expect(w.imaging.viewerUrl).toBeNull(); // no DICOMweb configured
    const p = await getReportForPrint(head, r!.id);
    expect(p.report.mrn).toBeTruthy();
    expect(p.signatures.length).toBeGreaterThan(0);
  });
  it("loads a study without images and its imaging status", async () => {
    const rad = await asUser("radiologist@demo.ris");
    const s = await one<{ id: string }>("SELECT id FROM studies WHERE images_status='missing' LIMIT 1");
    const w = await getStudyWorkspace(rad, s!.id);
    expect(w.report).toBeNull();
    const img = await getStudyImaging(rad, s!.id);
    expect(img.isDemo).toBe(true);
    expect(img.integrations.map((i) => i.kind).sort()).toEqual(["dicomweb", "pacs"]);
  });
  it("dashboard helpers", async () => {
    const coord = await asUser("coordinator@demo.ris");
    const crit = await listCriticalFindings(db, coord.hospitalId, { openOnly: true });
    expect(crit.some((f) => f.overdue)).toBe(true);
    expect((await listCriticalNotifications(db, crit.map((c) => c.id))).length).toBeGreaterThan(0);
    const un = await unavailableWithOpenTasks(db, coord.hospitalId);
    expect(un.some((u) => u.full_name.includes("Farhan"))).toBe(true);
    const opts = await assignableRadiologists(db, coord.hospitalId, "CT");
    expect(opts.find((o) => o.name.includes("Farhan"))?.eligible).toBe(false);
    const tat = await getTat(coord, { days: 30 });
    expect(tat.stages).toHaveLength(5);
  });
});
