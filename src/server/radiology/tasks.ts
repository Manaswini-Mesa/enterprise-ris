import { fmtTime } from "@/lib/time";
import { tx, type Queryable } from "../db";
import { AppError, assertAnyPerm, assertPerm, audit, can, invalid, notFound, notifyPractitioner, type Actor } from "../core";
import { transition } from "../workflow";
import { eligibility, practitionerName, requirePractitioner } from "./common";

type TaskRow = {
  id: string; hospital_id: string; study_id: string; priority: string; status: string; assigned_to: string | null;
  assigned_at: Date | null; version: number; accession_no: string; modality_id: string;
};

async function loadTask(c: Queryable, actor: Actor, taskId: string, lock = false): Promise<TaskRow> {
  const t = await c.one<TaskRow>(
    `SELECT t.id, t.hospital_id, t.study_id, t.priority, t.status, t.assigned_to, t.assigned_at, t.version, s.accession_no, s.modality_id
     FROM reporting_tasks t JOIN studies s ON s.id=t.study_id WHERE t.id=$1 AND t.hospital_id=$2 ${lock ? "FOR UPDATE OF t" : ""}`,
    [taskId, actor.hospitalId]);
  if (!t) throw notFound("Reporting task");
  return t;
}

function eligibilityError(problems: string[]) {
  return new AppError("NOT_ELIGIBLE", `${problems.join(" ")} Choose another radiologist, or ask the reporting coordinator to reallocate.`, 409,
    problems.map((m) => ({ code: "NOT_ELIGIBLE", message: m, overridable: false })));
}

/**
 * Claim an unassigned task. Optimistic concurrency: the UPDATE only succeeds while the task is still
 * UNASSIGNED at the version the radiologist saw, so two simultaneous claims can never both win.
 */
export async function claimTask(actor: Actor, taskId: string, expectedVersion: number, opts: { overrideReason?: string } = {}) {
  assertPerm(actor, "report.claim");
  const me = requirePractitioner(actor);
  if (!Number.isInteger(expectedVersion)) throw invalid("The task version is missing. Refresh the worklist and try again.");
  return tx(async (c) => {
    const t = await loadTask(c, actor, taskId);
    const el = await eligibility(c, actor.hospitalId, me, t.modality_id);
    if (el.hard.length) throw eligibilityError(el.hard);
    if (el.overWorkload) {
      if (!can(actor, "report.assign")) {
        throw new AppError("WORKLOAD_LIMIT", `${el.overWorkload} Finish or release a study first, or ask the reporting coordinator to assign this one.`, 409,
          [{ code: "WORKLOAD_LIMIT", message: el.overWorkload, overridable: false }]);
      }
      if ((opts.overrideReason ?? "").trim().length < 10) {
        throw new AppError("WORKLOAD_LIMIT", el.overWorkload, 409, [{ code: "WORKLOAD_LIMIT", message: el.overWorkload, overridable: true }]);
      }
    }
    const row = await c.one<{ id: string; version: number }>(
      `UPDATE reporting_tasks SET status='ASSIGNED', assigned_to=$3, assigned_by=$4, assigned_at=now(), version=version+1
       WHERE id=$1 AND status='UNASSIGNED' AND version=$2 AND hospital_id=$5 RETURNING id, version`,
      [taskId, expectedVersion, me, actor.userId || null, actor.hospitalId]);
    if (!row) {
      const cur = await loadTask(c, actor, taskId);
      if (cur.assigned_to) {
        const who = cur.assigned_to === me ? "you" : (await practitionerName(c, cur.assigned_to)) ?? "another radiologist";
        throw new AppError("ALREADY_CLAIMED",
          `Study ${cur.accession_no} was already claimed by ${who}${cur.assigned_at ? ` at ${fmtTime(cur.assigned_at)}` : ""}. Refresh the worklist and pick another study.`, 409);
      }
      throw new AppError("STALE_VERSION", `Study ${cur.accession_no} changed since your worklist loaded (status ${cur.status}). Refresh the worklist and try again.`, 409);
    }
    await audit(c, actor, "reporting_task.status", "reporting_task", taskId, `Task ${t.accession_no}: claimed by ${actor.name}`,
      { from: "UNASSIGNED", to: "ASSIGNED", version: row.version, ...(el.overWorkload ? { workload_override: opts.overrideReason } : {}) });
    return { id: taskId, version: row.version };
  });
}

