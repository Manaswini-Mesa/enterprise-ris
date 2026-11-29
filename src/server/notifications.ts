import "server-only";
import type { Queryable } from "./db";
import type { Actor } from "./core";

/** Notifications visible to an actor: addressed to them, or broadcast to their active role. */
const VISIBLE = `n.hospital_id=$1 AND (n.user_id=$2 OR n.role_id=$3)`;

export async function unreadCount(c: Queryable, a: Actor) {
  const r = await c.one<{ n: number }>(
    `SELECT count(*)::int n FROM notifications n
     WHERE ${VISIBLE} AND NOT EXISTS (SELECT 1 FROM notification_reads r WHERE r.notification_id=n.id AND r.user_id=$2)`,
    [a.hospitalId, a.userId, a.role]);
  return r?.n ?? 0;
}

export type NotificationRow = {
  id: string; title: string; body: string | null; priority: string; category: string; link: string | null;
  created_at: Date; read_at: Date | null; role_id: string | null;
};
export async function listNotifications(c: Queryable, a: Actor, opts: { unreadOnly?: boolean; limit?: number } = {}) {
  return c.query<NotificationRow>(
    `SELECT n.id, n.title, n.body, n.priority, n.category, n.link, n.created_at, n.role_id, r.read_at
     FROM notifications n LEFT JOIN notification_reads r ON r.notification_id=n.id AND r.user_id=$2
     WHERE ${VISIBLE} ${opts.unreadOnly ? "AND r.read_at IS NULL" : ""}
     ORDER BY (r.read_at IS NULL) DESC, CASE n.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, n.created_at DESC
     LIMIT $4`,
    [a.hospitalId, a.userId, a.role, opts.limit ?? 200]);
}
export async function markRead(c: Queryable, a: Actor, ids: string[] | "all") {
  if (ids === "all") {
    await c.query(
      `INSERT INTO notification_reads (notification_id, user_id)
       SELECT n.id, $2 FROM notifications n WHERE ${VISIBLE} ON CONFLICT DO NOTHING`, [a.hospitalId, a.userId, a.role]);
  } else {
    for (const id of ids) {
      await c.query(
        `INSERT INTO notification_reads (notification_id, user_id)
         SELECT n.id, $2 FROM notifications n WHERE n.id=$4 AND ${VISIBLE} ON CONFLICT DO NOTHING`, [a.hospitalId, a.userId, a.role, id]);
    }
  }
}
