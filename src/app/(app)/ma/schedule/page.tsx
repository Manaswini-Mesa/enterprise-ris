import Link from "next/link";
import { FilterBar } from "@/components/client";
import { Badge, Card, cx, EmptyState, LinkButton, PageHeader, Table, Td, Th } from "@/components/ui";
import { addDaysStr, fmtWeekday, localDateStr, zonedInstant } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { dragRescheduleAction } from "../actions";
import { DayCalendar, type CalAppt, type CalBlock, type CalCol } from "../_components/day-calendar";

type SP = { view?: string; by?: string; date?: string; modality?: string; room?: string };
const MOVABLE = ["BOOKED", "CONFIRMED", "REMINDER_SENT", "ON_HOLD", "NO_SHOW"];

function weekStart(d: string) {
  const dow = new Date(`${d}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDaysStr(d, -((dow + 6) % 7)); // Monday
}

export default async function SchedulePage({ searchParams }: { searchParams: Promise<SP> }) {
  const actor = await requireActor("schedule.read");
  const sp = await searchParams;
  const view = ["day", "week", "month"].includes(sp.view ?? "") ? sp.view! : "day";
  const by = ["room", "modality", "doctor", "technician"].includes(sp.by ?? "") ? sp.by! : "room";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(sp.date ?? "") ? sp.date! : localDateStr();
  const H = actor.hospitalId;
  const rooms = await db.query<{ id: string; code: string; name: string; modality_id: string; maintenance_status: string; open_time: string; close_time: string }>(
    "SELECT id, code, name, modality_id, maintenance_status, open_time, close_time FROM rooms WHERE hospital_id=$1 AND is_active ORDER BY code", [H]);
  const mods = await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id");
  const roomMods = await db.query<{ room_id: string; modality_id: string }>("SELECT DISTINCT room_id, modality_id FROM equipment WHERE hospital_id=$1", [H]);
  const fRooms = rooms.filter((r) => (!sp.room || r.id === sp.room) && (!sp.modality || roomMods.some((m) => m.room_id === r.id && m.modality_id === sp.modality)));

  let from = date, to = date;
  if (view === "week") { from = weekStart(date); to = addDaysStr(from, 6); }
  if (view === "month") { from = `${date.slice(0, 8)}01`; to = addDaysStr(`${addDaysStr(from, 32).slice(0, 8)}01`, -1); }
  const appts = await db.query<{
    id: string; appointment_no: string; status: string; start_at: Date; end_at: Date; room_id: string; radiologist_id: string | null; technician_id: string | null;
    patient: string; procedure: string; modality_id: string; priority: string; needs_review: boolean; day: string;
  }>(
    `SELECT a.id, a.appointment_no, a.status, a.start_at, a.end_at, a.room_id, a.radiologist_id, a.technician_id, p.full_name patient, pr.name procedure,
       pr.modality_id, o.priority, a.needs_review, to_char((a.start_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS day
     FROM appointments a JOIN patients p ON p.id=a.patient_id JOIN procedures pr ON pr.id=a.procedure_id JOIN radiology_orders o ON o.id=a.order_id
     WHERE a.hospital_id=$1 AND (a.start_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date AND a.status <> 'RESCHEDULED'
       AND a.room_id = ANY($4::uuid[]) ${sp.modality ? "AND pr.modality_id=$5" : ""}
     ORDER BY a.start_at`, sp.modality ? [H, from, to, fRooms.map((r) => r.id), sp.modality] : [H, from, to, fRooms.map((r) => r.id)]);

  const q = (o: Partial<SP>) => {
    const n = new URLSearchParams(Object.entries({ ...sp, view, by, date, ...o }).filter(([, v]) => v) as [string, string][]);
    return `/ma/schedule?${n.toString()}`;
  };
  const step = view === "day" ? 1 : view === "week" ? 7 : 0;
  const prev = view === "month" ? `${addDaysStr(from, -1).slice(0, 8)}01` : addDaysStr(date, -step);
  const next = view === "month" ? addDaysStr(to, 1) : addDaysStr(date, step);

  // ---------- day view
  let dayBody: React.ReactNode = null;
  if (view === "day") {
    const dayStart = +zonedInstant(date, "00:00");
    const toMin = (d: Date) => Math.round((+new Date(d) - dayStart) / 60_000);
    let cols: CalCol[] = [];
    let colOf: (a: (typeof appts)[number]) => string;
    if (by === "room") {
      cols = fRooms.map((r) => ({ id: r.id, roomId: r.id, label: `${r.code} · ${r.name}`, sub: `${r.open_time.slice(0, 5)}–${r.close_time.slice(0, 5)}${r.maintenance_status !== "operational" ? ` · ${r.maintenance_status}` : ""}` }));
      colOf = (a) => a.room_id;
    } else if (by === "modality") {
      const ms = mods.filter((m) => (!sp.modality || m.id === sp.modality) && roomMods.some((x) => x.modality_id === m.id && fRooms.some((r) => r.id === x.room_id)));
      cols = ms.map((m) => ({ id: m.id, label: m.name }));
      colOf = (a) => a.modality_id;
    } else {
      const doctor = by === "doctor";
      const people = await db.query<{ id: string; full_name: string; shift: string | null; status: string | null }>(
        doctor
          ? `SELECT p.id, p.full_name, to_char(r.start_at AT TIME ZONE 'Asia/Kolkata','HH24:MI')||'–'||to_char(r.end_at AT TIME ZONE 'Asia/Kolkata','HH24:MI') shift, r.status
             FROM practitioners p LEFT JOIN doctor_rosters r ON r.practitioner_id=p.id AND r.work_date=$2 AND r.status<>'cancelled' WHERE p.hospital_id=$1 ORDER BY p.full_name`
          : `SELECT s.id, s.full_name, to_char(r.start_at AT TIME ZONE 'Asia/Kolkata','HH24:MI')||'–'||to_char(r.end_at AT TIME ZONE 'Asia/Kolkata','HH24:MI') shift, r.status
             FROM staff s LEFT JOIN technician_rosters r ON r.staff_id=s.id AND r.work_date=$2 AND r.status<>'cancelled' WHERE s.hospital_id=$1 AND s.kind='technician' ORDER BY s.full_name`,
        [H, date]);
      const key = doctor ? "radiologist_id" : "technician_id";
      cols = people.filter((p) => p.shift || appts.some((a) => a[key] === p.id))
        .map((p) => ({ id: p.id, label: p.full_name, sub: p.shift ? `${p.shift}${p.status && p.status !== "scheduled" ? ` · ${p.status}` : ""}` : "Not rostered" }));
      cols.push({ id: "none", label: "Unassigned" });
      colOf = (a) => a[key] ?? "none";
    }
    const calAppts: CalAppt[] = appts.map((a) => ({
      id: a.id, col: colOf(a), roomId: a.room_id, start: toMin(a.start_at), end: toMin(a.end_at), status: a.status, patient: a.patient, procedure: a.procedure,
      no: a.appointment_no, priority: a.priority, movable: MOVABLE.includes(a.status), review: a.needs_review,
    }));
    const rawBlocks = await db.query<{ room_id: string | null; eq_room: string | null; eq_mod: string | null; kind: string; reason: string; start_at: Date; end_at: Date; eq_name: string | null }>(
      `SELECT m.room_id, e.room_id eq_room, e.modality_id eq_mod, m.kind, m.reason, m.start_at, m.end_at, e.name eq_name FROM equipment_maintenance m
       LEFT JOIN equipment e ON e.id=m.equipment_id WHERE m.hospital_id=$1 AND m.status='active' AND m.start_at < $3 AND m.end_at > $2`,
      [H, new Date(dayStart), new Date(dayStart + 86_400_000)]);
    const blocks: CalBlock[] = [];
    for (const b of rawBlocks) {
      const lbl = `${label(b.kind)}${b.eq_name ? ` · ${b.eq_name}` : ""}: ${b.reason}`;
      const s = toMin(b.start_at), e = toMin(b.end_at);
      if (by === "room") { const rid = b.room_id ?? b.eq_room; if (rid) blocks.push({ col: rid, start: s, end: e, label: lbl }); }
      if (by === "modality") {
        const m = b.eq_mod ?? rooms.find((r) => r.id === b.room_id)?.modality_id;
        if (m) blocks.push({ col: m, start: s, end: e, label: lbl });
      }
    }
    dayBody = cols.length === 0 ? <EmptyState title="No resources match these filters" /> : (
      <DayCalendar date={date} cols={cols} appts={calAppts} blocks={blocks} byRoom={by === "room"}
        canMove={can(actor, "schedule.write")} canOverride={can(actor, "schedule.override")} move={dragRescheduleAction} />
    );
  }

  // ---------- week view
  let weekBody: React.ReactNode = null;
  if (view === "week") {
    const days = Array.from({ length: 7 }, (_, i) => addDaysStr(from, i));
    const rowsDef = by === "modality"
      ? mods.filter((m) => appts.some((a) => a.modality_id === m.id) || roomMods.some((x) => x.modality_id === m.id && fRooms.some((r) => r.id === x.room_id))).map((m) => ({ id: m.id, label: m.name, match: (a: (typeof appts)[number]) => a.modality_id === m.id }))
      : fRooms.map((r) => ({ id: r.id, label: `${r.code} · ${r.name}`, match: (a: (typeof appts)[number]) => a.room_id === r.id }));
    weekBody = (
      <Card bodyClass="p-0">
        <Table>
          <thead><tr><Th>{by === "modality" ? "Modality" : "Room"}</Th>{days.map((d) => <Th key={d} className="text-center"><Link className="hover:underline" href={q({ view: "day", date: d })}>{fmtWeekday(`${d}T06:30:00Z`)}</Link></Th>)}</tr></thead>
          <tbody>
            {rowsDef.map((r) => (
              <tr key={r.id}>
                <Td className="whitespace-nowrap font-medium text-navy">{r.label}</Td>
                {days.map((d) => {
                  const list = appts.filter((a) => a.day === d && r.match(a));
                  const live = list.filter((a) => !["CANCELLED", "NO_SHOW"].includes(a.status));
                  return (
                    <Td key={d} className="text-center">
                      <Link href={q({ view: "day", date: d, by: by === "modality" ? "modality" : "room" })} className={cx("block rounded px-1 py-1 hover:bg-brand-soft", d === localDateStr() && "ring-1 ring-brand/40")}>
                        <span className="tabular text-base font-semibold text-navy">{live.length}</span>
                        {list.length - live.length > 0 && <span className="block text-[11px] text-crit">{list.length - live.length} cancelled</span>}
                        {list.some((a) => a.needs_review) && <span className="block text-[11px] text-crit">review</span>}
                        {list.some((a) => a.priority === "EMERGENCY") && <span className="block text-[11px] text-warn">emergency</span>}
                      </Link>
                    </Td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
    );
  }

  // ---------- month view
  let monthBody: React.ReactNode = null;
  if (view === "month") {
    const gridStart = weekStart(from);
    const cells = Array.from({ length: 42 }, (_, i) => addDaysStr(gridStart, i)).filter((d, i) => i < 35 || d <= to);
    const hol = await db.query<{ holiday_date: string; name: string }>("SELECT holiday_date, name FROM holidays WHERE hospital_id=$1 AND holiday_date BETWEEN $2 AND $3", [H, from, to]);
    monthBody = (
      <Card bodyClass="p-2">
        <div className="grid grid-cols-7 gap-1 text-xs">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="px-1 py-1 font-semibold text-muted">{d}</div>)}
          {cells.map((d) => {
            const inMonth = d >= from && d <= to;
            const list = appts.filter((a) => a.day === d);
            const live = list.filter((a) => !["CANCELLED", "NO_SHOW"].includes(a.status)).length;
            const h = hol.find((x) => x.holiday_date === d);
            return (
              <Link key={d} href={q({ view: "day", date: d })}
                className={cx("min-h-20 rounded border p-1.5 hover:border-brand", inMonth ? "border-line bg-surface" : "border-transparent bg-canvas text-muted", d === localDateStr() && "ring-1 ring-brand")}>
                <div className="flex justify-between"><span className="font-medium">{Number(d.slice(8))}</span>{h && <Badge tone="warn">{h.name}</Badge>}</div>
                {inMonth && list.length > 0 && <div className="mt-1 space-y-0.5">
                  <div className="tabular text-sm font-semibold text-navy">{live} <span className="text-[11px] font-normal text-muted">booked</span></div>
                  {list.length - live > 0 && <div className="text-[11px] text-crit">{list.length - live} cancelled / no-show</div>}
                </div>}
              </Link>
            );
          })}
        </div>
      </Card>
    );
  }

  const title = view === "day" ? fmtWeekday(`${date}T06:30:00Z`) + ` ${date.slice(0, 4)}` : view === "week" ? `Week of ${from}` : new Date(`${from}T12:00:00Z`).toLocaleString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
  return (
    <div>
      <PageHeader title="Schedule" subtitle={`${title} · ${appts.filter((a) => !["CANCELLED", "NO_SHOW"].includes(a.status)).length} bookings`}
        crumbs={[{ href: "/ma", label: "Medical administration" }, { label: "Schedule" }]}
        actions={<>
          <LinkButton href={q({ date: prev })}>‹ Previous</LinkButton>
          <LinkButton href={q({ date: localDateStr() })}>Today</LinkButton>
          <LinkButton href={q({ date: next })}>Next ›</LinkButton>
        </>} />
      <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
        <div className="inline-flex overflow-hidden rounded-md border border-line bg-surface" role="group" aria-label="View">
          {["day", "week", "month"].map((v) => <Link key={v} href={q({ view: v })} aria-current={view === v ? "page" : undefined}
            className={cx("px-3 py-1.5", view === v ? "bg-brand text-white" : "text-ink hover:bg-brand-soft")}>{label(v)}</Link>)}
        </div>
        {view !== "month" && (
          <div className="inline-flex overflow-hidden rounded-md border border-line bg-surface" role="group" aria-label="Group by">
            {(view === "day" ? ["room", "modality", "doctor", "technician"] : ["room", "modality"]).map((v) => <Link key={v} href={q({ by: v })} aria-current={by === v ? "page" : undefined}
              className={cx("px-3 py-1.5", by === v ? "bg-sidebar text-white" : "text-ink hover:bg-brand-soft")}>By {v}</Link>)}
          </div>
        )}
      </div>
      <FilterBar filters={[
        { name: "date", label: "Date", type: "date" },
        { name: "modality", label: "Modality", type: "select", options: mods.map((m) => ({ value: m.id, label: m.name })) },
        { name: "room", label: "Room", type: "select", options: rooms.map((r) => ({ value: r.id, label: r.code })) },
      ]} />
      {dayBody}{weekBody}{monthBody}
    </div>
  );
}
