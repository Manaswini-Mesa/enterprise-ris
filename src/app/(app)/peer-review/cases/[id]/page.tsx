import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { getReviewView } from "@/server/peer/review";
import { eligibleReviewers } from "@/server/peer/assignment";
import { capaOwnerOptions } from "@/server/qa/capa";
import { fmtDate, fmtDateTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Alert, Badge, Card, EmptyState, Field, KeyValues, PageHeader, StatusBadge, Table, Td, Th, inputCls } from "@/components/ui";
import { ActionButton, ActionForm } from "@/components/client";
import {
  adjudicateAction, assignAction, cancelAssignmentAction, cancelCaseAction, classifyAction, closeCaseAction, closeDiscrepancyAction,
  reassignAction, startAdjudicationAction, startReviewAction, submitReviewAction,
} from "../../actions";

const levelTone = (l: string | null | undefined) => (l === "none" ? "ok" : l === "minor" ? "neutral" : l === "moderate" ? "warn" : "crit") as "ok" | "neutral" | "warn" | "crit";

function ReportBlock({ title, rows }: { title: string; rows: [string, string | null | undefined][] }) {
  return (
    <div className="rounded-md border border-line p-3">
      <h3 className="mb-2 text-sm font-semibold text-navy">{title}</h3>
      <dl className="space-y-2 text-sm">{rows.map(([k, v]) => (
        <div key={k}><dt className="text-xs text-muted">{k}</dt><dd className="whitespace-pre-wrap">{v || <span className="text-muted">Not documented</span>}</dd></div>))}</dl>
    </div>
  );
}