/** Allocate (or re-allocate) a task to a radiologist. Coordinator / department head only. */
export async function assignTask(
  actor: Actor, taskId: string, practitionerId: string, reason: string, opts: { overrideReason?: string } = {},
) {
  assertPerm(actor, "report.assign");
  if (!practitionerId) throw invalid("Choose a radiologist.");
  return tx(async (c) => {
    const t = await loadTask(c, actor, taskId, true);
    if (!["UNASSIGNED", "ASSIGNED", "IN_PROGRESS"].includes(t.status)) {
      throw new AppError("INVALID_TRANSITION", `Task ${t.accession_no} is ${t.status.toLowerCase().replace(/_/g, " ")} and can no longer be reassigned.`, 409);
    }
    if (t.assigned_to === practitionerId) throw invalid("This study is already assigned to that radiologist.");
    const isReassign = !!t.assigned_to;
    if (isReassign && reason.trim().length < 5) throw invalid("Give a reason for the reassignment (at least 5 characters). It is recorded in the audit trail.");
    const el = await eligibility(c, actor.hospitalId, practitionerId, t.modality_id);
    if (el.hard.length) throw eligibilityError(el.hard);
    if (el.overWorkload && (opts.overrideReason ?? "").trim().length < 10) {
      throw new AppError("WORKLOAD_LIMIT", el.overWorkload, 409, [{ code: "WORKLOAD_LIMIT", message: el.overWorkload, overridable: true }]);
    }
    // IN_PROGRESS → ASSIGNED: the new radiologist restarts the task when they open the report.
    await transition(c, actor, "reporting_task", taskId, "ASSIGNED", {
      allowSame: true,
      set: { assigned_to: practitionerId, assigned_by: actor.userId || null, assigned_at: new Date() },
      summary: `Task ${t.accession_no}: ${isReassign ? "reassigned" : "assigned"} to ${el.name}${reason ? ` — ${reason}` : ""}`,
      details: { previous: t.assigned_to, reason, workload_override: el.overWorkload ? opts.overrideReason : undefined },
    });
    // An unsigned draft follows the study to the new radiologist.
    await c.query(
      `UPDATE radiology_reports SET author_id=$2, updated_at=now(), lock_version=lock_version+1
       WHERE study_id=$1 AND status IN ('DRAFT','IN_PROGRESS')`, [t.study_id, practitionerId]);
    await notifyPractitioner(c, practitionerId, {
      hospitalId: actor.hospitalId, category: "reporting", priority: t.priority === "EMERGENCY" ? "critical" : t.priority === "URGENT" ? "high" : "normal",
      title: `${t.priority === "ROUTINE" ? "" : t.priority + " "}${t.modality_id} study assigned to you`, body: `Accession ${t.accession_no}${reason ? ` — ${reason}` : ""}`,
      link: `/radiology/studies/${t.study_id}`, entityType: "reporting_task", entityId: taskId,
    });
    if (isReassign) {
      await notifyPractitioner(c, t.assigned_to, {
        hospitalId: actor.hospitalId, category: "reporting", title: `Study ${t.accession_no} reassigned to ${el.name}`, body: reason,
        link: `/radiology/worklist`, entityType: "reporting_task", entityId: taskId,
      });
    }
    return { id: taskId };
  });
}

/** Release a task back to the pool (own task, or any task for coordinators). */
export async function unassignTask(actor: Actor, taskId: string, reason: string) {
  assertAnyPerm(actor, "report.claim", "report.assign");
  return tx(async (c) => {
    const t = await loadTask(c, actor, taskId, true);
    const own = !!actor.practitionerId && t.assigned_to === actor.practitionerId;
    if (!own && !can(actor, "report.assign")) throw new AppError("FORBIDDEN", "You can only release studies assigned to you.", 403);
    if (!["ASSIGNED", "IN_PROGRESS"].includes(t.status)) {
      throw new AppError("INVALID_TRANSITION", `Task ${t.accession_no} cannot be released while it is ${t.status.toLowerCase().replace(/_/g, " ")}.`, 409);
    }
    if (reason.trim().length < 5) throw invalid("Give a reason for releasing this study (at least 5 characters).");
    await transition(c, actor, "reporting_task", taskId, "UNASSIGNED", {
      set: { assigned_to: null, assigned_by: null, assigned_at: null },
      summary: `Task ${t.accession_no}: released to the pool — ${reason}`, details: { previous: t.assigned_to, reason },
    });
    if (!own) {
      await notifyPractitioner(c, t.assigned_to, {
        hospitalId: actor.hospitalId, category: "reporting", title: `Study ${t.accession_no} returned to the pool`, body: reason, link: "/radiology/worklist",
      });
    }
    return { id: taskId };
  });
}

/**
 * A radiologist became unavailable (sick, leave): move each of their open tasks (not yet awaiting verification)
 * to the eligible radiologist with the lowest load, or back to the unassigned pool if nobody is eligible.
 */
