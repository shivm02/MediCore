import { Router } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate, requirePermission } from '../middleware/auth';
import { hashPassword } from '../auth/password';
import { ROLES } from '../rbac/permissions';
import { audit } from '../audit';
import { isValidTimeZone } from '../services/time';

export const adminRouter = Router();
adminRouter.use(authenticate, requirePermission('user:manage'));

const STAFF_ROLES = ROLES.filter((r) => r !== 'patient') as [string, ...string[]];
const createBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(12).max(200),
  fullName: z.string().min(1).max(200),
  role: z.enum(STAFF_ROLES),
  departmentId: z.number().int().positive().optional(),
  timezone: z.string().refine(isValidTimeZone, 'invalid IANA time zone').optional(),
});

adminRouter.post('/users', ah(async (req, res) => {
  const b = createBody.parse(req.body);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (email, password_hash, role, full_name, department_id, timezone)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6,'Asia/Kolkata')) RETURNING id, email, role, full_name`,
      [b.email, await hashPassword(b.password), b.role, b.fullName, b.departmentId ?? null, b.timezone ?? null]);
    await audit(req, { action: 'user_created', resourceType: 'user', resourceId: rows[0].id, outcome: 'allowed', metadata: { role: b.role } });
    res.status(201).json({ id: rows[0].id, email: rows[0].email, role: rows[0].role, fullName: rows[0].full_name });
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'EMAIL_EXISTS', 'A user with that email already exists');
    if (e?.code === '23503') throw new AppError(400, 'INVALID_DEPARTMENT', 'Department does not exist');
    throw e;
  }
}));

// Deactivation also revokes every refresh token (access tokens expire within 15 minutes).
adminRouter.post('/users/:id/deactivate', ah(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  if (id === req.user!.id) throw new AppError(400, 'CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own account');
  const found = await tx(async (c) => {
    const r = await c.query('UPDATE users SET is_active = FALSE WHERE id = $1 RETURNING id', [id]);
    if (!r.rowCount) return false;
    await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
    return true;
  });
  if (!found) throw new AppError(404, 'NOT_FOUND', 'User not found');
  await audit(req, { action: 'user_deactivated', resourceType: 'user', resourceId: id, outcome: 'allowed' });
  res.status(204).end();
}));

adminRouter.patch('/users/:id', ah(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const b = z.object({ departmentId: z.number().int().positive().nullable().optional(),
    timezone: z.string().refine(isValidTimeZone, 'invalid IANA time zone').optional() }).refine((v) => Object.keys(v).length > 0).parse(req.body);
  try {
    const r = await pool.query(`UPDATE users SET department_id = CASE WHEN $2::boolean THEN $3 ELSE department_id END, timezone = COALESCE($4, timezone) WHERE id = $1 RETURNING id`,
      [id, 'departmentId' in b, b.departmentId ?? null, b.timezone ?? null]);
    if (!r.rowCount) throw new AppError(404, 'NOT_FOUND', 'User not found');
  } catch (e: any) {
    if (e?.code === '23503') throw new AppError(400, 'INVALID_DEPARTMENT', 'Department does not exist');
    throw e;
  }
  await audit(req, { action: 'user_updated', resourceType: 'user', resourceId: id, outcome: 'allowed', metadata: { fields: Object.keys(b) } });
  res.status(204).end();
}));
