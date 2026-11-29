import { after } from "next/server";
import { NAV } from "@/lib/nav";
import { maybeTick } from "@/server/jobs/runner";
import { ROLES } from "@/lib/rbac";
import { Sidebar, Topbar } from "@/components/shell";
import { openDemoAccess, requireActor } from "@/server/auth";
import { db, dbInfo } from "@/server/db";
import { unreadCount } from "@/server/notifications";
import { logoutAction, switchRoleAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const actor = await requireActor();
  // Keep background jobs moving on serverless hosts: run due jobs after the response is sent (throttled).
  after(() => maybeTick());
  const has = (perms: readonly string[]) => perms.length === 0 || perms.some((p) => actor.permissions.has(p));
  const items = NAV.filter((n) => has(n.any)).map((n) => ({ ...n, children: n.children?.filter((c) => has(c.any)) }));
  const [unread, info] = await Promise.all([unreadCount(db, actor), dbInfo()]);
  const demoNote = openDemoAccess()
    ? `Open demo: no login needed. You are ${actor.name} with access to every module. Synthetic data only; not for clinical use.`
    : info.persistent
    ? "Demonstration system with synthetic data. Not a validated diagnostic workstation or medical device."
    : "Ephemeral demo database: synthetic data is re-created when the server restarts. Not for clinical use.";
  return (
    <div className="flex min-h-screen">
      <Sidebar items={items} unread={unread} />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar user={actor.name} roles={actor.roles} activeRole={actor.role} roleLabels={ROLES} unread={unread}
          switchRole={switchRoleAction} logout={logoutAction} demoNote={demoNote} />
        <main className="mx-auto w-full max-w-[1500px] flex-1 px-4 py-5 lg:px-6">{children}</main>
      </div>
    </div>
  );
}
