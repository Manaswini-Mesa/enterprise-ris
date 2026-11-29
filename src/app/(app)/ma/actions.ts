"use server";

import { zonedInstant } from "@/lib/time";
import { formObject, runAction, type ActionResult } from "@/server/action";
import { actorFor } from "@/server/auth";
import { AppError, invalid } from "@/server/core";
import * as P from "@/server/ma/patients";
import * as O from "@/server/ma/orders";
import * as S from "@/server/ma/scheduling";
import * as F from "@/server/ma/frontdesk";
import * as R from "@/server/ma/resources";
import * as RO from "@/server/ma/rosters";

const MA = ["/ma", "/ma/today", "/ma/schedule"];
const bool = (v: string | undefined) => v === "on" || v === "true" || v === "1";
const num = (v: string | undefined) => (v === undefined || v === "" ? undefined : Number(v));
/** Local date + HH:MM fields → instant, or an ISO string. */
function instant(o: Record<string, string>, prefix = "") {
  if (o[`${prefix}iso`]) return new Date(o[`${prefix}iso`]);
  const d = o[`${prefix}date`], t = o[`${prefix}time`];
  if (!d || !t) throw invalid("Choose a date and time.");
  return zonedInstant(d, t);
}

// ------------------------------------------------------------------ patients

function patientInput(o: Record<string, string>): P.PatientInput {
  return {
    fullName: o.fullName, dob: o.dob, gender: o.gender, phone: o.phone, email: o.email, address: o.address,
    referringDoctor: o.referringDoctor, referringDepartment: o.referringDepartment, patientType: o.patientType,
    clinicalHistory: o.clinicalHistory, allergies: o.allergies, safetyInfo: o.safetyInfo,
  };
}

/** Registration returns the duplicate candidates in `data` so the form can show them. */
export async function registerPatientAction(fd: FormData): Promise<ActionResult> {
  const o = formObject(fd);
  try {
    const a = await actorFor("patient.write");
    const r = await P.registerPatient(a, { ...patientInput(o), confirmNotDuplicate: bool(o.confirmNotDuplicate), duplicateReason: o.duplicateReason });
    return runAction(async () => ({ data: r, message: `Registered ${r.mrn}` }), { revalidate: ["/ma/patients"] });
  } catch (e) {
    if (e instanceof AppError && e.code === "POSSIBLE_DUPLICATE") {
      return { ok: false, code: e.code, error: e.message, data: (e as AppError & { candidates?: unknown }).candidates } as ActionResult;
    }
    return runAction(async () => { throw e; });
  }
}
export async function emergencyPatientAction(fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await P.registerEmergencyPatient(await actorFor("patient.write"), { gender: o.gender, notes: o.notes, approxAge: num(o.approxAge) ?? null });
    return { data: r, message: `Temporary identity ${r.name} (${r.mrn}) issued` };
  }, { revalidate: ["/ma/patients", "/ma"] });
}
export async function updatePatientAction(id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await P.updatePatient(await actorFor("patient.write"), id, patientInput(o));
    return { message: r.changed ? `Saved ${r.changed} change(s)` : "No changes" };
  }, { revalidate: [`/ma/patients/${id}`] });
}
export async function reconcilePatientAction(id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => P.reconcileTemporary(await actorFor("patient.write"), id, { ...patientInput(o), reason: o.reason, confirmNotDuplicate: bool(o.confirmNotDuplicate) }),
    { revalidate: [`/ma/patients/${id}`, "/ma"], message: "Identity reconciled" });
}
export async function requestMergeAction(fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => P.requestMerge(await actorFor("patient.merge.request"), o.sourceId, o.targetId, o.reason),
    { revalidate: [`/ma/patients/${o.sourceId}`, `/ma/patients/${o.targetId}`, "/ma"], message: "Merge requested; a second person must approve it" });
}
export async function approveMergeAction(requestId: string, note: string) {
  return runAction(async () => P.approveMerge(await actorFor("patient.merge.approve"), requestId, note), { revalidate: ["/ma/patients", "/ma"], message: "Records merged" });
}
export async function rejectMergeAction(requestId: string, note: string) {
  return runAction(async () => P.rejectMerge(await actorFor("patient.merge.approve"), requestId, note), { revalidate: ["/ma/patients", "/ma"], message: "Merge rejected" });
}

// ------------------------------------------------------------------ orders

