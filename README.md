# Northgate RIS: Radiology Information System

A connected Radiology Information System for a hospital radiology department, covering the whole path from registration to
reporting, peer review and quality assurance:

**Medical Administration → Radiologist Workspace → Department Peer Review → Quality Assurance**, on one shared database and one workflow engine.

> **Demonstration system.** All patients, staff and records are synthetic. This is not a medical device and not a validated
> diagnostic workstation. No PACS, scanner, HIS or messaging provider is connected; integration adapters are labelled
> *Simulated* or *Pending configuration*. No regulatory certification is claimed.

- Live demo: https://enterprise-ris.vercel.app
- Repository: https://github.com/Manaswini-Mesa/enterprise-ris

---

## 1. Modules

| Module | Route | What it does |
|---|---|---|
| Medical Administration | `/ma` | Daily operations dashboard, patient registration with duplicate detection and authorised merge, temporary emergency identities, order management and validation, conflict-checked scheduling engine (room, scanner, radiologist, technician, patient, preparation, maintenance, holidays, breaks), day/week/month and room/modality/doctor/technician calendars with drag-and-drop rescheduling, check-in → preparation → scan board, rooms/equipment/resource blocks, doctor and technician rosters (leave, sickness, swaps, replacement, on-call) |
| Radiologist Workspace | `/radiology` | Prioritised worklist with SLA clocks, optimistic-lock claiming, allocation, study workspace (demographics, history, priors, image metadata, report editor), structured templates, autosave, configurable verification stage, sign with patient-identity confirmation, finalise and publish, addenda and corrections (original preserved), critical-finding communication with acknowledgement and escalation, turnaround metrics |
| Peer Review | `/peer-review` | Rule-based and manual case selection, eligibility check on publication, reviewer assignment (excludes author, conflicts of interest, unavailable or overloaded reviewers), blind review then reveal, discrepancy classification, escalation and senior adjudication, learning cases, access-controlled statistics |
| Quality Assurance | `/qa` | KPI dashboard (operational, clinical, resource) computed from records, audits with sampling and checklists, findings with evidence, disputes and reopening, CAPA lifecycle with closure approval, incidents with sensitive-data restriction, QA reports with CSV/Excel/PDF export |
| Reports & Analytics | `/analytics` | Volume, modality and room utilisation, doctor and technician workload, turnaround, SLA compliance, peer outcomes, discrepancies, audits, CAPA and incidents, filterable by date, site and modality; Excel/CSV/PDF export |
| Notifications | `/notifications` | In-app centre, read/unread, history, priority, role broadcasts, delivery preferences; email/SMS queued for a provider |
| Settings | `/admin` | Users, roles and an editable permission matrix, workflow settings, SLAs, procedure catalogue, report templates, organisation, holiday calendar, QA checklists, background jobs, integrations, audit trail, demo reset |

## 2. Workflow map (central engine)

Every status change goes through `transition()` in `src/server/workflow.ts`. It locks the row, validates the move against the
state machines in `src/lib/workflow-states.ts`, applies field changes and writes the audit trail, all in one transaction.

```
 1 Patient registered ─ 2 Order created ─ 3 Order validated (emergency bypass: configured + audited)
 4 Appointment scheduled ─ 5 Room/scanner/radiologist/technician allocated (conflict engine, advisory locks)
 6 Checked in ─ 7 Preparation (prep must be confirmed) ─ 8 Scan in progress  → study created (Study UID, accession)
 9 Scan completed ─ 10 Images available (or "missing images" path + alert)
11 Reporting task created (one live task per study; job recovers missed ones)
12 Radiologist claims (optimistic concurrency) ─ 13 Report drafted (autosave, versions)
14 Verified (optional, configurable) / signed (MRN confirmation, critical-finding communication required)
15 Finalised → published (HIS delivery pending configuration; retry job)
16 Peer-review eligibility check (high-risk always, % / modality sampling)
17 Reviewer assigned ─ 18 Blind review, reveal, classification, escalation, adjudication
19 QA monitoring (KPIs, audits, CAPA, incidents) ─ 20 Case closed (report published, reviews and critical findings resolved)
```

State machines: order, appointment, study, reporting task, report, critical finding, peer case, discrepancy, QA audit, CAPA, incident.

## 3. Architecture

- **Next.js 15 (App Router) + React 19 + TypeScript + Tailwind CSS v4 + lucide-react.** Server components read data; server
  actions mutate it through service functions. Every service function takes an `Actor` and checks permissions on the server.
- **PostgreSQL**, plain parameterised SQL. `DATABASE_URL` → node-postgres. Without it, **PGlite** (PostgreSQL compiled to
  WASM) runs embedded, persistent under `./.data/pglite` locally and in-memory on serverless (re-seeded on cold start, labelled in the UI).
