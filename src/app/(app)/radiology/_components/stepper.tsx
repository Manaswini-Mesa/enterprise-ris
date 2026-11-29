import { Check } from "lucide-react";
import { cx } from "@/components/ui";

const STEPS = [
  ["DRAFT", "Draft"], ["IN_PROGRESS", "In progress"], ["PENDING_VERIFICATION", "Pending verification"], ["VERIFIED", "Verified"],
  ["SIGNED", "Signed"], ["FINALIZED", "Finalized"], ["PUBLISHED", "Published"],
] as const;
const VERIFY = new Set(["PENDING_VERIFICATION", "VERIFIED"]);

/** Report lifecycle stepper. Verification steps are greyed (and labelled) when not required and not used. */
export function LifecycleStepper({ status, needVerify, usedVerify }: { status: string; needVerify: boolean; usedVerify: boolean }) {
  const idx = STEPS.findIndex(([k]) => k === status);
  return (
    <ol className="flex flex-wrap items-center gap-x-1 gap-y-2 text-xs" aria-label="Report lifecycle">
      {STEPS.map(([k, l], i) => {
        const skipped = VERIFY.has(k) && !needVerify && !usedVerify;
        const done = i < idx && !skipped;
        const current = i === idx;
        return (
          <li key={k} className="flex items-center gap-1">
            {i > 0 && <span aria-hidden className="h-px w-3 bg-line" />}
            <span aria-current={current ? "step" : undefined}
              className={cx("inline-flex items-center gap-1 rounded-full px-2 py-0.5 ring-1 ring-inset",
                current ? "bg-rad text-white ring-rad" : done ? "bg-rad-soft text-rad ring-rad/25" : skipped ? "bg-canvas text-muted/60 ring-line line-through" : "bg-surface text-muted ring-line")}>
              {done && <Check className="h-3 w-3" aria-hidden />}{l}
              {skipped && <span className="sr-only"> (not required)</span>}
            </span>
          </li>
        );
      })}
      {!needVerify && !usedVerify && <li className="ml-1 text-[11px] text-muted">Verification optional (department setting)</li>}
    </ol>
  );
}
