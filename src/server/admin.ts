import "server-only";
import { PERMISSIONS, ROLES, type RoleId } from "@/lib/rbac";
import { query, resetDatabase, tx } from "./db";
import { AppError, assertPerm, audit, invalid, type Actor } from "./core";
import { hashPassword } from "./password";

/** Administration services: users/roles/permissions, master data, settings, integrations, demo reset. */

// ------------------------------------------------------------------ users & roles
export async function createUser(actor: Actor, input: { email: string; fullName: string; roles: string[]; password: string }) {
  assertPerm(actor, "admin.users");
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw invalid("Enter a valid email address.");
  if (input.fullName.trim().length < 2) throw invalid("Enter the user's full name.");
  if (input.password.length < 10 || !/[A-Z]/.test(input.password) || !/[0-9]/.test(input.password)) {
    throw invalid("Temporary password must be at least 10 characters with an uppercase letter and a digit.");
  }
  const roles = input.roles.filter((r) => r in ROLES);
  if (!roles.length) throw invalid("Assign at least one role.");
  return tx(async (c) => {
    const dup = await c.one("SELECT 1 FROM users WHERE lower(email)=$1", [email]);
    if (dup) throw new AppError("DUPLICATE", "A user with this email already exists.", 409);
    const u = await c.one<{ id: string }>(
      "INSERT INTO users (hospital_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4) RETURNING id",
      [actor.hospitalId, email, input.fullName.trim(), await hashPassword(input.password)]);
    for (const r of roles) await c.query("INSERT INTO user_roles VALUES ($1,$2)", [u!.id, r]);
    await audit(c, actor, "user.create", "user", u!.id, `Created user ${email} with roles ${roles.join(", ")}`);
    return u!.id;
  });
}

export async function setUserRoles(actor: Actor, userId: string, roles: string[]) {
  assertPerm(actor, "admin.users");
  const valid = roles.filter((r) => r in ROLES);
  if (!valid.length) throw invalid("A user must keep at least one role. Deactivate the account instead.");
  if (userId === actor.userId && !valid.includes("ADMIN")) throw invalid("You cannot remove your own administrator role.");
  await tx(async (c) => {
    const u = await c.one<{ email: string }>("SELECT email FROM users WHERE id=$1 AND hospital_id=$2", [userId, actor.hospitalId]);
    if (!u) throw new AppError("NOT_FOUND", "User not found.", 404);
    const before = (await c.query<{ role_id: string }>("SELECT role_id FROM user_roles WHERE user_id=$1", [userId])).map((r) => r.role_id);
    await c.query("DELETE FROM user_roles WHERE user_id=$1", [userId]);
    for (const r of valid) await c.query("INSERT INTO user_roles VALUES ($1,$2)", [userId, r]);
    await c.query("DELETE FROM sessions WHERE user_id=$1", [userId]); // force re-login with new permissions
    await audit(c, actor, "user.roles", "user", userId, `Roles for ${u.email}: ${before.join(", ")} → ${valid.join(", ")}`, { before, after: valid });
  });
}

export async function setUserActive(actor: Actor, userId: string, active: boolean) {
  assertPerm(actor, "admin.users");
  if (userId === actor.userId) throw invalid("You cannot deactivate your own account.");
  await tx(async (c) => {
    const u = await c.one<{ email: string }>("UPDATE users SET is_active=$2 WHERE id=$1 AND hospital_id=$3 RETURNING email", [userId, active, actor.hospitalId]);
    if (!u) throw new AppError("NOT_FOUND", "User not found.", 404);
    if (!active) await c.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
    await audit(c, actor, active ? "user.activate" : "user.deactivate", "user", userId, `${active ? "Activated" : "Deactivated"} ${u.email}`);
  });
}

export async function resetUserPassword(actor: Actor, userId: string, password: string) {
  assertPerm(actor, "admin.users");
  if (password.length < 10 || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    throw invalid("Temporary password must be at least 10 characters with an uppercase letter and a digit.");
  }
  await tx(async (c) => {
    const u = await c.one<{ email: string }>("UPDATE users SET password_hash=$2 WHERE id=$1 AND hospital_id=$3 RETURNING email",
      [userId, await hashPassword(password), actor.hospitalId]);
    if (!u) throw new AppError("NOT_FOUND", "User not found.", 404);
    await c.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
    await audit(c, actor, "user.password_reset", "user", userId, `Password reset for ${u.email} (sessions revoked)`);
  });
}

