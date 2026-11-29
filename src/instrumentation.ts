/**
 * Starts the in-process scheduler loop on long-running Node servers (next start / Docker).
 * On serverless hosts (Vercel) jobs are driven by /api/cron/tick and by opportunistic ticks.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.VERCEL || process.env.SCHEDULER_DISABLED === "true") return;
  const every = Number(process.env.SCHEDULER_INTERVAL_MS ?? 60_000);
  if (!every) return;
  const { maybeTick } = await import("./server/jobs/runner");
  setInterval(() => void maybeTick(every - 1000), every).unref?.();
  setTimeout(() => void maybeTick(0), 15_000).unref?.();
}
