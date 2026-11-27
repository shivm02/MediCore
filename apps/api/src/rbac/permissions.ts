// Least-privilege RBAC matrix. Record-level checks (care team, own record, consent) come in Phase 3.
export const ROLES = ['patient','receptionist','doctor','nurse','lab_technician','billing_officer','admin'] as const;
export type Role = typeof ROLES[number];

export const PERMISSIONS = [
  'patient:read_own', 'patient:read', 'patient:register', 'patient:update_demographics',
  'appointment:read_own', 'appointment:read', 'appointment:manage',
  'encounter:read', 'encounter:write', 'diagnosis:write',
  'prescription:read', 'prescription:write', 'prescription:administer',
  'lab:order', 'lab:read', 'lab:collect', 'lab:result_write',
  'billing:read_own', 'billing:read', 'billing:write',
  'consent:manage_own', 'consent:read',
  'audit:read', 'audit:read_own', 'clinical:read_own', 'careteam:manage', 'schedule:manage', 'appointment:checkin', 'encounter:manage', 'user:manage', 'department:manage', 'fhir:exchange',
] as const;
export type Permission = typeof PERMISSIONS[number];

const matrix: Record<Role, readonly Permission[]> = {
  patient: ['patient:read_own', 'appointment:read_own', 'appointment:manage', 'billing:read_own', 'consent:manage_own', 'clinical:read_own', 'audit:read_own'],
  receptionist: ['careteam:manage', 'schedule:manage', 'appointment:checkin', 'patient:register', 'patient:update_demographics', 'appointment:read', 'appointment:manage', 'patient:read'],
  doctor: ['patient:read', 'appointment:read', 'encounter:read', 'encounter:write', 'encounter:manage', 'diagnosis:write',
           'prescription:read', 'prescription:write', 'prescription:administer', 'lab:order', 'lab:read', 'consent:read', 'fhir:exchange'],
  nurse: ['prescription:administer', 'lab:collect', 'appointment:checkin', 'patient:read', 'appointment:read', 'encounter:read', 'encounter:write', 'prescription:read', 'lab:read', 'consent:read'],
  lab_technician: ['lab:read', 'lab:collect', 'lab:result_write'],
  billing_officer: ['billing:read', 'billing:write', 'patient:read'],
  // Admin manages the system, NOT clinical records (separation of duties).
  admin: ['user:manage', 'department:manage', 'audit:read', 'careteam:manage', 'schedule:manage'],
};

export function hasPermission(role: Role, perm: Permission): boolean {
  return matrix[role]?.includes(perm) ?? false;
}