- **Migrations** in `src/server/migrations*.ts`, applied in order and recorded in `schema_migrations`.
- **Background jobs**: database-backed cron scheduler (`src/server/jobs`). It is driven by an in-process loop (`instrumentation.ts`)
  on long-running servers, by `POST /api/cron/tick` for external cron, and by a throttled tick after page renders. It never uses browser timers.

```
src/
  app/(app)/{ma,radiology,peer-review,qa,analytics,notifications,admin,search}   pages + server actions
  app/api/{cron/tick,health,fhir/[type]/[id],hl7/[orderId],mwl/[ae]}            route handlers
  components/{ui,client,shell,charts}.tsx                                        design system
  lib/{rbac,workflow-states,time,nav}.ts                                         client-safe shared logic
  server/{db,migrations*,core,auth,password,workflow,action,seed*,admin,analytics,search,integrations,notifications}.ts
  server/{ma,radiology,peer,qa}/                                                 module services
  server/jobs/{defs,runner,handlers,handlers-modules}.ts                         scheduler
tests/                                                                           vitest suites (in-memory PostgreSQL)
```

### Database (main tables)
hospitals, branches, departments · users, roles, permissions, role_permissions, user_roles, sessions · patients,
patient_identifiers, patient_merge_requests · practitioners, staff, doctor_rosters, technician_rosters, holidays · modalities, rooms,
equipment, equipment_maintenance (resource blocks) · procedures, report_templates · radiology_orders, appointments,
appointment_resources (booking ledger), patient_checkins · studies, study_series · reporting_tasks, radiology_reports, report_versions,
report_signatures, critical_findings, critical_notifications · peer_review_rules, peer_review_cases, peer_review_assignments,
peer_review_results, discrepancy_records · qa_checklists, qa_audits, qa_audit_samples, qa_findings, capa_records, incidents,
kpi_snapshots · notifications, notification_reads, outbound_messages · scheduler_jobs, scheduler_execution_logs · audit_logs
(append-only, enforced by trigger) · system_settings, sla_definitions, integrations, saved_filters, counters.

Integrity guards at database level include: one live reporting task per study, one live peer review per report, one live
assignment per case, unique audit samples, unique job run keys (idempotency), and check constraints on every status column.

## 4. Roles & permissions

Twelve roles: System Administrator, Medical Administrator, Department Head, Radiologist, Senior Radiologist, Reporting
Coordinator, Peer Reviewer, QA Manager, QA Auditor, Technician, Front Desk, Hospital Management. The default matrix lives in
`src/lib/rbac.ts`. At runtime the database is authoritative, and admins edit it in **Settings → Users & roles → Permission matrix**.

| Capability | Admin | MA | Head | Rad | Sr Rad | Coord | Reviewer | QA Mgr | Auditor | Tech | Desk | Mgmt |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Register patients / create orders | ✓ | ✓ | | | | | | | | | ✓ | |
| Validate orders, schedule, override conflicts | ✓ | ✓ | | | | | | | | | book only | |
| Check-in / run scans | ✓ | ✓ | scan | | | | | | | ✓ | check-in | |
| Worklist, claim, draft, sign, addendum | | | ✓ | ✓ | ✓ | view | view | view | view | | | |
| Verify reports | | | ✓ | | ✓ | | | | | | | |
| Allocate reporting work | ✓ | | ✓ | | | ✓ | | | | | | |
| Peer review (assigned cases) | | | ✓ | ✓ | ✓ | | ✓ | | | | | |
| Configure sampling, assign reviewers | ✓ | | ✓ | | | | | | | | | |
| Adjudicate discrepancies | ✓ | | ✓ | | ✓ | | | | | | | |
| Radiologist-level peer statistics | ✓ | | ✓ | | | | | ✓ | | | | |
| QA dashboards / audits / CAPA management | ✓ | | view | | | | | ✓ | perform | | | view |
| Sensitive incident detail | ✓ | | ✓ | | | | | ✓ | | | | |
| Analytics / export | ✓ | view | ✓ | | | view | | ✓ | view | | | ✓ |
| Users, settings, jobs, demo reset | ✓ | | | | | | | | | | | |

An administrator cannot sign reports, which separates clinical duties from administrative ones. An MA cannot sign or alter
reports, and a peer reviewer cannot edit the original report. Every check runs on the server.

## 5. Scheduler & automation inventory

Times are in each job's timezone (default Asia/Kolkata). Every job supports enable/disable, cron editing, retries, run history
with errors, duplicate prevention and manual runs (**Settings → Scheduler**). A failed job alerts administrators.

