import Link from "next/link";
import { ActionButton, ActionForm, DataTable } from "@/components/client";
import { Card, cx, Field, inputCls, PageHeader, StatusBadge, Tabs } from "@/components/ui";
import { addDaysStr, fmtDateTime, fmtTime, localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { listResources } from "@/server/ma/resources";
import { addBlockAction, cancelBlockAction, completeBlockAction, updateEquipmentAction, updateRoomAction } from "../actions";

export default async function ResourcesPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const actor = await requireActor("resource.read");
  const tab = (await searchParams).tab ?? "rooms";
  const { rooms, equipment, blocks } = await listResources(actor);
  const write = can(actor, "resource.write");
  const live = blocks.filter((b) => b.status === "active" && +new Date(b.end_at) > Date.now());
  const t = (k: string, l: string, n: number) => ({ href: `/ma/resources?tab=${k}`, label: l, active: tab === k, count: n });

  return (
    <div>
      <PageHeader title="Rooms & equipment" subtitle="Operating hours, buffers, status and resource blocks. Blocks never move bookings silently: affected bookings are flagged for rescheduling."
        crumbs={[{ href: "/ma", label: "Medical administration" }, { label: "Rooms & equipment" }]} />
      <Tabs tabs={[t("rooms", "Rooms", rooms.length), t("equipment", "Equipment", equipment.length), t("blocks", "Resource blocks", live.length)]} />

      {tab === "rooms" && (
        <DataTable exportName="rooms" columns={[{ key: "code", label: "Room" }, { key: "mod", label: "Modality" }, { key: "hours", label: "Hours" },
          { key: "buffer", label: "Cleaning buffer", align: "right" }, { key: "status", label: "Status" }, { key: "upcoming", label: "Upcoming bookings", align: "right" }, { key: "edit", label: "Edit" }]}
          rows={rooms.map((r) => ({
            id: r.id, values: { code: r.code, mod: r.modality_id, hours: r.open_time, buffer: r.cleaning_buffer_min, status: r.maintenance_status, upcoming: r.upcoming },
            cells: {
              code: <div><div className="font-medium text-navy">{r.code}</div><div className="text-xs text-muted">{r.name} · {r.branch}</div></div>,
              mod: r.modality_id, hours: `${r.open_time.slice(0, 5)}–${r.close_time.slice(0, 5)}`, buffer: `${r.cleaning_buffer_min} min`,
              status: <div className="space-y-0.5"><StatusBadge status={r.is_active ? r.maintenance_status : "INACTIVE"} /></div>,
              upcoming: <Link className="text-brand hover:underline" href={`/ma/schedule?room=${r.id}&view=week`}>{r.upcoming}</Link>,
              edit: write ? (
                <details><summary className="cursor-pointer text-sm text-brand">Edit</summary>
                  <ActionForm action={updateRoomAction.bind(null, r.id)} className="mt-2 w-72" submitLabel="Save room">
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Opens"><input type="time" name="openTime" defaultValue={r.open_time.slice(0, 5)} className={inputCls} /></Field>
                      <Field label="Closes"><input type="time" name="closeTime" defaultValue={r.close_time.slice(0, 5)} className={inputCls} /></Field>
                      <Field label="Cleaning buffer (min)"><input type="number" min={0} max={120} name="cleaningBufferMin" defaultValue={r.cleaning_buffer_min} className={inputCls} /></Field>
                      <Field label="Status"><select name="maintenanceStatus" defaultValue={r.maintenance_status} className={inputCls}><option value="operational">Operational</option><option value="maintenance">Maintenance</option><option value="down">Down</option></select></Field>
                    </div>
                    <select name="isActive" defaultValue={r.is_active ? "true" : "false"} className={inputCls} aria-label="Active"><option value="true">Active</option><option value="false">Inactive</option></select>
                  </ActionForm>
                </details>) : null,
            },
          }))} />
      )}

      {tab === "equipment" && (
        <DataTable exportName="equipment" columns={[{ key: "code", label: "Equipment" }, { key: "room", label: "Room" }, { key: "mod", label: "Modality" },
          { key: "buffers", label: "Prep / cleaning" }, { key: "status", label: "Status" }, { key: "edit", label: "Edit" }]}
          rows={equipment.map((e) => ({
            id: e.id, values: { code: e.code, room: e.room, mod: e.modality_id, status: e.status, buffers: e.prep_buffer_min },
            cells: {
              code: <div><div className="font-medium text-navy">{e.name}</div><div className="text-xs text-muted">{e.code} · {e.manufacturer} {e.model} · AE {e.ae_title}</div></div>,
              room: e.room, mod: e.modality_id, buffers: `${e.prep_buffer_min} / ${e.cleaning_buffer_min} min`, status: <StatusBadge status={e.status} />,
              edit: write ? (
                <details><summary className="cursor-pointer text-sm text-brand">Edit</summary>
                  <ActionForm action={updateEquipmentAction.bind(null, e.id)} className="mt-2 w-64" submitLabel="Save equipment">
                    <Field label="Status"><select name="status" defaultValue={e.status} className={inputCls}><option value="operational">Operational</option><option value="maintenance">Maintenance</option><option value="down">Down</option></select></Field>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Prep buffer"><input type="number" min={0} max={120} name="prepBufferMin" defaultValue={e.prep_buffer_min} className={inputCls} /></Field>
                      <Field label="Cleaning"><input type="number" min={0} max={120} name="cleaningBufferMin" defaultValue={e.cleaning_buffer_min} className={inputCls} /></Field>
                    </div>
                  </ActionForm>
                </details>) : null,
            },
          }))} />
      )}

      {tab === "blocks" && (
        <div className="grid gap-4 xl:grid-cols-3">
          <div className="xl:col-span-2">
            <DataTable exportName="resource-blocks" empty="No resource blocks in the last 7 days or upcoming." initialSort={{ key: "start", dir: "desc" }}
              columns={[{ key: "kind", label: "Block" }, { key: "target", label: "Resource" }, { key: "start", label: "Window" }, { key: "status", label: "Status" },
                { key: "affected", label: "Bookings affected", align: "right" }, { key: "act", label: "" }]}
              rows={blocks.map((b) => ({
                id: b.id, tone: b.status === "active" && b.affected > 0 ? "crit" : undefined,
                values: { kind: b.kind, target: b.equipment ?? b.room, start: new Date(b.start_at).toISOString(), status: b.status, affected: b.affected },
                cells: {
                  kind: <div><div className="font-medium text-navy">{label(b.kind)}</div><div className="text-xs text-muted">{b.reason}</div></div>,
                  target: b.equipment ?? b.room, start: <span className="whitespace-nowrap">{fmtDateTime(b.start_at)} – {fmtDateTime(b.end_at)}</span>,
                  status: <StatusBadge status={b.status} />,
                  affected: b.affected ? <Link className="text-crit hover:underline" href="/ma?attention=review">{b.affected} — review</Link> : 0,
                  act: write && b.status === "active" ? <div className="flex flex-wrap gap-1">
                    {+new Date(b.start_at) < Date.now() && <ActionButton variant="ghost" action={completeBlockAction.bind(null, b.id)}>Complete</ActionButton>}
                    <ActionButton variant="ghost" action={cancelBlockAction.bind(null, b.id)} reasonLabel="Why is this block cancelled?">Cancel</ActionButton>
                  </div> : null,
                },
              }))} />
          </div>
          {write && (
            <Card title="Add resource block">
              <ActionForm action={addBlockAction} submitLabel="Add block" resetOnSuccess>
                <Field label="Resource" required>
                  <select name="target" className={inputCls} required defaultValue="">
                    <option value="" disabled>Choose…</option>
                    <optgroup label="Whole room">{rooms.map((r) => <option key={r.id} value={`room:${r.id}`}>{r.code} · {r.name}</option>)}</optgroup>
                    <optgroup label="Single unit">{equipment.map((e) => <option key={e.id} value={`equipment:${e.id}`}>{e.room} · {e.name}</option>)}</optgroup>
                  </select>
                </Field>
                <Field label="Type" required>
                  <select name="kind" className={inputCls} defaultValue="maintenance">
                    {["maintenance", "cleaning", "breakdown", "infection_control", "emergency_hold"].map((k) => <option key={k} value={k}>{label(k)}</option>)}
                  </select>
                </Field>
                <div className={cx("grid grid-cols-2 gap-2")}>
                  <Field label="From date" required><input type="date" name="start_date" defaultValue={localDateStr()} className={inputCls} required /></Field>
                  <Field label="Time" required><input type="time" name="start_time" defaultValue="14:00" className={inputCls} required /></Field>
                  <Field label="To date" required><input type="date" name="end_date" defaultValue={localDateStr()} min={localDateStr()} max={addDaysStr(localDateStr(), 365)} className={inputCls} required /></Field>
                  <Field label="Time" required><input type="time" name="end_time" defaultValue="16:00" className={inputCls} required /></Field>
                </div>
                <Field label="Reason" required><textarea name="reason" rows={2} className={inputCls} required minLength={5} /></Field>
                <p className="text-xs text-muted">Bookings overlapping the block are listed, flagged and their staff notified. A breakdown also marks the unit “down”. Current time {fmtTime(new Date())}.</p>
              </ActionForm>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
