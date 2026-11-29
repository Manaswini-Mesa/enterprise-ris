import Link from "next/link";
import { ActionForm, DataTable, FilterBar } from "@/components/client";
import { Card, Field, inputCls, PageHeader, PriorityBadge, StatusBadge } from "@/components/ui";
import { addDaysStr, fmtDateTime, localDateStr } from "@/lib/time";
import { ORDER_FLOW, label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { listOrders } from "@/server/ma/orders";
import { searchPatients } from "@/server/ma/patients";
import { createOrderAction } from "../actions";
import { PatientPicker } from "../_components/register-patient";

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ status?: string; priority?: string; modality?: string; q?: string; new?: string; patient?: string }> }) {
  const actor = await requireActor("order.read");
  const sp = await searchParams;
  const orders = await listOrders(actor, sp);
  const canCreate = can(actor, "order.write");
  const [patients, procs, mods] = canCreate ? [
    await searchPatients(actor, "", { limit: 1000 }),
    await db.query<{ id: string; code: string; name: string; modality_id: string; requires_prep: boolean; requires_contrast: boolean }>(
      "SELECT id, code, name, modality_id, requires_prep, requires_contrast FROM procedures WHERE hospital_id=$1 AND is_active ORDER BY modality_id, name", [actor.hospitalId]),
    await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id"),
  ] : [[], [], await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id")];

  return (
    <div>
      <PageHeader title="Imaging orders" subtitle="Validate, schedule and track investigation requests."
        crumbs={[{ href: "/ma", label: "Medical administration" }, { label: "Orders" }]} />
      {canCreate && (
        <details open={sp.new === "1"} className="mb-4">
          <summary className="cursor-pointer rounded-lg border border-line bg-surface px-4 py-2.5 text-sm font-semibold text-navy">Create order</summary>
          <Card className="mt-2">
            <ActionForm action={createOrderAction} submitLabel="Create order" onSuccessHref={(id) => `/ma/orders/${id}`}>
              <div className="grid gap-3 lg:grid-cols-3">
                <Field label="Patient" required hint={<Link href="/ma/patients?register=1" className="text-brand underline">Not registered? Register first</Link>}>
                  <PatientPicker patients={patients} defaultId={sp.patient} />
                </Field>
                <div className="grid gap-3 sm:grid-cols-2 lg:col-span-2">
                  <Field label="Procedure" required>
                    <select name="procedureId" className={inputCls} required defaultValue="">
                      <option value="" disabled>Choose…</option>
                      {mods.map((m) => (
                        <optgroup key={m.id} label={m.name}>
                          {procs.filter((p) => p.modality_id === m.id).map((p) => <option key={p.id} value={p.id}>{p.name}{p.requires_prep ? " · prep" : ""}{p.requires_contrast ? " · contrast" : ""}</option>)}
                        </optgroup>
                      ))}
                    </select>
                  </Field>
                  <Field label="Priority" required>
                    <select name="priority" className={inputCls} defaultValue="ROUTINE"><option value="ROUTINE">Routine</option><option value="URGENT">Urgent</option><option value="EMERGENCY">Emergency</option></select>
                  </Field>
                  <Field label="Referring doctor" required><input name="referringDoctor" className={inputCls} required /></Field>
                  <Field label="Laterality">
                    <select name="laterality" className={inputCls} defaultValue="NA"><option value="NA">Not applicable</option><option value="LEFT">Left</option><option value="RIGHT">Right</option><option value="BILATERAL">Bilateral</option></select>
                  </Field>
                  <Field label="Clinical indication" required className="sm:col-span-2"><textarea name="clinicalIndication" rows={2} className={inputCls} required minLength={5} /></Field>
                  <Field label="Requested completion"><input type="date" name="requestedCompletionDate" min={localDateStr()} defaultValue={addDaysStr(localDateStr(), 7)} className={inputCls} /></Field>
                  <Field label="Clinical notes"><input name="clinicalNotes" className={inputCls} /></Field>
                  <label className="flex items-center gap-2 text-xs sm:col-span-2"><input type="checkbox" name="saveAsDraft" />Save as draft (status “New”) instead of submitting for validation</label>
                </div>
              </div>
            </ActionForm>
          </Card>
        </details>
      )}
      <FilterBar filters={[
        { name: "status", label: "Status", type: "select", options: [{ value: "UNSCHEDULED", label: "Not yet scheduled" }, ...Object.keys(ORDER_FLOW).map((s) => ({ value: s, label: label(s) }))] },
        { name: "priority", label: "Priority", type: "select", options: ["ROUTINE", "URGENT", "EMERGENCY"].map((p) => ({ value: p, label: label(p) })) },
        { name: "modality", label: "Modality", type: "select", options: mods.map((m) => ({ value: m.id, label: m.name })) },
        { name: "q", label: "Order / patient", type: "text" },
      ]} />
      <DataTable exportName="orders" empty="No orders match these filters."
        columns={[{ key: "no", label: "Order" }, { key: "patient", label: "Patient" }, { key: "exam", label: "Exam" }, { key: "priority", label: "Priority" },
          { key: "status", label: "Status" }, { key: "appt", label: "Appointment" }, { key: "created", label: "Created" }]}
        rows={orders.map((o) => ({
          id: o.id, href: `/ma/orders/${o.id}`, tone: o.priority === "EMERGENCY" && !["COMPLETED", "CANCELLED"].includes(o.status) ? "crit" : undefined,
          values: { no: o.order_no, patient: `${o.patient} ${o.mrn}`, exam: o.procedure, priority: o.priority, status: o.status, appt: o.next_appt ? new Date(o.next_appt).toISOString() : "", created: new Date(o.created_at).toISOString() },
          cells: {
            no: <Link href={`/ma/orders/${o.id}`} className="font-medium text-brand hover:underline">{o.order_no}</Link>,
            patient: <div>{o.patient}<div className="text-xs text-muted">{o.mrn}</div></div>,
            exam: <div>{o.procedure}<div className="text-xs text-muted">{o.modality_id} · {o.referring_doctor}</div></div>,
            priority: <PriorityBadge priority={o.priority} />, status: <StatusBadge status={o.status} />,
            appt: o.appt_id ? <Link className="text-brand hover:underline" href={`/ma/appointments/${o.appt_id}`}>{fmtDateTime(o.next_appt)}</Link> : null,
            created: fmtDateTime(o.created_at),
          },
        }))} />
    </div>
  );
}
