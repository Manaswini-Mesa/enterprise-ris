import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import { db, query, tx } from "../db";
import { AppError, assertPerm, audit, systemActor, type Actor } from "../core";
import { HANDLERS } from "./handlers";

/**
 * Database-backed job scheduler (no browser timers).
 *
 * - Each job has a cron expression evaluated in its timezone (default Asia/Kolkata).
 * - `runDueJobs()` claims due jobs with an atomic UPDATE … WHERE lock expired, so concurrent
 *   instances/ticks never run the same job twice; the execution log's unique `run_key`
 *   (job@scheduled-slot) is a second idempotency guard.
 * - Failures are retried up to `max_retries` with the error of every attempt recorded.
 * - Triggered by: an in-process interval (long-running servers, see instrumentation.ts),
 *   an opportunistic tick after page renders, and POST /api/cron/tick (external cron).
 */

const INSTANCE = `${process.env.VERCEL_REGION ?? "local"}-${process.pid}-${randomUUID().slice(0, 6)}`;
const LOCK_MINUTES = 10;

export function nextRun(cron: string, tz: string, from: Date): Date {
  return CronExpressionParser.parse(cron, { currentDate: from, tz }).next().toDate();
}
export function validateCron(cron: string, tz = "Asia/Kolkata") {
  try {
    nextRun(cron, tz, new Date());
    return true;
  } catch {
    return false;
  }
}

type JobRow = { id: string; cron: string; timezone: string; enabled: boolean; max_retries: number; next_run_at: Date | null };

async function execute(job: JobRow, runKey: string, trigger: "schedule" | "manual" | "event", by: Actor | null, now: Date) {
  const log = await query<{ id: string }>(
    `INSERT INTO scheduler_execution_logs (job_id, run_key, trigger, status, triggered_by)
     VALUES ($1,$2,$3,'running',$4) ON CONFLICT (run_key) DO NOTHING RETURNING id`,
    [job.id, runKey, trigger, by?.userId || null]);
  if (!log[0]) return { status: "skipped" as const, output: "Duplicate run prevented (already executed for this slot)." };
  const logId = log[0].id;
  const handler = HANDLERS[job.id];
  const hospitals = await query<{ id: string }>("SELECT id FROM hospitals ORDER BY created_at");
  let lastErr = "";
  for (let attempt = 1; attempt <= Math.max(1, job.max_retries + 1); attempt++) {
    try {
      if (!handler) throw new Error(`No handler registered for job ${job.id}`);
      const outputs: string[] = [];
      for (const h of hospitals) {
        const out = await tx((c) => handler(c, systemActor(h.id), now));
        outputs.push(hospitals.length > 1 ? `[${h.id.slice(0, 8)}] ${out}` : out);
      }
      const output = outputs.join("\n").slice(0, 4000);
      await query(
        `UPDATE scheduler_execution_logs SET status='success', attempt=$2, finished_at=now(), output=$3, error=$4 WHERE id=$1`,
        [logId, attempt, output, lastErr || null]);
      await query("UPDATE scheduler_jobs SET last_run_at=now(), last_status='success' WHERE id=$1", [job.id]);
      return { status: "success" as const, output };
    } catch (e) {
      lastErr = `${lastErr ? lastErr + "\n" : ""}attempt ${attempt}: ${e instanceof Error ? e.message : String(e)}`.slice(-4000);
      console.error(`[scheduler] ${job.id} attempt ${attempt} failed`, e);
    }
  }
  await query(`UPDATE scheduler_execution_logs SET status='failed', attempt=$2, finished_at=now(), error=$3 WHERE id=$1`,
    [logId, Math.max(1, job.max_retries + 1), lastErr]);
  await query("UPDATE scheduler_jobs SET last_run_at=now(), last_status='failed' WHERE id=$1", [job.id]);
  // No silent failures: tell administrators.
  for (const h of hospitals) {
    await query(
      `INSERT INTO notifications (hospital_id, role_id, title, body, priority, category, link, dedupe_key)
       VALUES ($1,'ADMIN',$2,$3,'high','scheduler','/admin/scheduler',$4) ON CONFLICT (dedupe_key) DO NOTHING`,
      [h.id, `Background job failed: ${job.id}`, lastErr.slice(0, 500), `jobfail:${runKey}`]);
  }
  return { status: "failed" as const, output: lastErr };
}