| Job | Default schedule | Purpose |
|---|---|---|
| ma.calendar_refresh | 06:00 daily | Confirm today's reminded bookings; flag past bookings with no outcome |
| ma.appointment_reminders | hourly | Mark next-day bookings Reminder Sent; queue SMS |
| ma.pending_order_alerts | every 30 min | Orders awaiting validation, clarification or scheduling |
| ma.doctor_roster_sync / ma.technician_roster_sync | 05:00 / 05:05 | Extend rosters 14 days; sync leave/sick availability |
| ma.equipment_check | every 15 min | Apply maintenance/breakdown blocks to equipment status |
| ma.maintenance_alerts | 07:00 | Blocks in the next 48 h overlapping bookings |
| ma.conflict_detection | every 30 min | Re-validate upcoming bookings (staff absence, downtime, double booking) |
| ma.delayed_patient_alerts | every 10 min | Not arrived / waiting too long |
| ma.uncompleted_investigation_alerts | hourly | Overrunning scans |
| rad.task_generation | every 5 min | Recover missing reporting tasks; alert on missing images |
| rad.unassigned_alerts | every 15 min | Unassigned tasks near SLA |
| rad.sla_monitor | every 10 min | Overdue reports |
| rad.critical_escalation | every 5 min | Escalate unacknowledged critical findings up the chain |
| rad.publication_retry | every 10 min | Retry failed publications |
| peer.sampling | Mon 02:00 | Random sampling rules |
| peer.auto_assign | hourly | Assign selected cases to eligible reviewers |
| peer.deadline_monitor | 08:00 | Overdue reviews |
| qa.kpi_aggregation | 01:00 | Daily KPI snapshot |
| qa.weekly_report | Mon 09:00 | Weekly quality summary |
| qa.monthly_audit_reminder | 1st 09:00 | Audit reminders |
| qa.capa_deadlines | 08:00 | Escalate overdue CAPA |
| summary.ma_daily / summary.department_daily | 20:00 / 20:30 | End-of-day summaries |
| case.closure | hourly :15 | Close completed cases |

## 6. API inventory

| Endpoint | Auth | Purpose |
|---|---|---|
| Server actions under `src/app/**/actions.ts` | session + permission | All mutations (structured result: ok / error / conflicts) |
| `GET /api/health` | none | Liveness, database type, failed-job count |
| `GET,POST /api/cron/tick` | `Authorization: Bearer $CRON_SECRET` | Run due background jobs |
| `GET /api/fhir/{Patient,Practitioner,ServiceRequest,Appointment,ImagingStudy,DiagnosticReport,Task}/{id}` | session + role | FHIR R4 read (audited) |
| `GET /api/hl7/{orderId}?type=ADT^A04\|ORM^O01\|ORU^R01` | session + role | HL7 v2.5 message preview (not transmitted) |
| `GET /api/mwl/{AE_TITLE}` | session + role | DICOM Modality Worklist preview (simulated) |
| `GET /analytics/export?format=xls\|csv&dataset=…` | analytics.export | Excel (SpreadsheetML) / CSV export (audited) |
| `/analytics/print`, `/qa/reports/print` | analytics.export / qa.read | Print-ready pages for PDF |

## 7. Integration status

| Integration | Status | Notes |
|---|---|---|
| PACS / image archive | Simulated | Synthetic study and series metadata; no diagnostic images are shown or implied |
| DICOMweb (QIDO/WADO) | Pending configuration | Set `DICOMWEB_BASE_URL` (and optionally `DICOMWEB_VIEWER_URL`); "Test connection" performs a real QIDO-RS call |
| DICOM Modality Worklist | Simulated | Entries generated from appointments; JSON preview endpoint |
| HL7 v2 | Pending configuration | ADT/ORM/ORU builders implemented; no MLLP endpoint |
| FHIR R4 | Simulated (read API live) | Read-only resources served from RIS data |
| Email / SMS | Pending configuration | Messages queued in `outbound_messages` with status `queued_no_provider` |
| Digital signature | Pending configuration | Internal SHA-256 content signature recorded; external e-sign not connected |

## 8. Tests

```bash
npm test            # vitest, every suite runs against a fresh in-memory PostgreSQL seeded with demo data
npx tsc --noEmit    # type check
```

Suites: `seed` (volumes, no double-booking), `platform-scheduler` (every job runs; idempotent concurrent ticks; retries,
failure logging and admin alert; critical escalation; task recovery; cron validation), `platform-admin` (analytics equal direct
SQL; exports; anonymisation; search visibility; permission enforcement and lock-out guard; user and setting validation;
append-only audit; FHIR/HL7/MWL), plus module suites `ma-*`, `rad-*`, `peer-*`, `qa-*` and the end-to-end `journey` test
(patient → order → booking → check-in → scan → task → report → sign → publish → peer review → QA → case closed, with
failure and unauthorised-action checks). See the latest results in the section at the end of this file.

