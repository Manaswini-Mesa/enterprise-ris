import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { db } from "@/server/db";
import { normaliseRange } from "@/server/qa/common";
import { REPORT_TYPES, generateQaReport, type QaReport } from "@/server/qa/reports";
import { Alert, Card, EmptyState, PageHeader, Tabs, btnCls, inputCls } from "@/components/ui";
import { DataTable } from "@/components/client";

export default async function QaReports({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("qa.read");
  const sp = await searchParams;
  const modalities = await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id");
  const type = sp.type && sp.type in REPORT_TYPES ? sp.type : "monthly_quality";
  let report: QaReport | null = null, error: string | null = null, range = { from: "", to: "" };
  try {
    range = normaliseRange(sp.from, sp.to, 90);
    if (sp.type) report = await generateQaReport(actor, type, { ...range, modalityId: sp.modality || null });
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    error = e.message;
  }
  const qs = new URLSearchParams({ type, from: range.from, to: range.to, ...(sp.modality ? { modality: sp.modality } : {}) }).toString();
  const canExport = can(actor, "analytics.export") || can(actor, "qa.read");
  return (
    <div>
      <PageHeader title="QA reports" crumbs={[{ href: "/qa", label: "Quality" }, { label: "Reports" }]} />
      <Tabs tabs={[{ href: "/qa", label: "Overview" }, { href: "/qa/audits", label: "Audits" }, { href: "/qa/capa", label: "CAPA" },
        { href: "/qa/incidents", label: "Incidents" }, { href: "/qa/reports", label: "Reports", active: true }]} />
      <Card className="mb-4">
        <form method="get" className="flex flex-wrap items-end gap-2">
          <label className="text-xs font-medium text-muted">Report<select name="type" defaultValue={type} className={inputCls + " mt-0.5"}>
            {Object.entries(REPORT_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label className="text-xs font-medium text-muted">From<input type="date" name="from" defaultValue={range.from} className={inputCls + " mt-0.5"} /></label>
          <label className="text-xs font-medium text-muted">To<input type="date" name="to" defaultValue={range.to} className={inputCls + " mt-0.5"} /></label>
          <label className="text-xs font-medium text-muted">Modality<select name="modality" defaultValue={sp.modality ?? ""} className={inputCls + " mt-0.5"}>
            <option value="">All</option>{modalities.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <button type="submit" className={btnCls.primary}>Generate</button>
        </form>
      </Card>
      {error && <Alert tone="crit" title="Report could not be generated">{error}</Alert>}
      {!report && !error && <EmptyState title="Choose a report and period">Reports are computed from stored records at the time you generate them.</EmptyState>}
      {report && (
        <Card title={`${report.title} · ${report.from} to ${report.to}`} actions={canExport && <>
          <a className={btnCls.secondary} href={`/qa/reports/export?${qs}`}>Excel</a>
          <a className={btnCls.secondary} href={`/qa/reports/print?${qs}`} target="_blank" rel="noreferrer">PDF / print</a></>}>
          {report.notes.map((n) => <p key={n} className="mb-2 text-xs text-muted">{n}</p>)}
          <DataTable exportName={`qa-${report.type}`} pageSize={50} columns={report.columns.map((c, i) => ({ ...c, align: i === 0 ? "left" as const : typeof report!.rows[0]?.[c.key] === "number" ? "right" as const : "left" as const }))}
            rows={report.rows.map((r, i) => ({ id: String(i), cells: Object.fromEntries(report!.columns.map((c) => [c.key, r[c.key] == null ? "—" : String(r[c.key])])), values: r }))} />
        </Card>
      )}
    </div>
  );
}
