"use client";

import { useMemo, useState, useTransition } from "react";
import { CalendarSearch, Loader2, ShieldAlert } from "lucide-react";
import { ActionForm, type ActionResult } from "@/components/client";
import { btnCls, cx, Field, inputCls } from "@/components/ui";

type Opt = { id: string; full_name: string; availability_status: string };
type RoomOpt = { id: string; name: string; code: string; maintenance_status: string; equipment: { id: string; name: string; modality_id: string; status: string }[] };
type Slot = {
  startAt: string; endAt: string; roomId: string; roomName: string; equipmentId: string; equipmentName: string;
  radiologistId: string | null; radiologistName: string | null; technicianId: string; technicianName: string;
};
type Conflict = { code: string; message: string; overridable: boolean };

const TZ = "Asia/Kolkata";
const timeOf = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
const dateOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

/**
 * Booking / rescheduling panel: pick a date → conflict-free suggestions, or choose room, scanner,
 * staff and time manually → "Check conflicts" (server-side checkConflicts) → confirm.
 * Overridable conflicts can be overridden with an audited justification by users with schedule.override.
 */
export function BookingPanel(props: {
  mode: "book" | "reschedule";
  orderId?: string; appointmentId?: string; procedureId: string; patientId: string; priority: string; modality: string; requiresPrep: boolean;
  defaultDate: string; rooms: RoomOpt[]; rads: Opt[]; techs: Opt[]; canOverride: boolean;
  initial?: { roomId?: string; equipmentId?: string | null; radiologistId?: string | null; technicianId?: string | null };
  suggest: (procedureId: string, date: string, priority: string, patientId: string | null, excludeAppointmentId?: string) => Promise<ActionResult>;
  preview: (fd: FormData) => Promise<ActionResult>;
  submit: (fd: FormData) => Promise<ActionResult>;
  successHref?: string;
}) {
  const [date, setDate] = useState(props.defaultDate);
  const [time, setTime] = useState("09:00");
  const [roomId, setRoomId] = useState(props.initial?.roomId ?? "");
  const [equipmentId, setEquipmentId] = useState(props.initial?.equipmentId ?? "");
  const [radId, setRadId] = useState(props.initial?.radiologistId ?? "");
  const [techId, setTechId] = useState(props.initial?.technicianId ?? "");
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Conflict[] | null>(null);
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const rooms = useMemo(() => props.rooms.filter((r) => r.equipment.some((e) => e.modality_id === props.modality)), [props.rooms, props.modality]);
  const room = props.rooms.find((r) => r.id === roomId);

  const find = () => start(async () => {
    setConflicts(null);
    const r = await props.suggest(props.procedureId, date, props.priority, props.patientId, props.appointmentId);
    if (!r.ok) { setSlots([]); setNote(r.error ?? "Could not load suggestions."); return; }
    const d = r.data as { slots: Slot[]; note?: string };
    setSlots(d.slots); setNote(d.note ?? null);
  });
  const pick = (s: Slot) => {
    setRoomId(s.roomId); setEquipmentId(s.equipmentId); setRadId(s.radiologistId ?? ""); setTechId(s.technicianId);
    setDate(dateOf(s.startAt)); setTime(timeOf(s.startAt)); setConflicts([]); setCheckErr(null);
  };
  const fields = () => {
    const fd = new FormData();
    if (props.orderId) fd.set("orderId", props.orderId);
    if (props.appointmentId) fd.set("appointmentId", props.appointmentId);
    fd.set("roomId", roomId); fd.set("equipmentId", equipmentId); fd.set("radiologistId", radId); fd.set("technicianId", techId);
    fd.set("date", date); fd.set("time", time);
    return fd;
  };
  const check = () => start(async () => {
    setCheckErr(null);
    const r = await props.preview(fields());
    if (!r.ok) { setConflicts(null); setCheckErr(r.error ?? "Check failed"); return; }
    setConflicts((r.data as { conflicts: Conflict[] }).conflicts);
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Date"><input type="date" className={inputCls} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <button type="button" className={btnCls.secondary} onClick={find} disabled={pending}>
          {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <CalendarSearch className="h-4 w-4" aria-hidden />}Suggest slots
        </button>
      </div>
      {slots && (
        <div>
          {note && <p className="mb-2 text-sm text-muted">{note}</p>}
          {slots.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {slots.map((s) => (
                <button key={s.startAt + s.roomId} type="button" onClick={() => pick(s)}
                  className={cx("rounded-md border px-3 py-2 text-left text-sm hover:border-brand",
                    roomId === s.roomId && date === dateOf(s.startAt) && time === timeOf(s.startAt) ? "border-brand bg-brand-soft" : "border-line bg-surface")}>
                  <div className="font-medium text-navy">{timeOf(s.startAt)}–{timeOf(s.endAt)} · {s.roomName}</div>
                  <div className="text-xs text-muted">{s.equipmentName} · {s.radiologistName ?? "—"} · {s.technicianName}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <ActionForm action={props.submit} canOverride={props.canOverride} submitLabel={props.mode === "book" ? "Confirm booking" : "Confirm reschedule"}
        onSuccessHref={props.successHref ? (d) => `${props.successHref}${typeof d === "string" ? d : ""}` : undefined}
        secondary={<button type="button" className={btnCls.secondary} onClick={check} disabled={pending || !roomId}>Check conflicts</button>}>
        {props.orderId && <input type="hidden" name="orderId" value={props.orderId} />}
        {props.appointmentId && <input type="hidden" name="appointmentId" value={props.appointmentId} />}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Room" required>
            <select name="roomId" className={inputCls} value={roomId} onChange={(e) => { setRoomId(e.target.value); setEquipmentId(""); setConflicts(null); }} required>
              <option value="">Choose…</option>
              {rooms.map((r) => <option key={r.id} value={r.id}>{r.code} · {r.name}{r.maintenance_status !== "operational" ? ` (${r.maintenance_status})` : ""}</option>)}
            </select>
          </Field>
          <Field label="Equipment" hint="Blank = matching scanner in the room">
            <select name="equipmentId" className={inputCls} value={equipmentId} onChange={(e) => { setEquipmentId(e.target.value); setConflicts(null); }}>
              <option value="">Auto</option>
              {room?.equipment.map((e) => <option key={e.id} value={e.id}>{e.name} ({e.modality_id}{e.status !== "operational" ? `, ${e.status}` : ""})</option>)}
            </select>
          </Field>
          <Field label="Start time" required>
            <div className="flex gap-2">
              <input type="date" name="date" className={inputCls} value={date} onChange={(e) => { setDate(e.target.value); setConflicts(null); }} required />
              <input type="time" name="time" step={300} className={cx(inputCls, "w-28")} value={time} onChange={(e) => { setTime(e.target.value); setConflicts(null); }} required />
            </div>
          </Field>
          <Field label="Radiologist">
            <select name="radiologistId" className={inputCls} value={radId} onChange={(e) => { setRadId(e.target.value); setConflicts(null); }}>
              <option value="">Not assigned</option>
              {props.rads.map((r) => <option key={r.id} value={r.id}>{r.full_name}{r.availability_status !== "available" ? ` (${r.availability_status.replace("_", " ")} today)` : ""}</option>)}
            </select>
          </Field>
          <Field label="Technician">
            <select name="technicianId" className={inputCls} value={techId} onChange={(e) => { setTechId(e.target.value); setConflicts(null); }}>
              <option value="">Not assigned</option>
              {props.techs.map((r) => <option key={r.id} value={r.id}>{r.full_name}{r.availability_status !== "available" ? ` (${r.availability_status.replace("_", " ")} today)` : ""}</option>)}
            </select>
          </Field>
          {props.requiresPrep && (
            <Field label="Preparation note" hint="Required for bookings within 24 h">
              <input name="prepNote" className={inputCls} placeholder="e.g. Fasting instructions given by phone" />
            </Field>
          )}
          {props.mode === "reschedule" && (
            <Field label="Reason for change"><input name="reason" className={inputCls} placeholder="e.g. Patient requested later slot" /></Field>
          )}
        </div>
        {checkErr && <p role="alert" className="text-sm text-crit">{checkErr}</p>}
        {conflicts && (
          conflicts.length === 0
            ? <p role="status" className="rounded-md bg-ok-soft px-3 py-2 text-sm text-ok ring-1 ring-inset ring-ok/25">No conflicts: this slot can be booked.</p>
            : (
              <div className="rounded-md bg-warn-soft px-3 py-2 text-sm ring-1 ring-inset ring-warn-fill/30">
                <div className="flex items-center gap-1.5 font-medium text-warn"><ShieldAlert className="h-4 w-4" aria-hidden />{conflicts.length} conflict{conflicts.length > 1 ? "s" : ""} found</div>
                <ul className="mt-1 list-disc pl-5 text-ink">
                  {conflicts.map((c, i) => <li key={i}>{c.message} <span className={cx("text-xs", c.overridable ? "text-warn" : "text-crit")}>({c.overridable ? "overridable with justification" : "cannot be overridden"})</span></li>)}
                </ul>
              </div>
            )
        )}
      </ActionForm>
    </div>
  );
}
