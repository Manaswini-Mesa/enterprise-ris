import { NextResponse } from "next/server";
import { localDateStr, zonedInstant, addDaysStr } from "@/lib/time";
import { getActor } from "@/server/auth";
import { can } from "@/server/core";
import { db } from "@/server/db";
import { modalityWorklist } from "@/server/integrations";

export const dynamic = "force-dynamic";

/** JSON view of the DICOM Modality Worklist a scanner (AE title) would receive today. Simulated: no DICOM SCP is listening. */
export async function GET(_req: Request, { params }: { params: Promise<{ ae: string }> }) {
  const { ae } = await params;
  const actor = await getActor();
  if (!actor) return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  if (!can(actor, "schedule.read")) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const d = localDateStr();
  const items = await modalityWorklist(db, actor.hospitalId, ae, zonedInstant(d, "00:00"), zonedInstant(addDaysStr(d, 1), "00:00"));
  return NextResponse.json({ mode: "simulated", aeTitle: ae, date: d, items });
}
