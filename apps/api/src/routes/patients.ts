import { Router } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate, requirePermission } from '../middleware/auth';
import { patientAccess } from '../middleware/patientAccess';
import { audit } from '../audit';
import { pageQuery } from '../services/pagination';
import { dateOfBirth } from '../services/validation';
import { CONSENT_SCOPES, currentConsents, consentHistory, setConsent } from '../services/consent';

export const patientsRouter = Router();
patientsRouter.use(authenticate);
const base = '/:patientId';

// --- Registration (front desk). Consent captured from the signed form is recorded + audited.
const registerBody = z.object({
  fullName: z.string().trim().min(1).max(200), dateOfBirth,
  sex: z.enum(['female', 'male', 'other', 'unknown']).default('unknown'),
  phone: z.string().regex(/^\+?[0-9 \-]{7,20}$/).optional(), email: z.string().email().max(254).optional(),
  treatmentConsentRecorded: z.boolean().default(false),
});
patientsRouter.post('/', requirePermission('patient:register'), ah(async (req, res) => {
  const b = registerBody.parse(req.body);
  const p = await tx(async (c) => {
    const r = await c.query(`INSERT INTO patients (full_name, date_of_birth, sex, phone, email) VALUES ($1,$2,$3,$4,$5) RETURNING id, mrn`,
      [b.fullName, b.dateOfBirth, b.sex, b.phone ?? null, b.email ?? null]);
    if (b.treatmentConsentRecorded) await c.query(`INSERT INTO consents (patient_id, scope, granted) VALUES ($1,'treatment',TRUE)`, [r.rows[0].id]);
    return r.rows[0];
  });
  await audit(req, { action: 'patient.registered', resourceType: 'patient', resourceId: p.id, patientId: p.id, outcome: 'allowed',
    metadata: { consentRecordedAtRegistration: b.treatmentConsentRecorded } }, { strict: true });
  res.status(201).json({ id: p.id, mrn: p.mrn });
}));

// --- Search. Front desk/billing: all patients. Doctor/nurse: care-team patients only. Search text is never logged.
patientsRouter.get('/', requirePermission('patient:read'), ah(async (req, res) => {
  const q = pageQuery.extend({ q: z.string().trim().min(1).max(100).optional() }).parse(req.query);
  const broad = ['receptionist', 'billing_officer'].includes(req.user!.role);
  const like = q.q ? `%${q.q.replace(/[\\%_]/g, '\\$&')}%` : null;
  const { rows } = await pool.query(
    `SELECT p.id, p.mrn, p.full_name FROM patients p
      WHERE ($1::text IS NULL OR p.mrn = upper($1) OR p.full_name ILIKE $2)
        AND ($3::boolean OR EXISTS (SELECT 1 FROM care_team_assignments c WHERE c.patient_id = p.id AND c.staff_id = $4 AND c.ended_at IS NULL))
      ORDER BY p.full_name, p.id LIMIT $5 OFFSET $6`, [q.q ?? null, like, broad, req.user!.id, q.limit, q.offset]);
  await audit(req, { action: 'patient.search', resourceType: 'patient', outcome: 'allowed', metadata: { hasQuery: !!q.q, count: rows.length } }, { strict: true });
  res.json({ data: rows.map((r) => ({ id: r.id, mrn: r.mrn, fullName: r.full_name })), page: { limit: q.limit, offset: q.offset } });
}));

