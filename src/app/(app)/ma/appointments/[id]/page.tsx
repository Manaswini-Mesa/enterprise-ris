import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton, ActionForm } from "@/components/client";
import { Alert, Badge, Card, Field, inputCls, KeyValues, PageHeader, PriorityBadge, StatusBadge, Table, Td, Th } from "@/components/ui";
import { fmtDateTime, fmtTime, localDateStr } from "@/lib/time";
import { APPOINTMENT_FLOW, label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { bookingOptions } from "@/server/ma/scheduling";
import {
  cancelApptAction, checkInAction, clearReviewAction, holdApptAction, previewConflictsAction, releaseApptHoldAction, rescheduleAction, suggestSlotsAction,
} from "../../actions";
import { ApptActions } from "../../_components/appt-actions";
import { BookingPanel } from "../../_components/booking-panel";

type A = {
  id: string; appointment_no: string; status: string; start_at: Date; end_at: Date; prep_confirmed: boolean; needs_review: boolean; review_note: string | null;
  override_reason: string | null; overrider: string | null; cancel_reason: string | null; rescheduled_from_id: string | null; prep_note: string | null;
  actual_start_at: Date | null; actual_end_at: Date | null; created_at: Date; creator: string | null;
  patient_id: string; patient: string; mrn: string; is_temporary: boolean; allergies: string | null; safety_info: string | null;
  order_id: string; order_no: string; priority: string; procedure_id: string; procedure: string; modality_id: string; requires_prep: boolean; prep_instructions: string | null;
  room_id: string; room: string; equipment_id: string | null; equipment: string | null; radiologist_id: string | null; radiologist: string | null;
  technician_id: string | null; technician: string | null; study_id: string | null; accession_no: string | null; images_status: string | null;
};

export default async function AppointmentPage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor("schedule.read");
  const { id } = await params;
  const a = await db.one<A>(
    `SELECT a.*, u.full_name overrider, cu.full_name creator, p.full_name patient, p.mrn, p.is_temporary, p.allergies, p.safety_info,
       o.order_no, o.priority, pr.name procedure, pr.modality_id, pr.requires_prep, pr.prep_instructions, r.name room, e.name equipment,
       d.full_name radiologist, t.full_name technician, s.id study_id, s.accession_no, s.images_status
     FROM appointments a JOIN patients p ON p.id=a.patient_id JOIN radiology_orders o ON o.id=a.order_id JOIN procedures pr ON pr.id=a.procedure_id
     JOIN rooms r ON r.id=a.room_id LEFT JOIN equipment e ON e.id=a.equipment_id LEFT JOIN practitioners d ON d.id=a.radiologist_id
     LEFT JOIN staff t ON t.id=a.technician_id LEFT JOIN users u ON u.id=a.overridden_by LEFT JOIN users cu ON cu.id=a.created_by
     LEFT JOIN studies s ON s.appointment_id=a.id WHERE a.id=$1 AND a.hospital_id=$2`, [id, actor.hospitalId]);
  if (!a) notFound();
  // Full booking chain: walk back via rescheduled_from_id, and forward to later bookings.
  const chain = await db.query<{ id: string; appointment_no: string; status: string; start_at: Date; room: string; cancel_reason: string | null; created_at: Date; depth: number }>(
    `WITH RECURSIVE back AS (
       SELECT id, rescheduled_from_id, 0 depth FROM appointments WHERE id=$1
       UNION ALL SELECT x.id, x.rescheduled_from_id, b.depth-1 FROM appointments x JOIN back b ON x.id=b.rescheduled_from_id),
     fwd AS (
       SELECT id, 0 depth FROM appointments WHERE id=$1
       UNION ALL SELECT x.id, f.depth+1 FROM appointments x JOIN fwd f ON x.rescheduled_from_id=f.id)
     SELECT a.id, a.appointment_no, a.status, a.start_at, r.code room, a.cancel_reason, a.created_at, c.depth
     FROM (SELECT id, depth FROM back UNION SELECT id, depth FROM fwd) c JOIN appointments a ON a.id=c.id JOIN rooms r ON r.id=a.room_id ORDER BY c.depth`, [id]);
  const ids = chain.map((c) => c.id);
  const audit = await db.query<{ id: number; action: string; summary: string; user_name: string | null; created_at: Date; details: { overrideReason?: string; reason?: string } | null }>(
    `SELECT id, action, summary, user_name, created_at, details FROM audit_logs WHERE entity_type='appointment' AND entity_id = ANY($1::text[]) ORDER BY created_at DESC`, [ids]);
  const checkin = await db.one<{ checked_in_at: Date; minutes_late: number; identity_verified: boolean; safety_screening_complete: boolean; notes: string | null }>(
    "SELECT * FROM patient_checkins WHERE appointment_id=$1", [id]);
  const next = (APPOINTMENT_FLOW as Record<string, readonly string[]>)[a.status] ?? [];
  const isToday = localDateStr(a.start_at) === localDateStr();
  const canMove = can(actor, "schedule.write") && next.includes("RESCHEDULED");
  const opts = canMove ? await bookingOptions(actor, a.modality_id) : null;

  return (
    <div>
      <PageHeader title={`Appointment ${a.appointment_no}`}
        subtitle={<>{fmtDateTime(a.start_at)}–{fmtTime(a.end_at)} · {a.room} · <Link href={`/ma/patients/${a.patient_id}`} className="text-brand hover:underline">{a.patient} ({a.mrn})</Link></>}
        crumbs={[{ href: "/ma", label: "Medical administration" }, { href: "/ma/schedule", label: "Schedule" }, { label: a.appointment_no }]}
        actions={<><PriorityBadge priority={a.priority} /><StatusBadge status={a.status} /></>} />
      {a.needs_review && (
        <div className="mb-3"><Alert tone="crit" title="Needs review">
          {a.review_note ?? "This booking was flagged."}
          {can(actor, "schedule.write") && <div className="mt-2"><ActionButton action={clearReviewAction.bind(null, a.id)} reasonLabel="How was this resolved?">Mark resolved</ActionButton></div>}
        </Alert></div>
      )}
      {a.override_reason && <div className="mb-3"><Alert tone="warn" title="Booked with an override">{a.override_reason} — {a.overrider ?? "—"}</Alert></div>}
      {a.allergies && a.allergies !== "None known" && <div className="mb-3"><Alert tone="crit" title="Allergy">{a.allergies}</Alert></div>}
      {a.safety_info && <div className="mb-3"><Alert tone="warn" title="Safety">{a.safety_info}</Alert></div>}

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Card title="Booking">
            <KeyValues cols={3} items={[
              ["Exam", a.procedure], ["Order", <Link key="o" className="text-brand hover:underline" href={`/ma/orders/${a.order_id}`}>{a.order_no}</Link>],
              ["Room / equipment", `${a.room}${a.equipment ? ` · ${a.equipment}` : ""}`], ["Radiologist", a.radiologist ?? "Not assigned"], ["Technician", a.technician ?? "Not assigned"],
              ["Preparation", a.requires_prep ? <span key="p">{a.prep_confirmed ? <Badge tone="ok">Confirmed</Badge> : <Badge tone="warn">Not confirmed</Badge>} <span className="text-xs text-muted">{a.prep_instructions}</span></span> : "None required"],
              ["Prep note", a.prep_note ?? "—"], ["Booked", `${fmtDateTime(a.created_at)} by ${a.creator ?? "—"}`],
              ["Actual", a.actual_start_at ? `${fmtTime(a.actual_start_at)}–${fmtTime(a.actual_end_at)}` : "—"],
              ["Check-in", checkin ? `${fmtTime(checkin.checked_in_at)}${checkin.minutes_late ? ` (${checkin.minutes_late} min late)` : ""} · ID ${checkin.identity_verified ? "verified" : "NOT verified"} · screening ${checkin.safety_screening_complete ? "done" : "pending"}` : "—"],
              ["Study", a.study_id ? <Link key="s" className="text-brand hover:underline" href={`/radiology/studies/${a.study_id}`}>{a.accession_no} ({label(a.images_status)} images)</Link> : "—"],
              ["Cancellation / reschedule note", a.cancel_reason ?? "—"],
            ]} />
          </Card>
          {canMove && opts && (
            <Card title="Reschedule">
              <BookingPanel mode="reschedule" appointmentId={a.id} procedureId={a.procedure_id} patientId={a.patient_id} priority={a.priority} modality={a.modality_id}
                requiresPrep={a.requires_prep} defaultDate={localDateStr(a.start_at) < localDateStr() ? localDateStr() : localDateStr(a.start_at)}
                rooms={opts.rooms} rads={opts.rads} techs={opts.techs} canOverride={can(actor, "schedule.override")}
                initial={{ roomId: a.room_id, equipmentId: a.equipment_id, radiologistId: a.radiologist_id, technicianId: a.technician_id }}
                suggest={suggestSlotsAction} preview={previewConflictsAction} submit={rescheduleAction} successHref="/ma/appointments/" />
            </Card>
          )}
          <Card title="Booking history" bodyClass="p-0">
            <Table><thead><tr><Th>Booking</Th><Th>Slot</Th><Th>Room</Th><Th>Status</Th><Th>Note</Th></tr></thead>
              <tbody>{chain.map((c) => (
                <tr key={c.id} className={c.id === a.id ? "bg-brand-soft/50" : ""}>
                  <Td>{c.id === a.id ? <strong>{c.appointment_no} (this)</strong> : <Link className="text-brand hover:underline" href={`/ma/appointments/${c.id}`}>{c.appointment_no}</Link>}</Td>
                  <Td>{fmtDateTime(c.start_at)}</Td><Td>{c.room}</Td><Td><StatusBadge status={c.status} /></Td><Td className="text-muted">{c.cancel_reason ?? "—"}</Td>
                </tr>))}</tbody></Table>
          </Card>
          <Card title="Audit trail" bodyClass="p-0">
            <ul className="divide-y divide-line text-sm">
              {audit.map((h) => (
                <li key={h.id} className="px-4 py-2">
                  <div>{h.summary}</div>
                  {(h.details?.overrideReason || h.details?.reason) && <div className="text-xs text-warn">Reason: {h.details.overrideReason ?? h.details.reason}</div>}
                  <div className="text-xs text-muted">{fmtDateTime(h.created_at)} · {h.user_name ?? "System"} · <code>{h.action}</code></div>
                </li>))}
              {audit.length === 0 && <li className="px-4 py-3 text-muted">No recorded changes (seeded booking).</li>}
            </ul>
          </Card>
        </div>
        <div className="space-y-4">
          <Card title="Next step">
            <ApptActions actor={actor} a={{ ...a, is_today: isToday }} />
            {!isToday && next.includes("CHECKED_IN") && <p className="mt-2 text-xs text-muted">Check-in opens on {localDateStr(a.start_at)}.</p>}
          </Card>
          {can(actor, "checkin.write") && next.includes("CHECKED_IN") && isToday && (
            <Card title="Check in">
              <ActionForm action={checkInAction.bind(null, a.id)} submitLabel="Check in">
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="identityVerified" defaultChecked={false} />Identity verified (two identifiers){a.is_temporary && <Badge tone="warn">Temporary ID</Badge>}</label>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="safetyScreening" />Safety screening complete{a.modality_id === "MR" ? " (MRI checklist)" : ""}</label>
                <Field label="Notes"><input name="notes" className={inputCls} /></Field>
              </ActionForm>
            </Card>
          )}
          {can(actor, "schedule.write") && (
            <Card title="Manage">
              <div className="flex flex-col items-start gap-2">
                {next.includes("ON_HOLD") && <ActionButton action={holdApptAction.bind(null, a.id)} reasonLabel="Hold reason (slot stays reserved)">Put on hold</ActionButton>}
                {a.status === "ON_HOLD" && <ActionButton variant="primary" action={releaseApptHoldAction.bind(null, a.id)}>Release hold</ActionButton>}
                {next.includes("CANCELLED") && <>
                  <ActionButton variant="danger" action={cancelApptAction.bind(null, a.id, "rebook")} reasonLabel="Reason — the order returns to the queue for rebooking">Cancel, keep order</ActionButton>
                  <ActionButton variant="danger" action={cancelApptAction.bind(null, a.id, "cancel")} reasonLabel="Reason — the order is cancelled as well">Cancel appointment and order</ActionButton>
                </>}
                {!next.length && <p className="text-sm text-muted">No changes possible in status “{label(a.status)}”.</p>}
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
