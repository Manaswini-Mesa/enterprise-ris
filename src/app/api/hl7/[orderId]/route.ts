import { NextResponse } from "next/server";
import { getActor } from "@/server/auth";
import { AppError, audit, can } from "@/server/core";
import { db } from "@/server/db";
import { hl7ForOrder } from "@/server/integrations";

export const dynamic = "force-dynamic";

/** Preview the HL7 v2 message the RIS would send for an order (?type=ADT^A04|ORM^O01|ORU^R01). Not transmitted anywhere. */
export async function GET(req: Request, { params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const actor = await getActor();
  if (!actor) return new NextResponse("Authentication required", { status: 401 });
  if (!can(actor, "admin.settings") && !can(actor, "order.read")) return new NextResponse("Forbidden", { status: 403 });
  const type = new URL(req.url).searchParams.get("type") ?? "ORM^O01";
  if (!["ADT^A04", "ORM^O01", "ORU^R01"].includes(type)) return new NextResponse("Unsupported message type", { status: 400 });
  try {
    const msg = await hl7ForOrder(db, actor.hospitalId, orderId, type as "ADT^A04");
    await audit(db, actor, "hl7.preview", "order", orderId, `HL7 ${type} preview generated`);
    return new NextResponse(msg.replace(/\r/g, "\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  } catch (e) {
    if (e instanceof AppError) return new NextResponse(e.message, { status: e.status });
    return new NextResponse("Internal error", { status: 500 });
  }
}
