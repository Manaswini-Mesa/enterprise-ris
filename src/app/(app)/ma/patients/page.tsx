import Link from "next/link";
import { ActionForm, DataTable, FilterBar } from "@/components/client";
import { Badge, Card, Field, inputCls, PageHeader, StatusBadge } from "@/components/ui";
import { ageFromDob, fmtDate, fmtDateTime } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { searchPatients } from "@/server/ma/patients";
import { emergencyPatientAction, registerPatientAction } from "../actions";
import { RegisterPatientForm } from "../_components/register-patient";

export default async function PatientsPage({ searchParams }: { searchParams: Promise<{ q?: string; type?: string; temp?: string; merged?: string; register?: string }> }) {
  const actor = await requireActor("patient.read");
  const sp = await searchParams;
  const list = await searchPatients(actor, sp.q ?? "", { includeMerged: sp.merged === "1", temporaryOnly: sp.temp === "1" });
  const rows = list.filter((p) => !sp.type || p.patient_type === sp.type);
  const canWrite = can(actor, "patient.write");

  return (
    <div>
      <PageHeader title="Patients" subtitle="Search by name, MRN or phone. Registration checks for possible duplicates first."
        crumbs={[{ href: "/ma", label: "Medical administration" }, { label: "Patients" }]} />
      {canWrite && (
        <div className="mb-4 grid gap-4 xl:grid-cols-3">
          <details className="xl:col-span-2" open={sp.register === "1"}>
            <summary className="cursor-pointer rounded-lg border border-line bg-surface px-4 py-2.5 text-sm font-semibold text-navy">Register patient</summary>
            <Card className="mt-2"><RegisterPatientForm action={registerPatientAction} /></Card>
          </details>
          <details>
            <summary className="cursor-pointer rounded-lg border border-line bg-surface px-4 py-2.5 text-sm font-semibold text-navy">Emergency: unknown patient</summary>
            <Card className="mt-2">
              <ActionForm action={emergencyPatientAction} submitLabel="Issue temporary identity" resetOnSuccess
                onSuccessHref={(d) => `/ma/patients/${(d as { id: string }).id}`}>
                <p className="text-xs text-muted">Creates “Unknown &lt;gender&gt; EMG-xxxx” flagged temporary. Reconcile or merge once identity is known.</p>
                <Field label="Apparent gender" required>
                  <select name="gender" className={inputCls} defaultValue="unknown"><option value="male">Male</option><option value="female">Female</option><option value="unknown">Unknown</option></select>
                </Field>
                <Field label="Approximate age"><input type="number" name="approxAge" min={0} max={120} className={inputCls} /></Field>
                <Field label="Circumstances"><textarea name="notes" rows={2} className={inputCls} placeholder="e.g. RTA, brought by ambulance, unconscious" /></Field>
              </ActionForm>
            </Card>
          </details>
        </div>
      )}
      <FilterBar filters={[
        { name: "q", label: "Name / MRN / phone", type: "text" },
        { name: "type", label: "Type", type: "select", options: [{ value: "OP", label: "Outpatient" }, { value: "IP", label: "Inpatient" }, { value: "EMERGENCY", label: "Emergency" }] },
        { name: "temp", label: "Identity", type: "select", options: [{ value: "1", label: "Temporary only" }] },
        { name: "merged", label: "Merged records", type: "select", options: [{ value: "1", label: "Include merged" }] },
      ]} />
      <DataTable exportName="patients" searchPlaceholder="Filter these results…" empty="No patients match. Check the spelling or register a new patient."
        columns={[{ key: "mrn", label: "MRN" }, { key: "name", label: "Name" }, { key: "dob", label: "DOB / age" }, { key: "phone", label: "Phone" },
          { key: "type", label: "Type" }, { key: "orders", label: "Orders", align: "right" }, { key: "next", label: "Next appointment" }, { key: "created", label: "Registered" }]}
        rows={rows.map((p) => ({
          id: p.id, href: `/ma/patients/${p.id}`,
          values: { mrn: p.mrn, name: p.full_name, dob: p.dob ?? "", phone: p.phone ?? "", type: p.patient_type, orders: p.orders, next: p.next_appt ? new Date(p.next_appt).toISOString() : "", created: new Date(p.created_at).toISOString() },
          cells: {
            mrn: <span className="tabular">{p.mrn}</span>,
            name: <div><Link href={`/ma/patients/${p.id}`} className="font-medium text-navy hover:underline">{p.full_name}</Link>
              <div className="flex gap-1">{p.is_temporary && <Badge tone="warn">Temporary ID</Badge>}{p.status !== "active" && <StatusBadge status={p.status} />}</div></div>,
            dob: p.dob ? <>{fmtDate(p.dob)} <span className="text-xs text-muted">({ageFromDob(p.dob)} y, {p.gender})</span></> : <span className="text-muted">Unknown · {p.gender}</span>,
            phone: p.phone, type: p.patient_type, orders: p.orders,
            next: p.next_appt ? fmtDateTime(p.next_appt) : null, created: fmtDate(p.created_at),
          },
        }))} />
    </div>
  );
}
