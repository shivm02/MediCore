import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate } from '../middleware/auth';
import { guard } from '../middleware/patientAccess';
import { roleAllows } from '../authz/policy';
import { audit } from '../audit';
import { isoInstant, MAX_HORIZON_DAYS } from '../services/validation';
import { loadProvider } from '../services/providers';
import { pageQuery } from '../services/pagination';

export const waitingListRouter = Router();
waitingListRouter.use(authenticate);

const joinBody = z.object({
  patientId: z.number().int().positive(), providerId: z.number().int().positive(),
  earliest: isoInstant, latest: isoInstant, durationMinutes: z.number().int().min(5).max(240).multipleOf(5).default(30),
}).superRefine((v, ctx) => {
  const e = Date.parse(v.earliest), l = Date.parse(v.latest);
  if (!(l > e)) ctx.addIssue({ code: 'custom', path: ['latest'], message: 'latest must be after earliest' });
  if (l <= Date.now()) ctx.addIssue({ code: 'custom', path: ['latest'], message: 'latest must be in the future' });
  if (l > Date.now() + MAX_HORIZON_DAYS * 86_400_000) ctx.addIssue({ code: 'custom', path: ['latest'], message: 'too far in the future' });
  if (l - e < v.durationMinutes * 60_000) ctx.addIssue({ code: 'custom', path: ['latest'], message: 'window shorter than the requested duration' });
});

waitingListRouter.post('/', ah(async (req, res) => {
  const b = joinBody.parse(req.body);
  await guard(req, b.patientId, 'booking', 'waitlist.join');
  if (!(await loadProvider(pool, b.providerId))) throw new AppError(400, 'INVALID_PROVIDER', 'Provider not found or not bookable');
  try {
    const { rows } = await pool.query(
      `INSERT INTO waiting_list (patient_id, provider_id, earliest, latest, duration_minutes) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [b.patientId, b.providerId, b.earliest, b.latest, b.durationMinutes]);
    res.status(201).json({ id: rows[0].id });
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'ALREADY_WAITING', 'Patient is already on this provider\'s waiting list');
    throw e;
  }
}));

// receptionist: all active entries (optional providerId filter); patient: only their own
waitingListRouter.get('/', ah(async (req, res) => {
  if (!roleAllows(req.user!.role, 'booking')) throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  const q = pageQuery.extend({ providerId: z.coerce.number().int().positive().optional() }).parse(req.query);
  const own = req.user!.role === 'patient';
  const { rows } = await pool.query(
    `SELECT w.id, w.patient_id, w.provider_id, w.earliest, w.latest, w.duration_minutes, w.created_at
       FROM waiting_list w JOIN patients p ON p.id = w.patient_id
      WHERE w.fulfilled_appointment_id IS NULL AND w.removed_at IS NULL
        AND ($1::bigint IS NULL OR w.provider_id = $1) AND (NOT $2::boolean OR p.user_id = $3)
      ORDER BY w.created_at, w.id LIMIT $4 OFFSET $5`, [q.providerId ?? null, own, req.user!.id, q.limit, q.offset]);
  await audit(req, { action: 'waitlist.list', resourceType: 'waiting_list', outcome: 'allowed', metadata: { count: rows.length } }, { strict: true });
  res.json({ data: rows.map((r) => ({ id: r.id, patientId: r.patient_id, providerId: r.provider_id, earliest: r.earliest, latest: r.latest, durationMinutes: r.duration_minutes })), page: { limit: q.limit, offset: q.offset } });
}));

waitingListRouter.delete('/:id', ah(async (req, res) => {
  if (!roleAllows(req.user!.role, 'booking')) throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  const id = z.coerce.number().int().positive().safeParse(req.params.id);
  const entry = id.success ? (await pool.query('SELECT patient_id FROM waiting_list WHERE id = $1', [id.data])).rows[0] : undefined;
  if (!entry) throw new AppError(404, 'NOT_FOUND', 'Waiting list entry not found');
  await guard(req, entry.patient_id, 'booking', 'waitlist.leave', { type: 'waiting_list', id: id.data! });
  await pool.query('UPDATE waiting_list SET removed_at = now() WHERE id = $1 AND removed_at IS NULL AND fulfilled_appointment_id IS NULL', [id.data]);
  res.status(204).end();
}));
