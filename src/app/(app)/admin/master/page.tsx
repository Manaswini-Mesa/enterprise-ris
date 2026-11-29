import Link from "next/link";
import { ActionButton, ActionForm } from "@/components/client";
import { Card, Field, PageHeader, Table, Tabs, Td, Th, cx, inputCls } from "@/components/ui";
import { fmtDate, humanDuration } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { SETTING_DEFS } from "@/server/admin";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import {
  addBranchAction, addDepartmentAction, addHolidayAction, addSlaAction, createProcedureAction, removeHolidayAction, updateChecklistAction,
  updateProcedureAction, updateSettingAction, updateSlaAction, updateTemplateAction,
} from "../actions";

export const metadata = { title: "Master data" };
const TABS = [["settings", "Workflow settings"], ["sla", "SLAs"], ["procedures", "Procedure catalogue"], ["templates", "Report templates"],
  ["org", "Hospitals & departments"], ["holidays", "Holiday calendar"], ["checklists", "QA checklists"]] as const;

export default async function MasterData({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const actor = await requireActor("admin.settings");
  const { tab = "settings" } = await searchParams;
  const H = actor.hospitalId;
  const modalities = await db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY name");
  return (
    <>
      <PageHeader title="Master data & configuration" crumbs={[{ href: "/admin", label: "Settings" }, { label: "Master data" }]}
        subtitle="Configuration used across scheduling, reporting, peer review and QA. Every change is audited."
        actions={<><Link href="/ma/resources" className="text-sm text-brand hover:underline">Rooms & equipment →</Link><Link href="/ma/rosters" className="text-sm text-brand hover:underline">Rosters →</Link><Link href="/peer-review/rules" className="text-sm text-brand hover:underline">Peer-review rules →</Link></>} />
      <Tabs tabs={TABS.map(([k, l]) => ({ href: `?tab=${k}`, label: l, active: tab === k }))} />
      {tab === "settings" && <Settings hospitalId={H} />}
      {tab === "sla" && <Slas hospitalId={H} modalities={modalities} />}
      {tab === "procedures" && <Procedures hospitalId={H} modalities={modalities} />}
      {tab === "templates" && <Templates hospitalId={H} />}
      {tab === "org" && <Org hospitalId={H} />}
      {tab === "holidays" && <Holidays hospitalId={H} />}
      {tab === "checklists" && <Checklists hospitalId={H} />}
    </>
  );
}

async function Settings({ hospitalId }: { hospitalId: string }) {
  const rows = await db.query<{ key: string; value: unknown; updated_at: Date }>("SELECT key, value, updated_at FROM system_settings WHERE hospital_id=$1", [hospitalId]);
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {SETTING_DEFS.map((d) => (
        <Card key={d.key}>
          <ActionForm action={updateSettingAction.bind(null, d.key)} submitLabel="Save">
            {d.type === "boolean" ? (
              <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="value" value="true" defaultChecked={v[d.key] === true} className="mt-1" />
                <span><span className="font-medium text-navy">{d.label}</span>{d.help && <span className="block text-xs text-muted">{d.help}</span>}</span></label>
            ) : (
              <Field label={d.label} hint={d.help || undefined}>
                <input name="value" className={inputCls} type={d.type === "number" ? "number" : "text"}
                  defaultValue={Array.isArray(v[d.key]) ? (v[d.key] as string[]).join(", ") : String(v[d.key] ?? "")} />
              </Field>
            )}
          </ActionForm>
        </Card>
      ))}
    </div>
  );
}

async function Slas({ hospitalId, modalities }: { hospitalId: string; modalities: { id: string; name: string }[] }) {
  const rows = await db.query<{ id: string; modality_id: string | null; priority: string; report_minutes: number }>(
    "SELECT * FROM sla_definitions WHERE hospital_id=$1 ORDER BY modality_id NULLS FIRST, priority", [hospitalId]);
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <Card title="Reporting turnaround SLAs" bodyClass="p-0">
        <Table>
          <thead><tr><Th>Modality</Th><Th>Priority</Th><Th>Target (scan completed → report)</Th><Th>Edit (minutes)</Th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <Td>{r.modality_id ?? <span className="text-muted">Default (all modalities)</span>}</Td><Td>{label(r.priority)}</Td><Td>{humanDuration(r.report_minutes)}</Td>
                <Td><ActionForm action={updateSlaAction.bind(null, r.id)} submitLabel="Save" className="flex items-end gap-2 space-y-0">
                  <input name="minutes" type="number" min={5} defaultValue={r.report_minutes} className={cx(inputCls, "w-28")} aria-label="Minutes" />
                </ActionForm></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card title="Add or override SLA">
        <ActionForm action={addSlaAction} submitLabel="Save SLA" resetOnSuccess>
          <Field label="Modality"><select name="modality" className={inputCls}><option value="">Default (all)</option>{modalities.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
          <Field label="Priority"><select name="priority" className={inputCls}><option>ROUTINE</option><option>URGENT</option><option>EMERGENCY</option></select></Field>
          <Field label="Minutes" required><input name="minutes" type="number" min={5} className={inputCls} required /></Field>
        </ActionForm>
      </Card>
    </div>
  );
}

