import { DataTable, FilterBar } from "@/components/client";
import { Badge, PageHeader } from "@/components/ui";
import { ROLES } from "@/lib/rbac";
import { addDaysStr, fmtDateTime, localDateStr, zonedInstant } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";

export const metadata = { title: "Audit trail" };

export default async function AuditPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("audit.read");
  const sp = await searchParams;
  const from = sp.from || addDaysStr(localDateStr(), -7);
  const to = sp.to || localDateStr();
  const params: unknown[] = [actor.hospitalId, zonedInstant(from, "00:00"), zonedInstant(addDaysStr(to, 1), "00:00")];
  let where = "hospital_id=$1 AND created_at >= $2 AND created_at < $3";
  if (sp.entity) { params.push(sp.entity); where += ` AND entity_type=$${params.length}`; }
  if (sp.user) { params.push(`%${sp.user.toLowerCase()}%`); where += ` AND lower(user_name) LIKE $${params.length}`; }
  if (sp.action) { params.push(`${sp.action}%`); where += ` AND action LIKE $${params.length}`; }
  if (sp.id) { params.push(sp.id); where += ` AND entity_id=$${params.length}`; }
  const rows = await db.query<{ id: number; created_at: Date; user_name: string | null; role_id: string | null; action: string; entity_type: string; entity_id: string | null; summary: string | null; details: unknown }>(
    `SELECT id, created_at, user_name, role_id, action, entity_type, entity_id, summary, details FROM audit_logs WHERE ${where} ORDER BY id DESC LIMIT 2000`, params);
  const entities = await db.query<{ entity_type: string }>("SELECT DISTINCT entity_type FROM audit_logs WHERE hospital_id=$1 ORDER BY 1", [actor.hospitalId]);
  return (
    <>
      <PageHeader title="Audit trail" crumbs={[{ href: "/admin", label: "Settings" }, { label: "Audit trail" }]}
        subtitle="Append-only record of sensitive actions with user attribution and timestamps (Asia/Kolkata). The table rejects updates and deletes at database level." />
      <FilterBar filters={[
        { name: "from", label: "From", type: "date" }, { name: "to", label: "To", type: "date" },
        { name: "entity", label: "Record type", type: "select", options: entities.map((e) => ({ value: e.entity_type, label: e.entity_type })) },
        { name: "action", label: "Action starts with", type: "text" }, { name: "user", label: "User", type: "text" },
      ]} />
      <DataTable exportName="audit-trail" pageSize={50}
        columns={[{ key: "time", label: "Time" }, { key: "user", label: "User" }, { key: "action", label: "Action" }, { key: "entity", label: "Record" }, { key: "summary", label: "Summary" }]}
        rows={rows.map((r) => ({
          id: String(r.id),
          values: { time: new Date(r.created_at).toISOString(), user: `${r.user_name ?? ""} ${r.role_id ?? ""}`, action: r.action, entity: `${r.entity_type} ${r.entity_id ?? ""}`, summary: `${r.summary ?? ""} ${r.details ? JSON.stringify(r.details) : ""}` },
          cells: {
            time: <span className="whitespace-nowrap tabular">{fmtDateTime(r.created_at)}</span>,
            user: <span>{r.user_name}<span className="block text-xs text-muted">{r.role_id ? ROLES[r.role_id as keyof typeof ROLES] : ""}</span></span>,
            action: <Badge>{r.action}</Badge>,
            entity: <span className="text-xs">{r.entity_type}<code className="block text-[10px] text-muted">{r.entity_id?.slice(0, 13)}</code></span>,
            summary: (
              <div className="max-w-xl">
                {r.summary}
                {r.details != null && <details className="mt-0.5"><summary className="cursor-pointer text-xs text-muted">Details</summary><pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-canvas p-2 text-[11px]">{JSON.stringify(r.details, null, 2)}</pre></details>}
              </div>
            ),
          },
        }))}
      />
      {rows.length === 2000 && <p className="mt-2 text-xs text-muted">Showing the latest 2,000 entries. Narrow the date range or filters to see older entries.</p>}
    </>
  );
}
