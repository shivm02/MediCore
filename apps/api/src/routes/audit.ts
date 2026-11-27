import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { ah, authenticate, requirePermission } from '../middleware/auth';
import { audit } from '../audit';

export const auditRouter = Router();
auditRouter.use(authenticate, requirePermission('audit:read'));

const q = z.object({
  patientId: z.coerce.number().int().positive().optional(),
  actorId: z.coerce.number().int().positive().optional(),
  outcome: z.enum(['allowed', 'denied', 'error']).optional(),
  action: z.string().max(100).optional(),
  before: z.coerce.number().int().positive().optional(),   // keyset cursor
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

auditRouter.get('/', ah(async (req, res) => {
  const f = q.parse(req.query);
  const rows = (await pool.query(
    `SELECT id, request_id, actor_id, actor_role, action, resource_type, resource_id, patient_id, outcome, host(ip) AS ip, metadata, created_at
       FROM audit_logs
      WHERE ($1::bigint IS NULL OR patient_id = $1) AND ($2::bigint IS NULL OR actor_id = $2)
        AND ($3::text IS NULL OR outcome = $3) AND ($4::text IS NULL OR action = $4) AND ($5::bigint IS NULL OR id < $5)
      ORDER BY id DESC LIMIT $6`,
    [f.patientId ?? null, f.actorId ?? null, f.outcome ?? null, f.action ?? null, f.before ?? null, f.limit])).rows;
  await audit(req, { action: 'audit_log.read', resourceType: 'audit_log', outcome: 'allowed', metadata: { filters: Object.keys(f).filter((k) => (f as any)[k] !== undefined) } });
  res.json({ data: rows, nextCursor: rows.length === f.limit ? rows[rows.length - 1].id : null });
}));
