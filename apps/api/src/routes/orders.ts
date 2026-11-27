import { Router, Request } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate, requireAnyPermission, requirePermission } from '../middleware/auth';
import { patientAccess } from '../middleware/patientAccess';
import { audit } from '../audit';
import { authorizePatientAccess } from '../authz/patientAccess';
import { roleAllows, Category, Decision } from '../authz/policy';
import { encGuard } from './encounters';
import { prescriptionBody, validatePrescription } from '../services/prescriptions';
import { evaluateResult, unitMatches, CATALOG_SQL, LabTest } from '../services/labs';
import { pageQuery } from '../services/pagination';

export const ordersRouter = Router();   // mounted at /api/v1; auth is applied per route (no blanket router.use)
const A = authenticate;
const reason = z.object({ reason: z.string().trim().min(5).max(300) });

const rx = (r: any) => ({ id: r.id, encounterId: r.encounter_id, medication: r.medication, doseAmount: r.dose_amount, doseUnit: r.dose_unit,
  frequency: r.frequency, durationDays: r.duration_days, status: r.status, prescribedBy: r.prescribed_by, createdAt: r.created_at,
  statusChangedAt: r.status_changed_at, cancelReason: r.cancel_reason });
const RX_COLS = `m.id, m.encounter_id, m.medication, m.dose_amount::float8 AS dose_amount, m.dose_unit, m.frequency, m.duration_days, m.status, m.prescribed_by, m.created_at, m.status_changed_at, m.cancel_reason`;
const lab = (r: any) => ({ id: r.id, encounterId: r.encounter_id, testCode: r.test_code, status: r.status, orderedBy: r.ordered_by, orderedAt: r.ordered_at,
  collectedAt: r.collected_at, cancelReason: r.cancel_reason,
  result: r.result_id ? { id: r.result_id, value: r.value, unit: r.unit, refLow: r.ref_low, refHigh: r.ref_high, flag: r.flag, resultedAt: r.resulted_at } : null });

// Existence-safe guard for /prescriptions/:id and /lab-orders/:id (role 403 -> relationship 404 -> consent 403 -> audit, fail-closed).
async function orderGuard(req: Request, kind: 'rx' | 'lab', rawId: unknown, category: Category, action: string, mustBeOrderer = false) {
  const user = req.user!, id = z.coerce.number().int().positive().safeParse(rawId);
  if (!id.success) throw new AppError(404, 'NOT_FOUND', 'Order not found');
  if (!roleAllows(user.role, category)) {
    await audit(req, { action, resourceType: kind === 'rx' ? 'prescription' : 'lab_order', resourceId: id.data, outcome: 'denied', metadata: { reason: 'role_not_permitted' } }, { strict: true });
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  }
  const row = (await pool.query(kind === 'rx'
    ? `SELECT m.*, e.patient_id FROM medication_orders m JOIN encounters e ON e.id = m.encounter_id WHERE m.id = $1`
    : `SELECT l.* FROM lab_orders l WHERE l.id = $1`, [id.data])).rows[0];
  let d: Decision = row ? await authorizePatientAccess(user, row.patient_id, category)
    : { ok: false, status: 404, code: 'NOT_FOUND', message: 'Order not found', reason: 'no_such_order' };
  if (!d.ok && d.status === 404) d = { ...d, message: 'Order not found' };
  if (d.ok && mustBeOrderer && (kind === 'rx' ? row.prescribed_by : row.ordered_by) !== user.id)
    d = { ok: false, status: 403, code: 'FORBIDDEN', message: 'Only the ordering doctor can do this', reason: 'not_orderer' };
  await audit(req, { action, resourceType: kind === 'rx' ? 'prescription' : 'lab_order', resourceId: id.data, patientId: row?.patient_id,
    outcome: d.ok ? 'allowed' : 'denied', metadata: d.ok ? { basis: d.basis } : { reason: d.reason } }, { strict: true });
  if (!d.ok) throw new AppError(d.status, d.code, d.message);
  return row;
}

