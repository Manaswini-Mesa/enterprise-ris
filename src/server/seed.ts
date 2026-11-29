import { createHash } from "node:crypto";
import { PERMISSIONS, ROLE_PERMISSIONS, ROLES } from "@/lib/rbac";
import { addDaysStr, addMinutes, localDateStr, localTimeStr, zonedInstant } from "@/lib/time";
import type { Queryable } from "./db";
import { JOB_DEFS } from "./jobs/defs";
import { hashPassword } from "./password";
import {
  CRITICALS, FIRST_F, FIRST_M, INDICATIONS, LAST, MODALITIES, OTHER_USERS, PREP, PROCEDURES, RADIOLOGISTS, REFERRERS, ROOMS,
  TECHNICIANS, TEMPLATES,
} from "./seed-catalog";

/**
 * Synthetic demo data generator. Deterministic for a given `now`, internally consistent
 * (no double bookings, timestamps in journey order) and deliberately *not* all-green:
 * overdue tasks, a sick radiologist, a broken PET-CT, missing images, an unacknowledged
 * critical finding, escalated discrepancies, overdue CAPA, etc.
 *
 * Demo password for every account: DEMO_PASSWORD (default "Demo@1234").
 */
export const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? "Demo@1234";
const TZ = "Asia/Kolkata";

type Seeder = Queryable & { tx: <T>(fn: (c: Queryable) => Promise<T>) => Promise<T> };

