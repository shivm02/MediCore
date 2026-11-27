import { Router, Request } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate } from '../middleware/auth';
import { guard } from '../middleware/patientAccess';
import { audit } from '../audit';
import { apptRoleAllows, decideAppointment, ApptAction } from '../authz/appointmentPolicy';
import { isoInstant, rangeCheck } from '../services/validation';
import { loadProvider } from '../services/providers';
import { withinSchedule } from '../services/scheduling';
import { idempotent } from '../services/idempotency';
import { promoteWaitlist } from '../services/waitlist';
import { pageQuery } from '../services/pagination';

export const appointmentsRouter = Router();
appointmentsRouter.use(authenticate);

const dto = (r: any) => ({ id: r.id, patientId: r.patient_id, providerId: r.provider_id, departmentId: r.department_id,
  startsAt: r.starts_at, endsAt: r.ends_at, status: r.status, reason: r.reason, version: r.version, createdAt: r.created_at });

// Existence-safe guard for /:id routes: role check (403) -> relationship (404) -> audit (fail-closed).
async function apptGuard(req: Request, rawId: unknown, action: ApptAction, auditAction: string) {
  const user = req.user!;
  const id = z.coerce.number().int().positive().safeParse(rawId);
  if (!id.success) throw new AppError(404, 'NOT_FOUND', 'Appointment not found');
  if (!apptRoleAllows(user.role, action)) {
    await audit(req, { action: auditAction, resourceType: 'appointment', resourceId: id.data, outcome: 'denied', metadata: { reason: 'role_not_permitted' } }, { strict: true });
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  }
  const row = (await pool.query(
    `SELECT a.*, p.user_id AS patient_user_id,
            EXISTS (SELECT 1 FROM care_team_assignments c WHERE c.patient_id = a.patient_id AND c.staff_id = $2 AND c.ended_at IS NULL) AS on_care_team
       FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.id = $1`, [id.data, user.id])).rows[0];
  const d = decideAppointment(user, action, row ? { patientUserId: row.patient_user_id, providerId: row.provider_id, onCareTeam: row.on_care_team } : null);
  await audit(req, { action: auditAction, resourceType: 'appointment', resourceId: id.data, patientId: row?.patient_id,
    outcome: d.ok ? 'allowed' : 'denied', metadata: d.ok ? { basis: d.basis } : { reason: d.reason } }, { strict: true });
  if (!d.ok) throw new AppError(d.status, d.code, d.message);
  return row;
}

// ---------- Book
const bookBody = z.object({
  patientId: z.number().int().positive(), providerId: z.number().int().positive(),
  startsAt: isoInstant, endsAt: isoInstant, reason: z.string().max(500).optional(),
}).superRefine(rangeCheck);
const keyHeader = z.string().regex(/^[A-Za-z0-9_\-:.]{8,100}$/);

