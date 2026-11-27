import { Router } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { AppError } from '../middleware/errors';
import { ah, authenticate } from '../middleware/auth';
import { tooMany, resetLimit } from '../middleware/rateLimit';
import { verifyPassword, dummyHash } from '../auth/password';
import { issueSession, hashToken } from '../auth/tokens';
import { audit } from '../audit';
import { hashPassword } from '../auth/password';
import { dateOfBirth } from '../services/validation';

export const authRouter = Router();
const loginBody = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(200) });
const tokenBody = z.object({ refreshToken: z.string().min(20).max(200) });

authRouter.post('/login', ah(async (req, res) => {
  const { email, password } = loginBody.parse(req.body);
  const key = `${req.ip}:${email.toLowerCase()}`;
  if (tooMany(key)) throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many login attempts. Try again later.');

  const { rows } = await pool.query('SELECT id, password_hash, role, is_active FROM users WHERE email = $1', [email]);
  const u = rows[0];
  const ok = await verifyPassword(u?.password_hash ?? (await dummyHash()), password);
  if (!u || !ok || !u.is_active) {
    await audit(req, { action: 'login_failed', resourceType: 'session', outcome: 'denied', actorId: u?.id });
    // Same message for unknown email, wrong password and disabled account.
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }
  resetLimit(key);
  const session = await issueSession(pool, { id: u.id, role: u.role });
  await audit(req, { action: 'login', resourceType: 'session', outcome: 'allowed', actorId: u.id });
  res.json({ ...session, user: { id: u.id, email, role: u.role } });
}));

// Rotating refresh tokens with reuse detection. The reuse branch RETURNS (not throws) so its revocation commits.
authRouter.post('/refresh', ah(async (req, res) => {
  const { refreshToken } = tokenBody.parse(req.body);
  const hash = hashToken(refreshToken);
  const result = await tx(async (c) => {
    const { rows } = await c.query(
      `SELECT rt.id, rt.user_id, rt.expires_at, rt.revoked_at, u.role, u.is_active
         FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
        WHERE rt.token_hash = $1 FOR UPDATE OF rt`, [hash]);
    const t = rows[0];
    if (!t) return { kind: 'invalid' as const };
    if (t.revoked_at) {
      await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [t.user_id]);
      return { kind: 'reuse' as const, userId: t.user_id as number };
    }
    if (new Date(t.expires_at) < new Date() || !t.is_active) return { kind: 'invalid' as const };
    await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1', [t.id]);
    const session = await issueSession(c, { id: t.user_id, role: t.role });
    return { kind: 'ok' as const, session, userId: t.user_id as number };
  });
  if (result.kind === 'reuse') {
    await audit(req, { action: 'refresh_token_reuse_detected', resourceType: 'session', outcome: 'denied', actorId: result.userId });
  }
  if (result.kind !== 'ok') throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token');
  await audit(req, { action: 'token_refresh', resourceType: 'session', outcome: 'allowed', actorId: result.userId });
  res.json(result.session);
}));

// Idempotent logout: always 204 so tokens can't be probed.
authRouter.post('/logout', ah(async (req, res) => {
  const { refreshToken } = tokenBody.parse(req.body);
  await pool.query('UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [hashToken(refreshToken)]);
  res.status(204).end();
}));

authRouter.get('/me', authenticate, ah(async (req, res) => {
  const { rows } = await pool.query('SELECT id, email, role, full_name FROM users WHERE id = $1 AND is_active', [req.user!.id]);
  if (!rows[0]) throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired token');
  res.json({ id: rows[0].id, email: rows[0].email, role: rows[0].role, fullName: rows[0].full_name });
}));

// Patient self-registration (creates a patient-role login AND the patient record). No consent is assumed: the patient grants it.
const registerBody = z.object({ email: z.string().email().max(254), password: z.string().min(12).max(200), fullName: z.string().trim().min(1).max(200), dateOfBirth });
authRouter.post('/register', ah(async (req, res) => {
  if (tooMany(`register:${req.ip}`, 5, 60 * 60_000)) throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many registrations. Try again later.');
  const b = registerBody.parse(req.body);
  const hash = await hashPassword(b.password);
  try {
    const out = await tx(async (c) => {
      const u = (await c.query(`INSERT INTO users (email, password_hash, role, full_name) VALUES ($1,$2,'patient',$3) RETURNING id`, [b.email, hash, b.fullName])).rows[0];
      const p = (await c.query(`INSERT INTO patients (user_id, full_name, date_of_birth, email) VALUES ($1,$2,$3,$4) RETURNING id, mrn`, [u.id, b.fullName, b.dateOfBirth, b.email])).rows[0];
      return { userId: u.id as number, patientId: p.id as number, mrn: p.mrn as string };
    });
    await audit(req, { action: 'patient.self_registered', resourceType: 'patient', resourceId: out.patientId, patientId: out.patientId, outcome: 'allowed', actorId: out.userId });
    res.status(201).json({ patientId: out.patientId, mrn: out.mrn });
  } catch (e: any) {
    if (e?.code === '23505') throw new AppError(409, 'EMAIL_EXISTS', 'An account with that email already exists');
    throw e;
  }
}));
