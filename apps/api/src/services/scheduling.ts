import { utcToZoned, zonedTimeToUtc, toMinutes } from './time';

export interface Block { weekday: number; start: string; end: string }   // local wall-clock "HH:MM[:SS]"

// An appointment must sit inside ONE schedule block on a single local day of the provider's time zone.
export function withinSchedule(blocks: Block[], startsAt: Date, endsAt: Date, tz: string): boolean {
  const s = utcToZoned(startsAt, tz), e = utcToZoned(endsAt, tz);
  if (s.dateKey !== e.dateKey || e.minutes <= s.minutes) return false;
  return blocks.some((b) => b.weekday === s.weekday && toMinutes(b.start) <= s.minutes && e.minutes <= toMinutes(b.end));
}

export interface Interval { start: Date; end: Date }
export function generateSlots(blocks: Block[], dateStr: string, durationMin: number, tz: string, busy: Interval[], now: Date): Interval[] {
  const [y, m, d] = dateStr.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const out: Interval[] = [];
  for (const b of blocks.filter((x) => x.weekday === weekday)) {
    for (let t = toMinutes(b.start); t + durationMin <= toMinutes(b.end); t += durationMin) {
      const start = zonedTimeToUtc(y, m, d, Math.floor(t / 60), t % 60, tz);
      const end = new Date(start.getTime() + durationMin * 60_000);
      if (start <= now) continue;
      if (busy.some((x) => x.start < end && start < x.end)) continue;   // half-open overlap test
      out.push({ start, end });
    }
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}

export const dayBoundsUtc = (dateStr: string, tz: string): Interval => {
  const [y, m, d] = dateStr.split('-').map(Number);
  return { start: zonedTimeToUtc(y, m, d, 0, 0, tz), end: zonedTimeToUtc(y, m, d + 1, 0, 0, tz) };
};

// Explicit state machine (mirrored by a DB trigger as a backstop).
export type ApptStatus = 'scheduled' | 'checked_in' | 'completed' | 'cancelled' | 'no_show';
export const APPT_TRANSITIONS: Record<ApptStatus, ApptStatus[]> = {
  scheduled: ['checked_in', 'cancelled', 'no_show'], checked_in: ['completed'], completed: [], cancelled: [], no_show: [],
};
export const canTransition = (from: ApptStatus, to: ApptStatus) => APPT_TRANSITIONS[from]?.includes(to) ?? false;

// ---- Order / billing state machines (mirrored by DB triggers as a backstop)
export type OrderStatus = 'ordered' | 'in_progress' | 'completed' | 'cancelled';
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  ordered: ['in_progress', 'cancelled'], in_progress: ['completed', 'cancelled'], completed: [], cancelled: [],
};
export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void';
export const INVOICE_TRANSITIONS: Record<InvoiceStatus, InvoiceStatus[]> = {
  draft: ['issued', 'void'], issued: ['paid', 'void'], paid: [], void: [],
};
export const canMove = <S extends string>(map: Record<S, S[]>, from: S, to: S) => map[from]?.includes(to) ?? false;
