import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton, ActionForm } from "@/components/client";
import { Alert, Badge, Card, EmptyState, Field, inputCls, KeyValues, LinkButton, PageHeader, PriorityBadge, StatusBadge, Table, Tabs, Td, Th } from "@/components/ui";
import { ageFromDob, fmtDate, fmtDateTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { getPatient, searchPatients } from "@/server/ma/patients";
import { approveMergeAction, reconcilePatientAction, rejectMergeAction, requestMergeAction, updatePatientAction } from "../../actions";
import { PatientPicker } from "../../_components/register-patient";

type P = Awaited<ReturnType<typeof getPatient>>["patient"];

function DemographicFields({ p }: { p: P }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <Field label="Full name" required><input name="fullName" defaultValue={p.full_name} className={inputCls} required /></Field>
      <Field label="Date of birth"><input type="date" name="dob" defaultValue={p.dob ?? ""} className={inputCls} /></Field>
      <Field label="Gender" required>
        <select name="gender" defaultValue={p.gender} className={inputCls}>{["female", "male", "other", "unknown"].map((g) => <option key={g} value={g}>{label(g)}</option>)}</select>
      </Field>
      <Field label="Phone"><input name="phone" defaultValue={p.phone ?? ""} className={inputCls} /></Field>
      <Field label="Email"><input type="email" name="email" defaultValue={p.email ?? ""} className={inputCls} /></Field>
      <Field label="Patient type">
        <select name="patientType" defaultValue={p.patient_type} className={inputCls}><option value="OP">Outpatient</option><option value="IP">Inpatient</option><option value="EMERGENCY">Emergency</option></select>
      </Field>
      <Field label="Address" className="sm:col-span-2"><input name="address" defaultValue={p.address ?? ""} className={inputCls} /></Field>
      <Field label="Referring doctor"><input name="referringDoctor" defaultValue={p.referring_doctor ?? ""} className={inputCls} /></Field>
      <Field label="Referring department"><input name="referringDepartment" defaultValue={p.referring_department ?? ""} className={inputCls} /></Field>
      <Field label="Allergies"><input name="allergies" defaultValue={p.allergies ?? ""} className={inputCls} /></Field>
      <Field label="Safety information"><input name="safetyInfo" defaultValue={p.safety_info ?? ""} className={inputCls} /></Field>
      <Field label="Clinical history" className="sm:col-span-2 lg:col-span-3"><textarea name="clinicalHistory" rows={2} defaultValue={p.clinical_history ?? ""} className={inputCls} /></Field>
    </div>
  );
}

