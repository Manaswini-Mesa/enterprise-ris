import "server-only";
import { localDateStr } from "@/lib/time";
import { tx, type Queryable } from "../db";
import { AppError, assertPerm, audit, forbidden, invalid, nextNo, notFound, notify, type Actor } from "../core";
import { diff, optStr, reqStr } from "./common";

/** Run queries one after another on a single transaction connection. */
async function inSequence<const T extends readonly (() => Promise<unknown>)[]>(fns: T): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const out: unknown[] = [];
  for (const f of fns) out.push(await f());
  return out as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

/** Patient registration, duplicate detection, demographics, history, emergency identities and merges. */

export type PatientInput = {
  fullName: string;
  dob?: string | null;
  gender: string;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  referringDoctor?: string | null;
  referringDepartment?: string | null;
  patientType?: string | null;
  clinicalHistory?: string | null;
  allergies?: string | null;
  safetyInfo?: string | null;
};

export type DuplicateCandidate = {
  id: string; mrn: string; full_name: string; dob: string | null; phone: string | null; gender: string; reasons: string[];
};

const GENDERS = ["male", "female", "other", "unknown"];
const TYPES = ["OP", "IP", "EMERGENCY"];

export const normName = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z\s]/g, "").replace(/\s+/g, " ").trim();
export const normPhone = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "").slice(-10);

