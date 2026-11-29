import Link from "next/link";
import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { db } from "@/server/db";
import { getKpis, type KpiValue } from "@/server/qa/kpis";
import { normaliseRange } from "@/server/qa/common";
import { listCapa } from "@/server/qa/capa";
import { listIncidents } from "@/server/qa/incidents";
import { fmtDate, humanDuration } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Alert, Badge, Card, EmptyState, LinkButton, PageHeader, StatusBadge, Table, Tabs, Td, Th } from "@/components/ui";
import { FilterBar } from "@/components/client";

function fmtKpi(k: KpiValue) {
  if (k.value == null) return "—";
  if (k.unit === "%") return `${k.value}%`;
  if (k.unit === "min") return humanDuration(k.value);
  if (k.unit === "h") return `${k.value} h`;
  if (k.unit === "/h") return `${k.value}/h`;
  return String(k.value);
}
function KpiCard({ k }: { k: KpiValue }) {
  const tip = k.denominator != null ? `${k.numerator ?? 0} / ${k.denominator}` : k.numerator != null ? String(k.numerator) : "";
  return (
    <div className="rounded-lg border border-line bg-surface px-4 py-3" title={tip ? `Numerator / denominator: ${tip}` : undefined}>
      <div className="text-xs font-medium text-muted">{k.label}</div>
      <div className="tabular mt-1 text-2xl font-semibold text-navy">{fmtKpi(k)}</div>
      {tip && k.value != null && <div className="text-xs text-muted">{k.unit === "%" || k.unit === "/h" ? tip : k.denominator != null ? `of ${k.denominator}` : ""}</div>}
      {k.missing && <div className="mt-0.5 text-xs text-warn">Data missing: {k.missing}</div>}
      {k.note && <div className="mt-0.5 text-xs text-muted">{k.note}</div>}
    </div>
  );
}
function Group({ title, items }: { title: string; items: KpiValue[] }) {
  return (
    <section className="mb-5">
      <h2 className="mb-2 text-sm font-semibold text-navy">{title}</h2>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-4">{items.map((k) => <KpiCard key={k.key} k={k} />)}</div>
    </section>
  );
}

export default async function QaDashboard({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("qa.read");
  const sp = await searchParams;
  let range, kpis, error: string | null = null;
  try {
    range = normaliseRange(sp.from, sp.to);
    kpis = await getKpis(actor, { ...range, modalityId: sp.modality || null });
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    error = e.message;
  }
  const modalities = await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id");
  const capa = (await listCapa(actor)).filter((c) => c.status !== "CLOSED");
  const incidents = (await listIncidents(actor, { limit: 8 }));
  return (
    <div>
      <PageHeader title="Quality assurance" subtitle={<>{range ? `${range.from} to ${range.to}` : ""} <Badge tone="qa">Quality</Badge></>}
        actions={<><LinkButton href="/qa/reports">Reports</LinkButton>{can(actor, "qa.audit.manage") && <LinkButton href="/qa/audits" variant="primary">Audits</LinkButton>}</>} />
      <Tabs tabs={[{ href: "/qa", label: "Overview", active: true }, { href: "/qa/audits", label: "Audits" }, { href: "/qa/capa", label: "CAPA" },
        { href: "/qa/incidents", label: "Incidents" }, { href: "/qa/reports", label: "Reports" }]} />
      <FilterBar filters={[{ name: "from", label: "From", type: "date" }, { name: "to", label: "To", type: "date" },
        { name: "modality", label: "Modality", type: "select", options: modalities.map((m) => ({ value: m.id, label: m.name })) }]} />
      {error && <Alert tone="crit" title="Could not compute KPIs">{error}</Alert>}
      {kpis && (<>
        <Group title="Operational" items={kpis.operational} />
        <Group title="Clinical quality" items={kpis.clinical} />
        <Group title="Resource" items={kpis.resource} />
        <Card title="Room and scanner utilization" className="mb-5">
          <Table><thead><tr><Th>Room / scanner</Th><Th>Modality</Th><Th className="text-right">Booked</Th><Th className="text-right">Operating</Th><Th className="text-right">Utilization</Th><Th className="text-right">Downtime</Th></tr></thead>
            <tbody>
              {kpis.rooms.map((r) => <tr key={r.id}><Td>{r.code} · {r.name}</Td><Td>{r.modalityId}</Td><Td className="text-right tabular">{humanDuration(r.bookedMin)}</Td>
                <Td className="text-right tabular">{humanDuration(r.operatingMin)}</Td><Td className="text-right tabular">{r.utilization == null ? "—" : `${r.utilization}%`}</Td><Td /></tr>)}
              {kpis.equipment.map((e) => <tr key={e.id} className="text-muted"><Td>↳ {e.code} · {e.name}</Td><Td>{e.modalityId}</Td><Td className="text-right tabular">{humanDuration(e.bookedMin)}</Td>
                <Td className="text-right tabular">{humanDuration(e.operatingMin)}</Td><Td className="text-right tabular">{e.utilization == null ? "—" : `${e.utilization}%`}</Td>
                <Td className="text-right tabular">{e.downtimeH ? `${e.downtimeH} h` : "—"}</Td></tr>)}
            </tbody></Table>
        </Card>
      </>)}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={`Open CAPA (${capa.length})`} actions={<Link href="/qa/capa" className="text-xs text-brand hover:underline">All CAPA</Link>}>
          {capa.length === 0 ? <EmptyState title="No open CAPA" /> : (
            <Table><thead><tr><Th>CAPA</Th><Th>Problem</Th><Th>Status</Th><Th>Target</Th></tr></thead>
              <tbody>{capa.slice(0, 8).map((c) => (<tr key={c.id}><Td><Link className="text-brand hover:underline" href={`/qa/capa/${c.id}`}>{c.capa_no}</Link></Td>
                <Td className="max-w-64 truncate">{c.problem}</Td><Td><StatusBadge status={c.status} /></Td>
                <Td>{fmtDate(c.target_date)} {c.overdue && <Badge tone="crit">Overdue</Badge>}</Td></tr>))}</tbody></Table>
          )}
        </Card>
        <Card title="Recent incidents" actions={<Link href="/qa/incidents" className="text-xs text-brand hover:underline">All incidents</Link>}>
          {incidents.length === 0 ? <EmptyState title="No incidents" /> : (
            <Table><thead><tr><Th>Incident</Th><Th>Category</Th><Th>Severity</Th><Th>Status</Th></tr></thead>
              <tbody>{incidents.map((i) => (<tr key={i.id}><Td><Link className="text-brand hover:underline" href={`/qa/incidents/${i.id}`}>{i.incident_no}</Link>
                {i.restricted && <Badge className="ml-1">Restricted</Badge>}</Td><Td>{label(i.category)}</Td>
                <Td><Badge tone={i.severity === "critical" || i.severity === "high" ? "crit" : i.severity === "medium" ? "warn" : "neutral"}>{i.severity}</Badge></Td>
                <Td><StatusBadge status={i.status} /></Td></tr>))}</tbody></Table>
          )}
        </Card>
      </div>
    </div>
  );
}
