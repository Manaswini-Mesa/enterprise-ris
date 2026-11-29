import { redirect } from "next/navigation";
import { ROLE_HOME } from "@/lib/rbac";
import { requireActor } from "@/server/auth";

export default async function Home() {
  const actor = await requireActor();
  redirect(ROLE_HOME[actor.role] ?? "/notifications");
}
