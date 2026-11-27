export interface LabTest {
  code: string; name: string; unit: string; ref_low: number; ref_high: number;
  critical_low: number | null; critical_high: number | null; plausible_min: number; plausible_max: number;
}
export type Flag = 'normal' | 'low' | 'high' | 'critical_low' | 'critical_high';
export type Evaluation = { ok: true; flag: Flag } | { ok: false; error: 'VALUE_IMPLAUSIBLE' | 'VALUE_NOT_FINITE' };

// Units must match the catalog exactly (no silent conversion). Reference ranges come from the catalog, never from the client.
export function evaluateResult(t: LabTest, value: number): Evaluation {
  if (!Number.isFinite(value)) return { ok: false, error: 'VALUE_NOT_FINITE' };
  if (value < t.plausible_min || value > t.plausible_max) return { ok: false, error: 'VALUE_IMPLAUSIBLE' };
  if (t.critical_low !== null && value < t.critical_low) return { ok: true, flag: 'critical_low' };
  if (t.critical_high !== null && value > t.critical_high) return { ok: true, flag: 'critical_high' };
  if (value < t.ref_low) return { ok: true, flag: 'low' };
  if (value > t.ref_high) return { ok: true, flag: 'high' };
  return { ok: true, flag: 'normal' };
}
export const unitMatches = (t: LabTest, unit: string) => t.unit === unit.trim();

export const CATALOG_SQL = `SELECT code, name, unit, ref_low::float8 AS ref_low, ref_high::float8 AS ref_high,
  critical_low::float8 AS critical_low, critical_high::float8 AS critical_high,
  plausible_min::float8 AS plausible_min, plausible_max::float8 AS plausible_max FROM lab_tests`;
