import Link from "next/link";
import { ImageOff, Printer } from "lucide-react";
import { SyntheticViewer } from "@/components/synthetic-viewer";
import { referenceStudy } from "@/server/pacs";
import { ActionButton, ActionForm } from "@/components/client";
import {
  Alert, Badge, Card, EmptyState, Field, KeyValues, PageHeader, PriorityBadge, StatusBadge, Table, Td, Th, btnCls, cx, inputCls,
} from "@/components/ui";
import { ageFromDob, fmtDate, fmtDateTime, humanDuration, minutesBetween } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { db } from "@/server/db";
import { CRITICAL_CATEGORIES, NOTIFY_METHODS } from "@/server/radiology/critical";
import { SECTION_KEYS, SECTION_LABELS, SIGNED_STATES } from "@/server/radiology/common";
import { compareVersions } from "@/server/radiology/reports";
import { assignableRadiologists } from "@/server/radiology/tasks";
import { getStudyWorkspace } from "@/server/radiology/workspace";
import { AssignControl } from "../../_components/controls";
import { ReportEditor, UnsavedGuard } from "../../_components/report-editor";
import { LifecycleStepper } from "../../_components/stepper";
import {
  ackCriticalAction, addendumAction, assignAction, claimAction, correctionAction, escalateCriticalAction, finalizeAction, flagCriticalAction,
  markImagesAction, notifyCriticalAction, openReportAction, publishAction, resolveCriticalAction, retryPublishAction, saveDraftAction,
  sendBackAction, signAction, submitAction, unassignAction, verifyAction,
} from "../../actions";

type SP = { compare?: string; a?: string; b?: string };

