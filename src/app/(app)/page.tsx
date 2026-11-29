import { redirect } from "next/navigation";
import { ROLE_HOME } from "@/lib/rbac";
import { demoViewRole, openDemoAccess, requireActor } from "@/server/auth";

export default async function Home() {
  const actor = await requireActor();
  // Open demo with "All access" starts where the patient journey starts; a chosen role lands on its own workspace.
  if (openDemoAccess() && (await demoViewRole()) === "ALL") redirect("/ma");
  redirect(ROLE_HOME[actor.role] ?? "/notifications");
}
