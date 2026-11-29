import "server-only";
import { label } from "@/lib/workflow-states";
import { db, tx, type Queryable } from "../db";
import { assertAnyPerm, assertPerm, audit, can, forbidden, invalid, notFound, notifyPractitioner, type Actor } from "../core";
import { closeStudyIfDone, transition } from "../workflow";
import { insertCapa, type Severity } from "../qa/capa";
import { LEVELS, conflict, loadCase, optText, requireText } from "./common";

type DiscRow = {
  id: string; hospital_id: string; case_id: string; result_id: string; level: string; status: string; adjudicator_id: string | null;
  final_level: string | null; capa_id: string | null; case_no: string; case_status: string; original_radiologist_id: string; study_id: string;
};

async function loadDisc(c: Queryable, actor: Actor, id: string) {
  const d = await c.one<DiscRow>(
    `SELECT d.*, pc.case_no, pc.status case_status, pc.original_radiologist_id, pc.study_id FROM discrepancy_records d
     JOIN peer_review_cases pc ON pc.id=d.case_id WHERE d.id=$1 AND d.hospital_id=$2 FOR UPDATE OF d`, [id, actor.hospitalId]);
  if (!d) throw notFound("Discrepancy");
  return d;
}

/** Adjudicator must be a practitioner who is neither the original radiologist nor any reviewer of the case. */
async function assertIndependent(c: Queryable, actor: Actor, d: DiscRow) {
  if (!actor.practitionerId) throw forbidden("Adjudication must be performed by a radiologist (your account is not linked to a practitioner).");
  if (actor.practitionerId === d.original_radiologist_id) throw forbidden("You reported the original study and cannot adjudicate this discrepancy.");
  const rev = await c.one("SELECT 1 FROM peer_review_assignments WHERE case_id=$1 AND reviewer_id=$2 AND status<>'CANCELLED'", [d.case_id, actor.practitionerId]);
  if (rev) throw forbidden("You reviewed this case and cannot adjudicate it. Ask another senior radiologist.");
}

export async function startAdjudication(actor: Actor, discrepancyId: string) {
  assertPerm(actor, "peer.adjudicate");
  return tx(async (c) => {
    const d = await loadDisc(c, actor, discrepancyId);
    await assertIndependent(c, actor, d);
    await transition(c, actor, "discrepancy", d.id, "UNDER_ADJUDICATION", {
      set: { adjudicator_id: actor.practitionerId }, summary: `Discrepancy on ${d.case_no} (${d.level}) taken for adjudication by ${actor.name}`,
    });
    return { message: "Adjudication started." };
  });
}

