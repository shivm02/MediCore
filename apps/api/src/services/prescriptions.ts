import { z } from 'zod';
// Data-entry safety limits only. This is NOT clinical decision support and gives no medical advice;
// it rejects values that are almost certainly typos (e.g. 5000 tablets).
export const DOSE_UNITS = ['mg', 'mcg', 'g', 'ml', 'iu', 'tablet', 'capsule', 'drop', 'puff'] as const;
export const FREQUENCIES = ['once_daily', 'twice_daily', 'three_times_daily', 'four_times_daily', 'every_6_hours', 'every_8_hours', 'every_12_hours', 'weekly', 'as_needed'] as const;
export type DoseUnit = typeof DOSE_UNITS[number];
export const MAX_DOSE: Record<DoseUnit, number> = { mg: 5000, mcg: 5000, g: 10, ml: 500, iu: 100_000, tablet: 10, capsule: 10, drop: 20, puff: 10 };
export const MAX_DURATION_DAYS = 365, MAX_AS_NEEDED_DAYS = 30;

export const medicationName = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9 .\-\/()]{1,99}$/, 'invalid medication name');
export const prescriptionBody = z.object({
  medication: medicationName,
  doseAmount: z.number().positive().max(1_000_000).multipleOf(0.001),
  doseUnit: z.enum(DOSE_UNITS),
  frequency: z.enum(FREQUENCIES),
  durationDays: z.number().int().min(1).max(MAX_DURATION_DAYS),
});
export type PrescriptionInput = z.infer<typeof prescriptionBody>;

export function validatePrescription(p: Pick<PrescriptionInput, 'doseAmount' | 'doseUnit' | 'frequency' | 'durationDays'>): string[] {
  const issues: string[] = [];
  if (p.doseAmount > MAX_DOSE[p.doseUnit]) issues.push(`dose exceeds the data-entry limit of ${MAX_DOSE[p.doseUnit]} ${p.doseUnit}`);
  if (p.frequency === 'as_needed' && p.durationDays > MAX_AS_NEEDED_DAYS) issues.push(`as-needed prescriptions are limited to ${MAX_AS_NEEDED_DAYS} days`);
  if (p.frequency === 'weekly' && p.durationDays < 7) issues.push('a weekly prescription must last at least 7 days');
  if (['tablet', 'capsule', 'puff', 'drop'].includes(p.doseUnit) && !Number.isInteger(p.doseAmount) && p.doseAmount % 0.5 !== 0)
    issues.push(`${p.doseUnit} doses must be whole or half units`);
  return issues;
}
