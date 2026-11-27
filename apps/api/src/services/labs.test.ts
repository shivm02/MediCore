import { describe, it, expect } from 'vitest';
import { evaluateResult, unitMatches, LabTest } from './labs';
import { canMove, ORDER_TRANSITIONS, INVOICE_TRANSITIONS } from './scheduling';

const hgb: LabTest = { code: 'CBC', name: 'Hemoglobin', unit: 'g/dL', ref_low: 12, ref_high: 17.5, critical_low: 7, critical_high: 20, plausible_min: 0, plausible_max: 30 };
const tsh: LabTest = { code: 'TSH', name: 'TSH', unit: 'mIU/L', ref_low: 0.4, ref_high: 4, critical_low: null, critical_high: null, plausible_min: 0, plausible_max: 500 };
const flag = (t: LabTest, v: number) => { const e = evaluateResult(t, v); return e.ok ? e.flag : e.error; };

describe('lab result evaluation', () => {
  it('classifies normal/low/high/critical', () => {
    expect([14, 11, 18.5, 6.5, 21].map((v) => flag(hgb, v))).toEqual(['normal', 'low', 'high', 'critical_low', 'critical_high']);
  });
  it('treats range edges as normal and the critical bound itself as only low/high', () => {
    expect(flag(hgb, 12)).toBe('normal'); expect(flag(hgb, 17.5)).toBe('normal');
    expect(flag(hgb, 7)).toBe('low'); expect(flag(hgb, 20)).toBe('high');
  });
  it('tests without critical bounds never go critical', () => expect(flag(tsh, 100)).toBe('high'));
  it('rejects implausible and non-finite values', () => {
    expect(flag(hgb, 31)).toBe('VALUE_IMPLAUSIBLE'); expect(flag(hgb, -1)).toBe('VALUE_IMPLAUSIBLE');
    expect(flag(hgb, NaN)).toBe('VALUE_NOT_FINITE'); expect(flag(hgb, Infinity)).toBe('VALUE_NOT_FINITE');
  });
  it('units must match the catalog exactly (no silent conversion)', () => {
    expect(unitMatches(hgb, 'g/dL')).toBe(true); expect(unitMatches(hgb, ' g/dL ')).toBe(true);
    expect(unitMatches(hgb, 'g/L')).toBe(false); expect(unitMatches(hgb, 'mg/dL')).toBe(false);
  });
});
describe('order and invoice state machines', () => {
  it('orders move forward only; terminal states are final', () => {
    expect(canMove(ORDER_TRANSITIONS, 'ordered', 'in_progress')).toBe(true);
    expect(canMove(ORDER_TRANSITIONS, 'in_progress', 'completed')).toBe(true);
    expect(canMove(ORDER_TRANSITIONS, 'ordered', 'completed')).toBe(false);
    expect(canMove(ORDER_TRANSITIONS, 'completed', 'cancelled')).toBe(false);
    expect(canMove(ORDER_TRANSITIONS, 'cancelled', 'ordered')).toBe(false);
  });
  it('invoices: draft->issued->paid, void only before paid', () => {
    expect(canMove(INVOICE_TRANSITIONS, 'draft', 'issued')).toBe(true);
    expect(canMove(INVOICE_TRANSITIONS, 'issued', 'paid')).toBe(true);
    expect(canMove(INVOICE_TRANSITIONS, 'issued', 'void')).toBe(true);
    expect(canMove(INVOICE_TRANSITIONS, 'draft', 'paid')).toBe(false);
    expect(canMove(INVOICE_TRANSITIONS, 'paid', 'void')).toBe(false);
    expect(canMove(INVOICE_TRANSITIONS, 'void', 'issued')).toBe(false);
  });
});
