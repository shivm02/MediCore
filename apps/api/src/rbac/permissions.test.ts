import { describe, it, expect } from 'vitest';
import { hasPermission, ROLES, PERMISSIONS } from './permissions';

describe('RBAC matrix', () => {
  it('doctor can write prescriptions; nurse, lab, billing, patient cannot', () => {
    expect(hasPermission('doctor', 'prescription:write')).toBe(true);
    for (const r of ['nurse', 'lab_technician', 'billing_officer', 'patient', 'receptionist'] as const)
      expect(hasPermission(r, 'prescription:write')).toBe(false);
  });
  it('admin has no clinical access (separation of duties)', () => {
    for (const p of ['patient:read', 'encounter:read', 'lab:read', 'prescription:read', 'billing:read'] as const)
      expect(hasPermission('admin', p)).toBe(false);
  });
  it('only lab technicians write results; billing cannot read clinical data', () => {
    expect(ROLES.filter((r) => hasPermission(r, 'lab:result_write'))).toEqual(['lab_technician']);
    expect(hasPermission('billing_officer', 'encounter:read')).toBe(false);
  });
  it('only admin manages users and reads audit', () => {
    expect(ROLES.filter((r) => hasPermission(r, 'user:manage'))).toEqual(['admin']);
    expect(ROLES.filter((r) => hasPermission(r, 'audit:read'))).toEqual(['admin']);
  });
  it('unknown role is denied', () => {
    expect(hasPermission('hacker' as any, PERMISSIONS[0])).toBe(false);
  });
  it('care-team management only for receptionist and admin; patients get own-record permissions only', () => {
    expect(ROLES.filter((r) => hasPermission(r, 'careteam:manage'))).toEqual(['receptionist', 'admin']);
    expect(hasPermission('patient', 'clinical:read_own')).toBe(true);
    expect(hasPermission('patient', 'encounter:read')).toBe(false);
    expect(hasPermission('patient', 'audit:read')).toBe(false);
  });
});
