import { hasPermission, Permission, Role } from '../rbac/permissions';

// Record-level authorization = role permission + relationship to the patient + consent (where clinical).
// Pure decision logic (no I/O) so it is unit-testable; facts are loaded by loadFacts().
export type Category = 'demographics' | 'clinical' | 'lab' | 'billing' | 'consent_read' | 'consent_write' | 'access_log' | 'careteam'
  | 'booking' | 'demographics_write' | 'clinical_write' | 'encounter_manage' | 'diagnosis_write'
  | 'prescription_read' | 'prescription_write' | 'prescription_administer' | 'lab_order_write' | 'lab_collect' | 'lab_process' | 'billing_write';
type Rel = 'any' | 'care_team' | 'lab_order';
interface Policy { own?: Permission; staff?: Permission; rel: Partial<Record<Role, Rel>>; needsConsent?: boolean }

export const POLICY: Record<Category, Policy> = {
  demographics: { own: 'patient:read_own', staff: 'patient:read',
    rel: { receptionist: 'any', billing_officer: 'any', doctor: 'care_team', nurse: 'care_team' } },
  clinical: { own: 'clinical:read_own', staff: 'encounter:read', needsConsent: true,
    rel: { doctor: 'care_team', nurse: 'care_team' } },
  lab: { own: 'clinical:read_own', staff: 'lab:read', needsConsent: true,
    rel: { doctor: 'care_team', nurse: 'care_team', lab_technician: 'lab_order' } },
  billing: { own: 'billing:read_own', staff: 'billing:read', rel: { billing_officer: 'any' } },
  consent_read: { own: 'consent:manage_own', staff: 'consent:read', rel: { doctor: 'care_team', nurse: 'care_team' } },
  consent_write: { own: 'consent:manage_own', rel: {} },          // only the patient changes their own consent
  access_log: { own: 'audit:read_own', rel: {} },                 // patient sees who accessed their record
  careteam: { staff: 'careteam:manage', rel: { receptionist: 'any', admin: 'any' } },
  // Phase 4
  booking: { own: 'appointment:manage', staff: 'appointment:manage', rel: { receptionist: 'any' } },
  demographics_write: { staff: 'patient:update_demographics', rel: { receptionist: 'any' } },
  clinical_write: { staff: 'encounter:write', needsConsent: true, rel: { doctor: 'care_team', nurse: 'care_team' } },
  encounter_manage: { staff: 'encounter:manage', needsConsent: true, rel: { doctor: 'care_team' } },
  // Phase 5
  prescription_read: { own: 'clinical:read_own', staff: 'prescription:read', needsConsent: true, rel: { doctor: 'care_team', nurse: 'care_team' } },
  prescription_write: { staff: 'prescription:write', needsConsent: true, rel: { doctor: 'care_team' } },
  prescription_administer: { staff: 'prescription:administer', needsConsent: true, rel: { nurse: 'care_team' } },
  lab_order_write: { staff: 'lab:order', needsConsent: true, rel: { doctor: 'care_team' } },
  lab_collect: { staff: 'lab:collect', needsConsent: true, rel: { nurse: 'care_team', lab_technician: 'lab_order' } },
  lab_process: { staff: 'lab:result_write', needsConsent: true, rel: { lab_technician: 'lab_order' } },
  billing_write: { staff: 'billing:write', rel: { billing_officer: 'any' } },
  diagnosis_write: { staff: 'diagnosis:write', needsConsent: true, rel: { doctor: 'care_team' } },
};

export interface Facts { ownerUserId: number | null; onCareTeam: boolean; hasLabOrder: boolean; treatmentConsent: boolean }
export type Decision =
  | { ok: true; basis: string }
  | { ok: false; status: 403 | 404; code: string; message: string; reason: string };

const deny = (status: 403 | 404, code: string, message: string, reason: string): Decision => ({ ok: false, status, code, message, reason });
// 404 (not 403) for relationship failures so IDs can't be probed to learn which patients exist.
const notFound = (reason: string) => deny(404, 'NOT_FOUND', 'Patient not found', reason);

export function roleAllows(role: Role, category: Category): boolean {
  const pol = POLICY[category];
  const perm = role === 'patient' ? pol.own : pol.staff;
  return !!perm && hasPermission(role, perm);
}

export function decide(user: { id: number; role: Role }, category: Category, facts: Facts | null): Decision {
  const pol = POLICY[category];
  if (!roleAllows(user.role, category)) return deny(403, 'FORBIDDEN', 'You do not have permission to perform this action', 'role_not_permitted');
  if (!facts) return notFound('no_such_patient');
  if (user.role === 'patient') return facts.ownerUserId === user.id ? { ok: true, basis: 'own_record' } : notFound('not_own_record');
  const rel = pol.rel[user.role];
  const related = rel === 'any' || (rel === 'care_team' && facts.onCareTeam) || (rel === 'lab_order' && facts.hasLabOrder);
  if (!related) return notFound('no_relationship');
  if (pol.needsConsent && !facts.treatmentConsent)
    return deny(403, 'CONSENT_REQUIRED', 'Patient consent is required to access this record', 'consent_missing_or_revoked');
  return { ok: true, basis: rel === 'any' ? 'role_scope' : rel! };
}
