import Link from "next/link";
import { BarChart3, CalendarClock, ScanLine, ShieldCheck, Users } from "lucide-react";
import { Columns } from "@/components/charts";
import { cx } from "@/components/ui";
import { addDaysStr, localDateStr, zonedInstant } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";

export const metadata = { title: "Hospital dashboard" };

type N = Record<string, number>;

function Tile({ label, value, href, tone }: { label: string; value: number | string; href?: string; tone?: "crit" | "warn" | "ok" }) {
  const body = (
    <div className="rounded-lg border border-line bg-surface px-3 py-2.5 transition hover:border-brand/40">
      <div className="text-[10.5px] font-medium uppercase tracking-wide text-muted">{label}</div>
      <div className={cx("mt-0.5 font-[family-name:var(--font-heading)] text-lg font-semibold tabular",
        tone === "crit" ? "text-crit" : tone === "warn" ? "text-warn" : tone === "ok" ? "text-ok" : "text-navy")}>{value}</div>
    </div>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

function Group({ title, href, children }: { title: string; href?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-surface p-3.5 shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
      <div className="mb-2.5 flex items-center justify-between">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">{title}</h2>
        {href && <Link href={href} className="text-[11px] font-medium text-brand hover:underline">Open →</Link>}
      </div>
      {children}
    </section>
  );
}

export default async function HospitalDashboard() {
  const actor = await requireActor();
  const H = actor.hospitalId;
  const today = localDateStr();
  const d0 = zonedInstant(today, "00:00"), d1 = zonedInstant(addDaysStr(today, 1), "00:00");
  const from14 = zonedInstant(addDaysStr(today, -13), "00:00");

  const [ops, rep, qual, rooms, staff, trend, pub] = await Promise.all([
    db.one<N>(`SELECT count(*) FILTER (WHERE status<>'RESCHEDULED')::int total,
        count(*) FILTER (WHERE status IN ('CHECKED_IN','WAITING','IN_PREPARATION','READY_FOR_SCAN'))::int waiting,
        count(*) FILTER (WHERE status='IN_PROGRESS')::int scanning,
        count(*) FILTER (WHERE status='SCAN_COMPLETED')::int done,
        count(*) FILTER (WHERE status IN ('CANCELLED','NO_SHOW'))::int lost,
        count(*) FILTER (WHERE status IN ('BOOKED','CONFIRMED','REMINDER_SENT') AND start_at < now() - interval '15 minutes')::int delayed
      FROM appointments WHERE hospital_id=$1 AND start_at >= $2 AND start_at < $3`, [H, d0, d1]),
    db.one<N>(`SELECT count(*) FILTER (WHERE status='UNASSIGNED')::int unassigned,
        count(*) FILTER (WHERE status IN ('ASSIGNED','IN_PROGRESS','PENDING_VERIFICATION'))::int active,
        count(*) FILTER (WHERE status NOT IN ('COMPLETED','CANCELLED') AND sla_due_at < now())::int overdue,
        (SELECT count(*) FROM critical_findings WHERE hospital_id=$1 AND status<>'RESOLVED')::int critical
      FROM reporting_tasks WHERE hospital_id=$1`, [H]),
    db.one<N>(`SELECT (SELECT count(*) FROM peer_review_cases WHERE hospital_id=$1 AND status NOT IN ('CLOSED','CANCELLED'))::int peer,
        (SELECT count(*) FROM discrepancy_records WHERE hospital_id=$1 AND status IN ('OPEN','UNDER_ADJUDICATION'))::int disc,
        (SELECT count(*) FROM capa_records WHERE hospital_id=$1 AND status<>'CLOSED' AND target_date < CURRENT_DATE)::int capa_overdue,
        (SELECT count(*) FROM incidents WHERE hospital_id=$1 AND status NOT IN ('RESOLVED','CLOSED'))::int incidents`, [H]),
    db.query<{ name: string; status: string; busy: boolean }>(
      `SELECT r.name,
         CASE WHEN EXISTS (SELECT 1 FROM equipment e WHERE e.room_id=r.id AND e.status='down') AND NOT EXISTS (SELECT 1 FROM equipment e WHERE e.room_id=r.id AND e.status='operational') THEN 'down'
              WHEN EXISTS (SELECT 1 FROM equipment e WHERE e.room_id=r.id AND e.status<>'operational') THEN 'partial' ELSE r.maintenance_status END status,
         EXISTS (SELECT 1 FROM appointments a WHERE a.room_id=r.id AND a.status='IN_PROGRESS') busy
       FROM rooms r WHERE r.hospital_id=$1 ORDER BY r.name`, [H]),
    db.one<N>(`SELECT (SELECT count(*) FROM doctor_rosters dr JOIN practitioners p ON p.id=dr.practitioner_id WHERE p.hospital_id=$1 AND dr.status='scheduled' AND now() BETWEEN dr.start_at AND dr.end_at)::int doctors,
        (SELECT count(*) FROM technician_rosters tr JOIN staff s ON s.id=tr.staff_id WHERE s.hospital_id=$1 AND tr.status='scheduled' AND now() BETWEEN tr.start_at AND tr.end_at)::int techs,
        (SELECT count(*) FROM practitioners WHERE hospital_id=$1 AND availability_status<>'available')::int absent`, [H]),
    db.query<{ day: string; n: number }>(
      `SELECT to_char((start_at AT TIME ZONE 'Asia/Kolkata')::date,'MM-DD') AS day, count(*)::int n FROM appointments
       WHERE hospital_id=$1 AND status='SCAN_COMPLETED' AND start_at >= $2 AND start_at < $3 GROUP BY 1 ORDER BY 1`, [H, from14, d1]),
    db.query<{ day: string; n: number }>(
      `SELECT to_char((published_at AT TIME ZONE 'Asia/Kolkata')::date,'MM-DD') AS day, count(*)::int n FROM radiology_reports
       WHERE hospital_id=$1 AND published_at >= $2 AND published_at < $3 GROUP BY 1 ORDER BY 1`, [H, from14, d1]),
  ]);
  const o = ops!, r = rep!, q = qual!, s = staff!;
  const modules = [
    { href: "/ma", label: "Medical Admin", icon: CalendarClock },
    { href: "/radiology", label: "Radiologist", icon: ScanLine },
    { href: "/peer-review", label: "Peer Review", icon: Users },
    { href: "/qa", label: "Quality", icon: ShieldCheck },
    { href: "/analytics", label: "Analytics", icon: BarChart3 },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-navy">Hospital dashboard</h1>
          <p className="text-xs text-muted">{new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p>
        </div>
        <nav className="flex flex-wrap gap-1.5">
          {modules.map((m) => (
            <Link key={m.href} href={m.href} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-ink hover:border-brand/50 hover:text-brand">
              <m.icon className="h-3.5 w-3.5" aria-hidden />{m.label}
            </Link>
          ))}
        </nav>
      </div>

      <Group title="Today" href="/ma/today">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Tile label="Appointments" value={o.total} href="/ma/schedule" />
          <Tile label="Waiting" value={o.waiting} href="/ma/today" />
          <Tile label="In scan" value={o.scanning} href="/ma/today" />
          <Tile label="Completed" value={o.done} tone="ok" />
          <Tile label="Delayed" value={o.delayed} tone={o.delayed ? "warn" : undefined} href="/ma/today" />
          <Tile label="Cancelled / no-show" value={o.lost} />
        </div>
      </Group>

      <div className="grid gap-4 lg:grid-cols-3">
        <Group title="Reporting" href="/radiology/worklist">
          <div className="grid grid-cols-2 gap-2">
            <Tile label="Unassigned" value={r.unassigned} href="/radiology/worklist?assigned=unassigned" tone={r.unassigned ? "warn" : undefined} />
            <Tile label="In progress" value={r.active} href="/radiology/worklist" />
            <Tile label="Overdue" value={r.overdue} href="/radiology/worklist?overdue=1" tone={r.overdue ? "crit" : "ok"} />
            <Tile label="Critical open" value={r.critical} href="/radiology/critical" tone={r.critical ? "crit" : "ok"} />
          </div>
        </Group>
        <Group title="Quality" href="/qa">
          <div className="grid grid-cols-2 gap-2">
            <Tile label="Peer reviews" value={q.peer} href="/peer-review/cases" />
            <Tile label="Discrepancies" value={q.disc} href="/peer-review/discrepancies" tone={q.disc ? "warn" : undefined} />
            <Tile label="CAPA overdue" value={q.capa_overdue} href="/qa/capa" tone={q.capa_overdue ? "crit" : "ok"} />
            <Tile label="Open incidents" value={q.incidents} href="/qa/incidents" tone={q.incidents ? "warn" : undefined} />
          </div>
        </Group>
        <Group title="Resources" href="/ma/resources">
          <ul className="space-y-1.5">
            {rooms.map((rm) => (
              <li key={rm.name} className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-ink">{rm.name}</span>
                <span className={cx("shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                  rm.status === "down" ? "bg-crit-soft text-crit" : rm.status !== "operational" ? "bg-warn-soft text-warn" : rm.busy ? "bg-brand-soft text-brand" : "bg-ok-soft text-ok")}>
                  {rm.status === "down" ? "Down" : rm.status !== "operational" ? "Limited" : rm.busy ? "Scanning" : "Free"}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-2.5 flex gap-3 border-t border-line pt-2 text-[11px] text-muted">
            <span>Doctors on duty <b className="text-navy">{s.doctors}</b></span>
            <span>Technicians <b className="text-navy">{s.techs}</b></span>
            <span>Absent <b className={s.absent ? "text-warn" : "text-navy"}>{s.absent}</b></span>
          </div>
        </Group>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Group title="Scans completed · 14 days" href="/analytics">
          <Columns height={140} data={trend.map((t) => ({ label: t.day, value: t.n }))} />
        </Group>
        <Group title="Reports published · 14 days" href="/analytics?tab=reporting">
          <Columns height={140} data={pub.map((t) => ({ label: t.day, value: t.n }))} />
        </Group>
      </div>
    </div>
  );
}