function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic ids: identical demo data (and links) on every server instance seeded in the same hour. */
const idSeq: Record<string, number> = {};
function detId(table: string) {
  idSeq[table] = (idSeq[table] ?? 0) + 1;
  const h = createHash("sha1").update(`${table}:${idSeq[table]}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function ins(c: Queryable, table: string, row: Record<string, unknown>): Promise<string> {
  if (!("id" in row)) row = { id: detId(table), ...row };
  const keys = Object.keys(row);
  const vals = keys.map((k) => {
    const v = row[k];
    return v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) ? JSON.stringify(v) : v;
  });
  const r = await c.one<{ id: string }>(
    `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`, vals);
  return r!.id;
}

type Interval = [number, number];
const overlaps = (a: Interval, b: Interval) => a[0] < b[1] && b[0] < a[1];

export async function seedDemoData(db: Seeder, nowArg?: Date) {
  for (const k of Object.keys(idSeq)) delete idSeq[k];
  // Anchor to the start of the current hour so concurrently seeded instances produce identical data.
  const now = nowArg ?? new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
  const rand = mulberry32(20261129);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
  const between = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
  const today = localDateStr(now, TZ);
  const year = Number(today.slice(0, 4));
  const counters: Record<string, number> = {};
  const no = (p: string) => {
    counters[p] = (counters[p] ?? 0) + 1;
    return `${p}-${year}-${String(counters[p]).padStart(6, "0")}`;
  };
  const pwHash = await hashPassword(DEMO_PASSWORD);

  await db.tx(async (c) => {
    // ------------------------------------------------------------ organisation
    const H = await ins(c, "hospitals", { code: "NMH", name: "Northgate Multispeciality Hospital (Demo)", timezone: TZ });
    const branches = [
      await ins(c, "branches", { hospital_id: H, name: "Main Campus", city: "Bengaluru", timezone: TZ }),
      await ins(c, "branches", { hospital_id: H, name: "City Diagnostic Centre", city: "Bengaluru", timezone: TZ }),
    ];
    const dept = [
      await ins(c, "departments", { hospital_id: H, branch_id: branches[0], code: "RAD", name: "Radiology & Imaging" }),
      await ins(c, "departments", { hospital_id: H, branch_id: branches[1], code: "RAD-CDC", name: "Radiology (City Diagnostic Centre)" }),
    ];

    // ------------------------------------------------------------ RBAC
    for (const [id, name] of Object.entries(ROLES)) await c.query("INSERT INTO roles (id,name) VALUES ($1,$2)", [id, name]);
    for (const [id, [module, description]] of Object.entries(PERMISSIONS)) {
      await c.query("INSERT INTO permissions (id,module,description) VALUES ($1,$2,$3)", [id, module, description]);
    }
    for (const [role, perms] of Object.entries(ROLE_PERMISSIONS)) {
      for (const p of perms) await c.query("INSERT INTO role_permissions VALUES ($1,$2)", [role, p]);
    }
    const userByEmail: Record<string, string> = {};
    const mkUser = async (name: string, email: string, roles: string[]) => {
      const id = await ins(c, "users", { hospital_id: H, email, full_name: name, password_hash: pwHash });
      for (const r of roles) await c.query("INSERT INTO user_roles VALUES ($1,$2)", [id, r]);
      userByEmail[email] = id;
      return id;
    };
    for (const [name, role, email] of OTHER_USERS) await mkUser(name, email, [role]);
    const U = (e: string) => userByEmail[e];

    // ------------------------------------------------------------ modalities, rooms, equipment
    for (const [id, name, dicom] of MODALITIES) await c.query("INSERT INTO modalities VALUES ($1,$2,$3)", [id, name, dicom]);
    type Room = { id: string; code: string; open: string; close: string; buffer: number; eq: { id: string; code: string; modality: string; status: string }[] };
    const rooms: Room[] = [];
    for (const [code, name, mod, open, close, buffer, b, eqs] of ROOMS) {
      const id = await ins(c, "rooms", {
        hospital_id: H, branch_id: branches[b], department_id: dept[b], code, name, modality_id: mod,
        open_time: open, close_time: close, cleaning_buffer_min: buffer, emergency_available: close === "23:59",
        maintenance_status: code === "PET-1" ? "down" : "operational",
      });
      const room: Room = { id, code, open, close, buffer, eq: [] };
      for (const [ecode, ename, emod, avg] of eqs) {
        const status = ecode === "PET1" ? "down" : "operational";
        const eid = await ins(c, "equipment", {
          hospital_id: H, room_id: id, modality_id: emod, code: ecode, name: ename, manufacturer: "Demo Medical Systems",
          model: `${emod}-${ecode}`, ae_title: `NMH_${ecode}`, avg_procedure_min: avg, prep_buffer_min: 5, cleaning_buffer_min: buffer, status,
        });
        room.eq.push({ id: eid, code: ecode, modality: emod, status });
      }
      rooms.push(room);
    }
    const eqByCode = Object.fromEntries(rooms.flatMap((r) => r.eq.map((e) => [e.code, { ...e, room: r }])));
    // Resource blocks: PET-CT breakdown (today → +3d), MR2 maintenance this afternoon, CT cleaning (infection control) yesterday.
    const blocks: { room?: string; eq?: string; s: Date; e: Date }[] = [];
    const block = async (kind: string, roomCode: string | null, eqCode: string | null, s: Date, e: Date, reason: string) => {
      const room = roomCode ? rooms.find((r) => r.code === roomCode)! : null;
      const eq = eqCode ? eqByCode[eqCode] : null;
      await ins(c, "equipment_maintenance", {
        hospital_id: H, room_id: room?.id ?? null, equipment_id: eq?.id ?? null, kind, start_at: s, end_at: e, reason,
        status: e < now ? "completed" : "active", created_by: U("ma@demo.ris"),
      });
      blocks.push({ room: room?.id ?? eq?.room.id, eq: eq?.id, s, e });
    };
    await block("breakdown", null, "PET1", zonedInstant(addDaysStr(today, -1), "15:00"), zonedInstant(addDaysStr(today, 3), "18:00"),
      "Detector cooling fault — vendor engineer visit scheduled (demo)");
    await block("maintenance", null, "MR2", zonedInstant(today, "14:00"), zonedInstant(today, "17:00"), "Quarterly preventive maintenance");
    await block("infection_control", "CT-1", null, zonedInstant(addDaysStr(today, -1), "11:00"), zonedInstant(addDaysStr(today, -1), "11:45"),
      "Terminal cleaning after isolation patient");
    await block("maintenance", null, "MR1", zonedInstant(addDaysStr(today, 2), "07:00"), zonedInstant(addDaysStr(today, 2), "10:00"),
      "Helium level check and coil calibration");

    // ------------------------------------------------------------ templates & procedures
    const tplId: Record<string, string> = {};
    for (const t of TEMPLATES) {
      tplId[t.code] = await ins(c, "report_templates", {
        hospital_id: H, code: t.code, name: t.name, modality_id: t.modality, body_part: t.body,
        sections: { technique: t.technique, findings: t.findings, impression: t.impression, recommendations: t.recommendations ?? "" },
      });
    }
    type Proc = { id: string; code: string; name: string; modality: string; body: string; dur: number; contrast: boolean; prep: boolean; tpl: string };
    const procs: Proc[] = [];
    for (const [code, name, modality, body, dur, contrast, prep, tpl] of PROCEDURES) {
      const prepText = [contrast ? PREP.contrast : null, modality === "US" && prep ? PREP.US : null, modality === "PET" ? PREP.PET : null,
        modality === "MR" ? PREP.MR : null].filter(Boolean).join(" ");
      const id = await ins(c, "procedures", {
        hospital_id: H, code, name, modality_id: modality, body_part: body, duration_min: dur, requires_contrast: contrast,
        requires_prep: prep, prep_instructions: prepText || null, template_id: tplId[tpl],
      });
      procs.push({ id, code, name, modality, body, dur, contrast, prep, tpl });
    }

    // ------------------------------------------------------------ practitioners & technicians
    type Rad = { id: string; name: string; modalities: string[]; senior: boolean; user: string; idx: number };
    const rads: Rad[] = [];
    for (const [i, [name, sub, mods, senior, roles, email]] of RADIOLOGISTS.entries()) {
      const user = await mkUser(name, email, roles);
      const status = i === 5 ? "sick" : i === 8 ? "on_leave" : "available";
      const id = await ins(c, "practitioners", {
        hospital_id: H, user_id: user, full_name: name, specialization: "Radiology", subspecialization: sub, modalities: mods,
        is_senior: senior, max_daily_workload: senior ? 25 : 35, on_call: i === 9, availability_status: status,
      });
      rads.push({ id, name, modalities: mods, senior, user, idx: i });
    }
    type Tech = { id: string; name: string; quals: string[]; room: string; user: string; idx: number };
    const techs: Tech[] = [];
    for (const [i, [name, quals, roomCode, email]] of TECHNICIANS.entries()) {
      const user = await mkUser(name, email, ["TECHNICIAN"]);
      const id = await ins(c, "staff", { hospital_id: H, user_id: user, full_name: name, kind: "technician", qualifications: quals });
      techs.push({ id, name, quals, room: rooms.find((r) => r.code === roomCode)!.id, user, idx: i });
    }
    await ins(c, "staff", { hospital_id: H, user_id: U("frontdesk@demo.ris"), full_name: "Pooja Shetty", kind: "front_desk" });

    // ------------------------------------------------------------ rosters (today-14 … today+14)
    type Shift = { s: number; e: number; bs: number; be: number };
    const radShift: Record<string, Shift | null> = {}; // key `${radId}|${date}`
    const techShift: Record<string, Shift | null> = {};
    for (let d = -45; d <= 14; d++) {
      const date = addDaysStr(today, d);
      for (const r of rads) {
        const off = (d + 49 + r.idx) % 7 === 0;
        const leave = r.idx === 8 && d >= -2 && d <= 4;
        const sick = r.idx === 5 && d === 0;
        const evening = r.idx === 9 || (r.idx === 4 && d % 2 === 0);
        if (off && !leave && !sick) { radShift[`${r.id}|${date}`] = null; continue; }
        const [st, en] = evening ? ["13:00", "22:00"] : ["07:00", "17:00"];
        const s = zonedInstant(date, st), e = zonedInstant(date, en);
        const bs = zonedInstant(date, evening ? "17:30" : "13:00"), be = addMinutes(bs, 30);
        await ins(c, "doctor_rosters", {
          practitioner_id: r.id, work_date: date, start_at: s, end_at: e, break_start: bs, break_end: be,
          shift_type: r.idx === 9 ? "on_call" : evening ? "evening" : "day",
          status: leave ? "leave" : sick ? "sick" : "scheduled",
          notes: leave ? "Annual leave" : sick ? "Called in sick at 06:40" : null,
        });
        radShift[`${r.id}|${date}`] = leave || sick ? null : { s: +s, e: +e, bs: +bs, be: +be };
      }
      for (const t of techs) {
        const off = (d + 49 + t.idx * 2) % 7 === 0;
        if (off) { techShift[`${t.id}|${date}`] = null; continue; }
        const late = Math.floor((d + 49) / 7) % 2 === 1 && t.idx % 2 === 1;
        const [st, en] = late ? ["12:00", "22:00"] : ["06:30", "16:30"];
        const s = zonedInstant(date, st), e = zonedInstant(date, en);
        const bs = zonedInstant(date, late ? "17:00" : "12:00"), be = addMinutes(bs, 30);
        await ins(c, "technician_rosters", {
          staff_id: t.id, room_id: t.room, work_date: date, start_at: s, end_at: e, break_start: bs, break_end: be,
          shift_type: late ? "evening" : "day",
        });
        techShift[`${t.id}|${date}`] = { s: +s, e: +e, bs: +bs, be: +be };
      }
    }
    for (const [d, name] of [[`${year}-12-25`, "Christmas"], [`${year + 1}-01-26`, "Republic Day"], [addDaysStr(today, 9), "Regional holiday (demo)"]]) {
      await ins(c, "holidays", { hospital_id: H, holiday_date: d, name });
    }

    // ------------------------------------------------------------ patients
    type Pat = { id: string; mrn: string; name: string; type: string };
    const pats: Pat[] = [];
    for (let i = 0; i < 50; i++) {
      const female = i % 2 === 1;
      let name = `${pick(female ? FIRST_F : FIRST_M)} ${pick(LAST)}`;
      let dob = `${between(1945, 2015)}-${String(between(1, 12)).padStart(2, "0")}-${String(between(1, 28)).padStart(2, "0")}`;
      let phone = `+91 90000 ${String(10000 + i * 137).slice(0, 5)}`;
      let temp = false;
      if (i === 7) { name = "Anita Sharma"; dob = "1985-03-14"; }
      if (i === 47) { name = "Anitha Sharma"; dob = "1985-03-14"; phone = "+91 90000 99117"; } // probable duplicate of #7
      if (i === 49) { name = "Unknown Male (Emergency)"; dob = ""; phone = ""; temp = true; }
      const [ref, refDept] = pick(REFERRERS);
      const mrn = no("MRN");
      const type = temp ? "EMERGENCY" : i % 9 === 0 ? "IP" : i % 13 === 0 ? "EMERGENCY" : "OP";
      const id = await ins(c, "patients", {
        hospital_id: H, mrn, full_name: name, dob: dob || null, gender: temp ? "unknown" : female ? "female" : "male",
        phone: phone || null, email: temp ? null : `patient${i + 1}@example.invalid`,
        address: temp ? null : `${between(1, 300)}, ${pick(["MG Road", "Jayanagar 4th Block", "Indiranagar", "Whitefield Main Rd", "Malleshwaram 8th Cross"])}, Bengaluru`,
        referring_doctor: ref, referring_department: refDept, patient_type: type,
        clinical_history: temp ? "Brought by ambulance after road traffic collision; unable to give history." : pick(["Hypertension", "Type 2 diabetes", "No significant past history", "Asthma", "Hypothyroidism", "Previous appendicectomy"]),
        allergies: i % 6 === 0 ? "Iodinated contrast (urticaria)" : i % 10 === 3 ? "Penicillin" : "None known",
        safety_info: i % 11 === 0 ? "Cardiac pacemaker (MR-conditional, check before MRI)" : i % 17 === 0 ? "Pregnancy status to be confirmed" : null,
        is_temporary: temp, created_by: U("frontdesk@demo.ris"),
        created_at: addMinutes(now, -between(20, 400) * 1440),
      });
      if (!temp) await ins(c, "patient_identifiers", { patient_id: id, system: "urn:demo:abha", value: `91-${String(1000 + i).padStart(4, "0")}-${String(5000 + i * 7).padStart(4, "0")}-DEMO` });
      pats.push({ id, mrn, name, type });
    }
    for (const [src, dst, reason] of [[47, 7, "Same DOB and similar name"], [46, 12, "Same phone number"], [45, 20, "Registered twice at the front desk"]] as const) {
      await ins(c, "patient_merge_requests", {
        hospital_id: H, source_patient_id: pats[src].id, target_patient_id: pats[dst].id, reason, requested_by: U("frontdesk@demo.ris"),
      });
    }

    // ------------------------------------------------------------ booking engine (in-memory ledger for the seed)
    const ledger: Record<string, Interval[]> = {};
    const free = (key: string, iv: Interval) => !(ledger[key] ?? []).some((x) => overlaps(x, iv));
    const take = (key: string, iv: Interval) => (ledger[key] ??= []).push(iv);
    const inHours = (r: Room, s: Date, e: Date) => {
      if (r.close === "23:59") return true;
      const ls = localTimeStr(s), le = localTimeStr(e);
      return localDateStr(s) === localDateStr(e) && ls >= r.open && le <= r.close;
    };
    const blocked = (r: Room, eqId: string, iv: Interval) =>
      blocks.some((b) => (b.room === r.id || b.eq === eqId) && overlaps([+b.s, +b.e], iv));
    const onShift = (sh: Shift | null | undefined, iv: Interval) =>
      !!sh && iv[0] >= sh.s && iv[1] <= sh.e && !overlaps([sh.bs, sh.be], iv);

    type Slot = { room: Room; eq: Room["eq"][number]; proc: Proc; s: Date; e: Date; rad: Rad | null; tech: Tech | null };
    /** Find a conflict-free slot at/after `start` (step 15 min, up to `maxTries`). */
    function findSlot(start: Date, opts: { modality?: string; roomCodes?: string[]; ignoreBlocks?: boolean; patient?: string; maxTries?: number }): Slot | null {
      for (let t = 0; t < (opts.maxTries ?? 24); t++) {
        const s = addMinutes(start, t * 15);
        const roomOrder = [...rooms].sort(() => rand() - 0.5);
        for (const room of roomOrder) {
          if (opts.roomCodes && !opts.roomCodes.includes(room.code)) continue;
          const eqs = room.eq.filter((e) => (!opts.modality || e.modality === opts.modality) && (opts.ignoreBlocks || e.status === "operational"));
          if (!eqs.length) continue;
          const eq = pick(eqs);
          const cands = procs.filter((p) => p.modality === eq.modality);
          if (!cands.length) continue;
          const proc = pick(cands);
          const e = addMinutes(s, proc.dur);
          const ivRoom: Interval = [+s, +e + room.buffer * 60_000];
          if (!inHours(room, s, e) || !free(`room:${room.id}`, ivRoom)) continue;
          if (!opts.ignoreBlocks && blocked(room, eq.id, ivRoom)) continue;
          if (opts.patient && !free(`pat:${opts.patient}`, [+s, +e])) continue;
          const date = localDateStr(s);
          const iv: Interval = [+s, +e];
          const rad = rads.filter((r) => r.modalities.includes(eq.modality) && onShift(radShift[`${r.id}|${date}`], iv) && free(`rad:${r.id}`, iv))
            .sort(() => rand() - 0.5)[0] ?? null;
          const tech = techs.filter((x) => x.quals.includes(eq.modality) && onShift(techShift[`${x.id}|${date}`], iv) && free(`tech:${x.id}`, iv))
            .sort(() => rand() - 0.5)[0] ?? null;
          if (!rad || !tech) continue;
          return { room, eq, proc, s, e, rad, tech };
        }
      }
      return null;
    }
    const commit = (sl: Slot, patient: string) => {
      take(`room:${sl.room.id}`, [+sl.s, +sl.e + sl.room.buffer * 60_000]);
      take(`pat:${patient}`, [+sl.s, +sl.e]);
      if (sl.rad) take(`rad:${sl.rad.id}`, [+sl.s, +sl.e]);
      if (sl.tech) take(`tech:${sl.tech.id}`, [+sl.s, +sl.e]);
    };

    // ------------------------------------------------------------ orders & appointments
    let patCursor = 0;
    const nextPatient = () => pats[patCursor++ % 49]; // #49 (unknown emergency) handled explicitly
    const ma = U("ma@demo.ris"), fd = U("frontdesk@demo.ris");
    type Made = { orderId: string; apptId: string; slot: Slot; patient: Pat; priority: string; orderNo: string };

    async function createOrder(p: Pat, proc: Proc, priority: string, createdAt: Date, status: string, extra: Record<string, unknown> = {}) {
      const [ref] = pick(REFERRERS);
      const orderNo = no("ORD");
      const id = await ins(c, "radiology_orders", {
        hospital_id: H, order_no: orderNo, patient_id: p.id, procedure_id: proc.id, referring_doctor: ref, body_part: proc.body,
        laterality: ["Knee", "Shoulder", "Hand", "Lower limb"].includes(proc.body) ? pick(["LEFT", "RIGHT"]) : proc.body === "Breast" ? "BILATERAL" : "NA",
        clinical_indication: pick(INDICATIONS[proc.modality] ?? ["Clinical evaluation"]), priority,
        contrast_required: proc.contrast, special_preparation: proc.prep ? "See procedure preparation instructions" : null,
        requested_completion_date: localDateStr(addMinutes(createdAt, priority === "ROUTINE" ? 7 * 1440 : 1440)),
        status, created_by: fd, created_at: createdAt, updated_at: createdAt,
        validated_by: ["NEW", "PENDING_VALIDATION"].includes(status) ? null : ma,
        validated_at: ["NEW", "PENDING_VALIDATION"].includes(status) ? null : addMinutes(createdAt, 20), ...extra,
      });
      return { id, orderNo };
    }
    async function createAppt(o: { id: string }, p: Pat, sl: Slot, status: string, createdAt: Date, extra: Record<string, unknown> = {}) {
      const id = await ins(c, "appointments", {
        hospital_id: H, appointment_no: no("APT"), order_id: o.id, patient_id: p.id, procedure_id: sl.proc.id, room_id: sl.room.id,
        equipment_id: sl.eq.id, radiologist_id: sl.rad?.id ?? null, technician_id: sl.tech?.id ?? null, start_at: sl.s, end_at: sl.e,
        status, prep_confirmed: !sl.proc.prep || !["BOOKED", "CONFIRMED", "REMINDER_SENT", "IN_PREPARATION"].includes(status),
        created_by: ma, created_at: createdAt, updated_at: createdAt,
        ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)),
      });
      const live = !["CANCELLED", "RESCHEDULED", "NO_SHOW"].includes(status);
      const res: [string, string | undefined, number][] = [
        ["room", sl.room.id, sl.room.buffer], ["equipment", sl.eq.id, sl.room.buffer], ["radiologist", sl.rad?.id, 0],
        ["technician", sl.tech?.id, 0], ["patient", p.id, 0],
      ];
      for (const [type, rid, buf] of res) {
        if (!rid) continue;
        await ins(c, "appointment_resources", {
          appointment_id: id, resource_type: type, resource_id: rid, start_at: sl.s, end_at: addMinutes(sl.e, buf), released: !live,
        });
      }
      if (live) commit(sl, p.id);
      return id;
    }

    const histDone: Made[] = [];
    // --- Historical days: 65 appointments, every 5th is cancelled / no-show / rescheduled.
    let k = 0;
    const toReschedule: { orderId: string; patient: Pat; proc: Proc; from: string; priority: string }[] = [];
    for (let d = -45; d <= -1 && k < 110; d++) {
      const date = addDaysStr(today, d);
      const perDay = d >= -7 ? 4 : 2;
      for (let n = 0; n < perDay && k < 110; n++, k++) {
        const p = nextPatient();
        const sl = findSlot(zonedInstant(date, `${String(8 + n * 2).padStart(2, "0")}:${pick(["00", "15", "30", "45"])}`), { patient: p.id, ignoreBlocks: false });
        if (!sl) { k--; continue; }
        const priority = k % 11 === 0 ? "EMERGENCY" : k % 4 === 0 ? "URGENT" : "ROUTINE";
        const created = addMinutes(sl.s, priority === "EMERGENCY" ? -90 : -between(1, 6) * 1440);
        const outcome = k % 5 === 4 ? ["CANCELLED", "NO_SHOW", "RESCHEDULED"][Math.floor(k / 5) % 3] : "SCAN_COMPLETED";
        if (outcome === "SCAN_COMPLETED") {
          const o = await createOrder(p, sl.proc, priority, created, "COMPLETED");
          const late = k % 7 === 0 ? between(5, 25) : 0;
          const a = await createAppt(o, p, sl, "SCAN_COMPLETED", created, {
            actual_start_at: addMinutes(sl.s, late + 3), actual_end_at: addMinutes(sl.e, late + (k % 9 === 0 ? 20 : 2)),
            reminder_sent_at: addMinutes(sl.s, -1440),
          });
          await ins(c, "patient_checkins", { appointment_id: a, checked_in_at: addMinutes(sl.s, late - 20), checked_in_by: fd, minutes_late: late, identity_verified: true, safety_screening_complete: true });
          histDone.push({ orderId: o.id, apptId: a, slot: sl, patient: p, priority, orderNo: o.orderNo });
        } else if (outcome === "CANCELLED") {
          const rebook = k % 2 === 0;
          const o = await createOrder(p, sl.proc, priority, created, rebook ? "ACCEPTED" : "CANCELLED",
            rebook ? {} : { cancel_reason: "Patient cancelled: travelling out of city" });
          await createAppt(o, p, sl, "CANCELLED", created, { cancel_reason: rebook ? "Patient unwell on the day; asked to rebook" : "Patient cancelled: travelling out of city" });
        } else if (outcome === "NO_SHOW") {
          const o = await createOrder(p, sl.proc, priority, created, "ACCEPTED");
          await createAppt(o, p, sl, "NO_SHOW", created, { reminder_sent_at: addMinutes(sl.s, -1440) });
        } else {
          const o = await createOrder(p, sl.proc, priority, created, "SCHEDULED");
          const a = await createAppt(o, p, sl, "RESCHEDULED", created, { cancel_reason: "Rescheduled at patient request" });
          toReschedule.push({ orderId: o.id, patient: p, proc: sl.proc, from: a, priority });
        }
      }
    }

    // --- Today: times relative to `now`.
    type TodaySpec = { offMin: number; status: string; priority?: string };
    const todaySpecs: TodaySpec[] = [
      { offMin: -360, status: "SCAN_COMPLETED" }, { offMin: -330, status: "SCAN_COMPLETED", priority: "EMERGENCY" },
      { offMin: -300, status: "SCAN_COMPLETED" }, { offMin: -270, status: "SCAN_COMPLETED", priority: "URGENT" },
      { offMin: -240, status: "SCAN_COMPLETED" }, { offMin: -180, status: "SCAN_COMPLETED" },
      { offMin: -210, status: "NO_SHOW" }, { offMin: -150, status: "CANCELLED" },
      { offMin: -40, status: "IN_PROGRESS" }, { offMin: -35, status: "IN_PROGRESS", priority: "URGENT" },
      { offMin: -25, status: "CONFIRMED" /* delayed: not checked in */ }, { offMin: -10, status: "READY_FOR_SCAN" },
      { offMin: -5, status: "IN_PREPARATION" }, { offMin: 10, status: "WAITING" }, { offMin: 20, status: "CHECKED_IN" },
      { offMin: 45, status: "CONFIRMED" }, { offMin: 70, status: "REMINDER_SENT" }, { offMin: 95, status: "BOOKED", priority: "EMERGENCY" },
      { offMin: 130, status: "CONFIRMED" }, { offMin: 180, status: "BOOKED" }, { offMin: 240, status: "REMINDER_SENT" }, { offMin: 300, status: "BOOKED" },
    ];
    const todayDone: Made[] = [];
    const todayInProgress: Made[] = [];
    for (const [i, sp] of todaySpecs.entries()) {
      const p = i === 1 ? pats[49] : nextPatient();
      const start = new Date(Math.round(addMinutes(now, sp.offMin).getTime() / 300_000) * 300_000);
      const sl = findSlot(start, { patient: p.id, maxTries: 40, modality: i === 12 ? "US" : undefined });
      if (!sl) continue;
      const priority = sp.priority ?? "ROUTINE";
      const created = addMinutes(sl.s, priority === "EMERGENCY" ? -60 : -between(1, 5) * 1440);
      const orderStatus = sp.status === "SCAN_COMPLETED" ? "COMPLETED" : sp.status === "IN_PROGRESS" ? "IN_PROGRESS"
        : sp.status === "CANCELLED" ? "CANCELLED" : sp.status === "NO_SHOW" ? "ACCEPTED" : "SCHEDULED";
      const o = await createOrder(p, sl.proc, priority, created, orderStatus,
        sp.status === "CANCELLED" ? { cancel_reason: "Last-minute cancellation by patient (phone call 30 min before)" } : {});
      const checkedIn = ["SCAN_COMPLETED", "IN_PROGRESS", "READY_FOR_SCAN", "IN_PREPARATION", "WAITING", "CHECKED_IN"].includes(sp.status);
      const a = await createAppt(o, p, sl, sp.status, created, {
        actual_start_at: ["SCAN_COMPLETED", "IN_PROGRESS"].includes(sp.status) ? addMinutes(sl.s, 4) : null,
        actual_end_at: sp.status === "SCAN_COMPLETED" ? addMinutes(sl.e, 3) : null,
        cancel_reason: sp.status === "CANCELLED" ? "Last-minute cancellation by patient (phone call 30 min before)" : null,
        prep_confirmed: sp.status === "IN_PREPARATION" ? false : undefined,
      });
      if (checkedIn) {
        const late = i === 14 ? 20 : 0;
        await ins(c, "patient_checkins", {
          appointment_id: a, checked_in_at: addMinutes(sl.s, late - 25), checked_in_by: fd, minutes_late: late,
          identity_verified: i !== 1, safety_screening_complete: sp.status !== "IN_PREPARATION",
          notes: i === 1 ? "Temporary identity issued; reconcile when identity is established" : late ? "Arrived 20 min late" : null,
        });
      }
      const made = { orderId: o.id, apptId: a, slot: sl, patient: p, priority, orderNo: o.orderNo };
      if (sp.status === "SCAN_COMPLETED") todayDone.push(made);
      if (sp.status === "IN_PROGRESS") todayInProgress.push(made);
    }
    // Fix appointments whose prep flag defaulted (undefined was inserted as null → keep column default semantics)
    await c.query("UPDATE appointments SET prep_confirmed=false WHERE prep_confirmed IS NULL");

    // --- Future: rebookings of rescheduled appointments + new bookings (incl. one on the broken PET-CT → conflict alert).
    let fut = 0;
    for (const r of toReschedule) {
      const sl = findSlot(zonedInstant(addDaysStr(today, 1 + (fut++ % 6)), "09:30"), { modality: r.proc.modality, patient: r.patient.id, maxTries: 40 });
      if (!sl) continue;
      await createAppt({ id: r.orderId }, r.patient, sl, "BOOKED", now, { rescheduled_from_id: r.from });
    }
    for (let i = 0; i < 7; i++) {
      const p = nextPatient();
      const sl = findSlot(zonedInstant(addDaysStr(today, 1 + (i % 8)), `${String(9 + (i % 6)).padStart(2, "0")}:00`), { patient: p.id, maxTries: 40 });
      if (!sl) continue;
      const o = await createOrder(p, sl.proc, i === 3 ? "URGENT" : "ROUTINE", addMinutes(now, -between(60, 2000)), "SCHEDULED");
      await createAppt(o, p, sl, i === 5 ? "ON_HOLD" : i % 2 ? "CONFIRMED" : "BOOKED", now);
    }
    // Top up future bookings so the demo always has ~100 appointments.
    for (let i = 0, guard = 0; guard < 40; guard++) {
      const n = (await c.one<{ n: number }>("SELECT count(*)::int n FROM appointments"))!.n;
      if (n >= 99) break;
      const p = nextPatient();
      const sl = findSlot(zonedInstant(addDaysStr(today, 1 + (i % 10)), `${String(8 + (i % 9)).padStart(2, "0")}:30`), { patient: p.id, maxTries: 40 });
      i++;
      if (!sl) continue;
      const o = await createOrder(p, sl.proc, "ROUTINE", addMinutes(now, -between(60, 4000)), "SCHEDULED");
      await createAppt(o, p, sl, i % 3 ? "BOOKED" : "CONFIRMED", now);
    }
    {
      const p = nextPatient();
      const sl = findSlot(zonedInstant(addDaysStr(today, 1), "10:00"), { modality: "PET", ignoreBlocks: true, patient: p.id, maxTries: 30 });
      if (sl) {
        const o = await createOrder(p, sl.proc, "URGENT", addMinutes(now, -3000), "SCHEDULED");
        await createAppt(o, p, sl, "CONFIRMED", addMinutes(now, -2900));
      }
    }

    // --- Unscheduled orders in various validation states.
    const unsched: [string, string, Record<string, unknown>][] = [
      ["NEW", "ROUTINE", {}], ["NEW", "URGENT", {}], ["PENDING_VALIDATION", "ROUTINE", {}], ["PENDING_VALIDATION", "ROUTINE", {}],
      ["REQUIRES_CLARIFICATION", "ROUTINE", { clarification_note: "Laterality not specified; clinical indication insufficient for contrast study." }],
      ["ON_HOLD", "ROUTINE", { clarification_note: "Awaiting serum creatinine result before contrast study." }],
      ["ACCEPTED", "URGENT", {}],
      ["CANCELLED", "ROUTINE", { rejection_reason: "Duplicate request — same examination already performed last week.", cancel_reason: "Rejected at validation" }],
    ];
    for (const [i, [status, priority, extra]] of unsched.entries()) {
      await createOrder(nextPatient(), procs[(i * 7) % procs.length], priority, addMinutes(now, -between(30, 2880)), status, extra);
    }

    // ------------------------------------------------------------ studies, tasks, reports
    const sla: Record<string, number> = { ROUTINE: 1440, URGENT: 240, EMERGENCY: 60 };
    const slaFor = (mod: string, pr: string) =>
      pr === "ROUTINE" && ["MR", "PET"].includes(mod) ? 2880 : pr === "ROUTINE" && ["XR", "US"].includes(mod) ? 720 : pr === "EMERGENCY" && mod === "CT" ? 30 : sla[pr];

    let studySeq = 0;
    async function mkStudy(m: Made, status: string, images: string) {
      studySeq++;
      const uid = `2.25.${BigInt("0x" + createHash("sha1").update(`study-${studySeq}-${m.orderNo}`).digest("hex").slice(0, 30)).toString()}`;
      const completed = status === "IN_PROGRESS" ? null : addMinutes(m.slot.e, 3);
      const nSeries = images === "available" ? between(2, 4) : 0;
      const id = await ins(c, "studies", {
        hospital_id: H, study_uid: uid, accession_no: no("ACC"), order_id: m.orderId, appointment_id: m.apptId, patient_id: m.patient.id,
        procedure_id: m.slot.proc.id, modality_id: m.slot.proc.modality, equipment_id: m.slot.eq.id, started_at: addMinutes(m.slot.s, 4),
        completed_at: completed, images_status: images, images_available_at: images === "available" ? addMinutes(completed!, 6) : null,
        num_series: nSeries, num_images: nSeries * 48, status, created_at: addMinutes(m.slot.s, 4),
      });
      for (let s = 0; s < nSeries; s++) {
        await ins(c, "study_series", { study_id: id, series_uid: `${uid}.${s + 1}`, series_number: s + 1, description: `Series ${s + 1}`, modality: m.slot.proc.modality, num_images: 48 });
      }
      return { id, completed: completed! };
    }
    const radsFor = (mod: string, exclude?: string) => rads.filter((r) => r.modalities.includes(mod) && r.id !== exclude && r.idx !== 8);
    const reportRows: { id: string; studyId: string; author: Rad; m: Made; publishedAt: Date | null; status: string; findings: string; impression: string; critical?: boolean }[] = [];

    async function mkReport(m: Made, studyId: string, completed: Date, status: string, author: Rad, j: number, crit?: (typeof CRITICALS)[number]) {
      const tpl = TEMPLATES.find((t) => t.code === m.slot.proc.tpl)!;
      const mins = slaFor(m.slot.proc.modality, m.priority);
      const signDelay = j % 6 === 0 ? Math.round(mins * 1.4) : between(Math.min(30, mins / 2), Math.max(40, Math.round(mins * 0.8)));
      const created = addMinutes(completed, Math.min(20, signDelay / 3));
      const signedAt = ["SIGNED", "FINALIZED", "PUBLISHED"].includes(status) ? addMinutes(completed, signDelay) : null;
      const publishedAt = status === "PUBLISHED" ? addMinutes(signedAt!, between(1, 15)) : null;
      const abnormal = !crit && j % 5 === 2;
      const findings = crit ? `${crit[2]} ${tpl.findings.split(". ").slice(1).join(". ")}` : abnormal
        ? `${tpl.findings} Incidental ${pick(["8 mm simple cyst", "mild degenerative change", "small calcified granuloma", "minimal fatty infiltration"])} noted.`
        : status === "DRAFT" ? tpl.findings.split(". ")[0] + "." : tpl.findings;
      const impression = crit ? crit[3] : abnormal ? `${tpl.impression} Incidental benign finding as described.` : status === "DRAFT" ? "" : tpl.impression;
      const id = await ins(c, "radiology_reports", {
        hospital_id: H, report_no: no("RPT"), study_id: studyId, patient_id: m.patient.id, author_id: author.id,
        verifier_id: status === "PENDING_VERIFICATION" ? rads.find((r) => r.senior && r.id !== author.id)!.id : null,
        template_id: tplId[tpl.code], status, clinical_indication: "As per request form",
        examination: m.slot.proc.name, technique: tpl.technique, comparison: j % 3 === 0 ? "Compared with prior study of the same region." : "None available.",
        findings, impression, recommendations: crit ? "Urgent clinical correlation. Findings communicated to the referring team." : tpl.recommendations ?? "",
        has_critical: !!crit, created_at: created, updated_at: publishedAt ?? signedAt ?? created,
        submitted_at: status === "PENDING_VERIFICATION" ? addMinutes(created, 30) : null,
        signed_at: signedAt, finalized_at: ["FINALIZED", "PUBLISHED"].includes(status) ? signedAt : null, published_at: publishedAt,
        publish_error: status === "FINALIZED" ? "HIS result interface did not acknowledge (simulated timeout). Retry scheduled." : null,
      });
      const content = { findings, impression, technique: tpl.technique };
      await ins(c, "report_versions", { report_id: id, version_no: 1, kind: signedAt ? "signed" : "draft", content, author_user_id: author.user, author_name: author.name, created_at: signedAt ?? created });
      if (signedAt) {
        await ins(c, "report_signatures", {
          report_id: id, version_no: 1, signer_practitioner_id: author.id, signer_user_id: author.user, role: "author",
          content_hash: createHash("sha256").update(JSON.stringify(content)).digest("hex"), signed_at: signedAt,
        });
      }
      reportRows.push({ id, studyId, author, m, publishedAt, status, findings, impression, critical: !!crit });
      return { id, signedAt, publishedAt };
    }
    async function mkTask(studyId: string, m: Made, completed: Date, status: string, assignee: Rad | null) {
      const mins = slaFor(m.slot.proc.modality, m.priority);
      return ins(c, "reporting_tasks", {
        hospital_id: H, study_id: studyId, priority: m.priority, status, assigned_to: assignee?.id ?? null,
        assigned_by: assignee ? U("coordinator@demo.ris") : null, assigned_at: assignee ? addMinutes(completed, 15) : null,
        sla_due_at: addMinutes(completed, mins), created_at: addMinutes(completed, 6),
        completed_at: status === "COMPLETED" ? addMinutes(completed, mins / 2) : null,
      });
    }

    const critPool = [...CRITICALS];
    for (const [j, m] of histDone.entries()) {
      const mod = m.slot.proc.modality;
      if (j === 0) { await mkStudy(m, "COMPLETED", "missing"); continue; }
      if (j === 1) { await mkStudy(m, "IMAGES_AVAILABLE", "available"); continue; } // task never generated (job recovers)
      const author = j % 9 === 0 && radsFor(mod).some((r) => r.idx === 5) ? rads[5] : pick(radsFor(mod).length ? radsFor(mod) : rads);
      if (j <= 9) {
        const assigned = j >= 5 && j <= 7;
        const s = await mkStudy(m, "IMAGES_AVAILABLE", "available");
        await mkTask(s.id, m, s.completed, assigned ? "ASSIGNED" : "UNASSIGNED", assigned ? (j === 6 ? rads[5] : author) : null);
        continue;
      }
      const status = j <= 11 ? "DRAFT" : j <= 13 ? "IN_PROGRESS" : j <= 15 ? "PENDING_VERIFICATION" : j === 16 ? "SIGNED" : j === 17 ? "FINALIZED" : "PUBLISHED";
      let crit: (typeof CRITICALS)[number] | undefined;
      if (status === "PUBLISHED") {
        const ci = critPool.findIndex((x) => x[0] === mod);
        if (ci >= 0) crit = critPool.splice(ci, 1)[0];
      }
      const s = await mkStudy(m, status === "PUBLISHED" ? "REPORTED" : "REPORTING", "available");
      const taskStatus = status === "PUBLISHED" ? "COMPLETED" : status === "PENDING_VERIFICATION" ? "PENDING_VERIFICATION" : "IN_PROGRESS";
      const taskId = await mkTask(s.id, m, s.completed, taskStatus, author);
      const rep = await mkReport(m, s.id, s.completed, status, author, j, crit);
      await c.query("UPDATE radiology_reports SET task_id=$2 WHERE id=$1", [rep.id, taskId]);
      if (status === "PUBLISHED") await c.query("UPDATE reporting_tasks SET completed_at=$2 WHERE id=$1", [taskId, rep.publishedAt]);
    }
    for (const [j, m] of todayDone.entries()) {
      const s = await mkStudy(m, "IMAGES_AVAILABLE", "available");
      const assignee = j === 2 ? pick(radsFor(m.slot.proc.modality).filter((r) => r.idx !== 5)) : null;
      await mkTask(s.id, m, s.completed, assignee ? "ASSIGNED" : "UNASSIGNED", assignee ?? null);
    }
    for (const m of todayInProgress) await mkStudy(m, "IN_PROGRESS", "pending");

    // Sample reporting session for the demo department head (default "All access" identity).
    const sampleRep = await c.one<{ id: string; task_id: string | null }>(
      `SELECT r.id, r.task_id FROM radiology_reports r JOIN studies s ON s.id=r.study_id
       WHERE r.status='IN_PROGRESS' ORDER BY (s.modality_id IN ('MR','CT')) DESC LIMIT 1`);
    if (sampleRep) {
      await c.query("UPDATE radiology_reports SET author_id=$2, findings=$3, impression=$4 WHERE id=$1", [sampleRep.id, rads[0].id,
        "No acute intracranial haemorrhage. Ventricles normal in size. Mild periventricular white-matter change.", ""]);
      if (sampleRep.task_id) await c.query("UPDATE reporting_tasks SET assigned_to=$2 WHERE id=$1", [sampleRep.task_id, rads[0].id]);
    }

    // Addendum on one published report.
    const published = reportRows.filter((r) => r.status === "PUBLISHED");
    const addRep = published.find((r) => !r.critical);
    if (addRep) {
      await c.query("UPDATE radiology_reports SET has_addendum=true, current_version=2 WHERE id=$1", [addRep.id]);
      await ins(c, "report_versions", {
        report_id: addRep.id, version_no: 2, kind: "addendum", reason: "Comparison with outside study received after sign-off",
        content: { addendum: "ADDENDUM: Outside study from 6 months prior reviewed. The described finding is stable. No change to impression." },
        author_user_id: addRep.author.user, author_name: addRep.author.name, created_at: addMinutes(addRep.publishedAt!, 600),
      });
      await ins(c, "report_signatures", {
        report_id: addRep.id, version_no: 2, signer_practitioner_id: addRep.author.id, signer_user_id: addRep.author.user, role: "addendum",
        content_hash: createHash("sha256").update("addendum").digest("hex"), signed_at: addMinutes(addRep.publishedAt!, 600),
      });
    }

    // ------------------------------------------------------------ critical findings
    const crits = published.filter((r) => r.critical);
    for (const [i, r] of crits.entries()) {
      const identified = addMinutes(r.publishedAt!, -10);
      const status = i === 0 ? "RESOLVED" : i === 1 ? "NOTIFIED" : "ESCALATED";
      const cf = await ins(c, "critical_findings", {
        hospital_id: H, report_id: r.id, study_id: r.studyId, patient_id: r.m.patient.id, category: CRITICALS.find((x) => r.impression === x[3])?.[1] ?? "Other critical",
        severity: "critical", description: r.impression, identified_at: identified, identified_by: r.author.id, status,
        escalation_level: i === 2 ? 1 : 0, ack_due_at: addMinutes(identified, 30),
        resolution: i === 0 ? "Patient transferred to neurosurgery; managed conservatively." : null, resolved_at: i === 0 ? addMinutes(identified, 240) : null,
      });
      await ins(c, "critical_notifications", {
        critical_finding_id: cf, notified_person: "Dr. R. Ghosh (Emergency)", notified_role: "Referring doctor", method: "phone",
        notified_at: addMinutes(identified, 5), notified_by: r.author.user,
        acknowledged_at: i === 0 ? addMinutes(identified, 12) : null, acknowledged_by_name: i === 0 ? "Dr. R. Ghosh" : null, read_back: i === 0,
        notes: i === 0 ? "Read-back confirmed" : "Left message with ward nurse; awaiting call-back",
      });
      if (i === 2) {
        await ins(c, "critical_notifications", {
          critical_finding_id: cf, notified_person: "Dr. Meera Iyer", notified_role: "Department head (escalation level 1)", method: "secure_message",
          notified_at: addMinutes(identified, 40), escalation_level: 1, notes: "Auto-escalated: referring doctor did not acknowledge within 30 min",
        });
      }
      // Critical-result studies stay REPORTED until resolved.
      if (status === "RESOLVED") await c.query("UPDATE studies SET status='REPORTED' WHERE id=$1", [r.studyId]);
    }

    // ------------------------------------------------------------ peer review
    const rules = {
      high: await ins(c, "peer_review_rules", { hospital_id: H, name: "High-risk: reports with critical findings", method: "high_risk", blind: true, due_days: 3 }),
      pct: await ins(c, "peer_review_rules", { hospital_id: H, name: "Department 5% random sample", method: "percentage", percentage: 5, blind: true, due_days: 7 }),
      mr: await ins(c, "peer_review_rules", { hospital_id: H, name: "MRI 10% sample", method: "modality", modality_id: "MR", percentage: 10, blind: true, due_days: 7 }),
      weekly: await ins(c, "peer_review_rules", { hospital_id: H, name: "Weekly random sample (10 cases)", method: "random", sample_size: 10, lookback_days: 7, blind: true, due_days: 7 }),
      complaint: await ins(c, "peer_review_rules", { hospital_id: H, name: "Complaint / incident-triggered review", method: "complaint", blind: false, due_days: 2 }),
    };
    const peerStatuses = ["CLOSED", "CLOSED", "CLOSED", "CLOSED", "CLOSED", "CLOSED", "COMPLETED", "COMPLETED", "COMPLETED", "ESCALATED", "ESCALATED",
      "ADJUDICATED", "ASSIGNED", "ASSIGNED", "ASSIGNED", "ASSIGNED", "IN_REVIEW", "IN_REVIEW", "SELECTED", "SELECTED"];
    const levels = ["none", "none", "minor", "none", "minor", "none", "none", "minor", "moderate", "major", "critical", "major"];
    const peerCandidates = [...published].sort((a, b) => (a.critical === b.critical ? 0 : a.critical ? -1 : 1));
    const capaFromPeer: string[] = [];
    for (const [i, status] of peerStatuses.entries()) {
      const r = peerCandidates[i];
      if (!r) break;
      const sel = addMinutes(r.publishedAt!, 60);
      const source = r.critical ? "high_risk" : i === 11 ? "complaint" : i % 3 === 0 ? "random" : "percentage";
      const ruleId = r.critical ? rules.high : source === "complaint" ? rules.complaint : source === "random" ? rules.weekly : rules.pct;
      const caseId = await ins(c, "peer_review_cases", {
        hospital_id: H, case_no: no("PR"), report_id: r.id, study_id: r.studyId, original_radiologist_id: r.author.id, rule_id: ruleId, source,
        selection_reason: r.critical ? "High-risk: report contains a critical finding" : source === "complaint" ? "Referring clinician queried the impression" : source === "random" ? "Weekly random sample" : "5% random sampling",
        blind: source !== "complaint", status, due_at: i === 12 ? addMinutes(now, -1440) : addMinutes(sel, 7 * 1440), created_at: sel,
        closed_at: status === "CLOSED" ? addMinutes(sel, 3 * 1440) : null,
      });
      if (status === "SELECTED") continue;
      const reviewer = (rads.filter((x) => x.id !== r.author.id && x.idx !== 8 && x.idx !== 5 && (x.modalities.includes(r.m.slot.proc.modality) || x.idx === 3))
        .sort((a, b) => (a.idx === 3 ? -1 : b.idx === 3 ? 1 : 0))[i % 3]) ?? rads[1];
      const done = ["CLOSED", "COMPLETED", "ESCALATED", "ADJUDICATED"].includes(status);
      const asg = await ins(c, "peer_review_assignments", {
        case_id: caseId, reviewer_id: reviewer.id, assigned_by: U("head@demo.ris"), method: i % 2 ? "auto" : "manual",
        status: done ? "COMPLETED" : status === "IN_REVIEW" ? "IN_PROGRESS" : "ASSIGNED",
        due_at: i === 12 ? addMinutes(now, -1440) : addMinutes(sel, 7 * 1440), assigned_at: addMinutes(sel, 30), completed_at: done ? addMinutes(sel, 2 * 1440) : null,
      });
      if (!done) continue;
      const lvl = levels[i] ?? "none";
      const resId = await ins(c, "peer_review_results", {
        case_id: caseId, assignment_id: asg, reviewer_id: reviewer.id,
        findings: lvl === "none" ? r.findings : `${r.findings.split(". ")[0]}. ${lvl === "minor" ? "Additional small incidental finding not mentioned." : "A significant finding appears to have been missed (see comments)."}`,
        interpretation: lvl === "none" ? "Agree with interpretation." : "Partly differs from original interpretation.",
        impression: lvl === "none" ? r.impression : `${r.impression} ${lvl === "major" || lvl === "critical" ? "Possible additional significant abnormality requiring follow-up." : "Minor additional observation."}`,
        recommendations: lvl === "none" ? "" : "Clinical correlation and follow-up imaging.", completeness_score: lvl === "none" ? 5 : lvl === "minor" ? 4 : 3,
        submitted_at: addMinutes(sel, 2 * 1440), revealed_at: addMinutes(sel, 2 * 1440 + 1), discrepancy_level: lvl,
        score: { none: 1, minor: 2, moderate: 3, major: 4, critical: 5 }[lvl], disagreement_type: lvl === "none" ? null : lvl === "minor" ? "Incomplete description" : "Perception (missed finding)",
        clinical_significance: lvl === "none" ? "None" : lvl === "minor" || lvl === "moderate" ? "Unlikely to be clinically significant" : "Likely clinically significant",
        potential_impact: lvl === "major" || lvl === "critical" ? "Could alter management" : "No change to management expected",
        comments: lvl === "none" ? "Concordant." : "See differences in findings.", learning_points: lvl === "none" ? null : "Systematic review of all structures in the field of view.",
        escalation_required: ["major", "critical"].includes(lvl), classified_at: addMinutes(sel, 2 * 1440 + 10),
      });
      if (lvl !== "none") {
        const dStatus = status === "ESCALATED" ? (i === 9 ? "UNDER_ADJUDICATION" : "OPEN") : status === "ADJUDICATED" ? "UPHELD" : "CLOSED";
        const discId = await ins(c, "discrepancy_records", {
          hospital_id: H, case_id: caseId, result_id: resId, level: lvl, original_finding: r.impression,
          reviewer_finding: "Reviewer described an additional finding (see review).", status: dStatus,
          adjudicator_id: dStatus === "UNDER_ADJUDICATION" || dStatus === "UPHELD" ? rads[0].id : null,
          adjudication_notes: dStatus === "UPHELD" ? "Senior review confirms the reviewer's finding; discrepancy upheld as major." : null,
          final_level: dStatus === "UPHELD" ? "major" : dStatus === "CLOSED" ? lvl : null,
          learning_points: dStatus === "UPHELD" ? "Use dedicated lung windows on all CT abdomen studies covering lung bases." : null,
          created_at: addMinutes(sel, 2 * 1440 + 10), closed_at: dStatus === "CLOSED" ? addMinutes(sel, 3 * 1440) : null,
        });
        if (dStatus === "UPHELD") capaFromPeer.push(discId);
      }
      if (status === "CLOSED") {
        const openCrit = await c.one("SELECT 1 FROM critical_findings WHERE study_id=$1 AND status<>'RESOLVED'", [r.studyId]);
        if (!openCrit) await c.query("UPDATE studies SET status='CLOSED' WHERE id=$1", [r.studyId]);
      }
    }
    // Published reports never sampled, >2 days old, no open critical → closed.
    await c.query(`UPDATE studies s SET status='CLOSED' FROM radiology_reports r
      WHERE r.study_id=s.id AND s.status='REPORTED' AND r.published_at < $1
      AND NOT EXISTS (SELECT 1 FROM peer_review_cases p WHERE p.study_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM critical_findings f WHERE f.study_id=s.id AND f.status<>'RESOLVED')`, [addMinutes(now, -2 * 1440)]);

    // ------------------------------------------------------------ QA: checklists, audits, findings
    const CHECKS: Record<string, string[]> = {
      documentation: ["Clinical indication documented", "Examination and technique documented", "Comparison stated", "Report signed by radiologist"],
      report_completeness: ["All template sections completed", "Impression answers clinical question", "Recommendations where appropriate"],
      turnaround: ["Report within SLA", "Delay reason documented if late"],
      patient_identification: ["Two identifiers verified at check-in", "Correct patient on images", "Laterality correct"],
      protocol_compliance: ["Correct protocol for indication", "Contrast screening documented", "MRI safety screening documented"],
      critical_communication: ["Critical finding flagged", "Communication documented with name and time", "Read-back recorded", "Within 30 min"],
      equipment_maintenance: ["PM performed on schedule", "Downtime logged", "QC phantom test passed"],
      scheduling_accuracy: ["Correct examination booked", "Correct room/modality", "Preparation instructions given"],
      peer_review_compliance: ["Review completed within due date", "Discrepancy classified", "Learning points recorded"],
    };
    const checklistId: Record<string, string> = {};
    for (const [cat, items] of Object.entries(CHECKS)) {
      checklistId[cat] = await ins(c, "qa_checklists", {
        hospital_id: H, category: cat, name: `${cat.replace(/_/g, " ").replace(/^\w/, (x) => x.toUpperCase())} checklist`,
        items: JSON.stringify(items.map((label, i) => ({ key: `i${i + 1}`, label }))),
      });
    }
    const studyIds = (await c.query<{ id: string }>("SELECT id FROM studies WHERE status IN ('REPORTED','CLOSED') ORDER BY created_at")).map((x) => x.id);
    const auditPlan: [string, string, string, number][] = [
      ["Report completeness — CT", "report_completeness", "CLOSED", -40], ["Critical result communication — Q3", "critical_communication", "CLOSED", -25],
      ["Turnaround time — MRI routine", "turnaround", "COMPLETED", -6], ["Patient identification at check-in", "patient_identification", "COMPLETED", -3],
      ["Contrast screening documentation", "protocol_compliance", "IN_PROGRESS", 4], ["Documentation quality — X-Ray", "documentation", "IN_PROGRESS", 6],
      ["Peer-review compliance — monthly", "peer_review_compliance", "IN_PROGRESS", -1], ["Equipment PM compliance", "equipment_maintenance", "PLANNED", 14],
      ["Scheduling accuracy", "scheduling_accuracy", "PLANNED", 21], ["Ultrasound report audit", "report_completeness", "CANCELLED", 10],
    ];
    const findingIds: string[] = [];
    for (const [i, [title, cat, status, dueOff]] of auditPlan.entries()) {
      const aid = await ins(c, "qa_audits", {
        hospital_id: H, audit_no: no("QA"), title, objective: `Assess ${title.toLowerCase()} against department standard.`, category: cat,
        checklist_id: checklistId[cat], status, auditor_user_id: i % 2 ? U("auditor@demo.ris") : U("qa@demo.ris"), due_date: addDaysStr(today, dueOff),
        period_from: addDaysStr(today, -30), period_to: addDaysStr(today, -1),
        summary: status === "CLOSED" ? "Audit closed; actions tracked via CAPA." : status === "COMPLETED" ? "Fieldwork complete; awaiting closure review." : null,
        cancel_reason: status === "CANCELLED" ? "Merged into the report completeness audit." : null, created_by: U("qa@demo.ris"),
        created_at: addMinutes(now, (dueOff - 20) * 1440), completed_at: ["COMPLETED", "CLOSED"].includes(status) ? addMinutes(now, (dueOff - 2) * 1440) : null,
        closed_at: status === "CLOSED" ? addMinutes(now, dueOff * 1440) : null,
      });
      if (status === "PLANNED" || status === "CANCELLED") continue;
      const sample = studyIds.slice((i * 3) % Math.max(1, studyIds.length - 4), (i * 3) % Math.max(1, studyIds.length - 4) + 4);
      for (const [si, sid] of sample.entries()) {
        await ins(c, "qa_audit_samples", { audit_id: aid, study_id: sid });
        const items = CHECKS[cat];
        const fail = (si + i) % 4 === 1;
        const fid = await ins(c, "qa_findings", {
          audit_id: aid, study_id: sid, checklist_item: items[si % items.length], result: fail ? "fail" : "pass",
          grade: fail ? (i === 1 ? "major" : "minor") : null, description: fail ? "Requirement not met in sampled case." : null,
          evidence: fail && i !== 6 ? "Screenshot of report and audit log reference attached in QA share (demo)." : null,
          status: fail ? (status === "CLOSED" ? "CLOSED" : i === 4 ? "DISPUTED" : "OPEN") : "CLOSED",
          dispute_note: fail && i === 4 ? "Radiologist states screening was documented on paper form." : null, created_by: U("auditor@demo.ris"),
        });
        if (fail) findingIds.push(fid);
      }
    }

    // ------------------------------------------------------------ incidents
    const incPlan: [string, string, string, string, boolean][] = [
      ["incorrect_patient", "high", "Images acquired under wrong accession; corrected before reporting.", "CLOSED", true],
      ["wrong_exam", "medium", "CT chest booked instead of CT chest with contrast.", "RESOLVED", false],
      ["scheduling_conflict", "low", "Two patients called for MRI Suite 2 at 10:30.", "CLOSED", false],
      ["equipment_failure", "high", "PET-CT detector cooling fault; 4 bookings affected.", "INVESTIGATING", false],
      ["reporting_delay", "medium", "Emergency CT reported 52 minutes after SLA overnight.", "INVESTIGATING", false],
      ["report_correction", "medium", "Laterality error in knee MRI report corrected by addendum.", "RESOLVED", true],
      ["critical_communication_failure", "critical", "Critical finding not acknowledged by referring team within 30 min.", "ESCALATED", true],
      ["missing_images", "medium", "Study completed but images not received in PACS.", "REPORTED", false],
      ["scheduling_conflict", "low", "Technician shift ended during an overrunning MRI.", "CLOSED", false],
      ["other", "low", "Patient fell in waiting area; no injury.", "REPORTED", true],
    ];
    const incIds: string[] = [];
    for (const [i, [cat, sev, desc, status, sensitive]] of incPlan.entries()) {
      incIds.push(await ins(c, "incidents", {
        hospital_id: H, incident_no: no("INC"), occurred_at: addMinutes(now, -between(1, 30) * 1440), category: cat, severity: sev, description: desc,
        patient_id: sensitive ? pats[i * 3].id : null, study_id: cat === "missing_images" ? (await c.one<{ id: string }>("SELECT id FROM studies WHERE images_status='missing' LIMIT 1"))?.id ?? null : null,
        is_sensitive: sensitive, reported_by: i % 2 ? U("tech@demo.ris") : U("ma@demo.ris"),
        owner_user_id: ["INVESTIGATING", "ESCALATED", "RESOLVED", "CLOSED"].includes(status) ? U("qa@demo.ris") : null, status,
        investigation: status !== "REPORTED" ? "Timeline reviewed with staff involved." : null,
        resolution: ["RESOLVED", "CLOSED"].includes(status) ? "Corrected and staff briefed." : null,
        preventive_measures: status === "CLOSED" ? "Added a confirmation step in the workflow." : null,
        closed_at: status === "CLOSED" ? addMinutes(now, -between(1, 5) * 1440) : null,
      }));
    }

    // ------------------------------------------------------------ CAPA
    const capaPlan: [string, string, string, number][] = [
      ["audit", "Comparison section left blank in CT reports", "CLOSED", -10], ["audit", "Critical communication read-back not recorded", "VERIFICATION", 3],
      ["incident", "PET-CT cooling fault response time", "IMPLEMENTATION", 5], ["incident", "Overnight emergency CT reporting delays", "ACTION_ASSIGNED", -2],
      ["peer_review", "Missed lung-base findings on CT abdomen", "IMPLEMENTATION", 10], ["audit", "Two-identifier check skipped at check-in", "RISK_ASSESSED", 15],
      ["incident", "Wrong examination booked", "CLOSED", -20], ["audit", "Contrast screening not documented", "IDENTIFIED", 20],
      ["incident", "Critical finding acknowledgement failure", "ACTION_ASSIGNED", -5], ["other", "Waiting-area fall risk", "IMPLEMENTATION", 30],
    ];
    for (const [i, [src, problem, status, due]] of capaPlan.entries()) {
      const owner = i % 3 === 0 ? U("head@demo.ris") : i % 3 === 1 ? U("ma@demo.ris") : U("qa@demo.ris");
      const capaId = await ins(c, "capa_records", {
        hospital_id: H, capa_no: no("CAPA"), source_type: src, source_id: src === "incident" ? incIds[i % incIds.length] : null,
        finding_id: src === "audit" ? findingIds[i % Math.max(1, findingIds.length)] ?? null : null, problem,
        root_cause: status === "IDENTIFIED" ? null : "Process step not enforced by the system; reliance on memory.",
        severity: i % 4 === 1 ? "high" : i === 8 ? "critical" : "medium", risk_assessment: status === "IDENTIFIED" ? null : "Moderate likelihood, moderate impact.",
        corrective_action: ["IDENTIFIED", "RISK_ASSESSED"].includes(status) ? null : "Retrain staff and correct affected records.",
        preventive_action: ["IDENTIFIED", "RISK_ASSESSED"].includes(status) ? null : "Make the field mandatory in the RIS workflow.",
        owner_user_id: owner, target_date: addDaysStr(today, due), status,
        evidence: ["VERIFICATION", "CLOSED"].includes(status) ? "Training attendance sheet; re-audit of 10 cases." : null,
        verification_result: status === "CLOSED" ? "Re-audit: 10/10 compliant." : null, closure_approved_by: status === "CLOSED" ? U("qa@demo.ris") : null,
        escalated: due < 0 && status !== "CLOSED", created_by: U("qa@demo.ris"), created_at: addMinutes(now, (due - 25) * 1440),
        closed_at: status === "CLOSED" ? addMinutes(now, due * 1440) : null,
      });
      if (src === "peer_review" && capaFromPeer[0]) await c.query("UPDATE discrepancy_records SET capa_id=$2 WHERE id=$1", [capaFromPeer[0], capaId]);
    }

    // ------------------------------------------------------------ configuration
    const settings: Record<string, unknown> = {
      "reporting.require_verification": false,
      "reporting.autosave_seconds": 20,
      "critical.ack_minutes": 30,
      "critical.escalation_chain": ["Referring doctor", "Department head", "Medical superintendent"],
      "scheduling.late_threshold_min": 15,
      "scheduling.wait_alert_min": 30,
      "scheduling.overrun_alert_min": 30,
      "orders.pending_alert_hours": 4,
      "orders.emergency_bypass_validation": true,
      "peer.default_due_days": 7,
      "peer.reviewer_max_open": 5,
      "capa.escalate_after_days": 0,
      "demo.mode": true,
      "hospital.timezone": TZ,
    };
    for (const [key, value] of Object.entries(settings)) {
      await c.query("INSERT INTO system_settings (hospital_id, key, value) VALUES ($1,$2,$3)", [H, key, JSON.stringify(value)]);
    }
    for (const [mod, pr, min] of [[null, "ROUTINE", 1440], [null, "URGENT", 240], [null, "EMERGENCY", 60], ["MR", "ROUTINE", 2880], ["PET", "ROUTINE", 2880],
      ["XR", "ROUTINE", 720], ["US", "ROUTINE", 720], ["CT", "EMERGENCY", 30]] as const) {
      await ins(c, "sla_definitions", { hospital_id: H, modality_id: mod, priority: pr, report_minutes: min });
    }
    const integ: [string, string, string, string][] = [
      ["pacs", "Web PACS (Orthanc, open source)", "connected", "Public Orthanc demo PACS (UCLouvain). Synthetic patients use labelled public reference studies."],
      ["dicomweb", "DICOMweb + OHIF / Stone viewers", "connected", "QIDO-RS to orthanc.uclouvain.be/demo; OHIF and Stone Web viewers embedded in the reporting window."],
      ["mwl", "DICOM Modality Worklist", "simulated", "Worklist entries are generated from appointments (demo); no SCP listening."],
      ["hl7", "HL7 v2 (ADT / ORM / ORU)", "pending_configuration", "Message builders implemented; no interface engine configured."],
      ["fhir", "FHIR R4 API", "simulated", "Read-only FHIR resources served from /api/fhir (Patient, ServiceRequest, Appointment, ImagingStudy, DiagnosticReport)."],
      ["email", "Email gateway", "pending_configuration", "Messages are queued as outbound_messages; no SMTP provider configured."],
      ["sms", "SMS gateway", "pending_configuration", "Messages are queued; no SMS provider configured."],
      ["signature", "Digital signature provider", "pending_configuration", "Internal signature hash in use; external e-sign provider not connected."],
    ];
    for (const [kind, name, status, msg] of integ) await ins(c, "integrations", { hospital_id: H, kind, name, status, last_message: msg });
    for (const j of JOB_DEFS) {
      await c.query(`INSERT INTO scheduler_jobs (id, name, job_group, description, cron, timezone) VALUES ($1,$2,$3,$4,$5,$6)`,
        [j.id, j.name, j.group, j.description, j.cron, TZ]);
    }
    for (const [key, value] of Object.entries(counters)) {
      await c.query("INSERT INTO counters (key, value) VALUES ($1,$2)", [`${key}-${year}`, value]);
    }

    // ------------------------------------------------------------ starter notifications + audit trail
    const nf: [string | null, string | null, string, string, string, string][] = [
      [null, "MA", "high", "equipment", "PET-CT Scanner is down", "Breakdown block until " + addDaysStr(today, 3) + ". Review affected bookings."],
      [null, "MA", "normal", "orders", "2 orders awaiting validation", "Review the order queue."],
      [rads[0].user, null, "high", "staffing", "Dr. Farhan Qureshi called in sick", "Their assigned reporting tasks may need reallocation."],
      [null, "QA_MANAGER", "high", "capa", "CAPA overdue", "One or more CAPA records are past target date."],
    ];
    for (const [userId, roleId, priority, category, title, body] of nf) {
      await ins(c, "notifications", { hospital_id: H, user_id: userId, role_id: roleId, priority, category, title, body, created_at: addMinutes(now, -between(5, 300)) });
    }
    await c.query(
      `INSERT INTO audit_logs (hospital_id, user_name, role_id, action, entity_type, summary, details)
       VALUES ($1,'System','ADMIN','system.seed','system','Synthetic demonstration data seeded',$2)`,
      [H, JSON.stringify({ counters, now: now.toISOString() })]);
  });
}
