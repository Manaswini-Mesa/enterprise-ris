import { redirect } from "next/navigation";
import { getActor } from "@/server/auth";
import { ROLES } from "@/lib/rbac";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sign in" };

const DEMO: [string, keyof typeof ROLES][] = [
  ["admin@demo.ris", "ADMIN"], ["ma@demo.ris", "MA"], ["head@demo.ris", "DEPT_HEAD"], ["radiologist@demo.ris", "RADIOLOGIST"],
  ["senior@demo.ris", "SENIOR_RADIOLOGIST"], ["coordinator@demo.ris", "REPORTING_COORDINATOR"], ["reviewer@demo.ris", "PEER_REVIEWER"],
  ["qa@demo.ris", "QA_MANAGER"], ["auditor@demo.ris", "QA_AUDITOR"], ["tech@demo.ris", "TECHNICIAN"], ["frontdesk@demo.ris", "FRONT_DESK"],
  ["management@demo.ris", "MANAGEMENT"],
];

export default async function LoginPage() {
  if (await getActor()) redirect("/");
  const showDemo = process.env.SHOW_DEMO_ACCOUNTS !== "false";
  return (
    <main className="grid min-h-screen lg:grid-cols-[1fr_1.1fr]">
      <section className="hidden flex-col justify-between bg-sidebar p-10 text-white lg:flex">
        <div className="flex items-center gap-2">
          <div className="grid h-9 w-9 place-items-center rounded-md bg-white/10 font-bold">R</div>
          <div>
            <div className="font-semibold">Northgate RIS</div>
            <div className="text-xs text-white/60">Radiology Information System</div>
          </div>
        </div>
        <div>
          <h1 className="text-2xl font-semibold leading-snug">From registration to report, peer review and quality: one connected record.</h1>
          <ul className="mt-6 space-y-2 text-sm text-white/75">
            <li>Medical administration and conflict-checked scheduling</li>
            <li>Radiologist worklists, structured reporting, critical results</li>
            <li>Blinded peer review and discrepancy adjudication</li>
            <li>QA audits, CAPA, incidents and KPIs from live records</li>
          </ul>
        </div>
        <p className="text-xs text-white/50">Demonstration system with synthetic data. Not a medical device and not validated for diagnostic use.</p>
      </section>
      <section className="flex items-center justify-center p-6">
        <div className="w-full max-w-md">
          <h2 className="text-xl font-semibold text-navy">Sign in</h2>
          <p className="mt-1 text-sm text-muted">Use your hospital account.</p>
          <LoginForm />
          {showDemo && (
            <div className="mt-8">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Synthetic demo accounts</h3>
              <p className="mt-1 text-xs text-muted">
                Password for all: <code className="rounded bg-surface px-1 ring-1 ring-line">Demo@1234</code>. Click an account to fill the form.
              </p>
              <ul className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
                {DEMO.map(([email, role]) => (
                  <li key={email}>
                    <button type="button" data-fill={email}
                      className="demo-fill w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-left text-xs hover:border-brand/50">
                      <span className="block font-medium text-navy">{ROLES[role]}</span>
                      <span className="text-muted">{email}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