export default async function StudyWorkspacePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SP> }) {
  const actor = await requireActor("worklist.read");
  const { id } = await params;
  const sp = await searchParams;
  let w;
  try {
    w = await getStudyWorkspace(actor, id);
  } catch (e) {
    if (e instanceof AppError && e.code === "NOT_FOUND") {
      return <EmptyState title="Study not found" action={<Link className={btnCls.primary} href="/radiology/worklist">Back to worklist</Link>}>
        It may have been cancelled, or the link is wrong.</EmptyState>;
    }
    throw e;
  }
  const { study: s, task, report: r, imaging } = w;
  const pacsRef = s.images_status === "available" || imaging.series.length ? await referenceStudy(s.modality_id) : null;
  const me = actor.practitionerId;
  const age = ageFromDob(s.dob);
  const isAuthor = !!r && !!me && r.author_id === me;
  const isVerifier = !!r && !!me && r.verifier_id === me;
  const editable = !!r && ["DRAFT", "IN_PROGRESS"].includes(r.status);
  const signed = !!r && SIGNED_STATES.includes(r.status);
  const canWrite = can(actor, "report.write") && !!me;
  const canAssign = can(actor, "report.assign");
  const imagesOk = ["available", "partial"].includes(s.images_status) && !["IN_PROGRESS", "COMPLETED", "CANCELLED"].includes(s.status);
  const mayOpen = canWrite && imagesOk && !!task && task.status !== "COMPLETED" &&
    (task.assigned_to === me || (canAssign && ["ASSIGNED", "IN_PROGRESS"].includes(task.status))) && (!r || (editable && (!isAuthor || task.status === "ASSIGNED")));
  const assignOpts = canAssign && task && ["UNASSIGNED", "ASSIGNED", "IN_PROGRESS"].includes(task.status)
    ? await assignableRadiologists(db, actor.hospitalId, s.modality_id) : [];
  const usedVerify = !!r && (!!r.submitted_at || !!r.verified_at);
  const compareReport = sp.compare ? w.priors.find((p) => p.report_id === sp.compare) : null;
  const versionNos = w.versions.map((v) => v.version_no);
  const va = Number(sp.a), vb = Number(sp.b);
  const diff = r && versionNos.includes(va) && versionNos.includes(vb) && va !== vb ? await compareVersions(actor, r.id, va, vb) : null;
  const addenda = w.versions.filter((v) => v.kind === "addendum" || v.kind === "correction");
  const openCrit = w.criticals.filter((f) => f.status !== "RESOLVED");

  return (
    <div>
      <PageHeader
        title={`${s.patient_name} — ${s.procedure_name}`}
        crumbs={[{ href: "/radiology", label: "Radiologist" }, { href: "/radiology/worklist", label: "Worklist" }, { label: s.accession_no }]}
        subtitle={<span className="flex flex-wrap items-center gap-2">
          <span className="tabular">MRN {s.mrn}</span>·<span>{age != null ? `${age} y` : "Age unknown"} · {label(s.gender)}</span>·
          <PriorityBadge priority={s.priority} /><StatusBadge status={s.status} />{r && <Badge tone="rad">{r.report_no}</Badge>}
        </span>}
        actions={r ? <Link href={`/radiology/reports/${r.id}/print`} target="_blank" className={btnCls.secondary}><Printer className="h-4 w-4" aria-hidden />Print view</Link> : undefined}
      />
      {s.is_temporary && <div className="mb-3"><Alert tone="warn" title="Temporary (emergency) identity">This patient was registered with a temporary identity. Confirm identity before signing.</Alert></div>}

      <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)] xl:grid-cols-[270px_minmax(0,1fr)_340px]">
        {/* ------------------------------------------------ LEFT: patient & exam */}
        <div className="space-y-4">
          <Card title="Patient">
            <KeyValues cols={1} items={[
              ["Name", s.patient_name], ["MRN", <span key="m" className="tabular">{s.mrn}</span>],
              ["DOB / age", s.dob ? `${fmtDate(s.dob)} (${age} y)` : "Unknown"], ["Gender", label(s.gender)], ["Patient type", label(s.patient_type)],
            ]} />
          </Card>
          <Card title="Safety alerts">
            <div className="space-y-2 text-sm">
              {s.allergies && s.allergies !== "None known"
                ? <Alert tone="crit" title="Allergy">{s.allergies}</Alert> : <p className="text-muted">Allergies: {s.allergies ?? "Not recorded"}</p>}
              {s.safety_info ? <Alert tone="warn" title="Safety">{s.safety_info}</Alert> : <p className="text-muted">No other safety alerts.</p>}
              {s.contrast_required && <p><Badge tone="info">Contrast study</Badge></p>}
            </div>
          </Card>
          <Card title="Clinical details">
            <KeyValues cols={1} items={[
              ["Clinical indication", s.clinical_indication], ["Clinical history", s.clinical_history ?? "—"],
              ...(s.clinical_notes ? [["Order notes", s.clinical_notes] as [string, string]] : []),
              ["Examination", `${s.procedure_name} (${s.procedure_code})`], ["Body part / side", `${s.body_part}${s.laterality !== "NA" ? ` · ${label(s.laterality)}` : ""}`],
              ["Referring doctor", `${s.referring_doctor}${s.referring_department ? ` · ${s.referring_department}` : ""}`], ["Order", s.order_no],
            ]} />
          </Card>
          <Card title={`Prior studies (${w.priors.length})`}>
            {w.priors.length === 0 ? <p className="text-sm text-muted">No prior studies for this patient.</p> : (
              <ul className="space-y-2 text-sm">
                {w.priors.map((p) => (
                  <li key={p.id} className="rounded-md border border-line p-2">
                    <Link href={`/radiology/studies/${p.id}`} className="font-medium text-navy hover:underline">{p.procedure_name}</Link>
                    <div className="text-xs text-muted">{fmtDate(p.created_at)} · {p.accession_no}</div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <StatusBadge status={p.report_status ?? p.status} />
                      {p.report_id && p.impression && (
                        <Link href={`?compare=${p.report_id}#compare`} className="text-xs text-brand hover:underline">Compare</Link>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        {/* ------------------------------------------------ MAIN: study, images, report */}
        <div className="min-w-0 space-y-4">
          <Card title="Study & images">
            <KeyValues cols={3} items={[
              ["Accession", s.accession_no], ["Modality", `${s.modality_name} (${s.modality_id})`], ["Scanned", fmtDateTime(s.completed_at ?? s.started_at)],
              ["Room / equipment", [s.room_name, imaging.study.equipment_name].filter(Boolean).join(" · ") || "—"], ["Technologist", s.technician_name ?? "—"],
              ["Images", <span key="i"><StatusBadge status={s.images_status} /> {s.num_series} series · {s.num_images} images</span>],
            ]} />
            <div className="mt-3 flex flex-wrap gap-2 text-xs">
              {imaging.integrations.map((i) => (
                <span key={i.kind} title={i.last_message ?? ""} className="rounded border border-line px-2 py-0.5">{i.name}: <StatusBadge status={i.status} /></span>
              ))}
            </div>
            {!imagesOk ? (
              <div className="mt-3">
                <Alert tone="crit" title={s.status === "IN_PROGRESS" ? "Scan in progress" : "Images not available"}>
                  {s.status === "IN_PROGRESS" ? "Reporting can start once the scan is completed and images arrive." :
                    "The scan is complete but images have not reached the archive. Check the modality → PACS transfer. When the images are confirmed, mark them received to create the reporting task."}
                  {s.status === "COMPLETED" && (can(actor, "study.perform") || canAssign) && (
                    <div className="mt-2"><ActionButton variant="primary" confirm="Confirm the images are present on the modality/PACS for this study?" action={markImagesAction.bind(null, s.id)}>Mark images received</ActionButton></div>
                  )}
                </Alert>
              </div>
            ) : (
              <div className="mt-3 grid gap-3 md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
                <div>
                  {imaging.series.length > 0 ? (
                    <SyntheticViewer series={imaging.series} modality={s.modality_id} />
                  ) : (
                    <div className="flex min-h-40 flex-col items-center justify-center rounded-md border border-dashed border-line bg-canvas p-4 text-center">
                      <ImageOff className="mb-2 h-6 w-6 text-muted" aria-hidden />
                      <div className="text-sm font-medium text-navy">No series metadata</div>
                    </div>
                  )}
                  {imaging.viewerUrl && <a href={imaging.viewerUrl} target="_blank" rel="noreferrer" className={cx(btnCls.secondary, "mt-2")}>Open in external viewer</a>}
                </div>
                <Table>
                  <thead><tr><Th>#</Th><Th>Series</Th><Th className="text-right">Images</Th></tr></thead>
                  <tbody>
                    {imaging.series.map((x) => <tr key={x.id}><Td className="tabular">{x.series_number}</Td><Td>{x.description ?? x.modality}</Td><Td className="tabular text-right">{x.num_images}</Td></tr>)}
                    {imaging.series.length === 0 && <tr><Td colSpan={3} className="text-muted">No series metadata.</Td></tr>}
                  </tbody>
                </Table>
              </div>
            )}
          </Card>

          {pacsRef && (
            <Card title="PACS viewer" actions={<div className="flex gap-1.5">
              <a href={pacsRef.ohif} target="_blank" rel="noreferrer" className={btnCls.secondary}>Open OHIF</a>
              <a href={pacsRef.stone} target="_blank" rel="noreferrer" className={btnCls.secondary}>Open Stone</a>
            </div>}>
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                <Badge tone="info">DICOMweb connected</Badge>
                <span className="text-muted">Public reference study ({pacsRef.modality} · {pacsRef.description}). Not this patient.</span>
              </div>
              <iframe title="OHIF DICOM viewer" src={pacsRef.ohif} className="h-[520px] w-full rounded-lg border border-line bg-black" loading="lazy" />
            </Card>
          )}

          <Card title="Reporting task" actions={task ? <StatusBadge status={task.status} /> : undefined}>
            {!task ? <p className="text-sm text-muted">No reporting task yet — it is created automatically when images are available.</p> : (
              <div className="space-y-3">
                <KeyValues cols={3} items={[
                  ["Assigned to", task.assigned_name ?? "Unassigned"], ["SLA deadline", fmtDateTime(task.sla_due_at)],
                  ["Time to SLA", task.status === "COMPLETED" ? `Completed ${fmtDateTime(task.completed_at)}`
                    : (minutesBetween(new Date(), task.sla_due_at) ?? 0) < 0
                      ? <span key="o" className="font-semibold text-crit">Overdue by {humanDuration(-(minutesBetween(new Date(), task.sla_due_at) ?? 0))}</span>
                      : humanDuration(minutesBetween(new Date(), task.sla_due_at))],
                ]} />
                <div className="flex flex-wrap items-start gap-2">
                  {task.status === "UNASSIGNED" && can(actor, "report.claim") && me && (
                    <ActionButton variant="primary" action={claimAction.bind(null, task.id, task.version)}>Claim study</ActionButton>
                  )}
                  {mayOpen && (
                    <ActionButton variant="primary" action={openReportAction.bind(null, s.id)}>
                      {r ? (task.assigned_to === me ? "Resume report" : "Take over report") : task.assigned_to === me ? "Start report" : "Take over & start report"}
                    </ActionButton>
                  )}
                  {["ASSIGNED", "IN_PROGRESS"].includes(task.status) && (task.assigned_to === me || canAssign) && (can(actor, "report.claim") || canAssign) && (
                    <ActionButton reasonLabel="Why release this study?" action={unassignAction.bind(null, task.id)}>Release to pool</ActionButton>
                  )}
                </div>
                {assignOpts.length > 0 && task && (
                  <details className="rounded-md border border-line p-2">
                    <summary className="cursor-pointer text-sm font-medium text-navy">{task.assigned_to ? "Reassign" : "Assign"} to a radiologist</summary>
                    <div className="mt-2"><AssignControl action={assignAction.bind(null, task.id)} options={assignOpts} currentId={task.assigned_to} /></div>
                  </details>
                )}
              </div>
            )}
          </Card>

          <Card title="Report" id="report" actions={r ? <StatusBadge status={r.status} /> : undefined}>
            {!r ? (
              <EmptyState title="No report yet">{imagesOk ? (task?.assigned_to === me ? "Start the report to create a draft from the procedure template." : "Claim the study to start reporting.") : "Reporting starts once images are available."}</EmptyState>
            ) : (
              <div className="space-y-4">
                <LifecycleStepper status={r.status} needVerify={w.needVerify} usedVerify={usedVerify} />
                <div className="text-xs text-muted">
                  Author {r.author_name}{r.verifier_name ? ` · verifier ${r.verifier_name}` : ""} · version {r.current_version}
                  {r.signed_at ? ` · signed ${fmtDateTime(r.signed_at)}` : ""}{r.published_at ? ` · published ${fmtDateTime(r.published_at)}` : ""}
                </div>
                {w.comments.filter((c) => c.kind === "send_back").slice(0, 1).map((c) => editable && (
                  <Alert key={c.id} tone="warn" title={`Sent back by ${c.author_name} · ${fmtDateTime(c.created_at)}`}>{c.body}</Alert>
                ))}
                {editable && isAuthor && canWrite ? (
                  task?.status === "ASSIGNED" ? (
                    <Alert tone="info" title="Resume to edit">This draft was reassigned to you. Click “Resume report” above to continue editing.</Alert>
                  ) : (
                    <ReportEditor key={r.id} reportId={r.id} lockVersion={r.lock_version} autosaveSeconds={w.autosaveSeconds}
                      initial={Object.fromEntries(SECTION_KEYS.map((k) => [k, r[k] ?? ""])) as Record<(typeof SECTION_KEYS)[number], string>}
                      templates={w.templates.map((t) => ({ id: t.id, name: t.name, modality_id: t.modality_id, sections: t.sections }))}
                      defaultTemplateId={r.template_id} save={saveDraftAction} printHref={`/radiology/reports/${r.id}/print`} />
                  )
                ) : (
                  <>
                    {editable && <Alert tone="info">Read-only: this draft belongs to {r.author_name}.</Alert>}
                    {signed && <Alert tone="ok" title="Signed report — read-only">Changes are made through an addendum or a correction; the signed version is preserved.</Alert>}
                    <ReportText sections={r} />
                  </>
                )}
                {addenda.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-navy">Addenda & corrections</h3>
                    {addenda.map((v) => (
                      <div key={v.id} className="rounded-md border border-line bg-canvas p-3 text-sm">
                        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                          <Badge tone={v.kind === "correction" ? "warn" : "info"}>{label(v.kind)} · v{v.version_no}</Badge>
                          {v.author_name} · {fmtDateTime(v.created_at)}
                        </div>
                        {v.reason && <div className="text-xs"><span className="font-medium">Reason:</span> {v.reason}</div>}
                        <p className="mt-1 whitespace-pre-wrap">{v.kind === "addendum" ? v.content.addendum : "Report text corrected (see current report and version comparison)."}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Card>

          {r && w.versions.length > 0 && (
            <Card title="Version history" id="versions">
              <Table>
                <thead><tr><Th>Version</Th><Th>Kind</Th><Th>By</Th><Th>When</Th><Th>Reason</Th></tr></thead>
                <tbody>
                  {w.versions.map((v) => (
                    <tr key={v.id}><Td className="tabular">v{v.version_no}</Td><Td><StatusBadge status={v.kind === "signed" ? "SIGNED" : v.kind.toUpperCase()} /></Td>
                      <Td>{v.author_name ?? "—"}</Td><Td className="tabular whitespace-nowrap">{fmtDateTime(v.created_at)}</Td><Td className="text-xs">{v.reason ?? ""}</Td></tr>
                  ))}
                </tbody>
              </Table>
              {w.versions.length > 1 && (
                <form method="get" action="#versions" className="mt-3 flex flex-wrap items-end gap-2">
                  <Field label="Compare"><select name="a" defaultValue={sp.a ?? String(versionNos[versionNos.length - 2])} className={inputCls}>{versionNos.map((n) => <option key={n} value={n}>v{n}</option>)}</select></Field>
                  <Field label="with"><select name="b" defaultValue={sp.b ?? String(versionNos[versionNos.length - 1])} className={inputCls}>{versionNos.map((n) => <option key={n} value={n}>v{n}</option>)}</select></Field>
                  <button className={btnCls.secondary} type="submit">Show differences</button>
                </form>
              )}
              {diff && (
                <div className="mt-3 space-y-3" aria-label="Version differences">
                  <p className="text-xs text-muted">v{diff.from.version_no} ({diff.from.kind}) → v{diff.to.version_no} ({diff.to.kind}). <span className="rounded bg-ok-soft px-1 text-ok">Added</span> <span className="rounded bg-crit-soft px-1 text-crit line-through">Removed</span></p>
                  {diff.sections.map((d) => (
                    <div key={d.key}>
                      <div className="text-xs font-semibold text-navy">{d.label} {d.changed ? <Badge tone="warn">Changed</Badge> : <span className="font-normal text-muted">(unchanged)</span>}</div>
                      <p className="whitespace-pre-wrap text-sm">
                        {d.parts.map((p, i) => p.t === "same" ? <span key={i}>{p.s}</span>
                          : p.t === "add" ? <ins key={i} className="rounded bg-ok-soft text-ok no-underline">{p.s}</ins>
                          : <del key={i} className="rounded bg-crit-soft text-crit">{p.s}</del>)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}
        </div>

        {/* ------------------------------------------------ RIGHT: actions, critical, priors */}
        <div className="space-y-4 lg:col-span-2 xl:col-span-1">
          {r && (
            <Card title="Workflow actions">
              <UnsavedGuard>
                <WorkflowActions w={w} isAuthor={isAuthor} isVerifier={isVerifier} actorCan={(p) => can(actor, p)} me={me} />
              </UnsavedGuard>
            </Card>
          )}

          {r && (
            <Card title="Critical findings" id="critical" actions={openCrit.length ? <Badge tone="crit">{openCrit.length} open</Badge> : undefined}>
              <div className="space-y-3">
                {r.has_critical && openCrit.length === 0 && w.criticals.length === 0 && (
                  <Alert tone="crit">Report marked as critical but no finding recorded.</Alert>
                )}
                {w.criticals.map((f) => {
                  const notes = w.critNotes.filter((n) => n.critical_finding_id === f.id);
                  const manage = can(actor, "critical.manage") && f.status !== "RESOLVED";
                  return (
                    <div key={f.id} className={cx("rounded-md border p-3 text-sm", f.overdue ? "border-crit/40 bg-crit-soft/40" : "border-line")}>
                      <div className="flex items-start justify-between gap-2">
                        <div><div className="font-semibold text-navy">{f.category}</div><div className="text-xs text-muted">{f.severity} · identified {fmtDateTime(f.identified_at)}{f.identified_by_name ? ` by ${f.identified_by_name}` : ""}</div></div>
                        <StatusBadge status={f.status} />
                      </div>
                      <p className="mt-1">{f.description}</p>
                      {f.status !== "RESOLVED" && f.status !== "ACKNOWLEDGED" && (
                        <p className={cx("mt-1 text-xs", f.overdue ? "font-semibold text-crit" : "text-muted")}>
                          {f.overdue ? "Acknowledgement OVERDUE — " : "Acknowledgement due "}{fmtDateTime(f.ack_due_at)}{f.escalation_level ? ` · escalation level ${f.escalation_level}` : ""}
                        </p>
                      )}
                      {f.resolution && <p className="mt-1 text-xs"><span className="font-medium">Resolution:</span> {f.resolution}</p>}
                      {notes.length > 0 ? (
                        <ul className="mt-2 space-y-1 border-t border-line pt-2 text-xs">
                          {notes.map((n) => (
                            <li key={n.id}>
                              <span className="font-medium">{n.notified_person}</span>{n.notified_role ? ` (${n.notified_role})` : ""} · {label(n.method)} · {fmtDateTime(n.notified_at)}
                              {n.acknowledged_at ? <span className="text-ok"> · acknowledged by {n.acknowledged_by_name}{n.read_back ? " with read-back" : ""}</span> : <span className="text-warn"> · not yet acknowledged</span>}
                              {n.notes && <div className="text-muted">{n.notes}</div>}
                            </li>
                          ))}
                        </ul>
                      ) : <p className="mt-2 text-xs font-semibold text-crit">Not yet communicated to any clinician.</p>}
                      {manage && (
                        <div className="mt-3 space-y-2">
                          {["OPEN", "NOTIFIED", "ESCALATED"].includes(f.status) && (
                            <details open={notes.length === 0}>
                              <summary className="cursor-pointer text-xs font-medium text-brand">Record notification</summary>
                              <ActionForm action={notifyCriticalAction.bind(null, f.id)} submitLabel="Record notification" resetOnSuccess className="mt-2">
                                <Field label="Person notified" required><input name="person" required minLength={3} className={inputCls} placeholder="e.g. Dr. R. Ghosh" /></Field>
                                <Field label="Role"><input name="role" className={inputCls} defaultValue="Referring doctor" /></Field>
                                <Field label="Method" required><select name="method" className={inputCls} defaultValue="phone">{NOTIFY_METHODS.map((m) => <option key={m} value={m}>{label(m)}</option>)}</select></Field>
                                <Field label="Notes"><input name="notes" className={inputCls} /></Field>
                              </ActionForm>
                            </details>
                          )}
                          {["NOTIFIED", "ESCALATED"].includes(f.status) && notes.length > 0 && (
                            <details>
                              <summary className="cursor-pointer text-xs font-medium text-brand">Record acknowledgement</summary>
                              <ActionForm action={ackCriticalAction.bind(null, f.id)} submitLabel="Record acknowledgement" className="mt-2">
                                <Field label="Acknowledged by" required><input name="name" required minLength={3} className={inputCls} /></Field>
                                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="read_back" required /> Read-back confirmed (recipient repeated the finding)</label>
                              </ActionForm>
                            </details>
                          )}
                          {f.status === "ACKNOWLEDGED" && (
                            <ActionForm action={resolveCriticalAction.bind(null, f.id)} submitLabel="Resolve">
                              <Field label="Resolution" required><input name="resolution" required minLength={5} className={inputCls} placeholder="Clinical action taken" /></Field>
                            </ActionForm>
                          )}
                          {["OPEN", "NOTIFIED", "ESCALATED"].includes(f.status) && (
                            <ActionButton variant="danger" reasonLabel={`Escalate to: ${w.criticalCfg.chain[Math.min(f.escalation_level + 1, w.criticalCfg.chain.length - 1)] ?? "next level"} — reason`}
                              action={escalateCriticalAction.bind(null, f.id)}>Escalate</ActionButton>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {can(actor, "critical.manage") && (
                  <details open={r.has_critical && w.criticals.length === 0}>
                    <summary className="cursor-pointer text-sm font-medium text-crit">Flag a critical finding</summary>
                    <ActionForm action={flagCriticalAction.bind(null, r.id)} submitLabel="Record critical finding" resetOnSuccess className="mt-2">
                      <Field label="Category" required><select name="category" required className={inputCls} defaultValue="">
                        <option value="" disabled>Choose…</option>{CRITICAL_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
                      <Field label="Severity" required><select name="severity" className={inputCls} defaultValue="critical">
                        <option value="critical">Critical (immediate)</option><option value="urgent">Urgent</option><option value="significant">Significant unexpected</option></select></Field>
                      <Field label="Description" required><textarea name="description" required minLength={5} rows={2} className={inputCls} /></Field>
                      <p className="text-xs text-muted">The report cannot be signed until a notification is recorded. Acknowledgement is due within {w.criticalCfg.ackMinutes} minutes, then escalates automatically.</p>
                    </ActionForm>
                  </details>
                )}
              </div>
            </Card>
          )}

          <Card title="Prior report comparison" id="compare">
            {compareReport ? (
              <div className="space-y-2 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <div><div className="font-medium text-navy">{compareReport.procedure_name}</div><div className="text-xs text-muted">{fmtDate(compareReport.created_at)} · {compareReport.author_name ?? ""}</div></div>
                  <Link href="?#compare" className="text-xs text-brand hover:underline">Close</Link>
                </div>
                <div><div className="text-xs font-semibold text-navy">Findings</div><p className="whitespace-pre-wrap">{compareReport.findings}</p></div>
                <div><div className="text-xs font-semibold text-navy">Impression</div><p className="whitespace-pre-wrap">{compareReport.impression}</p></div>
                <p className="text-xs text-muted">Read-only. <Link className="text-brand underline" href={`/radiology/reports/${compareReport.report_id}/print`} target="_blank">Full report</Link></p>
              </div>
            ) : w.priors.some((p) => p.impression) ? (
              <ul className="space-y-2 text-sm">
                {w.priors.filter((p) => p.impression).slice(0, 4).map((p) => (
                  <li key={p.id}><Link href={`?compare=${p.report_id}#compare`} className="font-medium text-brand hover:underline">{p.procedure_name} · {fmtDate(p.created_at)}</Link>
                    <p className="line-clamp-2 text-xs text-muted">{p.impression}</p></li>
                ))}
              </ul>
            ) : <p className="text-sm text-muted">No prior reports for this patient.</p>}
          </Card>

          {r && (w.comments.length > 0 || w.deliveries.length > 0 || w.signatures.length > 0) && (
            <Card title="Signatures, delivery & comments">
              <ul className="space-y-1.5 text-xs">
                {w.signatures.map((g) => <li key={g.id}><Badge tone="ok">{label(g.role)}</Badge> {g.signer} · v{g.version_no} · {fmtDateTime(g.signed_at)} · {g.method === "internal" ? "internal signature" : "external signature pending"} · <span className="font-mono" title={g.content_hash}>{g.content_hash.slice(0, 12)}…</span></li>)}
                {w.deliveries.map((d) => <li key={d.id}><Badge tone={d.status === "failed" ? "crit" : d.status === "delivered" ? "ok" : "warn"}>{d.channel === "hl7" ? "HIS (HL7)" : "Internal"}: {label(d.status)}</Badge> {d.message} · {fmtDateTime(d.created_at)}</li>)}
                {w.comments.map((c) => <li key={c.id}><Badge tone={c.kind === "send_back" ? "warn" : "info"}>{label(c.kind)}</Badge> {c.author_name}: {c.body} · {fmtDateTime(c.created_at)}</li>)}
              </ul>
            </Card>
          )}
          {w.peerCase && can(actor, "peer.read") && (
            <Card title="Peer review"><p className="text-sm">Case <Link className="text-brand underline" href={`/peer-review/cases/${w.peerCase.id}`}>{w.peerCase.case_no}</Link> · <StatusBadge status={w.peerCase.status} /></p></Card>
          )}
        </div>
      </div>
    </div>
  );
}

function ReportText({ sections }: { sections: Record<string, unknown> }) {
  return (
    <div className="space-y-3 text-sm">
      {SECTION_KEYS.map((k) => (
        <div key={k}>
          <div className="text-xs font-semibold uppercase tracking-wide text-navy">{SECTION_LABELS[k]}</div>
          <p className="whitespace-pre-wrap">{String(sections[k] ?? "") || <span className="text-muted">—</span>}</p>
        </div>
      ))}
    </div>
  );
}

type W = Awaited<ReturnType<typeof getStudyWorkspace>>;
function WorkflowActions({ w, isAuthor, isVerifier, actorCan, me }: {
  w: W; isAuthor: boolean; isVerifier: boolean; actorCan: (p: Parameters<typeof can>[1]) => boolean; me: string | null;
}) {
  const r = w.report!;
  const editable = ["DRAFT", "IN_PROGRESS"].includes(r.status);
  const missing = !String(r.findings ?? "").trim() || !String(r.impression ?? "").trim();
  const signForm = (
    <ActionForm action={signAction.bind(null, r.id)} submitLabel="Sign report" confirm="Sign this report? Signed reports cannot be edited (only addenda or corrections).">
      <Field label="Confirm patient MRN" required hint={`Re-type the MRN of ${w.study.patient_name} exactly as shown in the patient panel. Wrong-patient safeguard.`}>
        <input name="mrn" required autoComplete="off" spellCheck={false} className={cx(inputCls, "tabular")} placeholder="MRN-…" />
      </Field>
      {r.has_critical && <p className="text-xs text-crit">Critical finding: a notification record is required before signing.</p>}
    </ActionForm>
  );
  const items: React.ReactNode[] = [];
  if (editable && isAuthor && actorCan("report.write")) {
    if (missing) items.push(<Alert key="m" tone="warn">Complete Findings and Impression (and save) before submitting or signing.</Alert>);
    items.push(
      <details key="submit" open={w.needVerify}>
        <summary className="cursor-pointer text-sm font-medium text-navy">Submit for verification{w.needVerify ? " (required)" : " (optional)"}</summary>
        <ActionForm action={submitAction.bind(null, r.id)} submitLabel="Submit for verification" className="mt-2">
          <Field label="Verifying radiologist" required>
            <select name="verifier_id" required className={inputCls} defaultValue="">
              <option value="" disabled>Choose…</option>
              {w.verifiers.map((v) => <option key={v.id} value={v.id} disabled={v.availability_status !== "available"}>{v.full_name}{v.availability_status !== "available" ? ` (${label(v.availability_status)})` : ""}</option>)}
            </select>
          </Field>
        </ActionForm>
      </details>,
    );
    if (!w.needVerify && actorCan("report.sign")) items.push(<div key="sign" className="border-t border-line pt-3">{signForm}</div>);
  }
  if (r.status === "PENDING_VERIFICATION") {
    if (actorCan("report.verify") && me && !isAuthor && (isVerifier || actorCan("report.assign"))) {
      items.push(
        <ActionForm key="verify" action={verifyAction.bind(null, r.id)} submitLabel="Verify report">
          <Field label="Verification note (optional)"><input name="note" className={inputCls} /></Field>
        </ActionForm>,
        <ActionButton key="back" variant="danger" reasonLabel="What should the author change?" action={sendBackAction.bind(null, r.id)}>Send back to author</ActionButton>,
      );
    } else {
      items.push(<p key="wait" className="text-sm text-muted">Awaiting verification by {r.verifier_name ?? "a senior radiologist"}. Editing is locked until it is verified or sent back.</p>);
    }
  }
  if (r.status === "VERIFIED" && (isAuthor || isVerifier) && actorCan("report.sign")) items.push(<div key="vsign">{signForm}</div>);
  if (r.status === "VERIFIED" && !(isAuthor || isVerifier)) items.push(<p key="vw" className="text-sm text-muted">Verified — awaiting signature by the author.</p>);
  const head = actorCan("report.assign");
  if (r.status === "SIGNED" && actorCan("report.sign") && (isAuthor || isVerifier || head)) {
    items.push(<ActionButton key="fin" variant="primary" action={finalizeAction.bind(null, r.id)}>Finalize report</ActionButton>);
  }
  if (r.status === "FINALIZED") {
    if (r.publish_error) {
      items.push(<Alert key="pe" tone="crit" title="Publication failed">{r.publish_error}</Alert>);
      if (actorCan("report.sign") || head) items.push(<ActionButton key="retry" variant="primary" action={retryPublishAction.bind(null, r.id)}>Retry publication</ActionButton>);
    } else if (actorCan("report.sign") && (isAuthor || isVerifier || head)) {
      items.push(<ActionButton key="pub" variant="primary" confirm="Publish this report to the clinical record?" action={publishAction.bind(null, r.id)}>Publish report</ActionButton>);
    }
  }
  if (SIGNED_STATES.includes(r.status) && actorCan("report.addendum") && me) {
    items.push(
      <details key="add" className="border-t border-line pt-3">
        <summary className="cursor-pointer text-sm font-medium text-navy">Add addendum</summary>
        <ActionForm action={addendumAction.bind(null, r.id)} submitLabel="Sign addendum" resetOnSuccess className="mt-2">
          <Field label="Addendum text" required><textarea name="text" rows={3} required minLength={5} className={inputCls} /></Field>
          <Field label="Reason" required><input name="reason" required minLength={5} className={inputCls} placeholder="e.g. Outside comparison received" /></Field>
        </ActionForm>
      </details>,
      <details key="corr">
        <summary className="cursor-pointer text-sm font-medium text-navy">Issue correction</summary>
        <ActionForm action={correctionAction.bind(null, r.id)} submitLabel="Sign correction" className="mt-2"
          confirm="Issue a correction? The original signed version stays in the history and the referring team is notified.">
          {SECTION_KEYS.map((k) => (
            <Field key={k} label={SECTION_LABELS[k]}><textarea name={k} rows={k === "findings" ? 5 : 2} defaultValue={String(r[k] ?? "")} className={inputCls} /></Field>
          ))}
          <Field label="Reason for correction" required><input name="reason" required minLength={10} className={inputCls} /></Field>
        </ActionForm>
      </details>,
    );
  }
  if (r.status === "PUBLISHED") items.unshift(<p key="pubd" className="text-sm text-ok">Published {fmtDateTime(r.published_at)}.</p>);
  return items.length ? <div className="space-y-3">{items}</div> : <p className="text-sm text-muted">No actions available for your role at this stage.</p>;
}
