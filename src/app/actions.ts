"use server";

import { redirect } from "next/navigation";
import { ROLE_HOME, type RoleId } from "@/lib/rbac";
import { runAction } from "@/server/action";
import { actorFor, login, logout, switchRole } from "@/server/auth";
import { AppError } from "@/server/core";
import { db } from "@/server/db";
import { markRead } from "@/server/notifications";

export async function loginAction(fd: FormData) {
  const email = String(fd.get("email") ?? "");
  const password = String(fd.get("password") ?? "");
  const res = await runAction(async () => {
    if (!email || !password) throw new AppError("VALIDATION", "Enter your email and password.");
    const a = await login(email, password);
    return { data: ROLE_HOME[a.role] };
  }, { revalidate: [] });
  return res;
}
export async function logoutAction() {
  await logout();
}
export async function switchRoleAction(role: string) {
  return runAction(() => switchRole(role as RoleId | "ALL"), { revalidate: ["layout"] });
}
export async function markNotificationsRead(ids: string[] | "all") {
  return runAction(async () => {
    const a = await actorFor();
    await markRead(db, a, ids);
  }, { revalidate: ["layout"] });
}
export async function saveFilterAction(page: string, name: string, query: string) {
  return runAction(async () => {
    const a = await actorFor();
    if (!name.trim()) throw new AppError("VALIDATION", "Give the filter a name.");
    await db.query(
      `INSERT INTO saved_filters (user_id, page, name, query) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, page, name) DO UPDATE SET query=EXCLUDED.query`, [a.userId, page, name.trim().slice(0, 60), query]);
  }, { message: "Filter saved", revalidate: [page] });
}
export async function goHome() {
  redirect("/");
}