async function Procedures({ hospitalId, modalities }: { hospitalId: string; modalities: { id: string; name: string }[] }) {
  const rows = await db.query<{ id: string; code: string; name: string; modality_id: string; body_part: string; duration_min: number; requires_prep: boolean; requires_contrast: boolean; prep_instructions: string | null; is_active: boolean; template: string | null }>(
    `SELECT p.*, t.name template FROM procedures p LEFT JOIN report_templates t ON t.id=p.template_id WHERE p.hospital_id=$1 ORDER BY p.modality_id, p.name`, [hospitalId]);
  const templates = await db.query<{ id: string; name: string }>("SELECT id, name FROM report_templates WHERE hospital_id=$1 ORDER BY name", [hospitalId]);
  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
      <Card title={`Procedure catalogue (${rows.length})`} bodyClass="p-0">
        <Table>
          <thead><tr><Th>Code</Th><Th>Procedure</Th><Th>Modality</Th><Th>Duration</Th><Th>Template</Th><Th>Prep / contrast</Th><Th>Status</Th><Th /></tr></thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id} className={p.is_active ? "" : "opacity-60"}>
                <Td><code className="text-xs">{p.code}</code></Td><Td>{p.name}<div className="text-xs text-muted">{p.body_part}</div></Td><Td>{p.modality_id}</Td>
                <Td className="tabular">{p.duration_min} min</Td><Td className="text-xs">{p.template ?? "—"}</Td>
                <Td className="text-xs">{[p.requires_prep && "Prep", p.requires_contrast && "Contrast"].filter(Boolean).join(" · ") || "—"}</Td>
                <Td className="text-xs">{p.is_active ? "Active" : "Inactive"}</Td>
                <Td>
                  <details>
                    <summary className="cursor-pointer text-xs text-brand">Edit</summary>
                    <div className="mt-2 w-72">
                      <ActionForm action={updateProcedureAction.bind(null, p.id)} submitLabel="Save">
                        <Field label="Duration (min)"><input name="duration_min" type="number" min={5} defaultValue={p.duration_min} className={inputCls} /></Field>
                        <Field label="Preparation instructions"><textarea name="prep_instructions" rows={3} defaultValue={p.prep_instructions ?? ""} className={inputCls} /></Field>
                        <label className="flex gap-2 text-xs"><input type="checkbox" name="requires_prep" defaultChecked={p.requires_prep} />Requires preparation</label>
                        <label className="flex gap-2 text-xs"><input type="checkbox" name="requires_contrast" defaultChecked={p.requires_contrast} />Requires contrast</label>
                        <label className="flex gap-2 text-xs"><input type="checkbox" name="is_active" defaultChecked={p.is_active} />Active</label>
                      </ActionForm>
                    </div>
                  </details>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card title="Add procedure">
        <ActionForm action={createProcedureAction} submitLabel="Add procedure" resetOnSuccess>
          <Field label="Code" required hint="e.g. MR-HIP"><input name="code" className={inputCls} required /></Field>
          <Field label="Name" required><input name="name" className={inputCls} required /></Field>
          <Field label="Modality"><select name="modality_id" className={inputCls}>{modalities.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
          <Field label="Body part" required><input name="body_part" className={inputCls} required /></Field>
          <Field label="Duration (min)" required><input name="duration_min" type="number" min={5} className={inputCls} required /></Field>
          <Field label="Report template"><select name="template_id" className={inputCls}><option value="">None</option>{templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
        </ActionForm>
      </Card>
    </div>
  );
}

async function Templates({ hospitalId }: { hospitalId: string }) {
  const rows = await db.query<{ id: string; name: string; modality_id: string; body_part: string; sections: Record<string, string> }>(
    "SELECT id, name, modality_id, body_part, sections FROM report_templates WHERE hospital_id=$1 ORDER BY modality_id, name", [hospitalId]);
  return (
    <div className="space-y-2">
      {rows.map((t) => (
        <details key={t.id} className="rounded-lg border border-line bg-surface">
          <summary className="cursor-pointer px-4 py-2.5 text-sm"><span className="font-medium text-navy">{t.name}</span> <span className="text-muted">· {t.modality_id} · {t.body_part}</span></summary>
          <div className="border-t border-line p-4">
            <ActionForm action={updateTemplateAction.bind(null, t.id)} submitLabel="Save template">
              {(["technique", "findings", "impression", "recommendations"] as const).map((s) => (
                <Field key={s} label={`Standard ${s}`}><textarea name={s} rows={s === "findings" ? 4 : 2} defaultValue={t.sections[s] ?? ""} className={inputCls} /></Field>
              ))}
            </ActionForm>
          </div>
        </details>
      ))}
    </div>
  );
}

