import { redirect } from "next/navigation";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { capaOwnerOptions, listCapa } from "@/server/qa/capa";
import { fmtDate } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Badge, Card, Field, PageHeader, StatusBadge, Tabs, inputCls } from "@/components/ui";
import { ActionForm, DataTable, FilterBar } from "@/components/client";
import { createCapaAction } from "../actions";

export default async function CapaList({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  if (!can(actor, "capa.manage") && !can(actor, "capa.work") && !can(actor, "qa.read")) redirect("/forbidden?need=capa.work");
  const sp = await searchParams;
  const rows = await listCapa(actor, { status: sp.status, severity: sp.severity, source: sp.source, overdue: sp.overdue === "1", mine: sp.mine === "1" });
  const owners = can(actor, "capa.manage") ? await capaOwnerOptions(actor) : [];
  const seesAll = can(actor, "capa.manage") || can(actor, "qa.read");
  return (
    <div>
      <PageHeader title="CAPA" crumbs={[{ href: "/qa", label: "Quality" }, { label: "CAPA" }]}
        subtitle={seesAll ? "Corrective and preventive actions" : "CAPA assigned to you"} />
      {can(actor, "qa.read") && <Tabs tabs={[{ href: "/qa", label: "Overview" }, { href: "/qa/audits", label: "Audits" }, { href: "/qa/capa", label: "CAPA", active: true, count: rows.length },
        { href: "/qa/incidents", label: "Incidents" }, { href: "/qa/reports", label: "Reports" }]} />}
      <FilterBar filters={[
        { name: "status", label: "Status", type: "select", options: ["IDENTIFIED", "RISK_ASSESSED", "ACTION_ASSIGNED", "IMPLEMENTATION", "VERIFICATION", "CLOSED"].map((s) => ({ value: s, label: label(s) })) },
        { name: "severity", label: "Severity", type: "select", options: ["low", "medium", "high", "critical"].map((s) => ({ value: s, label: label(s) })) },
        { name: "source", label: "Source", type: "select", options: ["audit", "incident", "peer_review", "other"].map((s) => ({ value: s, label: label(s) })) },
        { name: "overdue", label: "Overdue", type: "select", options: [{ value: "1", label: "Overdue only" }] },
        ...(seesAll ? [{ name: "mine", label: "Owner", type: "select" as const, options: [{ value: "1", label: "Mine" }] }] : []),
      ]} />
      <DataTable exportName="capa" columns={[{ key: "no", label: "CAPA" }, { key: "problem", label: "Problem" }, { key: "source", label: "Source" },
        { key: "severity", label: "Severity" }, { key: "status", label: "Status" }, { key: "owner", label: "Owner" }, { key: "target", label: "Target" }]}
        rows={rows.map((c) => ({
          id: c.id, href: `/qa/capa/${c.id}`, tone: c.overdue ? "crit" as const : undefined,
          cells: { no: c.capa_no, problem: <span className="line-clamp-2">{c.problem}</span>, source: label(c.source_type),
            severity: <Badge tone={c.severity === "critical" || c.severity === "high" ? "crit" : c.severity === "medium" ? "warn" : "neutral"}>{c.severity}</Badge>,
            status: <span className="flex flex-wrap gap-1"><StatusBadge status={c.status} />{c.overdue && <Badge tone="crit">Overdue</Badge>}{c.escalated && c.status !== "CLOSED" && <Badge tone="warn">Escalated</Badge>}</span>,
            owner: c.owner_name ?? "Unassigned", target: fmtDate(c.target_date) },
          values: { no: c.capa_no, problem: c.problem, source: c.source_type, severity: c.severity, status: c.status, owner: c.owner_name ?? "", target: c.target_date ?? "" },
        }))} />
      {can(actor, "capa.manage") && (
        <Card title="Raise a CAPA" className="mt-5">
          <ActionForm action={createCapaAction} submitLabel="Raise CAPA" onSuccessHref={(id) => `/qa/capa/${id}`}>
            <div className="grid gap-3 md:grid-cols-4">
              <Field label="Problem" required className="md:col-span-4"><textarea name="problem" rows={2} className={inputCls} /></Field>
              <Field label="Source"><select name="source_type" className={inputCls}><option value="other">Other</option><option value="audit">Audit</option><option value="incident">Incident</option><option value="peer_review">Peer review</option></select></Field>
              <Field label="Severity" required><select name="severity" className={inputCls} defaultValue="medium">{["low", "medium", "high", "critical"].map((s) => <option key={s} value={s}>{label(s)}</option>)}</select></Field>
              <Field label="Owner"><select name="owner_user_id" className={inputCls}><option value="">Assign later</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.full_name}</option>)}</select></Field>
              <Field label="Target date"><input type="date" name="target_date" className={inputCls} /></Field>
            </div>
            <p className="text-xs text-muted">To link a CAPA to a specific audit finding or incident, raise it from that record.</p>
          </ActionForm>
        </Card>
      )}
    </div>
  );
}