export default async function PeerCasePage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor();
  const { id } = await params;
  let v;
  try { v = await getReviewView(actor, id); } catch (e) {
    if (e instanceof AppError) return <EmptyState title="Case not available">{e.message}</EmptyState>;
    throw e;
  }
  const pc = v.case;
  const canAssign = can(actor, "peer.assign");
  const reviewers = canAssign && ["SELECTED", "ASSIGNED", "IN_REVIEW"].includes(pc.status) && !v.result ? await eligibleReviewers(actor, id) : [];
  const owners = can(actor, "peer.adjudicate") ? await capaOwnerOptions(actor) : [];
  const live = v.liveAssignment;
  const res = v.result;
  const reviewerForm = v.isAssignee && !v.viewerSubmitted;
  const classifyForm = v.isAssignee && v.viewerSubmitted && res && !res.classified_at;

  return (
    <div>
      <PageHeader title={`Peer-review case ${pc.case_no}`} crumbs={[{ href: v.viewer === "manager" ? "/peer-review/cases" : "/peer-review/my", label: "Peer review" }, { label: pc.case_no }]}
        subtitle={<span className="flex flex-wrap items-center gap-2"><StatusBadge status={pc.status} />{pc.blind && <Badge tone="peer">Blind review</Badge>}
          <span>{label(pc.source)} · due {fmtDate(live?.due_at ?? pc.due_at)}</span></span>}
        actions={can(actor, "peer.configure") && ["SELECTED", "ASSIGNED"].includes(pc.status) &&
          <ActionButton variant="danger" action={cancelCaseAction.bind(null, id)} reasonLabel="Reason for cancelling this case">Cancel case</ActionButton>} />

      {v.blinded && <Alert tone="info" title="Blind review">The original report and its author are hidden until you submit your independent interpretation.</Alert>}
      {pc.status === "ESCALATED" && <div className="mb-4 mt-2"><Alert tone="warn" title="Reviewer disagreement, pending adjudication">A disagreement is not a confirmed error until it has been adjudicated.</Alert></div>}

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card title="Study & clinical information" className="lg:col-span-1">
          <KeyValues cols={1} items={[
            ["Accession", v.study.accession_no], ["Examination", `${v.study.modality_id} · ${v.study.procedure_name}`], ["Body part", v.study.body_part],
            ["Clinical indication", v.study.clinical_indication], ["Priority", label(v.study.priority)],
            ["Patient", v.study.patient_name ? `${v.study.patient_name} (${v.study.mrn})` : `${v.study.age ?? "—"} y, ${v.study.gender}`],
            ["Images", `${v.study.num_series} series / ${v.study.num_images} images (${v.study.image_source === "demo" ? "demonstration metadata, not diagnostic" : "PACS"})`],
            ["Prior studies", v.study.priorStudies], ["Selection reason", pc.selection_reason],
            ["Original radiologist", v.authorHidden ? (v.blinded ? "Hidden (blind review)" : "Anonymised") : v.author?.full_name],
          ]} />
        </Card>

        <div className="space-y-4 lg:col-span-2">
          {reviewerForm && (
            <Card title="Your independent review">
              {live?.status === "ASSIGNED" && <div className="mb-3"><ActionButton action={startReviewAction.bind(null, id)}>Start review</ActionButton></div>}
              <ActionForm action={submitReviewAction.bind(null, id)} submitLabel="Submit review" confirm="Submit your review? The original report will then be revealed and your review can no longer be edited.">
                <Field label="Findings" required><textarea name="findings" rows={5} className={inputCls} /></Field>
                <Field label="Interpretation"><textarea name="interpretation" rows={2} className={inputCls} /></Field>
                <Field label="Impression" required><textarea name="impression" rows={3} className={inputCls} /></Field>
                <Field label="Recommendations"><textarea name="recommendations" rows={2} className={inputCls} /></Field>
                <Field label="Completeness of study information (1–5)" required>
                  <select name="completeness" className={inputCls + " w-32"} defaultValue="">
                    <option value="" disabled>Choose…</option>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</select></Field>
              </ActionForm>
            </Card>
          )}

          {!v.blinded && v.original && (
            <Card title={res ? "Comparison: original report vs reviewer" : "Original report"}>
              <div className={res ? "grid gap-3 md:grid-cols-2" : ""}>
                <ReportBlock title="Original report" rows={[["Technique", v.original.technique], ["Comparison", v.original.comparison],
                  ["Findings", v.original.findings], ["Impression", v.original.impression], ["Recommendations", v.original.recommendations]]} />
                {res && <ReportBlock title={`Reviewer${v.viewer === "author" ? " (anonymised)" : ""} · submitted ${fmtDateTime(res.submitted_at)}`} rows={[
                  ["Findings", res.findings], ["Interpretation", res.interpretation], ["Impression", res.impression], ["Recommendations", res.recommendations],
                  ["Completeness score", res.completeness_score != null ? `${res.completeness_score} / 5` : null]]} />}
              </div>
            </Card>
          )}

          {classifyForm && (
            <Card title="Classify the discrepancy">
              <ActionForm action={classifyAction.bind(null, id)} submitLabel="Save classification">
                <Field label={`Discrepancy level (${v.framework.name})`} required>
                  <select name="level" className={inputCls} defaultValue="">
                    <option value="" disabled>Choose…</option>
                    {v.framework.levels.map((l) => <option key={l.level} value={l.level}>{l.score} — {label(l.level)}: {l.label}</option>)}</select></Field>
                <div className="grid gap-3 md:grid-cols-2">
                  <Field label="Disagreement type"><input name="disagreement_type" className={inputCls} placeholder="e.g. Perception (missed finding)" /></Field>
                  <Field label="Clinical significance"><input name="clinical_significance" className={inputCls} /></Field>
                </div>
                <Field label="Potential impact"><input name="potential_impact" className={inputCls} /></Field>
                <Field label="Comments" hint="Required for major and critical."><textarea name="comments" rows={3} className={inputCls} /></Field>
                <Field label="Learning points"><textarea name="learning_points" rows={2} className={inputCls} /></Field>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="escalation_required" /> Escalation required (major and critical are always escalated)</label>
              </ActionForm>
            </Card>
          )}

          {res?.classified_at && (
            <Card title="Classification">
              <KeyValues items={[
                ["Level", <Badge key="l" tone={levelTone(res.discrepancy_level)}>{res.discrepancy_level === "none" ? "Concordant" : res.discrepancy_level}</Badge>],
                ["Score", res.score], ["Disagreement type", res.disagreement_type], ["Clinical significance", res.clinical_significance],
                ["Potential impact", res.potential_impact], ["Escalation", res.escalation_required ? "Required" : "No"],
                ["Comments", res.comments], ["Learning points", res.learning_points],
              ]} />
            </Card>
          )}

          {v.discrepancies.length > 0 && (
            <Card title="Discrepancy & adjudication">
              {v.discrepancies.map((d) => (
                <div key={d.id} className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2 text-sm"><Badge tone={levelTone(d.level)}>{d.level}</Badge><StatusBadge status={d.status} />
                    {d.adjudicator_name && <span className="text-muted">Adjudicator: {d.adjudicator_name}</span>}
                    {d.capa_id && <a className="text-brand hover:underline" href={`/qa/capa/${d.capa_id}`}>CAPA {d.capa_no}</a>}</div>
                  {["OPEN", "UNDER_ADJUDICATION"].includes(d.status) && ["major", "critical"].includes(d.level) &&
                    <p className="text-sm text-warn">Reviewer disagreement, pending adjudication.</p>}
                  {d.adjudication_notes && <KeyValues items={[["Final level", d.final_level], ["Adjudication notes", d.adjudication_notes], ["Learning points", d.learning_points], ["Feedback", d.feedback]]} />}
                  {can(actor, "peer.adjudicate") && v.viewer === "manager" && d.status === "OPEN" && (
                    <div className="flex flex-wrap gap-2">
                      <ActionButton variant="primary" action={startAdjudicationAction.bind(null, d.id, id)}>Start adjudication</ActionButton>
                      {!["major", "critical"].includes(d.level) && <ActionButton action={closeDiscrepancyAction.bind(null, d.id, id)} reasonLabel="Feedback to the radiologist">Close with feedback</ActionButton>}
                    </div>
                  )}
                  {can(actor, "peer.adjudicate") && d.status === "UNDER_ADJUDICATION" && d.adjudicator_id === actor.practitionerId && (
                    <ActionForm action={adjudicateAction.bind(null, d.id, id)} submitLabel="Record adjudication">
                      <div className="grid gap-3 md:grid-cols-2">
                        <Field label="Outcome" required><select name="outcome" className={inputCls}><option value="upheld">Upheld</option><option value="not_upheld">Not upheld</option></select></Field>
                        <Field label="Final level" required><select name="final_level" className={inputCls} defaultValue={d.level}>
                          {["none", "minor", "moderate", "major", "critical"].map((l) => <option key={l} value={l}>{label(l)}</option>)}</select></Field>
                      </div>
                      <Field label="Adjudication notes" required><textarea name="notes" rows={3} className={inputCls} /></Field>
                      <Field label="Learning points"><textarea name="learning_points" rows={2} className={inputCls} /></Field>
                      <details className="rounded-md border border-line p-3"><summary className="cursor-pointer text-sm font-medium">Raise a CAPA (optional)</summary>
                        <div className="mt-2 grid gap-3 md:grid-cols-3">
                          <Field label="Problem" className="md:col-span-3"><input name="capa_problem" className={inputCls} /></Field>
                          <Field label="Owner"><select name="capa_owner" className={inputCls}><option value="">Choose…</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.full_name}</option>)}</select></Field>
                          <Field label="Target date"><input type="date" name="capa_target" className={inputCls} /></Field>
                        </div></details>
                    </ActionForm>
                  )}
                  {["UPHELD", "NOT_UPHELD"].includes(d.status) && can(actor, "peer.adjudicate") && v.viewer === "manager" &&
                    <ActionButton action={closeDiscrepancyAction.bind(null, d.id, id)} reasonLabel="Feedback to the radiologist">Close discrepancy with feedback</ActionButton>}
                </div>
              ))}
            </Card>
          )}

          {can(actor, "peer.configure") && ["COMPLETED", "ADJUDICATED"].includes(pc.status) && (
            <Card title="Close case">
              <ActionForm action={closeCaseAction.bind(null, id)} submitLabel="Close case">
                <Field label="Feedback for the radiologist" hint="Required when the case has open minor/moderate discrepancies."><textarea name="feedback" rows={2} className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}

          {canAssign && v.viewer === "manager" && (pc.status === "SELECTED" || live) && !res && (
            <Card title="Reviewer assignment">
              {live && (
                <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                  Current reviewer: <span className="font-medium">{v.assignments.find((a) => a.id === live.id)?.reviewer_name}</span> · <StatusBadge status={live.status} /> · due {fmtDate(live.due_at)}
                  <ActionButton variant="danger" action={cancelAssignmentAction.bind(null, id)} reasonLabel="Reason (case returns to Selected)">Cancel assignment</ActionButton>
                </div>
              )}
              <ActionForm action={(live ? reassignAction : assignAction).bind(null, id)} submitLabel={live ? "Reassign" : "Assign reviewer"}>
                <Field label="Reviewer" required><select name="reviewer_id" className={inputCls} defaultValue="">
                  <option value="" disabled>Choose an eligible reviewer…</option>
                  {reviewers.filter((r) => r.eligible).map((r) => <option key={r.id} value={r.id}>{r.name} — {r.open}/{r.capacity} open{r.modalityMatch ? " · modality match" : ""}{r.subspecialtyMatch ? " · same subspecialty" : ""}</option>)}
                </select></Field>
                <Field label={live ? "Reason for reassignment" : "Note (optional)"} required={!!live}><input name="reason" className={inputCls} placeholder={live ? "e.g. Reviewer unavailable" : ""} /></Field>
              </ActionForm>
              <Table className="mt-4"><thead><tr><Th>Radiologist</Th><Th>Open</Th><Th>Match</Th><Th>Eligibility</Th></tr></thead>
                <tbody>{reviewers.map((r) => (<tr key={r.id}><Td>{r.name}</Td><Td className="tabular">{r.open}/{r.capacity}</Td>
                  <Td>{[r.modalityMatch && "Modality", r.subspecialtyMatch && "Subspecialty"].filter(Boolean).join(", ") || "—"}</Td>
                  <Td>{r.eligible ? <Badge tone="ok">Eligible</Badge> : <span className="text-xs text-crit">{r.reasons.join("; ")}</span>}</Td></tr>))}</tbody></Table>
            </Card>
          )}

          {v.viewer !== "author" && v.assignments.length > 0 && (
            <Card title="Assignments">
              <Table><thead><tr><Th>Reviewer</Th><Th>Method</Th><Th>Status</Th><Th>Assigned</Th><Th>Completed</Th><Th>Note</Th></tr></thead>
                <tbody>{v.assignments.map((a) => (<tr key={a.id}><Td>{a.reviewer_name}</Td><Td>{label(a.method)}</Td><Td><StatusBadge status={a.status} /></Td>
                  <Td>{fmtDateTime(a.assigned_at)}</Td><Td>{fmtDateTime(a.completed_at)}</Td><Td className="text-xs">{a.cancel_reason}</Td></tr>))}</tbody></Table>
            </Card>
          )}

          {v.history.length > 0 && (
            <Card title="History">
              <ol className="space-y-2 text-sm">{v.history.map((h) => (
                <li key={h.id} className="flex gap-3"><span className="w-28 shrink-0 text-xs text-muted">{fmtDateTime(h.created_at)}</span>
                  <span>{h.summary}<span className="text-xs text-muted"> — {h.user_name ?? "System"}</span></span></li>))}</ol>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
