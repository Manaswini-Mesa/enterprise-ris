import Link from "next/link";
import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { CAPA_STEPS, capaOwnerOptions, getCapa } from "@/server/qa/capa";
import { fmtDate, fmtDateTime } from "@/lib/time";
import { CAPA_FLOW, label } from "@/lib/workflow-states";
import { Alert, Badge, Card, EmptyState, Field, KeyValues, PageHeader, StatusBadge, cx, inputCls } from "@/components/ui";
import { ActionButton, ActionForm } from "@/components/client";
import { advanceCapaAction, reassignCapaAction, reopenCapaAction, saveCapaAction } from "../../actions";

const ORDER = ["IDENTIFIED", "RISK_ASSESSED", "ACTION_ASSIGNED", "IMPLEMENTATION", "VERIFICATION", "CLOSED"];
const TEXT_FIELDS: Record<string, string> = {
  root_cause: "Root cause", risk_assessment: "Risk assessment", corrective_action: "Corrective action", preventive_action: "Preventive action",
  evidence: "Evidence", verification_result: "Verification result", progress_notes: "Progress notes",
};
const STEP_FIELDS: Record<string, string[]> = {
  RISK_ASSESSED: ["risk_assessment", "root_cause"], ACTION_ASSIGNED: ["corrective_action", "preventive_action"], IMPLEMENTATION: ["progress_notes"],
  VERIFICATION: ["evidence"], CLOSED: ["verification_result"],
};

