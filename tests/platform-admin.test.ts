import { afterAll, describe, expect, it } from "vitest";
import { createUser, setRolePermission, setUserRoles, updateSetting } from "@/server/admin";
import { dataset, parseFilters, toSpreadsheetML } from "@/server/analytics";
import { closeDb, db, one, query } from "@/server/db";
import { fhirResource, hl7ForOrder, modalityWorklist } from "@/server/integrations";
import { globalSearch } from "@/server/search";
import { addDaysStr, localDateStr, zonedInstant } from "@/lib/time";
import { asUser } from "./helpers";

describe("platform: admin, analytics, search, integrations, audit", () => {
  afterAll(closeDb);

  it("analytics volume matches a direct count of stored appointments", async () => {
    const admin = await asUser("management@demo.ris");
    const f = parseFilters({});
    const d = await dataset(db, admin, "volume", f);
    const total = d.rows.reduce((n, r) => n + Number(r.total), 0);
    const direct = await one<{ n: number }>(
      "SELECT count(*)::int n FROM appointments WHERE start_at >= $1 AND start_at < $2 AND status<>'RESCHEDULED'",
      [zonedInstant(f.from, "00:00"), zonedInstant(addDaysStr(f.to, 1), "00:00")]);
    expect(total).toBe(direct!.n);
    expect(total).toBeGreaterThan(0);
  });

  it("every analytics dataset computes and exports to Excel XML", async () => {
    const a = await asUser("qa@demo.ris");
    const f = parseFilters({ from: addDaysStr(localDateStr(), -20) });
    const keys = ["volume", "modality", "rooms", "doctors", "technicians", "tat", "sla", "peer", "discrepancy", "audits", "capa", "incidents"] as const;
    const sets = [];
    for (const k of keys) sets.push(await dataset(db, a, k, f));
    const xml = toSpreadsheetML(sets);
    expect(xml).toContain("<Workbook");
    expect(sets.find((s) => s.key === "sla")!.rows.length).toBeGreaterThan(0);
  });

  it("anonymises doctor workload for roles without individual access", async () => {
    const auditor = await asUser("auditor@demo.ris");
    const d = await dataset(db, auditor, "doctors", parseFilters({}));
    expect(d.rows.every((r) => String(r.radiologist).startsWith("Radiologist "))).toBe(true);
  });

  it("global search respects role visibility", async () => {
    const ma = await asUser("ma@demo.ris");
    const mgmt = await asUser("management@demo.ris");
    const anita = await globalSearch(db, ma, "Anita");
    expect(anita.Patients?.length).toBeGreaterThanOrEqual(1);
    const none = await globalSearch(db, mgmt, "Anita");
    expect(none.Patients).toBeUndefined(); // management has no patient.read
    const acc = await one<{ accession_no: string }>("SELECT accession_no FROM studies LIMIT 1");
    const rad = await asUser("radiologist@demo.ris");
    expect((await globalSearch(db, rad, acc!.accession_no)).Studies?.length).toBe(1);
    expect((await globalSearch(db, ma, acc!.accession_no)).Studies).toBeUndefined(); // MA has no worklist.read
  });

  it("permission changes are enforced and the admin cannot lock themselves out", async () => {
    const admin = await asUser("admin@demo.ris");
    await expect(setRolePermission(admin, "ADMIN", "admin.users", false)).rejects.toThrow(/lock-out/);
    await setRolePermission(admin, "TECHNICIAN", "study.perform", false);
    expect((await asUser("tech@demo.ris")).permissions.has("study.perform")).toBe(false);
    await setRolePermission(admin, "TECHNICIAN", "study.perform", true);
    expect((await asUser("tech@demo.ris")).permissions.has("study.perform")).toBe(true);
    const ma = await asUser("ma@demo.ris");
    await expect(setRolePermission(ma, "MA", "admin.users", true)).rejects.toThrow(/not permitted/);
    await expect(setUserRoles(admin, admin.userId, ["MA"])).rejects.toThrow(/own administrator role/);
  });

  it("validates new users and settings", async () => {
    const admin = await asUser("admin@demo.ris");
    await expect(createUser(admin, { email: "x@demo.ris", fullName: "X Y", roles: ["MA"], password: "short" })).rejects.toThrow(/at least 10/);
    await expect(createUser(admin, { email: "ma@demo.ris", fullName: "Dup", roles: ["MA"], password: "Password123" })).rejects.toThrow(/already exists/);
    const id = await createUser(admin, { email: "new.ma@demo.ris", fullName: "New MA", roles: ["MA"], password: "Password123" });
    expect(id).toBeTruthy();
    await expect(updateSetting(admin, "critical.ack_minutes", "-5")).rejects.toThrow(/positive/);
    await updateSetting(admin, "reporting.require_verification", "true");
    const s = await one<{ value: boolean }>("SELECT value FROM system_settings WHERE key='reporting.require_verification'");
    expect(s!.value).toBe(true);
    await updateSetting(admin, "reporting.require_verification", "false");
  });

  it("audit log is append-only", async () => {
    await expect(query("UPDATE audit_logs SET summary='tampered'")).rejects.toThrow(/append-only/);
    await expect(query("DELETE FROM audit_logs")).rejects.toThrow(/append-only/);
  });

  it("builds FHIR resources, HL7 messages and modality worklist entries from RIS records", async () => {
    const a = await asUser("admin@demo.ris");
    const r = await one<{ id: string; order_id: string }>(
      "SELECT r.id, s.order_id FROM radiology_reports r JOIN studies s ON s.id=r.study_id WHERE r.status='PUBLISHED' LIMIT 1");
    const dr = await fhirResource(db, a.hospitalId, "DiagnosticReport", r!.id);
    expect(dr.resourceType).toBe("DiagnosticReport");
    expect(["final", "amended"]).toContain(dr.status);
    const oru = await hl7ForOrder(db, a.hospitalId, r!.order_id, "ORU^R01");
    expect(oru).toMatch(/^MSH\|\^~\\&\|NORTHGATE_RIS/);
    expect(oru).toContain("\rPID|1||MRN-");
    expect(oru).toContain("OBX|2|TX|IMPRESSION");
    const d = localDateStr();
    const mwl = await modalityWorklist(db, a.hospitalId, "NMH_CT1", zonedInstant(d, "00:00"), zonedInstant(addDaysStr(d, 7), "00:00"));
    expect(Array.isArray(mwl)).toBe(true);
    await expect(fhirResource(db, a.hospitalId, "Patient", "00000000-0000-0000-0000-000000000000")).rejects.toThrow(/not found/);
  });
});
