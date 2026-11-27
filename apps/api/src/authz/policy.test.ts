import { describe, it, expect } from 'vitest';
import { decide, Facts, Category } from './policy';
import type { Role } from '../rbac/permissions';

const facts = (o: Partial<Facts> = {}): Facts => ({ ownerUserId: 100, onCareTeam: false, hasLabOrder: false, treatmentConsent: true, ...o });
const u = (role: Role, id = 1) => ({ id, role });
const code = (d: any) => (d.ok ? 'OK' : `${d.status}:${d.code}`);

describe('record-level policy (pure)', () => {
  it('patient: own record OK, another patient -> 404 (IDOR), missing patient -> same 404', () => {
    expect(code(decide(u('patient', 100), 'clinical', facts()))).toBe('OK');
    expect(code(decide(u('patient', 101), 'clinical', facts()))).toBe('404:NOT_FOUND');
    expect(code(decide(u('patient', 101), 'clinical', null))).toBe('404:NOT_FOUND');
  });
  it('doctor/nurse need care-team relationship (404 otherwise) and consent (403 CONSENT_REQUIRED)', () => {
    for (const role of ['doctor', 'nurse'] as Role[]) {
      expect(code(decide(u(role), 'clinical', facts({ onCareTeam: true })))).toBe('OK');
      expect(code(decide(u(role), 'clinical', facts({ onCareTeam: false })))).toBe('404:NOT_FOUND');
      expect(code(decide(u(role), 'clinical', facts({ onCareTeam: true, treatmentConsent: false })))).toBe('403:CONSENT_REQUIRED');
    }
  });
  it('relationship is checked before consent, so non-team staff cannot learn consent status', () => {
    expect(code(decide(u('doctor'), 'clinical', facts({ onCareTeam: false, treatmentConsent: false })))).toBe('404:NOT_FOUND');
  });
  it('role without permission -> 403 FORBIDDEN even for a nonexistent patient (no existence leak)', () => {
    for (const [role, cat] of [['billing_officer', 'clinical'], ['admin', 'demographics'], ['receptionist', 'clinical'], ['lab_technician', 'billing'], ['doctor', 'billing']] as [Role, Category][]) {
      expect(code(decide(u(role), cat, null))).toBe('403:FORBIDDEN');
      expect(code(decide(u(role), cat, facts({ onCareTeam: true })))).toBe('403:FORBIDDEN');
    }
  });
  it('receptionist: demographics for any patient; billing: invoices for any patient but nothing clinical', () => {
    expect(code(decide(u('receptionist'), 'demographics', facts()))).toBe('OK');
    expect(code(decide(u('billing_officer'), 'billing', facts()))).toBe('OK');
  });
  it('lab technician needs a lab order for the patient and consent', () => {
    expect(code(decide(u('lab_technician'), 'lab', facts({ hasLabOrder: true })))).toBe('OK');
    expect(code(decide(u('lab_technician'), 'lab', facts({ hasLabOrder: false })))).toBe('404:NOT_FOUND');
    expect(code(decide(u('lab_technician'), 'lab', facts({ hasLabOrder: true, treatmentConsent: false })))).toBe('403:CONSENT_REQUIRED');
  });
  it('only the patient changes consent; doctors may read consent status without consent', () => {
    expect(code(decide(u('patient', 100), 'consent_write', facts()))).toBe('OK');
    expect(code(decide(u('doctor'), 'consent_write', facts({ onCareTeam: true })))).toBe('403:FORBIDDEN');
    expect(code(decide(u('doctor'), 'consent_read', facts({ onCareTeam: true, treatmentConsent: false })))).toBe('OK');
  });
  it('care-team management: receptionist and admin only; patients and doctors denied', () => {
    expect(code(decide(u('receptionist'), 'careteam', facts()))).toBe('OK');
    expect(code(decide(u('admin'), 'careteam', facts()))).toBe('OK');
    expect(code(decide(u('patient', 100), 'careteam', facts()))).toBe('403:FORBIDDEN');
    expect(code(decide(u('doctor'), 'careteam', facts({ onCareTeam: true })))).toBe('403:FORBIDDEN');
  });
  it('Phase 4 categories: booking, demographics_write, encounter_manage, diagnosis_write, clinical_write', () => {
    expect(code(decide(u('patient', 100), 'booking', facts()))).toBe('OK');
    expect(code(decide(u('patient', 101), 'booking', facts()))).toBe('404:NOT_FOUND');
    expect(code(decide(u('receptionist'), 'booking', facts()))).toBe('OK');
    expect(code(decide(u('doctor'), 'booking', null))).toBe('403:FORBIDDEN');
    expect(code(decide(u('receptionist'), 'demographics_write', facts()))).toBe('OK');
    expect(code(decide(u('doctor'), 'demographics_write', facts({ onCareTeam: true })))).toBe('403:FORBIDDEN');
    expect(code(decide(u('doctor'), 'encounter_manage', facts({ onCareTeam: true })))).toBe('OK');
    expect(code(decide(u('nurse'), 'encounter_manage', facts({ onCareTeam: true })))).toBe('403:FORBIDDEN');
    expect(code(decide(u('nurse'), 'diagnosis_write', facts({ onCareTeam: true })))).toBe('403:FORBIDDEN');
    expect(code(decide(u('nurse'), 'clinical_write', facts({ onCareTeam: true })))).toBe('OK');
    expect(code(decide(u('doctor'), 'diagnosis_write', facts({ onCareTeam: true, treatmentConsent: false })))).toBe('403:CONSENT_REQUIRED');
  });
  it('Phase 5 categories: prescriptions, lab workflow, billing', () => {
    const t = (role: Role, cat: Category, o: Partial<Facts> = {}) => code(decide(u(role), cat, facts(o)));
    expect(t('doctor', 'prescription_write', { onCareTeam: true })).toBe('OK');
    expect(t('nurse', 'prescription_write', { onCareTeam: true })).toBe('403:FORBIDDEN');
    expect(t('nurse', 'prescription_administer', { onCareTeam: true })).toBe('OK');
    expect(t('doctor', 'prescription_administer', { onCareTeam: true })).toBe('403:FORBIDDEN');
    expect(t('nurse', 'prescription_read', { onCareTeam: false })).toBe('404:NOT_FOUND');
    expect(t('nurse', 'lab_collect', { onCareTeam: true })).toBe('OK');
    expect(t('lab_technician', 'lab_collect', { hasLabOrder: true })).toBe('OK');
    expect(t('lab_technician', 'lab_process', { hasLabOrder: true })).toBe('OK');
    expect(t('lab_technician', 'lab_process', { hasLabOrder: true, treatmentConsent: false })).toBe('403:CONSENT_REQUIRED');
    expect(t('nurse', 'lab_process', { onCareTeam: true })).toBe('403:FORBIDDEN');
    expect(t('doctor', 'lab_process', { onCareTeam: true })).toBe('403:FORBIDDEN');
    expect(t('lab_technician', 'lab_order_write', { hasLabOrder: true })).toBe('403:FORBIDDEN');
    expect(t('billing_officer', 'billing_write')).toBe('OK');
    expect(t('receptionist', 'billing_write')).toBe('403:FORBIDDEN');
    expect(code(decide(u('patient', 100), 'billing_write', facts()))).toBe('403:FORBIDDEN');
    expect(code(decide(u('patient', 100), 'prescription_read', facts()))).toBe('OK');
  });
});
