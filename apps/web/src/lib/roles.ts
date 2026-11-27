export type UserRole =
  | 'patient'
  | 'receptionist'
  | 'doctor'
  | 'nurse'
  | 'lab_tech'
  | 'billing_officer'
  | 'hospital_admin';

export interface RoleModule {
  id: string;
  label: string;
  description: string;
  allowedRoles: UserRole[];
}

export const ROLE_MODULES: RoleModule[] = [
  { id: 'appointments', label: 'Appointments & Scheduling', description: 'Book, reschedule, and manage waiting lists.', allowedRoles: ['patient', 'receptionist', 'doctor', 'nurse', 'hospital_admin'] },
  { id: 'patients', label: 'Patient Registry & Consent', description: 'Demographics and consent-aware record access.', allowedRoles: ['receptionist', 'doctor', 'nurse', 'hospital_admin'] },
  { id: 'encounters', label: 'Clinical Encounters & Rx', description: 'Diagnoses, clinical notes, and prescriptions.', allowedRoles: ['doctor', 'nurse'] },
  { id: 'labs', label: 'Laboratory Orders & Results', description: 'Process lab orders and validate turnaround.', allowedRoles: ['doctor', 'nurse', 'lab_tech', 'patient'] },
  { id: 'billing', label: 'Invoices & Billing', description: 'Manage patient invoices and payment status.', allowedRoles: ['billing_officer', 'patient', 'hospital_admin'] },
  { id: 'analytics', label: 'Operational Analytics', description: 'Utilization, wait times, and lab turnaround.', allowedRoles: ['hospital_admin', 'doctor'] },
  { id: 'audit', label: 'Audit Logs & Governance', description: 'Immutable record-access audit trail.', allowedRoles: ['hospital_admin'] },
];

const ROLE_ALIASES: Record<string, UserRole> = {
  admin: 'hospital_admin',
  reception: 'receptionist',
  lab: 'lab_tech',
  billing: 'billing_officer',
};

export function getModulesForRole(role: string): RoleModule[] {
  const normalized = (ROLE_ALIASES[role] || role) as UserRole;
  return ROLE_MODULES.filter((m) => m.allowedRoles.includes(normalized));
}
