import { ActionButton, ActionForm } from "@/components/client";
import { Badge, Card, cx, EmptyState, Field, inputCls, LinkButton, PageHeader, StatusBadge, Tabs } from "@/components/ui";
import { addDaysStr, fmtTime, fmtWeekday, localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { listRoster, type RosterKind } from "@/server/ma/rosters";
import { absenceAction, addShiftAction, availableAction, editShiftAction, onCallAction, replacementAction, swapAction, syncAvailabilityAction } from "../actions";

function monday(d: string) {
  const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
  return addDaysStr(d, -((dow + 6) % 7));
}

export default async function RostersPage({ searchParams }: { searchParams: Promise<{ tab?: string; week?: string }> }) {
  const actor = await requireActor("roster.read");
  const sp = await searchParams;
  const kind: RosterKind = sp.tab === "tech" ? "tech" : "doctor";
  const from = monday(/^\d{4}-\d{2}-\d{2}$/.test(sp.week ?? "") ? sp.week! : localDateStr());
  const to = addDaysStr(from, 6);
  const days = Array.from({ length: 7 }, (_, i) => addDaysStr(from, i));
  const { people, shifts } = await listRoster(actor, kind, from, to);
  const write = can(actor, "roster.write");
  const rooms = kind === "tech" ? await db.query<{ id: string; code: string }>("SELECT id, code FROM rooms WHERE hospital_id=$1 ORDER BY code", [actor.hospitalId]) : [];
  const href = (o: { tab?: string; week?: string }) => `/ma/rosters?tab=${o.tab ?? (kind === "tech" ? "tech" : "doctor")}&week=${o.week ?? from}`;
  const nameOf = (id: string | null) => people.find((p) => p.id === id)?.full_name ?? "—";
  const swapOptions = shifts.filter((s) => s.status === "scheduled" && s.work_date >= localDateStr());

  return (
    <div>
      <PageHeader title="Rosters" subtitle={`Week of ${from} · leave, sickness, swaps and cover update bookings automatically (conflicts are flagged)`}
        crumbs={[{ href: "/ma", label: "Medical administration" }, { label: "Rosters" }]}
        actions={<>
          <LinkButton href={href({ week: addDaysStr(from, -7) })}>‹ Previous week</LinkButton>
          <LinkButton href={href({ week: monday(localDateStr()) })}>This week</LinkButton>
          <LinkButton href={href({ week: addDaysStr(from, 7) })}>Next week ›</LinkButton>
          {write && <ActionButton action={syncAvailabilityAction}>Sync availability</ActionButton>}
        </>} />
      <Tabs tabs={[{ href: href({ tab: "doctor" }), label: "Radiologists", active: kind === "doctor" }, { href: href({ tab: "tech" }), label: "Technicians", active: kind === "tech" }]} />

      {people.length === 0 ? <EmptyState title="No staff found" /> : (
        <div className="mb-4 overflow-x-auto rounded-lg border border-line bg-surface">
          <table className="w-full min-w-[960px] border-collapse text-sm">
            <thead><tr>
              <th className="border-b border-line bg-canvas px-3 py-2 text-left text-xs font-semibold text-muted">{kind === "doctor" ? "Radiologist" : "Technician"}</th>
              {days.map((d) => <th key={d} className={cx("border-b border-l border-line bg-canvas px-2 py-2 text-left text-xs font-semibold", d === localDateStr() ? "text-brand" : "text-muted")}>{fmtWeekday(`${d}T06:30:00Z`)}</th>)}
            </tr></thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.id} className="align-top">
                  <td className="border-b border-line px-3 py-2">
                    <div className="font-medium text-navy">{p.full_name}</div>
                    <div className="text-xs text-muted">{p.quals.join(", ")}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <StatusBadge status={p.availability_status} />
                      {kind === "doctor" && p.on_call && <Badge tone="info">On call</Badge>}
                    </div>
                    {kind === "doctor" && write && (
                      <div className="mt-1"><ActionButton variant="ghost" action={onCallAction.bind(null, p.id, !p.on_call)}>{p.on_call ? "Remove on-call" : "Set on call"}</ActionButton></div>
                    )}
                  </td>
                  {days.map((d) => {
                    const list = shifts.filter((s) => s.person_id === p.id && s.work_date === d);
                    const covering = shifts.filter((s) => s.replacement_id === p.id && s.work_date === d);
                    return (
                      <td key={d} className={cx("border-b border-l border-line px-2 py-1.5", d === localDateStr() && "bg-brand-soft/30")}>
                        {list.length === 0 && covering.length === 0 && <span className="text-xs text-muted">Off</span>}
                        {list.map((s) => (
                          <div key={s.id} className={cx("mb-1 rounded border px-1.5 py-1 text-xs", s.status === "scheduled" ? "border-line" : "border-crit/30 bg-crit-soft/40")}>
                            <div className="tabular font-medium">{fmtTime(s.start_at)}–{fmtTime(s.end_at)}</div>
                            <div className="text-muted">{label(s.shift_type)}{s.room ? ` · ${s.room}` : ""}{s.break_start ? ` · break ${fmtTime(s.break_start)}` : ""}</div>
                            {s.status !== "scheduled" && <StatusBadge status={s.status} />}
                            {s.replacement_id && <div className="text-ok">Cover: {s.replacement_name}</div>}
                            {s.bookings > 0 && <div className={s.status !== "scheduled" && !s.replacement_id ? "text-crit" : "text-muted"}>{s.bookings} booking{s.bookings > 1 ? "s" : ""}</div>}
                            {s.notes && <div className="truncate text-muted" title={s.notes}>{s.notes}</div>}
                            {write && d >= addDaysStr(localDateStr(), -1) && (
                              <details className="mt-1"><summary className="cursor-pointer text-brand">Manage</summary>
                                <div className="mt-1 flex flex-col items-start gap-1">
                                  {s.status === "scheduled" ? <>
                                    <ActionButton variant="ghost" action={absenceAction.bind(null, kind, s.id, "sick")} reasonLabel="Sickness note">Mark sick</ActionButton>
                                    <ActionButton variant="ghost" action={absenceAction.bind(null, kind, s.id, "leave")} reasonLabel="Leave note">Mark leave</ActionButton>
                                    <ActionForm action={editShiftAction.bind(null, kind, s.id)} submitLabel="Save times" className="w-44">
                                      <div className="grid grid-cols-2 gap-1">
                                        <input type="time" name="start" defaultValue={fmtTime(s.start_at)} className={inputCls} aria-label="Start" />
                                        <input type="time" name="end" defaultValue={fmtTime(s.end_at)} className={inputCls} aria-label="End" />
                                        <input type="time" name="breakStart" defaultValue={s.break_start ? fmtTime(s.break_start) : ""} className={inputCls} aria-label="Break start" />
                                        <input type="time" name="breakEnd" defaultValue={s.break_end ? fmtTime(s.break_end) : ""} className={inputCls} aria-label="Break end" />
                                      </div>
                                    </ActionForm>
                                  </> : <>
                                    {!s.replacement_id && <ActionButton variant="ghost" action={availableAction.bind(null, kind, s.id)}>Back on duty</ActionButton>}
                                    {!s.replacement_id && (
                                      <ActionForm action={replacementAction.bind(null, kind, s.id)} submitLabel="Assign cover" className="w-44">
                                        <select name="replacementId" className={inputCls} required aria-label="Replacement">
                                          {people.filter((x) => x.id !== p.id).map((x) => <option key={x.id} value={x.id}>{x.full_name}</option>)}
                                        </select>
                                        <input name="note" className={inputCls} placeholder="Note" aria-label="Note" />
                                      </ActionForm>
                                    )}
                                  </>}
                                </div>
                              </details>
                            )}
                          </div>
                        ))}
                        {covering.map((s) => <div key={`c${s.id}`} className="mb-1 rounded border border-ok/30 bg-ok-soft px-1.5 py-1 text-xs">Covering {nameOf(s.person_id)} {fmtTime(s.start_at)}–{fmtTime(s.end_at)}</div>)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {write && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Add shift">
            <ActionForm action={addShiftAction.bind(null, kind)} submitLabel="Add shift" resetOnSuccess>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Person" required><select name="personId" className={inputCls} required>{people.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></Field>
                <Field label="Date" required><input type="date" name="date" defaultValue={from} className={inputCls} required /></Field>
                <Field label="Start" required><input type="time" name="start" defaultValue="07:00" className={inputCls} required /></Field>
                <Field label="End" required hint="Earlier than start = overnight"><input type="time" name="end" defaultValue="17:00" className={inputCls} required /></Field>
                <Field label="Break start"><input type="time" name="breakStart" defaultValue="13:00" className={inputCls} /></Field>
                <Field label="Break end"><input type="time" name="breakEnd" defaultValue="13:30" className={inputCls} /></Field>
                <Field label="Shift type"><select name="shiftType" className={inputCls}>{["day", "evening", "night", "on_call"].map((t) => <option key={t} value={t}>{label(t)}</option>)}</select></Field>
                {kind === "tech" && <Field label="Room"><select name="roomId" className={inputCls}><option value="">Any</option>{rooms.map((r) => <option key={r.id} value={r.id}>{r.code}</option>)}</select></Field>}
              </div>
            </ActionForm>
          </Card>
          <Card title="Swap shifts">
            {swapOptions.length < 2 ? <EmptyState title="Not enough upcoming shifts this week to swap" /> : (
              <ActionForm action={swapAction.bind(null, kind)} submitLabel="Swap shifts">
                <p className="text-xs text-muted">The two people exchange shifts. Bookings follow the shift when the incoming person is qualified and free; otherwise they are flagged.</p>
                {(["rosterA", "rosterB"] as const).map((n, i) => (
                  <Field key={n} label={i === 0 ? "Shift A" : "Shift B"} required>
                    <select name={n} className={inputCls} required>
                      {swapOptions.map((s) => <option key={s.id} value={s.id}>{nameOf(s.person_id)} · {s.work_date} {fmtTime(s.start_at)}–{fmtTime(s.end_at)}</option>)}
                    </select>
                  </Field>
                ))}
                <Field label="Reason" required><input name="note" className={inputCls} required /></Field>
              </ActionForm>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
