-- MediCore core schema (synthetic data only). Owner: Express API.
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE user_role AS ENUM ('patient','receptionist','doctor','nurse','lab_technician','billing_officer','admin');
CREATE TYPE appointment_status AS ENUM ('scheduled','checked_in','completed','cancelled','no_show');
CREATE TYPE encounter_status AS ENUM ('open','in_progress','closed');
CREATE TYPE order_status AS ENUM ('ordered','in_progress','completed','cancelled');
CREATE TYPE invoice_status AS ENUM ('draft','issued','paid','void');
CREATE TYPE consent_scope AS ENUM ('treatment','lab_sharing','fhir_exchange','notifications');

CREATE TABLE departments (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE users (
  id BIGSERIAL PRIMARY KEY,
  email CITEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role user_role NOT NULL,
  department_id BIGINT REFERENCES departments(id),
  full_name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE patients (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT UNIQUE REFERENCES users(id),
  mrn TEXT NOT NULL UNIQUE,                 -- synthetic medical record number
  full_name TEXT NOT NULL,
  date_of_birth DATE NOT NULL CHECK (date_of_birth <= CURRENT_DATE),
  sex TEXT CHECK (sex IN ('female','male','other','unknown')),
  phone TEXT,
  email CITEXT,
  is_synthetic BOOLEAN NOT NULL DEFAULT TRUE CHECK (is_synthetic),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Record relationship: which staff may see which patient (resource-level authz)
CREATE TABLE care_team_assignments (
  patient_id BIGINT NOT NULL REFERENCES patients(id),
  staff_id BIGINT NOT NULL REFERENCES users(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  PRIMARY KEY (patient_id, staff_id, assigned_at)
);

CREATE TABLE provider_schedules (
  id BIGSERIAL PRIMARY KEY,
  provider_id BIGINT NOT NULL REFERENCES users(id),
  weekday SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  CHECK (end_time > start_time)
);

CREATE TABLE appointments (
  id BIGSERIAL PRIMARY KEY,
  patient_id BIGINT NOT NULL REFERENCES patients(id),
  provider_id BIGINT NOT NULL REFERENCES users(id),
  department_id BIGINT REFERENCES departments(id),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  status appointment_status NOT NULL DEFAULT 'scheduled',
  reason TEXT,
  version INT NOT NULL DEFAULT 1,           -- optimistic concurrency
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  time_range TSTZRANGE GENERATED ALWAYS AS (tstzrange(starts_at, ends_at, '[)')) STORED,
  -- CAPSTONE: the database itself forbids overlapping active appointments per doctor
  CONSTRAINT no_provider_overlap EXCLUDE USING gist
    (provider_id WITH =, time_range WITH &&)
    WHERE (status IN ('scheduled','checked_in'))
);
CREATE INDEX idx_appt_patient ON appointments(patient_id, starts_at);
CREATE INDEX idx_appt_provider_time ON appointments(provider_id, starts_at);

CREATE TABLE waiting_list (
  id BIGSERIAL PRIMARY KEY,
  patient_id BIGINT NOT NULL REFERENCES patients(id),
  provider_id BIGINT NOT NULL REFERENCES users(id),
  earliest TIMESTAMPTZ NOT NULL,
  latest TIMESTAMPTZ NOT NULL,
  fulfilled_appointment_id BIGINT REFERENCES appointments(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (latest > earliest)
);

CREATE TABLE encounters (
  id BIGSERIAL PRIMARY KEY,
  patient_id BIGINT NOT NULL REFERENCES patients(id),
  provider_id BIGINT NOT NULL REFERENCES users(id),
  appointment_id BIGINT UNIQUE REFERENCES appointments(id),
  status encounter_status NOT NULL DEFAULT 'open',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  notes TEXT,
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
CREATE INDEX idx_enc_patient ON encounters(patient_id);

CREATE TABLE diagnoses (
  id BIGSERIAL PRIMARY KEY,
  encounter_id BIGINT NOT NULL REFERENCES encounters(id),
  icd_code TEXT NOT NULL,
  description TEXT NOT NULL,
  recorded_by BIGINT NOT NULL REFERENCES users(id),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE medication_orders (
  id BIGSERIAL PRIMARY KEY,
  encounter_id BIGINT NOT NULL REFERENCES encounters(id),
  medication TEXT NOT NULL,
  dose_amount NUMERIC(10,3) NOT NULL CHECK (dose_amount > 0),
  dose_unit TEXT NOT NULL,
  frequency TEXT NOT NULL,
  duration_days INT NOT NULL CHECK (duration_days > 0),
  status order_status NOT NULL DEFAULT 'ordered',
  prescribed_by BIGINT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE lab_orders (
  id BIGSERIAL PRIMARY KEY,
  encounter_id BIGINT NOT NULL REFERENCES encounters(id),
  patient_id BIGINT NOT NULL REFERENCES patients(id),
  test_code TEXT NOT NULL,
  status order_status NOT NULL DEFAULT 'ordered',
  ordered_by BIGINT NOT NULL REFERENCES users(id),
  ordered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_lab_patient ON lab_orders(patient_id);

CREATE TABLE lab_results (
  id BIGSERIAL PRIMARY KEY,
  lab_order_id BIGINT NOT NULL REFERENCES lab_orders(id),
  patient_id BIGINT NOT NULL REFERENCES patients(id),   -- must equal order's patient (enforced in service + trigger below)
  value NUMERIC(12,4),
  unit TEXT NOT NULL,
  ref_low NUMERIC(12,4),
  ref_high NUMERIC(12,4),
  resulted_by BIGINT NOT NULL REFERENCES users(id),
  resulted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (lab_order_id)
);
CREATE FUNCTION check_lab_result_patient() RETURNS trigger AS $$
BEGIN
  IF NEW.patient_id <> (SELECT patient_id FROM lab_orders WHERE id = NEW.lab_order_id) THEN
    RAISE EXCEPTION 'lab result patient does not match order patient';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_lab_result_patient BEFORE INSERT OR UPDATE ON lab_results
  FOR EACH ROW EXECUTE FUNCTION check_lab_result_patient();

CREATE TABLE invoices (
  id BIGSERIAL PRIMARY KEY,
  patient_id BIGINT NOT NULL REFERENCES patients(id),
  encounter_id BIGINT REFERENCES encounters(id),
  status invoice_status NOT NULL DEFAULT 'draft',
  total_minor BIGINT NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE invoice_items (
  id BIGSERIAL PRIMARY KEY,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0)
);

CREATE TABLE consents (
  id BIGSERIAL PRIMARY KEY,
  patient_id BIGINT NOT NULL REFERENCES patients(id),
  scope consent_scope NOT NULL,
  granted BOOLEAN NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX idx_consent_lookup ON consents(patient_id, scope, granted_at DESC);

-- Append-only audit log (no UPDATE/DELETE allowed)
CREATE TABLE audit_logs (
  id BIGSERIAL PRIMARY KEY,
  request_id TEXT,
  actor_id BIGINT REFERENCES users(id),
  actor_role user_role,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  patient_id BIGINT,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed','denied','error')),
  ip INET,
  metadata JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_patient ON audit_logs(patient_id, created_at DESC);
CREATE FUNCTION audit_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit_logs is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_audit_no_mod BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();

-- Reliability tables
CREATE TABLE idempotency_keys (
  key TEXT NOT NULL, user_id BIGINT NOT NULL, request_hash TEXT NOT NULL,
  response JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (key, user_id)
);
CREATE TABLE processed_events (
  event_id TEXT PRIMARY KEY, source TEXT NOT NULL, processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE failed_jobs (
  id BIGSERIAL PRIMARY KEY, queue TEXT NOT NULL, payload JSONB NOT NULL,
  error TEXT, attempts INT NOT NULL, failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  retried_at TIMESTAMPTZ
);
