"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { ActionResult } from "@/components/client";

export function PermToggle({ checked, label, action }: { checked: boolean; label: string; action: (granted: boolean) => Promise<ActionResult> }) {
  const [on, setOn] = useState(checked);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <span className="inline-flex flex-col items-center">
      <input type="checkbox" aria-label={label} checked={on} disabled={pending} className="h-4 w-4 accent-[#3478A6]"
        onChange={(e) => {
          const next = e.target.checked;
          setOn(next);
          start(async () => {
            const r = await action(next);
            if (!r.ok) { setOn(!next); setErr(r.error ?? "Failed"); } else { setErr(null); router.refresh(); }
          });
        }} />
      {err && <span role="alert" className="max-w-32 text-[10px] text-crit">{err}</span>}
    </span>
  );
}
