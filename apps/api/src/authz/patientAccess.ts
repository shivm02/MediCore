import type { Pool } from 'pg';
import { pool } from '../db';
import { decide, roleAllows, Category, Decision, Facts } from './policy';
import type { Role } from '../rbac/permissions';

// One query loads every fact (no N+1). Latest consent row wins (history is append-only).
export async function loadFacts(db: Pool, patientId: number, staffId: number): Promise<Facts | null> {
  const { rows } = await db.query(
    `SELECT p.user_id,
       EXISTS (SELECT 1 FROM care_team_assignments c WHERE c.patient_id = p.id AND c.staff_id = $2 AND c.ended_at IS NULL) AS on_care_team,
       EXISTS (SELECT 1 FROM lab_orders l WHERE l.patient_id = p.id) AS has_lab_order,
       COALESCE((SELECT granted FROM consents WHERE patient_id = p.id AND scope = 'treatment'
                  ORDER BY granted_at DESC, id DESC LIMIT 1), FALSE) AS treatment_consent
     FROM patients p WHERE p.id = $1`, [patientId, staffId]);
  const r = rows[0];
  return r ? { ownerUserId: r.user_id, onCareTeam: r.on_care_team, hasLabOrder: r.has_lab_order, treatmentConsent: r.treatment_consent } : null;
}

export async function authorizePatientAccess(user: { id: number; role: Role }, patientId: number, category: Category, db: Pool = pool): Promise<Decision> {
  if (!roleAllows(user.role, category)) return decide(user, category, null); // role check first: no DB hit, no existence leak
  return decide(user, category, await loadFacts(db, patientId, user.id));
}
