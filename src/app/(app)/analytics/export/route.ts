import { NextResponse } from "next/server";
import { DATASETS, dataset, parseFilters, toCsv, toSpreadsheetML, type DatasetKey } from "@/server/analytics";
import { getActor } from "@/server/auth";
import { audit, can } from "@/server/core";
import { db } from "@/server/db";

export const dynamic = "force-dynamic";

/** GET /analytics/export?format=xls|csv&dataset=volume&from=&to=&branch=&modality= */
export async function GET(req: Request) {
  const actor = await getActor();
  if (!actor) return new NextResponse("Authentication required", { status: 401 });
  if (!can(actor, "analytics.export")) return new NextResponse("Your role is not permitted to export reports.", { status: 403 });
  const sp = Object.fromEntries(new URL(req.url).searchParams.entries());
  const f = parseFilters(sp);
  const format = sp.format === "csv" ? "csv" : "xls";
  const keys: DatasetKey[] = sp.dataset && (DATASETS as readonly string[]).includes(sp.dataset) ? [sp.dataset as DatasetKey] : [...DATASETS];
  const sets = await Promise.all(keys.map((k) => dataset(db, actor, k, f)));
  await audit(db, actor, "analytics.export", "report", keys.join(","), `Exported ${keys.length} dataset(s) as ${format.toUpperCase()} for ${f.from}..${f.to}`);
  const name = `ris-${keys.length === 1 ? keys[0] : "analytics"}-${f.from}_${f.to}`;
  if (format === "csv") {
    return new NextResponse(toCsv(sets[0]), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}.csv"` } });
  }
  return new NextResponse(toSpreadsheetML(sets), {
    headers: { "Content-Type": "application/vnd.ms-excel; charset=utf-8", "Content-Disposition": `attachment; filename="${name}.xls"` },
  });
}
