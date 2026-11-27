import { describe, it, expect } from 'vitest';
import { decideAppointment, ApptFacts } from './appointmentPolicy';
import type { Role } from '../rbac/permissions';

const f = (o: Partial<ApptFacts> = {}): ApptFacts => ({ patientUserId: 100, providerId: 50, onCareTeam: false, ...o });
const u = (role: Role, id = 1) => ({ id, role });
const code = (d: any) => (d.ok ? 'OK' : `${d.status}:${d.code}`);

describe('appointment visibility policy', () => {
  it('patient: own OK, other patient 404, missing 404', () => {
    expect(code(decideAppointment(u('patient', 100), 'read', f()))).toBe('OK');
    expect(code(decideAppointment(u('patient', 101), 'read', f()))).toBe('404:NOT_FOUND');
    expect(code(decideAppointment(u('patient', 100), 'manage', null))).toBe('404:NOT_FOUND');
  });
  it('doctor sees only their own appointments and cannot manage (403)', () => {
    expect(code(decideAppointment(u('doctor', 50), 'read', f()))).toBe('OK');
    expect(code(decideAppointment(u('doctor', 51), 'read', f()))).toBe('404:NOT_FOUND');
    expect(code(decideAppointment(u('doctor', 50), 'manage', f()))).toBe('403:FORBIDDEN');
  });
  it('nurse needs care-team relationship; can check in', () => {
    expect(code(decideAppointment(u('nurse'), 'read', f({ onCareTeam: true })))).toBe('OK');
    expect(code(decideAppointment(u('nurse'), 'read', f()))).toBe('404:NOT_FOUND');
    expect(code(decideAppointment(u('nurse'), 'checkin', f({ onCareTeam: true })))).toBe('OK');
  });
  it('receptionist: everything front-desk; patient cannot check in; billing/admin/lab denied', () => {
    for (const a of ['read', 'manage', 'checkin'] as const) expect(code(decideAppointment(u('receptionist'), a, f()))).toBe('OK');
    expect(code(decideAppointment(u('patient', 100), 'checkin', f()))).toBe('403:FORBIDDEN');
    for (const r of ['billing_officer', 'admin', 'lab_technician'] as Role[]) expect(code(decideAppointment(u(r), 'read', null))).toBe('403:FORBIDDEN');
  });
});
