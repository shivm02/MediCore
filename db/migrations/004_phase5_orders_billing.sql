-- Phase 5: prescriptions, lab workflow (catalog + specimen safety), billing integrity.

-- ===== Lab test catalog (reference metadata: units, reference ranges, critical and plausibility bounds). SYNTHETIC reference data.
CREATE TABLE lab_tests (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  ref_low NUMERIC(12,4) NOT NULL,
  ref_high NUMERIC(12,4) NOT NULL,
  critical_low NUMERIC(12,4),
  critical_high NUMERIC(12,4),
  plausible_min NUMERIC(12,4) NOT NULL,   -- outside this => almost certainly a data-entry error
  plausible_max NUMERIC(12,4) NOT NULL,
  CHECK (ref_low < ref_high),
  CHECK (plausible_min <= ref_low AND ref_high <= plausible_max),
  CHECK (critical_low IS NULL OR critical_low <= ref_low),
  CHECK (critical_high IS NULL OR critical_high >= ref_high)
);
INSERT INTO lab_tests (code, name, unit, ref_low, ref_high, critical_low, critical_high, plausible_min, plausible_max) VALUES
  ('CBC',  'Hemoglobin (CBC)',    'g/dL',   12.0,  17.5,  7.0,  20.0,   0,   30),
  ('GLU',  'Fasting glucose',     'mg/dL',  70,    99,    40,   400,    0,   1500),
  ('CHOL', 'Total cholesterol',   'mg/dL',  0,     199,   NULL, NULL,   0,   1000),
  ('CREA', 'Creatinine',          'mg/dL',  0.6,   1.3,   0.2,  10,     0,   30),
  ('NA',   'Sodium',              'mmol/L', 135,   145,   120,  160,    50,  250),
  ('K',    'Potassium',           'mmol/L', 3.5,   5.1,   2.5,  6.5,    0.5, 15),
  ('TSH',  'Thyroid stimulating hormone', 'mIU/L', 0.4, 4.0, NULL, NULL, 0, 500),
  ('WBC',  'White cell count',    '10^3/uL', 4.0,  11.0,  2.0,  30,     0,   500);
ALTER TABLE lab_orders ADD CONSTRAINT fk_lab_orders_test FOREIGN KEY (test_code) REFERENCES lab_tests(code);

ALTER TABLE lab_orders
  ADD COLUMN collected_by BIGINT REFERENCES users(id),
  ADD COLUMN collected_at TIMESTAMPTZ,
  ADD COLUMN status_changed_at TIMESTAMPTZ,
  ADD COLUMN status_changed_by BIGINT REFERENCES users(id),
  ADD COLUMN cancel_reason TEXT;
ALTER TABLE lab_results ADD COLUMN flag TEXT CHECK (flag IN ('normal','low','high','critical_low','critical_high'));
CREATE UNIQUE INDEX uq_lab_active_per_encounter ON lab_orders (encounter_id, test_code) WHERE status IN ('ordered','in_progress');
CREATE INDEX idx_lab_worklist ON lab_orders (status, ordered_at) WHERE status IN ('ordered','in_progress');

CREATE FUNCTION lab_order_insert_rules() RETURNS trigger AS $$
DECLARE e RECORD;
BEGIN
  SELECT patient_id, status INTO e FROM encounters WHERE id = NEW.encounter_id;
  IF e.patient_id IS DISTINCT FROM NEW.patient_id THEN RAISE EXCEPTION 'lab order patient does not match encounter patient'; END IF;
  IF e.status <> 'in_progress' THEN RAISE EXCEPTION 'lab orders require an in-progress encounter'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_lab_order_insert BEFORE INSERT ON lab_orders FOR EACH ROW EXECUTE FUNCTION lab_order_insert_rules();

