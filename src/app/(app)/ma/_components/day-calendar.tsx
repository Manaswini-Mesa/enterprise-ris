"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Loader2 } from "lucide-react";
import type { ActionResult } from "@/components/client";
import { btnCls, cx, inputCls } from "@/components/ui";

export type CalCol = { id: string; label: string; sub?: string; roomId?: string };
export type CalAppt = {
  id: string; col: string; roomId: string; start: number; end: number; status: string; patient: string; procedure: string; no: string;
  priority: string; movable: boolean; review: boolean;
};
export type CalBlock = { col: string; start: number; end: number; label: string };

const START = 7 * 60, END = 22 * 60, ROW = 12; // px per 15 min
const pad = (n: number) => String(n).padStart(2, "0");
const hm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const TONE: Record<string, string> = {
  IN_PROGRESS: "border-info bg-info-soft", SCAN_COMPLETED: "border-ok bg-ok-soft", CANCELLED: "border-crit/40 bg-crit-soft opacity-60",
  NO_SHOW: "border-crit/40 bg-crit-soft opacity-60", ON_HOLD: "border-warn-fill bg-warn-soft",
};

/**
 * Resource-column day view (07:00–22:00, 15-min grid). Drag a block to another time/column → server
 * reschedule (fully re-validated). Conflicts are shown; overridable ones can be overridden with a reason.
 */
