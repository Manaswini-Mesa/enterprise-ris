import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { INCIDENT_CATEGORIES, SEVERITIES, listIncidents } from "@/server/qa/incidents";
import { fmtDateTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Badge, Card, Field, PageHeader, StatusBadge, Tabs, inputCls } from "@/components/ui";
import { ActionForm, DataTable, FilterBar } from "@/components/client";
import { reportIncidentAction } from "../actions";

export default async function Incidents({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("incident.report");
  const sp = await searchParams;
  const rows = await listIncidents(actor, { status: sp.status, category: sp.category, severity: sp.severity });
  const seesAll = can(actor, "incident.manage") || can(actor, "qa.read");
  return (
    <div>
      <PageHeader title="Incidents" crumbs={[{ href: "/qa", label: "Quality" }, { label: "Incidents" }]}
        subtitle={seesAll ? "Sensitive incident details are shown only to authorised roles." : "Incidents you have reported."} />
      {can(actor, "qa.read") && <Tabs tabs={[{ href: "/qa", label: "Overview" }, { href: "/qa/audits", label: "Audits" }, { href: "/qa/capa", label: "CAPA" },
        { href: "/qa/incidents", label: "Incidents", active: true, count: rows.length }, { href: "/qa/reports", label: "Reports" }]} />}
      <FilterBar filters={[
        { name: "status", label: "Status", type: "select", options: ["REPORTED", "INVESTIGATING", "ESCALATED", "RESOLVED", "CLOSED"].map((s) => ({ value: s, label: label(s) })) },
        { name: "category", label: "Category", type: "select", options: INCIDENT_CATEGORIES.map((s) => ({ value: s, label: label(s) })) },
        { name: "severity", label: "Severity", type: "select", options: SEVERITIES.map((s) => ({ value: s, label: label(s) })) },
      ]} />
      <DataTable exportName="incidents" columns={[{ key: "no", label: "Incident" }, { key: "when", label: "Occurred" }, { key: "category", label: "Category" },
        { key: "severity", label: "Severity" }, { key: "status", label: "Status" }, { key: "desc", label: "Description" }, { key: "owner", label: "Owner" }]}
        rows={rows.map((i) => ({
          id: i.id, href: `/qa/incidents/${i.id}`,
          cells: { no: i.incident_no, when: fmtDateTime(i.occurred_at), category: label(i.category),
            severity: <Badge tone={i.severity === "critical" || i.severity === "high" ? "crit" : i.severity === "medium" ? "warn" : "neutral"}>{i.severity}</Badge>,
            status: <StatusBadge status={i.status} />, desc: i.restricted ? <Badge>Restricted</Badge> : <span className="line-clamp-2">{i.description}</span>, owner: i.owner_name ?? "—" },
          values: { no: i.incident_no, when: new Date(i.occurred_at).toISOString(), category: i.category, severity: i.severity, status: i.status,
            desc: i.restricted ? "Restricted" : i.description, owner: i.owner_name ?? "" },
        }))} />
      <Card title="Report an incident" className="mt-5">
        <ActionForm action={reportIncidentAction} submitLabel="Report incident" onSuccessHref={(id) => `/qa/incidents/${id}`}>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Occurred at" required><input type="datetime-local" name="occurred_at" className={inputCls} /></Field>
            <Field label="Category" required><select name="category" className={inputCls}>{INCIDENT_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></Field>
            <Field label="Severity" required><select name="severity" className={inputCls} defaultValue="medium">{SEVERITIES.map((s) => <option key={s} value={s}>{label(s)}</option>)}</select></Field>
            <Field label="Description" required className="md:col-span-3"><textarea name="description" rows={3} className={inputCls} /></Field>
            <Field label="Patient MRN (optional)"><input name="patient_mrn" className={inputCls} /></Field>
            <Field label="Accession (optional)"><input name="accession" className={inputCls} /></Field>
            <label className="mt-5 flex items-center gap-2 text-sm"><input type="checkbox" name="is_sensitive" /> Sensitive (restrict clinical detail)</label>
          </div>
        </ActionForm>
      </Card>
    </div>
  );
}
