// Integration tests: need a migrated Postgres (DATABASE_URL). Skipped when DB isn't configured.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

const hasDb = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('unused');
const PW = 'Correct-Horse-9-Battery';
const RUN = Date.now().toString(36);
const E = (n: string) => `${n}@${RUN}.it.test`; // unique per run: audit rows reference users, so users are never deleted

describe.skipIf(!hasDb)('auth + RBAC (integration)', () => {
  let app: any, pool: any, adminTok = '', recTok = '';
  const login = (email: string, password = PW) => request(app).post('/api/v1/auth/login').send({ email, password });

  beforeAll(async () => {
    ({ pool } = await import('./db'));
    const { hashPassword } = await import('./auth/password');
    const { buildApp } = await import('./app');
    app = buildApp();
    const h = await hashPassword(PW);
    for (const [e, r, a] of [[E('admin'), 'admin', true], [E('rec'), 'receptionist', true], [E('off'), 'nurse', false]] as const)
      await pool.query('INSERT INTO users (email,password_hash,role,full_name,is_active) VALUES ($1,$2,$3,$4,$5)', [e, h, r, e, a]);
    adminTok = (await login(E('admin'))).body.accessToken;
    recTok = (await login(E('rec'))).body.accessToken;
  });
  afterAll(async () => { await pool.end(); });

  it('login succeeds and /me returns profile', async () => {
    const res = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${adminTok}`);
    expect(res.status).toBe(200); expect(res.body.role).toBe('admin');
  });
  it('invalid input -> 400 with envelope and request id', async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'nope' });
    expect(res.status).toBe(400); expect(res.body.error.code).toBe('VALIDATION_ERROR'); expect(res.body.error.requestId).toBeTruthy();
  });
  it('wrong password, unknown email and disabled account all give the same 401', async () => {
    const msgs = [(await login(E('rec'), 'wrong-password-1')), (await login(E('ghost'))), (await login(E('off')))];
    for (const r of msgs) { expect(r.status).toBe(401); expect(r.body.error.code).toBe('INVALID_CREDENTIALS'); }
    expect(new Set(msgs.map((r) => r.body.error.message)).size).toBe(1);
  });
  it('no token / tampered token -> 401', async () => {
    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${adminTok}x`)).status).toBe(401);
  });
  it('refresh rotates; reusing the old token revokes the whole family', async () => {
    const s1 = (await login(E('rec'))).body;
    const s2 = (await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s1.refreshToken })).body;
    expect(s2.refreshToken).toBeTruthy(); expect(s2.refreshToken).not.toBe(s1.refreshToken);
    const reuse = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s1.refreshToken });
    expect(reuse.status).toBe(401);
    const afterReuse = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s2.refreshToken });
    expect(afterReuse.status).toBe(401);
    const { rows } = await pool.query(`SELECT 1 FROM audit_logs WHERE action='refresh_token_reuse_detected'`);
    expect(rows.length).toBeGreaterThan(0);
  });
  it('logout revokes refresh token and is idempotent', async () => {
    const s = (await login(E('rec'))).body;
    expect((await request(app).post('/api/v1/auth/logout').send({ refreshToken: s.refreshToken })).status).toBe(204);
    expect((await request(app).post('/api/v1/auth/logout').send({ refreshToken: s.refreshToken })).status).toBe(204);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken })).status).toBe(401);
  });
  it('receptionist cannot create users (403) and the denial is audited', async () => {
    const res = await request(app).post('/api/v1/admin/users').set('Authorization', `Bearer ${recTok}`)
      .send({ email: E('x'), password: PW, fullName: 'X', role: 'doctor' });
    expect(res.status).toBe(403);
    const { rows } = await pool.query(`SELECT outcome FROM audit_logs WHERE action='access_denied' ORDER BY id DESC LIMIT 1`);
    expect(rows[0].outcome).toBe('denied');
  });
  it('admin cannot create patient-role users; duplicate email -> 409', async () => {
    const auth = { Authorization: `Bearer ${adminTok}` };
    expect((await request(app).post('/api/v1/admin/users').set(auth).send({ email: E('p'), password: PW, fullName: 'P', role: 'patient' })).status).toBe(400);
    const body = { email: E('dup'), password: PW, fullName: 'D', role: 'nurse' };
    expect((await request(app).post('/api/v1/admin/users').set(auth).send(body)).status).toBe(201);
    expect((await request(app).post('/api/v1/admin/users').set(auth).send(body)).status).toBe(409);
  });
  it('deactivating a user revokes their refresh tokens and blocks login', async () => {
    const auth = { Authorization: `Bearer ${adminTok}` };
    const s = (await login(E('dup'))).body;
    const { rows } = await pool.query(`SELECT id FROM users WHERE email='${E('dup')}'`);
    expect((await request(app).post(`/api/v1/admin/users/${rows[0].id}/deactivate`).set(auth)).status).toBe(204);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: s.refreshToken })).status).toBe(401);
    expect((await login(E('dup'))).status).toBe(401);
  });
  it('admin cannot deactivate self', async () => {
    const { rows } = await pool.query(`SELECT id FROM users WHERE email='${E('admin')}'`);
    expect((await request(app).post(`/api/v1/admin/users/${rows[0].id}/deactivate`).set('Authorization', `Bearer ${adminTok}`)).status).toBe(400);
  });
});