CREATE FUNCTION enforce_lab_order_rules() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('completed','cancelled') THEN RAISE EXCEPTION 'completed or cancelled lab orders are immutable'; END IF;
  IF (NEW.encounter_id, NEW.patient_id, NEW.test_code, NEW.ordered_by) IS DISTINCT FROM (OLD.encounter_id, OLD.patient_id, OLD.test_code, OLD.ordered_by) THEN
    RAISE EXCEPTION 'lab order identity cannot be changed';
  END IF;
  IF NEW.status <> OLD.status AND (OLD.status::text, NEW.status::text) NOT IN
     (('ordered','in_progress'),('ordered','cancelled'),('in_progress','completed'),('in_progress','cancelled')) THEN
    RAISE EXCEPTION 'invalid lab order status transition % -> %', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'cancelled' AND (NEW.cancel_reason IS NULL OR length(trim(NEW.cancel_reason)) < 5) THEN
    RAISE EXCEPTION 'cancellation requires a reason';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_lab_order_rules BEFORE UPDATE ON lab_orders FOR EACH ROW EXECUTE FUNCTION enforce_lab_order_rules();

-- A result can only be entered for an in-progress (specimen collected) order, and completes it atomically.
-- (Named so it fires AFTER the Phase 1 patient-match trigger, which sorts earlier alphabetically.)
CREATE FUNCTION lab_result_requires_in_progress() RETURNS trigger AS $$
BEGIN
  IF (SELECT status FROM lab_orders WHERE id = NEW.lab_order_id) <> 'in_progress' THEN
    RAISE EXCEPTION 'lab results require an in-progress order';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_lab_result_state BEFORE INSERT ON lab_results FOR EACH ROW EXECUTE FUNCTION lab_result_requires_in_progress();
CREATE FUNCTION lab_result_completes_order() RETURNS trigger AS $$
BEGIN
  UPDATE lab_orders SET status = 'completed', status_changed_at = now(), status_changed_by = NEW.resulted_by WHERE id = NEW.lab_order_id;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_lab_result_complete AFTER INSERT ON lab_results FOR EACH ROW EXECUTE FUNCTION lab_result_completes_order();

-- ===== Prescriptions (medication_orders)
ALTER TABLE medication_orders
  ADD COLUMN status_changed_at TIMESTAMPTZ,
  ADD COLUMN status_changed_by BIGINT REFERENCES users(id),
  ADD COLUMN cancel_reason TEXT;
CREATE UNIQUE INDEX uq_rx_active_per_encounter ON medication_orders (encounter_id, lower(medication)) WHERE status IN ('ordered','in_progress');

CREATE FUNCTION medication_order_insert_rules() RETURNS trigger AS $$
BEGIN
  IF (SELECT status FROM encounters WHERE id = NEW.encounter_id) <> 'in_progress' THEN
    RAISE EXCEPTION 'prescriptions require an in-progress encounter';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_rx_insert BEFORE INSERT ON medication_orders FOR EACH ROW EXECUTE FUNCTION medication_order_insert_rules();

CREATE FUNCTION enforce_medication_order_rules() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('completed','cancelled') THEN RAISE EXCEPTION 'completed or cancelled prescriptions are immutable'; END IF;
  IF (NEW.encounter_id, NEW.medication, NEW.dose_amount, NEW.dose_unit, NEW.frequency, NEW.duration_days, NEW.prescribed_by)
     IS DISTINCT FROM
     (OLD.encounter_id, OLD.medication, OLD.dose_amount, OLD.dose_unit, OLD.frequency, OLD.duration_days, OLD.prescribed_by) THEN
    RAISE EXCEPTION 'prescription details cannot be changed; cancel and re-order';
  END IF;
  IF NEW.status <> OLD.status AND (OLD.status::text, NEW.status::text) NOT IN
     (('ordered','in_progress'),('ordered','cancelled'),('in_progress','completed'),('in_progress','cancelled')) THEN
    RAISE EXCEPTION 'invalid prescription status transition % -> %', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'cancelled' AND (NEW.cancel_reason IS NULL OR length(trim(NEW.cancel_reason)) < 5) THEN
    RAISE EXCEPTION 'cancellation requires a reason';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_rx_rules BEFORE UPDATE ON medication_orders FOR EACH ROW EXECUTE FUNCTION enforce_medication_order_rules();

-- ===== Billing
ALTER TABLE invoices
  ADD COLUMN issued_at TIMESTAMPTZ, ADD COLUMN paid_at TIMESTAMPTZ, ADD COLUMN voided_at TIMESTAMPTZ,
  ADD COLUMN void_reason TEXT, ADD COLUMN created_by BIGINT REFERENCES users(id);
CREATE UNIQUE INDEX uq_invoice_encounter ON invoices (encounter_id) WHERE encounter_id IS NOT NULL AND status <> 'void';
CREATE INDEX idx_invoices_patient ON invoices (patient_id, created_at DESC);