/** Dice coefficient on character bigrams (trigram-like similarity without the pg_trgm extension). */
export function nameSimilarity(a: string, b: string) {
  const grams = (s: string) => {
    const x = ` ${normName(s)} `;
    const m = new Map<string, number>();
    for (let i = 0; i < x.length - 1; i++) m.set(x.slice(i, i + 2), (m.get(x.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const A = grams(a), B = grams(b);
  let inter = 0, total = 0;
  for (const [g, n] of A) { inter += Math.min(n, B.get(g) ?? 0); total += n; }
  for (const n of B.values()) total += n;
  return total ? (2 * inter) / total : 0;
}

function validate(input: PatientInput, partial = false) {
  const out: Record<string, unknown> = {};
  if (!partial || input.fullName !== undefined) {
    const n = reqStr(input.fullName, "Full name", 2);
    if (n.length > 120) throw invalid("Full name is too long.");
    out.full_name = n.replace(/\s+/g, " ");
  }
  if (!partial || input.gender !== undefined) {
    if (!GENDERS.includes(String(input.gender))) throw invalid("Choose a gender (male, female, other or unknown).");
    out.gender = input.gender;
  }
  if (!partial || input.dob !== undefined) {
    const dob = optStr(input.dob);
    if (dob) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(new Date(dob).getTime())) throw invalid("Date of birth must be a valid date (YYYY-MM-DD).");
      if (dob > localDateStr()) throw invalid("Date of birth cannot be in the future.");
      if (dob < "1900-01-01") throw invalid("Date of birth is implausibly early; check the year.");
    }
    out.dob = dob;
  }
  if (!partial || input.phone !== undefined) {
    const ph = optStr(input.phone);
    if (ph && !/^\+?[\d\s()-]{7,20}$/.test(ph)) throw invalid("Phone number may contain digits, spaces, +, - and brackets only (7–20 characters).");
    out.phone = ph;
  }
  if (!partial || input.email !== undefined) {
    const em = optStr(input.email);
    if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) throw invalid("Email address is not valid.");
    out.email = em;
  }
  if (!partial || input.patientType !== undefined) {
    const t = optStr(input.patientType) ?? "OP";
    if (!TYPES.includes(t)) throw invalid("Patient type must be OP, IP or EMERGENCY.");
    out.patient_type = t;
  }
  const map: [keyof PatientInput, string][] = [
    ["address", "address"], ["referringDoctor", "referring_doctor"], ["referringDepartment", "referring_department"],
    ["clinicalHistory", "clinical_history"], ["allergies", "allergies"], ["safetyInfo", "safety_info"],
  ];
  for (const [k, col] of map) if (!partial || input[k] !== undefined) out[col] = optStr(input[k]);
  return out;
}

/** Candidates that may be the same person: same name+DOB, same phone, or similar name + same DOB. */
export async function findDuplicates(
  c: Queryable, hospitalId: string, p: { fullName: string; dob?: string | null; phone?: string | null; excludeId?: string },
): Promise<DuplicateCandidate[]> {
  const name = normName(p.fullName);
  const phone = normPhone(p.phone);
  const dob = optStr(p.dob);
  const rows = await c.query<Omit<DuplicateCandidate, "reasons">>(
    `SELECT id, mrn, full_name, dob, phone, gender FROM patients
     WHERE hospital_id=$1 AND status='active' AND id <> coalesce($4::uuid, '00000000-0000-0000-0000-000000000000')
       AND (($2::date IS NOT NULL AND dob=$2::date)
         OR ($3 <> '' AND right(regexp_replace(coalesce(phone,''), '\\D', '', 'g'), 10) = $3)
         OR lower(full_name) LIKE $5)
     LIMIT 200`,
    [hospitalId, dob, phone.length >= 7 ? phone : "", p.excludeId ?? null, `${name.slice(0, 4)}%`]);
  const out: DuplicateCandidate[] = [];
  for (const r of rows) {
    const reasons: string[] = [];
    const rn = normName(r.full_name);
    const sameDob = !!dob && r.dob === dob;
    if (rn === name && sameDob) reasons.push("Same name and date of birth");
    else if (sameDob) {
      const sim = nameSimilarity(rn, name);
      const [f1, ...l1] = rn.split(" "), [f2, ...l2] = name.split(" ");
      const prefix = f1.slice(0, 3) === f2.slice(0, 3) && (l1.at(-1) ?? "").slice(0, 3) === (l2.at(-1) ?? "").slice(0, 3);
      if (sim >= 0.6 || prefix) reasons.push(`Similar name (${Math.round(sim * 100)}% match) with the same date of birth`);
    }
    if (phone.length >= 7 && normPhone(r.phone) === phone) reasons.push("Same phone number");
    if (reasons.length) out.push({ ...r, reasons });
  }
  return out;
}

/** Register a patient. Throws POSSIBLE_DUPLICATE (with candidates) unless confirmed as different with a reason. */
export async function registerPatient(
  actor: Actor, input: PatientInput & { confirmNotDuplicate?: boolean; duplicateReason?: string | null },
) {
  assertPerm(actor, "patient.write");
  const v = validate(input);
  return tx(async (c) => {
    const cands = await findDuplicates(c, actor.hospitalId, { fullName: String(v.full_name), dob: v.dob as string | null, phone: v.phone as string | null });
    if (cands.length && !input.confirmNotDuplicate) {
      const err = new AppError("POSSIBLE_DUPLICATE",
        `${cands.length} existing patient${cands.length > 1 ? "s look" : " looks"} like this person. Open the existing record, or confirm this is a different patient with a reason.`, 409);
      (err as AppError & { candidates?: DuplicateCandidate[] }).candidates = cands;
      throw err;
    }
    if (cands.length) reqStr(input.duplicateReason, "Reason this is a different patient", 10);
    const mrn = await nextNo(c, "MRN");
    const keys = Object.keys(v);
    const row = await c.one<{ id: string }>(
      `INSERT INTO patients (hospital_id, mrn, created_by, ${keys.join(",")}) VALUES ($1,$2,$3,${keys.map((_, i) => `$${i + 4}`).join(",")}) RETURNING id`,
      [actor.hospitalId, mrn, actor.userId || null, ...keys.map((k) => v[k])]);
    await audit(c, actor, "patient.register", "patient", row!.id, `Registered ${v.full_name} (${mrn})`, { fields: v });
    if (cands.length) {
      await audit(c, actor, "patient.duplicate_override", "patient", row!.id,
        `Duplicate warning overridden for ${mrn}: ${cands.length} candidate(s)`,
        { reason: input.duplicateReason, candidates: cands.map((x) => ({ id: x.id, mrn: x.mrn, reasons: x.reasons })) });
    }
    return { id: row!.id, mrn, duplicateOverridden: cands.length > 0 };
  });
}

/** Emergency temporary identity: "Unknown <gender> EMG-xxxx", flagged temporary for later reconciliation. */
export async function registerEmergencyPatient(actor: Actor, input: { gender: string; notes?: string | null; approxAge?: number | null }) {
  assertPerm(actor, "patient.write");
  if (!GENDERS.includes(input.gender)) throw invalid("Choose the apparent gender (or unknown).");
  return tx(async (c) => {
    const seq = (await nextNo(c, "EMG")).slice(-4);
    const g = input.gender === "unknown" ? "Unknown" : input.gender[0].toUpperCase() + input.gender.slice(1);
    const name = `Unknown ${g === "Unknown" ? "Person" : g} EMG-${seq}`;
    const mrn = await nextNo(c, "MRN");
    const history = [optStr(input.notes), input.approxAge ? `Approximate age ${input.approxAge}` : null].filter(Boolean).join(". ") || null;
    const row = await c.one<{ id: string }>(
      `INSERT INTO patients (hospital_id, mrn, full_name, gender, patient_type, is_temporary, clinical_history, created_by)
       VALUES ($1,$2,$3,$4,'EMERGENCY',true,$5,$6) RETURNING id`,
      [actor.hospitalId, mrn, name, input.gender, history, actor.userId || null]);
    await audit(c, actor, "patient.emergency_identity", "patient", row!.id, `Temporary emergency identity ${name} (${mrn}) issued`, { notes: history });
    await notify(c, {
      hospitalId: actor.hospitalId, roleId: "MA", category: "patients", priority: "high", title: `Temporary identity ${name} issued`,
      body: "Reconcile with the real patient record once identity is established.", link: `/ma/patients/${row!.id}`,
      entityType: "patient", entityId: row!.id,
    });
    return { id: row!.id, mrn, name };
  });
}

export async function updatePatient(actor: Actor, id: string, patch: Partial<PatientInput>) {
  assertPerm(actor, "patient.write");
  const v = validate(patch as PatientInput, true);
  return tx(async (c) => {
    const before = await c.one<Record<string, unknown> & { status: string; mrn: string }>(
      "SELECT * FROM patients WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
    if (!before) throw notFound("Patient");
    if (before.status !== "active") throw invalid(`This record is ${before.status}; edit the surviving record instead.`);
    const changes = diff(before, v);
    if (!Object.keys(changes).length) return { id, changed: 0 };
    const keys = Object.keys(changes);
    await c.query(`UPDATE patients SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(", ")}, updated_at=now() WHERE id=$1`,
      [id, ...keys.map((k) => v[k])]);
    await audit(c, actor, "patient.update", "patient", id, `Demographics updated for ${before.mrn} (${keys.join(", ")})`, { changes });
    return { id, changed: keys.length };
  });
}

/** Resolve a temporary identity by entering the real demographics (when no prior record exists). */
export async function reconcileTemporary(actor: Actor, id: string, input: PatientInput & { confirmNotDuplicate?: boolean; reason?: string | null }) {
  assertPerm(actor, "patient.write");
  const v = validate(input);
  const reason = reqStr(input.reason, "Reconciliation note (how identity was established)", 10);
  return tx(async (c) => {
    const before = await c.one<Record<string, unknown> & { is_temporary: boolean; mrn: string; status: string }>(
      "SELECT * FROM patients WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [id, actor.hospitalId]);
    if (!before) throw notFound("Patient");
    if (!before.is_temporary || before.status !== "active") throw invalid("Only an active temporary identity can be reconciled.");
    const cands = await findDuplicates(c, actor.hospitalId, { fullName: String(v.full_name), dob: v.dob as string | null, phone: v.phone as string | null, excludeId: id });
    if (cands.length && !input.confirmNotDuplicate) {
      const err = new AppError("POSSIBLE_DUPLICATE",
        "This person may already be registered. Request a merge of the temporary identity into the existing record instead, or confirm this is a different patient.", 409);
      (err as AppError & { candidates?: DuplicateCandidate[] }).candidates = cands;
      throw err;
    }
    const keys = Object.keys(v);
    await c.query(`UPDATE patients SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(", ")}, is_temporary=false, updated_at=now() WHERE id=$1`,
      [id, ...keys.map((k) => v[k])]);
    await audit(c, actor, "patient.reconcile", "patient", id, `Temporary identity ${before.mrn} reconciled as ${v.full_name}`,
      { reason, changes: diff(before, v), duplicateCandidates: cands.map((x) => x.mrn) });
    return { id };
  });
}

export async function searchPatients(actor: Actor, q: string, opts: { includeMerged?: boolean; limit?: number; temporaryOnly?: boolean } = {}) {
  assertPerm(actor, "patient.read");
  const needle = q.trim().toLowerCase();
  const digits = needle.replace(/\D/g, "");
  return tx((c) => c.query<{
    id: string; mrn: string; full_name: string; dob: string | null; gender: string; phone: string | null; patient_type: string;
    is_temporary: boolean; status: string; created_at: Date; orders: number; next_appt: Date | null;
  }>(
    `SELECT p.id, p.mrn, p.full_name, p.dob, p.gender, p.phone, p.patient_type, p.is_temporary, p.status, p.created_at,
       (SELECT count(*)::int FROM radiology_orders o WHERE o.patient_id=p.id) orders,
       (SELECT min(a.start_at) FROM appointments a WHERE a.patient_id=p.id AND a.start_at > now() AND a.status IN ('BOOKED','CONFIRMED','REMINDER_SENT')) next_appt
     FROM patients p
     WHERE p.hospital_id=$1 ${opts.includeMerged ? "" : "AND p.status='active'"} ${opts.temporaryOnly ? "AND p.is_temporary" : ""}
       AND ($2 = '' OR lower(p.full_name) LIKE '%'||$2||'%' OR lower(p.mrn) LIKE '%'||$2||'%'
            OR ($3 <> '' AND regexp_replace(coalesce(p.phone,''), '\\D', '', 'g') LIKE '%'||$3||'%'))
     ORDER BY p.created_at DESC LIMIT $4`,
    [actor.hospitalId, needle, digits.length >= 4 ? digits : "", opts.limit ?? 500]));
}

export async function getPatient(actor: Actor, id: string) {
  assertPerm(actor, "patient.read");
  return tx(async (c) => {
    const p = await c.one<Record<string, unknown> & {
      id: string; mrn: string; full_name: string; dob: string | null; gender: string; phone: string | null; email: string | null; address: string | null;
      referring_doctor: string | null; referring_department: string | null; patient_type: string; clinical_history: string | null; allergies: string | null;
      safety_info: string | null; is_temporary: boolean; status: string; merged_into_id: string | null; created_at: Date; updated_at: Date;
    }>("SELECT * FROM patients WHERE id=$1 AND hospital_id=$2", [id, actor.hospitalId]);
    if (!p) throw notFound("Patient");
    const [orders, appointments, studies, merges, auditRows, identifiers, mergedFrom] = await inSequence([
      () => c.query<{ id: string; order_no: string; status: string; priority: string; procedure: string; modality_id: string; created_at: Date }>(
        `SELECT o.id, o.order_no, o.status, o.priority, pr.name procedure, pr.modality_id, o.created_at
         FROM radiology_orders o JOIN procedures pr ON pr.id=o.procedure_id WHERE o.patient_id=$1 ORDER BY o.created_at DESC`, [id]),
      () => c.query<{ id: string; appointment_no: string; status: string; start_at: Date; room: string; procedure: string }>(
        `SELECT a.id, a.appointment_no, a.status, a.start_at, r.name room, pr.name procedure
         FROM appointments a JOIN rooms r ON r.id=a.room_id JOIN procedures pr ON pr.id=a.procedure_id WHERE a.patient_id=$1 ORDER BY a.start_at DESC`, [id]),
      () => c.query<{ id: string; accession_no: string; status: string; modality_id: string; procedure: string; started_at: Date | null; report_id: string | null; report_no: string | null; report_status: string | null }>(
        `SELECT s.id, s.accession_no, s.status, s.modality_id, pr.name procedure, s.started_at, r.id report_id, r.report_no, r.status report_status
         FROM studies s JOIN procedures pr ON pr.id=s.procedure_id LEFT JOIN radiology_reports r ON r.study_id=s.id
         WHERE s.patient_id=$1 ORDER BY s.created_at DESC`, [id]),
      () => c.query<{ id: string; source_patient_id: string; target_patient_id: string; source_mrn: string; target_mrn: string; source_name: string; target_name: string;
        reason: string; status: string; requested_by: string | null; requester: string | null; decider: string | null; decision_note: string | null; created_at: Date; decided_at: Date | null }>(
        `SELECT m.*, s.mrn source_mrn, t.mrn target_mrn, s.full_name source_name, t.full_name target_name, u.full_name requester, d.full_name decider
         FROM patient_merge_requests m JOIN patients s ON s.id=m.source_patient_id JOIN patients t ON t.id=m.target_patient_id
         LEFT JOIN users u ON u.id=m.requested_by LEFT JOIN users d ON d.id=m.decided_by
         WHERE m.source_patient_id=$1 OR m.target_patient_id=$1 ORDER BY m.created_at DESC`, [id]),
      () => c.query<{ id: number; action: string; summary: string; user_name: string | null; created_at: Date; details: unknown }>(
        `SELECT id, action, summary, user_name, created_at, details FROM audit_logs
         WHERE hospital_id=$1 AND entity_type='patient' AND entity_id=$2 ORDER BY created_at DESC LIMIT 200`, [actor.hospitalId, id]),
      () => c.query<{ system: string; value: string }>("SELECT system, value FROM patient_identifiers WHERE patient_id=$1", [id]),
      () => c.query<{ id: string; mrn: string; full_name: string }>("SELECT id, mrn, full_name FROM patients WHERE merged_into_id=$1", [id]),
    ]);
    return { patient: p, orders, appointments, studies, merges, audit: auditRows, identifiers, mergedFrom };
  });
}

// ------------------------------------------------------------------ merges

export async function requestMerge(actor: Actor, sourceId: string, targetId: string, reason: string) {
  assertPerm(actor, "patient.merge.request");
  const why = reqStr(reason, "Merge reason", 10);
  if (sourceId === targetId) throw invalid("Choose two different patient records.");
  return tx(async (c) => {
    const ps = await c.query<{ id: string; mrn: string; status: string; full_name: string }>(
      "SELECT id, mrn, status, full_name FROM patients WHERE id = ANY($1::uuid[]) AND hospital_id=$2", [[sourceId, targetId], actor.hospitalId]);
    const s = ps.find((x) => x.id === sourceId), t = ps.find((x) => x.id === targetId);
    if (!s || !t) throw notFound("Patient");
    if (s.status !== "active" || t.status !== "active") throw invalid("Both records must be active to merge.");
    const open = await c.one(
      `SELECT 1 FROM patient_merge_requests WHERE status='requested' AND
       ((source_patient_id=$1 AND target_patient_id=$2) OR (source_patient_id=$2 AND target_patient_id=$1))`, [sourceId, targetId]);
    if (open) throw new AppError("DUPLICATE_REQUEST", "A merge request for these two records is already awaiting approval.", 409);
    const row = await c.one<{ id: string }>(
      `INSERT INTO patient_merge_requests (hospital_id, source_patient_id, target_patient_id, reason, requested_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`, [actor.hospitalId, sourceId, targetId, why, actor.userId || null]);
    await audit(c, actor, "patient.merge.request", "patient", sourceId, `Merge requested: ${s.mrn} → ${t.mrn}`, { requestId: row!.id, targetId, reason: why });
    await audit(c, actor, "patient.merge.request", "patient", targetId, `Merge requested: ${s.mrn} → ${t.mrn}`, { requestId: row!.id, sourceId, reason: why });
    await notify(c, {
      hospitalId: actor.hospitalId, roleId: "MA", category: "patients", priority: "normal", title: `Patient merge awaiting approval: ${s.mrn} → ${t.mrn}`,
      body: why, link: `/ma/patients/${targetId}`, entityType: "patient_merge", entityId: row!.id, dedupeKey: `merge-req:${row!.id}`,
    });
    return { id: row!.id };
  });
}

const REPOINT: [string, string][] = [
  ["radiology_orders", "patient_id"], ["appointments", "patient_id"], ["studies", "patient_id"], ["radiology_reports", "patient_id"],
  ["critical_findings", "patient_id"], ["incidents", "patient_id"], ["patient_identifiers", "patient_id"],
];

/** Approve: re-point every clinical record from source to target, mark source merged (never deleted). Four-eyes. */
export async function approveMerge(actor: Actor, requestId: string, note?: string | null) {
  assertPerm(actor, "patient.merge.approve");
  return tx(async (c) => {
    const m = await c.one<{ id: string; source_patient_id: string; target_patient_id: string; status: string; requested_by: string | null; reason: string }>(
      "SELECT * FROM patient_merge_requests WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [requestId, actor.hospitalId]);
    if (!m) throw notFound("Merge request");
    if (m.status !== "requested") throw new AppError("INVALID_TRANSITION", `This merge request was already ${m.status}.`, 409);
    if (m.requested_by && m.requested_by === actor.userId) {
      throw forbidden("A merge must be approved by a different person from the one who requested it (four-eyes rule).");
    }
    const ps = await c.query<{ id: string; mrn: string; status: string; full_name: string; is_temporary: boolean }>(
      "SELECT id, mrn, status, full_name, is_temporary FROM patients WHERE id = ANY($1::uuid[]) FOR UPDATE", [[m.source_patient_id, m.target_patient_id]]);
    const s = ps.find((x) => x.id === m.source_patient_id)!, t = ps.find((x) => x.id === m.target_patient_id)!;
    if (s.status !== "active" || t.status !== "active") throw invalid("One of the records is no longer active; reject this request.");
    const moved: Record<string, number> = {};
    for (const [table, col] of REPOINT) {
      const r = await c.query<{ id: string }>(`UPDATE ${table} SET ${col}=$2 WHERE ${col}=$1 RETURNING id`, [s.id, t.id]);
      moved[table] = r.length;
    }
    // Peer-review cases reference the study/report, which now belong to the target patient.
    moved.peer_review_cases = (await c.one<{ n: number }>(
      "SELECT count(*)::int n FROM peer_review_cases pc JOIN studies st ON st.id=pc.study_id WHERE st.patient_id=$1", [t.id]))!.n;
    await c.query("UPDATE patients SET status='merged', merged_into_id=$2, updated_at=now() WHERE id=$1", [s.id, t.id]);
    await c.query("UPDATE patient_merge_requests SET status='approved', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1",
      [m.id, actor.userId || null, optStr(note)]);
    const summary = `Merged ${s.mrn} (${s.full_name}) into ${t.mrn} (${t.full_name})`;
    await audit(c, actor, "patient.merge.approve", "patient", t.id, summary, { requestId: m.id, sourceId: s.id, moved, note, reason: m.reason });
    await audit(c, actor, "patient.merge.approve", "patient", s.id, summary, { requestId: m.id, targetId: t.id, moved, note });
    if (m.requested_by) {
      await notify(c, { hospitalId: actor.hospitalId, userId: m.requested_by, category: "patients", title: "Patient merge approved", body: summary, link: `/ma/patients/${t.id}` });
    }
    return { targetId: t.id, moved };
  });
}

export async function rejectMerge(actor: Actor, requestId: string, note: string) {
  assertPerm(actor, "patient.merge.approve");
  const why = reqStr(note, "Rejection reason", 5);
  return tx(async (c) => {
    const m = await c.one<{ id: string; status: string; source_patient_id: string; target_patient_id: string; requested_by: string | null }>(
      "SELECT * FROM patient_merge_requests WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [requestId, actor.hospitalId]);
    if (!m) throw notFound("Merge request");
    if (m.status !== "requested") throw new AppError("INVALID_TRANSITION", `This merge request was already ${m.status}.`, 409);
    await c.query("UPDATE patient_merge_requests SET status='rejected', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1",
      [m.id, actor.userId || null, why]);
    for (const pid of [m.source_patient_id, m.target_patient_id]) {
      await audit(c, actor, "patient.merge.reject", "patient", pid, "Merge request rejected", { requestId: m.id, note: why });
    }
    if (m.requested_by) {
      await notify(c, { hospitalId: actor.hospitalId, userId: m.requested_by, category: "patients", title: "Patient merge rejected", body: why, link: `/ma/patients/${m.target_patient_id}` });
    }
    return { id: m.id };
  });
}

export async function listMergeRequests(actor: Actor, status = "requested") {
  assertPerm(actor, "patient.read");
  return tx((c) => c.query<{ id: string; source_patient_id: string; target_patient_id: string; source_mrn: string; target_mrn: string; source_name: string; target_name: string; reason: string; requester: string | null; created_at: Date }>(
    `SELECT m.id, m.source_patient_id, m.target_patient_id, s.mrn source_mrn, t.mrn target_mrn, s.full_name source_name, t.full_name target_name,
       m.reason, u.full_name requester, m.created_at
     FROM patient_merge_requests m JOIN patients s ON s.id=m.source_patient_id JOIN patients t ON t.id=m.target_patient_id LEFT JOIN users u ON u.id=m.requested_by
     WHERE m.hospital_id=$1 AND m.status=$2 ORDER BY m.created_at`, [actor.hospitalId, status]));
}
