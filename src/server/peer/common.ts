import "server-only";
import type { Queryable } from "../db";
import { AppError, invalid, notFound, type Actor } from "../core";

export const LEVELS = ["none", "minor", "moderate", "major", "critical"] as const;
export type Level = (typeof LEVELS)[number];
export const SIGNIFICANT: readonly string[] = ["major", "critical"];

export type PeerCaseRow = {
  id: string; hospital_id: string; case_no: string; report_id: string; study_id: string; original_radiologist_id: string;
  rule_id: string | null; source: string; selection_reason: string | null; blind: boolean; status: string; due_at: Date;
  created_by: string | null; created_at: Date; closed_at: Date | null;
};
export type AssignmentRow = {
  id: string; case_id: string; reviewer_id: string; assigned_by: string | null; method: string; status: string;
  cancel_reason: string | null; due_at: Date; assigned_at: Date; completed_at: Date | null;
};

export async function loadCase(c: Queryable, actor: Actor, id: string, lock = false): Promise<PeerCaseRow> {
  const r = await c.one<PeerCaseRow>(`SELECT * FROM peer_review_cases WHERE id=$1 AND hospital_id=$2 ${lock ? "FOR UPDATE" : ""}`, [id, actor.hospitalId]);
  if (!r) throw notFound("Peer-review case");
  return r;
}

/** The live (ASSIGNED / IN_PROGRESS) assignment of a case, if any. */
export async function liveAssignment(c: Queryable, caseId: string) {
  return c.one<AssignmentRow>("SELECT * FROM peer_review_assignments WHERE case_id=$1 AND status IN ('ASSIGNED','IN_PROGRESS')", [caseId]);
}

export function requireText(v: unknown, what: string, min = 1): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < min) throw invalid(min > 1 ? `${what} is required (at least ${min} characters).` : `${what} is required.`);
  return s;
}
export const optText = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

export const conflict = (code: string, msg: string) => new AppError(code, msg, 409);

/** Scoring framework (system_settings key `peer.scoring`); RADPEER-like default when absent. */
export type ScoringFramework = { name: string; levels: { level: Level; score: number; label: string }[] };
export const DEFAULT_SCORING: ScoringFramework = {
  name: "RADPEER-like (default)",
  levels: [
    { level: "none", score: 1, label: "Concur with interpretation" },
    { level: "minor", score: 2, label: "Discrepancy; diagnosis not ordinarily expected to be made" },
    { level: "moderate", score: 3, label: "Discrepancy; diagnosis should be made most of the time" },
    { level: "major", score: 4, label: "Discrepancy; diagnosis should be made almost every time (likely clinically significant)" },
    { level: "critical", score: 5, label: "Discrepancy with potential for serious patient harm" },
  ],
};
