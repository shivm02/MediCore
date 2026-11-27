import { hasPermission, Permission, Role } from '../rbac/permissions';
import type { Decision } from './policy';

export type ApptAction = 'read' | 'manage' | 'checkin';
export interface ApptFacts { patientUserId: number | null; providerId: number; onCareTeam: boolean }

const permFor = (role: Role, action: ApptAction): Permission =>
  action === 'read' ? (role === 'patient' ? 'appointment:read_own' : 'appointment:read')
  : action === 'manage' ? 'appointment:manage' : 'appointment:checkin';
export const apptRoleAllows = (role: Role, action: ApptAction) => hasPermission(role, permFor(role, action));

const notFound = (reason: string): Decision => ({ ok: false, status: 404, code: 'NOT_FOUND', message: 'Appointment not found', reason });

// Appointment data is scheduling (not clinical) so no treatment consent is needed, but visibility is still relationship-bound.
export function decideAppointment(user: { id: number; role: Role }, action: ApptAction, f: ApptFacts | null): Decision {
  if (!apptRoleAllows(user.role, action))
    return { ok: false, status: 403, code: 'FORBIDDEN', message: 'You do not have permission to perform this action', reason: 'role_not_permitted' };
  if (!f) return notFound('no_such_appointment');
  switch (user.role) {
    case 'patient': return f.patientUserId === user.id ? { ok: true, basis: 'own_record' } : notFound('not_own_record');
    case 'receptionist': return { ok: true, basis: 'role_scope' };
    case 'doctor': return f.providerId === user.id ? { ok: true, basis: 'own_schedule' } : notFound('not_provider');
    case 'nurse': return f.onCareTeam ? { ok: true, basis: 'care_team' } : notFound('no_relationship');
    default: return notFound('no_relationship');
  }
}