const updateBody = z.object({
  fullName: z.string().trim().min(1).max(200).optional(), dateOfBirth: dateOfBirth.optional(),
  sex: z.enum(['female', 'male', 'other', 'unknown']).optional(),
  phone: z.string().regex(/^\+?[0-9 \-]{7,20}$/).nullable().optional(), email: z.string().email().max(254).nullable().optional(),
}).refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field' });
patientsRouter.patch(base, patientAccess('demographics_write', 'patient.update'), ah(async (req, res) => {
  const b = updateBody.parse(req.body);
  const cols: Record<string, string> = { fullName: 'full_name', dateOfBirth: 'date_of_birth', sex: 'sex', phone: 'phone', email: 'email' };
  const keys = Object.keys(b) as (keyof typeof b)[];
  const sets = keys.map((k, i) => `${cols[k]} = $${i + 2}`);   // column names come from the whitelist above, never from input
  await pool.query(`UPDATE patients SET ${sets.join(', ')} WHERE id = $1`, [req.patient!.id, ...keys.map((k) => b[k] ?? null)]);
  await audit(req, { action: 'patient.updated', resourceType: 'patient', resourceId: req.patient!.id, patientId: req.patient!.id, outcome: 'allowed', metadata: { fields: keys } }, { strict: true });
  res.status(204).end();
}));

// --- Demographics (field-level least privilege: billing sees identity only)
patientsRouter.get(base, patientAccess('demographics', 'patient.read'), ah(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, mrn, full_name, to_char(date_of_birth,'YYYY-MM-DD') AS dob, sex, phone, email FROM patients WHERE id = $1`, [req.patient!.id]);
  const p = rows[0];
  if (req.user!.role === 'billing_officer') return res.json({ id: p.id, mrn: p.mrn, fullName: p.full_name });
  res.json({ id: p.id, mrn: p.mrn, fullName: p.full_name, dateOfBirth: p.dob, sex: p.sex, phone: p.phone, email: p.email });
}));

// --- Clinical (care team + treatment consent)
patientsRouter.get(`${base}/encounters`, patientAccess('clinical', 'encounter.list'), ah(async (req, res) => {
  const { limit, offset } = pageQuery.parse(req.query);
  const { rows } = await pool.query(
    `SELECT e.id, e.provider_id, e.status, e.opened_at, e.closed_at, e.notes,
            COALESCE(json_agg(json_build_object('id', d.id, 'icdCode', d.icd_code, 'description', d.description))
                     FILTER (WHERE d.id IS NOT NULL), '[]') AS diagnoses
       FROM encounters e LEFT JOIN diagnoses d ON d.encounter_id = e.id
      WHERE e.patient_id = $1 GROUP BY e.id ORDER BY e.opened_at DESC, e.id DESC LIMIT $2 OFFSET $3`,
    [req.patient!.id, limit, offset]);
  res.json({ data: rows.map((r) => ({ id: r.id, providerId: r.provider_id, status: r.status, openedAt: r.opened_at, closedAt: r.closed_at, notes: r.notes, diagnoses: r.diagnoses })), page: { limit, offset } });
}));

patientsRouter.get(`${base}/lab-results`, patientAccess('lab', 'lab_result.list'), ah(async (req, res) => {
  const { limit, offset } = pageQuery.parse(req.query);
  const { rows } = await pool.query(
    `SELECT r.id, o.test_code, r.value::float8 AS value, r.unit, r.flag, r.ref_low::float8 AS ref_low, r.ref_high::float8 AS ref_high, r.resulted_at
       FROM lab_results r JOIN lab_orders o ON o.id = r.lab_order_id
      WHERE r.patient_id = $1 ORDER BY r.resulted_at DESC, r.id DESC LIMIT $2 OFFSET $3`, [req.patient!.id, limit, offset]);
  res.json({ data: rows.map((r) => ({ id: r.id, testCode: r.test_code, value: r.value, unit: r.unit, refLow: r.ref_low, refHigh: r.ref_high, flag: r.flag, resultedAt: r.resulted_at })), page: { limit, offset } });
}));

// --- Billing
patientsRouter.get(`${base}/invoices`, patientAccess('billing', 'invoice.list'), ah(async (req, res) => {
  const { limit, offset } = pageQuery.parse(req.query);
  const { rows } = await pool.query(
    `SELECT id, status, total_minor::float8 AS total_minor, currency, created_at FROM invoices
      WHERE patient_id = $1 AND ($4::boolean OR status <> 'draft') ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
    [req.patient!.id, limit, offset, req.user!.role !== 'patient']); // patients never see drafts
  res.json({ data: rows.map((r) => ({ id: r.id, status: r.status, totalMinor: r.total_minor, currency: r.currency, createdAt: r.created_at })), page: { limit, offset } });
}));