export function DayCalendar({ date, cols, appts, blocks, byRoom, canMove, canOverride, move }: {
  date: string; cols: CalCol[]; appts: CalAppt[]; blocks: CalBlock[]; byRoom: boolean; canMove: boolean; canOverride: boolean;
  move: (appointmentId: string, roomId: string, iso: string, overrideReason?: string) => Promise<ActionResult>;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [res, setRes] = useState<ActionResult | null>(null);
  const [last, setLast] = useState<{ id: string; roomId: string; iso: string } | null>(null);
  const [reason, setReason] = useState("");
  const [drag, setDrag] = useState<string | null>(null);
  const rows = (END - START) / 15;

  const run = (p: { id: string; roomId: string; iso: string }, override?: string) => start(async () => {
    setLast(p);
    const r = await move(p.id, p.roomId, p.iso, override);
    setRes(r);
    if (r.ok) { setReason(""); router.refresh(); }
  });
  const onDrop = (e: React.DragEvent<HTMLDivElement>, col: CalCol) => {
    e.preventDefault();
    const id = e.dataTransfer.getData("text/appt");
    const a = appts.find((x) => x.id === id);
    setDrag(null);
    if (!a) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const offset = Number(e.dataTransfer.getData("text/offset") || 0);
    const y = e.clientY - rect.top - offset;
    const mins = START + Math.max(0, Math.round(y / ROW) * 15);
    const roomId = byRoom ? col.roomId ?? a.roomId : a.roomId;
    if (mins === a.start && roomId === a.roomId) return;
    run({ id, roomId, iso: `${date}T${hm(mins)}:00+05:30` });
  };
  const allOverridable = !!res && !res.ok && !!res.conflicts?.length && res.conflicts.every((c) => c.overridable);

  return (
    <div className="space-y-2">
      {canMove && <p className="text-xs text-muted">Drag an appointment to another time{byRoom ? " or room" : ""} to reschedule. Every move is re-checked for conflicts and audited.</p>}
      {pending && <p className="flex items-center gap-1 text-sm text-muted"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />Checking and moving…</p>}
      {res && (res.ok
        ? <div role="status" className="rounded-md bg-ok-soft px-3 py-2 text-sm text-ok ring-1 ring-inset ring-ok/25">{res.message}</div>
        : (
          <div role="alert" className="rounded-md bg-crit-soft px-3 py-2 text-sm text-crit ring-1 ring-inset ring-crit/25">
            <div className="font-medium">{res.error}</div>
            {!!res.conflicts?.length && <ul className="mt-1 list-disc pl-5 text-ink">{res.conflicts.map((c, i) => <li key={i}>{c.message}</li>)}</ul>}
            {allOverridable && canOverride && last && (
              <div className="mt-2 flex flex-wrap items-end gap-2 text-ink">
                <label className="min-w-64 flex-1 text-xs font-medium">Override justification (audited)
                  <input className={cx(inputCls, "mt-1")} value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
                <button type="button" className={btnCls.danger} disabled={reason.trim().length < 10 || pending} onClick={() => run(last, reason)}>Override and move</button>
              </div>
            )}
          </div>
        ))}
      <div className="overflow-x-auto rounded-lg border border-line bg-surface">
        <div className="grid min-w-max" style={{ gridTemplateColumns: `56px repeat(${cols.length}, minmax(150px, 1fr))` }}>
          <div className="sticky left-0 z-10 border-b border-line bg-canvas" />
          {cols.map((c) => (
            <div key={c.id} className="border-b border-l border-line bg-canvas px-2 py-1.5">
              <div className="truncate text-xs font-semibold text-navy">{c.label}</div>
              {c.sub && <div className="truncate text-[11px] text-muted">{c.sub}</div>}
            </div>
          ))}
          <div className="sticky left-0 z-10 bg-surface" style={{ height: rows * ROW }}>
            {Array.from({ length: (END - START) / 60 }, (_, i) => (
              <div key={i} className="absolute right-1 text-[10px] text-muted tabular" style={{ top: i * 4 * ROW - 1 }}>{pad(7 + i)}:00</div>
            ))}
          </div>
          {cols.map((c) => (
            <div key={c.id} className={cx("relative border-l border-line", drag && "bg-brand-soft/20")} style={{ height: rows * ROW }}
              onDragOver={(e) => { if (canMove) e.preventDefault(); }} onDrop={(e) => onDrop(e, c)}>
              {Array.from({ length: rows }, (_, i) => (
                <div key={i} className={cx("absolute inset-x-0 border-t", i % 4 === 0 ? "border-line" : "border-line/40")} style={{ top: i * ROW }} />
              ))}
              {blocks.filter((b) => b.col === c.id).map((b, i) => {
                const s = Math.max(START, b.start), e = Math.min(END, b.end);
                if (e <= s) return null;
                return (
                  <div key={i} className="absolute inset-x-0.5 overflow-hidden rounded border border-dashed border-crit/40 px-1 text-[11px] text-crit"
                    style={{ top: ((s - START) / 15) * ROW, height: ((e - s) / 15) * ROW,
                      backgroundImage: "repeating-linear-gradient(45deg, rgba(199,71,71,.08) 0 6px, transparent 6px 12px)" }}>
                    {b.label}
                  </div>
                );
              })}
              {appts.filter((a) => a.col === c.id).map((a) => {
                const s = Math.max(START, a.start), e = Math.min(END, Math.max(a.end, a.start + 15));
                if (e <= s) return null;
                return (
                  <Link key={a.id} href={`/ma/appointments/${a.id}`} draggable={canMove && a.movable}
                    onDragStart={(ev) => {
                      ev.dataTransfer.setData("text/appt", a.id);
                      ev.dataTransfer.setData("text/offset", String(ev.clientY - (ev.currentTarget as HTMLElement).getBoundingClientRect().top));
                      setDrag(a.id);
                    }}
                    onDragEnd={() => setDrag(null)}
                    title={`${a.no} · ${hm(a.start)}–${hm(a.end)} · ${a.patient} · ${a.procedure} · ${a.status.replace(/_/g, " ").toLowerCase()}`}
                    className={cx("absolute inset-x-1 z-[1] overflow-hidden rounded border-l-4 px-1.5 py-0.5 text-[11px] leading-tight shadow-sm hover:z-[2] hover:shadow",
                      TONE[a.status] ?? "border-brand bg-surface", a.priority === "EMERGENCY" && "ring-1 ring-crit", canMove && a.movable && "cursor-grab")}
                    style={{ top: ((s - START) / 15) * ROW + 1, height: ((e - s) / 15) * ROW - 2 }}>
                    <div className="truncate font-medium text-navy">{hm(a.start)} {a.patient}</div>
                    <div className="truncate text-muted">{a.procedure}</div>
                    <div className="truncate text-muted">{a.status.replace(/_/g, " ").toLowerCase()}{a.priority !== "ROUTINE" ? ` · ${a.priority.toLowerCase()}` : ""}{a.review ? " · needs review" : ""}</div>
                  </Link>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
