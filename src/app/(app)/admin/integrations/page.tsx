import { ActionButton } from "@/components/client";
import { Alert, Card, PageHeader, StatusBadge } from "@/components/ui";
import { fmtDateTime } from "@/lib/time";
import { requireActor } from "@/server/auth";
import { db } from "@/server/db";
import { testIntegrationAction } from "../actions";

export const metadata = { title: "Integrations" };

const DETAILS: Record<string, { standard: string; env?: string; endpoints: string[] }> = {
  pacs: { standard: "DICOM storage / query-retrieve", endpoints: ["Study metadata stored in studies / study_series"] },
  dicomweb: { standard: "DICOMweb QIDO-RS, WADO-RS", env: "DICOMWEB_BASE_URL, DICOMWEB_VIEWER_URL", endpoints: [] },
  mwl: { standard: "DICOM Modality Worklist (C-FIND), IHE Scheduled Workflow", endpoints: ["/api/mwl/{AE_TITLE} (JSON preview)"] },
  hl7: { standard: "HL7 v2.5 ADT^A04, ORM^O01, ORU^R01", env: "HL7_ENDPOINT (MLLP host:port)", endpoints: ["/api/hl7/{orderId}?type=ORM^O01 (message preview)"] },
  fhir: { standard: "HL7 FHIR R4", endpoints: ["/api/fhir/Patient/{id}", "/api/fhir/ServiceRequest/{id}", "/api/fhir/Appointment/{id}", "/api/fhir/ImagingStudy/{id}", "/api/fhir/DiagnosticReport/{id}", "/api/fhir/Task/{id}"] },
  email: { standard: "SMTP / transactional email API", env: "SMTP_URL", endpoints: ["Queued in outbound_messages"] },
  sms: { standard: "SMS gateway API", env: "SMS_API_URL, SMS_API_KEY", endpoints: ["Queued in outbound_messages"] },
  signature: { standard: "Digital signature provider (e.g. Aadhaar eSign / PKI)", env: "ESIGN_PROVIDER_URL", endpoints: [] },
};

export default async function Integrations() {
  const actor = await requireActor("admin.settings");
  const rows = await db.query<{ id: string; kind: string; name: string; status: string; last_checked_at: Date | null; last_message: string | null }>(
    "SELECT * FROM integrations WHERE hospital_id=$1 ORDER BY kind", [actor.hospitalId]);
  const queued = await db.one<{ n: number }>("SELECT count(*)::int n FROM outbound_messages WHERE status='queued_no_provider'");
  const sample = await db.one<{ id: string }>("SELECT o.id FROM radiology_orders o JOIN studies s ON s.order_id=o.id JOIN radiology_reports r ON r.study_id=s.id WHERE o.hospital_id=$1 AND r.status='PUBLISHED' LIMIT 1", [actor.hospitalId]);
  return (
    <>
      <PageHeader title="Integrations" crumbs={[{ href: "/admin", label: "Settings" }, { label: "Integrations" }]}
        subtitle="The RIS runs on its own. Adapters are labelled honestly: Simulated (demo data only), Pending configuration (not connected), Connected (verified)." />
      <div className="mb-4"><Alert tone="info" title="No hospital systems are connected in this deployment">
        No PACS, scanner, HIS or messaging provider is contacted. {queued?.n ?? 0} outbound email/SMS message(s) are queued without a provider.
      </Alert></div>
      <div className="grid gap-3 md:grid-cols-2">
        {rows.map((i) => {
          const d = DETAILS[i.kind];
          return (
            <Card key={i.id} title={i.name} actions={<StatusBadge status={i.status} />}>
              <dl className="space-y-1.5 text-sm">
                <div><dt className="inline text-muted">Standard: </dt><dd className="inline">{d?.standard}</dd></div>
                {d?.env && <div><dt className="inline text-muted">Configuration: </dt><dd className="inline"><code className="text-xs">{d.env}</code></dd></div>}
                {d?.endpoints.map((e) => <div key={e} className="text-xs text-muted">• {e}</div>)}
                <div className="pt-1 text-xs">{i.last_message}</div>
                <div className="text-xs text-muted">Last checked {fmtDateTime(i.last_checked_at)}</div>
              </dl>
              <div className="mt-3 flex flex-wrap gap-2">
                <ActionButton action={testIntegrationAction.bind(null, i.id)}>Test connection</ActionButton>
                {i.kind === "hl7" && sample && <a className="rounded-md border border-line px-3 py-1.5 text-sm text-brand hover:border-brand/50" href={`/api/hl7/${sample.id}?type=ORU%5ER01`} target="_blank">Preview ORU^R01</a>}
                {i.kind === "mwl" && <a className="rounded-md border border-line px-3 py-1.5 text-sm text-brand hover:border-brand/50" href="/api/mwl/NMH_CT1" target="_blank">Preview CT worklist</a>}
              </div>
            </Card>
          );
        })}
      </div>
    </>
  );
}