export async function recordAdjudication(actor: Actor, discrepancyId: string, p: {
  outcome: "upheld" | "not_upheld"; finalLevel: string; notes: string; learningPoints?: string | null;
  createCapa?: { problem: string; ownerUserId: string; targetDate: string } | null;
}) {
  assertPerm(actor, "peer.adjudicate");
  if (p.outcome !== "upheld" && p.outcome !== "not_upheld") throw invalid("Choose whether the discrepancy is upheld.");
  if (!(LEVELS as readonly string[]).includes(p.finalLevel)) throw invalid("Choose the final discrepancy level.");
  if (p.outcome === "not_upheld" && p.finalLevel !== "none" && p.finalLevel !== "minor") {
    throw invalid("A discrepancy that is not upheld should have a final level of none or minor.");
  }
  const notes = requireText(p.notes, "Adjudication notes", 10);
  if (p.createCapa && !can(actor, "capa.manage") && !can(actor, "peer.adjudicate")) throw forbidden();
  return tx(async (c) => {
    const d = await loadDisc(c, actor, discrepancyId);
    await assertIndependent(c, actor, d);
    if (d.status !== "UNDER_ADJUDICATION") throw conflict("NOT_UNDER_ADJUDICATION", "Start adjudication before recording an outcome.");
    if (d.adjudicator_id && d.adjudicator_id !== actor.practitionerId) throw forbidden("Another radiologist is adjudicating this discrepancy.");
    const to = p.outcome === "upheld" ? "UPHELD" : "NOT_UPHELD";
    await transition(c, actor, "discrepancy", d.id, to, {
      set: { final_level: p.finalLevel, adjudication_notes: notes, learning_points: optText(p.learningPoints), adjudicated_at: new Date() },
      summary: `Discrepancy on ${d.case_no}: ${p.outcome === "upheld" ? "upheld" : "not upheld"} (final level ${p.finalLevel})`,
    });
    if (d.case_status === "COMPLETED") await transition(c, actor, "peer_case", d.case_id, "ESCALATED", { summary: `Peer-review case ${d.case_no} referred for adjudication` });
    if (["COMPLETED", "ESCALATED"].includes(d.case_status)) {
      await transition(c, actor, "peer_case", d.case_id, "ADJUDICATED", { summary: `Peer-review case ${d.case_no} adjudicated (${label(to)})` });
    }
    let capaNo: string | null = null;
    if (p.createCapa) {
      const sev: Severity = p.finalLevel === "critical" ? "critical" : p.finalLevel === "major" ? "high" : p.finalLevel === "moderate" ? "medium" : "low";
      const capa = await insertCapa(c, actor, {
        sourceType: "peer_review", sourceId: d.id, problem: requireText(p.createCapa.problem, "CAPA problem statement", 5), severity: sev,
        ownerUserId: p.createCapa.ownerUserId || null, targetDate: p.createCapa.targetDate || null,
      });
      await c.query("UPDATE discrepancy_records SET capa_id=$2 WHERE id=$1", [d.id, capa.id]);
      capaNo = capa.capaNo;
    }
    await notifyPractitioner(c, d.original_radiologist_id, {
      hospitalId: actor.hospitalId, category: "peer_review", title: `Peer-review feedback available (${d.case_no})`,
      body: `Adjudication outcome: ${p.outcome === "upheld" ? "discrepancy upheld" : "discrepancy not upheld"}.`, link: `/peer-review/my?tab=feedback`,
      dedupeKey: `peer-feedback-adj:${d.id}`,
    });
    return { message: `Adjudication recorded${capaNo ? `; CAPA ${capaNo} raised` : ""}.` };
  });
}

/** Close a discrepancy with feedback (minor/moderate OPEN ones directly; UPHELD/NOT_UPHELD after adjudication). */
export async function closeDiscrepancy(actor: Actor, discrepancyId: string, feedback: string) {
  assertPerm(actor, "peer.adjudicate");
  const fb = requireText(feedback, "Feedback to the radiologist", 5);
  return tx(async (c) => {
    const d = await loadDisc(c, actor, discrepancyId);
    if (d.status === "OPEN" && ["major", "critical"].includes(d.level)) {
      throw conflict("NEEDS_ADJUDICATION", "Major and critical reviewer disagreements must be adjudicated before they can be closed.");
    }
    if (d.status === "OPEN" && actor.practitionerId === d.original_radiologist_id) throw forbidden("You cannot close a discrepancy on your own report.");
    await transition(c, actor, "discrepancy", d.id, "CLOSED", {
      set: { feedback: fb, closed_at: new Date(), final_level: d.final_level ?? d.level }, summary: `Discrepancy on ${d.case_no} closed with feedback`,
    });
    await notifyPractitioner(c, d.original_radiologist_id, {
      hospitalId: actor.hospitalId, category: "peer_review", title: `Peer-review feedback (${d.case_no})`, body: fb.slice(0, 140),
      link: `/peer-review/my?tab=feedback`, dedupeKey: `peer-feedback-close:${d.id}`,
    });
    return { message: "Discrepancy closed and feedback sent." };
  });
}

