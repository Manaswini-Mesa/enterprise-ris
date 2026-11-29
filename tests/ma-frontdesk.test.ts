import { afterAll, describe, expect, it } from "vitest";
import { addMinutes, localDateStr } from "@/lib/time";
import { closeDb, one } from "@/server/db";
import { checkIn, completeScan, confirmPrep, moveTo, startScan, todayBoard } from "@/server/ma/frontdesk";
import { bookAppointment, markNoShow, suggestSlots } from "@/server/ma/scheduling";
import { asUser } from "./helpers";
import { acceptedOrder, futureDate, insertApptNow, slot } from "./ma-fixtures";

type Err = { code: string; message: string };
const err = async (p: Promise<unknown>): Promise<Err> => {
  try { await p; } catch (e) { return e as Err; }
  throw new Error("expected failure");
};

afterAll(closeDb);

/** A same-day booking: via the scheduler when a slot exists today, else a direct fixture insert. */
async function todayAppt(code: string, roomCode: string, startOffsetMin = 5) {
  const ma = await asUser("ma@demo.ris");
  const o = await acceptedOrder(ma, code);
  const sug = await suggestSlots(ma, { procedureId: o.procedureId, date: localDateStr(), patientId: o.patientId, limit: 1 });
  const s0 = sug.slots[0];
  if (s0 && localDateStr(s0.startAt) === localDateStr()) {
    const r = await bookAppointment(ma, { orderId: o.orderId, ...s0 }, "Same-day test booking (prep note)");
    return { id: r.id, order: o };
  }
  return { id: await insertApptNow(o, roomCode, addMinutes(new Date(), startOffsetMin), o.proc.duration_min), order: o };
}

describe("MA front desk journey", () => {
  it("check-in → prep → ready → start scan → complete scan creates a study and a reporting task", async () => {
    const fd = await asUser("frontdesk@demo.ris");
    const tech = await asUser("tech@demo.ris");
    const { id, order } = await todayAppt("XR-CHE", "XR-1");
    expect((await err(checkIn(fd, id, { identityVerified: false, safetyScreening: true }))).code).toBe("VALIDATION");
    const ci = await checkIn(fd, id, { identityVerified: true, safetyScreening: true });
    expect(ci.minutesLate).toBe(0);
    expect(await one("SELECT 1 FROM patient_checkins WHERE appointment_id=$1", [id])).toBeTruthy();
    await moveTo(fd, id, "WAITING");
    await moveTo(fd, id, "READY_FOR_SCAN");
    // Front desk cannot perform scans
    expect((await err(startScan(fd, id))).code).toBe("FORBIDDEN");
    const st = await startScan(tech, id);
    expect(st.studyId).toBeTruthy();
    expect((await one<{ status: string }>("SELECT status FROM radiology_orders WHERE id=$1", [order.orderId]))!.status).toBe("IN_PROGRESS");
    const done = await completeScan(tech, id, { imagesReceived: true });
    const s = await one<{ status: string; images_status: string }>("SELECT status, images_status FROM studies WHERE id=$1", [done.studyId]);
    expect(s).toEqual({ status: "IMAGES_AVAILABLE", images_status: "available" });
    expect(await one("SELECT 1 FROM reporting_tasks WHERE study_id=$1 AND status='UNASSIGNED'", [done.studyId])).toBeTruthy();
    expect((await one<{ status: string }>("SELECT status FROM appointments WHERE id=$1", [id]))!.status).toBe("SCAN_COMPLETED");
    const board = await todayBoard(fd);
    expect(board.some((b) => b.id === id)).toBe(true);
  });

  it("prep-required scan cannot start until preparation is confirmed; images-not-received path", async () => {
    const fd = await asUser("frontdesk@demo.ris");
    const tech = await asUser("tech@demo.ris");
    const { id } = await todayAppt("US-ABD", "US-1");
    await checkIn(fd, id, { identityVerified: true, safetyScreening: true });
    await moveTo(fd, id, "IN_PREPARATION");
    expect((await err(moveTo(fd, id, "READY_FOR_SCAN"))).code).toBe("PREP_INCOMPLETE");
    expect((await err(startScan(tech, id))).code).toBe("PREP_INCOMPLETE");
    await confirmPrep(fd, id, "Fasted 6 h confirmed");
    await moveTo(fd, id, "READY_FOR_SCAN");
    const st = await startScan(tech, id);
    const done = await completeScan(tech, id, { imagesReceived: false });
    expect(done.studyId).toBe(st.studyId);
    const s = await one<{ status: string; images_status: string }>("SELECT status, images_status FROM studies WHERE id=$1", [done.studyId]);
    expect(s).toEqual({ status: "COMPLETED", images_status: "pending" });
    expect(await one("SELECT 1 FROM reporting_tasks WHERE study_id=$1", [done.studyId])).toBeNull();
  });

  it("refuses check-in on the wrong day and no-show before the start time", async () => {
    const ma = await asUser("ma@demo.ris");
    const s = await slot("XR-HND", "XR-1", "XR1", futureDate(12), "11:00");
    const o = await acceptedOrder(ma, "XR-HND");
    const a = await bookAppointment(ma, { orderId: o.orderId, ...s });
    expect((await err(checkIn(ma, a.id, { identityVerified: true, safetyScreening: true }))).message).toMatch(/day of the appointment/);
    expect((await err(markNoShow(ma, a.id))).code).toBe("VALIDATION");
  });
});
