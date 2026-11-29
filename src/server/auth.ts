import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { PERMISSIONS, type Permission, type RoleId } from "@/lib/rbac";
import { db, dbInfo, type Queryable } from "./db";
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
  let token: string;
  if (await persistentSessionsEnabled()) {
    token = randomBytes(32).toString("base64url");
    const ua = (await headers()).get("user-agent")?.slice(0, 200) ?? null;
    await db.query(
      `INSERT INTO sessions (id, user_id, active_role, expires_at, user_agent) VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval, $5)`,
      [sha(token), u.id, actor.role, String(SESSION_HOURS), ua]);
  } else {
    token = signSession(actor.email, actor.role);
  }
  await db.query("UPDATE users SET last_login_at=now() WHERE id=$1", [u.id]);
  await audit(db, actor, "auth.login", "user", u.id, `${u.full_name} signed in`);
  await setSessionCookie(token);
  return actor;
}

async function setSessionCookie(token: string) {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: SESSION_HOURS * 3600,
  });
}

/**
 * Sessions are stored server-side (revocable) when the database is persistent and shared.
 * With the ephemeral per-instance demo database (no DATABASE_URL on serverless), each server
 * instance has its own copy of the data, so a DB session created on one instance is unknown to
 * the next. In that mode sessions are stateless HMAC-signed cookies keyed by email, verifiable
 * by any instance. Set SESSION_SECRET in production.
 */
async function persistentSessionsEnabled() {
  return (await dbInfo()).persistent;
}
const SECRET = process.env.SESSION_SECRET
  ?? createHash("sha256").update(`ris-demo-session:${process.env.VERCEL_PROJECT_ID ?? process.env.VERCEL_URL ?? "local"}`).digest("hex");
const hmac = (s: string) => createHmac("sha256", SECRET).update(s).digest("base64url");

function signSession(email: string, role: string) {
  const body = Buffer.from(JSON.stringify({ e: email, r: role, x: Date.now() + SESSION_HOURS * 3600_000 })).toString("base64url");
  return `s.${body}.${hmac(body)}`;
}
function readSignedSession(token: string): { e: string; r: string } | null {
  const [, body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = hmac(body);
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as { e: string; r: string; x: number };
    return p.x > Date.now() ? p : null;
  } catch {
    return null;
  }
}

export async function logout() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token && !token.startsWith("s.")) await db.query("DELETE FROM sessions WHERE id=$1", [sha(token)]);
  jar.delete(SESSION_COOKIE);
}

/**
 * Open demo access (DEMO_OPEN_ACCESS, on by default): visitors without a session are signed in
 * automatically as the demo department head with every permission, so the whole application can be
 * explored without a login. Set DEMO_OPEN_ACCESS=false for any real deployment.
 */
export const openDemoAccess = () => process.env.DEMO_OPEN_ACCESS !== "false";
const DEMO_EMAIL = process.env.DEMO_OPEN_ACCESS_EMAIL ?? "head@demo.ris";
export const DEMO_ROLE_COOKIE = "ris_view_as";
/** Synthetic account used for each role in the open demo's "View as" switch. */
export const DEMO_ROLE_USERS: Record<RoleId, string> = {
  ADMIN: "admin@demo.ris", MA: "ma@demo.ris", DEPT_HEAD: "head@demo.ris", RADIOLOGIST: "radiologist@demo.ris",
  SENIOR_RADIOLOGIST: "senior@demo.ris", REPORTING_COORDINATOR: "coordinator@demo.ris", PEER_REVIEWER: "reviewer@demo.ris",
  QA_MANAGER: "qa@demo.ris", QA_AUDITOR: "auditor@demo.ris", TECHNICIAN: "tech@demo.ris", FRONT_DESK: "frontdesk@demo.ris",
  MANAGEMENT: "management@demo.ris",
};
/** "ALL" (default) = demo department head with every permission; otherwise the role's real permission set. */
export async function demoViewRole(): Promise<RoleId | "ALL"> {
  const v = (await cookies()).get(DEMO_ROLE_COOKIE)?.value;
  return v && v in DEMO_ROLE_USERS ? (v as RoleId) : "ALL";
}

async function demoActor(): Promise<Actor | null> {
  const view = await demoViewRole();
  const email = view === "ALL" ? DEMO_EMAIL : DEMO_ROLE_USERS[view];
  const u = await db.one<{ id: string }>("SELECT id FROM users WHERE lower(email)=lower($1) AND is_active", [email]);
  if (!u) return null;
  const a = await loadActor(db, u.id, view === "ALL" ? undefined : view);
  if (!a) return null;
  if (view === "ALL") return { ...a, roles: [a.role], permissions: new Set(Object.keys(PERMISSIONS)) };
  return { ...a, role: view, roles: [view] };
}

/** Current actor from the session cookie, or null (or the open-access demo actor). */
export async function getActor(): Promise<Actor | null> {
  const fromSession = await sessionActor();
  if (fromSession) return fromSession;
  return openDemoAccess() ? demoActor() : null;
}

async function sessionActor(): Promise<Actor | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  if (token.startsWith("s.")) {
    const p = readSignedSession(token);
    if (!p) return null;
    const u = await db.one<{ id: string }>("SELECT id FROM users WHERE lower(email)=lower($1) AND is_active", [p.e]);
    return u ? loadActor(db, u.id, p.r) : null;
  }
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

export async function switchRole(role: RoleId | "ALL") {
  const jar = await cookies();
  if (openDemoAccess() && !(await sessionActor())) {
    if (role !== "ALL" && !(role in DEMO_ROLE_USERS)) throw new AppError("FORBIDDEN", "Unknown role.", 403);
    if (role === "ALL") jar.delete(DEMO_ROLE_COOKIE);
    else jar.set(DEMO_ROLE_COOKIE, role, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 7 * 86400 });
    return;
  }
  if (role === "ALL") throw new AppError("FORBIDDEN", "Not available.", 403);
  const token = jar.get(SESSION_COOKIE)?.value;
  const actor = await getActor();
  if (!token || !actor) throw new AppError("AUTH", "Not signed in.", 401);
  if (!actor.roles.includes(role)) throw new AppError("FORBIDDEN", "You do not hold that role.", 403);
  if (token.startsWith("s.")) await setSessionCookie(signSession(actor.email, role));
  else await db.query("UPDATE sessions SET active_role=$2 WHERE id=$1", [sha(token), role]);
  await audit(db, actor, "auth.switch_role", "user", actor.userId, `Switched active role to ${role}`);
}