/** Close a completed or adjudicated case (department head). Minor/moderate open discrepancies are closed with the feedback given. */
export async function closeCase(actor: Actor, caseId: string, feedback?: string | null) {
  assertPerm(actor, "peer.configure");
  return tx(async (c) => {
    const pc = await loadCase(c, actor, caseId, true);
    if (!["COMPLETED", "ADJUDICATED"].includes(pc.status)) {
      throw conflict("NOT_CLOSABLE", `Case ${pc.case_no} is ${label(pc.status).toLowerCase()}; only completed or adjudicated cases can be closed.`);
    }
    const discs = await c.query<{ id: string; level: string; status: string; final_level: string | null }>(
      "SELECT id, level, status, final_level FROM discrepancy_records WHERE case_id=$1 AND status<>'CLOSED' FOR UPDATE", [caseId]);
    if (discs.some((d) => d.status === "UNDER_ADJUDICATION")) throw conflict("ADJUDICATION_OPEN", "A discrepancy is still under adjudication.");
    if (discs.some((d) => d.status === "OPEN" && ["major", "critical"].includes(d.level))) {
      throw conflict("NEEDS_ADJUDICATION", "A major/critical reviewer disagreement must be adjudicated first.");
    }
    const fb = optText(feedback);
    if (discs.length && !fb) throw invalid("Give feedback for the radiologist; it is recorded on the discrepancy when the case is closed.");
    for (const d of discs) {
      await transition(c, actor, "discrepancy", d.id, "CLOSED", { set: { feedback: fb, closed_at: new Date(), final_level: d.final_level ?? d.level } });
    }
    await transition(c, actor, "peer_case", caseId, "CLOSED", { set: { closed_at: new Date() }, summary: `Peer-review case ${pc.case_no} closed` });
    const studyClosed = await closeStudyIfDone(c, actor, pc.study_id);
    await notifyPractitioner(c, pc.original_radiologist_id, {
      hospitalId: actor.hospitalId, category: "peer_review", title: `Peer review ${pc.case_no} closed`,
      body: fb ? fb.slice(0, 140) : "Your report was peer reviewed. Open “My reviews → Feedback”.", link: `/peer-review/my?tab=feedback`,
      dedupeKey: `peer-closed:${caseId}`,
    });
    return { message: `Case closed${studyClosed ? "; study closed" : ""}.` };
  });
}

/** Discrepancy list (peer.adjudicate or peer.individual see radiologist names; others anonymised). */
export async function listDiscrepancies(actor: Actor, f: { status?: string; level?: string } = {}) {
  assertAnyPerm(actor, "peer.adjudicate", "peer.individual", "peer.read");
  const named = can(actor, "peer.individual");
  const params: unknown[] = [actor.hospitalId];
  const where = ["d.hospital_id=$1"];
  if (f.status) { params.push(f.status); where.push(`d.status=$${params.length}`); }
  if (f.level) { params.push(f.level); where.push(`d.level=$${params.length}`); }
  const rows = await db.query<{ id: string; case_id: string; case_no: string; level: string; status: string; final_level: string | null; created_at: Date;
    modality_id: string; author_name: string; adjudicator_name: string | null; capa_no: string | null; capa_id: string | null; original_radiologist_id: string }>(
    `SELECT d.id, d.case_id, pc.case_no, d.level, d.status, d.final_level, d.created_at, s.modality_id, ap.full_name author_name,
       adj.full_name adjudicator_name, cr.capa_no, d.capa_id, pc.original_radiologist_id
     FROM discrepancy_records d JOIN peer_review_cases pc ON pc.id=d.case_id JOIN studies s ON s.id=pc.study_id
     JOIN practitioners ap ON ap.id=pc.original_radiologist_id LEFT JOIN practitioners adj ON adj.id=d.adjudicator_id
     LEFT JOIN capa_records cr ON cr.id=d.capa_id
     WHERE ${where.join(" AND ")}
     ORDER BY CASE d.status WHEN 'OPEN' THEN 0 WHEN 'UNDER_ADJUDICATION' THEN 1 ELSE 2 END,
       CASE d.level WHEN 'critical' THEN 0 WHEN 'major' THEN 1 WHEN 'moderate' THEN 2 ELSE 3 END, d.created_at DESC`, params);
  return rows.map((r) => ({ ...r, author_name: named || r.original_radiologist_id === actor.practitionerId ? r.author_name : "Anonymised" }));
}
