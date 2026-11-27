import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { signAccess, verifyAccess, hashToken, newRefreshToken } from './tokens';

describe('access tokens', () => {
  it('round-trips id and role', () => {
    expect(verifyAccess(signAccess({ id: 7, role: 'doctor' }))).toEqual({ id: 7, role: 'doctor' });
  });
  it('rejects tampered signature', () => {
    const t = signAccess({ id: 7, role: 'nurse' });
    expect(() => verifyAccess(t.slice(0, -2) + 'xx')).toThrow();
  });
  it('rejects token signed with another secret', () => {
    expect(() => verifyAccess(jwt.sign({ role: 'admin' }, 'z'.repeat(32), { subject: '1' }))).toThrow();
  });
  it('rejects alg=none', () => {
    const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url') + '.' +
      Buffer.from('{"sub":"1","role":"admin"}').toString('base64url') + '.';
    expect(() => verifyAccess(none)).toThrow();
  });
  it('rejects expired token', () => {
    const t = jwt.sign({ role: 'doctor' }, process.env.JWT_ACCESS_SECRET!, { subject: '1', expiresIn: -10 });
    expect(() => verifyAccess(t)).toThrow();
  });
});
describe('refresh tokens', () => {
  it('are unique and hashed deterministically (hash != token)', () => {
    const a = newRefreshToken(), b = newRefreshToken();
    expect(a).not.toBe(b);
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).not.toBe(a);
  });
});
