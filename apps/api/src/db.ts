import { Pool, types } from 'pg';
import { env } from './config/env';
// BIGINT/BIGSERIAL ids arrive as strings by default; parse to numbers so identity checks (id === user.id) and JSON ids behave.
// Safe here: ids and counts stay far below 2^53 (money is cast to float8 explicitly in queries).
types.setTypeParser(20, (v) => Number(v));

export const pool = new Pool({ connectionString: env.DATABASE_URL, max: 10, statement_timeout: 5000 });
export async function tx<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
