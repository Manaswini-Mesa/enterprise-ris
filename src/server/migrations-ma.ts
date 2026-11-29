/** Module-owned migration (Medical Administration). Add new tables/columns needed by this module only. */
export const MIGRATION_MA = {
  id: "010_ma",
  sql: /* sql */ `
-- Appointments that need a human decision (resource block, staff absence, order change, emergency bump).
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS needs_review boolean NOT NULL DEFAULT false;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS review_note text;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS prep_note text;
CREATE INDEX IF NOT EXISTS appt_review_idx ON appointments (hospital_id) WHERE needs_review;
CREATE INDEX IF NOT EXISTS patients_dob_idx ON patients (hospital_id, dob);
`,
};