// ================= Prescriptions
ordersRouter.post('/encounters/:id/prescriptions', A, ah(async (req, res) => {
  const b = prescriptionBody.parse(req.body);
  const enc = await encGuard(req, req.params.id, 'prescription_write', 'prescription.create', true);
  const issues = validatePrescription(b);
  if (issues.length) throw new AppError(422, 'INVALID_PRESCRIPTION', 'Prescription failed validation', { issues });
  try {
    // Conditional insert: atomic with the encounter-state check (DB trigger is the backstop).
    const r = await pool.query(
      `INSERT INTO medication_orders (encounter_id, medication, dose_amount, dose_unit, frequency, duration_days, prescribed_by)
       SELECT id, $2, $3, $4, $5, $6, $7 FROM encounters WHERE id = $1 AND status = 'in_progress'
       RETURNING id, encounter_id, medication, dose_amount::float8 AS dose_amount, dose_unit, frequency, duration_days, status, prescribed_by, created_at, status_changed_at, cancel_reason`,
      [enc.id, b.medication, b.doseAmount, b.doseUnit, b.frequency, b.durationDays, req.user!.id]);
    if (!r.rowCount) throw new AppError(409, 'INVALID_STATE', 'Prescriptions can only be written during an in-progress encounter');
    res.status(201).json(rx(r.rows[0]));
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'DUPLICATE_ORDER', 'An active prescription for this medication already exists in this encounter');
    throw e;
  }
}));

ordersRouter.get('/encounters/:id/prescriptions', A, ah(async (req, res) => {
  const enc = await encGuard(req, req.params.id, 'prescription_read', 'prescription.list');
  const { rows } = await pool.query(`SELECT ${RX_COLS} FROM medication_orders m WHERE m.encounter_id = $1 ORDER BY m.id`, [enc.id]);
  res.json({ data: rows.map(rx) });
}));

ordersRouter.get('/patients/:patientId/prescriptions', A, patientAccess('prescription_read', 'prescription.list_by_patient'), ah(async (req, res) => {
  const { limit, offset } = pageQuery.parse(req.query);
  const { rows } = await pool.query(
    `SELECT ${RX_COLS} FROM medication_orders m JOIN encounters e ON e.id = m.encounter_id WHERE e.patient_id = $1 ORDER BY m.created_at DESC, m.id DESC LIMIT $2 OFFSET $3`,
    [req.patient!.id, limit, offset]);
  res.json({ data: rows.map(rx), page: { limit, offset } });
}));