async function Org({ hospitalId }: { hospitalId: string }) {
  const [h, branches, depts] = await Promise.all([
    db.one<{ name: string; code: string; timezone: string }>("SELECT name, code, timezone FROM hospitals WHERE id=$1", [hospitalId]),
    db.query<{ id: string; name: string; city: string | null; timezone: string }>("SELECT id, name, city, timezone FROM branches WHERE hospital_id=$1 ORDER BY name", [hospitalId]),
    db.query<{ code: string; name: string; branch: string | null }>("SELECT d.code, d.name, b.name branch FROM departments d LEFT JOIN branches b ON b.id=d.branch_id WHERE d.hospital_id=$1 ORDER BY d.code", [hospitalId]),
  ]);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title={`${h?.name} (${h?.code})`}>
        <p className="mb-3 text-sm text-muted">Timezone {h?.timezone}. All records are scoped to this hospital; additional hospitals are isolated tenants.</p>
        <h3 className="mb-1 text-xs font-semibold uppercase text-muted">Branches</h3>
        <ul className="mb-4 space-y-1 text-sm">{branches.map((b) => <li key={b.id}>{b.name} <span className="text-muted">· {b.city ?? "—"} · {b.timezone}</span></li>)}</ul>
        <ActionForm action={addBranchAction} submitLabel="Add branch" resetOnSuccess className="grid grid-cols-2 gap-2 space-y-0">
          <Field label="Branch name"><input name="name" className={inputCls} /></Field>
          <Field label="City"><input name="city" className={inputCls} /></Field>
        </ActionForm>
      </Card>
      <Card title="Departments">
        <ul className="mb-4 space-y-1 text-sm">{depts.map((d) => <li key={d.code}><code className="text-xs">{d.code}</code> {d.name} <span className="text-muted">· {d.branch ?? "—"}</span></li>)}</ul>
        <ActionForm action={addDepartmentAction} submitLabel="Add department" resetOnSuccess>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Code"><input name="code" className={inputCls} /></Field>
            <Field label="Name"><input name="name" className={inputCls} /></Field>
          </div>
          <Field label="Branch"><select name="branch_id" className={inputCls}>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
        </ActionForm>
      </Card>
    </div>
  );
}

async function Holidays({ hospitalId }: { hospitalId: string }) {
  const rows = await db.query<{ id: string; holiday_date: string; name: string }>("SELECT * FROM holidays WHERE hospital_id=$1 ORDER BY holiday_date", [hospitalId]);
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <Card title="Holiday calendar" bodyClass="p-0">
        <Table>
          <thead><tr><Th>Date</Th><Th>Holiday</Th><Th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}><Td>{fmtDate(r.holiday_date + "T06:00:00Z")}</Td><Td>{r.name}</Td>
              <Td className="text-right"><ActionButton variant="ghost" action={removeHolidayAction.bind(null, r.id)} confirm={`Remove ${r.name}?`}>Remove</ActionButton></Td></tr>
          ))}</tbody>
        </Table>
      </Card>
      <Card title="Add holiday">
        <p className="mb-2 text-xs text-muted">Bookings on holidays raise an overridable scheduling conflict.</p>
        <ActionForm action={addHolidayAction} submitLabel="Save" resetOnSuccess>
          <Field label="Date" required><input name="date" type="date" className={inputCls} required /></Field>
          <Field label="Name" required><input name="name" className={inputCls} required /></Field>
        </ActionForm>
      </Card>
    </div>
  );
}

async function Checklists({ hospitalId }: { hospitalId: string }) {
  const rows = await db.query<{ id: string; name: string; category: string; items: { key: string; label: string }[] }>(
    "SELECT id, name, category, items FROM qa_checklists WHERE hospital_id=$1 ORDER BY category", [hospitalId]);
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {rows.map((c) => (
        <Card key={c.id} title={c.name}>
          <ActionForm action={updateChecklistAction.bind(null, c.id)} submitLabel="Save checklist">
            <Field label="Items (one per line)"><textarea name="items" rows={Math.max(3, c.items.length + 1)} className={inputCls} defaultValue={c.items.map((i) => i.label).join("\n")} /></Field>
          </ActionForm>
        </Card>
      ))}
    </div>
  );
}
