-- Phase 4: scheduling integrity, explicit state machines (DB backstop), registration helpers.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- One timezone per provider (stored on the user); schedule blocks are local wall-clock times in that zone.
ALTER TABLE users ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata';
ALTER TABLE provider_schedules DROP COLUMN timezone;
ALTER TABLE provider_schedules ADD CONSTRAINT no_schedule_overlap EXCLUDE USING gist
  (provider_id WITH =, weekday WITH =,
   (tsrange(DATE '2000-01-01' + start_time, DATE '2000-01-01' + end_time)) WITH &&);

-- Appointments
ALTER TABLE appointments
  ADD COLUMN cancelled_at TIMESTAMPTZ,
  ADD COLUMN cancel_reason TEXT,
  ADD COLUMN created_by BIGINT REFERENCES users(id);
ALTER TABLE appointments ADD CONSTRAINT appt_duration
  CHECK (ends_at - starts_at BETWEEN interval '5 minutes' AND interval '4 hours');
ALTER TABLE appointments ADD CONSTRAINT appt_cancel_consistency
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL));

CREATE FUNCTION enforce_appointment_transition() RETURNS trigger AS $$
BEGIN
  IF OLD.status <> 'scheduled' AND (NEW.starts_at <> OLD.starts_at OR NEW.ends_at <> OLD.ends_at) THEN
    RAISE EXCEPTION 'only scheduled appointments can be moved';
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF (OLD.status::text, NEW.status::text) IN
     (('scheduled','checked_in'),('scheduled','cancelled'),('scheduled','no_show'),('checked_in','completed')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid appointment status transition % -> %', OLD.status, NEW.status;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_appointment_transition BEFORE UPDATE ON appointments
  FOR EACH ROW EXECUTE FUNCTION enforce_appointment_transition();

-- Waiting list
ALTER TABLE waiting_list
  ADD COLUMN duration_minutes INT NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 5 AND 240),
  ADD COLUMN removed_at TIMESTAMPTZ;
CREATE UNIQUE INDEX uq_waiting_active ON waiting_list (patient_id, provider_id)
  WHERE fulfilled_appointment_id IS NULL AND removed_at IS NULL;
CREATE INDEX idx_waiting_provider ON waiting_list (provider_id, created_at)
  WHERE fulfilled_appointment_id IS NULL AND removed_at IS NULL;

-- Encounters: open -> in_progress -> closed; closed is immutable
ALTER TABLE encounters ADD COLUMN started_at TIMESTAMPTZ;
ALTER TABLE encounters ADD CONSTRAINT enc_started CHECK (status = 'open' OR started_at IS NOT NULL);
CREATE FUNCTION enforce_encounter_rules() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'closed' THEN RAISE EXCEPTION 'closed encounter is immutable'; END IF;
  IF NEW.status <> OLD.status AND (OLD.status::text, NEW.status::text) NOT IN (('open','in_progress'),('in_progress','closed')) THEN
    RAISE EXCEPTION 'invalid encounter status transition % -> %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_encounter_rules BEFORE UPDATE ON encounters
  FOR EACH ROW EXECUTE FUNCTION enforce_encounter_rules();

CREATE FUNCTION diagnosis_requires_open_encounter() RETURNS trigger AS $$
BEGIN
  IF (SELECT status FROM encounters WHERE id = NEW.encounter_id) <> 'in_progress' THEN
    RAISE EXCEPTION 'diagnoses can only be added to an in-progress encounter';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_diagnosis_encounter_state BEFORE INSERT ON diagnoses
  FOR EACH ROW EXECUTE FUNCTION diagnosis_requires_open_encounter();

-- Patients: generated MRN + fuzzy name search
CREATE SEQUENCE mrn_seq START 100001;
ALTER TABLE patients ALTER COLUMN mrn SET DEFAULT ('MRN-' || lpad(nextval('mrn_seq')::text, 8, '0'));
CREATE INDEX idx_patients_name_trgm ON patients USING gin (full_name gin_trgm_ops);
