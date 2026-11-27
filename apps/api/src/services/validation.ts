import { z } from 'zod';
export const isoInstant = z.string().datetime({ offset: true });           // offset required: no ambiguous local times
export const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const dateOfBirth = dateOnly.refine((v) => {
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && t <= Date.now() && t >= Date.UTC(1900, 0, 1);
}, 'invalid date of birth');
export const MAX_HORIZON_DAYS = 365;

// Shared business-rule check for any {startsAt, endsAt} pair.
export function rangeCheck(v: { startsAt: string; endsAt: string }, ctx: z.RefinementCtx) {
  const s = Date.parse(v.startsAt), e = Date.parse(v.endsAt);
  const mins = (e - s) / 60_000;
  if (!(e > s)) return void ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'endsAt must be after startsAt' });
  if (mins < 5 || mins > 240 || mins % 5 !== 0)
    ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'duration must be 5-240 minutes in 5-minute steps' });
  if (s <= Date.now()) ctx.addIssue({ code: 'custom', path: ['startsAt'], message: 'startsAt must be in the future' });
  if (s > Date.now() + MAX_HORIZON_DAYS * 86_400_000) ctx.addIssue({ code: 'custom', path: ['startsAt'], message: 'too far in the future' });
}
