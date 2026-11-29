"use client";

import { useRouter, useSearchParams, usePathname } from "next/navigation";
import { useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { ArrowDownUp, Download, Loader2, Search } from "lucide-react";
import { btnCls, cx, inputCls } from "./ui";

/** Shape returned by every server action (see server/action.ts). */
export type ActionResult = {
  ok: boolean; error?: string; code?: string; message?: string; data?: unknown;
  conflicts?: { code: string; message: string; overridable: boolean }[];
};

function ResultBanner({ res }: { res: ActionResult | null }) {
  if (!res) return null;
  if (res.ok) return res.message ? <div role="status" className="rounded-md bg-ok-soft px-3 py-2 text-sm text-ok ring-1 ring-inset ring-ok/25">{res.message}</div> : null;
  return (
    <div role="alert" className="rounded-md bg-crit-soft px-3 py-2 text-sm text-crit ring-1 ring-inset ring-crit/25">
      <div className="font-medium">{res.error}</div>
      {!!res.conflicts?.length && (
        <ul className="mt-1 list-disc pl-5 text-ink">
          {res.conflicts.map((c, i) => (
            <li key={i}>{c.message} {c.overridable ? <span className="text-xs text-warn">(can be overridden with justification)</span> : <span className="text-xs text-crit">(cannot be overridden)</span>}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Form bound to a server action `(fd: FormData) => Promise<ActionResult>`.
 * - Shows validation / permission / conflict errors without losing typed input.
 * - If every conflict is overridable and `canOverride`, offers a mandatory justification
 *   field and resubmits with `override_reason` (the server audits it).
 */
export function ActionForm({
  action, children, submitLabel = "Save", className, onSuccessHref, resetOnSuccess, canOverride, secondary, confirm,
}: {
  action: (fd: FormData) => Promise<ActionResult>;
  children: ReactNode; submitLabel?: string; className?: string; onSuccessHref?: string | ((data: unknown) => string);
  resetOnSuccess?: boolean; canOverride?: boolean; secondary?: ReactNode; confirm?: string;
}) {
  const [res, setRes] = useState<ActionResult | null>(null);
  const [pending, start] = useTransition();
  const [override, setOverride] = useState("");
  const ref = useRef<HTMLFormElement>(null);
  const router = useRouter();
  const overridable = !!res && !res.ok && !!res.conflicts?.length && res.conflicts.every((c) => c.overridable) && canOverride;

  function submit(fd: FormData, withOverride = false) {
    if (confirm && !withOverride && !window.confirm(confirm)) return;
    if (withOverride) fd.set("override_reason", override);
    start(async () => {
      const r = await action(fd);
      setRes(r);
      if (r.ok) {
        setOverride("");
        if (resetOnSuccess) ref.current?.reset();
        if (onSuccessHref) {
          const d = r.data as { id?: string } | string | undefined;
          const id = typeof d === "string" ? d : d?.id ?? "";
          router.push(typeof onSuccessHref === "function" ? onSuccessHref(r.data) : onSuccessHref.replace("{id}", encodeURIComponent(id)));
        }
        else router.refresh();
      }
    });
  }
  return (
    <form ref={ref} className={cx("space-y-3", className)} onSubmit={(e) => { e.preventDefault(); submit(new FormData(e.currentTarget)); }}>
      {children}
      <ResultBanner res={res} />
      {overridable && (
        <div className="space-y-2 rounded-md border border-warn-fill/40 bg-warn-soft p-3">
          <label className="block text-xs font-medium">Override justification (mandatory, audited)
            <textarea className={cx(inputCls, "mt-1")} rows={2} value={override} onChange={(e) => setOverride(e.target.value)} />
          </label>
          <button type="button" disabled={override.trim().length < 10 || pending} className={btnCls.danger}
            onClick={() => ref.current && submit(new FormData(ref.current), true)}>
            Override conflicts and save
          </button>
          <p className="text-xs text-muted">At least 10 characters. The override, reason and your name are recorded in the audit trail.</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={pending} className={btnCls.primary}>
          {pending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{submitLabel}
        </button>
        {secondary}
      </div>
    </form>
  );
}

/**
 * A button that runs a server action. Optional confirmation and optional mandatory reason
 * (rendered inline, no modal). `action` receives the reason (or "").
 */
export function ActionButton({
  action, children, variant = "secondary", confirm, reasonLabel, reasonMin = 5, className, onDoneHref, disabled, title,
}: {
  action: (reason: string) => Promise<ActionResult>; children: ReactNode; variant?: keyof typeof btnCls;
  confirm?: string; reasonLabel?: string; reasonMin?: number; className?: string; onDoneHref?: string; disabled?: boolean; title?: string;
}) {
  const [pending, start] = useTransition();
  const [res, setRes] = useState<ActionResult | null>(null);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const router = useRouter();
  const run = (r: string) => start(async () => {
    const out = await action(r);
    setRes(out);
    if (out.ok) {
      setAsking(false); setReason("");
      if (onDoneHref) router.push(onDoneHref); else router.refresh();
    }
  });
  return (
    <div className={cx("inline-flex flex-col gap-1", className)}>
      {!asking ? (
        <button type="button" title={title} disabled={pending || disabled} className={btnCls[variant]} onClick={() => {
          if (reasonLabel) return setAsking(true);
          if (confirm && !window.confirm(confirm)) return;
          run("");
        }}>
          {pending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{children}
        </button>
      ) : (
        <div className="flex min-w-64 flex-col gap-1.5 rounded-md border border-line bg-surface p-2 shadow-sm">
          <label className="text-xs font-medium">{reasonLabel}
            <textarea autoFocus rows={2} className={cx(inputCls, "mt-1")} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div className="flex gap-1.5">
            <button type="button" className={btnCls[variant === "danger" ? "danger" : "primary"]} disabled={pending || reason.trim().length < reasonMin}
              onClick={() => run(reason)}>{pending && <Loader2 className="h-4 w-4 animate-spin" />}Confirm</button>
            <button type="button" className={btnCls.ghost} onClick={() => { setAsking(false); setRes(null); }}>Cancel</button>
          </div>
        </div>
      )}
      {res && !res.ok && <ResultBanner res={res} />}
      {res?.ok && res.message && <ResultBanner res={res} />}
    </div>
  );
}

/* ------------------------------------------------------------------ DataTable */

export type Column = { key: string; label: string; align?: "left" | "right" | "center"; className?: string };
export type Row = {
  id: string;
  href?: string;
  cells: Record<string, ReactNode>;
  /** Raw values for sorting and export (falls back to "" if missing). */
  values?: Record<string, string | number | null>;
  tone?: "crit" | "warn";
};

/** Searchable, sortable, paginated table with CSV export of the filtered rows. */
export function DataTable({
  columns, rows, pageSize = 25, searchPlaceholder = "Search…", exportName, empty = "No records match.", toolbar, initialSort,
}: {
  columns: Column[]; rows: Row[]; pageSize?: number; searchPlaceholder?: string; exportName?: string; empty?: ReactNode;
  toolbar?: ReactNode; initialSort?: { key: string; dir: "asc" | "desc" };
}) {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState(initialSort ?? null);
  const [page, setPage] = useState(0);
  const router = useRouter();
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let rs = needle ? rows.filter((r) => Object.values(r.values ?? {}).some((v) => String(v ?? "").toLowerCase().includes(needle))) : rows;
    if (sort) {
      rs = [...rs].sort((a, b) => {
        const x = a.values?.[sort.key] ?? "", y = b.values?.[sort.key] ?? "";
        const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
        return sort.dir === "asc" ? c : -c;
      });
    }
    return rs;
  }, [rows, q, sort]);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const p = Math.min(page, pages - 1);
  const view = filtered.slice(p * pageSize, p * pageSize + pageSize);

  function exportCsv() {
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [columns.map((c) => esc(c.label)).join(","), ...filtered.map((r) => columns.map((c) => esc(r.values?.[c.key])).join(","))];
    const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${exportName ?? "export"}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2 top-2 h-4 w-4 text-muted" aria-hidden />
          <input aria-label="Search table" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} placeholder={searchPlaceholder} className={cx(inputCls, "pl-8")} />
        </div>
        {toolbar}
        <span className="ml-auto text-xs text-muted">{filtered.length} of {rows.length}</span>
        {exportName && (
          <button type="button" onClick={exportCsv} className={btnCls.secondary}><Download className="h-4 w-4" aria-hidden />CSV</button>
        )}
      </div>
      <div className="overflow-x-auto rounded-lg border border-line bg-surface">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col" className={cx("whitespace-nowrap border-b border-line bg-canvas px-3 py-2 text-xs font-semibold text-muted",
                  c.align === "right" ? "text-right" : c.align === "center" ? "text-center" : "text-left")}>
                  <button type="button" className="inline-flex items-center gap-1 hover:text-navy"
                    onClick={() => setSort((s) => ({ key: c.key, dir: s?.key === c.key && s.dir === "asc" ? "desc" : "asc" }))}>
                    {c.label}
                    <ArrowDownUp className={cx("h-3 w-3", sort?.key === c.key ? "text-brand" : "opacity-30")} aria-hidden />
                    {sort?.key === c.key && <span className="sr-only">sorted {sort.dir}</span>}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.length === 0 && (
              <tr><td colSpan={columns.length} className="px-3 py-8 text-center text-sm text-muted">{empty}</td></tr>
            )}
            {view.map((r) => (
              <tr key={r.id}
                className={cx("border-b border-line last:border-0", r.href && "cursor-pointer hover:bg-brand-soft/50",
                  r.tone === "crit" && "bg-crit-soft/40", r.tone === "warn" && "bg-warn-soft/50")}
                onClick={r.href ? (e) => { if (!(e.target as HTMLElement).closest("a,button,input,select,textarea,form")) router.push(r.href!); } : undefined}>
                {columns.map((c) => (
                  <td key={c.key} className={cx("px-3 py-2 align-top", c.align === "right" && "text-right tabular", c.align === "center" && "text-center", c.className)}>
                    {r.cells[c.key] ?? <span className="text-muted">—</span>}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="mt-2 flex items-center justify-end gap-2 text-sm">
          <button type="button" className={btnCls.secondary} disabled={p === 0} onClick={() => setPage(p - 1)}>Previous</button>
          <span className="text-muted">Page {p + 1} of {pages}</span>
          <button type="button" className={btnCls.secondary} disabled={p >= pages - 1} onClick={() => setPage(p + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ URL-driven filters */

export type FilterDef =
  | { name: string; label: string; type: "select"; options: { value: string; label: string }[] }
  | { name: string; label: string; type: "date" | "text" };

/** Filters stored in the query string so they are shareable, survive refresh, and can be saved. */
export function FilterBar({ filters, savedFilters, onSave }: {
  filters: FilterDef[];
  savedFilters?: { name: string; query: string }[];
  onSave?: (name: string, query: string) => Promise<ActionResult>;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp.toString());
    if (v) n.set(k, v); else n.delete(k);
    start(() => router.replace(`${pathname}?${n.toString()}`));
  };
  const active = filters.some((f) => sp.get(f.name));
  return (
    <div className="mb-3 flex flex-wrap items-end gap-2">
      {filters.map((f) => (
        <label key={f.name} className="text-xs font-medium text-muted">
          {f.label}
          {f.type === "select" ? (
            <select className={cx(inputCls, "mt-0.5 min-w-32")} value={sp.get(f.name) ?? ""} onChange={(e) => set(f.name, e.target.value)}>
              <option value="">All</option>
              {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          ) : (
            <input type={f.type} className={cx(inputCls, "mt-0.5")} defaultValue={sp.get(f.name) ?? ""}
              onChange={f.type === "date" ? (e) => set(f.name, e.target.value) : undefined}
              onBlur={f.type === "text" ? (e) => set(f.name, e.target.value) : undefined} />
          )}
        </label>
      ))}
      {active && <button type="button" className={btnCls.ghost} onClick={() => start(() => router.replace(pathname))}>Clear</button>}
      {pending && <Loader2 className="mb-2 h-4 w-4 animate-spin text-muted" aria-label="Loading" />}
      {savedFilters && savedFilters.length > 0 && (
        <label className="text-xs font-medium text-muted">Saved
          <select className={cx(inputCls, "mt-0.5")} value="" onChange={(e) => e.target.value && start(() => router.replace(`${pathname}?${e.target.value}`))}>
            <option value="">Choose…</option>
            {savedFilters.map((s) => <option key={s.name} value={s.query}>{s.name}</option>)}
          </select>
        </label>
      )}
      {onSave && active && (
        <button type="button" className={btnCls.ghost} onClick={async () => {
          const name = window.prompt("Name this filter");
          if (name) { await onSave(name, sp.toString()); router.refresh(); }
        }}>Save filter</button>
      )}
    </div>
  );
}