export async function createOrderAction(fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await O.createOrder(await actorFor("order.write"), {
      patientId: o.patientId, procedureId: o.procedureId, referringDoctor: o.referringDoctor, clinicalIndication: o.clinicalIndication,
      priority: o.priority, laterality: o.laterality, contrastRequired: o.contrastRequired ? bool(o.contrastRequired) : undefined,
      specialPreparation: o.specialPreparation, requestedCompletionDate: o.requestedCompletionDate, clinicalNotes: o.clinicalNotes,
      submitForValidation: !bool(o.saveAsDraft),
    });
    return { data: r.id, message: `Order ${r.orderNo} created (${r.status.toLowerCase().replace(/_/g, " ")})${r.warnings.length ? ". " + r.warnings.join(" ") : ""}` };
  }, { revalidate: ["/ma/orders", "/ma"] });
}
export async function updateOrderAction(id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await O.updateOrder(await actorFor("order.write"), id, {
      procedureId: o.procedureId, priority: o.priority, laterality: o.laterality, referringDoctor: o.referringDoctor,
      clinicalIndication: o.clinicalIndication, specialPreparation: o.specialPreparation, clinicalNotes: o.clinicalNotes,
      requestedCompletionDate: o.requestedCompletionDate, version: num(o.version),
    });
    return { message: r.flagged ? `Saved. Appointment ${r.flagged} flagged for review and staff notified.` : r.changed ? "Order updated" : "No changes" };
  }, { revalidate: [`/ma/orders/${id}`] });
}
const orderPath = (id: string) => [`/ma/orders/${id}`, "/ma/orders", "/ma"];
export async function submitOrderAction(id: string) {
  return runAction(async () => O.submitOrder(await actorFor("order.write"), id), { revalidate: orderPath(id), message: "Submitted for validation" });
}
export async function acceptOrderAction(id: string, note: string) {
  return runAction(async () => O.acceptOrder(await actorFor("order.validate"), id, note), { revalidate: orderPath(id), message: "Order accepted" });
}
export async function clarifyOrderAction(id: string, note: string) {
  return runAction(async () => O.requestClarification(await actorFor("order.validate"), id, note), { revalidate: orderPath(id), message: "Clarification requested" });
}
export async function rejectOrderAction(id: string, reason: string) {
  return runAction(async () => O.rejectOrder(await actorFor("order.validate"), id, reason), { revalidate: orderPath(id), message: "Order rejected" });
}
export async function holdOrderAction(id: string, reason: string) {
  return runAction(async () => O.holdOrder(await actorFor("order.validate"), id, reason), { revalidate: orderPath(id), message: "Order on hold" });
}
export async function releaseOrderHoldAction(id: string) {
  return runAction(async () => O.releaseOrderHold(await actorFor("order.validate"), id), { revalidate: orderPath(id), message: "Hold released" });
}
export async function cancelOrderAction(id: string, reason: string) {
  return runAction(async () => {
    const r = await O.cancelOrder(await actorFor("order.write"), id, reason);
    return { message: r.appointmentCancelled ? `Order cancelled; appointment ${r.appointmentCancelled} cancelled and its slot released` : "Order cancelled" };
  }, { revalidate: [...orderPath(id), ...MA] });
}

// ------------------------------------------------------------------ scheduling

