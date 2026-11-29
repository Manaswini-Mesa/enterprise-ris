import { ActionButton } from "@/components/client";
import { APPOINTMENT_FLOW } from "@/lib/workflow-states";
import type { Actor } from "@/server/core";
import { can } from "@/server/core";
import {
  cancelApptAction, completeScanAction, confirmApptAction, confirmPrepAction, moveToAction, noShowAction, quickCheckInAction, startScanAction,
} from "../actions";

/** Next-step buttons for an appointment, driven by APPOINTMENT_FLOW and the actor's permissions. Server component. */
export function ApptActions({ actor, a, compact }: {
  actor: Actor; compact?: boolean;
  a: { id: string; status: string; start_at: Date; prep_confirmed: boolean; requires_prep: boolean; is_today: boolean };
}) {
  const next = (APPOINTMENT_FLOW as Record<string, readonly string[]>)[a.status] ?? [];
  const has = (s: string) => next.includes(s);
  const ci = can(actor, "checkin.write"), sw = can(actor, "schedule.write"), sp = can(actor, "study.perform");
  const started = +new Date(a.start_at) <= Date.now();
  const v = compact ? "ghost" : "secondary";
  return (
    <div className="flex flex-wrap items-start gap-1">
      {sw && a.status === "BOOKED" && has("CONFIRMED") && <ActionButton variant={v} action={confirmApptAction.bind(null, a.id)}>Confirm</ActionButton>}
      {ci && has("CHECKED_IN") && a.is_today && (
        <ActionButton variant="primary" action={quickCheckInAction.bind(null, a.id)} confirm="Check in: identity verified with two identifiers and safety screening complete?">Check in</ActionButton>
      )}
      {ci && has("WAITING") && a.status === "CHECKED_IN" && <ActionButton variant={v} action={moveToAction.bind(null, a.id, "WAITING")}>Waiting</ActionButton>}
      {ci && has("IN_PREPARATION") && <ActionButton variant={v} action={moveToAction.bind(null, a.id, "IN_PREPARATION")}>Preparation</ActionButton>}
      {ci && a.requires_prep && !a.prep_confirmed && ["CHECKED_IN", "WAITING", "IN_PREPARATION"].includes(a.status) && (
        <ActionButton variant={v} action={confirmPrepAction.bind(null, a.id)} reasonLabel="Preparation details (e.g. fasting 6 h, creatinine checked)" reasonMin={3}>Confirm prep</ActionButton>
      )}
      {ci && has("READY_FOR_SCAN") && <ActionButton variant={v} action={moveToAction.bind(null, a.id, "READY_FOR_SCAN")}
        disabled={a.requires_prep && !a.prep_confirmed} title={a.requires_prep && !a.prep_confirmed ? "Confirm preparation first" : undefined}>Ready</ActionButton>}
      {sp && has("IN_PROGRESS") && <ActionButton variant="primary" action={startScanAction.bind(null, a.id)}>Start scan</ActionButton>}
      {sp && has("SCAN_COMPLETED") && <>
        <ActionButton variant="primary" action={completeScanAction.bind(null, a.id, true)}>Complete · images received</ActionButton>
        <ActionButton variant={v} action={completeScanAction.bind(null, a.id, false)} confirm="Complete the scan but mark images as NOT received? The study will wait for image reconciliation.">Complete · images not received</ActionButton>
      </>}
      {ci && has("NO_SHOW") && started && <ActionButton variant={v} action={noShowAction.bind(null, a.id)} confirm="Mark as no-show and release the slot?">No-show</ActionButton>}
      {sw && has("CANCELLED") && <ActionButton variant="danger" action={cancelApptAction.bind(null, a.id, "rebook")} reasonLabel="Cancellation reason (order returns to the scheduling queue)">Cancel</ActionButton>}
    </div>
  );
}
