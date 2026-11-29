import { afterAll, describe, expect, it } from "vitest";
import { closeDb, one, query } from "@/server/db";
import { HANDLERS } from "@/server/jobs/handlers";
import { runDueJobs, runJobNow, updateJob } from "@/server/jobs/runner";
import { asUser } from "./helpers";

describe("background scheduler", () => {
  afterAll(closeDb);

  it("every registered job executes successfully when triggered manually", async () => {
    const admin = await asUser("admin@demo.ris");
    const jobs = await query<{ id: string }>("SELECT id FROM scheduler_jobs ORDER BY id");
    expect(jobs.length).toBeGreaterThanOrEqual(25);
    for (const j of jobs) {
      if (!HANDLERS[j.id]) continue; // module handlers are covered in their own suites
      const r = await runJobNow(admin, j.id);
      expect(r.status, `${j.id}: ${r.output}`).toBe("success");
    }
  });

  it("non-admins cannot trigger jobs", async () => {
    const ma = await asUser("ma@demo.ris");
    await expect(runJobNow(ma, "case.closure")).rejects.toThrow(/not permitted/);
  });

  it("scheduled runs are idempotent per slot and never double-run", async () => {
    await query("UPDATE scheduler_jobs SET next_run_at = now() - interval '1 minute', lock_until=NULL");
    const now = new Date();
    const [a, b] = await Promise.all([runDueJobs(now), runDueJobs(now)]);
    const ids = [...a, ...b].map((r) => r.job);
    expect(new Set(ids).size).toBe(ids.length); // each job ran once across both concurrent ticks
    const again = await runDueJobs(now);
    expect(again).toHaveLength(0); // next_run_at moved forward
  });

  it("escalates the overdue unacknowledged critical finding and records a notification row", async () => {
    // (The first test may already have escalated it once; force it overdue again.)
    await query("UPDATE critical_findings SET ack_due_at = now() - interval '5 minutes' WHERE status IN ('NOTIFIED','ESCALATED')");
    const before = await one<{ n: number }>("SELECT coalesce(sum(escalation_level),0)::int n FROM critical_findings");
    const admin = await asUser("admin@demo.ris");
    await runJobNow(admin, "rad.critical_escalation");
    const after = await one<{ n: number }>("SELECT coalesce(sum(escalation_level),0)::int n FROM critical_findings");
    expect(after!.n).toBeGreaterThan(before!.n);
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM critical_findings WHERE status='NOTIFIED'"))!.n).toBe(0);
    // Re-running immediately does nothing: ack window was pushed forward.
    await runJobNow(admin, "rad.critical_escalation");
    expect((await one<{ n: number }>("SELECT coalesce(sum(escalation_level),0)::int n FROM critical_findings"))!.n).toBe(after!.n);
    const notes = await one<{ n: number }>("SELECT count(*)::int n FROM critical_notifications WHERE notes LIKE 'Automatic escalation%'");
    expect(notes!.n).toBeGreaterThan(0);
  });

  it("recovers the study whose reporting task was never generated", async () => {
    const admin = await asUser("admin@demo.ris");
    await runJobNow(admin, "rad.task_generation");
    const orphan = await one<{ n: number }>(`SELECT count(*)::int n FROM studies s WHERE status='IMAGES_AVAILABLE'
      AND NOT EXISTS (SELECT 1 FROM reporting_tasks t WHERE t.study_id=s.id AND t.status<>'CANCELLED')`);
    expect(orphan!.n).toBe(0);
  });

  it("failures are retried, logged and surfaced to administrators", async () => {
    let calls = 0;
    HANDLERS["case.closure"] = async () => { calls++; throw new Error("boom"); };
    await updateJob(await asUser("admin@demo.ris"), "case.closure", { maxRetries: 2 });
    const r = await runJobNow(await asUser("admin@demo.ris"), "case.closure");
    expect(r.status).toBe("failed");
    expect(calls).toBe(3);
    const log = await one<{ error: string; status: string }>("SELECT error, status FROM scheduler_execution_logs WHERE job_id='case.closure' ORDER BY started_at DESC LIMIT 1");
    expect(log!.status).toBe("failed");
    expect(log!.error).toMatch(/attempt 3: boom/);
    const n = await one<{ n: number }>("SELECT count(*)::int n FROM notifications WHERE role_id='ADMIN' AND title LIKE 'Background job failed%'");
    expect(n!.n).toBeGreaterThan(0);
  });

  it("rejects invalid cron expressions", async () => {
    await expect(updateJob(await asUser("admin@demo.ris"), "case.closure", { cron: "every minute" })).rejects.toThrow(/not a valid cron/);
  });
});
