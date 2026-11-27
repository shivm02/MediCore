import { Router, Request } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate } from '../middleware/auth';
import { guard } from '../middleware/patientAccess';
import { audit } from '../audit';
import { authorizePatientAccess } from '../authz/patientAccess';
import { roleAllows, Category, Decision } from '../authz/policy';
import { idempotent } from '../services/idempotency';
import { pageQuery } from '../services/pagination';

export const billingRouter = Router();
billingRouter.use(authenticate);

// Money is always an integer in minor units (paise). Sandbox only: no real payments are processed.
const MAX_MINOR = 1_000_000_000;      // 10,000,000.00
const SELECT_INV = `SELECT i.*, COALESCE((SELECT SUM(p.amount_minor) FROM payments p WHERE p.invoice_id = i.id), 0)::float8 AS paid_minor FROM invoices i`;
const dto = (r: any) => ({ id: r.id, patientId: r.patient_id, encounterId: r.encounter_id, status: r.status, currency: r.currency,
  totalMinor: r.total_minor, paidMinor: r.paid_minor, balanceMinor: r.total_minor - r.paid_minor,
  createdAt: r.created_at, issuedAt: r.issued_at, paidAt: r.paid_at, voidedAt: r.voided_at });
async function full(id: number) {
  const inv = (await pool.query(`${SELECT_INV} WHERE i.id = $1`, [id])).rows[0];
  const items = (await pool.query('SELECT id, description, amount_minor FROM invoice_items WHERE invoice_id = $1 ORDER BY id', [id])).rows;
  const pays = (await pool.query('SELECT id, amount_minor, method, reference, received_at FROM payments WHERE invoice_id = $1 ORDER BY id', [id])).rows;
  return { ...dto(inv), items: items.map((i) => ({ id: i.id, description: i.description, amountMinor: i.amount_minor })),
    payments: pays.map((p) => ({ id: p.id, amountMinor: p.amount_minor, method: p.method, reference: p.reference, receivedAt: p.received_at })) };
}

async function invGuard(req: Request, rawId: unknown, category: Category, action: string) {
  const user = req.user!, id = z.coerce.number().int().positive().safeParse(rawId);
  if (!id.success) throw new AppError(404, 'NOT_FOUND', 'Invoice not found');
  if (!roleAllows(user.role, category)) {
    await audit(req, { action, resourceType: 'invoice', resourceId: id.data, outcome: 'denied', metadata: { reason: 'role_not_permitted' } }, { strict: true });
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  }
  const row = (await pool.query('SELECT * FROM invoices WHERE id = $1', [id.data])).rows[0];
  let d: Decision = row ? await authorizePatientAccess(user, row.patient_id, category)
    : { ok: false, status: 404, code: 'NOT_FOUND', message: 'Invoice not found', reason: 'no_such_invoice' };
  if (d.ok && user.role === 'patient' && row.status === 'draft') d = { ok: false, status: 404, code: 'NOT_FOUND', message: 'Invoice not found', reason: 'draft_hidden_from_patient' };
  if (!d.ok && d.status === 404) d = { ...d, message: 'Invoice not found' };
  await audit(req, { action, resourceType: 'invoice', resourceId: id.data, patientId: row?.patient_id,
    outcome: d.ok ? 'allowed' : 'denied', metadata: d.ok ? { basis: d.basis } : { reason: d.reason } }, { strict: true });
  if (!d.ok) throw new AppError(d.status, d.code, d.message);
  return row;
}

billingRouter.post('/', ah(async (req, res) => {
  const b = z.object({ patientId: z.number().int().positive(), encounterId: z.number().int().positive().optional() }).parse(req.body);
  await guard(req, b.patientId, 'billing_write', 'invoice.create', { type: 'invoice' });
  if (b.encounterId && !(await pool.query('SELECT 1 FROM encounters WHERE id = $1 AND patient_id = $2', [b.encounterId, b.patientId])).rowCount)
    throw new AppError(400, 'INVALID_ENCOUNTER', 'Encounter does not belong to this patient');
  try {
    const r = await pool.query(`INSERT INTO invoices (patient_id, encounter_id, created_by) VALUES ($1,$2,$3) RETURNING id`, [b.patientId, b.encounterId ?? null, req.user!.id]);
    res.status(201).json(await full(r.rows[0].id));
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'INVOICE_EXISTS', 'An active invoice already exists for this encounter');
    throw e;
  }
}));

