-- Phase 3: one active care-team assignment per (patient, staff); supporting indexes.
CREATE UNIQUE INDEX uq_care_team_active ON care_team_assignments (patient_id, staff_id) WHERE ended_at IS NULL;
CREATE INDEX idx_care_team_staff_active ON care_team_assignments (staff_id, patient_id) WHERE ended_at IS NULL;
CREATE INDEX idx_audit_actor ON audit_logs (actor_id, created_at DESC);
CREATE INDEX idx_audit_action ON audit_logs (action, created_at DESC);
