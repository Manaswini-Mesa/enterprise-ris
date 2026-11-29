import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { listCases } from "@/server/peer/cases";
import { fmtDate } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Badge, LinkButton, PageHeader, StatusBadge, Tabs } from "@/components/ui";
import { ActionForm, DataTable, FilterBar } from "@/components/client";
import { inputCls } from "@/components/ui";
import { assignAction, reassignAction } from "../actions";

export default async function PeerCases({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("peer.read");
  const sp = await searchParams;
  const rows = await listCases(actor, { status: sp.status, source: sp.source, modality: sp.modality, overdue: sp.overdue === "1" });
  const modalities = await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id");
  const showAuthor = can(actor, "peer.individual");
  const canAssign = can(actor, "peer.assign");
  const people = canAssign ? await db.query<{ id: string; full_name: string; subspecialization: string | null }>(
    "SELECT id, full_name, subspecialization FROM practitioners WHERE hospital_id=$1 ORDER BY full_name", [actor.hospitalId]) : [];
  const cols = [
    { key: "case_no", label: "Case" }, { key: "status", label: "Status" }, { key: "source", label: "Source" }, { key: "study", label: "Study" },
    ...(showAuthor ? [{ key: "author", label: "Original radiologist" }] : []),
    { key: "reviewer", label: "Reviewer" }, { key: "due", label: "Due" }, { key: "level", label: "Outcome" },
    ...(canAssign ? [{ key: "assign", label: "Assign to" }] : []),
  ];
  return (
    <div>
      <PageHeader title="Peer-review cases" crumbs={[{ href: "/peer-review", label: "Peer review" }, { label: "Cases" }]}
        subtitle={showAuthor ? undefined : "Original radiologists are anonymised for your role."}
        actions={(can(actor, "peer.configure") || can(actor, "peer.assign")) && <LinkButton href="/peer-review/select" variant="primary">Select case</LinkButton>} />
      <Tabs tabs={[{ href: "/peer-review", label: "Overview" }, { href: "/peer-review/cases", label: "Cases", active: true, count: rows.length },
        { href: "/peer-review/discrepancies", label: "Discrepancies" }, { href: "/peer-review/learning", label: "Learning" }]} />
      <FilterBar filters={[
        { name: "status", label: "Status", type: "select", options: ["SELECTED", "ASSIGNED", "IN_REVIEW", "COMPLETED", "ESCALATED", "ADJUDICATED", "CLOSED", "CANCELLED"].map((s) => ({ value: s, label: label(s) })) },
        { name: "source", label: "Source", type: "select", options: ["random", "percentage", "modality", "high_risk", "manual", "complaint", "followup"].map((s) => ({ value: s, label: label(s) })) },
        { name: "modality", label: "Modality", type: "select", options: modalities.map((m) => ({ value: m.id, label: m.name })) },
        { name: "overdue", label: "Overdue", type: "select", options: [{ value: "1", label: "Overdue only" }] },
      ]} />
      <DataTable exportName="peer-cases" columns={cols} rows={rows.map((r) => ({
        id: r.id, href: `/peer-review/cases/${r.id}`, tone: r.overdue ? "crit" as const : undefined,
        cells: {
          case_no: <span className="font-medium">{r.case_no}</span>, status: <span className="flex gap-1"><StatusBadge status={r.status} />{r.overdue && <Badge tone="crit">Overdue</Badge>}</span>,
          source: label(r.source), study: `${r.modality_id} · ${r.procedure_name}`, author: r.author_name ?? "—", reviewer: r.reviewer_name ?? "—",
          assign: canAssign && ["SELECTED", "ASSIGNED", "IN_REVIEW"].includes(r.status) ? (
            <ActionForm action={(r.status === "SELECTED" ? assignAction : reassignAction).bind(null, r.id)} submitLabel={r.status === "SELECTED" ? "Assign" : "Reassign"}
              className="flex min-w-56 flex-wrap items-center gap-1.5 space-y-0">
              <input type="hidden" name="reason" value="Cross-assigned from the case list" />
              <select name="reviewer_id" required aria-label="Reviewer" className={`${inputCls} w-40 py-1 text-xs`} defaultValue="">
                <option value="" disabled>Choose…</option>
                {people.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
              </select>
            </ActionForm>
          ) : null,
          due: fmtDate(r.asg_due ?? r.due_at), level: r.level ? <Badge tone={r.level === "none" ? "ok" : ["major", "critical"].includes(r.level) ? "crit" : "warn"}>{r.level === "none" ? "Concordant" : r.level}</Badge> : "—",
        },
        values: { case_no: r.case_no, status: r.status, source: r.source, study: `${r.modality_id} ${r.procedure_name}`, author: r.author_name ?? "",
          reviewer: r.reviewer_name ?? "", due: new Date(r.asg_due ?? r.due_at).toISOString().slice(0, 10), level: r.level ?? "" },
      }))} />
    </div>
  );
}
