import { requireActor } from "@/server/auth";
import { can } from "@/server/core";
import { AUDIT_CATEGORIES, auditFormOptions, listAudits } from "@/server/qa/audits";
import { addDaysStr, fmtDate, localDateStr } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { Badge, Card, Field, PageHeader, StatusBadge, Tabs, inputCls } from "@/components/ui";
import { ActionForm, DataTable, FilterBar } from "@/components/client";
import { createAuditAction } from "../actions";

export default async function Audits({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("qa.read");
  const sp = await searchParams;
  const [rows, opts] = await Promise.all([listAudits(actor, { status: sp.status, category: sp.category }), auditFormOptions(actor)]);
  const today = localDateStr();
  return (
    <div>
      <PageHeader title="Audits" crumbs={[{ href: "/qa", label: "Quality" }, { label: "Audits" }]} subtitle={<Badge tone="qa">Quality</Badge>} />
      <Tabs tabs={[{ href: "/qa", label: "Overview" }, { href: "/qa/audits", label: "Audits", active: true, count: rows.length }, { href: "/qa/capa", label: "CAPA" },
        { href: "/qa/incidents", label: "Incidents" }, { href: "/qa/reports", label: "Reports" }]} />
      <FilterBar filters={[
        { name: "status", label: "Status", type: "select", options: ["PLANNED", "IN_PROGRESS", "COMPLETED", "CLOSED", "CANCELLED"].map((s) => ({ value: s, label: label(s) })) },
        { name: "category", label: "Category", type: "select", options: AUDIT_CATEGORIES.map((c) => ({ value: c, label: label(c) })) },
      ]} />
      <DataTable exportName="qa-audits" columns={[{ key: "no", label: "Audit" }, { key: "title", label: "Title" }, { key: "category", label: "Category" },
        { key: "status", label: "Status" }, { key: "auditor", label: "Auditor" }, { key: "due", label: "Due" }, { key: "samples", label: "Samples", align: "right" },
        { key: "fails", label: "Failed items", align: "right" }, { key: "open", label: "Open findings", align: "right" }]}
        rows={rows.map((a) => {
          const overdue = ["PLANNED", "IN_PROGRESS"].includes(a.status) && a.due_date < today;
          return {
            id: a.id, href: `/qa/audits/${a.id}`, tone: overdue ? "warn" as const : undefined,
            cells: { no: a.audit_no, title: a.title, category: label(a.category), status: <span className="flex gap-1"><StatusBadge status={a.status} />{overdue && <Badge tone="crit">Overdue</Badge>}</span>,
              auditor: a.auditor_name ?? "—", due: fmtDate(a.due_date), samples: a.samples, fails: a.fails, open: a.open_findings },
            values: { no: a.audit_no, title: a.title, category: a.category, status: a.status, auditor: a.auditor_name ?? "", due: a.due_date, samples: a.samples, fails: a.fails, open: a.open_findings },
          };
        })} />
      {can(actor, "qa.audit.manage") && (
        <Card title="Plan a new audit" className="mt-5">
          <ActionForm action={createAuditAction} submitLabel="Create audit" onSuccessHref={(id) => `/qa/audits/${id}`}>
            <div className="grid gap-3 md:grid-cols-3">
              <Field label="Title" required className="md:col-span-2"><input name="title" className={inputCls} /></Field>
              <Field label="Category" required><select name="category" className={inputCls}>{AUDIT_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></Field>
              <Field label="Objective" required className="md:col-span-3"><textarea name="objective" rows={2} className={inputCls} /></Field>
              <Field label="Checklist" hint="Defaults to the category's active checklist"><select name="checklist_id" className={inputCls}><option value="">Category default</option>
                {opts.checklists.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
              <Field label="Auditor" required><select name="auditor_user_id" className={inputCls} defaultValue=""><option value="" disabled>Choose…</option>
                {opts.auditors.map((u) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select></Field>
              <Field label="Due date" required><input type="date" name="due_date" defaultValue={addDaysStr(today, 14)} className={inputCls} /></Field>
              <Field label="Period from"><input type="date" name="period_from" defaultValue={addDaysStr(today, -30)} className={inputCls} /></Field>
              <Field label="Period to"><input type="date" name="period_to" defaultValue={today} className={inputCls} /></Field>
            </div>
          </ActionForm>
        </Card>
      )}
    </div>
  );
}
