import Link from "next/link";
import { Badge, Card, EmptyState, Kpi, LinkButton, PageHeader, StatusBadge, Table, Td, Th, type Tone } from "@/components/ui";
import { fmtDateTime, fmtTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { maKpis, needsAttention, roomStatus } from "@/server/ma/dashboard";

export default async function MaDashboard({ searchParams }: { searchParams: Promise<{ attention?: string }> }) {
  const actor = await requireActor("schedule.read");
  const sp = await searchParams;
  const [k, items, rooms] = [await maKpis(actor), await needsAttention(actor), await roomStatus(actor)];
  const filter = sp.attention;
  const shown = filter === "review" ? items.filter((i) => i.kind === "Conflict") : filter ? items.filter((i) => i.kind.toLowerCase() === filter) : items;
  const kinds = [...new Set(items.map((i) => i.kind))];

  return (
    <div>
      <PageHeader title="Medical administration" subtitle={k.today}
        actions={<>
          {can(actor, "order.write") && <LinkButton href="/ma/orders?new=1" variant="primary">New order</LinkButton>}
          {can(actor, "patient.write") && <LinkButton href="/ma/patients?register=1">Register patient</LinkButton>}
          <LinkButton href="/ma/schedule">Schedule</LinkButton>
        </>} />
      <div className="mb-4 grid gap-3 xl:grid-cols-[1.6fr_1fr_1.2fr]">
        <section className="rounded-xl border border-line bg-surface p-3">
          <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">Patients today</h2>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
            <Kpi label="Booked" value={k.appts.total} href="/ma/today" />
            <Kpi label="Checked in" value={k.appts.checked_in} href="/ma/today?status=CHECKED_IN" />
            <Kpi label="Waiting" value={k.appts.waiting} href="/ma/today?status=WAITING" tone={k.appts.waiting > 5 ? "warn" : undefined} />
            <Kpi label="In scan" value={k.appts.in_scan} href="/ma/today?status=IN_PROGRESS" />
            <Kpi label="Done" value={k.appts.completed} tone="ok" href="/ma/today?status=SCAN_COMPLETED" />
            <Kpi label="Lost" value={k.appts.cancelled + k.appts.no_show} href="/ma/today?status=CANCELLED" />
          </div>
        </section>
        <section className="rounded-xl border border-line bg-surface p-3">
          <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">Resources</h2>
          <div className="grid grid-cols-3 gap-2">
            <Kpi label="Rooms free" value={`${k.rooms.available}/${k.rooms.total}`} tone={k.rooms.down ? "warn" : undefined} href="/ma/resources" />
            <Kpi label="Doctors" value={k.doctorsAvailable} href="/ma/rosters" />
            <Kpi label="Techs" value={k.techniciansAvailable} href="/ma/rosters?tab=tech" />
          </div>
        </section>
        <section className="rounded-xl border border-line bg-surface p-3">
          <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">Work queue</h2>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
            <Kpi label="Delayed" value={k.appts.delayed} tone={k.appts.delayed ? "crit" : undefined} href="/ma?attention=delayed" />
            <Kpi label="To order" value={k.orders.pending} tone={k.orders.validation ? "warn" : undefined} href="/ma/orders?status=UNSCHEDULED" />
            <Kpi label="Unread studies" value={k.unassignedStudies} tone={k.unassignedStudies ? "warn" : undefined} href="/radiology/worklist" />
            <Kpi label="Emergency" value={k.appts.emergency} tone={k.appts.emergency ? "crit" : undefined} href="/ma/today?priority=EMERGENCY" />
            <Kpi label="Review" value={k.needsReview} tone={k.needsReview ? "crit" : undefined} href="/ma?attention=review" />
          </div>
        </section>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2" title={`Needs attention (${shown.length})`} bodyClass="p-0"
          actions={<div className="flex flex-wrap gap-1 text-xs">
            <Link href="/ma" className={!filter ? "font-semibold text-navy" : "text-brand hover:underline"}>All</Link>
            {kinds.map((kd) => <Link key={kd} href={`/ma?attention=${kd === "Conflict" ? "review" : kd.toLowerCase()}`} className="text-brand hover:underline">· {kd}</Link>)}
          </div>}>
          {shown.length === 0 ? <div className="p-4"><EmptyState title="Nothing needs attention">No delayed patients, pending validations or booking conflicts.</EmptyState></div> : (
            <Table>
              <thead><tr><Th>Type</Th><Th>Item</Th><Th>Detail</Th><Th>When</Th></tr></thead>
              <tbody>
                {shown.map((i, n) => (
                  <tr key={n} className="hover:bg-brand-soft/40">
                    <Td><Badge tone={i.severity as Tone}>{i.kind}</Badge></Td>
                    <Td><Link href={i.href} className="font-medium text-navy hover:underline">{i.title}</Link></Td>
                    <Td className="text-muted">{i.detail}</Td>
                    <Td className="whitespace-nowrap text-muted">{fmtDateTime(i.at)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
        <Card title="Rooms now" bodyClass="p-0">
          <ul className="divide-y divide-line">
            {rooms.map((r) => {
              const st = !r.is_active ? "INACTIVE" : r.maintenance_status !== "operational" ? r.maintenance_status.toUpperCase()
                : r.block_kind ? r.block_kind.toUpperCase() : r.current_status === "IN_PROGRESS" ? "IN_PROGRESS" : r.eq_down === r.eq_total ? "DOWN" : "AVAILABLE";
              return (
                <li key={r.id} className="px-4 py-2.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <Link href={`/ma/schedule?by=room&view=day`} className="font-medium text-navy hover:underline">{r.code} <span className="font-normal text-muted">{r.name}</span></Link>
                    <StatusBadge status={st === "IN_PROGRESS" ? "IN_PROGRESS" : st} />
                  </div>
                  <div className="mt-0.5 text-xs text-muted">
                    {r.block_kind && <>{label(r.block_kind)} until {fmtTime(r.block_until)} · </>}
                    {r.eq_down > 0 && r.eq_down < r.eq_total && <>{r.eq_down} of {r.eq_total} units down · </>}
                    {r.current_patient ? <>Now: <Link className="text-brand hover:underline" href={`/ma/appointments/${r.current_appt}`}>{r.current_patient}</Link> ({label(r.current_status)}) · </> : null}
                    {r.next_patient ? <>Next: <Link className="text-brand hover:underline" href={`/ma/appointments/${r.next_appt}`}>{r.next_patient}</Link> {fmtTime(r.next_start)}</> : "No more bookings today"}
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      </div>
    </div>
  );
}
