import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton, ActionForm } from "@/components/client";
import { Alert, Badge, Card, EmptyState, Field, inputCls, KeyValues, PageHeader, PriorityBadge, StatusBadge, Table, Td, Th } from "@/components/ui";
import { addDaysStr, fmtDate, fmtDateTime, fmtTime, localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { AppError, can } from "@/server/core";
import { db } from "@/server/db";
import { getOrder } from "@/server/ma/orders";
import { bookingOptions } from "@/server/ma/scheduling";
import {
  acceptOrderAction, bookAction, cancelOrderAction, clarifyOrderAction, holdOrderAction, previewConflictsAction, rejectOrderAction,
  releaseOrderHoldAction, submitOrderAction, suggestSlotsAction, updateOrderAction,
} from "../../actions";
import { BookingPanel } from "../../_components/booking-panel";

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor("order.read");
  const { id } = await params;
  let data: Awaited<ReturnType<typeof getOrder>>;
  try { data = await getOrder(actor, id); } catch (e) { if (e instanceof AppError && e.code === "NOT_FOUND") notFound(); throw e; }
  const { order: o, appointments, history } = data;
  const st = o.status;
  const validate = can(actor, "order.validate"), write = can(actor, "order.write");
  const canBook = can(actor, "schedule.write") && st === "ACCEPTED";
  const opts = canBook ? await bookingOptions(actor, o.modality_id) : null;
  const procs = write ? await db.query<{ id: string; name: string; modality_id: string }>(
    "SELECT id, name, modality_id FROM procedures WHERE hospital_id=$1 AND is_active ORDER BY modality_id, name", [actor.hospitalId]) : [];
  const editable = write && !["IN_PROGRESS", "COMPLETED", "CANCELLED"].includes(st);
  const active = appointments.find((a) => !["CANCELLED", "RESCHEDULED", "NO_SHOW", "SCAN_COMPLETED"].includes(a.status));
  const defaultDate = o.priority === "ROUTINE" ? addDaysStr(localDateStr(), o.requires_prep ? 2 : 1) : localDateStr();

  return (
    <div>
      <PageHeader title={`Order ${o.order_no}`} subtitle={<>{o.procedure} · <Link className="text-brand hover:underline" href={`/ma/patients/${o.patient_id}`}>{o.patient} ({o.mrn})</Link></>}
        crumbs={[{ href: "/ma", label: "Medical administration" }, { href: "/ma/orders", label: "Orders" }, { label: o.order_no }]}
        actions={<><PriorityBadge priority={o.priority} /><StatusBadge status={st} /></>} />

      {st === "REQUIRES_CLARIFICATION" && o.clarification_note && <div className="mb-3"><Alert tone="warn" title="Clarification requested">{o.clarification_note}</Alert></div>}
      {st === "ON_HOLD" && o.clarification_note && <div className="mb-3"><Alert tone="warn" title="On hold">{o.clarification_note}</Alert></div>}
      {st === "CANCELLED" && <div className="mb-3"><Alert tone="crit" title={o.rejection_reason ? "Rejected" : "Cancelled"}>{o.rejection_reason ?? o.cancel_reason}</Alert></div>}
      {o.allergies && o.allergies !== "None known" && o.contrast_required && <div className="mb-3"><Alert tone="crit" title="Contrast study with recorded allergy">{o.allergies}</Alert></div>}
      {o.is_temporary && <div className="mb-3"><Alert tone="warn" title="Temporary patient identity">Reconcile the patient record when identity is established.</Alert></div>}

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Card title="Request">
            <KeyValues cols={3} items={[
              ["Exam", `${o.procedure} (${o.modality_id}, ${o.duration_min} min)`], ["Body part / laterality", `${o.body_part} · ${label(o.laterality)}`],
              ["Contrast", o.contrast_required ? "Yes" : "No"], ["Referring doctor", o.referring_doctor], ["Clinical indication", o.clinical_indication],
              ["Requested by", o.requested_completion_date ? fmtDate(o.requested_completion_date) : "—"], ["Preparation", o.special_preparation ?? (o.requires_prep ? o.prep_instructions : "None")],
              ["Created", `${fmtDateTime(o.created_at)} by ${o.creator ?? "—"}`], ["Validated", o.validated_at ? `${fmtDateTime(o.validated_at)} by ${o.validator ?? "—"}` : "Not yet"],
              ["Safety", o.safety_info ?? "—"], ["Clinical notes", o.clinical_notes ?? "—"], ["Version", o.version],
            ]} />
          </Card>

          {canBook && opts && (
            <Card title="Schedule">
              <BookingPanel mode="book" orderId={o.id} procedureId={o.procedure_id} patientId={o.patient_id} priority={o.priority} modality={o.modality_id}
                requiresPrep={o.requires_prep} defaultDate={defaultDate} rooms={opts.rooms} rads={opts.rads} techs={opts.techs}
                canOverride={can(actor, "schedule.override")} suggest={suggestSlotsAction} preview={previewConflictsAction} submit={bookAction}
                successHref="/ma/appointments/" />
            </Card>
          )}

          <Card title="Appointments" bodyClass="p-0">
            {appointments.length === 0 ? <div className="p-4"><EmptyState title="Not scheduled yet">{st === "ACCEPTED" ? "Use the scheduling panel above." : "The order must be accepted before it can be scheduled."}</EmptyState></div> : (
              <Table><thead><tr><Th>Appointment</Th><Th>When</Th><Th>Room</Th><Th>Status</Th></tr></thead>
                <tbody>{appointments.map((a) => (
                  <tr key={a.id}><Td><Link className="font-medium text-brand hover:underline" href={`/ma/appointments/${a.id}`}>{a.appointment_no}</Link>
                    {a.needs_review && <div className="text-xs text-crit">Needs review: {a.review_note}</div>}</Td>
                    <Td>{fmtDateTime(a.start_at)}–{fmtTime(a.end_at)}</Td><Td>{a.room}</Td><Td><StatusBadge status={a.status} /></Td></tr>))}</tbody></Table>)}
          </Card>

          {editable && (
            <Card title="Edit order">
              {st === "SCHEDULED" && <p className="mb-2 text-xs text-warn">This order is scheduled. Changing the exam or priority flags the appointment for review and notifies the assigned staff.</p>}
              <ActionForm action={updateOrderAction.bind(null, o.id)} submitLabel="Save changes">
                <input type="hidden" name="version" value={o.version} />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Procedure"><select name="procedureId" className={inputCls} defaultValue={o.procedure_id}>{procs.map((p) => <option key={p.id} value={p.id}>{p.modality_id} · {p.name}</option>)}</select></Field>
                  <Field label="Priority"><select name="priority" className={inputCls} defaultValue={o.priority}>{["ROUTINE", "URGENT", "EMERGENCY"].map((p) => <option key={p} value={p}>{label(p)}</option>)}</select></Field>
                  <Field label="Referring doctor"><input name="referringDoctor" className={inputCls} defaultValue={o.referring_doctor} /></Field>
                  <Field label="Laterality"><select name="laterality" className={inputCls} defaultValue={o.laterality}>{["NA", "LEFT", "RIGHT", "BILATERAL"].map((p) => <option key={p} value={p}>{label(p)}</option>)}</select></Field>
                  <Field label="Clinical indication" className="sm:col-span-2"><textarea name="clinicalIndication" rows={2} className={inputCls} defaultValue={o.clinical_indication} /></Field>
                  <Field label="Special preparation"><input name="specialPreparation" className={inputCls} defaultValue={o.special_preparation ?? ""} /></Field>
                  <Field label="Requested completion"><input type="date" name="requestedCompletionDate" className={inputCls} defaultValue={o.requested_completion_date ?? ""} /></Field>
                  <Field label="Clinical notes" className="sm:col-span-2"><input name="clinicalNotes" className={inputCls} defaultValue={o.clinical_notes ?? ""} /></Field>
                </div>
              </ActionForm>
            </Card>
          )}
        </div>

        <div className="space-y-4">
          <Card title="Actions">
            <div className="flex flex-col items-start gap-2">
              {write && ["NEW", "REQUIRES_CLARIFICATION"].includes(st) && <ActionButton variant="primary" action={submitOrderAction.bind(null, o.id)}>Submit for validation</ActionButton>}
              {validate && ["NEW", "PENDING_VALIDATION", "ON_HOLD"].includes(st) && !(st === "ON_HOLD") && (
                <ActionButton variant="primary" action={acceptOrderAction.bind(null, o.id)}>Validate and accept</ActionButton>
              )}
              {validate && ["NEW", "PENDING_VALIDATION"].includes(st) && <ActionButton action={clarifyOrderAction.bind(null, o.id)} reasonLabel="What needs clarifying? (sent to the requester)">Request clarification</ActionButton>}
              {validate && ["NEW", "PENDING_VALIDATION", "REQUIRES_CLARIFICATION", "ON_HOLD"].includes(st) && <ActionButton variant="danger" action={rejectOrderAction.bind(null, o.id)} reasonLabel="Rejection reason (mandatory)">Reject</ActionButton>}
              {validate && ["NEW", "PENDING_VALIDATION", "ACCEPTED", "SCHEDULED"].includes(st) && <ActionButton action={holdOrderAction.bind(null, o.id)} reasonLabel="Hold reason (e.g. awaiting creatinine)">Put on hold</ActionButton>}
              {validate && st === "ON_HOLD" && <ActionButton variant="primary" action={releaseOrderHoldAction.bind(null, o.id)}>Release hold</ActionButton>}
              {write && !["COMPLETED", "CANCELLED", "IN_PROGRESS"].includes(st) && (
                <ActionButton variant="danger" action={cancelOrderAction.bind(null, o.id)} reasonLabel={active ? `Cancellation reason — appointment ${active.appointment_no} will also be cancelled and its slot released` : "Cancellation reason"}>Cancel order</ActionButton>
              )}
              {["COMPLETED", "CANCELLED", "IN_PROGRESS"].includes(st) && <p className="text-sm text-muted">No further order actions in status “{label(st)}”.</p>}
            </div>
          </Card>
          <Card title="History" bodyClass="p-0">
            <ul className="divide-y divide-line text-sm">
              {history.map((h) => <li key={h.id} className="px-4 py-2"><div>{h.summary}</div><div className="text-xs text-muted">{fmtDateTime(h.created_at)} · {h.user_name ?? "System"} <Badge>{h.action}</Badge></div></li>)}
              {history.length === 0 && <li className="px-4 py-3 text-muted">No recorded changes (seeded order).</li>}
            </ul>
          </Card>
        </div>
      </div>
    </div>
  );
}
