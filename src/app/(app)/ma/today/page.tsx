import Link from "next/link";
import { DataTable, FilterBar } from "@/components/client";
import { Badge, PageHeader, PriorityBadge, StatusBadge } from "@/components/ui";
import { fmtTime, localDateStr } from "@/lib/time";
import { APPOINTMENT_FLOW, label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { todayBoard } from "@/server/ma/frontdesk";
import { ApptActions } from "../_components/appt-actions";

const GROUPS: Record<string, string[]> = {
  CHECKED_IN: ["CHECKED_IN"], WAITING: ["WAITING", "IN_PREPARATION", "READY_FOR_SCAN", "CHECKED_IN"], CANCELLED: ["CANCELLED", "NO_SHOW"],
};

export default async function TodayPage({ searchParams }: { searchParams: Promise<{ room?: string; status?: string; priority?: string }> }) {
  const actor = await requireActor("schedule.read");
  const sp = await searchParams;
  const rooms = await db.query<{ id: string; code: string; name: string }>("SELECT id, code, name FROM rooms WHERE hospital_id=$1 ORDER BY code", [actor.hospitalId]);
  const all = await todayBoard(actor, { roomId: sp.room });
  const statuses = sp.status ? GROUPS[sp.status] ?? [sp.status] : null;
  const rows = all.filter((a) => (!statuses || statuses.includes(a.status)) && (!sp.priority || a.priority === sp.priority));
  const counts = Object.keys(APPOINTMENT_FLOW).map((s) => [s, all.filter((a) => a.status === s).length] as const).filter(([, n]) => n);

  return (
    <div>
      <PageHeader title="Today's patients" subtitle={`${localDateStr()} · ${all.length} appointments`}
        crumbs={[{ href: "/ma", label: "Medical administration" }, { label: "Today" }]} />
      <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
        {counts.map(([s, n]) => <Link key={s} href={`/ma/today?status=${s}${sp.room ? `&room=${sp.room}` : ""}`}><StatusBadge status={s} className="cursor-pointer" /> <span className="tabular text-muted">{n}</span></Link>)}
      </div>
      <FilterBar filters={[
        { name: "room", label: "Room", type: "select", options: rooms.map((r) => ({ value: r.id, label: `${r.code} · ${r.name}` })) },
        { name: "status", label: "Status", type: "select", options: Object.keys(APPOINTMENT_FLOW).map((s) => ({ value: s, label: label(s) })) },
        { name: "priority", label: "Priority", type: "select", options: ["ROUTINE", "URGENT", "EMERGENCY"].map((p) => ({ value: p, label: label(p) })) },
      ]} />
      <DataTable exportName="today" searchPlaceholder="Search patient, MRN, procedure…" initialSort={{ key: "time", dir: "asc" }}
        empty="No appointments match these filters."
        columns={[
          { key: "time", label: "Time" }, { key: "patient", label: "Patient" }, { key: "procedure", label: "Exam" }, { key: "room", label: "Room" },
          { key: "staff", label: "Staff" }, { key: "status", label: "Status" }, { key: "actions", label: "Next step" },
        ]}
        rows={rows.map((a) => {
          const late = ["BOOKED", "CONFIRMED", "REMINDER_SENT"].includes(a.status) && +a.start_at < Date.now();
          return {
            id: a.id,
            href: `/ma/appointments/${a.id}`,
            tone: a.needs_review ? "crit" : late ? "warn" : undefined,
            values: { time: fmtTime(a.start_at), patient: `${a.patient} ${a.mrn}`, procedure: a.procedure, room: a.room, status: a.status, staff: `${a.radiologist ?? ""} ${a.technician ?? ""}` },
            cells: {
              time: <span className="tabular">{fmtTime(a.start_at)}<span className="block text-xs text-muted">to {fmtTime(a.end_at)}</span></span>,
              patient: <div><Link href={`/ma/patients/${a.patient_id}`} className="font-medium text-navy hover:underline">{a.patient}</Link>
                <div className="text-xs text-muted">{a.mrn}{a.is_temporary && <> · <Badge tone="warn">Temporary ID</Badge></>}</div></div>,
              procedure: <div>{a.procedure}<div className="mt-0.5 flex flex-wrap gap-1">{a.priority !== "ROUTINE" && <PriorityBadge priority={a.priority} />}
                {a.requires_prep && <Badge tone={a.prep_confirmed ? "ok" : "warn"}>{a.prep_confirmed ? "Prep confirmed" : "Prep needed"}</Badge>}</div></div>,
              room: a.room,
              staff: <div className="text-xs">{a.radiologist ?? <span className="text-warn">No radiologist</span>}<br />{a.technician ?? <span className="text-warn">No technician</span>}</div>,
              status: <div className="space-y-0.5"><StatusBadge status={a.status} />
                {late && <div className="text-xs text-warn">Not arrived</div>}
                {a.minutes_late ? <div className="text-xs text-warn">{a.minutes_late} min late</div> : null}
                {a.needs_review && <div className="text-xs text-crit">Needs review</div>}
                {a.images_status === "pending" && a.status === "SCAN_COMPLETED" && <div className="text-xs text-crit">Images not received</div>}</div>,
              actions: <ApptActions compact actor={actor} a={{ ...a, is_today: true }} />,
            },
          };
        })} />
    </div>
  );
}
