import { requireActor } from "@/server/auth";
import { myFeedback, myQueue } from "@/server/peer/review";
import { radiologistStats } from "@/server/peer/stats";
import { fmtDate } from "@/lib/time";
import { Alert, Badge, Card, EmptyState, Kpi, KpiGrid, PageHeader, StatusBadge, Table, Tabs, Td, Th } from "@/components/ui";
import Link from "next/link";

export default async function MyReviews({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor("peer.review");
  const tab = (await searchParams).tab === "feedback" ? "feedback" : "queue";
  const [q, fb, stats] = await Promise.all([myQueue(actor), myFeedback(actor), radiologistStats(actor)]);
  const me = stats.find((s) => s.self);
  const now = Date.now();
  return (
    <div>
      <PageHeader title="My peer reviews" subtitle={<Badge tone="peer">Peer review</Badge>} />
      {!actor.practitionerId && <Alert tone="warn" title="Your account is not linked to a radiologist">Peer reviews are assigned to radiologists only.</Alert>}
      <KpiGrid cols={4}>
        <Kpi label="Open reviews" value={q.open.length} />
        <Kpi label="Overdue" value={q.open.filter((r) => new Date(r.due_at).getTime() < now).length} tone={q.open.some((r) => new Date(r.due_at).getTime() < now) ? "crit" : "ok"} />
        <Kpi label="Completed by me" value={q.done.length} />
        <Kpi label="My reports reviewed (90 days)" value={me?.reviewed ?? 0} hint={me ? `${me.disc} reviewer disagreements` : undefined} />
      </KpiGrid>
      <Tabs tabs={[{ href: "/peer-review/my", label: "Queue", active: tab === "queue", count: q.open.length },
        { href: "/peer-review/my?tab=feedback", label: "Feedback on my reports", active: tab === "feedback", count: fb.length }]} />
      {tab === "queue" ? (
        <div className="space-y-4">
          <Card title="Assigned to me">
            {q.open.length === 0 ? <EmptyState title="No open reviews">New assignments appear here and in your notifications.</EmptyState> : (
              <Table><thead><tr><Th>Case</Th><Th>Study</Th><Th>Priority</Th><Th>Status</Th><Th>Due</Th><Th /></tr></thead>
                <tbody>{q.open.map((r) => {
                  const overdue = new Date(r.due_at).getTime() < now;
                  return (<tr key={r.case_id}><Td className="font-medium">{r.case_no}</Td><Td>{r.modality_id} · {r.procedure_name}</Td><Td>{r.priority}</Td>
                    <Td><span className="flex gap-1"><StatusBadge status={r.status} />{r.blind && <Badge tone="peer">Blind</Badge>}{r.submitted && <Badge tone="info">Submitted — classify</Badge>}</span></Td>
                    <Td>{fmtDate(r.due_at)} {overdue && <Badge tone="crit">Overdue</Badge>}</Td>
                    <Td><Link className="text-brand hover:underline" href={`/peer-review/cases/${r.case_id}`}>{r.submitted ? "Classify" : "Open review"}</Link></Td></tr>);
                })}</tbody></Table>
            )}
          </Card>
          <Card title="Completed by me">
            {q.done.length === 0 ? <EmptyState title="No completed reviews yet" /> : (
              <Table><thead><tr><Th>Case</Th><Th>Study</Th><Th>Completed</Th><Th>My classification</Th></tr></thead>
                <tbody>{q.done.map((r) => (<tr key={r.case_id}><Td><Link className="text-brand hover:underline" href={`/peer-review/cases/${r.case_id}`}>{r.case_no}</Link></Td>
                  <Td>{r.modality_id} · {r.procedure_name}</Td><Td>{fmtDate(r.completed_at)}</Td><Td>{r.level ?? "—"}</Td></tr>))}</tbody></Table>
            )}
          </Card>
        </div>
      ) : (
        <Card title="Feedback on my reports" actions={<span className="text-xs text-muted">Reviewers are anonymised</span>}>
          {fb.length === 0 ? <EmptyState title="No completed reviews of your reports" /> : (
            <ul className="divide-y divide-line">{fb.map((f) => (
              <li key={f.case_id} className="py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{f.case_no}</span><span className="text-muted">{f.modality_id} · {f.procedure_name}</span>
                  <Badge tone={f.level === "none" ? "ok" : ["major", "critical"].includes(f.level ?? "") ? "crit" : "warn"}>{f.level === "none" ? "Concordant" : `${f.level} disagreement`}</Badge>
                  {f.disc_status && <StatusBadge status={f.disc_status} />}<span className="text-xs text-muted">{fmtDate(f.classified_at)}</span></div>
                {f.level && ["major", "critical"].includes(f.level) && !["UPHELD", "NOT_UPHELD", "CLOSED"].includes(f.disc_status ?? "") &&
                  <p className="mt-1 text-xs text-warn">Reviewer disagreement, pending adjudication — not a confirmed error.</p>}
                {f.comments && <p className="mt-1"><span className="text-muted">Reviewer comments: </span>{f.comments}</p>}
                {(f.disc_learning || f.learning_points) && <p className="mt-1"><span className="text-muted">Learning points: </span>{f.disc_learning ?? f.learning_points}</p>}
                {f.adjudication_notes && <p className="mt-1"><span className="text-muted">Adjudication ({f.final_level}): </span>{f.adjudication_notes}</p>}
                {f.feedback && <p className="mt-1"><span className="text-muted">Feedback: </span>{f.feedback}</p>}
                <Link className="mt-1 inline-block text-xs text-brand hover:underline" href={`/peer-review/cases/${f.case_id}`}>Open comparison</Link>
              </li>))}</ul>
          )}
        </Card>
      )}
    </div>
  );
}
