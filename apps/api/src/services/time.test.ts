import { describe, it, expect } from 'vitest';
import { zonedTimeToUtc, utcToZoned, isValidTimeZone, toMinutes } from './time';

describe('time zones', () => {
  it('converts local wall-clock to UTC (no DST, +05:30)', () => {
    expect(zonedTimeToUtc(2026, 1, 5, 9, 0, 'Asia/Kolkata').toISOString()).toBe('2026-01-05T03:30:00.000Z');
  });
  it('handles US DST: same 09:00 local is a different UTC hour before/after the change', () => {
    expect(zonedTimeToUtc(2026, 3, 7, 9, 0, 'America/New_York').toISOString()).toBe('2026-03-07T14:00:00.000Z'); // EST
    expect(zonedTimeToUtc(2026, 3, 9, 9, 0, 'America/New_York').toISOString()).toBe('2026-03-09T13:00:00.000Z'); // EDT
    expect(zonedTimeToUtc(2026, 10, 31, 9, 0, 'America/New_York').toISOString()).toBe('2026-10-31T13:00:00.000Z'); // EDT
    expect(zonedTimeToUtc(2026, 11, 2, 9, 0, 'America/New_York').toISOString()).toBe('2026-11-02T14:00:00.000Z'); // EST
  });
  it('utcToZoned returns local parts and weekday', () => {
    const z = utcToZoned(new Date('2026-01-05T03:30:00Z'), 'Asia/Kolkata');
    expect(z).toMatchObject({ hour: 9, minute: 0, weekday: 1, minutes: 540, dateKey: '2026-01-05' });
  });
  it('round-trips', () => {
    const d = new Date('2026-07-15T13:00:00Z');
    const z = utcToZoned(d, 'America/New_York');
    expect(zonedTimeToUtc(z.year, z.month, z.day, z.hour, z.minute, 'America/New_York').toISOString()).toBe(d.toISOString());
  });
  it('validates IANA names', () => {
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
  });
  it('parses HH:MM[:SS]', () => { expect(toMinutes('09:30:00')).toBe(570); });
});
