import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { peerDashboard } from "@/server/peer/stats";
import { listRules } from "@/server/peer/selection";
import { Badge, Card, EmptyState, Kpi, KpiGrid, LinkButton, PageHeader, Table, Td, Th, Tabs, inputCls } from "@/components/ui";
import { ActionButton, ActionForm, FilterBar } from "@/components/client";
import { autoAssignAction, runSamplingAction } from "./actions";

function Bar({ value, max, tone }: { value: number; max: number; tone: "peer" | "crit" | "warn" }) {
  const w = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  const c = tone === "crit" ? "bg-crit" : tone === "warn" ? "bg-warn-fill" : "bg-peer";
  return <div className="h-2 w-full rounded bg-canvas" aria-hidden><div className={`h-2 rounded ${c}`} style={{ width: `${w}%` }} /></div>;
}
const fmtPct = (v: number | null) => (v == null ? "—" : `${v}%`);

export default async function PeerDashboard({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("peer.read");
  const sp = await searchParams;
  const d = await peerDashboard(actor, { from: sp.from, to: sp.to, modalityId: sp.modality });
  const modalities = await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id");
  const rules = can(actor, "peer.configure") ? (await listRules(actor)).filter((r) => r.is_active && ["random", "percentage", "modality", "high_risk"].includes(r.method)) : [];
  const k = d.kpis;
  const maxMod = Math.max(1, ...d.byModality.map((m) => m.reviewed));
  const maxMonth = Math.max(1, ...d.byMonth.map((m) => m.reviewed));
  return (
    <div>
      <PageHeader title="Peer review" subtitle={<>Period {d.range.from} to {d.range.to} · <Badge tone="peer">Peer review</Badge></>}
        actions={<>
          {(can(actor, "peer.configure") || can(actor, "peer.assign")) && <LinkButton href="/peer-review/select" variant="primary">Select case</LinkButton>}
          {can(actor, "peer.assign") && <ActionButton action={autoAssignAction}>Auto-assign selected</ActionButton>}
          {can(actor, "peer.configure") && <LinkButton href="/peer-review/rules">Rules</LinkButton>}
        </>} />
      <Tabs tabs={[{ href: "/peer-review", label: "Overview", active: true }, { href: "/peer-review/cases", label: "Cases" },
        { href: "/peer-review/discrepancies", label: "Discrepancies" }, { href: "/peer-review/learning", label: "Learning" }, { href: "/peer-review/my", label: "My reviews" }]} />
      <FilterBar filters={[{ name: "from", label: "From", type: "date" }, { name: "to", label: "To", type: "date" },
        { name: "modality", label: "Modality", type: "select", options: modalities.map((m) => ({ value: m.id, label: m.name })) }]} />
      <KpiGrid cols={7}>
        <Kpi label="Eligible reports" value={k.eligible} hint="Published in period" />
        <Kpi label="Selected" value={k.selected} hint={`Selection rate ${fmtPct(k.selectionRate)}`} href="/peer-review/cases" />
        <Kpi label="Pending" value={k.pending} hint="Selected, assigned or in review" href="/peer-review/cases?status=ASSIGNED" />
        <Kpi label="Completed" value={k.completed} hint="Reviews classified" />
        <Kpi label="Overdue" value={k.overdue} tone={k.overdue ? "crit" : "ok"} href="/peer-review/cases?overdue=1" />
        <Kpi label="Discrepancy rate" value={fmtPct(k.discrepancyRate)} hint={`${k.discrepancies} of ${k.classified} reviews`} />
        <Kpi label="Significant (major+critical)" value={fmtPct(k.significantRate)} tone={k.significant ? "warn" : undefined}
          hint={`${k.significant} reviewer disagreements · ${k.openAdjudication} awaiting adjudication`} href="/peer-review/discrepancies" />
      </KpiGrid>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Reviewer workload">
          {d.workload.length === 0 ? <EmptyState title="No reviewer activity in this period" /> : (
            <Table><thead><tr><Th>Reviewer</Th><Th className="text-right">Open</Th><Th className="text-right">Overdue</Th><Th className="text-right">Completed</Th><Th>Availability</Th></tr></thead>
              <tbody>{d.workload.map((w) => (
                <tr key={w.id}><Td>{w.name}</Td><Td className="text-right tabular">{w.open}</Td>
                  <Td className="text-right tabular">{w.overdue ? <Badge tone="crit">{w.overdue} overdue</Badge> : 0}</Td>
                  <Td className="text-right tabular">{w.completed}</Td><Td>{w.availability === "available" ? "Available" : <Badge tone="warn">{w.availability.replace("_", " ")}</Badge>}</Td></tr>
              ))}</tbody></Table>
          )}
        </Card>
        <Card title="Discrepancies by modality">
          {d.byModality.length === 0 ? <EmptyState title="No classified reviews in this period" /> : (
            <ul className="space-y-3">{d.byModality.map((m) => (
              <li key={m.modality_id}>
                <div className="mb-1 flex justify-between text-sm"><span className="font-medium">{m.modality_id}</span>
                  <span className="text-muted tabular">{m.reviewed} reviewed · {m.disc} discrepancies · {m.sig} significant</span></div>
                <Bar value={m.reviewed} max={maxMod} tone="peer" /><div className="mt-1"><Bar value={m.disc} max={maxMod} tone="warn" /></div>
              </li>))}</ul>
          )}
          <p className="mt-3 text-xs text-muted">Purple: reviewed · amber: reviewer disagreements (not confirmed errors until adjudicated).</p>
        </Card>
        <Card title="Monthly trend">
          {d.byMonth.length === 0 ? <EmptyState title="No classified reviews in this period" /> : (
            <ul className="space-y-3">{d.byMonth.map((m) => (
              <li key={m.month}><div className="mb-1 flex justify-between text-sm"><span>{m.month}</span>
                <span className="text-muted tabular">{m.reviewed} reviewed · {m.disc} disc. · {m.sig} significant</span></div>
                <Bar value={m.reviewed} max={maxMonth} tone="peer" /></li>))}</ul>
          )}
        </Card>
        <Card title="Outcomes by level">
          {d.byLevel.length === 0 ? <EmptyState title="No classified reviews in this period" /> : (
            <Table><thead><tr><Th>Level</Th><Th className="text-right">Reviews</Th></tr></thead>
              <tbody>{["none", "minor", "moderate", "major", "critical"].map((l) => (
                <tr key={l}><Td><Badge tone={l === "none" ? "ok" : l === "minor" ? "neutral" : l === "moderate" ? "warn" : "crit"}>{l === "none" ? "Concordant" : l}</Badge></Td>
                  <Td className="text-right tabular">{d.byLevel.find((x) => x.level === l)?.n ?? 0}</Td></tr>))}</tbody></Table>
          )}
        </Card>
        {can(actor, "peer.configure") && (
          <Card title="Run sampling now">
            <ActionForm action={runSamplingAction} submitLabel="Run sampling">
              <label className="block text-xs font-medium">Rule
                <select name="rule_id" className={inputCls + " mt-1"}><option value="">All active sampling rules</option>
                  {rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
              <p className="text-xs text-muted">Applies random, percentage, modality and high-risk rules to recently published reports. A report is never selected twice.</p>
            </ActionForm>
          </Card>
        )}
      </div>
    </div>
  );
}