/** Toggle one cell of the role × permission matrix. ADMIN keeps admin.users to avoid lock-out. */
export async function setRolePermission(actor: Actor, roleId: string, permission: string, granted: boolean) {
  assertPerm(actor, "admin.users");
  if (!(roleId in ROLES) || !(permission in PERMISSIONS)) throw invalid("Unknown role or permission.");
  if (roleId === "ADMIN" && ["admin.users", "admin.settings"].includes(permission) && !granted) {
    throw invalid("The administrator role must keep user and settings management to prevent lock-out.");
  }
  await tx(async (c) => {
    if (granted) await c.query("INSERT INTO role_permissions VALUES ($1,$2) ON CONFLICT DO NOTHING", [roleId, permission]);
    else await c.query("DELETE FROM role_permissions WHERE role_id=$1 AND permission_id=$2", [roleId, permission]);
    await audit(c, actor, "rbac.permission", "role", roleId, `${granted ? "Granted" : "Revoked"} ${permission} ${granted ? "to" : "from"} ${ROLES[roleId as RoleId]}`);
  });
}

// ------------------------------------------------------------------ settings & master data
export const SETTING_DEFS: { key: string; label: string; type: "boolean" | "number" | "list" | "text"; help: string }[] = [
  { key: "reporting.require_verification", label: "Require separate verification before signing", type: "boolean", help: "Adds Pending verification → Verified to the report lifecycle." },
  { key: "reporting.autosave_seconds", label: "Report autosave interval (seconds)", type: "number", help: "" },
  { key: "critical.ack_minutes", label: "Critical finding acknowledgement window (minutes)", type: "number", help: "Unacknowledged findings escalate after this window." },
  { key: "critical.escalation_chain", label: "Critical escalation chain", type: "list", help: "Comma-separated, in order." },
  { key: "scheduling.late_threshold_min", label: "Late arrival threshold (minutes)", type: "number", help: "" },
  { key: "scheduling.wait_alert_min", label: "Waiting-time alert (minutes)", type: "number", help: "" },
  { key: "scheduling.overrun_alert_min", label: "Scan overrun alert (minutes)", type: "number", help: "" },
  { key: "orders.pending_alert_hours", label: "Pending order alert (hours)", type: "number", help: "" },
  { key: "orders.emergency_bypass_validation", label: "Emergency orders bypass validation (audited exception)", type: "boolean", help: "" },
  { key: "peer.default_due_days", label: "Peer review due (days)", type: "number", help: "" },
  { key: "peer.reviewer_max_open", label: "Max open reviews per reviewer", type: "number", help: "" },
  { key: "hospital.timezone", label: "Hospital timezone", type: "text", help: "IANA name, e.g. Asia/Kolkata" },
];

