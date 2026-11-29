"use server";

import { runAction } from "@/server/action";
import { actorFor } from "@/server/auth";
import { audit } from "@/server/core";
import { db } from "@/server/db";

export async function savePrefsAction(fd: FormData) {
  return runAction(async () => {
    const a = await actorFor();
    const prefs = { in_app: true, email: fd.get("email") === "on", sms: fd.get("sms") === "on" };
    await db.query("UPDATE users SET notification_prefs=$2 WHERE id=$1", [a.userId, JSON.stringify(prefs)]);
    await audit(db, a, "user.notification_prefs", "user", a.userId, "Notification preferences updated", prefs);
  }, { revalidate: ["/notifications"], message: "Preferences saved" });
}
