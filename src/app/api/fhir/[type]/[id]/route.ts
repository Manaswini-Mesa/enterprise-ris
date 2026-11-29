import { NextResponse } from "next/server";
import type { Permission } from "@/lib/rbac";
import { getActor } from "@/server/auth";
import { AppError, audit, can } from "@/server/core";
import { db } from "@/server/db";
import { fhirResource } from "@/server/integrations";

export const dynamic = "force-dynamic";

const PERM: Record<string, Permission> = {
  Patient: "patient.read", Practitioner: "roster.read", ServiceRequest: "order.read", Appointment: "schedule.read",
  ImagingStudy: "worklist.read", DiagnosticReport: "worklist.read", Task: "worklist.read",
};

/** Read-only FHIR R4 endpoint (session-authenticated, role-checked, audited). */
export async function GET(_req: Request, { params }: { params: Promise<{ type: string; id: string }> }) {
  const { type, id } = await params;
  const actor = await getActor();
  if (!actor) return NextResponse.json(outcome("login", "Authentication required"), { status: 401 });
  const perm = PERM[type];
  if (!perm) return NextResponse.json(outcome("not-supported", `Unsupported resource type ${type}`), { status: 400 });
  if (!can(actor, perm)) return NextResponse.json(outcome("forbidden", "Not permitted for your role"), { status: 403 });
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json(outcome("not-found", "Unknown id"), { status: 404 });
  try {
    const res = await fhirResource(db, actor.hospitalId, type, id);
    await audit(db, actor, "fhir.read", type, id, `FHIR read ${type}/${id}`);
    return NextResponse.json(res, { headers: { "Content-Type": "application/fhir+json" } });
  } catch (e) {
    if (e instanceof AppError) return NextResponse.json(outcome(e.status === 404 ? "not-found" : "processing", e.message), { status: e.status });
    console.error(e);
    return NextResponse.json(outcome("exception", "Internal error"), { status: 500 });
  }
}

function outcome(code: string, text: string) {
  return { resourceType: "OperationOutcome", issue: [{ severity: "error", code, diagnostics: text }] };
}
