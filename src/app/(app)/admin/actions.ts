"use server";

import { redirect } from "next/navigation";
import { formObject, runAction } from "@/server/action";
import * as admin from "@/server/admin";
import { actorFor, logout } from "@/server/auth";
import { runJobNow, updateJob } from "@/server/jobs/runner";

export async function createUserAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.createUser(await actorFor("admin.users"), {
    email: f.email ?? "", fullName: f.full_name ?? "", password: f.password ?? "", roles: fd.getAll("roles").map(String),
  }), { revalidate: ["/admin/users"], message: "User created" });
}
export async function setRolesAction(userId: string, fd: FormData) {
  return runAction(async () => admin.setUserRoles(await actorFor("admin.users"), userId, fd.getAll("roles").map(String)),
    { revalidate: ["/admin/users"], message: "Roles updated; the user's sessions were signed out" });
}
export async function setActiveAction(userId: string, active: boolean) {
  return runAction(async () => admin.setUserActive(await actorFor("admin.users"), userId, active), { revalidate: ["/admin/users"] });
}
export async function resetPasswordAction(userId: string, password: string) {
  return runAction(async () => admin.resetUserPassword(await actorFor("admin.users"), userId, password),
    { revalidate: ["/admin/users"], message: "Password reset" });
}
export async function setPermissionAction(roleId: string, permission: string, granted: boolean) {
  return runAction(async () => admin.setRolePermission(await actorFor("admin.users"), roleId, permission, granted), { revalidate: ["/admin/users"] });
}
export async function updateSettingAction(key: string, fd: FormData) {
  const v = fd.get("value");
  return runAction(async () => admin.updateSetting(await actorFor("admin.settings"), key, v === null ? "false" : String(v)),
    { revalidate: ["/admin/master"], message: "Saved" });
}
export async function updateSlaAction(id: string, fd: FormData) {
  return runAction(async () => admin.updateSla(await actorFor("admin.settings"), id, Number(fd.get("minutes"))), { revalidate: ["/admin/master"], message: "Saved" });
}
export async function addSlaAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.addSla(await actorFor("admin.settings"), f.modality || null, f.priority, Number(f.minutes)),
    { revalidate: ["/admin/master"], message: "SLA saved" });
}
export async function updateProcedureAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.updateProcedure(await actorFor("admin.settings"), id, {
    durationMin: Number(f.duration_min), prepInstructions: f.prep_instructions ?? "", requiresPrep: f.requires_prep === "on",
    requiresContrast: f.requires_contrast === "on", isActive: f.is_active === "on",
  }), { revalidate: ["/admin/master"], message: "Saved" });
}
export async function createProcedureAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.createProcedure(await actorFor("admin.settings"), {
    code: (f.code ?? "").toUpperCase(), name: f.name ?? "", modalityId: f.modality_id, bodyPart: f.body_part ?? "", durationMin: Number(f.duration_min), templateId: f.template_id,
  }), { revalidate: ["/admin/master"], message: "Procedure created" });
}
export async function updateTemplateAction(id: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.updateTemplate(await actorFor("admin.settings"), id, {
    technique: f.technique ?? "", findings: f.findings ?? "", impression: f.impression ?? "", recommendations: f.recommendations ?? "",
  }), { revalidate: ["/admin/master"], message: "Template saved" });
}
export async function addHolidayAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.addHoliday(await actorFor("admin.settings"), f.date, f.name), { revalidate: ["/admin/master"], message: "Holiday saved" });
}
export async function removeHolidayAction(id: string) {
  return runAction(async () => admin.removeHoliday(await actorFor("admin.settings"), id), { revalidate: ["/admin/master"] });
}
export async function addBranchAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.addBranch(await actorFor("admin.settings"), f.name ?? "", f.city ?? ""), { revalidate: ["/admin/master"], message: "Branch added" });
}
export async function addDepartmentAction(fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => admin.addDepartment(await actorFor("admin.settings"), f.branch_id, (f.code ?? "").toUpperCase(), f.name ?? ""),
    { revalidate: ["/admin/master"], message: "Department added" });
}
export async function updateChecklistAction(id: string, fd: FormData) {
  return runAction(async () => admin.updateChecklist(await actorFor("admin.settings"), id, String(fd.get("items") ?? "")),
    { revalidate: ["/admin/master"], message: "Checklist saved" });
}
export async function testIntegrationAction(id: string) {
  return runAction(async () => ({ message: await admin.testIntegration(await actorFor("admin.settings"), id) }), { revalidate: ["/admin/integrations"] });
}
export async function runJobAction(jobId: string) {
  return runAction(async () => {
    const r = await runJobNow(await actorFor("admin.jobs"), jobId);
    return { message: `${r.status === "success" ? "Completed" : r.status === "failed" ? "Failed" : "Skipped"}: ${r.output}` };
  }, { revalidate: ["/admin/scheduler"] });
}
export async function updateJobAction(jobId: string, fd: FormData) {
  const f = formObject(fd);
  return runAction(async () => updateJob(await actorFor("admin.jobs"), jobId, {
    cron: f.cron, timezone: f.timezone, enabled: f.enabled === "on", maxRetries: Number(f.max_retries),
  }), { revalidate: ["/admin/scheduler"], message: "Job updated" });
}
export async function resetDemoAction(fd: FormData) {
  const res = await runAction(async () => admin.resetDemo(await actorFor("admin.demo_reset"), String(fd.get("confirm") ?? "")), { revalidate: ["layout"] });
  if (res.ok) {
    await logout().catch(() => {});
    redirect("/login");
  }
  return res;
}
