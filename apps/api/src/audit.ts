import { pool } from './db';
import { logger } from './config/logger';
import { AppError } from './middleware/errors';
import type { Request } from 'express';

export interface AuditEntry {
  action: string; resourceType: string; resourceId?: string | number; patientId?: number;
  outcome: 'allowed' | 'denied' | 'error'; actorId?: number; metadata?: Record<string, unknown>;
}
// Metadata must hold identifiers/reasons only, never PHI.
// strict=true (all PHI access): if the audit write fails, the request FAILS CLOSED with 503 and no data is returned.
export async function audit(req: Request, e: AuditEntry, opts: { strict?: boolean } = {}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_logs (request_id, actor_id, actor_role, action, resource_type, resource_id, patient_id, outcome, ip, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [req.id, e.actorId ?? req.user?.id ?? null, req.user?.role ?? null, e.action, e.resourceType,
       e.resourceId?.toString() ?? null, e.patientId ?? null, e.outcome, req.ip ?? null, JSON.stringify(e.metadata ?? {})],
    );
  } catch (err: any) {
    logger.error({ err: err?.message, action: e.action }, 'AUDIT WRITE FAILED');
    if (opts.strict) throw new AppError(503, 'AUDIT_UNAVAILABLE', 'Request cannot be completed right now. Please retry.');
  }
}