export async function updateSetting(actor: Actor, key: string, raw: string) {
  assertPerm(actor, "admin.settings");
  const def = SETTING_DEFS.find((d) => d.key === key);
  if (!def) throw invalid("Unknown setting.");
  let value: unknown;
  if (def.type === "boolean") value = raw === "true" || raw === "on";
  else if (def.type === "number") {
    value = Number(raw);
    if (!Number.isFinite(value) || (value as number) < 0 || (value as number) > 100000) throw invalid(`${def.label}: enter a positive number.`);
  } else if (def.type === "list") {
    value = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (!(value as string[]).length) throw invalid(`${def.label}: enter at least one value.`);
  } else {
    value = raw.trim();
    if (key === "hospital.timezone") {
      try { Intl.DateTimeFormat("en", { timeZone: String(value) }); } catch { throw invalid("Unknown timezone."); }
    }
  }
  await tx(async (c) => {
    const before = await c.one<{ value: unknown }>("SELECT value FROM system_settings WHERE hospital_id=$1 AND key=$2", [actor.hospitalId, key]);
    await c.query(
      `INSERT INTO system_settings (hospital_id, key, value, updated_by, updated_at) VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (hospital_id, key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [actor.hospitalId, key, JSON.stringify(value), actor.userId]);
    await audit(c, actor, "settings.update", "setting", key, `${def.label} changed`, { before: before?.value ?? null, after: value });
  });
}

export async function updateSla(actor: Actor, id: string, minutes: number) {
  assertPerm(actor, "admin.settings");
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 60 * 24 * 30) throw invalid("SLA must be between 5 minutes and 30 days.");
  await tx(async (c) => {
    const r = await c.one<{ priority: string; modality_id: string | null; report_minutes: number }>(
      "UPDATE sla_definitions SET report_minutes=$2 WHERE id=$1 AND hospital_id=$3 RETURNING priority, modality_id, report_minutes",
      [id, minutes, actor.hospitalId]);
    if (!r) throw new AppError("NOT_FOUND", "SLA not found.", 404);
    await audit(c, actor, "sla.update", "sla", id, `SLA ${r.modality_id ?? "default"} ${r.priority} → ${minutes} min`);
  });
}

export async function addSla(actor: Actor, modalityId: string | null, priority: string, minutes: number) {
  assertPerm(actor, "admin.settings");
  if (!["ROUTINE", "URGENT", "EMERGENCY"].includes(priority)) throw invalid("Choose a priority.");
  if (!Number.isInteger(minutes) || minutes < 5) throw invalid("Enter the SLA in minutes (at least 5).");
  await tx(async (c) => {
    const id = await c.one<{ id: string }>(
      `INSERT INTO sla_definitions (hospital_id, modality_id, priority, report_minutes) VALUES ($1,$2,$3,$4)
       ON CONFLICT (hospital_id, modality_id, priority) DO UPDATE SET report_minutes=EXCLUDED.report_minutes RETURNING id`,
      [actor.hospitalId, modalityId || null, priority, minutes]);
    await audit(c, actor, "sla.upsert", "sla", id!.id, `SLA ${modalityId || "default"} ${priority} = ${minutes} min`);
  });
}

export async function updateProcedure(actor: Actor, id: string, p: { durationMin: number; prepInstructions: string; requiresPrep: boolean; requiresContrast: boolean; isActive: boolean }) {
  assertPerm(actor, "admin.settings");
  if (!Number.isInteger(p.durationMin) || p.durationMin < 5 || p.durationMin > 480) throw invalid("Duration must be 5–480 minutes.");
  await tx(async (c) => {
    const before = await c.one("SELECT duration_min, prep_instructions, requires_prep, requires_contrast, is_active FROM procedures WHERE id=$1 AND hospital_id=$2", [id, actor.hospitalId]);
    if (!before) throw new AppError("NOT_FOUND", "Procedure not found.", 404);
    await c.query("UPDATE procedures SET duration_min=$2, prep_instructions=$3, requires_prep=$4, requires_contrast=$5, is_active=$6 WHERE id=$1",
      [id, p.durationMin, p.prepInstructions || null, p.requiresPrep, p.requiresContrast, p.isActive]);
    await audit(c, actor, "procedure.update", "procedure", id, "Procedure updated", { before, after: p });
  });
}

export async function createProcedure(actor: Actor, p: { code: string; name: string; modalityId: string; bodyPart: string; durationMin: number; templateId?: string }) {
  assertPerm(actor, "admin.settings");
  if (!/^[A-Z0-9-]{2,20}$/.test(p.code)) throw invalid("Code: 2–20 characters, uppercase letters, digits or dashes.");
  if (!p.name.trim() || !p.bodyPart.trim()) throw invalid("Enter the procedure name and body part.");
  if (!Number.isInteger(p.durationMin) || p.durationMin < 5) throw invalid("Enter the duration in minutes.");
  return tx(async (c) => {
    const r = await c.one<{ id: string }>(
      `INSERT INTO procedures (hospital_id, code, name, modality_id, body_part, duration_min, template_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [actor.hospitalId, p.code, p.name.trim(), p.modalityId, p.bodyPart.trim(), p.durationMin, p.templateId || null]);
    await audit(c, actor, "procedure.create", "procedure", r!.id, `Procedure ${p.code} created`);
    return r!.id;
  });
}

export async function updateTemplate(actor: Actor, id: string, sections: { technique: string; findings: string; impression: string; recommendations: string }) {
  assertPerm(actor, "admin.settings");
  if (!sections.findings.trim() || !sections.impression.trim()) throw invalid("Templates need default findings and impression text.");
  await tx(async (c) => {
    const r = await c.one<{ name: string }>("UPDATE report_templates SET sections=$2 WHERE id=$1 AND hospital_id=$3 RETURNING name",
      [id, JSON.stringify(sections), actor.hospitalId]);
    if (!r) throw new AppError("NOT_FOUND", "Template not found.", 404);
    await audit(c, actor, "template.update", "report_template", id, `Template “${r.name}” updated`);
  });
}

export async function addHoliday(actor: Actor, date: string, name: string) {
  assertPerm(actor, "admin.settings");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !name.trim()) throw invalid("Enter a date and a name.");
  await tx(async (c) => {
    await c.query("INSERT INTO holidays (hospital_id, holiday_date, name) VALUES ($1,$2,$3) ON CONFLICT (hospital_id, holiday_date) DO UPDATE SET name=EXCLUDED.name",
      [actor.hospitalId, date, name.trim()]);
    await audit(c, actor, "holiday.upsert", "holiday", date, `Holiday ${date}: ${name.trim()}`);
  });
}
export async function removeHoliday(actor: Actor, id: string) {
  assertPerm(actor, "admin.settings");
  await tx(async (c) => {
    const r = await c.one<{ holiday_date: string }>("DELETE FROM holidays WHERE id=$1 AND hospital_id=$2 RETURNING holiday_date", [id, actor.hospitalId]);
    if (!r) throw new AppError("NOT_FOUND", "Holiday not found.", 404);
    await audit(c, actor, "holiday.delete", "holiday", id, `Holiday ${r.holiday_date} removed`);
  });
}

