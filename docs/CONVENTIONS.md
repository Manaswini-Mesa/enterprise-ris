# Engineering conventions (read before adding a module)

Stack: Next.js 15 App Router + React 19 + TypeScript + Tailwind v4 + lucide-react. PostgreSQL (node-postgres when
`DATABASE_URL` is set, otherwise embedded PGlite). Plain parameterised SQL. No ORM.

## Layers

| Layer | Where | Rules |
|---|---|---|
| Schema | `src/server/migrations.ts` (core, do not edit) + `src/server/migrations-<module>.ts` (module-owned) | Read the core schema before writing SQL. New tables/columns go in your module's migration file only. |
| Services | `src/server/<module>/*.ts` | Every exported function takes `actor: Actor` first, calls `assertPerm(actor, ...)`, does its work inside `tx(async (c) => …)` from `@/server/db`, scopes by `actor.hospitalId`, and writes `audit(c, actor, action, entityType, id, summary, details)` for every sensitive change. Throw `AppError` (or `invalid()`, `forbidden()`, `notFound()`) for expected failures, with a clear user-facing message and a recovery hint. Never swallow errors. |
| Status changes | `transition(c, actor, flow, id, to, { set })` from `@/server/workflow` | The ONLY way to change a `status` column. State machines are in `src/lib/workflow-states.ts`. |
| Cross-module hand-offs | `@/server/workflow`: `startScan`, `completeScan`, `registerImages`, `ensureReportingTask`, `onReportPublished`, `createPeerCase`, `closeStudyIfDone` | Use these instead of re-implementing the journey. |
| Notifications | `notify(c, {...})`, `notifyPractitioner`, `notifyStaff` from `@/server/core` | Use `dedupeKey` for anything a job or retry could repeat. |
| Server actions | `src/app/(app)/<module>/actions.ts` with `"use server"` | `return runAction(async () => service(await actorFor("perm"), input), { revalidate: ["/path"], message: "Saved" })`. Parse FormData with `formObject(fd)`; validate with zod or explicit checks. |
| Pages | `src/app/(app)/<module>/**/page.tsx` (server components) | First line: `const actor = await requireActor("perm")`. Read data via services or `db.query` scoped by `actor.hospitalId`. Hide buttons the actor cannot use (`can(actor, "perm")`), but the server action must still check. `export const dynamic = "force-dynamic"` is set by the layout. Next 15: `params`/`searchParams` are Promises. |
| UI | `@/components/ui` (server-safe: PageHeader, Card, Kpi, KpiGrid, Badge, StatusBadge, PriorityBadge, Alert, EmptyState, Table/Th/Td, KeyValues, Tabs, Field, inputCls, btnCls, LinkButton) and `@/components/client` (ActionForm, ActionButton, DataTable, FilterBar) | Reuse these. Don't build new design primitives. Calm palette tokens: `navy, brand, brand-soft, canvas, ink, muted, line`, module colours `ma/rad/peer/qa` (+`-soft`), status `ok/warn/crit/info/neutral` (+`-soft`). Never colour-only: always a text label. Compact KPI cards, readable tables, minimal text. Responsive down to tablet (and usable on phone). |
| Time | `@/lib/time` | Store timestamptz; display with `fmtDateTime/fmtDate/fmtTime` (Asia/Kolkata). Build instants from local date+time with `zonedInstant(date, "HH:MM")`. Today = `localDateStr()`. |
| Tests | `tests/<module>-*.test.ts` (vitest, in-memory PGlite, auto-seeded) | `asUser("ma@demo.ris")` from `tests/helpers.ts` gives an Actor. Call services directly. Test happy paths, failures and unauthorized access. `afterAll(closeDb)`. Run `npx vitest run tests/<file>`. |

## Demo accounts (password `Demo@1234`)
admin@ · ma@ · head@ (DEPT_HEAD, practitioner) · radiologist@ · senior@ · coordinator@ · reviewer@ (PEER_REVIEWER + RADIOLOGIST) ·
qa@ · auditor@ · tech@ (technician staff) · frontdesk@ · management@ — all `@demo.ris`. More radiologists: rohan.kulkarni@, farhan.qureshi@ (sick today), lakshmi.narayan@, vikram.sethi@, divya.ramesh@ (on leave), nikhil.bhat@.

## Rules
- Real persistence only: no hardcoded numbers, no buttons that do nothing, no local state standing in for the database.
- Every failure: clear message, preserve data, offer a recovery action.
- Imaging is demonstration metadata only: never present placeholder graphics as diagnostic images; label them.
- Do not edit shared files (`src/server/{db,core,auth,workflow,action,migrations,seed}.ts`, `src/components/*`, `src/lib/*`, `src/app/(app)/layout.tsx`).
  If you truly need a change there, describe it in your final report instead.
- Do not run `next build` / `next dev` (other people work in this folder concurrently). Use `npx tsc --noEmit` (only fix errors in your own files) and `npx vitest run tests/<your files>`.
