import { getActor } from "@/server/auth";
import { AppError, audit, can } from "@/server/core";
import { db } from "@/server/db";
import { normaliseRange } from "@/server/qa/common";
import { generateQaReport } from "@/server/qa/reports";
import { toSpreadsheetML } from "@/server/qa/spreadsheet";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const actor = await getActor();
  if (!actor) return Response.json({ error: "Your session has expired. Please sign in again." }, { status: 401 });
  if (!can(actor, "analytics.export") && !can(actor, "qa.read")) return Response.json({ error: "You do not have permission to export QA reports." }, { status: 403 });
  const u = new URL(req.url);
  try {
    const range = normaliseRange(u.searchParams.get("from"), u.searchParams.get("to"), 90);
    const type = u.searchParams.get("type") ?? "";
    const report = await generateQaReport(actor, type, { ...range, modalityId: u.searchParams.get("modality") || null });
    await audit(db, actor, "qa.report.export", "qa_report", null, `Exported ${report.title} (${range.from} to ${range.to}) as Excel`);
    const name = `qa-${report.type}-${range.from}-${range.to}.xls`.replace(/[^A-Za-z0-9._-]/g, "_");
    return new Response(toSpreadsheetML(report), {
      headers: { "Content-Type": "application/vnd.ms-excel; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" },
    });
  } catch (e) {
    if (e instanceof AppError) return Response.json({ error: e.message }, { status: e.status });
    console.error("[qa export]", e);
    return Response.json({ error: "Export failed. Please try again." }, { status: 500 });
  }
}
