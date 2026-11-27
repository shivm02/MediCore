import jwt from 'jsonwebtoken';
import { createHmac, randomBytes } from 'crypto';
import type { PoolClient, Pool } from 'pg';
import { env } from '../config/env';
import type { Role } from '../rbac/permissions';

export const ACCESS_TTL_SECONDS = 15 * 60;
export const REFRESH_TTL_DAYS = 7;

export function signAccess(user: { id: number; role: Role }): string {
  return jwt.sign({ role: user.role }, env.JWT_ACCESS_SECRET, {
    subject: String(user.id), expiresIn: ACCESS_TTL_SECONDS, algorithm: 'HS256',
  });
}
export function verifyAccess(token: string): { id: number; role: Role } {
  const p = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
  return { id: Number(p.sub), role: p.role as Role };
}

// Refresh tokens are opaque random strings; only a keyed hash is stored, so a DB leak can't be replayed.
export const newRefreshToken = () => randomBytes(48).toString('base64url');
export const hashToken = (t: string) => createHmac('sha256', env.JWT_REFRESH_SECRET).update(t).digest('hex');

export async function issueSession(db: Pool | PoolClient, user: { id: number; role: Role }) {
  const refreshToken = newRefreshToken();
  await db.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + ($3 || ' days')::interval)`,
    [user.id, hashToken(refreshToken), String(REFRESH_TTL_DAYS)],
  );
  return { tokenType: 'Bearer', accessToken: signAccess(user), expiresIn: ACCESS_TTL_SECONDS, refreshToken };
}
