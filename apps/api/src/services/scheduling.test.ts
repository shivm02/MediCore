import { describe, it, expect } from 'vitest';
import { withinSchedule, generateSlots, dayBoundsUtc, canTransition, Block } from './scheduling';

const TZ = 'Asia/Kolkata';
const blocks: Block[] = [{ weekday: 1, start: '09:00:00', end: '13:00:00' }, { weekday: 1, start: '14:00:00', end: '17:00:00' }]; // Mondays
const d = (s: string) => new Date(s);

describe('withinSchedule (Mon 2026-01-05, IST)', () => {
  it('accepts a slot inside a block', () => expect(withinSchedule(blocks, d('2026-01-05T04:30:00Z'), d('2026-01-05T05:00:00Z'), TZ)).toBe(true));
  it('accepts a slot ending exactly at block end', () => expect(withinSchedule(blocks, d('2026-01-05T06:30:00Z'), d('2026-01-05T07:30:00Z'), TZ)).toBe(true)); // 12:00-13:00
  it('rejects a slot spanning the lunch gap', () => expect(withinSchedule(blocks, d('2026-01-05T07:00:00Z'), d('2026-01-05T09:00:00Z'), TZ)).toBe(false)); // 12:30-14:30
  it('rejects before opening and past closing', () => {
    expect(withinSchedule(blocks, d('2026-01-05T03:15:00Z'), d('2026-01-05T03:45:00Z'), TZ)).toBe(false); // 08:45-09:15
    expect(withinSchedule(blocks, d('2026-01-05T11:00:00Z'), d('2026-01-05T12:00:00Z'), TZ)).toBe(false); // 16:30-17:30
  });
  it('rejects a weekday with no block', () => expect(withinSchedule(blocks, d('2026-01-06T04:30:00Z'), d('2026-01-06T05:00:00Z'), TZ)).toBe(false));
  it('rejects zero/negative length and cross-day ranges', () => {
    expect(withinSchedule(blocks, d('2026-01-05T04:30:00Z'), d('2026-01-05T04:30:00Z'), TZ)).toBe(false);
    expect(withinSchedule(blocks, d('2026-01-05T04:30:00Z'), d('2026-01-06T04:30:00Z'), TZ)).toBe(false);
  });
});

describe('generateSlots', () => {
  const past = d('2026-01-01T00:00:00Z');
  it('builds a 30-minute grid per block (8 + 6 = 14)', () => expect(generateSlots(blocks, '2026-01-05', 30, TZ, [], past)).toHaveLength(14));
  it('skips busy intervals using half-open overlap (adjacent is free)', () => {
    const busy = [{ start: d('2026-01-05T04:30:00Z'), end: d('2026-01-05T05:00:00Z') }]; // 10:00-10:30 IST
    const s = generateSlots(blocks, '2026-01-05', 30, TZ, busy, past);
    expect(s).toHaveLength(13);
    expect(s.some((x) => x.start.toISOString() === '2026-01-05T04:30:00.000Z')).toBe(false);
    expect(s.some((x) => x.start.toISOString() === '2026-01-05T05:00:00.000Z')).toBe(true);
  });
  it('skips slots that are not in the future', () => {
    const s = generateSlots(blocks, '2026-01-05', 30, TZ, [], d('2026-01-05T04:00:00Z')); // 09:30 IST
    expect(s[0].start.toISOString()).toBe('2026-01-05T04:30:00.000Z');
  });
  it('returns nothing on a day without a schedule', () => expect(generateSlots(blocks, '2026-01-06', 30, TZ, [], past)).toEqual([]));
  it('day bounds respect the zone (and a 23h spring-forward day)', () => {
    const b = dayBoundsUtc('2026-01-05', TZ);
    expect([b.start.toISOString(), b.end.toISOString()]).toEqual(['2026-01-04T18:30:00.000Z', '2026-01-05T18:30:00.000Z']);
    const ny = dayBoundsUtc('2026-03-08', 'America/New_York');
    expect((ny.end.getTime() - ny.start.getTime()) / 3_600_000).toBe(23);
  });
});

describe('appointment state machine', () => {
  it('allows the forward paths only', () => {
    expect(canTransition('scheduled', 'checked_in')).toBe(true);
    expect(canTransition('checked_in', 'completed')).toBe(true);
    expect(canTransition('scheduled', 'cancelled')).toBe(true);
  });
  it('terminal states and skips are rejected', () => {
    expect(canTransition('cancelled', 'scheduled')).toBe(false);
    expect(canTransition('completed', 'cancelled')).toBe(false);
    expect(canTransition('scheduled', 'completed')).toBe(false);
    expect(canTransition('checked_in', 'cancelled')).toBe(false);
  });
});
