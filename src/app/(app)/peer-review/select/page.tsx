import { requireActor } from "@/server/auth";
import { redirect } from "next/navigation";
import { can } from "@/server/core";
import { searchReportsForSelection } from "@/server/peer/selection";
import { fmtDateTime } from "@/lib/time";
import { Badge, Card, EmptyState, Field, PageHeader, Table, Td, Th, btnCls, inputCls } from "@/components/ui";
import { ActionForm } from "@/components/client";
import { selectCaseAction } from "../actions";

export default async function SelectCase({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  if (!can(actor, "peer.configure") && !can(actor, "peer.assign")) redirect("/forbidden?need=peer.assign");
  const q = (await searchParams).q ?? "";
  const results = q ? await searchReportsForSelection(actor, q) : [];
  return (
    <div>
      <PageHeader title="Select a case for peer review" crumbs={[{ href: "/peer-review", label: "Peer review" }, { label: "Select case" }]}
        subtitle="Search published reports by report number, accession, patient MRN or name." />
      <Card className="mb-4">
        <form className="flex flex-wrap gap-2" method="get">
          <input name="q" defaultValue={q} placeholder="Report no., accession, MRN or patient name" className={inputCls + " max-w-md"} aria-label="Search reports" />
          <button className={btnCls.secondary} type="submit">Search</button>
        </form>
      </Card>
      {q && (results.length === 0 ? <EmptyState title="No published reports match">Check the number, or try the patient&apos;s MRN.</EmptyState> : (
        <Card title={`${results.length} published report(s)`}>
          <Table><thead><tr><Th>Report</Th><Th>Accession</Th><Th>Study</Th><Th>Published</Th><Th>Peer review</Th><Th>Select</Th></tr></thead>
            <tbody>{results.map((r) => (
              <tr key={r.id}>
                <Td>{r.report_no}</Td><Td>{r.accession_no}</Td><Td>{r.modality_id} · {r.procedure_name}</Td><Td>{fmtDateTime(r.published_at)}</Td>
                <Td>{r.live_case ? <Badge tone="warn">Under review ({r.live_case})</Badge> : r.closed_case ? <Badge tone="ok">Reviewed ({r.closed_case})</Badge> : <span className="text-muted">Not reviewed</span>}</Td>
                <Td>{r.live_case ? <span className="text-xs text-muted">Already under review</span> : (
                  <ActionForm action={selectCaseAction} submitLabel="Select" onSuccessHref={(id) => `/peer-review/cases/${id}`} className="min-w-72">
                    <input type="hidden" name="report_id" value={r.id} />
                    <Field label="Source" required><select name="source" className={inputCls} defaultValue={r.closed_case ? "followup" : "manual"}>
                      <option value="manual">Manual selection</option><option value="complaint">Complaint / incident</option><option value="followup">Follow-up review</option></select></Field>
                    <Field label="Reason" required><textarea name="reason" rows={2} className={inputCls} /></Field>
                    <div className="flex gap-3">
                      <Field label="Due in (days)"><input name="due_days" type="number" min={1} max={60} defaultValue={7} className={inputCls + " w-24"} /></Field>
                      <label className="mt-5 flex items-center gap-1.5 text-sm"><input type="checkbox" name="blind" defaultChecked /> Blind review</label>
                    </div>
                    {r.closed_case && <p className="text-xs text-muted">Already reviewed — only a follow-up or complaint review is allowed.</p>}
                  </ActionForm>)}</Td>
              </tr>))}</tbody></Table>
        </Card>
      ))}
    </div>
  );
}