export default async function CapaPage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor();
  const { id } = await params;
  let d;
  try { d = await getCapa(actor, id); } catch (e) {
    if (e instanceof AppError) return <EmptyState title="CAPA not available">{e.message}</EmptyState>;
    throw e;
  }
  const c = d.capa;
  const manager = can(actor, "capa.manage");
  const owner = c.owner_user_id === actor.userId && can(actor, "capa.work");
  const owners = manager ? await capaOwnerOptions(actor) : [];
  const next = (CAPA_FLOW[c.status as keyof typeof CAPA_FLOW] ?? []) as readonly string[];
  const forward = next.find((s) => ORDER.indexOf(s) > ORDER.indexOf(c.status));
  const step = forward ? CAPA_STEPS[forward] : null;
  const canForward = !!step && (manager || (owner && !step.managerOnly));
  const val = (k: string) => (c as unknown as Record<string, string | null>)[k] ?? "";
  return (
    <div>
      <PageHeader title={`${c.capa_no}`} crumbs={[{ href: "/qa", label: "Quality" }, { href: "/qa/capa", label: "CAPA" }, { label: c.capa_no }]}
        subtitle={<span className="flex flex-wrap items-center gap-2"><StatusBadge status={c.status} /><Badge tone="qa">{label(c.source_type)}</Badge>
          <Badge tone={c.severity === "critical" || c.severity === "high" ? "crit" : "warn"}>{c.severity}</Badge>
          {d.overdue && <Badge tone="crit">Overdue</Badge>}{c.escalated && c.status !== "CLOSED" && <Badge tone="warn">Escalated {fmtDate(c.escalated_at)}</Badge>}</span>}
        actions={manager && c.status === "CLOSED" && <ActionButton action={reopenCapaAction.bind(null, id)} reasonLabel="Reason for reopening">Reopen</ActionButton>} />
      <ol className="mb-4 flex flex-wrap gap-1 text-xs" aria-label="CAPA steps">
        {ORDER.map((s, i) => (
          <li key={s} className={cx("rounded-md px-2 py-1 ring-1 ring-inset", s === c.status ? "bg-qa-soft font-semibold text-qa ring-qa/30" :
            i < ORDER.indexOf(c.status) ? "bg-ok-soft text-ok ring-ok/25" : "text-muted ring-line")}>{i + 1}. {label(s)}{i < ORDER.indexOf(c.status) ? " ✓" : ""}</li>))}
      </ol>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Record" className="lg:col-span-2">
          <KeyValues items={[["Problem", c.problem], ["Source", d.source ? (d.source.href ? <Link className="text-brand hover:underline" href={d.source.href}>{d.source.label}</Link> : d.source.label) : label(c.source_type)],
            ["Owner", c.owner_name ?? "Unassigned"], ["Target date", fmtDate(c.target_date)], ["Root cause", c.root_cause], ["Risk assessment", c.risk_assessment],
            ["Corrective action", c.corrective_action], ["Preventive action", c.preventive_action], ["Evidence", c.evidence], ["Verification result", c.verification_result],
            ["Progress notes", c.progress_notes], ["Closure approved by", c.approver_name], ["Reopen reason", c.reopen_reason], ["Raised by", `${c.creator_name ?? "—"} · ${fmtDateTime(c.created_at)}`]]} />
        </Card>
        <div className="space-y-4">
          {c.status !== "CLOSED" && (manager || owner) && step && forward && (
            <Card title={`Next step: ${step.label}`}>
              <p className="mb-2 text-sm text-muted">{step.hint}{step.managerOnly ? " (CAPA manager)" : ""}</p>
              {!canForward ? <Alert tone="info">A CAPA manager must perform this step.</Alert> : (
                <ActionForm action={advanceCapaAction.bind(null, id, forward)} submitLabel={`Move to ${step.label}`}>
                  {(STEP_FIELDS[forward] ?? []).map((k) => <Field key={k} label={TEXT_FIELDS[k]} required={k !== "preventive_action" && k !== "corrective_action" && k !== "progress_notes"}>
                    <textarea name={k} rows={2} defaultValue={val(k)} className={inputCls} /></Field>)}
                  {forward === "ACTION_ASSIGNED" && <>
                    <Field label="Owner" required><select name="owner_user_id" defaultValue={c.owner_user_id ?? ""} className={inputCls}><option value="">Choose…</option>
                      {owners.map((o) => <option key={o.id} value={o.id}>{o.full_name}</option>)}</select></Field>
                    <Field label="Target date" required><input type="date" name="target_date" defaultValue={c.target_date ?? ""} className={inputCls} /></Field>
                    <p className="text-xs text-muted">At least one of corrective or preventive action is required.</p></>}
                  {forward === "CLOSED" && c.owner_user_id === actor.userId && <Alert tone="warn">You own this CAPA; closure must be approved by another CAPA manager.</Alert>}
                </ActionForm>
              )}
            </Card>
          )}
          {c.status === "VERIFICATION" && manager && (
            <Card title="Verification failed?">
              <ActionForm action={advanceCapaAction.bind(null, id, "IMPLEMENTATION")} submitLabel="Return to implementation">
                <Field label="Reason" required><textarea name="reason" rows={2} className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}
          {c.status !== "CLOSED" && (manager || owner) && (
            <Card title="Save progress">
              <ActionForm action={saveCapaAction.bind(null, id)} submitLabel="Save">
                <Field label="Progress notes"><textarea name="progress_notes" rows={2} defaultValue={c.progress_notes ?? ""} className={inputCls} /></Field>
                <Field label="Evidence"><textarea name="evidence" rows={2} defaultValue={c.evidence ?? ""} className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}
          {manager && c.status !== "CLOSED" && (
            <Card title="Reassign owner">
              <ActionForm action={reassignCapaAction.bind(null, id)} submitLabel="Reassign">
                <Field label="New owner" required><select name="owner_user_id" className={inputCls} defaultValue=""><option value="" disabled>Choose…</option>
                  {owners.filter((o) => o.id !== c.owner_user_id).map((o) => <option key={o.id} value={o.id}>{o.full_name}</option>)}</select></Field>
                <Field label="Reason" required><input name="reason" className={inputCls} placeholder="e.g. Owner on leave" /></Field>
              </ActionForm>
            </Card>
          )}
        </div>
      </div>
      <Card title="History" className="mt-4">
        {d.history.length === 0 ? <EmptyState title="No history" /> : <ol className="space-y-1.5 text-sm">{d.history.map((h) => (
          <li key={h.id} className="flex gap-3"><span className="w-28 shrink-0 text-xs text-muted">{fmtDateTime(h.created_at)}</span><span>{h.summary} <span className="text-xs text-muted">— {h.user_name ?? "System"}</span></span></li>))}</ol>}
      </Card>
    </div>
  );
}
