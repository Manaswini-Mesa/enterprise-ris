import Link from "next/link";
import { ActionForm } from "@/components/client";
import { Alert, Card, Field, Kpi, KpiGrid, PageHeader, StatusBadge, Table, Td, Th, inputCls } from "@/components/ui";
import { fmtDateTime } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db, dbInfo } from "@/server/db";
import { resetDemoAction } from "./actions";

export const metadata = { title: "Settings" };

export default async function AdminHome() {
  const actor = await requireActor();
  if (!["admin.settings", "admin.users", "admin.jobs", "audit.read"].some((p) => actor.permissions.has(p))) {
    const { redirect } = await import("next/navigation");
    redirect("/forbidden?need=admin.settings");
  }
  const H = actor.hospitalId;
  const [info, counts, jobs, integrations, recent] = await Promise.all([
    dbInfo(),
    db.one<Record<string, number>>(
      `SELECT (SELECT count(*) FROM users WHERE hospital_id=$1 AND is_active)::int users,
              (SELECT count(*) FROM patients WHERE hospital_id=$1 AND status='active')::int patients,
              (SELECT count(*) FROM rooms WHERE hospital_id=$1)::int rooms,
              (SELECT count(*) FROM equipment WHERE hospital_id=$1)::int equipment,
              (SELECT count(*) FROM procedures WHERE hospital_id=$1 AND is_active)::int procedures,
              (SELECT count(*) FROM scheduler_jobs WHERE last_status='failed')::int failed_jobs,
              (SELECT count(*) FROM scheduler_jobs WHERE NOT enabled)::int disabled_jobs,
              (SELECT count(*) FROM audit_logs WHERE hospital_id=$1 AND created_at > now() - interval '24 hours')::int audit_24h`, [H]),
    db.query<{ id: string; name: string; last_status: string | null; last_run_at: Date | null; next_run_at: Date | null; enabled: boolean }>(
      "SELECT id, name, last_status, last_run_at, next_run_at, enabled FROM scheduler_jobs ORDER BY last_status='failed' DESC, next_run_at LIMIT 6"),
    db.query<{ name: string; status: string }>("SELECT name, status FROM integrations WHERE hospital_id=$1 ORDER BY kind", [H]),
    db.query<{ created_at: Date; user_name: string; summary: string }>(
      "SELECT created_at, user_name, summary FROM audit_logs WHERE hospital_id=$1 ORDER BY id DESC LIMIT 8", [H]),
  ]);
  const c = counts!;
  return (
    <>
      <PageHeader title="Settings & administration" subtitle="Master data, access control, background jobs, integrations and audit." />
      <KpiGrid cols={6}>
        <Kpi label="Active users" value={c.users} href="/admin/users" />
        <Kpi label="Active patients" value={c.patients} />
        <Kpi label="Rooms / equipment" value={`${c.rooms} / ${c.equipment}`} href="/ma/resources" />
        <Kpi label="Active procedures" value={c.procedures} href="/admin/master?tab=procedures" />
        <Kpi label="Failed jobs" value={c.failed_jobs} tone={c.failed_jobs ? "crit" : "ok"} hint={`${c.disabled_jobs} disabled`} href="/admin/scheduler" />
        <Kpi label="Audit events (24 h)" value={c.audit_24h} href="/admin/audit" />
      </KpiGrid>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="System" actions={<Link href="/api/health" className="text-xs text-brand hover:underline">Health endpoint</Link>}>
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <dt className="text-muted">Database</dt><dd>{info.kind === "postgres" ? "PostgreSQL" : "Embedded PostgreSQL (PGlite)"}</dd>
            <dt className="text-muted">Persistence</dt><dd>{info.persistent ? "Persistent" : <span className="text-warn">Ephemeral (re-seeded on restart)</span>}</dd>
            <dt className="text-muted">Timezone</dt><dd>Asia/Kolkata (configurable)</dd>
          </dl>
          {!info.persistent && <div className="mt-3"><Alert tone="warn" title="Not for production">Set DATABASE_URL to a PostgreSQL database for durable storage.</Alert></div>}
        </Card>
        <Card title="Integrations" actions={<Link href="/admin/integrations" className="text-xs text-brand hover:underline">Manage</Link>}>
          <ul className="space-y-1.5 text-sm">
            {integrations.map((i) => <li key={i.name} className="flex justify-between gap-2"><span>{i.name}</span><StatusBadge status={i.status} /></li>)}
          </ul>
        </Card>
        <Card title="Background jobs" actions={<Link href="/admin/scheduler" className="text-xs text-brand hover:underline">All jobs</Link>} bodyClass="p-0">
          <Table>
            <thead><tr><Th>Job</Th><Th>Last run</Th><Th>Status</Th><Th>Next run</Th></tr></thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id}><Td>{j.name}</Td><Td>{fmtDateTime(j.last_run_at)}</Td><Td><StatusBadge status={!j.enabled ? "disabled" : j.last_status ?? "not run"} /></Td><Td>{fmtDateTime(j.next_run_at)}</Td></tr>
              ))}
            </tbody>
          </Table>
        </Card>
        <Card title="Recent activity" actions={<Link href="/admin/audit" className="text-xs text-brand hover:underline">Audit trail</Link>}>
          <ul className="space-y-1.5 text-sm">
            {recent.map((r, i) => <li key={i}><span className="text-muted">{fmtDateTime(r.created_at)} · {r.user_name}</span> — {r.summary}</li>)}
          </ul>
        </Card>
        {can(actor, "admin.demo_reset") && (
          <Card title="Demonstration data" className="lg:col-span-2">
            <p className="mb-3 text-sm text-muted">Deletes all records and re-creates the synthetic demo dataset (50 patients, ~100 appointments, reports, peer reviews, audits). All users are signed out. Only available while demo mode is on.</p>
            <ActionForm action={resetDemoAction} submitLabel="Reset & re-seed demo data" confirm="This permanently replaces all data with fresh demo data. Continue?">
              <Field label="Type RESET to confirm" className="max-w-xs"><input name="confirm" className={inputCls} autoComplete="off" /></Field>
            </ActionForm>
          </Card>
        )}
      </div>
    </>
  );
}
