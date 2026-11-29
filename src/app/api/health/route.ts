import { NextResponse } from "next/server";
import { dbInfo, query } from "@/server/db";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const info = await dbInfo();
    const [{ n }] = await query<{ n: number }>("SELECT count(*)::int n FROM scheduler_jobs WHERE last_status='failed'");
    return NextResponse.json({ status: "ok", database: info.kind, persistent: info.persistent, failedJobs: n });
  } catch {
    return NextResponse.json({ status: "error" }, { status: 503 });
  }
}
