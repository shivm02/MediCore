// Time-zone helpers built on Intl (no extra dependency). Instants are stored in UTC; schedules are local wall-clock.
export function isValidTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
const cache = new Map<string, Intl.DateTimeFormat>();
const fmt = (tz: string) => {
  let f = cache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });
    cache.set(tz, f);
  }
  return f;
};
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface Zoned { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number; minutes: number; dateKey: string }
export function utcToZoned(d: Date, tz: string): Zoned {
  const p: Record<string, string> = {};
  for (const x of fmt(tz).formatToParts(d)) p[x.type] = x.value;
  const hour = Number(p.hour) % 24;
  const z = { year: +p.year, month: +p.month, day: +p.day, hour, minute: +p.minute, second: +p.second, weekday: WD[p.weekday] };
  return { ...z, minutes: hour * 60 + z.minute, dateKey: `${p.year}-${p.month}-${p.day}` };
}
export function tzOffsetMs(d: Date, tz: string): number {
  const z = utcToZoned(d, tz);
  return Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second) - Math.floor(d.getTime() / 1000) * 1000;
}
// Local wall-clock -> UTC instant (second pass fixes the DST-boundary case).
export function zonedTimeToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const t1 = guess - tzOffsetMs(new Date(guess), tz);
  return new Date(guess - tzOffsetMs(new Date(t1), tz));
}
export const toMinutes = (t: string): number => { const [h, m] = t.split(':'); return Number(h) * 60 + Number(m); };
