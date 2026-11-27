import { describe, it, expect } from 'vitest';
import { prescriptionBody, validatePrescription } from './prescriptions';

const ok = { medication: 'Amoxicillin', doseAmount: 500, doseUnit: 'mg', frequency: 'three_times_daily', durationDays: 7 } as const;
describe('prescription input schema', () => {
  it('accepts a normal prescription', () => expect(prescriptionBody.safeParse(ok).success).toBe(true));
  it('rejects unknown units/frequencies, zero/negative dose, bad duration, hostile names', () => {
    for (const bad of [{ doseUnit: 'kg' }, { frequency: 'whenever' }, { doseAmount: 0 }, { doseAmount: -5 }, { durationDays: 0 }, { durationDays: 400 },
      { durationDays: 1.5 }, { medication: '<script>' }, { medication: '' }, { doseAmount: 0.0001 }])
      expect(prescriptionBody.safeParse({ ...ok, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });
});
describe('prescription business validation (data-entry safety, not clinical advice)', () => {
  it('passes a normal order', () => expect(validatePrescription(ok)).toEqual([]));
  it('flags implausibly large doses per unit', () => {
    expect(validatePrescription({ ...ok, doseAmount: 6000 })).toHaveLength(1);
    expect(validatePrescription({ ...ok, doseUnit: 'tablet', doseAmount: 11 })).toHaveLength(1);
    expect(validatePrescription({ ...ok, doseUnit: 'g', doseAmount: 10 })).toEqual([]);
  });
  it('limits as-needed duration and short weekly courses', () => {
    expect(validatePrescription({ ...ok, frequency: 'as_needed', durationDays: 90 })).toHaveLength(1);
    expect(validatePrescription({ ...ok, frequency: 'as_needed', durationDays: 30 })).toEqual([]);
    expect(validatePrescription({ ...ok, frequency: 'weekly', durationDays: 3 })).toHaveLength(1);
  });
  it('countable units must be whole or half', () => {
    expect(validatePrescription({ ...ok, doseUnit: 'tablet', doseAmount: 2.5 })).toEqual([]);
    expect(validatePrescription({ ...ok, doseUnit: 'tablet', doseAmount: 2.3 })).toHaveLength(1);
  });
});
