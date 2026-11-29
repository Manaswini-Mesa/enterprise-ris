import { redirect } from "next/navigation";
import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { normaliseRange } from "@/server/qa/common";
import { generateQaReport } from "@/server/qa/reports";
import { fmtDateTime } from "@/lib/time";
import { Alert } from "@/components/ui";
import { AutoPrint } from "./auto-print";

const PRINT_CSS = `@media print {
  aside, header, nav, [data-app-chrome], .print\\:hidden { display: none !important; }
  main { max-width: none !important; padding: 0 !important; }
  body { background: #fff !important; }
  table { font-size: 10px; } tr { break-inside: avoid; }
}`;

export default async function PrintReport({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  if (!can(actor, "analytics.export") && !can(actor, "qa.read")) redirect("/forbidden?need=qa.read");
  const sp = await searchParams;
  try {
    const range = normaliseRange(sp.from, sp.to, 90);
    const r = await generateQaReport(actor, sp.type ?? "", { ...range, modalityId: sp.modality || null });
    return (
      <div className="bg-surface p-4">
        <style>{PRINT_CSS}</style>
        <div className="mb-3 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-lg font-semibold text-navy">{r.title}</h1>
            <p className="text-sm text-muted">{r.from} to {r.to}{sp.modality ? ` · ${sp.modality}` : ""} · generated {fmtDateTime(new Date())} by {actor.name}</p>
          </div>
          <AutoPrint />
        </div>
        {r.notes.map((n) => <p key={n} className="mb-1 text-xs text-muted">{n}</p>)}
        <table className="w-full border-collapse text-xs">
          <thead><tr>{r.columns.map((c) => <th key={c.key} className="border border-line bg-canvas px-2 py-1 text-left">{c.label}</th>)}</tr></thead>
          <tbody>{r.rows.length === 0 ? <tr><td colSpan={r.columns.length} className="border border-line px-2 py-4 text-center text-muted">No data for this period.</td></tr>
            : r.rows.map((row, i) => <tr key={i}>{r.columns.map((c) => <td key={c.key} className="border border-line px-2 py-1">{row[c.key] == null ? "—" : String(row[c.key])}</td>)}</tr>)}</tbody>
        </table>
        <p className="mt-3 text-[10px] text-muted">Synthetic demonstration data. Computed from stored records at generation time.</p>
      </div>
    );
  } catch (e) {
    if (e instanceof AppError) return <Alert tone="crit" title="Report could not be generated">{e.message}</Alert>;
    throw e;
  }
}