export async function reassignFromUnavailable(actor: Actor, practitionerId: string, reason: string) {
  assertPerm(actor, "report.assign");
  if (reason.trim().length < 5) throw invalid("Give a reason (at least 5 characters), e.g. “Called in sick”.");
  return tx(async (c) => {
    const from = await c.one<{ full_name: string }>("SELECT full_name FROM practitioners WHERE id=$1 AND hospital_id=$2", [practitionerId, actor.hospitalId]);
    if (!from) throw notFound("Radiologist");
    const tasks = await c.query<{ id: string; study_id: string; modality_id: string; accession_no: string; status: string; priority: string }>(
      `SELECT t.id, t.study_id, s.modality_id, s.accession_no, t.status, t.priority FROM reporting_tasks t JOIN studies s ON s.id=t.study_id
       WHERE t.assigned_to=$1 AND t.hospital_id=$2 AND t.status IN ('ASSIGNED','IN_PROGRESS')
       ORDER BY CASE t.priority WHEN 'EMERGENCY' THEN 0 WHEN 'URGENT' THEN 1 ELSE 2 END, t.sla_due_at`, [practitionerId, actor.hospitalId]);
    const candidates = await c.query<{ id: string }>(
      "SELECT id FROM practitioners WHERE hospital_id=$1 AND id<>$2 AND availability_status='available'", [actor.hospitalId, practitionerId]);
    const moved: { accession: string; to: string }[] = [];
    const pooled: string[] = [];
    for (const t of tasks) {
      let best: { id: string; name: string; load: number } | null = null;
      for (const cand of candidates) {
        const el = await eligibility(c, actor.hospitalId, cand.id, t.modality_id);
        if (el.hard.length || el.overWorkload) continue;
        if (!best || el.workload < best.load) best = { id: cand.id, name: el.name, load: el.workload };
      }
      if (best) {
        await transition(c, actor, "reporting_task", t.id, "ASSIGNED", {
          allowSame: true, set: { assigned_to: best.id, assigned_by: actor.userId || null, assigned_at: new Date() },
          summary: `Task ${t.accession_no}: reassigned from ${from.full_name} to ${best.name} — ${reason}`, details: { previous: practitionerId, reason },
        });
        await c.query("UPDATE radiology_reports SET author_id=$2, updated_at=now(), lock_version=lock_version+1 WHERE study_id=$1 AND status IN ('DRAFT','IN_PROGRESS')", [t.study_id, best.id]);
        await notifyPractitioner(c, best.id, {
          hospitalId: actor.hospitalId, category: "reporting", priority: t.priority === "ROUTINE" ? "normal" : "high",
          title: `${t.modality_id} study reassigned to you`, body: `Accession ${t.accession_no} (from ${from.full_name}: ${reason})`,
          link: `/radiology/studies/${t.study_id}`, entityType: "reporting_task", entityId: t.id,
        });
        moved.push({ accession: t.accession_no, to: best.name });
      } else {
        await transition(c, actor, "reporting_task", t.id, "UNASSIGNED", {
          set: { assigned_to: null, assigned_by: null, assigned_at: null },
          summary: `Task ${t.accession_no}: returned to pool (no eligible radiologist) — ${reason}`, details: { previous: practitionerId, reason },
        });
        pooled.push(t.accession_no);
      }
    }
    await audit(c, actor, "reporting_task.redistribute", "practitioner", practitionerId,
      `Redistributed ${tasks.length} open task(s) of ${from.full_name}: ${moved.length} reassigned, ${pooled.length} returned to pool`, { reason, moved, pooled });
    return { total: tasks.length, moved, pooled };
  });
}

/** Radiologists who could take a study of this modality, with their current load (for the assign picker). */
export async function assignableRadiologists(c: Queryable, hospitalId: string, modality: string | null) {
  const ps = await c.query<{ id: string; full_name: string }>(
    "SELECT id, full_name FROM practitioners WHERE hospital_id=$1 ORDER BY full_name", [hospitalId]);
  const out: { id: string; name: string; eligible: boolean; note: string; workload: number; max: number }[] = [];
  for (const p of ps) {
    if (!modality) { out.push({ id: p.id, name: p.full_name, eligible: true, note: "", workload: 0, max: 0 }); continue; }
    const el = await eligibility(c, hospitalId, p.id, modality);
    out.push({ id: p.id, name: p.full_name, eligible: el.hard.length === 0, note: el.hard[0] ?? el.overWorkload ?? "", workload: el.workload, max: el.max });
  }
  return out.sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.workload - b.workload);
}

/** Unavailable radiologists who still hold open tasks (for the dashboard alert). */
export async function unavailableWithOpenTasks(c: Queryable, hospitalId: string) {
  return c.query<{ id: string; full_name: string; availability_status: string; n: number }>(
    `SELECT p.id, p.full_name, p.availability_status, count(t.id)::int n FROM practitioners p
     JOIN reporting_tasks t ON t.assigned_to=p.id AND t.status IN ('ASSIGNED','IN_PROGRESS')
     WHERE p.hospital_id=$1 AND (p.availability_status<>'available' OR EXISTS (
       SELECT 1 FROM doctor_rosters r WHERE r.practitioner_id=p.id AND r.work_date=(now() AT TIME ZONE 'Asia/Kolkata')::date AND r.status IN ('leave','sick')))
     GROUP BY p.id ORDER BY p.full_name`, [hospitalId]);
}