## 9. Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | Production: yes | (none) → embedded PGlite | PostgreSQL connection string (Neon, Supabase, RDS, …) |
| `DATABASE_SSL` | no | auto | `false` to disable TLS for local Postgres |
| `PGLITE_DIR` | no | `./.data/pglite` (`memory://` on Vercel) | Embedded database location |
| `SEED_ON_EMPTY` | no | `true` | Seed synthetic demo data into an empty database |
| `CRON_SECRET` | for external cron | (none) | Protects `/api/cron/tick` (Vercel Cron sends it automatically) |
| `SCHEDULER_INTERVAL_MS` | no | `60000` | In-process scheduler loop (long-running servers); `0` disables |
| `SCHEDULER_DISABLED` | no | `false` | Disable all automatic ticking |
| `SESSION_HOURS` | no | `10` | Session lifetime (one shift) |
| `DEMO_PASSWORD` | no | `Demo@1234` | Password for seeded demo accounts |
| `SHOW_DEMO_ACCOUNTS` | no | `true` | Show demo accounts on the login page |
| `ALLOW_DEMO_RESET` | no | `true` | Allow admins to reset demo data (also requires the `demo.mode` setting) |
| `DICOMWEB_BASE_URL`, `DICOMWEB_VIEWER_URL` | no | (none) | Enable DICOMweb connectivity and viewer links |

No secret is ever sent to the browser. Database access happens only in server code (`import "server-only"`).

## 10. Setup & deployment

```bash
npm install
npm run dev            # http://localhost:3000. Embedded DB is created and seeded on first request
npm test
npm run build && npm start
```

**Vercel:** import the repository, then add `DATABASE_URL` (e.g. a Neon/Supabase Postgres) and `CRON_SECRET`. `vercel.json`
schedules a daily tick (Hobby plan limit). For minute-level jobs, point an external scheduler (GitHub Actions, cron-job.org) at
`POST /api/cron/tick` with the bearer secret every 5 minutes. Jobs also advance opportunistically while people use the app.
Without `DATABASE_URL` the deployment runs an ephemeral in-memory database: fine for a demo, not for real data.

**Self-hosted / Docker:** `npm run build && npm start` with `DATABASE_URL`. The in-process scheduler runs every minute.

**Backups:** use the managed Postgres provider's point-in-time recovery, or schedule `pg_dump`. The audit log is append-only by trigger.

## 11. Security & privacy

Server-side permission checks on every action and API; hospital-scoped queries; scrypt password hashing; httpOnly SameSite
session cookies stored hashed with expiry; sessions revoked on role/password change; append-only audit log with user
attribution; sensitive incidents and radiologist-level peer data restricted by permission; security headers (frame denial,
nosniff, referrer policy); errors shown to users never expose internals. It is designed with India's DPDP Act principles in mind
(purpose limitation, access control, auditability, synthetic demo data). This is not a certification claim.

## 12. Demo accounts (synthetic)

Password for all: `Demo@1234`

| Role | Email |
|---|---|
| System Administrator | admin@demo.ris |
| Medical Administrator | ma@demo.ris |
| Radiology Department Head | head@demo.ris |
| Radiologist | radiologist@demo.ris |
| Senior Radiologist | senior@demo.ris |
| Reporting Coordinator | coordinator@demo.ris |
| Peer Reviewer (also Radiologist; switch role in top bar) | reviewer@demo.ris |
| QA Manager | qa@demo.ris |
| QA Auditor | auditor@demo.ris |
| Radiology Technician | tech@demo.ris |
| Front Desk / Registration | frontdesk@demo.ris |
| Hospital Management | management@demo.ris |

The demo data deliberately includes problems to work through: a broken PET-CT with bookings on it, MRI maintenance this
afternoon, a radiologist off sick with assigned work, another on leave, a delayed patient, incomplete preparation, a study with
missing images, an orphaned study with no reporting task, overdue reports, an unacknowledged critical finding, a failed
publication, a probable duplicate patient awaiting merge, an unidentified emergency patient, escalated discrepancies,
overdue CAPA and sensitive incidents.

## 13. Known limitations

- No real PACS, scanner, HIS or messaging integration. Adapters are ready but unconfigured, and image display is metadata only.
- On Vercel without `DATABASE_URL`, data is in memory per server instance and resets on cold start.
- Vercel Hobby cron runs daily, so frequent jobs need an external pinger (see deployment).
- Single-hospital tenant scoping is enforced in application queries; PostgreSQL row-level security policies are not enabled.
- Excel export uses SpreadsheetML 2003 (opens in Excel and LibreOffice). PDF uses the browser's print-to-PDF.
- English UI only. Not validated for clinical use.
