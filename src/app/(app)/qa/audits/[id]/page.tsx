import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { GRADES, auditFormOptions, getAudit, type FindingRow } from "@/server/qa/audits";
import { capaOwnerOptions } from "@/server/qa/capa";
import { fmtDate, fmtDateTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Alert, Badge, Card, EmptyState, Field, KeyValues, PageHeader, StatusBadge, inputCls } from "@/components/ui";
import { ActionButton, ActionForm } from "@/components/client";
import {
  addSamplesAction, cancelAuditAction, capaFromFindingAction, closeAuditAction, closeFindingAction, completeAuditAction, disputeFindingAction,
  recordFindingAction, reopenAuditAction, reopenFindingAction, resolveDisputeAction, skipSampleAction, startAuditAction,
} from "../../actions";

const resTone = (r: string) => (r === "pass" ? "ok" : r === "fail" ? "crit" : "neutral") as "ok" | "crit" | "neutral";

export default async function AuditPage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor("qa.read");
  const { id } = await params;
  let d;
  try { d = await getAudit(actor, id); } catch (e) {
    if (e instanceof AppError) return <EmptyState title="Audit not available">{e.message}</EmptyState>;
    throw e;
  }
  const a = d.audit;
  const manager = can(actor, "qa.audit.manage");
  const worker = manager || (can(actor, "qa.audit.perform") && a.auditor_user_id === actor.userId);
  const open = ["PLANNED", "IN_PROGRESS"].includes(a.status);
  const editing = a.status === "IN_PROGRESS" && worker;
  const { modalities } = await auditFormOptions(actor);
  const owners = can(actor, "capa.manage") ? await capaOwnerOptions(actor) : [];
  const fFor = (studyId: string, item: string) => d.findings.find((f) => f.study_id === studyId && f.checklist_item === item);

  const FindingActions = ({ f }: { f: FindingRow }) => (
    <div className="mt-1 flex flex-wrap gap-1.5">
      {f.result === "fail" && ["OPEN", "REOPENED"].includes(f.status) &&
        <ActionButton variant="ghost" action={disputeFindingAction.bind(null, id, f.id)} reasonLabel="Why is this finding disputed?">Dispute</ActionButton>}
      {manager && f.status === "DISPUTED" && <>
        <ActionButton variant="ghost" action={resolveDisputeAction.bind(null, id, f.id, "upheld")} reasonLabel="Resolution note (finding stands)">Uphold finding</ActionButton>
        <ActionButton variant="ghost" action={resolveDisputeAction.bind(null, id, f.id, "withdrawn")} reasonLabel="Resolution note (finding withdrawn)">Withdraw finding</ActionButton></>}
      {manager && ["OPEN", "REOPENED"].includes(f.status) && f.result === "fail" &&
        <ActionButton variant="ghost" action={closeFindingAction.bind(null, id, f.id)} reasonLabel="Closure note">Close finding</ActionButton>}
      {manager && f.status === "CLOSED" && <ActionButton variant="ghost" action={reopenFindingAction.bind(null, id, f.id)} reasonLabel="Reason for reopening">Reopen</ActionButton>}
    </div>
  );

  return (
    <div>
      <PageHeader title={`${a.audit_no} · ${a.title}`} crumbs={[{ href: "/qa", label: "Quality" }, { href: "/qa/audits", label: "Audits" }, { label: a.audit_no }]}
        subtitle={<span className="flex flex-wrap items-center gap-2"><StatusBadge status={a.status} /><Badge tone="qa">{label(a.category)}</Badge><span>Due {fmtDate(a.due_date)}</span></span>}
        actions={<>
          {worker && a.status === "PLANNED" && <ActionButton variant="primary" action={startAuditAction.bind(null, id)}>Start audit</ActionButton>}
          {manager && a.status === "COMPLETED" && <ActionButton variant="primary" action={closeAuditAction.bind(null, id)} confirm="Close this audit?">Close audit</ActionButton>}
          {manager && a.status === "COMPLETED" && <ActionButton action={reopenAuditAction.bind(null, id)} reasonLabel="Reason for reopening">Reopen</ActionButton>}
          {manager && open && <ActionButton variant="danger" action={cancelAuditAction.bind(null, id)} reasonLabel="Cancellation reason">Cancel audit</ActionButton>}
        </>} />
      {a.status === "CANCELLED" && <Alert tone="neutral" title="Cancelled">{a.cancel_reason}</Alert>}
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card title="Audit">
          <KeyValues cols={1} items={[["Objective", a.objective], ["Checklist", a.checklist_name], ["Auditor", a.auditor_name], ["Period", `${a.period_from ?? "—"} to ${a.period_to ?? "—"}`],
            ["Created by", a.creator_name], ["Completed", fmtDateTime(a.completed_at)], ["Closed", fmtDateTime(a.closed_at)], ["Summary", a.summary]]} />
          <h3 className="mb-1 mt-4 text-xs font-semibold text-muted">Checklist items</h3>
          <ol className="list-decimal pl-5 text-sm">{d.items.map((i) => <li key={i.key}>{i.label}</li>)}</ol>
        </Card>
        <div className="space-y-4 lg:col-span-2">
          {worker && open && (
            <Card title="Add studies to the sample">
              <ActionForm action={addSamplesAction.bind(null, id)} submitLabel="Add to sample">
                <div className="grid gap-3 md:grid-cols-4">
                  <Field label="Method"><select name="mode" className={inputCls}><option value="random">Random (reported in period)</option><option value="modality">By modality</option><option value="manual">Manual (accessions)</option></select></Field>
                  <Field label="Number"><input name="n" type="number" min={1} max={100} defaultValue={5} className={inputCls} /></Field>
                  <Field label="Modality"><select name="modality_id" className={inputCls}><option value="">—</option>{modalities.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
                  <Field label="Accessions (manual)"><input name="accessions" className={inputCls} placeholder="ACC-…, ACC-…" /></Field>
                </div>
                <p className="text-xs text-muted">A study already in the sample is never added twice; duplicates are reported.</p>
              </ActionForm>
            </Card>
          )}
          {d.missing > 0 && a.status === "IN_PROGRESS" && <Alert tone="warn" title={`${d.missing} checklist item(s) without a finding`}>Record every item or mark a sample as not auditable before completing.</Alert>}
          {d.samples.length === 0 ? <EmptyState title="No studies sampled yet" /> : d.samples.map((s) => (
            <Card key={s.id} title={<span className="flex flex-wrap items-center gap-2">{s.accession_no} · {s.modality_id} {s.procedure_name}
              <span className="text-xs font-normal text-muted">{s.report_no ?? "no report"} · {s.selection_method ?? "manual"}</span>{s.skip_reason && <Badge>Not auditable</Badge>}</span>}
              actions={editing && !s.skip_reason && <ActionButton variant="ghost" action={skipSampleAction.bind(null, id, s.id)} reasonLabel="Why can this study not be audited?">Mark not auditable</ActionButton>}>
              {s.skip_reason && <p className="mb-2 text-sm text-muted">Not auditable: {s.skip_reason}</p>}
              <ul className="divide-y divide-line">{d.items.map((it) => {
                const f = fFor(s.study_id, it.label);
                return (
                  <li key={it.key} className="py-2 text-sm">
                    <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{it.label}</span>
                      {f ? <><Badge tone={resTone(f.result)}>{f.result === "na" ? "N/A" : f.result.toUpperCase()}</Badge>{f.grade && <Badge tone="warn">{f.grade}</Badge>}
                        <StatusBadge status={f.status} />{f.result === "fail" && !f.evidence && <Badge tone="crit">Evidence missing</Badge>}
                        {f.capa_id && <a className="text-xs text-brand hover:underline" href={`/qa/capa/${f.capa_id}`}>CAPA {f.capa_no}</a>}</>
                        : <span className="text-xs text-muted">No finding</span>}</div>
                    {f?.description && <p className="mt-0.5 text-muted">{f.description}</p>}
                    {f?.evidence && <p className="mt-0.5 text-xs text-muted">Evidence: {f.evidence}</p>}
                    {f?.dispute_note && <p className="mt-0.5 text-xs text-warn">Dispute: {f.dispute_note}</p>}
                    {f?.resolution_note && <p className="mt-0.5 text-xs text-muted">{f.resolution_note}</p>}
                    {f && <FindingActions f={f} />}
                    {editing && !s.skip_reason && (
                      <details className="mt-1"><summary className="cursor-pointer text-xs text-brand">{f ? "Edit result" : "Record result"}</summary>
                        <ActionForm action={recordFindingAction.bind(null, id)} submitLabel="Save finding" className="mt-2">
                          <input type="hidden" name="study_id" value={s.study_id} /><input type="hidden" name="item" value={it.label} />
                          <div className="grid gap-2 md:grid-cols-4">
                            <Field label="Result" required><select name="result" defaultValue={f?.result ?? "pass"} className={inputCls}><option value="pass">Pass</option><option value="fail">Fail</option><option value="na">Not applicable</option></select></Field>
                            <Field label="Grade" hint="Required for fail"><select name="grade" defaultValue={f?.grade ?? ""} className={inputCls}><option value="">—</option>{GRADES.map((g) => <option key={g} value={g}>{label(g)}</option>)}</select></Field>
                            <Field label="Description" hint="Required for major/critical" className="md:col-span-2"><input name="description" defaultValue={f?.description ?? ""} className={inputCls} /></Field>
                            <Field label="Evidence reference" className="md:col-span-4"><input name="evidence" defaultValue={f?.evidence ?? ""} className={inputCls} /></Field>
                          </div>
                        </ActionForm></details>
                    )}
                    {f && f.result === "fail" && !f.capa_id && can(actor, "capa.manage") && (
                      <details className="mt-1"><summary className="cursor-pointer text-xs text-brand">Raise CAPA</summary>
                        <ActionForm action={capaFromFindingAction.bind(null, id, f.id)} submitLabel="Raise CAPA" className="mt-2">
                          <div className="grid gap-2 md:grid-cols-4">
                            <Field label="Problem" required className="md:col-span-4"><input name="problem" defaultValue={`${it.label}: ${f.description ?? "requirement not met"}`} className={inputCls} /></Field>
                            <Field label="Severity"><select name="severity" defaultValue={f.grade === "critical" ? "critical" : f.grade === "major" ? "high" : "medium"} className={inputCls}>
                              {["low", "medium", "high", "critical"].map((x) => <option key={x} value={x}>{label(x)}</option>)}</select></Field>
                            <Field label="Owner"><select name="owner_user_id" className={inputCls}><option value="">Assign later</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.full_name}</option>)}</select></Field>
                            <Field label="Target date"><input type="date" name="target_date" className={inputCls} /></Field>
                          </div>
                        </ActionForm></details>
                    )}
                  </li>
                );
              })}</ul>
            </Card>
          ))}
          {editing && (
            <Card title="Complete audit">
              <ActionForm action={completeAuditAction.bind(null, id)} submitLabel="Complete audit">
                <Field label="Summary"><textarea name="summary" rows={2} defaultValue={a.summary ?? ""} className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}
          {d.history.length > 0 && (
            <Card title="History"><ol className="space-y-1.5 text-sm">{d.history.map((h) => (
              <li key={h.id} className="flex gap-3"><span className="w-28 shrink-0 text-xs text-muted">{fmtDateTime(h.created_at)}</span><span>{h.summary} <span className="text-xs text-muted">— {h.user_name ?? "System"}</span></span></li>))}</ol></Card>
          )}
        </div>
      </div>
    </div>
  );
}
