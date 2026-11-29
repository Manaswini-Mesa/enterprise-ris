import Link from "next/link";
import clsx from "clsx";
import type { ReactNode } from "react";
import { label } from "@/lib/workflow-states";

/* Presentational building blocks shared by every module. Server-component safe. */

export const cx = clsx;
export type Tone = "ok" | "warn" | "crit" | "info" | "neutral" | "ma" | "rad" | "peer" | "qa";

const TONE: Record<Tone, string> = {
  ok: "bg-ok-soft text-ok ring-ok/25",
  warn: "bg-warn-soft text-warn ring-warn-fill/30",
  crit: "bg-crit-soft text-crit ring-crit/25",
  info: "bg-info-soft text-info ring-info/25",
  neutral: "bg-neutral-soft text-neutral ring-neutral/20",
  ma: "bg-ma-soft text-ma ring-ma/25",
  rad: "bg-rad-soft text-rad ring-rad/25",
  peer: "bg-peer-soft text-peer ring-peer/25",
  qa: "bg-qa-soft text-qa ring-qa/25",
};

export function Badge({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset", TONE[tone], className)}>
      {children}
    </span>
  );
}

/** Status → tone. Text label is always shown (colour is never the only signal). */
export function statusTone(status: string | null | undefined): Tone {
  const s = (status ?? "").toUpperCase();
  if (/(CANCELLED|NO_SHOW|REJECTED|FAILED|DOWN|BREAKDOWN|CRITICAL|OVERDUE|MISSING|ESCALATED|SICK|ERROR)/.test(s)) return "crit";
  if (/(PENDING|ON_HOLD|REQUIRES|WAITING|DRAFT|IN_PREPARATION|UNASSIGNED|MAINTENANCE|DISPUTED|REOPENED|LEAVE|PARTIAL|OPEN|REPORTED|SELECTED|MAJOR|MODERATE|HIGH|SIMULATED|NOTIFIED|PLANNED|IDENTIFIED|UNDER_ADJUDICATION|URGENT)/.test(s)) return "warn";
  if (/(COMPLETED|PUBLISHED|CLOSED|SIGNED|FINALIZED|ACKNOWLEDGED|RESOLVED|AVAILABLE|OPERATIONAL|SUCCESS|CONNECTED|VERIFIED|ADJUDICATED|PASS|UPHELD|NONE|ACTIVE)/.test(s)) return "ok";
  if (/(IN_PROGRESS|CHECKED_IN|READY|ASSIGNED|BOOKED|CONFIRMED|REMINDER|SCHEDULED|ACCEPTED|IN_REVIEW|INVESTIGATING|IMPLEMENTATION|VERIFICATION|RUNNING|NEW)/.test(s)) return "info";
  return "neutral";
}
export function StatusBadge({ status, className }: { status: string | null | undefined; className?: string }) {
  if (!status) return <span className="text-muted">—</span>;
  return <Badge tone={statusTone(status)} className={className}>{label(status)}</Badge>;
}
export function PriorityBadge({ priority }: { priority: string }) {
  const tone: Tone = priority === "EMERGENCY" ? "crit" : priority === "URGENT" ? "warn" : "neutral";
  return <Badge tone={tone}>{priority === "EMERGENCY" ? "⚠ Emergency" : label(priority)}</Badge>;
}

