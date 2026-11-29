import type { Permission, RoleId } from "@/lib/rbac";
import type { Queryable } from "./db";

// ---------------------------------------------------------------- errors

export type Conflict = {
  code: string;
  message: string;
  /** Authorised users may override with a justification. Hard conflicts can never be overridden. */
  overridable: boolean;
};

/** A user-facing, expected failure (validation, permission, invalid transition, conflict). */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public conflicts?: Conflict[],
  ) {
    super(message);
  }
}
export const forbidden = (msg = "You do not have permission to perform this action.") => new AppError("FORBIDDEN", msg, 403);
export const notFound = (what = "Record") => new AppError("NOT_FOUND", `${what} was not found or you do not have access to it.`, 404);
export const invalid = (msg: string) => new AppError("VALIDATION", msg, 422);

// ---------------------------------------------------------------- actor

/** The authenticated user acting on the system. Every service function takes one. */
export type Actor = {
  userId: string;
  hospitalId: string;
  name: string;
  email: string;
  role: RoleId;
  roles: RoleId[];
  permissions: Set<string>;
  practitionerId: string | null;
  staffId: string | null;
};

/** The background-job runner acts as this pseudo-actor (all permissions, audited as "System scheduler"). */
export function systemActor(hospitalId: string): Actor {
  return {
    userId: "",
    hospitalId,
    name: "System scheduler",
    email: "system@ris.local",
    role: "ADMIN",
    roles: ["ADMIN"],
    permissions: new Set(["*"]),
    practitionerId: null,
    staffId: null,
  };
}

export function can(actor: Actor, perm: Permission) {
  return actor.permissions.has("*") || actor.permissions.has(perm);
}
export function assertPerm(actor: Actor, ...perms: Permission[]) {
  for (const p of perms) if (!can(actor, p)) throw forbidden(`Your role (${actor.role}) is not permitted to: ${p}.`);
}
export function assertAnyPerm(actor: Actor, ...perms: Permission[]) {
  if (!perms.some((p) => can(actor, p))) throw forbidden();
}

// ---------------------------------------------------------------- audit

export async function audit(
  c: Queryable,
  actor: Actor,
  action: string,
  entityType: string,
  entityId: string | null,
  summary: string,
  details?: Record<string, unknown>,
) {
  await c.query(
    `INSERT INTO audit_logs (hospital_id, user_id, user_name, role_id, action, entity_type, entity_id, summary, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [actor.hospitalId, actor.userId || null, actor.name, actor.role, action, entityType, entityId, summary, details ? JSON.stringify(details) : null],
  );
}

// ---------------------------------------------------------------- notifications

export type NotifyInput = {
  hospitalId: string;
  title: string;
  body?: string;
  priority?: "low" | "normal" | "high" | "critical";
  category: string;
  link?: string;
  entityType?: string;
  entityId?: string;
  /** Same key → only one notification is ever created (job re-runs, retries). */
  dedupeKey?: string;
} & ({ userId: string; roleId?: never } | { roleId: RoleId; userId?: never });

/** Create an in-app notification. Email/SMS are queued as outbound_messages (no provider configured → status queued_no_provider). */
export async function notify(c: Queryable, n: NotifyInput): Promise<boolean> {
  const row = await c.one<{ id: string }>(
    `INSERT INTO notifications (hospital_id, user_id, role_id, title, body, priority, category, link, entity_type, entity_id, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [n.hospitalId, n.userId ?? null, n.roleId ?? null, n.title, n.body ?? null, n.priority ?? "normal", n.category,
     n.link ?? null, n.entityType ?? null, n.entityId ?? null, n.dedupeKey ?? null],
  );
  if (!row) return false;
  if (n.userId) {
    const u = await c.one<{ email: string; prefs: { email?: boolean } }>(
      "SELECT email, notification_prefs AS prefs FROM users WHERE id=$1", [n.userId]);
    if (u?.prefs?.email) {
      await c.query("INSERT INTO outbound_messages (notification_id, channel, recipient) VALUES ($1,'email',$2)", [row.id, u.email]);
    }
  }
  return true;
}

/** Notify the user account linked to a practitioner (radiologist). */
export async function notifyPractitioner(c: Queryable, practitionerId: string | null | undefined, n: Omit<NotifyInput, "userId" | "roleId">) {
  if (!practitionerId) return;
  const p = await c.one<{ user_id: string | null }>("SELECT user_id FROM practitioners WHERE id=$1", [practitionerId]);
  if (p?.user_id) await notify(c, { ...n, userId: p.user_id } as NotifyInput);
}
export async function notifyStaff(c: Queryable, staffId: string | null | undefined, n: Omit<NotifyInput, "userId" | "roleId">) {
  if (!staffId) return;
  const s = await c.one<{ user_id: string | null }>("SELECT user_id FROM staff WHERE id=$1", [staffId]);
  if (s?.user_id) await notify(c, { ...n, userId: s.user_id } as NotifyInput);
}

// ---------------------------------------------------------------- numbering

/** Human-readable sequential numbers, e.g. nextNo(c,'ORD') → ORD-2026-000081. Transaction-safe. */
export async function nextNo(c: Queryable, prefix: string, year = new Date().getFullYear()) {
  const key = `${prefix}-${year}`;
  const r = await c.one<{ value: number }>(
    `INSERT INTO counters (key, value) VALUES ($1, 1)
     ON CONFLICT (key) DO UPDATE SET value = counters.value + 1 RETURNING value`,
    [key],
  );
  return `${prefix}-${year}-${String(r!.value).padStart(6, "0")}`;
}

// ---------------------------------------------------------------- settings

export async function getSetting<T>(c: Queryable, hospitalId: string, key: string, fallback: T): Promise<T> {
  const r = await c.one<{ value: T }>("SELECT value FROM system_settings WHERE hospital_id=$1 AND key=$2", [hospitalId, key]);
  return r ? r.value : fallback;
}

/** Resolve the reporting SLA (minutes) for a modality + priority. Modality-specific rows win over defaults. */
export async function slaMinutes(c: Queryable, hospitalId: string, modalityId: string, priority: string) {
  const r = await c.one<{ report_minutes: number }>(
    `SELECT report_minutes FROM sla_definitions
     WHERE hospital_id=$1 AND priority=$3 AND (modality_id=$2 OR modality_id IS NULL)
     ORDER BY modality_id NULLS LAST LIMIT 1`,
    [hospitalId, modalityId, priority],
  );
  return r?.report_minutes ?? (priority === "EMERGENCY" ? 60 : priority === "URGENT" ? 240 : 1440);
}