appointmentsRouter.post('/', ah(async (req, res) => {
  const b = bookBody.parse(req.body);
  const rawKey = req.header('idempotency-key');
  const key = rawKey === undefined ? undefined : keyHeader.parse(rawKey);
  await guard(req, b.patientId, 'booking', 'appointment.book', { type: 'appointment' });
  const startsAt = new Date(b.startsAt), endsAt = new Date(b.endsAt);

  const out = await tx((c) => idempotent(c, key, req.user!.id, b, async () => {
    const prov = await loadProvider(c, b.providerId);
    if (!prov) throw new AppError(400, 'INVALID_PROVIDER', 'Provider not found or not bookable');
    if (!withinSchedule(prov.blocks, startsAt, endsAt, prov.timezone))
      throw new AppError(422, 'OUTSIDE_SCHEDULE', 'Requested time is outside the provider\'s working hours');
    // The EXCLUDE constraint (not application code) is what prevents double-booking: race-proof.
    const r = await c.query(
      `INSERT INTO appointments (patient_id, provider_id, starts_at, ends_at, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [b.patientId, b.providerId, startsAt, endsAt, b.reason ?? null, req.user!.id]);
    // Booking creates the provider<->patient relationship that later unlocks clinical access (still consent-gated).
    await c.query(`INSERT INTO care_team_assignments (patient_id, staff_id) VALUES ($1,$2) ON CONFLICT (patient_id, staff_id) WHERE ended_at IS NULL DO NOTHING`, [b.patientId, b.providerId]);
    return { status: 201, body: dto(r.rows[0]) };
  }));
  if (!out.replay) await audit(req, { action: 'appointment.created', resourceType: 'appointment', resourceId: (out.body as any).id, patientId: b.patientId, outcome: 'allowed' });
  if (out.replay) res.setHeader('Idempotent-Replay', 'true');
  res.status(out.status).json(out.body);
}));

// ---------- List (scoped by role in SQL)
appointmentsRouter.get('/', ah(async (req, res) => {
  const user = req.user!;
  if (!apptRoleAllows(user.role, 'read')) throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  const q = pageQuery.extend({
    patientId: z.coerce.number().int().positive().optional(), providerId: z.coerce.number().int().positive().optional(),
    status: z.enum(['scheduled', 'checked_in', 'completed', 'cancelled', 'no_show']).optional(),
    from: isoInstant.optional(), to: isoInstant.optional(),
  }).parse(req.query);
  const { rows } = await pool.query(
    `SELECT a.* FROM appointments a JOIN patients p ON p.id = a.patient_id
      WHERE ($1::bigint IS NULL OR a.patient_id = $1) AND ($2::bigint IS NULL OR a.provider_id = $2) AND ($3::text IS NULL OR a.status::text = $3)
        AND ($4::timestamptz IS NULL OR a.starts_at >= $4) AND ($5::timestamptz IS NULL OR a.starts_at < $5)
        AND CASE $6::text
              WHEN 'patient' THEN p.user_id = $7
              WHEN 'doctor' THEN a.provider_id = $7
              WHEN 'nurse' THEN EXISTS (SELECT 1 FROM care_team_assignments c WHERE c.patient_id = a.patient_id AND c.staff_id = $7 AND c.ended_at IS NULL)
              ELSE TRUE END
      ORDER BY a.starts_at, a.id LIMIT $8 OFFSET $9`,
    [q.patientId ?? null, q.providerId ?? null, q.status ?? null, q.from ?? null, q.to ?? null, user.role, user.id, q.limit, q.offset]);
  await audit(req, { action: 'appointment.list', resourceType: 'appointment', outcome: 'allowed', metadata: { count: rows.length } }, { strict: true });
  res.json({ data: rows.map(dto), page: { limit: q.limit, offset: q.offset } });
}));

appointmentsRouter.get('/:id', ah(async (req, res) => {
  res.json(dto(await apptGuard(req, req.params.id, 'read', 'appointment.read')));
}));

// ---------- Reschedule (optimistic concurrency via version)
const rescheduleBody = z.object({ startsAt: isoInstant, endsAt: isoInstant, expectedVersion: z.number().int().positive() }).superRefine(rangeCheck);
appointmentsRouter.post('/:id/reschedule', ah(async (req, res) => {
  const b = rescheduleBody.parse(req.body);
  const row = await apptGuard(req, req.params.id, 'manage', 'appointment.reschedule');
  const startsAt = new Date(b.startsAt), endsAt = new Date(b.endsAt);
  const out = await tx(async (c) => {
    const prov = await loadProvider(c, row.provider_id);
    if (!prov || !withinSchedule(prov.blocks, startsAt, endsAt, prov.timezone))
      throw new AppError(422, 'OUTSIDE_SCHEDULE', 'Requested time is outside the provider\'s working hours');
    const u = await c.query(
      `UPDATE appointments SET starts_at = $2, ends_at = $3, version = version + 1
        WHERE id = $1 AND version = $4 AND status = 'scheduled' RETURNING *`, [row.id, startsAt, endsAt, b.expectedVersion]);
    if (!u.rowCount) {
      const cur = (await c.query('SELECT status FROM appointments WHERE id = $1', [row.id])).rows[0];
      if (cur?.status !== 'scheduled') throw new AppError(409, 'INVALID_STATE', 'Only scheduled appointments can be rescheduled');
      throw new AppError(409, 'VERSION_CONFLICT', 'Appointment was changed by someone else; reload and retry');
    }
    const promo = await promoteWaitlist(c, row.provider_id, row.starts_at, row.ends_at); // old slot is free now
    return { appt: u.rows[0], promo };
  });
  if (out.promo) await audit(req, { action: 'waitlist.promoted', resourceType: 'appointment', resourceId: out.promo.appointmentId, patientId: out.promo.patientId, outcome: 'allowed' });
  res.json(dto(out.appt));
}));

// ---------- Cancel (frees the slot, then auto-books the oldest matching waiting-list entry)
appointmentsRouter.post('/:id/cancel', ah(async (req, res) => {
  const { reason } = z.object({ reason: z.string().max(500).optional() }).parse(req.body ?? {});
  const row = await apptGuard(req, req.params.id, 'manage', 'appointment.cancel');
  const out = await tx(async (c) => {
    const u = await c.query(
      `UPDATE appointments SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, version = version + 1
        WHERE id = $1 AND status = 'scheduled' AND starts_at > now() RETURNING *`, [row.id, reason ?? null]);
    if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Appointment can no longer be cancelled');
    return { appt: u.rows[0], promo: await promoteWaitlist(c, row.provider_id, row.starts_at, row.ends_at) };
  });
  if (out.promo) await audit(req, { action: 'waitlist.promoted', resourceType: 'appointment', resourceId: out.promo.appointmentId, patientId: out.promo.patientId, outcome: 'allowed' });
  res.json(dto(out.appt));
}));

// ---------- Front-desk status changes
const CHECKIN_WINDOW_MS = 2 * 3_600_000;
appointmentsRouter.post('/:id/check-in', ah(async (req, res) => {
  const row = await apptGuard(req, req.params.id, 'checkin', 'appointment.check_in');
  const now = Date.now();
  if (now < row.starts_at.getTime() - CHECKIN_WINDOW_MS || now >= row.ends_at.getTime())
    throw new AppError(409, 'OUTSIDE_CHECKIN_WINDOW', 'Check-in opens 2 hours before the appointment and closes when it ends');
  const u = await pool.query(`UPDATE appointments SET status = 'checked_in', version = version + 1 WHERE id = $1 AND status = 'scheduled' RETURNING *`, [row.id]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Appointment is not in a state that allows check-in');
  res.json(dto(u.rows[0]));
}));

appointmentsRouter.post('/:id/no-show', ah(async (req, res) => {
  const row = await apptGuard(req, req.params.id, 'checkin', 'appointment.no_show');
  if (Date.now() < row.starts_at.getTime()) throw new AppError(409, 'TOO_EARLY', 'Cannot mark no-show before the appointment starts');
  const u = await pool.query(`UPDATE appointments SET status = 'no_show', version = version + 1 WHERE id = $1 AND status = 'scheduled' RETURNING *`, [row.id]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Appointment is not in a state that allows this');
  res.json(dto(u.rows[0]));
}));