export function PageHeader({ title, subtitle, actions, crumbs }: {
  title: string; subtitle?: ReactNode; actions?: ReactNode; crumbs?: { href?: string; label: string }[];
}) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {crumbs && (
          <nav aria-label="Breadcrumb" className="mb-1 flex flex-wrap items-center gap-1 text-xs text-muted">
            {crumbs.map((c, i) => (
              <span key={i} className="flex items-center gap-1">
                {i > 0 && <span aria-hidden>/</span>}
                {c.href ? <Link href={c.href} className="hover:text-brand hover:underline">{c.label}</Link> : <span>{c.label}</span>}
              </span>
            ))}
          </nav>
        )}
        <h1 className="text-lg font-semibold text-navy">{title}</h1>
        {subtitle && (typeof subtitle !== "string" || subtitle.length <= 70
          ? <p className="mt-0.5 text-sm text-muted">{subtitle}</p>
          : <p className="mt-0.5 text-sm text-muted"><span title={subtitle} className="cursor-help rounded-full border border-line px-1.5 text-xs">ⓘ About this page</span></p>)}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Card({ title, actions, children, className, bodyClass, id }: {
  title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; bodyClass?: string; id?: string;
}) {
  return (
    <section id={id} className={cx("rounded-xl border border-line bg-surface shadow-[0_1px_2px_rgba(16,24,40,0.04)]", className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold text-navy">{title}</h2>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={cx("p-4", bodyClass)}>{children}</div>
    </section>
  );
}

export function Kpi({ label: l, value, hint, tone, href }: { label: string; value: ReactNode; hint?: ReactNode; tone?: Tone; href?: string }) {
  const body = (
    <div className={cx("h-full rounded-xl border border-line bg-surface px-3.5 py-3 shadow-[0_1px_2px_rgba(16,24,40,0.04)]", href && "transition hover:border-brand/50 hover:shadow-sm")}>
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted">{l}</div>
      <div className={cx("tabular mt-1 font-[family-name:var(--font-heading)] text-xl font-semibold",
        tone === "crit" ? "text-crit" : tone === "warn" ? "text-warn" : tone === "ok" ? "text-ok" : "text-navy")}>{value}</div>
      {hint && <div className="mt-0.5 truncate text-[11px] text-muted">{hint}</div>}
    </div>
  );
  return href ? <Link href={href} className="block h-full">{body}</Link> : body;
}
export function KpiGrid({ children, cols = 6 }: { children: ReactNode; cols?: 4 | 5 | 6 | 7 }) {
  const c = { 4: "lg:grid-cols-4", 5: "lg:grid-cols-5", 6: "lg:grid-cols-6", 7: "lg:grid-cols-7" }[cols];
  return <div className={cx("mb-5 grid grid-cols-2 gap-3 md:grid-cols-3", c)}>{children}</div>;
}

export function Alert({ tone = "info", title, children }: { tone?: Tone; title?: ReactNode; children?: ReactNode }) {
  return (
    <div role={tone === "crit" ? "alert" : "status"} className={cx("rounded-md px-3 py-2 text-sm ring-1 ring-inset", TONE[tone])}>
      {title && <div className="font-semibold">{title}</div>}
      {children && <div className={cx(title && "mt-0.5", "text-ink")}>{children}</div>}
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-md border border-dashed border-line px-6 py-10 text-center">
      <div className="text-sm font-medium text-navy">{title}</div>
      {children && <div className="mt-1 max-w-md text-sm text-muted">{children}</div>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

/* ---------- tables (for small server-rendered tables; use <DataTable> for large interactive lists) */
export function Table({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx("overflow-x-auto", className)}>
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  );
}
export const Th = ({ children, className }: { children?: ReactNode; className?: string }) => (
  <th className={cx("whitespace-nowrap border-b border-line bg-canvas px-3 py-2 text-left text-xs font-semibold text-muted", className)}>{children}</th>
);
export const Td = ({ children, className, colSpan }: { children?: ReactNode; className?: string; colSpan?: number }) => (
  <td colSpan={colSpan} className={cx("border-b border-line px-3 py-2 align-top", className)}>{children}</td>
);

export function KeyValues({ items, cols = 2 }: { items: [string, ReactNode][]; cols?: 1 | 2 | 3 }) {
  return (
    <dl className={cx("grid gap-x-6 gap-y-2 text-sm", cols === 1 ? "grid-cols-1" : cols === 2 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1 sm:grid-cols-3")}>
      {items.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-xs text-muted">{k}</dt>
          <dd className="break-words text-ink">{v ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Tabs({ tabs }: { tabs: { href: string; label: string; active?: boolean; count?: number }[] }) {
  return (
    <nav className="mb-4 flex gap-1 overflow-x-auto border-b border-line" aria-label="Sections">
      {tabs.map((t) => (
        <Link key={t.href} href={t.href} aria-current={t.active ? "page" : undefined}
          className={cx("-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm",
            t.active ? "border-brand font-medium text-navy" : "border-transparent text-muted hover:text-navy")}>
          {t.label}{t.count != null && <span className="ml-1.5 rounded bg-canvas px-1.5 text-xs text-muted">{t.count}</span>}
        </Link>
      ))}
    </nav>
  );
}

/* ---------- form styling (use with plain inputs in server or client components) */
export const inputCls =
  "w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-sm text-ink placeholder:text-muted/70 focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20 disabled:bg-canvas";
export const btnCls = {
  primary: "inline-flex items-center justify-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-sm font-semibold text-white hover:bg-navy disabled:opacity-50",
  secondary: "inline-flex items-center justify-center gap-1.5 rounded-md border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:border-brand/50 hover:text-navy disabled:opacity-50",
  danger: "inline-flex items-center justify-center gap-1.5 rounded-md border border-crit/30 bg-surface px-3 py-1.5 text-sm font-medium text-crit hover:bg-crit-soft disabled:opacity-50",
  ghost: "inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1 text-sm text-brand hover:bg-brand-soft disabled:opacity-50",
};
export function Field({ label: l, children, hint, required, className }: { label: string; children: ReactNode; hint?: ReactNode; required?: boolean; className?: string }) {
  return (
    <label className={cx("block", className)}>
      <span className="mb-1 block text-xs font-medium text-ink">{l}{required && <span className="text-crit" aria-hidden> *</span>}</span>
      {children}
      {hint && <span className="mt-0.5 block text-xs text-muted">{hint}</span>}
    </label>
  );
}
export function LinkButton({ href, children, variant = "secondary" }: { href: string; children: ReactNode; variant?: keyof typeof btnCls }) {
  return <Link href={href} className={btnCls[variant]}>{children}</Link>;
}