function bookingFields(o: Record<string, string>) {
  return {
    roomId: o.roomId, equipmentId: o.equipmentId || null, radiologistId: o.radiologistId || null, technicianId: o.technicianId || null,
    startAt: instant(o), prepNote: o.prepNote || null,
  };
}
export async function suggestSlotsAction(procedureId: string, date: string, priority: string, patientId: string | null, excludeAppointmentId?: string) {
  return runAction(async () => ({ data: await S.suggestSlots(await actorFor("schedule.read"), { procedureId, date, priority, patientId, limit: 10, excludeAppointmentId }) }),
    { revalidate: [] });
}
export async function previewConflictsAction(fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => ({
    data: await S.previewConflicts(await actorFor("schedule.read"), { orderId: o.orderId || undefined, appointmentId: o.appointmentId || undefined, ...bookingFields(o) }),
  }), { revalidate: [] });
}
export async function bookAction(fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await S.bookAppointment(await actorFor("schedule.write"), { orderId: o.orderId, ...bookingFields(o) }, o.override_reason);
    return { data: r.id, message: `Booked ${r.appointmentNo}${r.bumped.length ? `; bumped ${r.bumped.join(", ")} (flagged for rebooking)` : ""}` };
  }, { revalidate: [...MA, `/ma/orders/${o.orderId}`, "/ma/orders"] });
}
export async function rescheduleAction(fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await S.rescheduleAppointment(await actorFor("schedule.write"), o.appointmentId, { ...bookingFields(o), reason: o.reason }, o.override_reason);
    return { data: r.id, message: `Rescheduled as ${r.appointmentNo}` };
  }, { revalidate: [...MA, `/ma/appointments/${o.appointmentId}`] });
}
/** Drag-and-drop on the calendar: keep staff unless the room changes, re-validated server-side. */
export async function dragRescheduleAction(appointmentId: string, roomId: string, iso: string, overrideReason?: string) {
  return runAction(async () => {
    const r = await S.rescheduleAppointment(await actorFor("schedule.write"), appointmentId, { roomId, startAt: iso, reason: "Moved on calendar" }, overrideReason);
    return { data: r.id, message: `Moved: new booking ${r.appointmentNo}` };
  }, { revalidate: MA });
}
const apptPath = (id: string) => [...MA, `/ma/appointments/${id}`];
export async function cancelApptAction(id: string, outcome: "rebook" | "cancel", reason: string) {
  return runAction(async () => S.cancelAppointment(await actorFor("schedule.write"), id, reason, outcome), { revalidate: apptPath(id), message: "Appointment cancelled" });
}
export async function noShowAction(id: string) {
  return runAction(async () => S.markNoShow(await actorFor("checkin.write"), id), { revalidate: apptPath(id), message: "Marked as no-show; slot released" });
}
export async function holdApptAction(id: string, reason: string) {
  return runAction(async () => S.holdAppointment(await actorFor("schedule.write"), id, reason), { revalidate: apptPath(id), message: "Appointment on hold" });
}
export async function releaseApptHoldAction(id: string) {
  return runAction(async () => S.releaseHold(await actorFor("schedule.write"), id), { revalidate: apptPath(id), message: "Hold released" });
}
export async function confirmApptAction(id: string) {
  return runAction(async () => S.confirmAppointment(await actorFor("schedule.write"), id), { revalidate: apptPath(id), message: "Confirmed" });
}
export async function clearReviewAction(id: string, note: string) {
  return runAction(async () => S.clearReviewFlag(await actorFor("schedule.write"), id, note), { revalidate: apptPath(id), message: "Review flag cleared" });
}

// ------------------------------------------------------------------ front desk

export async function checkInAction(id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await F.checkIn(await actorFor("checkin.write"), id, { identityVerified: bool(o.identityVerified), safetyScreening: bool(o.safetyScreening), notes: o.notes });
    return { message: r.message };
  }, { revalidate: apptPath(id) });
}
export async function quickCheckInAction(id: string) {
  return runAction(async () => {
    const r = await F.checkIn(await actorFor("checkin.write"), id, { identityVerified: true, safetyScreening: true });
    return { message: r.message };
  }, { revalidate: apptPath(id) });
}
export async function moveToAction(id: string, to: "WAITING" | "IN_PREPARATION" | "READY_FOR_SCAN") {
  return runAction(async () => F.moveTo(await actorFor("checkin.write"), id, to), { revalidate: apptPath(id), message: "Updated" });
}
export async function confirmPrepAction(id: string, note: string) {
  return runAction(async () => F.confirmPrep(await actorFor("checkin.write"), id, note), { revalidate: apptPath(id), message: "Preparation confirmed" });
}
export async function startScanAction(id: string) {
  return runAction(async () => {
    const r = await F.startScan(await actorFor("study.perform"), id);
    return { message: r.message };
  }, { revalidate: apptPath(id) });
}
export async function completeScanAction(id: string, imagesReceived: boolean) {
  return runAction(async () => {
    const r = await F.completeScan(await actorFor("study.perform"), id, { imagesReceived });
    return { message: r.message };
  }, { revalidate: apptPath(id) });
}

// ------------------------------------------------------------------ resources

