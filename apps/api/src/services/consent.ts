import type { Pool, PoolClient } from 'pg';
import { tx } from '../db';

export const CONSENT_SCOPES = ['treatment', 'lab_sharing', 'fhir_exchange', 'notifications'] as const;
export type ConsentScope = typeof CONSENT_SCOPES[number];

// Current state = latest row per scope. Missing scope = NOT granted (default deny).
export async function currentConsents(db: Pool | PoolClient, patientId: number) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (scope) scope, granted, granted_at FROM consents
      WHERE patient_id = $1 ORDER BY scope, granted_at DESC, id DESC`, [patientId]);
  const state = Object.fromEntries(CONSENT_SCOPES.map((s) => [s, { granted: false, since: null as string | null }]));
  for (const r of rows) state[r.scope] = { granted: r.granted, since: r.granted_at };
  return state;
}

export async function consentHistory(db: Pool | PoolClient, patientId: number, limit = 50) {
  const { rows } = await db.query(
    `SELECT scope, granted, granted_at FROM consents WHERE patient_id = $1 ORDER BY granted_at DESC, id DESC LIMIT $2`, [patientId, limit]);
  return rows.map((r) => ({ scope: r.scope, granted: r.granted, at: r.granted_at }));
}

// Serialised per patient (row lock) so concurrent changes can't interleave. No-op if state is unchanged (idempotent PUT).
export async function setConsent(patientId: number, scope: ConsentScope, granted: boolean) {
  return tx(async (c) => {
    await c.query('SELECT 1 FROM patients WHERE id = $1 FOR UPDATE', [patientId]);
    const cur = (await currentConsents(c, patientId))[scope];
    if (cur.granted === granted) return { changed: false, from: cur.granted };
    await c.query('INSERT INTO consents (patient_id, scope, granted, revoked_at) VALUES ($1,$2,$3,$4)',
      [patientId, scope, granted, granted ? null : new Date()]);
    if (!granted) await c.query('UPDATE consents SET revoked_at = now() WHERE patient_id = $1 AND scope = $2 AND granted AND revoked_at IS NULL', [patientId, scope]);
    return { changed: true, from: cur.granted };
  });
}