CREATE TABLE payments (
  id BIGSERIAL PRIMARY KEY,
  invoice_id BIGINT NOT NULL REFERENCES invoices(id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  method TEXT NOT NULL CHECK (method IN ('cash','card_sandbox','upi_sandbox','insurance_sandbox')),  -- sandbox only: no real payments
  reference TEXT,
  received_by BIGINT NOT NULL REFERENCES users(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_payments_invoice ON payments (invoice_id);
CREATE FUNCTION payments_append_only() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'payments are append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_payments_no_mod BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION payments_append_only();

-- Items may only change while the invoice is a draft; the invoice total is maintained by the database from the items.
CREATE FUNCTION invoice_items_draft_only() RETURNS trigger AS $$
DECLARE inv_id BIGINT; st invoice_status;
BEGIN
  inv_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
  SELECT status INTO st FROM invoices WHERE id = inv_id;
  IF st <> 'draft' THEN RAISE EXCEPTION 'invoice items can only change while the invoice is a draft'; END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_items_draft_only BEFORE INSERT OR UPDATE OR DELETE ON invoice_items FOR EACH ROW EXECUTE FUNCTION invoice_items_draft_only();
CREATE FUNCTION invoice_items_sync_total() RETURNS trigger AS $$
DECLARE inv_id BIGINT;
BEGIN
  inv_id := COALESCE(NEW.invoice_id, OLD.invoice_id);
  UPDATE invoices SET total_minor = (SELECT COALESCE(SUM(amount_minor), 0) FROM invoice_items WHERE invoice_id = inv_id) WHERE id = inv_id;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_items_sync_total AFTER INSERT OR UPDATE OR DELETE ON invoice_items FOR EACH ROW EXECUTE FUNCTION invoice_items_sync_total();

CREATE FUNCTION enforce_invoice_rules() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('paid','void') THEN RAISE EXCEPTION 'paid or void invoices are immutable'; END IF;
  IF NEW.status <> OLD.status AND (OLD.status::text, NEW.status::text) NOT IN (('draft','issued'),('draft','void'),('issued','paid'),('issued','void')) THEN
    RAISE EXCEPTION 'invalid invoice status transition % -> %', OLD.status, NEW.status;
  END IF;
  IF OLD.status <> 'draft' AND NEW.total_minor <> OLD.total_minor THEN RAISE EXCEPTION 'invoice total is fixed once issued'; END IF;
  IF OLD.status = 'draft' AND NEW.status = 'issued' AND NEW.total_minor <= 0 THEN RAISE EXCEPTION 'cannot issue an empty invoice'; END IF;
  IF NEW.status = 'void' AND EXISTS (SELECT 1 FROM payments WHERE invoice_id = OLD.id) THEN RAISE EXCEPTION 'invoice has payments and cannot be voided'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_invoice_rules BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION enforce_invoice_rules();

-- Race-proof payment rules: lock the invoice row, only issued invoices, never exceed the balance.
CREATE FUNCTION payment_guard() RETURNS trigger AS $$
DECLARE inv invoices%ROWTYPE; paid BIGINT;
BEGIN
  SELECT * INTO inv FROM invoices WHERE id = NEW.invoice_id FOR UPDATE;
  IF inv.status <> 'issued' THEN RAISE EXCEPTION 'payments can only be recorded against issued invoices'; END IF;
  SELECT COALESCE(SUM(amount_minor), 0) INTO paid FROM payments WHERE invoice_id = NEW.invoice_id;
  IF paid + NEW.amount_minor > inv.total_minor THEN RAISE EXCEPTION 'payment exceeds the invoice balance'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_payment_guard BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION payment_guard();
CREATE FUNCTION payment_marks_paid() RETURNS trigger AS $$
BEGIN
  IF (SELECT COALESCE(SUM(amount_minor), 0) FROM payments WHERE invoice_id = NEW.invoice_id) = (SELECT total_minor FROM invoices WHERE id = NEW.invoice_id) THEN
    UPDATE invoices SET status = 'paid', paid_at = now() WHERE id = NEW.invoice_id;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_payment_paid AFTER INSERT ON payments FOR EACH ROW EXECUTE FUNCTION payment_marks_paid();
