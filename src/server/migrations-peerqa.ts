/** Module-owned migration (Peer review + QA). Add new tables/columns needed by these modules only. */
export const MIGRATION_PEERQA = {
  id: "031_peerqa",
  sql: /* sql */ `
-- ---------------- Peer review
ALTER TABLE discrepancy_records ADD COLUMN IF NOT EXISTS feedback text;
ALTER TABLE discrepancy_records ADD COLUMN IF NOT EXISTS adjudicated_at timestamptz;
ALTER TABLE peer_review_rules ADD COLUMN IF NOT EXISTS updated_at timestamptz;
CREATE INDEX IF NOT EXISTS peer_assign_reviewer_idx ON peer_review_assignments (reviewer_id, status);
CREATE INDEX IF NOT EXISTS peer_cases_status_idx ON peer_review_cases (hospital_id, status);
CREATE INDEX IF NOT EXISTS discrepancy_case_idx ON discrepancy_records (case_id);

-- ---------------- QA audits
-- Explicit reason when a sampled study cannot be audited (counts as "complete" for that sample).
ALTER TABLE qa_audit_samples ADD COLUMN IF NOT EXISTS skip_reason text;
ALTER TABLE qa_audit_samples ADD COLUMN IF NOT EXISTS selection_method text;
ALTER TABLE qa_audit_samples ADD COLUMN IF NOT EXISTS added_by uuid REFERENCES users(id);
ALTER TABLE qa_audit_samples ADD COLUMN IF NOT EXISTS added_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE qa_findings ADD COLUMN IF NOT EXISTS resolution_note text;
ALTER TABLE qa_findings ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
-- One finding per audit + sampled study + checklist item (re-recording updates it).
CREATE UNIQUE INDEX IF NOT EXISTS qa_findings_one_per_item ON qa_findings (audit_id, study_id, checklist_item);

-- ---------------- CAPA
ALTER TABLE capa_records ADD COLUMN IF NOT EXISTS reopen_reason text;
ALTER TABLE capa_records ADD COLUMN IF NOT EXISTS progress_notes text;
ALTER TABLE capa_records ADD COLUMN IF NOT EXISTS escalated_at timestamptz;
CREATE INDEX IF NOT EXISTS capa_status_idx ON capa_records (hospital_id, status, target_date);

-- ---------------- Incidents
CREATE INDEX IF NOT EXISTS incidents_status_idx ON incidents (hospital_id, status);
`,
};
