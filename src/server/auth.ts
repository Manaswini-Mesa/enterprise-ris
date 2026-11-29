import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { Permission, RoleId } from "@/lib/rbac";
import { db, type Queryable } from "./db";
import { AppError, assertPerm, audit, type Actor } from "./core";
import { verifyPassword } from "./password";
export { hashPassword, verifyPassword } from "./password";

export const SESSION_COOKIE = "ris_session";
const SESSION_HOURS = Number(process.env.SESSION_HOURS ?? 10); // one clinical shift

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Build an Actor for a user id (used by sessions and by tests). */
export async function loadActor(c: Queryable, userId: string, activeRole?: string): Promise<Actor | null> {
  const u = await c.one<{ id: string; hospital_id: string; full_name: string; email: string; is_active: boolean }>(
    "SELECT id, hospital_id, full_name, email, is_active FROM users WHERE id=$1", [userId]);
  if (!u || !u.is_active) return null;
  const roles = (await c.query<{ role_id: RoleId }>("SELECT role_id FROM user_roles WHERE user_id=$1 ORDER BY role_id", [userId])).map((r) => r.role_id);
  if (!roles.length) return null;
  const role = (activeRole && roles.includes(activeRole as RoleId) ? activeRole : roles[0]) as RoleId;
  const perms = await c.query<{ permission_id: string }>("SELECT permission_id FROM role_permissions WHERE role_id=$1", [role]);
  const pr = await c.one<{ id: string }>("SELECT id FROM practitioners WHERE user_id=$1", [userId]);
  const st = await c.one<{ id: string }>("SELECT id FROM staff WHERE user_id=$1", [userId]);
  return {
    userId: u.id, hospitalId: u.hospital_id, name: u.full_name, email: u.email, role, roles,
    permissions: new Set(perms.map((p) => p.permission_id)),
    practitionerId: pr?.id ?? null, staffId: st?.id ?? null,
  };
}

export async function login(email: string, password: string) {
  const u = await db.one<{ id: string; password_hash: string; is_active: boolean; hospital_id: string; full_name: string }>(
    "SELECT id, password_hash, is_active, hospital_id, full_name FROM users WHERE lower(email)=lower($1)", [email.trim()]);
  // Same message for unknown user and wrong password.
  if (!u || !u.is_active || !(await verifyPassword(password, u.password_hash))) {
    throw new AppError("AUTH", "Email or password is incorrect.", 401);
  }
  const actor = await loadActor(db, u.id);
  if (!actor) throw new AppError("AUTH", "This account has no role assigned. Contact your administrator.", 403);
  const token = randomBytes(32).toString("base64url");
  const ua = (await headers()).get("user-agent")?.slice(0, 200) ?? null;
  await db.query(
    `INSERT INTO sessions (id, user_id, active_role, expires_at, user_agent) VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval, $5)`,
    [sha(token), u.id, actor.role, String(SESSION_HOURS), ua]);
  await db.query("UPDATE users SET last_login_at=now() WHERE id=$1", [u.id]);
  await audit(db, actor, "auth.login", "user", u.id, `${u.full_name} signed in`);
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: SESSION_HOURS * 3600,
  });
  return actor;
}

export async function logout() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await db.query("DELETE FROM sessions WHERE id=$1", [sha(token)]);
  jar.delete(SESSION_COOKIE);
}

/** Current actor from the session cookie, or null. */
export async function getActor(): Promise<Actor | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const s = await db.one<{ user_id: string; active_role: string }>(
    "SELECT user_id, active_role FROM sessions WHERE id=$1 AND expires_at > now()", [sha(token)]);
  if (!s) return null;
  return loadActor(db, s.user_id, s.active_role);
}

/** For pages: redirect to /login when signed out, show 403 page when lacking a permission. */
export async function requireActor(...perms: Permission[]): Promise<Actor> {
  const actor = await getActor();
  if (!actor) redirect("/login");
  for (const p of perms) {
    if (!actor.permissions.has(p)) redirect(`/forbidden?need=${encodeURIComponent(p)}`);
  }
  return actor;
}

/** For server actions / API routes: throws AppError instead of redirecting. */
export async function actorFor(...perms: Permission[]): Promise<Actor> {
  const actor = await getActor();
  if (!actor) throw new AppError("AUTH", "Your session has expired. Please sign in again.", 401);
  assertPerm(actor, ...perms);
  return actor;
}

export async function switchRole(role: RoleId) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const actor = await getActor();
  if (!token || !actor) throw new AppError("AUTH", "Not signed in.", 401);
  if (!actor.roles.includes(role)) throw new AppError("FORBIDDEN", "You do not hold that role.", 403);
  await db.query("UPDATE sessions SET active_role=$2 WHERE id=$1", [sha(token), role]);
  await audit(db, actor, "auth.switch_role", "user", actor.userId, `Switched active role to ${role}`);
}
