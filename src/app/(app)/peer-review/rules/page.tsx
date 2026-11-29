import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { listRules } from "@/server/peer/selection";
import { getScoringFramework } from "@/server/peer/review";
import { label } from "@/lib/workflow-states";
import { Badge, Card, Field, PageHeader, Table, Td, Th, inputCls } from "@/components/ui";
import { ActionForm } from "@/components/client";
import { saveRuleAction } from "../actions";

type R = Awaited<ReturnType<typeof listRules>>[number];

function RuleForm({ rule, modalities }: { rule?: R; modalities: { id: string; name: string }[] }) {
  return (
    <ActionForm action={saveRuleAction.bind(null, rule?.id ?? null)} submitLabel={rule ? "Save" : "Create rule"} resetOnSuccess={!rule}>
      <div className="grid gap-3 md:grid-cols-4">
        <Field label="Name" required className="md:col-span-2"><input name="name" defaultValue={rule?.name} className={inputCls} /></Field>
        <Field label="Method" required><select name="method" defaultValue={rule?.method ?? "random"} className={inputCls}>
          {["random", "percentage", "modality", "high_risk", "manual", "complaint", "followup"].map((m) => <option key={m} value={m}>{label(m)}</option>)}</select></Field>
        <Field label="Modality" hint="Required for modality rules"><select name="modality_id" defaultValue={rule?.modality_id ?? ""} className={inputCls}>
          <option value="">Any</option>{modalities.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
        <Field label="Percentage" hint="Percentage / modality"><input name="percentage" type="number" step="0.1" min={0} max={100} defaultValue={rule?.percentage ?? ""} className={inputCls} /></Field>
        <Field label="Sample size" hint="Random rules"><input name="sample_size" type="number" min={1} defaultValue={rule?.sample_size ?? ""} className={inputCls} /></Field>
        <Field label="Lookback (days)"><input name="lookback_days" type="number" min={1} defaultValue={rule?.lookback_days ?? 7} className={inputCls} /></Field>
        <Field label="Due (days)" required><input name="due_days" type="number" min={1} defaultValue={rule?.due_days ?? 7} className={inputCls} /></Field>
      </div>
      <div className="flex gap-4 text-sm">
        <label className="flex items-center gap-1.5"><input type="checkbox" name="blind" defaultChecked={rule?.blind ?? true} /> Blind review</label>
        <label className="flex items-center gap-1.5"><input type="checkbox" name="is_active" defaultChecked={rule?.is_active ?? true} /> Active</label>
      </div>
    </ActionForm>
  );
}

export default async function Rules() {
  const actor = await requireActor("peer.configure");
  const [rules, modalities, fw] = await Promise.all([listRules(actor), db.query<{ id: string; name: string }>("SELECT id, name FROM modalities ORDER BY id"),
    getScoringFramework(db, actor.hospitalId)]);
  return (
    <div>
      <PageHeader title="Peer-review rules" crumbs={[{ href: "/peer-review", label: "Peer review" }, { label: "Rules" }]}
        subtitle="High-risk, percentage and modality rules also run when a report is published; random rules run on the weekly sampling job." />
      <div className="space-y-4">
        {rules.map((r) => (
          <Card key={r.id} title={<span className="flex items-center gap-2">{r.name}{r.is_active ? <Badge tone="ok">Active</Badge> : <Badge>Inactive</Badge>}
            <span className="text-xs font-normal text-muted">{r.cases} case(s) selected</span></span>}>
            <RuleForm rule={r} modalities={modalities} />
          </Card>))}
        <Card title="New rule"><RuleForm modalities={modalities} /></Card>
        <Card title={`Scoring framework: ${fw.name}`}>
          <Table><thead><tr><Th>Level</Th><Th>Score</Th><Th>Meaning</Th></tr></thead>
            <tbody>{fw.levels.map((l) => <tr key={l.level}><Td>{label(l.level)}</Td><Td>{l.score}</Td><Td>{l.label}</Td></tr>)}</tbody></Table>
          <p className="mt-2 text-xs text-muted">Configured in system setting “peer.scoring”; the RADPEER-like default applies when it is absent.</p>
        </Card>
      </div>
    </div>
  );
}
