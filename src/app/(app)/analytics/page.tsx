import { FilterBar } from "@/components/client";
import { ChartCard, Columns, Donut, HBars } from "@/components/charts";
import { Kpi, KpiGrid, PageHeader, Tabs, btnCls } from "@/components/ui";
import { label } from "@/lib/workflow-states";
import { dataset, parseFilters, type Dataset } from "@/server/analytics";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";

export const metadata = { title: "Reports & Analytics" };

const num = (v: unknown) => (v == null ? 0 : Number(v));
const sum = (d: Dataset, k: string) => d.rows.reduce((n, r) => n + num(r[k]), 0);

export default async function Analytics({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("analytics.read");
  const sp = await searchParams;
  const tab = ["operations", "reporting", "quality"].includes(sp.tab ?? "") ? (sp.tab as string) : "operations";
  const f = parseFilters(sp);
  const [branches, modalities] = await Promise.all([
    db.query<{ id: string; name: string }>("SELECT id, name FROM branches WHERE hospital_id=$1 ORDER BY name", [actor.hospitalId]),
    db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY name"),
  ]);
  const keys = ["volume", "modality", "rooms", "doctors", "technicians", "tat", "sla", "peer", "discrepancy", "audits", "capa", "incidents"] as const;
  const ds = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await dataset(db, actor, k, f)] as const))) as Record<(typeof keys)[number], Dataset>;

  const appts = sum(ds.volume, "total");
  const completed = sum(ds.volume, "completed");
  const noShow = sum(ds.volume, "no_show");
  const slaReports = sum(ds.sla, "reports");
  const slaOk = sum(ds.sla, "within_sla");
  const tatAvg = ds.tat.rows.length ? Math.round(ds.tat.rows.reduce((n, r) => n + num(r.avg_scan_to_publish_min) * num(r.reports), 0) / Math.max(1, sum(ds.tat, "reports"))) : null;
  const reviewed = sum(ds.discrepancy, "reviewed");
  const qs = new URLSearchParams(Object.entries({ from: f.from, to: f.to, branch: f.branch ?? "", modality: f.modality ?? "" }).filter(([, v]) => v)).toString();
  const exp = can(actor, "analytics.export");

  return (
    <>
      <PageHeader title="Reports & Analytics" subtitle={`${f.from} → ${f.to}`}
        actions={exp ? (
          <>
            <a className={btnCls.secondary} href={`/analytics/export?format=xls&${qs}`}>Excel</a>
            <a className={btnCls.secondary} href={`/analytics/export?format=csv&dataset=volume&${qs}`}>CSV</a>
            <a className={btnCls.secondary} href={`/analytics/print?${qs}`} target="_blank">PDF / print</a>
          </>
        ) : null} />
      <FilterBar filters={[
        { name: "from", label: "From", type: "date" }, { name: "to", label: "To", type: "date" },
        { name: "branch", label: "Department / site", type: "select", options: branches.map((b) => ({ value: b.id, label: b.name })) },
        { name: "modality", label: "Modality", type: "select", options: modalities.map((m) => ({ value: m.id, label: m.name })) },
      ]} />
      <KpiGrid cols={6}>
        <Kpi label="Appointments" value={appts} hint={`${completed} completed`} />
        <Kpi label="No-show rate" value={appts ? `${((noShow / appts) * 100).toFixed(1)}%` : "—"} hint={`${noShow} no-shows`} />
        <Kpi label="Avg scan → publish" value={tatAvg != null ? `${tatAvg} min` : "—"} hint={`${sum(ds.tat, "reports")} reports`} />
        <Kpi label="Reports within SLA" value={slaReports ? `${((slaOk / slaReports) * 100).toFixed(1)}%` : "—"} tone={slaReports && slaOk / slaReports < 0.9 ? "warn" : undefined} hint={`${slaOk} of ${slaReports}`} />
        <Kpi label="Peer discrepancy rate" value={reviewed ? `${((sum(ds.discrepancy, "discrepancies") / reviewed) * 100).toFixed(1)}%` : "—"} hint={`${reviewed} reviewed`} />
        <Kpi label="Open CAPA" value={ds.capa.rows.filter((r) => r.status !== "CLOSED").reduce((n, r) => n + num(r.capa), 0)} hint={`${sum(ds.capa, "overdue")} overdue`} tone={sum(ds.capa, "overdue") ? "crit" : undefined} />
      </KpiGrid>

      <Tabs tabs={[["operations", "Operations"], ["reporting", "Reporting"], ["quality", "Quality"]].map(([k, l]) => ({ href: `?${new URLSearchParams({ ...Object.fromEntries(Object.entries(sp).filter(([, v]) => v)), tab: k } as Record<string, string>).toString()}`, label: l, active: tab === k }))} />
      <div className="grid gap-4 lg:grid-cols-2">
        {tab === "operations" && (<>
        <ChartCard title="Appointment volume" subtitle="Appointments per day" data={ds.volume.rows.map((r) => ({ label: String(r.day).slice(5), value: num(r.total), hint: `${r.completed} completed · ${r.cancelled} cancelled · ${r.no_show} no-show` }))}>
          <Columns data={ds.volume.rows.map((r) => ({ label: String(r.day).slice(5), value: num(r.total), hint: `${r.completed} completed, ${r.cancelled} cancelled, ${r.no_show} no-show` }))} />
        </ChartCard>
        <ChartCard title="Modality utilisation" subtitle="Completed scan minutes" unit=" min" data={ds.modality.rows.map((r) => ({ label: String(r.modality), value: num(r.scan_minutes), hint: `${r.completed}/${r.appointments} completed` }))}>
          <HBars unit=" min" data={ds.modality.rows.map((r) => ({ label: String(r.modality), value: num(r.scan_minutes), hint: `${r.completed}/${r.appointments} completed` }))} />
        </ChartCard>
        <ChartCard title="Room utilisation" subtitle="Booked ÷ operating minutes" unit="%" data={ds.rooms.rows.map((r) => ({ label: String(r.room), value: num(r.utilisation_pct), display: `${r.utilisation_pct ?? "—"}%`, hint: `${r.downtime_hours} h downtime` }))}>
          <HBars max={100} unit="%" data={ds.rooms.rows.map((r) => ({ label: String(r.room), value: num(r.utilisation_pct), display: `${r.utilisation_pct ?? "—"}%`, hint: `${r.downtime_hours} h downtime` }))} />
        </ChartCard>
        <ChartCard title="Technician workload" subtitle="Completed scans" data={ds.technicians.rows.map((r) => ({ label: String(r.technician), value: num(r.scans), hint: `${r.scan_minutes} min` }))}>
          <HBars data={ds.technicians.rows.map((r) => ({ label: String(r.technician), value: num(r.scans), hint: `${r.scan_minutes} min` }))} />
        </ChartCard>
        </>)}
        {tab === "reporting" && (<>
        <ChartCard title="Reporting turnaround" subtitle="Average minutes from scan completion to publication, by day" unit=" min"
          data={ds.tat.rows.map((r) => ({ label: String(r.day).slice(5), value: num(r.avg_scan_to_publish_min), hint: `${r.reports} reports, p90 ${r.p90_min} min` }))}>
          <Columns unit=" min" data={ds.tat.rows.map((r) => ({ label: String(r.day).slice(5), value: num(r.avg_scan_to_publish_min), hint: `${r.reports} reports · p90 ${r.p90_min} min` }))} />
        </ChartCard>
        <ChartCard title="Doctor workload" subtitle={ds.doctors.subtitle} data={ds.doctors.rows.map((r) => ({ label: String(r.radiologist), value: num(r.reports_signed), hint: `avg ${r.avg_tat_min ?? "—"} min · ${r.open_tasks} open` }))}>
          <HBars data={ds.doctors.rows.map((r) => ({ label: String(r.radiologist), value: num(r.reports_signed), hint: `avg ${r.avg_tat_min ?? "—"} min · ${r.open_tasks} open` }))} />
        </ChartCard>
        <ChartCard title="SLA compliance" subtitle="Share of reports signed within SLA, by modality and priority" unit="%"
          data={ds.sla.rows.map((r) => ({ label: `${r.modality} · ${label(String(r.priority))}`, value: num(r.compliance_pct), display: `${r.compliance_pct ?? "—"}%`, hint: `${r.within_sla}/${r.reports}` }))}>
          <HBars max={100} unit="%" data={ds.sla.rows.map((r) => ({ label: `${r.modality} · ${label(String(r.priority))}`, value: num(r.compliance_pct), display: `${r.compliance_pct ?? "—"}%`, hint: `${r.within_sla}/${r.reports}` }))} />
        </ChartCard>
        </>)}
        {tab === "quality" && (<>
        <ChartCard title="Peer-review outcomes" subtitle="Cases by classification" data={ds.peer.rows.map((r) => ({ label: label(String(r.outcome)), value: num(r.cases) }))}>
          <Donut data={ds.peer.rows.map((r) => ({ label: label(String(r.outcome)), value: num(r.cases) }))}
            colors={ds.peer.rows.map((r) => ({ none: "#16A34A", minor: "#2563EB", moderate: "#EAB308", major: "#F97316", critical: "#DC2626" } as Record<string, string>)[String(r.outcome)] ?? "#9CA3AF")} />
        </ChartCard>
        <ChartCard title="Discrepancy rate by modality" subtitle={ds.discrepancy.subtitle} unit="%" data={ds.discrepancy.rows.map((r) => ({ label: String(r.modality), value: num(r.rate_pct), display: `${r.rate_pct ?? "—"}%`, hint: `${r.discrepancies}/${r.reviewed} · ${r.significant} major/critical` }))}>
          <HBars max={100} unit="%" data={ds.discrepancy.rows.map((r) => ({ label: String(r.modality), value: num(r.rate_pct), display: `${r.rate_pct ?? "—"}%`, hint: `${r.discrepancies}/${r.reviewed}` }))} />
        </ChartCard>
        <ChartCard title="QA audit completion" subtitle="Audits by status" data={ds.audits.rows.map((r) => ({ label: label(String(r.status)), value: num(r.audits), hint: `${r.overdue} overdue` }))}>
          <Donut data={ds.audits.rows.map((r) => ({ label: label(String(r.status)), value: num(r.audits) }))}
            colors={ds.audits.rows.map((r) => ({ CLOSED: "#16A34A", COMPLETED: "#2563EB", IN_PROGRESS: "#60A5FA", PLANNED: "#EAB308", CANCELLED: "#9CA3AF" } as Record<string, string>)[String(r.status)] ?? "#9CA3AF")} />
        </ChartCard>
        <ChartCard title="CAPA closure" subtitle="CAPA by stage" data={ds.capa.rows.map((r) => ({ label: label(String(r.status)), value: num(r.capa), hint: `${r.overdue} overdue` }))}>
          <Donut data={ds.capa.rows.map((r) => ({ label: label(String(r.status)), value: num(r.capa) }))}
            colors={ds.capa.rows.map((r) => r.status === "CLOSED" ? "#16A34A" : ["#BFDBFE", "#93C5FD", "#60A5FA", "#3B82F6", "#1D4ED8"][["IDENTIFIED", "RISK_ASSESSED", "ACTION_ASSIGNED", "IMPLEMENTATION", "VERIFICATION"].indexOf(String(r.status))] ?? "#9CA3AF")} />
        </ChartCard>
        <ChartCard title="Incident trends" subtitle="Incidents by category" data={ds.incidents.rows.map((r) => ({ label: label(String(r.category)), value: num(r.incidents), hint: `${r.high_or_critical} high/critical · ${r.open} open` }))}>
          <HBars data={ds.incidents.rows.map((r) => ({ label: label(String(r.category)), value: num(r.incidents), hint: `${r.high_or_critical} high/critical · ${r.open} open` }))} />
        </ChartCard>
        </>)}
      </div>
    </>
  );
}