// --- Consent (visible to patient + care team; changed ONLY by the patient)
patientsRouter.get(`${base}/consents`, patientAccess('consent_read', 'consent.read'), ah(async (req, res) => {
  res.json({ current: await currentConsents(pool, req.patient!.id), history: await consentHistory(pool, req.patient!.id) });
}));

const consentBody = z.object({ granted: z.boolean() });
patientsRouter.put(`${base}/consents/:scope`, patientAccess('consent_write', 'consent.write'), ah(async (req, res) => {
  const scope = z.enum(CONSENT_SCOPES).parse(req.params.scope);
  const { granted } = consentBody.parse(req.body);
  const r = await setConsent(req.patient!.id, scope, granted);
  if (r.changed) {
    await audit(req, { action: 'consent.changed', resourceType: 'consent', patientId: req.patient!.id, outcome: 'allowed',
      metadata: { scope, from: r.from, to: granted } }, { strict: true });
  }
  res.json({ current: await currentConsents(pool, req.patient!.id) });
}));

// --- Care team (relationship that unlocks clinical access)
const careBody = z.object({ staffId: z.number().int().positive() });
patientsRouter.post(`${base}/care-team`, patientAccess('careteam', 'care_team.assign'), ah(async (req, res) => {
  const { staffId } = careBody.parse(req.body);
  const staff = (await pool.query('SELECT role, is_active FROM users WHERE id = $1', [staffId])).rows[0];
  if (!staff || !staff.is_active || !['doctor', 'nurse'].includes(staff.role))
    throw new AppError(400, 'INVALID_STAFF', 'Care team members must be active doctors or nurses');
  const r = await pool.query(
    `INSERT INTO care_team_assignments (patient_id, staff_id) VALUES ($1,$2)
     ON CONFLICT (patient_id, staff_id) WHERE ended_at IS NULL DO NOTHING`, [req.patient!.id, staffId]);
  if (r.rowCount) await audit(req, { action: 'care_team.assigned', resourceType: 'care_team', resourceId: staffId, patientId: req.patient!.id, outcome: 'allowed' }, { strict: true });
  res.status(r.rowCount ? 201 : 200).json({ patientId: req.patient!.id, staffId, active: true });
}));

patientsRouter.delete(`${base}/care-team/:staffId`, patientAccess('careteam', 'care_team.remove'), ah(async (req, res) => {
  const staffId = z.coerce.number().int().positive().parse(req.params.staffId);
  const r = await pool.query('UPDATE care_team_assignments SET ended_at = now() WHERE patient_id = $1 AND staff_id = $2 AND ended_at IS NULL', [req.patient!.id, staffId]);
  if (r.rowCount) await audit(req, { action: 'care_team.removed', resourceType: 'care_team', resourceId: staffId, patientId: req.patient!.id, outcome: 'allowed' }, { strict: true });
  res.status(204).end();
}));

// --- Accounting of disclosures: a patient can see who accessed their own record
patientsRouter.get(`${base}/access-log`, patientAccess('access_log', 'access_log.read'), ah(async (req, res) => {
  const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), before: z.coerce.number().int().positive().optional() }).parse(req.query);
  const { rows } = await pool.query(
    `SELECT a.id, a.action, a.actor_role, u.full_name AS actor_name, a.created_at
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
      WHERE a.patient_id = $1 AND a.outcome = 'allowed' AND ($2::bigint IS NULL OR a.id < $2)
      ORDER BY a.id DESC LIMIT $3`, [req.patient!.id, q.before ?? null, q.limit]);
  res.json({ data: rows.map((r) => ({ id: r.id, action: r.action, actorRole: r.actor_role, actorName: r.actor_name, at: r.created_at })),
    nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null });
}));
