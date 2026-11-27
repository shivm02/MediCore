import { Router } from 'express';
import { pool } from '../db';
export const health = Router();
health.get('/health', (_req, res) => res.json({ status: 'ok' }));          // liveness
health.get('/ready', async (_req, res) => {                                  // readiness
  try { await pool.query('SELECT 1'); res.json({ status: 'ready' }); }
  catch { res.status(503).json({ status: 'not_ready' }); }
});
