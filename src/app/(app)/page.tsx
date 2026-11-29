import { redirect } from "next/navigation";
import { ROLE_HOME } from "@/lib/rbac";
import { openDemoAccess, requireActor } from "@/server/auth";

export default async function Home() {
  const actor = await requireActor();
  // Open demo starts where the patient journey starts: Medical Administration.
  redirect(openDemoAccess() ? "/ma" : ROLE_HOME[actor.role] ?? "/notifications");
}