/** Run every enabled job whose next_run_at has passed. Safe to call concurrently and repeatedly. */
export async function runDueJobs(now = new Date()) {
  // Initialise next_run_at for new/edited jobs.
  const fresh = await query<JobRow>("SELECT * FROM scheduler_jobs WHERE next_run_at IS NULL");
  for (const j of fresh) {
    await query("UPDATE scheduler_jobs SET next_run_at=$2 WHERE id=$1 AND next_run_at IS NULL", [j.id, nextRun(j.cron, j.timezone, now)]);
  }
  const due = await query<JobRow>(
    "SELECT * FROM scheduler_jobs WHERE enabled AND next_run_at <= $1 AND (lock_until IS NULL OR lock_until < $1) ORDER BY next_run_at",
    [now]);
  const results: { job: string; status: string; output: string }[] = [];
  for (const j of due) {
    const slot = j.next_run_at!;
    // Missed slots (server was down) collapse into a single catch-up run.
    const next = nextRun(j.cron, j.timezone, now);
    const claimed = await query<JobRow>(
      `UPDATE scheduler_jobs SET lock_until=$2, locked_by=$3, next_run_at=$4
       WHERE id=$1 AND enabled AND next_run_at=$5 AND (lock_until IS NULL OR lock_until < $6) RETURNING *`,
      [j.id, new Date(now.getTime() + LOCK_MINUTES * 60_000), INSTANCE, next, slot, now]);
    if (!claimed[0]) continue; // another instance took it
    try {
      const r = await execute(j, `${j.id}@${slot.toISOString()}`, "schedule", null, now);
      results.push({ job: j.id, ...r });
    } finally {
      await query("UPDATE scheduler_jobs SET lock_until=NULL, locked_by=NULL WHERE id=$1 AND locked_by=$2", [j.id, INSTANCE]);
    }
  }
  return results;
}

/** Manual trigger by an authorised administrator. Refuses while the job is already running. */
export async function runJobNow(actor: Actor, jobId: string) {
  assertPerm(actor, "admin.jobs");
  const now = new Date();
  const claimed = await query<JobRow>(
    `UPDATE scheduler_jobs SET lock_until=$2, locked_by=$3 WHERE id=$1 AND (lock_until IS NULL OR lock_until < $4) RETURNING *`,
    [jobId, new Date(now.getTime() + LOCK_MINUTES * 60_000), INSTANCE, now]);
  if (!claimed[0]) {
    const exists = await query("SELECT 1 FROM scheduler_jobs WHERE id=$1", [jobId]);
    if (!exists[0]) throw new AppError("NOT_FOUND", "Job not found.", 404);
    throw new AppError("JOB_RUNNING", "This job is already running. Wait for it to finish, then try again.", 409);
  }
  try {
    await audit(db, actor, "scheduler.manual_run", "scheduler_job", jobId, `Manually triggered ${jobId}`);
    return await execute(claimed[0], `${jobId}@manual:${randomUUID()}`, "manual", actor, now);
  } finally {
    await query("UPDATE scheduler_jobs SET lock_until=NULL, locked_by=NULL WHERE id=$1 AND locked_by=$2", [jobId, INSTANCE]);
  }
}

export async function updateJob(actor: Actor, jobId: string, patch: { cron?: string; enabled?: boolean; maxRetries?: number; timezone?: string }) {
  assertPerm(actor, "admin.jobs");
  const j = (await query<JobRow>("SELECT * FROM scheduler_jobs WHERE id=$1", [jobId]))[0];
  if (!j) throw new AppError("NOT_FOUND", "Job not found.", 404);
  const cron = patch.cron?.trim() ?? j.cron;
  const tz = patch.timezone?.trim() ?? j.timezone;
  try {
    Intl.DateTimeFormat("en", { timeZone: tz });
  } catch {
    throw new AppError("VALIDATION", `Unknown timezone “${tz}”.`, 422);
  }
  if (!validateCron(cron, tz)) throw new AppError("VALIDATION", `“${cron}” is not a valid cron expression (minute hour day month weekday).`, 422);
  const retries = patch.maxRetries ?? j.max_retries;
  if (retries < 0 || retries > 10) throw new AppError("VALIDATION", "Retries must be between 0 and 10.", 422);
  await query(
    "UPDATE scheduler_jobs SET cron=$2, timezone=$3, enabled=$4, max_retries=$5, next_run_at=$6 WHERE id=$1",
    [jobId, cron, tz, patch.enabled ?? j.enabled, retries, nextRun(cron, tz, new Date())]);
  await audit(db, actor, "scheduler.update", "scheduler_job", jobId, `Updated job ${jobId}`, { before: j, after: { cron, tz, enabled: patch.enabled ?? j.enabled, retries } });
}

// Opportunistic ticking (throttled per process) so jobs progress even on serverless hosts.
const g = globalThis as unknown as { __risLastTick?: number; __risTicking?: boolean };
export async function maybeTick(minIntervalMs = 60_000) {
  if (process.env.SCHEDULER_DISABLED === "true") return;
  const t = Date.now();
  if (g.__risTicking || (g.__risLastTick && t - g.__risLastTick < minIntervalMs)) return;
  g.__risTicking = true;
  g.__risLastTick = t;
  try {
    await runDueJobs();
  } catch (e) {
    console.error("[scheduler] tick failed", e);
  } finally {
    g.__risTicking = false;
  }
}
