import { DATASETS, dataset, parseFilters } from "@/server/analytics";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { fmtDateTime } from "@/lib/time";
import { PrintButton } from "./print-button";

export const metadata = { title: "Analytics report" };

/** Print-friendly report: use the browser's "Save as PDF". */
export default async function PrintReport({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("analytics.export");
  const f = parseFilters(await searchParams);
  const sets = await Promise.all(DATASETS.map((k) => dataset(db, actor, k, f)));
  return (
    <article className="mx-auto max-w-4xl bg-surface p-8 text-sm">
      <div className="no-print mb-4 flex justify-end"><PrintButton /></div>
      <header className="mb-6 border-b border-line pb-3">
        <h1 className="text-xl font-semibold text-navy">Radiology department report</h1>
        <p className="text-muted">Northgate Multispeciality Hospital (Demo) · Period {f.from} to {f.to} · Generated {fmtDateTime(new Date())} by {actor.name}</p>
      </header>
      {sets.map((d) => (
        <section key={d.key} className="mb-6 break-inside-avoid">
          <h2 className="font-semibold text-navy">{d.title}</h2>
          <p className="mb-1 text-xs text-muted">{d.subtitle}</p>
          {d.rows.length === 0 ? <p className="text-muted">No records in this period.</p> : (
            <table className="w-full border-collapse text-xs">
              <thead><tr>{d.columns.map((c) => <th key={c.key} className="border-b border-line py-1 pr-2 text-left">{c.label}</th>)}</tr></thead>
              <tbody>{d.rows.map((r, i) => <tr key={i}>{d.columns.map((c) => <td key={c.key} className="border-b border-line py-1 pr-2">{String(r[c.key] ?? "—")}</td>)}</tr>)}</tbody>
            </table>
          )}
        </section>
      ))}
      <footer className="mt-8 text-xs text-muted">Synthetic demonstration data. Computed from stored RIS records. Not validated for clinical decision-making.</footer>
    </article>
  );
}