billingRouter.get('/', ah(async (req, res) => {
  const user = req.user!;
  if (!roleAllows(user.role, 'billing')) throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  const q = pageQuery.extend({ patientId: z.coerce.number().int().positive().optional(), status: z.enum(['draft', 'issued', 'paid', 'void']).optional() }).parse(req.query);
  const own = user.role === 'patient';
  const { rows } = await pool.query(
    `SELECT i.*, COALESCE((SELECT SUM(p.amount_minor) FROM payments p WHERE p.invoice_id = i.id), 0)::float8 AS paid_minor
       FROM invoices i JOIN patients pt ON pt.id = i.patient_id
      WHERE ($1::bigint IS NULL OR i.patient_id = $1) AND ($2::text IS NULL OR i.status::text = $2)
        AND (NOT $3::boolean OR (pt.user_id = $4 AND i.status <> 'draft'))
      ORDER BY i.created_at DESC, i.id DESC LIMIT $5 OFFSET $6`, [q.patientId ?? null, q.status ?? null, own, user.id, q.limit, q.offset]);
  await audit(req, { action: 'invoice.list', resourceType: 'invoice', outcome: 'allowed', metadata: { count: rows.length } }, { strict: true });
  res.json({ data: rows.map(dto), page: { limit: q.limit, offset: q.offset } });
}));

billingRouter.get('/:id', ah(async (req, res) => {
  const row = await invGuard(req, req.params.id, 'billing', 'invoice.read');
  res.json(await full(row.id));
}));

// ---- Draft editing (items). Total is maintained by the database from the items.
billingRouter.post('/:id/items', ah(async (req, res) => {
  const b = z.object({ description: z.string().trim().min(1).max(200), amountMinor: z.number().int().min(1).max(MAX_MINOR) }).parse(req.body);
  const row = await invGuard(req, req.params.id, 'billing_write', 'invoice.add_item');
  await tx(async (c) => {
    const inv = (await c.query('SELECT status FROM invoices WHERE id = $1 FOR UPDATE', [row.id])).rows[0];
    if (inv.status !== 'draft') throw new AppError(409, 'INVALID_STATE', 'Items can only be added to a draft invoice');
    if ((await c.query('SELECT count(*)::int AS n FROM invoice_items WHERE invoice_id = $1', [row.id])).rows[0].n >= 100)
      throw new AppError(422, 'TOO_MANY_ITEMS', 'An invoice can hold at most 100 items');
    await c.query('INSERT INTO invoice_items (invoice_id, description, amount_minor) VALUES ($1,$2,$3)', [row.id, b.description, b.amountMinor]);
  });
  res.status(201).json(await full(row.id));
}));

billingRouter.delete('/:id/items/:itemId', ah(async (req, res) => {
  const itemId = z.coerce.number().int().positive().parse(req.params.itemId);
  const row = await invGuard(req, req.params.id, 'billing_write', 'invoice.remove_item');
  await tx(async (c) => {
    const inv = (await c.query('SELECT status FROM invoices WHERE id = $1 FOR UPDATE', [row.id])).rows[0];
    if (inv.status !== 'draft') throw new AppError(409, 'INVALID_STATE', 'Items can only be removed from a draft invoice');
    if (!(await c.query('DELETE FROM invoice_items WHERE id = $1 AND invoice_id = $2', [itemId, row.id])).rowCount) throw new AppError(404, 'NOT_FOUND', 'Item not found');
  });
  res.status(204).end();
}));

