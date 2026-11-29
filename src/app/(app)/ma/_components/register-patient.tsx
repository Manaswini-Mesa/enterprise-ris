"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition } from "react";
import { Loader2, UserCheck } from "lucide-react";
import type { ActionResult } from "@/components/client";
import { btnCls, cx, Field, inputCls } from "@/components/ui";

type Candidate = { id: string; mrn: string; full_name: string; dob: string | null; phone: string | null; gender: string; reasons: string[] };

/** Registration form with the duplicate-warning flow: show candidates → open existing, or confirm "different patient" with a reason. */
export function RegisterPatientForm({ action }: { action: (fd: FormData) => Promise<ActionResult> }) {
  const ref = useRef<HTMLFormElement>(null);
  const router = useRouter();
  const [pending, start] = useTransition();
  const [res, setRes] = useState<ActionResult | null>(null);
  const [cands, setCands] = useState<Candidate[] | null>(null);
  const [reason, setReason] = useState("");

  const submit = (confirm: boolean) => {
    if (!ref.current) return;
    const fd = new FormData(ref.current);
    if (confirm) { fd.set("confirmNotDuplicate", "true"); fd.set("duplicateReason", reason); }
    start(async () => {
      const r = await action(fd);
      setRes(r);
      if (r.ok) {
        setCands(null); setReason("");
        const id = (r.data as { id: string }).id;
        router.push(`/ma/patients/${id}`);
      } else if (r.code === "POSSIBLE_DUPLICATE") setCands((r.data as Candidate[]) ?? []);
      else setCands(null);
    });
  };

  return (
    <form ref={ref} className="space-y-3" onSubmit={(e) => { e.preventDefault(); submit(false); }} onChange={() => cands && setCands(null)}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Full name" required><input name="fullName" className={inputCls} required minLength={2} autoComplete="off" /></Field>
        <Field label="Date of birth"><input type="date" name="dob" className={inputCls} /></Field>
        <Field label="Gender" required>
          <select name="gender" className={inputCls} required defaultValue="">
            <option value="" disabled>Choose…</option><option value="female">Female</option><option value="male">Male</option>
            <option value="other">Other</option><option value="unknown">Unknown</option>
          </select>
        </Field>
        <Field label="Phone"><input name="phone" className={inputCls} inputMode="tel" /></Field>
        <Field label="Email"><input type="email" name="email" className={inputCls} /></Field>
        <Field label="Patient type">
          <select name="patientType" className={inputCls} defaultValue="OP"><option value="OP">Outpatient</option><option value="IP">Inpatient</option><option value="EMERGENCY">Emergency</option></select>
        </Field>
        <Field label="Referring doctor"><input name="referringDoctor" className={inputCls} /></Field>
        <Field label="Referring department"><input name="referringDepartment" className={inputCls} /></Field>
        <Field label="Address" className="sm:col-span-2"><input name="address" className={inputCls} /></Field>
        <Field label="Allergies"><input name="allergies" className={inputCls} placeholder="e.g. Iodinated contrast" /></Field>
        <Field label="Safety information"><input name="safetyInfo" className={inputCls} placeholder="e.g. Pacemaker, pregnancy" /></Field>
        <Field label="Clinical history" className="sm:col-span-2 lg:col-span-4"><textarea name="clinicalHistory" rows={2} className={inputCls} /></Field>
      </div>
      {res && !res.ok && res.code !== "POSSIBLE_DUPLICATE" && (
        <div role="alert" className="rounded-md bg-crit-soft px-3 py-2 text-sm text-crit ring-1 ring-inset ring-crit/25">{res.error}</div>
      )}
      {cands && (
        <div className="space-y-2 rounded-md border border-warn-fill/40 bg-warn-soft p-3" role="alert">
          <div className="text-sm font-semibold text-warn">Possible duplicate: {res?.error}</div>
          <ul className="divide-y divide-line rounded-md border border-line bg-surface">
            {cands.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                <div>
                  <div className="font-medium text-navy">{c.full_name} <span className="text-muted">· {c.mrn}</span></div>
                  <div className="text-xs text-muted">DOB {c.dob ?? "—"} · {c.gender} · {c.phone ?? "no phone"} — {c.reasons.join("; ")}</div>
                </div>
                <Link href={`/ma/patients/${c.id}`} className={btnCls.secondary}><UserCheck className="h-4 w-4" aria-hidden />Open existing record</Link>
              </li>
            ))}
          </ul>
          <label className="block text-xs font-medium">This is a different patient — reason (mandatory, audited)
            <textarea className={cx(inputCls, "mt-1")} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Verified different parents' names and address on ID card" />
          </label>
          <button type="button" className={btnCls.danger} disabled={pending || reason.trim().length < 10} onClick={() => submit(true)}>Register as a different patient</button>
        </div>
      )}
      <button type="submit" disabled={pending} className={btnCls.primary}>{pending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}Register patient</button>
    </form>
  );
}

/** Type-to-filter patient selector (submits `patientId`). */
export function PatientPicker({ patients, name = "patientId", defaultId }: { patients: { id: string; mrn: string; full_name: string; dob: string | null }[]; name?: string; defaultId?: string }) {
  const [q, setQ] = useState("");
  const [id, setId] = useState(defaultId ?? "");
  const list = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (n ? patients.filter((p) => `${p.full_name} ${p.mrn}`.toLowerCase().includes(n)) : patients).slice(0, 50);
  }, [q, patients]);
  const sel = patients.find((p) => p.id === id);
  return (
    <div className="space-y-1">
      <input type="hidden" name={name} value={id} />
      <input className={inputCls} placeholder="Search name or MRN…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search patient" />
      <select className={inputCls} size={Math.min(6, Math.max(2, list.length))} value={id} onChange={(e) => setId(e.target.value)} aria-label="Patient" required>
        {list.map((p) => <option key={p.id} value={p.id}>{p.full_name} · {p.mrn}{p.dob ? ` · ${p.dob}` : ""}</option>)}
      </select>
      {sel ? <p className="text-xs text-muted">Selected: {sel.full_name} ({sel.mrn})</p> : <p className="text-xs text-warn">No patient selected</p>}
    </div>
  );
}