export default async function PatientPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  const actor = await requireActor("patient.read");
  const { id } = await params;
  const tab = (await searchParams).tab ?? "overview";
  let data: Awaited<ReturnType<typeof getPatient>>;
  try { data = await getPatient(actor, id); } catch (e) { if (e instanceof AppError && e.code === "NOT_FOUND") notFound(); throw e; }
  const { patient: p, orders, appointments, studies, merges, audit, identifiers, mergedFrom } = data;
  const active = p.status === "active";
  const canWrite = can(actor, "patient.write") && active;
  const others = tab === "merge" && active ? (await searchPatients(actor, "")).filter((x) => x.id !== p.id) : [];
  const t = (k: string, l: string, n?: number) => ({ href: `/ma/patients/${id}?tab=${k}`, label: l, active: tab === k, count: n });

  return (
    <div>
      <PageHeader title={p.full_name}
        subtitle={<>{p.mrn} · {p.dob ? `${fmtDate(p.dob)} (${ageFromDob(p.dob)} y)` : "DOB unknown"} · {label(p.gender)} · {p.patient_type}</>}
        crumbs={[{ href: "/ma", label: "Medical administration" }, { href: "/ma/patients", label: "Patients" }, { label: p.mrn }]}
        actions={<>
          {p.is_temporary && <Badge tone="warn">Temporary identity</Badge>}
          {!active && <StatusBadge status={p.status} />}
          {active && can(actor, "order.write") && <LinkButton href={`/ma/orders?new=1&patient=${p.id}`} variant="primary">New order</LinkButton>}
        </>} />
      {p.status === "merged" && p.merged_into_id && (
        <div className="mb-4"><Alert tone="warn" title="This record was merged">All clinical records now live on the <Link className="underline" href={`/ma/patients/${p.merged_into_id}`}>surviving record</Link>. This record is kept read-only for audit.</Alert></div>
      )}
      {p.allergies && p.allergies !== "None known" && <div className="mb-3"><Alert tone="crit" title="Allergy">{p.allergies}</Alert></div>}
      {p.safety_info && <div className="mb-3"><Alert tone="warn" title="Safety">{p.safety_info}</Alert></div>}
      <Tabs tabs={[t("overview", "Overview"), t("orders", "Orders", orders.length), t("appointments", "Appointments", appointments.length),
        t("studies", "Studies & reports", studies.length), t("merge", "Merge", merges.filter((m) => m.status === "requested").length), t("audit", "Audit history", audit.length)]} />

      {tab === "overview" && (
        <div className="grid gap-4 lg:grid-cols-3">
          <Card title="Demographics" className="lg:col-span-2">
            {canWrite ? (
              <ActionForm action={updatePatientAction.bind(null, p.id)} submitLabel="Save changes"><DemographicFields p={p} /></ActionForm>
            ) : (
              <KeyValues items={[["Phone", p.phone], ["Email", p.email], ["Address", p.address], ["Referring doctor", p.referring_doctor],
                ["Referring department", p.referring_department], ["Clinical history", p.clinical_history]]} />
            )}
          </Card>
          <div className="space-y-4">
            <Card title="Record">
              <KeyValues cols={1} items={[["Registered", fmtDateTime(p.created_at)], ["Last updated", fmtDateTime(p.updated_at)],
                ["Identifiers", identifiers.length ? identifiers.map((i) => `${i.system.replace("urn:demo:", "").toUpperCase()}: ${i.value}`).join(", ") : "—"],
                ["Merged from", mergedFrom.length ? mergedFrom.map((m) => <Link key={m.id} href={`/ma/patients/${m.id}`} className="mr-2 text-brand hover:underline">{m.mrn}</Link>) : "—"]]} />
            </Card>
            {p.is_temporary && canWrite && (
              <Card title="Reconcile identity">
                <p className="mb-2 text-xs text-muted">If the patient is already registered, use the <Link className="text-brand underline" href={`/ma/patients/${p.id}?tab=merge`}>Merge</Link> tab instead. Otherwise enter the confirmed demographics.</p>
                <ActionForm action={reconcilePatientAction.bind(null, p.id)} submitLabel="Confirm identity">
                  <Field label="Full name" required><input name="fullName" className={inputCls} required /></Field>
                  <Field label="Date of birth"><input type="date" name="dob" className={inputCls} /></Field>
                  <Field label="Gender"><select name="gender" defaultValue={p.gender} className={inputCls}>{["female", "male", "other", "unknown"].map((g) => <option key={g} value={g}>{label(g)}</option>)}</select></Field>
                  <Field label="Phone"><input name="phone" className={inputCls} /></Field>
                  <input type="hidden" name="patientType" value={p.patient_type} />
                  <Field label="How identity was established" required><textarea name="reason" rows={2} className={inputCls} required placeholder="e.g. Relative identified patient; Aadhaar card sighted" /></Field>
                  <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="confirmNotDuplicate" />Confirm not a duplicate if a warning appears</label>
                </ActionForm>
              </Card>
            )}
          </div>
        </div>
      )}

      {tab === "orders" && (
        <Card bodyClass="p-0">{orders.length === 0 ? <div className="p-4"><EmptyState title="No orders" /></div> : (
          <Table><thead><tr><Th>Order</Th><Th>Exam</Th><Th>Priority</Th><Th>Status</Th><Th>Created</Th></tr></thead>
            <tbody>{orders.map((o) => (
              <tr key={o.id}><Td><Link className="font-medium text-brand hover:underline" href={`/ma/orders/${o.id}`}>{o.order_no}</Link></Td>
                <Td>{o.procedure} <span className="text-xs text-muted">{o.modality_id}</span></Td><Td><PriorityBadge priority={o.priority} /></Td>
                <Td><StatusBadge status={o.status} /></Td><Td>{fmtDateTime(o.created_at)}</Td></tr>))}</tbody></Table>)}
        </Card>
      )}

      {tab === "appointments" && (
        <Card bodyClass="p-0">{appointments.length === 0 ? <div className="p-4"><EmptyState title="No appointments" /></div> : (
          <Table><thead><tr><Th>Appointment</Th><Th>When</Th><Th>Exam</Th><Th>Room</Th><Th>Status</Th></tr></thead>
            <tbody>{appointments.map((a) => (
              <tr key={a.id}><Td><Link className="font-medium text-brand hover:underline" href={`/ma/appointments/${a.id}`}>{a.appointment_no}</Link></Td>
                <Td>{fmtDateTime(a.start_at)}</Td><Td>{a.procedure}</Td><Td>{a.room}</Td><Td><StatusBadge status={a.status} /></Td></tr>))}</tbody></Table>)}
        </Card>
      )}

      {tab === "studies" && (
        <Card bodyClass="p-0">{studies.length === 0 ? <div className="p-4"><EmptyState title="No studies yet" /></div> : (
          <Table><thead><tr><Th>Accession</Th><Th>Exam</Th><Th>Started</Th><Th>Study status</Th><Th>Report</Th></tr></thead>
            <tbody>{studies.map((s) => (
              <tr key={s.id}><Td><Link className="font-medium text-brand hover:underline" href={`/radiology/studies/${s.id}`}>{s.accession_no}</Link></Td>
                <Td>{s.procedure} <span className="text-xs text-muted">{s.modality_id}</span></Td><Td>{fmtDateTime(s.started_at)}</Td>
                <Td><StatusBadge status={s.status} /></Td>
                <Td>{s.report_no ? <>{s.report_no} <StatusBadge status={s.report_status} /></> : <span className="text-muted">Not reported</span>}</Td></tr>))}</tbody></Table>)}
        </Card>
      )}

      {tab === "merge" && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Merge requests" bodyClass="p-0">
            {merges.length === 0 ? <div className="p-4"><EmptyState title="No merge requests">Duplicate records are merged only after a second person approves.</EmptyState></div> : (
              <ul className="divide-y divide-line">{merges.map((m) => (
                <li key={m.id} className="space-y-1 px-4 py-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span><Link className="text-brand hover:underline" href={`/ma/patients/${m.source_patient_id}`}>{m.source_mrn}</Link> ({m.source_name}) → <Link className="text-brand hover:underline" href={`/ma/patients/${m.target_patient_id}`}>{m.target_mrn}</Link> ({m.target_name})</span>
                    <StatusBadge status={m.status === "requested" ? "PENDING" : m.status} />
                  </div>
                  <div className="text-xs text-muted">{m.reason} · requested by {m.requester ?? "—"} {fmtDateTime(m.created_at)}{m.decider && <> · decided by {m.decider}: {m.decision_note ?? ""}</>}</div>
                  {m.status === "requested" && can(actor, "patient.merge.approve") && (
                    m.requested_by === actor.userId
                      ? <p className="text-xs text-warn">You requested this merge; a different person must approve it.</p>
                      : <div className="flex flex-wrap gap-2 pt-1">
                        <ActionButton variant="primary" action={approveMergeAction.bind(null, m.id)} confirm="Merge these records? All orders, appointments, studies and reports move to the surviving record. This cannot be undone automatically.">Approve merge</ActionButton>
                        <ActionButton variant="danger" action={rejectMergeAction.bind(null, m.id)} reasonLabel="Reason for rejecting">Reject</ActionButton>
                      </div>
                  )}
                </li>))}</ul>
            )}
          </Card>
          {active && can(actor, "patient.merge.request") && (
            <Card title="Request merge">
              <ActionForm action={requestMergeAction} submitLabel="Request merge" resetOnSuccess>
                <input type="hidden" name="sourceId" value={p.id} />
                <p className="text-xs text-muted">This record ({p.mrn}) will be merged <strong>into</strong> the surviving record you choose. Nothing is deleted.</p>
                <Field label="Surviving record" required><PatientPicker name="targetId" patients={others} /></Field>
                <Field label="Reason (evidence of same person)" required><textarea name="reason" rows={2} className={inputCls} required minLength={10} /></Field>
              </ActionForm>
            </Card>
          )}
        </div>
      )}

      {tab === "audit" && (
        <Card bodyClass="p-0">{audit.length === 0 ? <div className="p-4"><EmptyState title="No audit entries" /></div> : (
          <Table><thead><tr><Th>When</Th><Th>Who</Th><Th>Action</Th><Th>Summary</Th></tr></thead>
            <tbody>{audit.map((a) => (
              <tr key={a.id}><Td className="whitespace-nowrap">{fmtDateTime(a.created_at)}</Td><Td>{a.user_name ?? "System"}</Td>
                <Td><code className="text-xs">{a.action}</code></Td>
                <Td>{a.summary}{a.details && (a.action === "patient.update" || a.action === "patient.duplicate_override" || a.action === "patient.reconcile") ? (
                  <details className="mt-1 text-xs text-muted"><summary className="cursor-pointer">Details</summary><pre className="whitespace-pre-wrap">{JSON.stringify(a.details, null, 2)}</pre></details>) : null}</Td></tr>))}</tbody></Table>)}
        </Card>
      )}
    </div>
  );
}
