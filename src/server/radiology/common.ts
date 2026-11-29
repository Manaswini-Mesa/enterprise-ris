import { createHash } from "node:crypto";
import { localDateStr } from "@/lib/time";
import type { Queryable } from "../db";
import { AppError, can, type Actor } from "../core";

/** Report sections in display order (column names on radiology_reports). */
export const SECTION_KEYS = [
  "clinical_indication", "examination", "technique", "comparison", "findings", "impression", "recommendations",
] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];
export type Sections = Record<SectionKey, string>;
export const SECTION_LABELS: Record<SectionKey, string> = {
  clinical_indication: "Clinical indication",
  examination: "Examination",
  technique: "Technique",
  comparison: "Comparison",
  findings: "Findings",
  impression: "Impression",
  recommendations: "Recommendations",
};

export const OPEN_TASK = `('ASSIGNED','IN_PROGRESS','PENDING_VERIFICATION')`;
export const EDITABLE_REPORT = ["DRAFT", "IN_PROGRESS"];
export const SIGNED_STATES = ["SIGNED", "FINALIZED", "PUBLISHED"];

export function normaliseSections(input: Partial<Record<string, unknown>> | null | undefined): Sections {
  const out = {} as Sections;
  for (const k of SECTION_KEYS) {
    const v = input?.[k];
    out[k] = typeof v === "string" ? v.replace(/\r\n/g, "\n").slice(0, 20000) : "";
  }
  return out;
}

export const sectionsOf = (row: Record<string, unknown>): Sections => normaliseSections(row);

/** SHA-256 over a canonical JSON of the sections (stable key order). */
export function contentHash(content: Record<string, unknown>): string {
  const keys = Object.keys(content).sort();
  return createHash("sha256").update(JSON.stringify(keys.map((k) => [k, content[k] ?? ""]))).digest("hex");
}

export function assertRequired(s: Sections) {
  const missing: string[] = [];
  if (!s.findings.trim()) missing.push("Findings");
  if (!s.impression.trim()) missing.push("Impression");
  if (missing.length) {
    throw new AppError("REQUIRED_FIELDS",
      `${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} required before this step. Complete the section(s), save the draft and try again.`, 422);
  }
}

export type ReportRow = Sections & {
  id: string; hospital_id: string; report_no: string; study_id: string; task_id: string | null; patient_id: string;
  author_id: string; verifier_id: string | null; template_id: string | null; status: string; has_critical: boolean;
  has_addendum: boolean; current_version: number; publish_error: string | null; lock_version: number;
  created_at: Date; updated_at: Date; submitted_at: Date | null; verified_at: Date | null; signed_at: Date | null;
  finalized_at: Date | null; published_at: Date | null;
};

export async function loadReport(c: Queryable, actor: Actor, reportId: string, lock = false): Promise<ReportRow> {
  const r = await c.one<ReportRow>(
    `SELECT * FROM radiology_reports WHERE id=$1 AND hospital_id=$2 ${lock ? "FOR UPDATE" : ""}`, [reportId, actor.hospitalId]);
  if (!r) throw new AppError("NOT_FOUND", "Report was not found or you do not have access to it. Return to the worklist and reopen the study.", 404);
  return r;
}

export async function nextVersionNo(c: Queryable, reportId: string) {
  const r = await c.one<{ n: number }>("SELECT COALESCE(max(version_no),0)::int + 1 AS n FROM report_versions WHERE report_id=$1", [reportId]);
  return r!.n;
}

export async function practitionerName(c: Queryable, id: string | null | undefined) {
  if (!id) return null;
  return (await c.one<{ full_name: string }>("SELECT full_name FROM practitioners WHERE id=$1", [id]))?.full_name ?? null;
}

export function requirePractitioner(actor: Actor): string {
  if (!actor.practitionerId) {
    throw new AppError("NOT_A_RADIOLOGIST", "Only radiologists can author or sign reports. Your account is not linked to a radiologist profile.", 403);
  }
  return actor.practitionerId;
}

export const isAssigner = (a: Actor) => can(a, "report.assign");

/**
 * Eligibility of a radiologist for a study: qualified for the modality, available today (profile and roster),
 * and under the daily workload cap. Returns hard problems and the soft workload problem separately.
 */
export async function eligibility(c: Queryable, hospitalId: string, practitionerId: string, modality: string) {
  const p = await c.one<{ full_name: string; modalities: string[]; availability_status: string; max_daily_workload: number; hospital_id: string }>(
    "SELECT full_name, modalities, availability_status, max_daily_workload, hospital_id FROM practitioners WHERE id=$1", [practitionerId]);
  if (!p || p.hospital_id !== hospitalId) throw new AppError("NOT_FOUND", "Radiologist not found.", 404);
  const hard: string[] = [];
  if (!p.modalities.includes(modality)) hard.push(`${p.full_name} is not credentialed to report ${modality} studies (credentialed: ${p.modalities.join(", ") || "none"}).`);
  if (p.availability_status !== "available") hard.push(`${p.full_name} is currently marked “${p.availability_status.replace("_", " ")}”.`);
  const today = localDateStr();
  const roster = await c.one<{ status: string }>(
    "SELECT status FROM doctor_rosters WHERE practitioner_id=$1 AND work_date=$2 AND status IN ('leave','sick') LIMIT 1", [practitionerId, today]);
  if (roster && !hard.some((h) => h.includes("currently marked"))) hard.push(`${p.full_name} is rostered as “${roster.status}” today.`);
  const load = await c.one<{ n: number }>(
    `SELECT count(*)::int n FROM reporting_tasks WHERE assigned_to=$1 AND
       (status IN ${OPEN_TASK} OR (status='COMPLETED' AND (completed_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date))`,
    [practitionerId, today]);
  const workload = load?.n ?? 0;
  const overWorkload = workload >= p.max_daily_workload
    ? `${p.full_name} already has ${workload} studies today (daily limit ${p.max_daily_workload}).` : null;
  return { name: p.full_name, hard, overWorkload, workload, max: p.max_daily_workload };
}