export async function updateRoomAction(id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await R.updateRoom(await actorFor("resource.write"), id, {
      openTime: o.openTime || undefined, closeTime: o.closeTime || undefined, cleaningBufferMin: num(o.cleaningBufferMin),
      maintenanceStatus: o.maintenanceStatus || undefined, isActive: o.isActive ? bool(o.isActive) : undefined,
    });
    return { message: r.affected.length ? `Saved. ${r.affected.length} upcoming booking(s) flagged for rescheduling.` : "Room updated" };
  }, { revalidate: ["/ma/resources", "/ma"] });
}
export async function updateEquipmentAction(id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await R.updateEquipment(await actorFor("resource.write"), id, {
      status: o.status || undefined, prepBufferMin: num(o.prepBufferMin), cleaningBufferMin: num(o.cleaningBufferMin),
    });
    return { message: r.affected.length ? `Saved. ${r.affected.length} upcoming booking(s) flagged for rescheduling.` : "Equipment updated" };
  }, { revalidate: ["/ma/resources", "/ma"] });
}
export async function addBlockAction(fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const [kindTarget, targetId] = (o.target ?? "").split(":");
    const r = await R.addBlock(await actorFor("resource.write"), {
      roomId: kindTarget === "room" ? targetId : null, equipmentId: kindTarget === "equipment" ? targetId : null, kind: o.kind,
      startAt: instant(o, "start_"), endAt: instant(o, "end_"), reason: o.reason,
    });
    return {
      data: r,
      message: r.affected.length ? `Block added. ${r.affected.length} booking(s) overlap: ${r.affected.map((a) => a.appointment_no).join(", ")} — flagged and notified; reschedule from “Needs attention”.` : "Block added; no bookings affected",
    };
  }, { revalidate: ["/ma/resources", ...MA] });
}
export async function cancelBlockAction(id: string, reason: string) {
  return runAction(async () => R.cancelBlock(await actorFor("resource.write"), id, reason), { revalidate: ["/ma/resources", ...MA], message: "Block cancelled" });
}
export async function completeBlockAction(id: string) {
  return runAction(async () => R.completeBlock(await actorFor("resource.write"), id), { revalidate: ["/ma/resources", ...MA], message: "Block completed" });
}

// ------------------------------------------------------------------ rosters

const RP = ["/ma/rosters", "/ma"];
export async function addShiftAction(kind: RO.RosterKind, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => RO.addShift(await actorFor("roster.write"), kind, {
    personId: o.personId, date: o.date, start: o.start, end: o.end, breakStart: o.breakStart, breakEnd: o.breakEnd, shiftType: o.shiftType, roomId: o.roomId, notes: o.notes,
  }), { revalidate: RP, message: "Shift added" });
}
export async function editShiftAction(kind: RO.RosterKind, id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await RO.editShift(await actorFor("roster.write"), kind, id, { start: o.start, end: o.end, breakStart: o.breakStart, breakEnd: o.breakEnd, shiftType: o.shiftType, notes: o.notes });
    return { message: r.affected.length ? `Shift updated; ${r.affected.length} booking(s) no longer covered and flagged.` : "Shift updated" };
  }, { revalidate: RP });
}
export async function absenceAction(kind: RO.RosterKind, id: string, status: "leave" | "sick", note: string) {
  return runAction(async () => {
    const r = await RO.markAbsence(await actorFor("roster.write"), kind, id, status, note);
    return { message: r.affected.length ? `Marked ${status}. ${r.affected.length} booking(s) affected: ${r.affected.map((a) => a.appointment_no).join(", ")} — assign a replacement or reschedule.` : `Marked ${status}; no bookings affected` };
  }, { revalidate: [...RP, ...MA] });
}
export async function availableAction(kind: RO.RosterKind, id: string) {
  return runAction(async () => RO.markAvailable(await actorFor("roster.write"), kind, id), { revalidate: RP, message: "Back on roster" });
}
export async function replacementAction(kind: RO.RosterKind, id: string, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await RO.assignReplacement(await actorFor("roster.write"), kind, id, o.replacementId, o.note);
    return { message: `Cover assigned. ${r.moved.length} booking(s) reassigned${r.flagged.length ? `; ${r.flagged.length} could not be (flagged): ${r.flagged.map((f) => f.appointment_no).join(", ")}` : ""}.` };
  }, { revalidate: [...RP, ...MA] });
}
export async function swapAction(kind: RO.RosterKind, fd: FormData) {
  const o = formObject(fd);
  return runAction(async () => {
    const r = await RO.swapShifts(await actorFor("roster.write"), kind, o.rosterA, o.rosterB, o.note);
    return { message: `Shifts swapped. ${r.moved.length} booking(s) moved${r.flagged.length ? `; ${r.flagged.length} flagged` : ""}.` };
  }, { revalidate: [...RP, ...MA] });
}
export async function onCallAction(practitionerId: string, on: boolean) {
  return runAction(async () => RO.toggleOnCall(await actorFor("roster.write"), practitionerId, on), { revalidate: RP, message: on ? "Set on call" : "Removed from on-call" });
}
export async function syncAvailabilityAction() {
  return runAction(async () => RO.syncAllAvailability(await actorFor("roster.write")), { revalidate: RP });
}
