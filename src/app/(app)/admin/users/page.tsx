import { Fragment } from "react";
import { ActionButton, ActionForm, DataTable } from "@/components/client";
import { Badge, Card, Field, PageHeader, Tabs, Table, Td, Th, inputCls } from "@/components/ui";
import { PERMISSIONS, ROLES } from "@/lib/rbac";
import { fmtDateTime } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { createUserAction, resetPasswordAction, setActiveAction, setPermissionAction, setRolesAction } from "../actions";
import { PermToggle } from "./perm-toggle";

export const metadata = { title: "Users & roles" };

export default async function UsersPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const actor = await requireActor("admin.users");
  const { tab = "users" } = await searchParams;
  const users = await db.query<{ id: string; email: string; full_name: string; is_active: boolean; last_login_at: Date | null; roles: string[] | null }>(
    `SELECT u.id, u.email, u.full_name, u.is_active, u.last_login_at, array_agg(ur.role_id ORDER BY ur.role_id) FILTER (WHERE ur.role_id IS NOT NULL) roles
     FROM users u LEFT JOIN user_roles ur ON ur.user_id=u.id WHERE u.hospital_id=$1 GROUP BY u.id ORDER BY u.full_name`, [actor.hospitalId]);
  const matrix = await db.query<{ role_id: string; permission_id: string }>("SELECT role_id, permission_id FROM role_permissions");
  const has = new Set(matrix.map((m) => `${m.role_id}|${m.permission_id}`));
  const roleIds = Object.keys(ROLES) as (keyof typeof ROLES)[];
  const modules = [...new Set(Object.values(PERMISSIONS).map(([m]) => m))];

  return (
    <>
      <PageHeader title="Users, roles & permissions" crumbs={[{ href: "/admin", label: "Settings" }, { label: "Users & roles" }]}
        subtitle="Permissions are enforced on the server for every action. Changes take effect at the user's next request and are audited." />
      <Tabs tabs={[{ href: "?tab=users", label: "Users", active: tab === "users", count: users.length }, { href: "?tab=matrix", label: "Permission matrix", active: tab === "matrix" }]} />
      {tab === "users" ? (
        <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
          <DataTable
            exportName="users"
            columns={[{ key: "name", label: "Name" }, { key: "email", label: "Email" }, { key: "roles", label: "Roles" }, { key: "last", label: "Last sign-in" }, { key: "status", label: "Status" }, { key: "actions", label: "" }]}
            rows={users.map((u) => ({
              id: u.id,
              values: { name: u.full_name, email: u.email, roles: (u.roles ?? []).join(", "), last: u.last_login_at ? new Date(u.last_login_at).toISOString() : "", status: u.is_active ? "Active" : "Inactive" },
              cells: {
                name: <span className="font-medium text-navy">{u.full_name}</span>,
                email: u.email,
                roles: (
                  <details>
                    <summary className="cursor-pointer">{(u.roles ?? []).map((r) => <Badge key={r} className="mr-1">{ROLES[r as keyof typeof ROLES]}</Badge>)}</summary>
                    <div className="mt-2 w-72">
                      <ActionForm action={setRolesAction.bind(null, u.id)} submitLabel="Save roles">
                        <div className="grid grid-cols-1 gap-1">
                          {roleIds.map((r) => (
                            <label key={r} className="flex items-center gap-2 text-xs"><input type="checkbox" name="roles" value={r} defaultChecked={u.roles?.includes(r)} />{ROLES[r]}</label>
                          ))}
                        </div>
                      </ActionForm>
                    </div>
                  </details>
                ),
                last: fmtDateTime(u.last_login_at),
                status: <Badge tone={u.is_active ? "ok" : "neutral"}>{u.is_active ? "Active" : "Inactive"}</Badge>,
                actions: u.id === actor.userId ? <span className="text-xs text-muted">You</span> : (
                  <div className="flex flex-wrap justify-end gap-1">
                    <ActionButton variant={u.is_active ? "danger" : "secondary"} action={setActiveAction.bind(null, u.id, !u.is_active)}
                      confirm={u.is_active ? `Deactivate ${u.full_name}? Their sessions end immediately.` : undefined}>{u.is_active ? "Deactivate" : "Activate"}</ActionButton>
                    <ActionButton action={resetPasswordAction.bind(null, u.id)} reasonLabel="New temporary password (≥10 chars, 1 uppercase, 1 digit)" reasonMin={10}>Reset password</ActionButton>
                  </div>
                ),
              },
            }))}
          />
          <Card title="Create user">
            <ActionForm action={createUserAction} submitLabel="Create user" resetOnSuccess>
              <Field label="Full name" required><input name="full_name" className={inputCls} required /></Field>
              <Field label="Email" required><input name="email" type="email" className={inputCls} required /></Field>
              <Field label="Temporary password" required hint="At least 10 characters, one uppercase letter and one digit. Share it securely."><input name="password" type="password" className={inputCls} required autoComplete="new-password" /></Field>
              <fieldset>
                <legend className="mb-1 text-xs font-medium">Roles</legend>
                <div className="grid grid-cols-1 gap-1">
                  {roleIds.map((r) => <label key={r} className="flex items-center gap-2 text-xs"><input type="checkbox" name="roles" value={r} />{ROLES[r]}</label>)}
                </div>
              </fieldset>
            </ActionForm>
          </Card>
        </div>
      ) : (
        <Card bodyClass="p-0">
          <Table>
            <thead>
              <tr>
                <Th className="sticky left-0 z-10 min-w-64">Permission</Th>
                {roleIds.map((r) => <Th key={r} className="text-center"><span className="inline-block w-20 whitespace-normal leading-tight">{ROLES[r]}</span></Th>)}
              </tr>
            </thead>
            <tbody>
              {modules.map((m) => (
                <Fragment key={m}>
                  <tr><Td colSpan={roleIds.length + 1} className="bg-canvas text-xs font-semibold uppercase tracking-wide text-muted">{m}</Td></tr>
                  {Object.entries(PERMISSIONS).filter(([, [mod]]) => mod === m).map(([p, [, desc]]) => (
                    <tr key={p}>
                      <Td className="sticky left-0 bg-surface"><div className="text-sm">{desc}</div><code className="text-[11px] text-muted">{p}</code></Td>
                      {roleIds.map((r) => (
                        <Td key={r} className="text-center">
                          <PermToggle checked={has.has(`${r}|${p}`)} label={`${ROLES[r]}: ${desc}`} action={setPermissionAction.bind(null, r, p)} />
                        </Td>
                      ))}
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </>
  );
}
