import { ActionButton, ActionForm } from "@/components/client";
import { Card, PageHeader, StatusBadge, Table, Td, Th, cx, inputCls } from "@/components/ui";
import { fmtDateTime, minutesBetween } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { runJobAction, updateJobAction } from "../actions";

export const metadata = { title: "Scheduler" };

type Job = { id: string; name: string; job_group: string; description: string; cron: string; timezone: string; enabled: boolean;
  max_retries: number; next_run_at: Date | null; last_run_at: Date | null; last_status: string | null; lock_until: Date | null };

export default async function SchedulerPage({ searchParams }: { searchParams: Promise<{ job?: string }> }) {
  await requireActor("admin.jobs");
  const { job } = await searchParams;
  const jobs = await db.query<Job>("SELECT * FROM scheduler_jobs ORDER BY job_group, name");
  const logs = await db.query<{ id: string; job_id: string; trigger: string; status: string; attempt: number; started_at: Date; finished_at: Date | null; output: string | null; error: string | null; by: string | null }>(
    `SELECT l.*, u.full_name AS by FROM scheduler_execution_logs l LEFT JOIN users u ON u.id=l.triggered_by
     ${job ? "WHERE l.job_id=$1" : ""} ORDER BY l.started_at DESC LIMIT 60`, job ? [job] : []);
  const groups = [...new Set(jobs.map((j) => j.job_group))];
  return (
    <>
      <PageHeader title="Background jobs" crumbs={[{ href: "/admin", label: "Settings" }, { label: "Scheduler" }]}
        subtitle="Cron schedules run server-side in the hospital timezone. Runs are locked, idempotent per slot, retried on failure and logged." />
      <div className="space-y-4">
        {groups.map((g) => (
          <Card key={g} title={g} bodyClass="p-0">
            <Table>
              <thead><tr><Th>Job</Th><Th>Schedule</Th><Th>Last run</Th><Th>Status</Th><Th>Next run</Th><Th className="text-right">Actions</Th></tr></thead>
              <tbody>
                {jobs.filter((j) => j.job_group === g).map((j) => (
                  <tr key={j.id}>
                    <Td className="max-w-md">
                      <div className="font-medium text-navy">{j.name}</div>
                      <div className="text-xs text-muted">{j.description}</div>
                      <code className="text-[11px] text-muted">{j.id}</code>
                    </Td>
                    <Td>
                      <details>
                        <summary className="cursor-pointer text-sm"><code>{j.cron}</code> <span className="text-xs text-muted">{j.timezone}</span></summary>
                        <div className="mt-2 w-64">
                          <ActionForm action={updateJobAction.bind(null, j.id)} submitLabel="Save">
                            <label className="block text-xs">Cron<input name="cron" defaultValue={j.cron} className={cx(inputCls, "mt-0.5 font-mono")} /></label>
                            <label className="block text-xs">Timezone<input name="timezone" defaultValue={j.timezone} className={cx(inputCls, "mt-0.5")} /></label>
                            <label className="block text-xs">Retries<input name="max_retries" type="number" min={0} max={10} defaultValue={j.max_retries} className={cx(inputCls, "mt-0.5")} /></label>
                            <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="enabled" defaultChecked={j.enabled} /> Enabled</label>
                          </ActionForm>
                        </div>
                      </details>
                    </Td>
                    <Td className="whitespace-nowrap">{fmtDateTime(j.last_run_at)}</Td>
                    <Td>{!j.enabled ? <StatusBadge status="DISABLED" /> : j.lock_until && j.lock_until > new Date() ? <StatusBadge status="RUNNING" /> : <StatusBadge status={j.last_status ?? "not run yet"} />}</Td>
                    <Td className="whitespace-nowrap">{j.enabled ? fmtDateTime(j.next_run_at) : "—"}</Td>
                    <Td className="text-right">
                      <div className="flex justify-end gap-1">
                        <a href={`?job=${j.id}#history`} className="rounded px-2 py-1 text-xs text-brand hover:bg-brand-soft">History</a>
                        <ActionButton action={runJobAction.bind(null, j.id)} variant="secondary">Run now</ActionButton>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        ))}
        <Card id="history" title={job ? `Execution history — ${job}` : "Recent executions (all jobs)"} actions={job ? <a href="?#history" className="text-xs text-brand">Show all</a> : null} bodyClass="p-0">
          <Table>
            <thead><tr><Th>Started</Th><Th>Job</Th><Th>Trigger</Th><Th>Status</Th><Th>Attempts</Th><Th>Duration</Th><Th>Output / error</Th></tr></thead>
            <tbody>
              {logs.length === 0 && <tr><Td colSpan={7} className="py-6 text-center text-muted">No executions yet.</Td></tr>}
              {logs.map((l) => (
                <tr key={l.id}>
                  <Td className="whitespace-nowrap">{fmtDateTime(l.started_at)}</Td>
                  <Td><code className="text-xs">{l.job_id}</code></Td>
                  <Td>{l.trigger}{l.by ? ` (${l.by})` : ""}</Td>
                  <Td><StatusBadge status={l.status} /></Td>
                  <Td className="tabular">{l.attempt}</Td>
                  <Td className="tabular">{l.finished_at ? `${Math.max(0, (new Date(l.finished_at).getTime() - new Date(l.started_at).getTime()) / 1000).toFixed(1)} s` : minutesBetween(l.started_at, new Date()) + " min"}</Td>
                  <Td className="max-w-xl whitespace-pre-wrap text-xs">{l.error ? <span className="text-crit">{l.error}</span> : l.output}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      </div>
    </>
  );
}
