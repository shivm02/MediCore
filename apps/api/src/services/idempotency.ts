import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { AppError } from '../middleware/errors';

export interface Outcome { status: number; body: unknown; replay?: boolean }
// Runs inside the caller's transaction. The key row is inserted in the SAME tx as the work, so:
//  - concurrent duplicates block on the unique key and then replay the stored response,
//  - a failed attempt rolls back the key too and can be retried safely.
export async function idempotent(c: PoolClient, key: string | undefined, userId: number, payload: unknown, exec: () => Promise<Outcome>): Promise<Outcome> {
  if (!key) return exec();
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const ins = await c.query('INSERT INTO idempotency_keys (key, user_id, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [key, userId, hash]);
  if (!ins.rowCount) {
    const r = (await c.query('SELECT request_hash, response FROM idempotency_keys WHERE key = $1 AND user_id = $2', [key, userId])).rows[0];
    if (r.request_hash !== hash) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request');
    return { ...(r.response as Outcome), replay: true };
  }
  const out = await exec();
  await c.query('UPDATE idempotency_keys SET response = $3 WHERE key = $1 AND user_id = $2', [key, userId, JSON.stringify(out)]);
  return out;
}
