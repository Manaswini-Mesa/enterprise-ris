import Link from "next/link";
import { ActionButton, ActionForm } from "@/components/client";
import { Badge, Card, EmptyState, PageHeader, Tabs, cx } from "@/components/ui";
import { fmtDateTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { listNotifications } from "@/server/notifications";
import { markNotificationsRead } from "../../actions";
import { savePrefsAction } from "./actions";

export const metadata = { title: "Notifications" };

export default async function Notifications({ searchParams }: { searchParams: Promise<{ show?: string; category?: string }> }) {
  const actor = await requireActor();
  const { show = "unread", category } = await searchParams;
  const all = await listNotifications(db, actor, { unreadOnly: show === "unread", limit: 300 });
  const rows = category ? all.filter((n) => n.category === category) : all;
  const cats = [...new Set(all.map((n) => n.category))].sort();
  const prefs = (await db.one<{ p: { email?: boolean; sms?: boolean } }>("SELECT notification_prefs p FROM users WHERE id=$1", [actor.userId]))?.p ?? {};
  return (
    <>
      <PageHeader title="Notifications" subtitle="Messages for you and for your current role. Critical items stay on top until read."
        actions={<ActionButton action={markNotificationsRead.bind(null, "all")}>Mark all as read</ActionButton>} />
      <Tabs tabs={[{ href: "?show=unread", label: "Unread", active: show === "unread" }, { href: "?show=all", label: "All (history)", active: show === "all" }]} />
      <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
        <div>
          {cats.length > 1 && (
            <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
              <Link href={`?show=${show}`} className={cx("rounded-full px-2.5 py-1 ring-1 ring-line", !category && "bg-sidebar text-white")}>All</Link>
              {cats.map((c) => (
                <Link key={c} href={`?show=${show}&category=${c}`} className={cx("rounded-full px-2.5 py-1 ring-1 ring-line", category === c && "bg-sidebar text-white")}>{label(c)}</Link>
              ))}
            </div>
          )}
          {rows.length === 0 ? (
            <EmptyState title={show === "unread" ? "You're all caught up" : "No notifications"}>
              New alerts from scheduling, reporting, peer review, QA and background jobs appear here.
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
              {rows.map((n) => (
                <li key={n.id} className={cx("flex gap-3 px-4 py-3", !n.read_at && "bg-brand-soft/40")}>
                  <div className="pt-0.5">
                    <Badge tone={n.priority === "critical" ? "crit" : n.priority === "high" ? "warn" : "neutral"}>{label(n.priority)}</Badge>
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className={cx("text-sm", !n.read_at && "font-semibold text-navy")}>
                      {n.link ? <Link href={n.link} className="hover:underline">{n.title}</Link> : n.title}
                    </div>
                    {n.body && <div className="text-sm text-muted">{n.body}</div>}
                    <div className="mt-0.5 text-xs text-muted">
                      {fmtDateTime(n.created_at)} · {label(n.category)}{n.role_id ? " · sent to your role" : ""}{n.read_at ? ` · read ${fmtDateTime(n.read_at)}` : ""}
                    </div>
                  </div>
                  {!n.read_at && <ActionButton variant="ghost" action={markNotificationsRead.bind(null, [n.id])}>Mark read</ActionButton>}
                </li>
              ))}
            </ul>
          )}
        </div>
        <Card title="Delivery preferences">
          <ActionForm action={savePrefsAction} submitLabel="Save preferences">
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked readOnly disabled /> In-app (always on)</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="email" defaultChecked={!!prefs.email} /> Email copy</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="sms" defaultChecked={!!prefs.sms} /> SMS for critical alerts</label>
            <p className="text-xs text-muted">Email/SMS are queued for delivery; no provider is configured in this deployment (see Settings → Integrations).</p>
          </ActionForm>
        </Card>
      </div>
    </>
  );
}
