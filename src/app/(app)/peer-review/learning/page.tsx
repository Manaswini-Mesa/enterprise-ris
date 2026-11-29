import { redirect } from "next/navigation";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { learningLibrary } from "@/server/peer/stats";
import { Badge, Card, EmptyState, PageHeader, StatusBadge, Table, Tabs, Td, Th } from "@/components/ui";

export default async function Learning() {
  const actor = await requireActor();
  if (!can(actor, "peer.read") && !can(actor, "peer.review")) redirect("/forbidden?need=peer.read");
  const { cases, summary } = await learningLibrary(actor);
  return (
    <div>
      <PageHeader title="Learning from peer review" crumbs={[{ href: "/peer-review", label: "Peer review" }, { label: "Learning" }]}
        subtitle="Anonymised: no patient identifiers and no radiologist names." />
      {can(actor, "peer.read") && <Tabs tabs={[{ href: "/peer-review", label: "Overview" }, { href: "/peer-review/cases", label: "Cases" },
        { href: "/peer-review/discrepancies", label: "Discrepancies" }, { href: "/peer-review/learning", label: "Learning", active: true }]} />}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Learning cases">
          {cases.length === 0 ? <EmptyState title="No learning cases yet">Upheld discrepancies and those closed with learning points appear here.</EmptyState> : (
            <ul className="divide-y divide-line">{cases.map((c) => (
              <li key={c.id} className="py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{c.modality_id} · {c.procedure_name}</span>
                  <Badge tone={["major", "critical"].includes(c.final_level ?? c.level) ? "crit" : "warn"}>{c.final_level ?? c.level}</Badge><StatusBadge status={c.status} />
                  <span className="text-xs text-muted">{c.month}</span></div>
                {c.disagreement_type && <p className="mt-1 text-muted">{c.disagreement_type}{c.clinical_significance ? ` · ${c.clinical_significance}` : ""}</p>}
                {c.learning && <p className="mt-1">{c.learning}</p>}
              </li>))}</ul>
          )}
        </Card>
        <Card title="Monthly summary (last 12 months)">
          {summary.length === 0 ? <EmptyState title="No classified reviews" /> : (
            <Table><thead><tr><Th>Month</Th><Th>Modality</Th><Th className="text-right">Concordant</Th><Th className="text-right">Minor</Th>
              <Th className="text-right">Moderate</Th><Th className="text-right">Major</Th><Th className="text-right">Critical</Th></tr></thead>
              <tbody>{summary.map((s) => (<tr key={s.month + s.modality_id}><Td>{s.month}</Td><Td>{s.modality_id}</Td>
                {[s.none, s.minor, s.moderate, s.major, s.critical].map((n, i) => <Td key={i} className="text-right tabular">{n}</Td>)}</tr>))}</tbody></Table>
          )}
        </Card>
      </div>
    </div>
  );
}
