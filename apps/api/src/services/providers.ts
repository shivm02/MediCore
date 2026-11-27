import type { Pool, PoolClient } from 'pg';
import type { Block } from './scheduling';

export async function loadProvider(db: Pool | PoolClient, providerId: number): Promise<{ id: number; timezone: string; blocks: Block[] } | null> {
  const u = (await db.query(`SELECT id, timezone FROM users WHERE id = $1 AND role = 'doctor' AND is_active`, [providerId])).rows[0];
  if (!u) return null;
  const s = (await db.query(
    `SELECT weekday, start_time::text AS start, end_time::text AS "end" FROM provider_schedules WHERE provider_id = $1 ORDER BY weekday, start_time`, [providerId])).rows;
  return { id: u.id, timezone: u.timezone, blocks: s.map((r) => ({ weekday: r.weekday, start: r.start, end: r.end })) };
}
