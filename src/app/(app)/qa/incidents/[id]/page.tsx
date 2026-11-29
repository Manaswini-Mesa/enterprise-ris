import Link from "next/link";
import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { getIncident, incidentOwnerOptions } from "@/server/qa/incidents";
import { capaOwnerOptions } from "@/server/qa/capa";
import { fmtDateTime } from "@/lib/time";
import { INCIDENT_FLOW, label } from "@/lib/workflow-states";
import { Alert, Badge, Card, EmptyState, Field, KeyValues, PageHeader, StatusBadge, inputCls } from "@/components/ui";
import { ActionForm } from "@/components/client";
import { capaFromIncidentAction, incidentNotesAction, incidentTransitionAction, linkIncidentAction } from "../../actions";

const NEEDS: Record<string, string> = {
  INVESTIGATING: "Assign the investigation owner.", ESCALATED: "A reason is required; the department head and QA manager are notified.",
  RESOLVED: "Investigation and resolution must be recorded.", CLOSED: "Resolution required (closing a reported incident directly needs a reason).",
};

export default async function IncidentPage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor("incident.report");
  const { id } = await params;
  let d;
  try { d = await getIncident(actor, id); } catch (e) {
    if (e instanceof AppError) return <EmptyState title="Incident not available">{e.message}</EmptyState>;
    throw e;
  }
  const i = d.incident;
  const manage = can(actor, "incident.manage");
  const nexts = (INCIDENT_FLOW[i.status as keyof typeof INCIDENT_FLOW] ?? []) as readonly string[];
  const [owners, capaOwners] = await Promise.all([manage ? incidentOwnerOptions(actor) : [], can(actor, "capa.manage") ? capaOwnerOptions(actor) : []]);
  return (
    <div>
      <PageHeader title={`Incident ${i.incident_no}`} crumbs={[{ href: "/qa", label: "Quality" }, { href: "/qa/incidents", label: "Incidents" }, { label: i.incident_no }]}
        subtitle={<span className="flex flex-wrap items-center gap-2"><StatusBadge status={i.status} /><Badge tone="qa">{label(i.category)}</Badge>
          <Badge tone={i.severity === "critical" || i.severity === "high" ? "crit" : "warn"}>{i.severity}</Badge>{i.is_sensitive && <Badge>Sensitive</Badge>}</span>} />
      {i.restricted && <Alert tone="neutral" title="Restricted">This is a sensitive incident. Clinical detail, patient and study are visible only to roles with sensitive-incident access.</Alert>}
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card title="Details" className="lg:col-span-2">
          <KeyValues items={[["Occurred", fmtDateTime(i.occurred_at)], ["Reported by", i.reporter_name], ["Owner", i.owner_name], ["Description", i.description],
            ["Patient", i.restricted ? "Restricted" : i.patient_name ? `${i.patient_name} (${i.patient_mrn})` : "—"], ["Study", i.restricted ? "Restricted" : i.accession_no ?? "—"],
            ["Investigation", i.investigation], ["Resolution", i.resolution], ["Preventive measures", i.preventive_measures], ["Closed", fmtDateTime(i.closed_at)]]} />
          {d.capas.length > 0 && <div className="mt-3 text-sm">CAPA: {d.capas.map((c) => <Link key={c.id} href={`/qa/capa/${c.id}`} className="mr-2 text-brand hover:underline">{c.capa_no} ({label(c.status)})</Link>)}</div>}
        </Card>
        <div className="space-y-4">
          {manage && !i.restricted && nexts.map((to) => (
            <Card key={to} title={`Move to ${label(to)}`}>
              <p className="mb-2 text-xs text-muted">{NEEDS[to]}</p>
              <ActionForm action={incidentTransitionAction.bind(null, id, to)} submitLabel={label(to)}>
                {to === "INVESTIGATING" && <Field label="Owner"><select name="owner_user_id" defaultValue={i.owner_user_id ?? actor.userId} className={inputCls}>
                  {owners.map((o) => <option key={o.id} value={o.id}>{o.full_name}</option>)}</select></Field>}
                {(to === "RESOLVED" || to === "CLOSED") && <>
                  <Field label="Investigation"><textarea name="investigation" rows={2} defaultValue={i.investigation ?? ""} className={inputCls} /></Field>
                  <Field label="Resolution"><textarea name="resolution" rows={2} defaultValue={i.resolution ?? ""} className={inputCls} /></Field>
                  <Field label="Preventive measures"><textarea name="preventive_measures" rows={2} defaultValue={i.preventive_measures ?? ""} className={inputCls} /></Field></>}
                {(to === "ESCALATED" || (to === "CLOSED" && i.status === "REPORTED") || (to === "INVESTIGATING" && i.status === "RESOLVED")) &&
                  <Field label="Reason" required><input name="reason" className={inputCls} /></Field>}
              </ActionForm>
            </Card>
          ))}
          {manage && i.restricted && nexts.length > 0 && <Alert tone="info">Workflow actions require sensitive-incident access.</Alert>}
          {manage && !i.restricted && i.status !== "CLOSED" && (
            <Card title="Investigation notes">
              <ActionForm action={incidentNotesAction.bind(null, id)} submitLabel="Save notes">
                <Field label="Investigation"><textarea name="investigation" rows={3} defaultValue={i.investigation ?? ""} className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}
          {manage && !i.restricted && (
            <Card title="Link patient / study">
              <ActionForm action={linkIncidentAction.bind(null, id)} submitLabel="Link">
                <Field label="Patient MRN"><input name="patient_mrn" className={inputCls} /></Field>
                <Field label="Accession"><input name="accession" className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}
          {can(actor, "capa.manage") && (
            <Card title="Raise CAPA">
              <ActionForm action={capaFromIncidentAction.bind(null, id)} submitLabel="Raise CAPA">
                <Field label="Problem" required><textarea name="problem" rows={2} className={inputCls} /></Field>
                <Field label="Severity"><select name="severity" defaultValue={i.severity} className={inputCls}>{["low", "medium", "high", "critical"].map((s) => <option key={s} value={s}>{label(s)}</option>)}</select></Field>
                <Field label="Owner"><select name="owner_user_id" className={inputCls}><option value="">Assign later</option>{capaOwners.map((o) => <option key={o.id} value={o.id}>{o.full_name}</option>)}</select></Field>
                <Field label="Target date"><input type="date" name="target_date" className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}
        </div>
      </div>
      {d.history.length > 0 && (
        <Card title="History" className="mt-4"><ol className="space-y-1.5 text-sm">{d.history.map((h) => (
          <li key={h.id} className="flex gap-3"><span className="w-28 shrink-0 text-xs text-muted">{fmtDateTime(h.created_at)}</span><span>{h.summary} <span className="text-xs text-muted">— {h.user_name ?? "System"}</span></span></li>))}</ol></Card>
      )}
    </div>
  );
}
