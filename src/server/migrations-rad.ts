/** Module-owned migration (Radiologist workspace). Add new tables/columns needed by this module only. */
export const MIGRATION_RAD = {
  id: "021_rad_workspace",
  sql: /* sql */ `
-- Verifier ↔ author conversation (send-back comments, verification notes). Append-only by convention.
CREATE TABLE IF NOT EXISTS report_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES radiology_reports(id),
  kind text NOT NULL CHECK (kind IN ('send_back','verification_note','note')),
  body text NOT NULL,
  author_user_id uuid REFERENCES users(id),
  author_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_comments_report_idx ON report_comments (report_id, created_at);

-- Result delivery log (internal publication + simulated HIS result interface).
CREATE TABLE IF NOT EXISTS report_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES radiology_reports(id),
  channel text NOT NULL CHECK (channel IN ('internal','hl7')),
  status text NOT NULL CHECK (status IN ('delivered','pending_configuration','failed')),
  message text,
  version_no int,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_deliveries_report_idx ON report_deliveries (report_id, created_at);
CREATE INDEX IF NOT EXISTS reporting_tasks_assignee_idx ON reporting_tasks (assigned_to, status);
`,
};