// Nurse administers: ordered -> in_progress -> completed. Conditional UPDATEs make transitions race-safe.
const rxStep = (to: 'in_progress' | 'completed', from: 'ordered' | 'in_progress', action: string) => ah(async (req, res) => {
  const row = await orderGuard(req, 'rx', req.params.id, 'prescription_administer', action);
  const u = await pool.query(`UPDATE medication_orders SET status = $2, status_changed_at = now(), status_changed_by = $3 WHERE id = $1 AND status = $4 RETURNING id`, [row.id, to, req.user!.id, from]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', `Prescription must be ${from.replace('_', ' ')} to do this`);
  res.json({ id: row.id, status: to });
});
ordersRouter.post('/prescriptions/:id/start', A, rxStep('in_progress', 'ordered', 'prescription.start'));
ordersRouter.post('/prescriptions/:id/complete', A, rxStep('completed', 'in_progress', 'prescription.complete'));

ordersRouter.post('/prescriptions/:id/cancel', A, ah(async (req, res) => {
  const { reason: why } = reason.parse(req.body);
  const row = await orderGuard(req, 'rx', req.params.id, 'prescription_write', 'prescription.cancel', true);
  const u = await pool.query(`UPDATE medication_orders SET status = 'cancelled', cancel_reason = $2, status_changed_at = now(), status_changed_by = $3
                               WHERE id = $1 AND status IN ('ordered','in_progress') RETURNING id`, [row.id, why, req.user!.id]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Prescription can no longer be cancelled');
  res.json({ id: row.id, status: 'cancelled' });
}));

// ================= Laboratory
ordersRouter.get('/lab-tests', A, requireAnyPermission('lab:order', 'lab:read'), ah(async (_req, res) => {
  const { rows } = await pool.query(`${CATALOG_SQL} ORDER BY code`);
  res.json({ data: rows.map((t) => ({ code: t.code, name: t.name, unit: t.unit, refLow: t.ref_low, refHigh: t.ref_high, criticalLow: t.critical_low, criticalHigh: t.critical_high })) });
}));

ordersRouter.post('/encounters/:id/lab-orders', A, ah(async (req, res) => {
  const { testCode } = z.object({ testCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,10}$/) }).parse(req.body);
  const enc = await encGuard(req, req.params.id, 'lab_order_write', 'lab_order.create', true);
  if (!(await pool.query('SELECT 1 FROM lab_tests WHERE code = $1', [testCode])).rowCount) throw new AppError(400, 'INVALID_TEST', 'Unknown lab test code');
  try {
    const r = await pool.query(
      `INSERT INTO lab_orders (encounter_id, patient_id, test_code, ordered_by)
       SELECT id, patient_id, $2, $3 FROM encounters WHERE id = $1 AND status = 'in_progress' RETURNING *`, [enc.id, testCode, req.user!.id]);
    if (!r.rowCount) throw new AppError(409, 'INVALID_STATE', 'Lab tests can only be ordered during an in-progress encounter');
    res.status(201).json(lab(r.rows[0]));      // patient_id comes from the encounter, never from the client
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'DUPLICATE_ORDER', 'This test is already ordered in this encounter');
    throw e;
  }
}));

const LAB_COLS = `l.id, l.encounter_id, l.test_code, l.status, l.ordered_by, l.ordered_at, l.collected_at, l.cancel_reason,
  r.id AS result_id, r.value::float8 AS value, r.unit, r.ref_low::float8 AS ref_low, r.ref_high::float8 AS ref_high, r.flag, r.resulted_at`;
ordersRouter.get('/encounters/:id/lab-orders', A, ah(async (req, res) => {
  const enc = await encGuard(req, req.params.id, 'lab', 'lab_order.list');
  const { rows } = await pool.query(`SELECT ${LAB_COLS} FROM lab_orders l LEFT JOIN lab_results r ON r.lab_order_id = l.id WHERE l.encounter_id = $1 ORDER BY l.id`, [enc.id]);
  res.json({ data: rows.map(lab) });
}));

// Lab technician worklist: identifiers only (MRN, test) - no names/DOB. Orders for patients without current consent are hidden.
ordersRouter.get('/lab-orders', A, requirePermission('lab:result_write'), ah(async (req, res) => {
  const q = pageQuery.extend({ status: z.enum(['ordered', 'in_progress']).optional() }).parse(req.query);
  const { rows } = await pool.query(
    `SELECT l.id, l.test_code, l.status, l.ordered_at, p.mrn FROM lab_orders l JOIN patients p ON p.id = l.patient_id
      WHERE l.status IN ('ordered','in_progress') AND ($1::text IS NULL OR l.status::text = $1)
        AND COALESCE((SELECT c.granted FROM consents c WHERE c.patient_id = l.patient_id AND c.scope = 'treatment' ORDER BY c.granted_at DESC, c.id DESC LIMIT 1), FALSE)
      ORDER BY l.ordered_at, l.id LIMIT $2 OFFSET $3`, [q.status ?? null, q.limit, q.offset]);
  await audit(req, { action: 'lab_worklist.read', resourceType: 'lab_order', outcome: 'allowed', metadata: { count: rows.length } }, { strict: true });
  res.json({ data: rows.map((r) => ({ id: r.id, testCode: r.test_code, status: r.status, orderedAt: r.ordered_at, mrn: r.mrn })), page: { limit: q.limit, offset: q.offset } });
}));

