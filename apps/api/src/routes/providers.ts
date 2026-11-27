import { Router } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate, requirePermission, requireAnyPermission } from '../middleware/auth';
import { audit } from '../audit';
import { loadProvider } from '../services/providers';
import { generateSlots, dayBoundsUtc } from '../services/scheduling';
import { dateOnly, MAX_HORIZON_DAYS } from '../services/validation';

export const providersRouter = Router();
providersRouter.use(authenticate, requireAnyPermission('appointment:manage', 'appointment:read', 'appointment:read_own'));
const pid = (v: unknown) => { const r = z.coerce.number().int().positive().safeParse(v); if (!r.success) throw new AppError(404, 'NOT_FOUND', 'Provider not found'); return r.data; };

providersRouter.get('/', ah(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name, u.timezone, d.name AS department FROM users u LEFT JOIN departments d ON d.id = u.department_id
      WHERE u.role = 'doctor' AND u.is_active ORDER BY u.full_name`);
  res.json({ data: rows.map((r) => ({ id: r.id, fullName: r.full_name, timezone: r.timezone, department: r.department })) });
}));

providersRouter.get('/:id/schedule', ah(async (req, res) => {
  const p = await loadProvider(pool, pid(req.params.id));
  if (!p) throw new AppError(404, 'NOT_FOUND', 'Provider not found');
  res.json({ timezone: p.timezone, schedule: p.blocks.map((b) => ({ weekday: b.weekday, startTime: b.start.slice(0, 5), endTime: b.end.slice(0, 5) })) });
}));

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const scheduleBody = z.object({
  schedule: z.array(z.object({ weekday: z.number().int().min(0).max(6), startTime: hhmm, endTime: hhmm })
    .refine((b) => b.endTime > b.startTime, { message: 'endTime must be after startTime' })).max(28),
});
// Replaces the weekly template atomically. Existing future appointments are NOT cancelled (documented trade-off).
providersRouter.put('/:id/schedule', requirePermission('schedule:manage'), ah(async (req, res) => {
  const id = pid(req.params.id);
  const { schedule } = scheduleBody.parse(req.body);
  await tx(async (c) => {
    if (!(await loadProvider(c, id))) throw new AppError(404, 'NOT_FOUND', 'Provider not found');
    await c.query('DELETE FROM provider_schedules WHERE provider_id = $1', [id]);
    for (const b of schedule)
      await c.query('INSERT INTO provider_schedules (provider_id, weekday, start_time, end_time) VALUES ($1,$2,$3,$4)', [id, b.weekday, b.startTime, b.endTime]);
  });
  await audit(req, { action: 'schedule.replaced', resourceType: 'provider_schedule', resourceId: id, outcome: 'allowed', metadata: { blocks: schedule.length } }, { strict: true });
  res.json({ providerId: id, blocks: schedule.length });
}));

providersRouter.get('/:id/availability', ah(async (req, res) => {
  const id = pid(req.params.id);
  const q = z.object({ date: dateOnly, durationMinutes: z.coerce.number().int().min(5).max(240).multipleOf(5).default(30) }).parse(req.query);
  const day = Date.parse(`${q.date}T00:00:00Z`);
  if (Number.isNaN(day) || day > Date.now() + MAX_HORIZON_DAYS * 86_400_000) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid or too distant date');
  const p = await loadProvider(pool, id);
  if (!p) throw new AppError(404, 'NOT_FOUND', 'Provider not found');
  const b = dayBoundsUtc(q.date, p.timezone);
  const busy = (await pool.query(
    `SELECT starts_at, ends_at FROM appointments WHERE provider_id = $1 AND status IN ('scheduled','checked_in') AND starts_at < $3 AND ends_at > $2`,
    [id, b.start, b.end])).rows.map((r) => ({ start: r.starts_at as Date, end: r.ends_at as Date }));
  const slots = generateSlots(p.blocks, q.date, q.durationMinutes, p.timezone, busy, new Date());
  res.json({ providerId: id, timezone: p.timezone, date: q.date, slots: slots.map((s) => ({ startsAt: s.start.toISOString(), endsAt: s.end.toISOString() })) });
}));
