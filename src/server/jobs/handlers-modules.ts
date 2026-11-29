import { addDaysStr, localDateStr } from "@/lib/time";
import type { Queryable } from "../db";
import { notify, type Actor } from "../core";
import { autoAssign } from "../peer/assignment";
import { runSampling } from "../peer/selection";
import { peerDeadlineMonitor } from "../peer/stats";
import { auditReminders } from "../qa/audits";
import { capaDeadlineCheck } from "../qa/capa";
import { computeKpis, snapshotKpis } from "../qa/kpis";

type H = (c: Queryable, a: Actor, now: Date) => Promise<string>;
const summary = (r: unknown) =>
  r && typeof r === "object" && "summary" in r ? String((r as { summary: unknown }).summary)
    : typeof r === "string" ? r : typeof r === "number" ? `${r} item(s) processed` : JSON.stringify(r ?? "done").slice(0, 500);

/** Job handlers delegating to the peer-review and QA services. */
export const MODULE_HANDLERS: Record<string, H> = {
  "peer.sampling": async (c, a, now) => summary(await runSampling(c, a, now)),
  "peer.auto_assign": async (c, a, now) => summary(await autoAssign(c, a, now)),
  "peer.deadline_monitor": async (c, a, now) => summary(await peerDeadlineMonitor(c, a, now)),
  "qa.monthly_audit_reminder": async (c, a, now) => summary(await auditReminders(c, a, now)),
  "qa.capa_deadlines": async (c, a, now) => summary(await capaDeadlineCheck(c, a, now)),
  "qa.kpi_aggregation": async (c, a, now) => {
    const day = addDaysStr(localDateStr(now), -1);
    await snapshotKpis(c, a.hospitalId, day);
    return `KPI snapshot stored for ${day}.`;
  },
  "qa.weekly_report": async (c, a, now) => {
    const to = localDateStr(now);
    const from = addDaysStr(to, -6);
    const k = await computeKpis(c, a.hospitalId, { from, to });
    const body = `Weekly quality summary ${from} → ${to} is ready on the QA dashboard.`;
    for (const roleId of ["QA_MANAGER", "MANAGEMENT", "DEPT_HEAD"] as const) {
      await notify(c, { hospitalId: a.hospitalId, roleId, category: "summary", title: "Weekly quality report", body,
        link: `/qa?from=${from}&to=${to}`, dedupeKey: `qa-weekly:${roleId}:${to}` });
    }
    return `${body} (${Object.keys(k ?? {}).length} KPI groups)`;
  },
};