ordersRouter.post('/lab-orders/:id/collect', A, ah(async (req, res) => {
  const row = await orderGuard(req, 'lab', req.params.id, 'lab_collect', 'lab_order.collect');
  const u = await pool.query(`UPDATE lab_orders SET status = 'in_progress', collected_by = $2, collected_at = now(), status_changed_at = now(), status_changed_by = $2
                               WHERE id = $1 AND status = 'ordered' RETURNING id`, [row.id, req.user!.id]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Specimen can only be collected for an ordered test');
  res.json({ id: row.id, status: 'in_progress' });
}));

// Result entry. Safeguards: patient comes from the ORDER, specimen label (MRN) must match, unit must match the catalog,
// reference range/flag are computed server-side, and the DB completes the order atomically with the result.
const resultBody = z.object({ value: z.number().finite(), unit: z.string().trim().min(1).max(20), specimenMrn: z.string().trim().min(3).max(30) });
ordersRouter.post('/lab-orders/:id/result', A, ah(async (req, res) => {
  const b = resultBody.parse(req.body);
  const row = await orderGuard(req, 'lab', req.params.id, 'lab_process', 'lab_result.create');
  if (row.status !== 'in_progress') throw new AppError(409, 'INVALID_STATE', row.status === 'ordered' ? 'Collect the specimen before entering a result' : 'This order can no longer receive a result');
  const mrn = (await pool.query('SELECT mrn FROM patients WHERE id = $1', [row.patient_id])).rows[0].mrn as string;
  if (b.specimenMrn.toUpperCase() !== mrn.toUpperCase()) {
    await audit(req, { action: 'lab_result.specimen_mismatch', resourceType: 'lab_order', resourceId: row.id, patientId: row.patient_id, outcome: 'denied' }, { strict: true });
    throw new AppError(422, 'SPECIMEN_MISMATCH', 'Specimen label does not match this order');
  }
  const test = (await pool.query(`${CATALOG_SQL} WHERE code = $1`, [row.test_code])).rows[0] as LabTest;
  if (!unitMatches(test, b.unit)) throw new AppError(422, 'UNIT_MISMATCH', `Result must be reported in ${test.unit}`);
  const ev = evaluateResult(test, b.value);
  if (!ev.ok) throw new AppError(422, ev.error, 'Value is outside the plausible range for this test; re-check the entry');
  try {
    const r = await pool.query(
      `INSERT INTO lab_results (lab_order_id, patient_id, value, unit, ref_low, ref_high, flag, resulted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id, resulted_at`, [row.id, row.patient_id, b.value, test.unit, test.ref_low, test.ref_high, ev.flag, req.user!.id]);
    await audit(req, { action: 'lab_result.recorded', resourceType: 'lab_result', resourceId: r.rows[0].id, patientId: row.patient_id, outcome: 'allowed', metadata: { flag: ev.flag } });
    res.status(201).json({ id: r.rows[0].id, orderId: row.id, testCode: row.test_code, value: b.value, unit: test.unit, refLow: test.ref_low, refHigh: test.ref_high, flag: ev.flag, resultedAt: r.rows[0].resulted_at });
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'INVALID_STATE', 'This order already has a result');
    throw e;
  }
}));

ordersRouter.post('/lab-orders/:id/cancel', A, ah(async (req, res) => {
  const { reason: why } = reason.parse(req.body);
  const row = await orderGuard(req, 'lab', req.params.id, 'lab_order_write', 'lab_order.cancel', true);
  const u = await pool.query(`UPDATE lab_orders SET status = 'cancelled', cancel_reason = $2, status_changed_at = now(), status_changed_by = $3
                               WHERE id = $1 AND status IN ('ordered','in_progress') RETURNING id`, [row.id, why, req.user!.id]);
  if (!u.rowCount) throw new AppError(409, 'INVALID_STATE', 'Lab order can no longer be cancelled');
  res.json({ id: row.id, status: 'cancelled' });
}));
