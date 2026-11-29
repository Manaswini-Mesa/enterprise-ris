/**
 * Versioned SQL migrations. Applied in order by `migrate()` in db.ts and
 * recorded in `schema_migrations`. Never edit an applied migration — add a new one.
 */
import { MIGRATION_MA } from "./migrations-ma";
import { MIGRATION_RAD } from "./migrations-rad";
import { MIGRATION_PEERQA } from "./migrations-peerqa";
import { MIGRATION_PLATFORM } from "./migrations-platform";

export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001_core",
    sql: /* sql */ `
-- ===================== Organisation =====================
CREATE TABLE hospitals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  name text NOT NULL,
  city text,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  branch_id uuid REFERENCES branches(id),
  code text NOT NULL,
  name text NOT NULL,
  UNIQUE (hospital_id, code)
);

-- ===================== Identity & RBAC =====================
CREATE TABLE roles (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text
);
CREATE TABLE permissions (
  id text PRIMARY KEY,
  module text NOT NULL,
  description text NOT NULL
);
CREATE TABLE role_permissions (
  role_id text NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id text NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  email text NOT NULL UNIQUE,
  full_name text NOT NULL,
  password_hash text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  notification_prefs jsonb NOT NULL DEFAULT '{"in_app":true,"email":false,"sms":false}',
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE user_roles (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id text NOT NULL REFERENCES roles(id),
  PRIMARY KEY (user_id, role_id)
);
CREATE TABLE sessions (
  id text PRIMARY KEY, -- sha256 of the cookie token
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_role text NOT NULL REFERENCES roles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  user_agent text
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

-- ===================== People =====================
CREATE TABLE patients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  mrn text NOT NULL,
  full_name text NOT NULL,
  dob date,
  gender text NOT NULL CHECK (gender IN ('male','female','other','unknown')),
  phone text,
  email text,
  address text,
  referring_doctor text,
  referring_department text,
  patient_type text NOT NULL DEFAULT 'OP' CHECK (patient_type IN ('OP','IP','EMERGENCY')),
  clinical_history text,
  allergies text,
  safety_info text,
  is_temporary boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','merged','archived')),
  merged_into_id uuid REFERENCES patients(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hospital_id, mrn)
);
CREATE INDEX patients_name_idx ON patients (lower(full_name));
CREATE INDEX patients_phone_idx ON patients (phone);
CREATE TABLE patient_identifiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES patients(id),
  system text NOT NULL,
  value text NOT NULL,
  UNIQUE (system, value)
);
CREATE TABLE patient_merge_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  source_patient_id uuid NOT NULL REFERENCES patients(id),
  target_patient_id uuid NOT NULL REFERENCES patients(id),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','rejected')),
  requested_by uuid REFERENCES users(id),
  decided_by uuid REFERENCES users(id),
  decision_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (source_patient_id <> target_patient_id)
);

CREATE TABLE practitioners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  user_id uuid UNIQUE REFERENCES users(id),
  full_name text NOT NULL,
  specialization text NOT NULL DEFAULT 'Radiology',
  subspecialization text,
  modalities text[] NOT NULL DEFAULT '{}',
  is_senior boolean NOT NULL DEFAULT false,
  max_daily_workload int NOT NULL DEFAULT 30,
  on_call boolean NOT NULL DEFAULT false,
  availability_status text NOT NULL DEFAULT 'available'
    CHECK (availability_status IN ('available','on_leave','sick','off_duty')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  user_id uuid UNIQUE REFERENCES users(id),
  full_name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('technician','front_desk','nurse','other')),
  qualifications text[] NOT NULL DEFAULT '{}', -- modality codes
  availability_status text NOT NULL DEFAULT 'available'
    CHECK (availability_status IN ('available','on_leave','sick','off_duty')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===================== Resources =====================
CREATE TABLE modalities (
  id text PRIMARY KEY, -- MR, CT, XR, US, MG, PET, FL, DEXA
  name text NOT NULL,
  dicom_code text NOT NULL
);
CREATE TABLE rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  branch_id uuid REFERENCES branches(id),
  department_id uuid REFERENCES departments(id),
  code text NOT NULL,
  name text NOT NULL,
  modality_id text NOT NULL REFERENCES modalities(id),
  capacity int NOT NULL DEFAULT 1,
  open_time time NOT NULL DEFAULT '08:00',
  close_time time NOT NULL DEFAULT '20:00',
  cleaning_buffer_min int NOT NULL DEFAULT 10,
  emergency_available boolean NOT NULL DEFAULT true,
  maintenance_status text NOT NULL DEFAULT 'operational'
    CHECK (maintenance_status IN ('operational','maintenance','down')),
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (hospital_id, code)
);
CREATE TABLE equipment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  room_id uuid NOT NULL REFERENCES rooms(id),
  modality_id text NOT NULL REFERENCES modalities(id),
  code text NOT NULL,
  name text NOT NULL,
  manufacturer text,
  model text,
  ae_title text,
  avg_procedure_min int NOT NULL DEFAULT 20,
  prep_buffer_min int NOT NULL DEFAULT 5,
  cleaning_buffer_min int NOT NULL DEFAULT 10,
  status text NOT NULL DEFAULT 'operational' CHECK (status IN ('operational','maintenance','down')),
  UNIQUE (hospital_id, code)
);
-- Resource blocks: maintenance, cleaning, breakdown, infection control, emergency hold.
CREATE TABLE equipment_maintenance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  room_id uuid REFERENCES rooms(id),
  equipment_id uuid REFERENCES equipment(id),
  kind text NOT NULL CHECK (kind IN ('maintenance','cleaning','breakdown','infection_control','emergency_hold')),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','cancelled')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at > start_at),
  CHECK (room_id IS NOT NULL OR equipment_id IS NOT NULL)
);
CREATE INDEX maint_window_idx ON equipment_maintenance (start_at, end_at);

CREATE TABLE report_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  code text NOT NULL,
  name text NOT NULL,
  modality_id text NOT NULL REFERENCES modalities(id),
  body_part text,
  sections jsonb NOT NULL, -- {technique, findings, impression, recommendations}
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (hospital_id, code)
);
CREATE TABLE procedures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  code text NOT NULL,
  name text NOT NULL,
  modality_id text NOT NULL REFERENCES modalities(id),
  body_part text NOT NULL,
  duration_min int NOT NULL CHECK (duration_min > 0),
  requires_contrast boolean NOT NULL DEFAULT false,
  requires_prep boolean NOT NULL DEFAULT false,
  prep_instructions text,
  template_id uuid REFERENCES report_templates(id),
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (hospital_id, code)
);

CREATE TABLE doctor_rosters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  practitioner_id uuid NOT NULL REFERENCES practitioners(id),
  work_date date NOT NULL,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  break_start timestamptz,
  break_end timestamptz,
  shift_type text NOT NULL DEFAULT 'day' CHECK (shift_type IN ('day','evening','night','on_call')),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','leave','sick','swapped','cancelled')),
  replacement_practitioner_id uuid REFERENCES practitioners(id),
  notes text,
  CHECK (end_at > start_at)
);
CREATE INDEX doctor_rosters_idx ON doctor_rosters (practitioner_id, work_date);
CREATE TABLE technician_rosters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL REFERENCES staff(id),
  room_id uuid REFERENCES rooms(id),
  work_date date NOT NULL,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  break_start timestamptz,
  break_end timestamptz,
  shift_type text NOT NULL DEFAULT 'day' CHECK (shift_type IN ('day','evening','night','on_call')),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','leave','sick','swapped','cancelled')),
  replacement_staff_id uuid REFERENCES staff(id),
  notes text,
  CHECK (end_at > start_at)
);
CREATE INDEX tech_rosters_idx ON technician_rosters (staff_id, work_date);
CREATE TABLE holidays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  holiday_date date NOT NULL,
  name text NOT NULL,
  UNIQUE (hospital_id, holiday_date)
);

-- ===================== Orders & scheduling =====================
CREATE TABLE radiology_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  order_no text NOT NULL UNIQUE,
  patient_id uuid NOT NULL REFERENCES patients(id),
  procedure_id uuid NOT NULL REFERENCES procedures(id),
  referring_doctor text NOT NULL,
  body_part text NOT NULL,
  laterality text NOT NULL DEFAULT 'NA' CHECK (laterality IN ('LEFT','RIGHT','BILATERAL','NA')),
  clinical_indication text NOT NULL,
  priority text NOT NULL DEFAULT 'ROUTINE' CHECK (priority IN ('ROUTINE','URGENT','EMERGENCY')),
  contrast_required boolean NOT NULL DEFAULT false,
  special_preparation text,
  requested_completion_date date,
  clinical_notes text,
  status text NOT NULL DEFAULT 'NEW' CHECK (status IN
    ('NEW','PENDING_VALIDATION','ACCEPTED','REQUIRES_CLARIFICATION','SCHEDULED','IN_PROGRESS','COMPLETED','CANCELLED','ON_HOLD')),
  rejection_reason text,
  clarification_note text,
  cancel_reason text,
  validated_by uuid REFERENCES users(id),
  validated_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1
);
CREATE INDEX orders_status_idx ON radiology_orders (hospital_id, status);
CREATE INDEX orders_patient_idx ON radiology_orders (patient_id);

CREATE TABLE appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  appointment_no text NOT NULL UNIQUE,
  order_id uuid NOT NULL REFERENCES radiology_orders(id),
  patient_id uuid NOT NULL REFERENCES patients(id),
  procedure_id uuid NOT NULL REFERENCES procedures(id),
  room_id uuid NOT NULL REFERENCES rooms(id),
  equipment_id uuid REFERENCES equipment(id),
  radiologist_id uuid REFERENCES practitioners(id),
  technician_id uuid REFERENCES staff(id),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'BOOKED' CHECK (status IN
    ('BOOKED','CONFIRMED','REMINDER_SENT','CHECKED_IN','WAITING','IN_PREPARATION','READY_FOR_SCAN',
     'IN_PROGRESS','SCAN_COMPLETED','CANCELLED','NO_SHOW','RESCHEDULED','ON_HOLD')),
  prep_confirmed boolean NOT NULL DEFAULT false,
  override_reason text,
  overridden_by uuid REFERENCES users(id),
  rescheduled_from_id uuid REFERENCES appointments(id),
  cancel_reason text,
  actual_start_at timestamptz,
  actual_end_at timestamptz,
  reminder_sent_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  CHECK (end_at > start_at)
);
CREATE INDEX appt_time_idx ON appointments (hospital_id, start_at);
CREATE INDEX appt_room_idx ON appointments (room_id, start_at);
CREATE INDEX appt_patient_idx ON appointments (patient_id);
-- Booking ledger used by the conflict checker. Rows for cancelled/rescheduled bookings are released.
CREATE TABLE appointment_resources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  resource_type text NOT NULL CHECK (resource_type IN ('room','equipment','radiologist','technician','patient')),
  resource_id uuid NOT NULL,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL, -- includes cleaning buffer for rooms/equipment
  released boolean NOT NULL DEFAULT false
);
CREATE INDEX appt_res_idx ON appointment_resources (resource_type, resource_id, start_at) WHERE NOT released;

CREATE TABLE patient_checkins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL UNIQUE REFERENCES appointments(id),
  checked_in_at timestamptz NOT NULL DEFAULT now(),
  checked_in_by uuid REFERENCES users(id),
  minutes_late int NOT NULL DEFAULT 0,
  identity_verified boolean NOT NULL DEFAULT false,
  safety_screening_complete boolean NOT NULL DEFAULT false,
  notes text
);

-- ===================== Studies & reporting =====================
CREATE TABLE studies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  study_uid text NOT NULL UNIQUE,
  accession_no text NOT NULL UNIQUE,
  order_id uuid NOT NULL REFERENCES radiology_orders(id),
  appointment_id uuid UNIQUE REFERENCES appointments(id),
  patient_id uuid NOT NULL REFERENCES patients(id),
  procedure_id uuid NOT NULL REFERENCES procedures(id),
  modality_id text NOT NULL REFERENCES modalities(id),
  equipment_id uuid REFERENCES equipment(id),
  started_at timestamptz,
  completed_at timestamptz,
  images_status text NOT NULL DEFAULT 'pending' CHECK (images_status IN ('pending','available','partial','missing')),
  images_available_at timestamptz,
  num_series int NOT NULL DEFAULT 0,
  num_images int NOT NULL DEFAULT 0,
  image_source text NOT NULL DEFAULT 'demo' CHECK (image_source IN ('demo','pacs')),
  status text NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN
    ('IN_PROGRESS','COMPLETED','IMAGES_AVAILABLE','REPORTING','REPORTED','CLOSED','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX studies_patient_idx ON studies (patient_id);
CREATE TABLE study_series (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  study_id uuid NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
  series_uid text NOT NULL UNIQUE,
  series_number int NOT NULL,
  description text,
  modality text NOT NULL,
  num_images int NOT NULL DEFAULT 0
);

CREATE TABLE reporting_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  study_id uuid NOT NULL REFERENCES studies(id),
  priority text NOT NULL CHECK (priority IN ('ROUTINE','URGENT','EMERGENCY')),
  status text NOT NULL DEFAULT 'UNASSIGNED' CHECK (status IN
    ('UNASSIGNED','ASSIGNED','IN_PROGRESS','PENDING_VERIFICATION','COMPLETED','CANCELLED')),
  assigned_to uuid REFERENCES practitioners(id),
  assigned_by uuid REFERENCES users(id),
  assigned_at timestamptz,
  sla_due_at timestamptz NOT NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1
);
-- Edge case "duplicate reporting tasks": at most one live task per study.
CREATE UNIQUE INDEX reporting_tasks_one_live ON reporting_tasks (study_id) WHERE status <> 'CANCELLED';
CREATE INDEX reporting_tasks_status_idx ON reporting_tasks (hospital_id, status, sla_due_at);

CREATE TABLE radiology_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  report_no text NOT NULL UNIQUE,
  study_id uuid NOT NULL UNIQUE REFERENCES studies(id),
  task_id uuid REFERENCES reporting_tasks(id),
  patient_id uuid NOT NULL REFERENCES patients(id),
  author_id uuid NOT NULL REFERENCES practitioners(id),
  verifier_id uuid REFERENCES practitioners(id),
  template_id uuid REFERENCES report_templates(id),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN
    ('DRAFT','IN_PROGRESS','PENDING_VERIFICATION','VERIFIED','SIGNED','FINALIZED','PUBLISHED')),
  clinical_indication text,
  examination text,
  technique text,
  comparison text,
  findings text,
  impression text,
  recommendations text,
  has_critical boolean NOT NULL DEFAULT false,
  has_addendum boolean NOT NULL DEFAULT false,
  current_version int NOT NULL DEFAULT 1,
  publish_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  verified_at timestamptz,
  signed_at timestamptz,
  finalized_at timestamptz,
  published_at timestamptz,
  lock_version int NOT NULL DEFAULT 1
);
CREATE INDEX reports_status_idx ON radiology_reports (hospital_id, status);
CREATE TABLE report_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES radiology_reports(id),
  version_no int NOT NULL,
  kind text NOT NULL CHECK (kind IN ('draft','signed','addendum','correction')),
  content jsonb NOT NULL,
  reason text,
  author_user_id uuid REFERENCES users(id),
  author_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (report_id, version_no)
);
CREATE TABLE report_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES radiology_reports(id),
  version_no int NOT NULL,
  signer_practitioner_id uuid NOT NULL REFERENCES practitioners(id),
  signer_user_id uuid REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('author','verifier','addendum')),
  method text NOT NULL DEFAULT 'internal' CHECK (method IN ('internal','external_pending')),
  content_hash text NOT NULL,
  signed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE critical_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  report_id uuid NOT NULL REFERENCES radiology_reports(id),
  study_id uuid NOT NULL REFERENCES studies(id),
  patient_id uuid NOT NULL REFERENCES patients(id),
  category text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('critical','urgent','significant')),
  description text NOT NULL,
  identified_at timestamptz NOT NULL DEFAULT now(),
  identified_by uuid REFERENCES practitioners(id),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','NOTIFIED','ACKNOWLEDGED','ESCALATED','RESOLVED')),
  escalation_level int NOT NULL DEFAULT 0,
  ack_due_at timestamptz NOT NULL,
  resolution text,
  resolved_at timestamptz
);
CREATE TABLE critical_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  critical_finding_id uuid NOT NULL REFERENCES critical_findings(id),
  notified_person text NOT NULL,
  notified_role text,
  method text NOT NULL CHECK (method IN ('phone','in_person','secure_message','pager')),
  notified_at timestamptz NOT NULL DEFAULT now(),
  notified_by uuid REFERENCES users(id),
  acknowledged_at timestamptz,
  acknowledged_by_name text,
  read_back boolean NOT NULL DEFAULT false,
  escalation_level int NOT NULL DEFAULT 0,
  notes text
);

-- ===================== Peer review =====================
CREATE TABLE peer_review_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  name text NOT NULL,
  method text NOT NULL CHECK (method IN ('random','percentage','modality','high_risk','manual','complaint','followup')),
  modality_id text REFERENCES modalities(id),
  percentage numeric(5,2),
  sample_size int,
  lookback_days int NOT NULL DEFAULT 7,
  blind boolean NOT NULL DEFAULT true,
  due_days int NOT NULL DEFAULT 7,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE peer_review_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  case_no text NOT NULL UNIQUE,
  report_id uuid NOT NULL REFERENCES radiology_reports(id),
  study_id uuid NOT NULL REFERENCES studies(id),
  original_radiologist_id uuid NOT NULL REFERENCES practitioners(id),
  rule_id uuid REFERENCES peer_review_rules(id),
  source text NOT NULL CHECK (source IN ('random','percentage','modality','high_risk','manual','complaint','followup')),
  selection_reason text,
  blind boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'SELECTED' CHECK (status IN
    ('SELECTED','ASSIGNED','IN_REVIEW','COMPLETED','ESCALATED','ADJUDICATED','CLOSED','CANCELLED')),
  due_at timestamptz NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
-- Edge case "case already reviewed": one live review per report (follow-ups are allowed after closure).
CREATE UNIQUE INDEX peer_cases_one_live ON peer_review_cases (report_id)
  WHERE status NOT IN ('CANCELLED','CLOSED');
CREATE TABLE peer_review_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL REFERENCES peer_review_cases(id),
  reviewer_id uuid NOT NULL REFERENCES practitioners(id),
  assigned_by uuid REFERENCES users(id),
  method text NOT NULL DEFAULT 'manual' CHECK (method IN ('manual','auto')),
  status text NOT NULL DEFAULT 'ASSIGNED' CHECK (status IN ('ASSIGNED','IN_PROGRESS','COMPLETED','CANCELLED')),
  cancel_reason text,
  due_at timestamptz NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE UNIQUE INDEX peer_assign_one_live ON peer_review_assignments (case_id) WHERE status IN ('ASSIGNED','IN_PROGRESS');
CREATE TABLE peer_review_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL REFERENCES peer_review_cases(id),
  assignment_id uuid NOT NULL UNIQUE REFERENCES peer_review_assignments(id),
  reviewer_id uuid NOT NULL REFERENCES practitioners(id),
  findings text NOT NULL,
  interpretation text,
  impression text NOT NULL,
  recommendations text,
  completeness_score int CHECK (completeness_score BETWEEN 1 AND 5),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  revealed_at timestamptz,
  -- filled after the original report is revealed
  discrepancy_level text CHECK (discrepancy_level IN ('none','minor','moderate','major','critical')),
  score int,
  disagreement_type text,
  clinical_significance text,
  potential_impact text,
  comments text,
  learning_points text,
  escalation_required boolean NOT NULL DEFAULT false,
  classified_at timestamptz
);
CREATE TABLE discrepancy_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  case_id uuid NOT NULL REFERENCES peer_review_cases(id),
  result_id uuid NOT NULL REFERENCES peer_review_results(id),
  level text NOT NULL CHECK (level IN ('minor','moderate','major','critical')),
  original_finding text,
  reviewer_finding text,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','UNDER_ADJUDICATION','UPHELD','NOT_UPHELD','CLOSED')),
  adjudicator_id uuid REFERENCES practitioners(id),
  adjudication_notes text,
  final_level text CHECK (final_level IN ('none','minor','moderate','major','critical')),
  learning_points text,
  capa_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

-- ===================== QA =====================
CREATE TABLE qa_checklists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  category text NOT NULL,
  name text NOT NULL,
  items jsonb NOT NULL, -- [{key,label}]
  is_active boolean NOT NULL DEFAULT true
);
CREATE TABLE qa_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  audit_no text NOT NULL UNIQUE,
  title text NOT NULL,
  objective text NOT NULL,
  category text NOT NULL CHECK (category IN ('documentation','report_completeness','turnaround','patient_identification',
    'protocol_compliance','critical_communication','equipment_maintenance','scheduling_accuracy','peer_review_compliance')),
  checklist_id uuid REFERENCES qa_checklists(id),
  status text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','IN_PROGRESS','COMPLETED','CLOSED','CANCELLED')),
  auditor_user_id uuid REFERENCES users(id),
  due_date date NOT NULL,
  period_from date,
  period_to date,
  summary text,
  cancel_reason text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  closed_at timestamptz
);
CREATE TABLE qa_audit_samples (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id uuid NOT NULL REFERENCES qa_audits(id) ON DELETE CASCADE,
  study_id uuid NOT NULL REFERENCES studies(id),
  UNIQUE (audit_id, study_id) -- edge case: duplicate studies in sample
);
CREATE TABLE qa_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id uuid NOT NULL REFERENCES qa_audits(id),
  study_id uuid REFERENCES studies(id),
  checklist_item text NOT NULL,
  result text NOT NULL CHECK (result IN ('pass','fail','na')),
  grade text CHECK (grade IN ('observation','minor','major','critical')),
  description text,
  evidence text,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED','REOPENED','DISPUTED')),
  dispute_note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE capa_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  capa_no text NOT NULL UNIQUE,
  source_type text NOT NULL CHECK (source_type IN ('audit','incident','peer_review','other')),
  source_id uuid,
  finding_id uuid REFERENCES qa_findings(id),
  problem text NOT NULL,
  root_cause text,
  severity text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  risk_assessment text,
  corrective_action text,
  preventive_action text,
  owner_user_id uuid REFERENCES users(id),
  target_date date,
  status text NOT NULL DEFAULT 'IDENTIFIED' CHECK (status IN
    ('IDENTIFIED','RISK_ASSESSED','ACTION_ASSIGNED','IMPLEMENTATION','VERIFICATION','CLOSED')),
  evidence text,
  verification_result text,
  closure_approved_by uuid REFERENCES users(id),
  escalated boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE TABLE incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  incident_no text NOT NULL UNIQUE,
  occurred_at timestamptz NOT NULL,
  category text NOT NULL CHECK (category IN ('incorrect_patient','wrong_exam','scheduling_conflict','equipment_failure',
    'reporting_delay','report_correction','critical_communication_failure','missing_images','other')),
  severity text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  description text NOT NULL,
  patient_id uuid REFERENCES patients(id),
  study_id uuid REFERENCES studies(id),
  is_sensitive boolean NOT NULL DEFAULT false,
  reported_by uuid REFERENCES users(id),
  owner_user_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'REPORTED' CHECK (status IN ('REPORTED','INVESTIGATING','ESCALATED','RESOLVED','CLOSED')),
  investigation text,
  resolution text,
  preventive_measures text,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

-- ===================== Platform =====================
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  user_id uuid REFERENCES users(id),
  role_id text REFERENCES roles(id),
  title text NOT NULL,
  body text,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','critical')),
  category text NOT NULL,
  link text,
  entity_type text,
  entity_id text,
  dedupe_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR role_id IS NOT NULL)
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_role_idx ON notifications (role_id, created_at DESC);
-- Per-user read receipts (role-broadcast notifications are read per user).
CREATE TABLE notification_reads (
  notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, user_id)
);
CREATE TABLE outbound_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid REFERENCES notifications(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('email','sms')),
  recipient text NOT NULL,
  status text NOT NULL DEFAULT 'queued_no_provider' CHECK (status IN ('queued_no_provider','sent','failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scheduler_jobs (
  id text PRIMARY KEY,
  name text NOT NULL,
  job_group text NOT NULL,
  description text,
  cron text NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  enabled boolean NOT NULL DEFAULT true,
  max_retries int NOT NULL DEFAULT 2,
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_status text,
  lock_until timestamptz,
  locked_by text
);
CREATE TABLE scheduler_execution_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id text NOT NULL REFERENCES scheduler_jobs(id),
  run_key text NOT NULL UNIQUE, -- idempotency: job + scheduled slot (or manual uuid)
  trigger text NOT NULL CHECK (trigger IN ('schedule','manual','event')),
  status text NOT NULL CHECK (status IN ('running','success','failed')),
  attempt int NOT NULL DEFAULT 1,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  output text,
  error text,
  triggered_by uuid REFERENCES users(id)
);
CREATE INDEX sched_logs_job_idx ON scheduler_execution_logs (job_id, started_at DESC);

CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  hospital_id uuid REFERENCES hospitals(id),
  user_id uuid REFERENCES users(id),
  user_name text,
  role_id text,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  summary text,
  details jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_entity_idx ON audit_logs (entity_type, entity_id);
CREATE INDEX audit_time_idx ON audit_logs (created_at DESC);
-- Audit log is append-only.
CREATE FUNCTION audit_logs_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_logs is append-only'; END $$;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

CREATE TABLE system_settings (
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  key text NOT NULL,
  value jsonb NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (hospital_id, key)
);
CREATE TABLE sla_definitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  modality_id text REFERENCES modalities(id), -- null = default for all modalities
  priority text NOT NULL CHECK (priority IN ('ROUTINE','URGENT','EMERGENCY')),
  report_minutes int NOT NULL,
  UNIQUE (hospital_id, modality_id, priority)
);
CREATE TABLE integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  kind text NOT NULL CHECK (kind IN ('pacs','dicomweb','mwl','hl7','fhir','email','sms','signature')),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'pending_configuration' CHECK (status IN ('simulated','connected','pending_configuration','error')),
  config jsonb NOT NULL DEFAULT '{}',
  last_checked_at timestamptz,
  last_message text,
  UNIQUE (hospital_id, kind)
);
CREATE TABLE saved_filters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page text NOT NULL,
  name text NOT NULL,
  query text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, page, name)
);
CREATE TABLE counters (
  key text PRIMARY KEY,
  value bigint NOT NULL
);
`,
  },
  {
    id: "002_kpi_snapshots",
    sql: /* sql */ `
CREATE TABLE kpi_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES hospitals(id),
  snapshot_date date NOT NULL,
  metrics jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hospital_id, snapshot_date)
);
`,
  },
  MIGRATION_MA,
  MIGRATION_RAD,
  MIGRATION_PEERQA,
  MIGRATION_PLATFORM,
];
