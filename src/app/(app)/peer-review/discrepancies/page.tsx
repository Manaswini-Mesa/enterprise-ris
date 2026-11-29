import { redirect } from "next/navigation";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { listDiscrepancies } from "@/server/peer/adjudication";
import { fmtDate } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Alert, Badge, PageHeader, StatusBadge, Tabs } from "@/components/ui";
import { DataTable, FilterBar } from "@/components/client";

export default async function Discrepancies({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  if (!can(actor, "peer.adjudicate") && !can(actor, "peer.individual") && !can(actor, "peer.read")) redirect("/forbidden?need=peer.adjudicate");
  const sp = await searchParams;
  const rows = await listDiscrepancies(actor, { status: sp.status, level: sp.level });
  return (
    <div>
      <PageHeader title="Discrepancies" crumbs={[{ href: "/peer-review", label: "Peer review" }, { label: "Discrepancies" }]} />
      <Tabs tabs={[{ href: "/peer-review", label: "Overview" }, { href: "/peer-review/cases", label: "Cases" },
        { href: "/peer-review/discrepancies", label: "Discrepancies", active: true, count: rows.length }, { href: "/peer-review/learning", label: "Learning" }]} />
      <div className="mb-3"><Alert tone="info">Open and under-adjudication items are reviewer disagreements, pending adjudication — not confirmed errors. Open a case to adjudicate.</Alert></div>
      <FilterBar filters={[
        { name: "status", label: "Status", type: "select", options: ["OPEN", "UNDER_ADJUDICATION", "UPHELD", "NOT_UPHELD", "CLOSED"].map((s) => ({ value: s, label: label(s) })) },
        { name: "level", label: "Level", type: "select", options: ["minor", "moderate", "major", "critical"].map((s) => ({ value: s, label: label(s) })) },
      ]} />
      <DataTable exportName="discrepancies" columns={[{ key: "case", label: "Case" }, { key: "level", label: "Reviewer level" }, { key: "status", label: "Status" },
        { key: "final", label: "Final level" }, { key: "modality", label: "Modality" }, { key: "author", label: "Original radiologist" },
        { key: "adjudicator", label: "Adjudicator" }, { key: "capa", label: "CAPA" }, { key: "created", label: "Raised" }]}
        rows={rows.map((r) => ({
          id: r.id, href: `/peer-review/cases/${r.case_id}`, tone: r.status === "OPEN" && ["major", "critical"].includes(r.level) ? "warn" as const : undefined,
          cells: { case: r.case_no, level: <Badge tone={["major", "critical"].includes(r.level) ? "crit" : "warn"}>{r.level}</Badge>, status: <StatusBadge status={r.status} />,
            final: r.final_level ?? "—", modality: r.modality_id, author: r.author_name, adjudicator: r.adjudicator_name ?? "—", capa: r.capa_no ?? "—", created: fmtDate(r.created_at) },
          values: { case: r.case_no, level: r.level, status: r.status, final: r.final_level ?? "", modality: r.modality_id, author: r.author_name,
            adjudicator: r.adjudicator_name ?? "", capa: r.capa_no ?? "", created: new Date(r.created_at).toISOString().slice(0, 10) },
        }))} />
    </div>
  );
}
