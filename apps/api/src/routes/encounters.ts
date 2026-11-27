import { Router, Request } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate } from '../middleware/auth';
import { audit } from '../audit';
import { authorizePatientAccess } from '../authz/patientAccess';
import { roleAllows, Category, Decision } from '../authz/policy';

export const encountersRouter = Router();
encountersRouter.use(authenticate);

const ICD = /^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/;
const idParam = (v: unknown) => { const r = z.coerce.number().int().positive().safeParse(v); if (!r.success) throw new AppError(404, 'NOT_FOUND', 'Encounter not found'); return r.data; };
const enc = (r: any) => ({ id: r.id, patientId: r.patient_id, providerId: r.provider_id, appointmentId: r.appointment_id, status: r.status,
  openedAt: r.opened_at, startedAt: r.started_at, closedAt: r.closed_at, notes: r.notes });

// Role (403) -> encounter lookup -> patient relationship + consent (404/403) -> optional "must be the encounter's doctor" -> audit.
export async function encGuard(req: Request, rawId: unknown, category: Category, action: string, mustBeProvider = false) {
  const user = req.user!, id = idParam(rawId);
  const denyRole = async () => {
    await audit(req, { action, resourceType: 'encounter', resourceId: id, outcome: 'denied', metadata: { reason: 'role_not_permitted' } }, { strict: true });
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  };
  if (!roleAllows(user.role, category)) return denyRole();
  const row = (await pool.query('SELECT * FROM encounters WHERE id = $1', [id])).rows[0];
  let d: Decision = row ? await authorizePatientAccess(user, row.patient_id, category)
    : { ok: false, status: 404, code: 'NOT_FOUND', message: 'Encounter not found', reason: 'no_such_encounter' };
  if (!d.ok && d.status === 404) d = { ...d, message: 'Encounter not found' };
  if (d.ok && mustBeProvider && row.provider_id !== user.id)
    d = { ok: false, status: 403, code: 'FORBIDDEN', message: 'Only the encounter\'s doctor can do this', reason: 'not_encounter_provider' };
  await audit(req, { action, resourceType: 'encounter', resourceId: id, patientId: row?.patient_id,
    outcome: d.ok ? 'allowed' : 'denied', metadata: d.ok ? { basis: d.basis } : { reason: d.reason } }, { strict: true });
  if (!d.ok) throw new AppError(d.status, d.code, d.message);
  return row;
}

// Start an encounter from a CHECKED-IN appointment (doctor on the care team, treatment consent required)
encountersRouter.post('/', ah(async (req, res) => {
  const user = req.user!;
  const { appointmentId } = z.object({ appointmentId: z.number().int().positive() }).parse(req.body);
  if (!roleAllows(user.role, 'encounter_manage')) throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  const appt = (await pool.query('SELECT * FROM appointments WHERE id = $1', [appointmentId])).rows[0];
  let d: Decision = appt ? await authorizePatientAccess(user, appt.patient_id, 'encounter_manage')
    : { ok: false, status: 404, code: 'NOT_FOUND', message: 'Appointment not found', reason: 'no_such_appointment' };
  if (!d.ok && d.status === 404) d = { ...d, message: 'Appointment not found' };
  if (d.ok && appt.provider_id !== user.id)
    d = { ok: false, status: 403, code: 'FORBIDDEN', message: 'Only the appointment\'s doctor can start the encounter', reason: 'not_appointment_provider' };
  await audit(req, { action: 'encounter.create', resourceType: 'appointment', resourceId: appointmentId, patientId: appt?.patient_id,
    outcome: d.ok ? 'allowed' : 'denied', metadata: d.ok ? { basis: d.basis } : { reason: d.reason } }, { strict: true });
  if (!d.ok) throw new AppError(d.status, d.code, d.message);
  if (appt.status !== 'checked_in') throw new AppError(409, 'INVALID_STATE', 'Appointment must be checked in first');
  try {
    const { rows } = await pool.query('INSERT INTO encounters (patient_id, provider_id, appointment_id) VALUES ($1,$2,$3) RETURNING *', [appt.patient_id, appt.provider_id, appt.id]);
    res.status(201).json(enc(rows[0]));
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'ENCOUNTER_EXISTS', 'An encounter already exists for this appointment');
    throw e;
  }
}));

encountersRouter.get('/:id', ah(async (req, res) => {
  const row = await encGuard(req, req.params.id, 'clinical', 'encounter.read');
  const dx = (await pool.query('SELECT id, icd_code, description, recorded_at FROM diagnoses WHERE encounter_id = $1 ORDER BY id', [row.id])).rows;
  res.json({ ...enc(row), diagnoses: dx.map((x) => ({ id: x.id, icdCode: x.icd_code, description: x.description, recordedAt: x.recorded_at })) });
}));

encountersRouter.post('/:id/start', ah(async (req, res) => {
  const row = await encGuard(req, req.params.id, 'encounter_manage', 'encounter.start', true);
  const u = await pool.query(`UPDATE encounters SET status = 'in_progress', started_at = now() WHERE id = $1 AND status = 'open' RETURNING *`, [row.id]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Encounter is not open');
  res.json(enc(u.rows[0]));
}));

// Closing is atomic with completing the appointment; a closed encounter is immutable (also enforced by trigger).
encountersRouter.post('/:id/close', ah(async (req, res) => {
  const row = await encGuard(req, req.params.id, 'encounter_manage', 'encounter.close', true);
  const out = await tx(async (c) => {
    const u = await c.query(`UPDATE encounters SET status = 'closed', closed_at = now() WHERE id = $1 AND status = 'in_progress' RETURNING *`, [row.id]);
    if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Encounter is not in progress');
    if (row.appointment_id) await c.query(`UPDATE appointments SET status = 'completed', version = version + 1 WHERE id = $1 AND status = 'checked_in'`, [row.appointment_id]);
    return u.rows[0];
  });
  res.json(enc(out));
}));

encountersRouter.patch('/:id', ah(async (req, res) => {
  const { notes } = z.object({ notes: z.string().max(10_000) }).parse(req.body);
  const row = await encGuard(req, req.params.id, 'clinical_write', 'encounter.update_notes');
  const u = await pool.query(`UPDATE encounters SET notes = $2 WHERE id = $1 AND status <> 'closed' RETURNING *`, [row.id, notes]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Closed encounters cannot be edited');
  res.json(enc(u.rows[0]));
}));

encountersRouter.post('/:id/diagnoses', ah(async (req, res) => {
  const b = z.object({ icdCode: z.string().regex(ICD, 'invalid ICD-10 code format'), description: z.string().trim().min(1).max(300) }).parse(req.body);
  const row = await encGuard(req, req.params.id, 'diagnosis_write', 'diagnosis.create', true);
  // Conditional insert: atomic with the state check (no read-then-write race).
  const r = await pool.query(
    `INSERT INTO diagnoses (encounter_id, icd_code, description, recorded_by)
     SELECT id, $2, $3, $4 FROM encounters WHERE id = $1 AND status = 'in_progress' RETURNING id, icd_code, description, recorded_at`,
    [row.id, b.icdCode, b.description, req.user!.id]);
  if (!r.rowCount) throw new AppError(409, 'INVALID_STATE', 'Diagnoses can only be added while the encounter is in progress');
  res.status(201).json({ id: r.rows[0].id, icdCode: r.rows[0].icd_code, description: r.rows[0].description, recordedAt: r.rows[0].recorded_at });
}));
