import Link from "next/link";
import { EmptyState, btnCls } from "@/components/ui";
import { ageFromDob, fmtDate, fmtDateTime } from "@/lib/time";
import { label } from "@/lib/workflow-states";
import { requireActor } from "@/server/auth";
import { AppError } from "@/server/core";
import { SECTION_KEYS, SECTION_LABELS, SIGNED_STATES } from "@/server/radiology/common";
import { getReportForPrint } from "@/server/radiology/workspace";
import { PrintButton } from "../../../_components/controls";

export default async function PrintReportPage({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor("worklist.read");
  const { id } = await params;
  let data;
  try {
    data = await getReportForPrint(actor, id);
  } catch (e) {
    if (e instanceof AppError && e.code === "NOT_FOUND") return <EmptyState title="Report not found" action={<Link className={btnCls.primary} href="/radiology/worklist">Back to worklist</Link>} />;
    throw e;
  }
  const { report: r, versions, signatures } = data;
  const signed = SIGNED_STATES.includes(r.status);
  const authorSig = [...signatures].reverse().find((s) => s.role === "author" || s.role === "verifier");
  const amendments = versions.filter((v) => v.kind === "addendum" || v.kind === "correction");
  const age = ageFromDob(r.dob);

  return (
    <div className="mx-auto max-w-3xl">
      <div className="no-print mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href={`/radiology/studies/${r.study_id}`} className={btnCls.secondary}>Back to study</Link>
        <PrintButton />
      </div>
      <article className="rounded-lg border border-line bg-surface p-8 text-[13px] leading-relaxed text-ink print:border-0 print:p-0">
        <header className="mb-5 border-b-2 border-navy pb-3">
          <div className="text-lg font-semibold text-navy">{r.hospital_name}</div>
          <div className="text-xs text-muted">Department of Radiology & Imaging · Radiology report</div>
        </header>
        {!signed && (
          <div className="mb-4 rounded border border-warn-fill/50 bg-warn-soft px-3 py-2 text-sm font-semibold text-warn">
            PRELIMINARY — NOT SIGNED ({label(r.status)}). Not valid for clinical decisions.
          </div>
        )}
        <dl className="mb-5 grid grid-cols-2 gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
          {([
            ["Patient", r.patient_name], ["MRN", r.mrn], ["DOB / age", r.dob ? `${fmtDate(r.dob)} (${age} y)` : "Unknown"], ["Gender", label(r.gender)],
            ["Examination", r.procedure_name], ["Accession", r.accession_no], ["Report no.", r.report_no], ["Priority", label(r.priority)],
            ["Referring doctor", r.referring_doctor], ["Study date", fmtDateTime(r.completed_at)], ["Order", r.order_no],
          ] as [string, string][]).map(([k, v]) => (
            <div key={k}><dt className="text-muted">{k}</dt><dd className="font-medium">{v}</dd></div>
          ))}
        </dl>
        {SECTION_KEYS.map((k) => {
          const v = String(r[k] ?? "").trim();
          if (!v && k === "recommendations") return null;
          return (
            <section key={k} className="mb-3 break-inside-avoid">
              <h2 className="text-xs font-bold uppercase tracking-wide text-navy">{SECTION_LABELS[k]}</h2>
              <p className={`whitespace-pre-wrap ${k === "impression" ? "font-semibold" : ""}`}>{v || "—"}</p>
            </section>
          );
        })}
        {r.has_critical && <p className="mb-3 text-xs font-semibold text-crit">Critical result: communicated to the clinical team as recorded in the RIS critical-findings log.</p>}

        <section className="mt-5 border-t border-line pt-3 text-xs">
          {signed && authorSig ? (
            <>
              <div>Electronically signed by <span className="font-semibold">{authorSig.signer}</span> on {fmtDateTime(r.signed_at)}</div>
              {r.verifier_name && r.verified_at && <div>Verified by {r.verifier_name} on {fmtDateTime(r.verified_at)}</div>}
              <div className="text-muted">Signature: {authorSig.method === "internal" ? "internal (system hash)" : "external provider pending"} · SHA-256 {authorSig.content_hash.slice(0, 16)}…</div>
              {r.published_at && <div className="text-muted">Published {fmtDateTime(r.published_at)}</div>}
            </>
          ) : <div className="text-muted">Author: {r.author_name} · not signed</div>}
        </section>

        {amendments.length > 0 && (
          <section className="mt-5 border-t border-line pt-3">
            <h2 className="mb-2 text-xs font-bold uppercase tracking-wide text-navy">Addenda & corrections</h2>
            {amendments.map((v) => (
              <div key={v.id} className="mb-2 break-inside-avoid">
                <div className="text-xs font-semibold">{label(v.kind)} (v{v.version_no}) — {v.author_name}, {fmtDateTime(v.created_at)}</div>
                {v.reason && <div className="text-xs">Reason: {v.reason}</div>}
                <p className="whitespace-pre-wrap">{v.kind === "addendum" ? v.content.addendum : "The report text above incorporates this correction. The originally signed version is retained in the record."}</p>
              </div>
            ))}
          </section>
        )}
        <footer className="mt-8 border-t border-line pt-2 text-[11px] text-muted">
          Demonstration system with synthetic data — not a validated medical device or diagnostic record. Printed {fmtDateTime(new Date())} by {actor.name}.
        </footer>
      </article>
    </div>
  );
}