export async function addBranch(actor: Actor, name: string, city: string) {
  assertPerm(actor, "admin.settings");
  if (!name.trim()) throw invalid("Enter the branch name.");
  await tx(async (c) => {
    const r = await c.one<{ id: string }>("INSERT INTO branches (hospital_id, name, city) VALUES ($1,$2,$3) RETURNING id", [actor.hospitalId, name.trim(), city.trim() || null]);
    await audit(c, actor, "branch.create", "branch", r!.id, `Branch ${name.trim()} created`);
  });
}
export async function addDepartment(actor: Actor, branchId: string, code: string, name: string) {
  assertPerm(actor, "admin.settings");
  if (!/^[A-Z0-9-]{2,20}$/.test(code) || !name.trim()) throw invalid("Enter an uppercase code and a name.");
  await tx(async (c) => {
    const r = await c.one<{ id: string }>("INSERT INTO departments (hospital_id, branch_id, code, name) VALUES ($1,$2,$3,$4) RETURNING id",
      [actor.hospitalId, branchId || null, code, name.trim()]);
    await audit(c, actor, "department.create", "department", r!.id, `Department ${code} created`);
  });
}

export async function updateChecklist(actor: Actor, id: string, itemsText: string) {
  assertPerm(actor, "admin.settings");
  const items = itemsText.split("\n").map((s) => s.trim()).filter(Boolean).map((label, i) => ({ key: `i${i + 1}`, label }));
  if (!items.length) throw invalid("A checklist needs at least one item.");
  await tx(async (c) => {
    const r = await c.one<{ name: string }>("UPDATE qa_checklists SET items=$2 WHERE id=$1 AND hospital_id=$3 RETURNING name", [id, JSON.stringify(items), actor.hospitalId]);
    if (!r) throw new AppError("NOT_FOUND", "Checklist not found.", 404);
    await audit(c, actor, "checklist.update", "qa_checklist", id, `Checklist “${r.name}” updated (${items.length} items)`);
  });
}

// ------------------------------------------------------------------ integrations
export async function testIntegration(actor: Actor, id: string) {
  assertPerm(actor, "admin.settings");
  return tx(async (c) => {
    const i = await c.one<{ kind: string; name: string; status: string }>("SELECT kind, name, status FROM integrations WHERE id=$1 AND hospital_id=$2", [id, actor.hospitalId]);
    if (!i) throw new AppError("NOT_FOUND", "Integration not found.", 404);
    let msg: string;
    let status = i.status;
    if (i.kind === "dicomweb" && process.env.DICOMWEB_BASE_URL) {
      try {
        const res = await fetch(`${process.env.DICOMWEB_BASE_URL.replace(/\/$/, "")}/studies?limit=1`, { headers: { Accept: "application/dicom+json" }, signal: AbortSignal.timeout(5000) });
        status = res.ok ? "connected" : "error";
        msg = res.ok ? `QIDO-RS responded ${res.status}.` : `QIDO-RS responded ${res.status}.`;
      } catch (e) {
        status = "error";
        msg = `Connection failed: ${e instanceof Error ? e.message : "unknown error"}`;
      }
    } else if (i.status === "simulated") {
      msg = "Simulated adapter: works with demonstration data only. No external system is contacted.";
    } else {
      msg = "Pending configuration: required endpoint/credentials are not set. No connection was attempted.";
    }
    await c.query("UPDATE integrations SET status=$2, last_checked_at=now(), last_message=$3 WHERE id=$1", [id, status, msg]);
    await audit(c, actor, "integration.test", "integration", id, `${i.name}: ${msg}`);
    return msg;
  });
}

// ------------------------------------------------------------------ demo reset
export async function resetDemo(actor: Actor, confirm: string) {
  assertPerm(actor, "admin.demo_reset");
  if (confirm !== "RESET") throw invalid("Type RESET to confirm.");
  const demo = (await query<{ value: boolean }>("SELECT value FROM system_settings WHERE hospital_id=$1 AND key='demo.mode'", [actor.hospitalId]))[0];
  if (!demo?.value) throw new AppError("FORBIDDEN", "Demo reset is disabled because demo mode is off for this hospital.", 403);
  if (process.env.ALLOW_DEMO_RESET === "false") throw new AppError("FORBIDDEN", "Demo reset is disabled on this deployment.", 403);
  await resetDatabase();
}
