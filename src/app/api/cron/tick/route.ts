import { NextResponse } from "next/server";
import { runDueJobs } from "@/server/jobs/runner";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** External cron entry point (Vercel Cron, GitHub Actions, cron-job.org). Requires CRON_SECRET. */
async function handle(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  if (req.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const results = await runDueJobs();
  return NextResponse.json({ ranAt: new Date().toISOString(), results });
}
export const GET = handle;
export const POST = handle;
