import { loadActor } from "@/server/auth";
import type { Actor } from "@/server/core";
import { db, one } from "@/server/db";

/** Build an Actor for a seeded demo account, e.g. asUser("ma@demo.ris"). Optionally choose the active role. */
export async function asUser(email: string, role?: string): Promise<Actor> {
  const u = await one<{ id: string }>("SELECT id FROM users WHERE email=$1", [email]);
  if (!u) throw new Error(`No seeded user ${email}`);
  const a = await loadActor(db, u.id, role);
  if (!a) throw new Error(`User ${email} has no role`);
  return a;
}
