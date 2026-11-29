import { after } from "next/server";
import { NAV } from "@/lib/nav";
import { maybeTick } from "@/server/jobs/runner";
import { ROLES } from "@/lib/rbac";
import { Sidebar, Topbar } from "@/components/shell";
import { demoViewRole, openDemoAccess, requireActor } from "@/server/auth";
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
  const open = openDemoAccess();
  const view = open ? await demoViewRole() : null;
  const demoNote = open
    ? view === "ALL"
      ? `Open demo: no login needed. Viewing with all access as ${actor.name}. Use “View as” to see each role's screens. Synthetic data only.`
      : `Open demo: viewing as ${ROLES[view as keyof typeof ROLES]} (${actor.name}) with that role's real permissions. Synthetic data only.`
    : info.persistent
    ? "Demonstration system with synthetic data. Not a validated diagnostic workstation or medical device."
    : "Ephemeral demo database: synthetic data is re-created when the server restarts. Not for clinical use.";
  return (
    <div className="flex min-h-screen">
      <Sidebar items={items} unread={unread} />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar user={actor.name} unread={unread} switchRole={switchRoleAction} logout={logoutAction} demoNote={demoNote}
          viewAs={open}
          roles={open ? ["ALL", ...Object.keys(ROLES)] : actor.roles}
          activeRole={open ? (view as string) : actor.role}
          roleLabels={{ ALL: "All access (demo)", ...ROLES }} />
        <main className="mx-auto w-full max-w-[1500px] flex-1 px-4 py-5 lg:px-6">{children}</main>
      </div>
    </div>
  );
}
