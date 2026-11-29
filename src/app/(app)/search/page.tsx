import Link from "next/link";
import { Card, EmptyState, PageHeader, StatusBadge } from "@/components/ui";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { globalSearch } from "@/server/search";

export const metadata = { title: "Search" };

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const actor = await requireActor();
  const { q = "" } = await searchParams;
  const groups = await globalSearch(db, actor, q);
  const total = Object.values(groups).reduce((n, g) => n + g.length, 0);
  return (
    <>
      <PageHeader title="Search" subtitle={q ? `${total} result${total === 1 ? "" : "s"} for “${q}”. Only records your role may view are shown.` : "Search by patient name, MRN, phone, order, appointment, accession, report number or doctor."} />
      {q.trim().length < 2 ? (
        <EmptyState title="Type at least 2 characters">Use the search box in the top bar.</EmptyState>
      ) : total === 0 ? (
        <EmptyState title="No matches">Check the spelling, try part of the name, or search by MRN / phone digits.</EmptyState>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {Object.entries(groups).map(([group, hits]) => (
            <Card key={group} title={`${group} (${hits.length})`} bodyClass="p-0">
              <ul className="divide-y divide-line">
                {hits.map((h) => (
                  <li key={h.id}>
                    <Link href={h.href} className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-brand-soft/50">
                      <span className="min-w-0"><span className="block font-medium text-navy">{h.title}</span><span className="block truncate text-xs text-muted">{h.subtitle}</span></span>
                      {h.status && <StatusBadge status={h.status} />}
                    </Link>
                  </li>
                ))}
              </ul>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