// ---- Lifecycle: draft -> issued -> paid ; draft/issued -> void
billingRouter.post('/:id/issue', ah(async (req, res) => {
  const row = await invGuard(req, req.params.id, 'billing_write', 'invoice.issue');
  const u = await pool.query(`UPDATE invoices SET status = 'issued', issued_at = now() WHERE id = $1 AND status = 'draft' AND total_minor > 0 RETURNING id`, [row.id]);
  if (!u.rowCount) {
    const cur = (await pool.query('SELECT status FROM invoices WHERE id = $1', [row.id])).rows[0];
    if (cur.status !== 'draft') throw new AppError(409, 'INVALID_STATE', 'Only draft invoices can be issued');
    throw new AppError(422, 'EMPTY_INVOICE', 'Add at least one item before issuing');
  }
  res.json(await full(row.id));
}));

billingRouter.post('/:id/void', ah(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(5).max(300) }).parse(req.body);
  const row = await invGuard(req, req.params.id, 'billing_write', 'invoice.void');
  const u = await pool.query(
    `UPDATE invoices SET status = 'void', voided_at = now(), void_reason = $2
      WHERE id = $1 AND status IN ('draft','issued') AND NOT EXISTS (SELECT 1 FROM payments WHERE invoice_id = $1) RETURNING id`, [row.id, reason]);
  if (!u.rowCount) {
    const hasPay = (await pool.query('SELECT 1 FROM payments WHERE invoice_id = $1', [row.id])).rowCount;
    throw new AppError(409, hasPay ? 'HAS_PAYMENTS' : 'INVALID_STATE', hasPay ? 'An invoice with payments cannot be voided' : 'Invoice can no longer be voided');
  }
  res.json(await full(row.id));
}));

// ---- Payments (sandbox). Idempotency-Key REQUIRED: a retry must never double-charge.
const keyHeader = z.string().regex(/^[A-Za-z0-9_\-:.]{8,100}$/, 'Idempotency-Key header is required (8-100 chars)');
const payBody = z.object({ amountMinor: z.number().int().min(1).max(MAX_MINOR),
  method: z.enum(['cash', 'card_sandbox', 'upi_sandbox', 'insurance_sandbox']), reference: z.string().trim().max(100).optional() });
billingRouter.post('/:id/payments', ah(async (req, res) => {
  const key = keyHeader.parse(req.header('idempotency-key'));
  const b = payBody.parse(req.body);
  const row = await invGuard(req, req.params.id, 'billing_write', 'invoice.payment');
  const out = await tx((c) => idempotent(c, key, req.user!.id, { invoiceId: row.id, ...b }, async () => {
    const inv = (await c.query('SELECT status, total_minor FROM invoices WHERE id = $1 FOR UPDATE', [row.id])).rows[0];   // serialises concurrent payments
    if (inv.status !== 'issued') throw new AppError(409, 'INVALID_STATE', 'Payments can only be recorded against issued invoices');
    const paid = (await c.query('SELECT COALESCE(SUM(amount_minor), 0)::float8 AS p FROM payments WHERE invoice_id = $1', [row.id])).rows[0].p as number;
    const balance = inv.total_minor - paid;
    if (b.amountMinor > balance) throw new AppError(422, 'OVERPAYMENT', 'Payment exceeds the invoice balance', { balanceMinor: balance });
    const p = (await c.query('INSERT INTO payments (invoice_id, amount_minor, method, reference, received_by) VALUES ($1,$2,$3,$4,$5) RETURNING id', [row.id, b.amountMinor, b.method, b.reference ?? null, req.user!.id])).rows[0];
    const st = (await c.query('SELECT status FROM invoices WHERE id = $1', [row.id])).rows[0].status;   // the DB marks it paid when balance reaches 0
    return { status: 201, body: { paymentId: p.id, invoiceId: row.id, invoiceStatus: st, balanceMinor: balance - b.amountMinor } };
  }));
  if (!out.replay) await audit(req, { action: 'invoice.payment_recorded', resourceType: 'invoice', resourceId: row.id, patientId: row.patient_id, outcome: 'allowed' });
  if (out.replay) res.setHeader('Idempotent-Replay', 'true');
  res.status(out.status).json(out.body);
}));
