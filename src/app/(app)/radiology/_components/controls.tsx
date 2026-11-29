"use client";

import { useState } from "react";
import { Printer, UserPlus } from "lucide-react";
import { ActionForm, type ActionResult } from "@/components/client";
import { btnCls, cx, inputCls } from "@/components/ui";

export type RadOption = { id: string; name: string; eligible: boolean; note: string; workload: number; max: number };

/** Inline assign / reassign form (coordinator, department head). Workload limits can be overridden with a justification. */
export function AssignControl({ action, options, currentId, compact }: {
  action: (fd: FormData) => Promise<ActionResult>; options: RadOption[]; currentId: string | null; compact?: boolean;
}) {
  const [open, setOpen] = useState(!compact);
  if (!open) {
    return (
      <button type="button" className={btnCls.ghost} onClick={() => setOpen(true)}>
        <UserPlus className="h-4 w-4" aria-hidden />{currentId ? "Reassign" : "Assign"}
      </button>
    );
  }
  return (
    <div className={cx(compact && "min-w-72 rounded-md border border-line bg-surface p-2 shadow-sm")}>
      <ActionForm action={action} submitLabel={currentId ? "Reassign" : "Assign"} canOverride
        secondary={compact ? <button type="button" className={btnCls.ghost} onClick={() => setOpen(false)}>Cancel</button> : undefined}>
        <label className="block text-xs font-medium">Radiologist
          <select name="practitioner_id" required className={cx(inputCls, "mt-1")} defaultValue="">
            <option value="" disabled>Choose…</option>
            {options.filter((o) => o.id !== currentId).map((o) => (
              <option key={o.id} value={o.id} disabled={!o.eligible}>
                {o.name} — {o.eligible ? `${o.workload}/${o.max} today${o.note ? " (over limit)" : ""}` : o.note.replace(/^.*? is /, "")}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs font-medium">Reason{currentId ? " (required)" : " (optional)"}
          <input name="reason" className={cx(inputCls, "mt-1")} minLength={currentId ? 5 : 0} required={!!currentId}
            placeholder={currentId ? "e.g. Subspecialty expertise needed" : ""} />
        </label>
      </ActionForm>
    </div>
  );
}

export function PrintButton() {
  return (
    <button type="button" className={btnCls.primary} onClick={() => window.print()}>
      <Printer className="h-4 w-4" aria-hidden />Print / Save as PDF
    </button>
  );
}
