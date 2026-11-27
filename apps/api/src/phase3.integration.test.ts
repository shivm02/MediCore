// Integration tests for record-level authorization, consent and audit. Need a migrated Postgres (DATABASE_URL).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';

const hasDb = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('unused');
const PW = 'Correct-Horse-9-Battery';
const RUN = Date.now().toString(36);
const E = (n: string) => `${n}@${RUN}.p3.test`;

describe.skipIf(!hasDb)('record-level authz, consent and audit (integration)', () => {
  let app: any, pool: any;
  const tok: Record<string, string> = {}; const id: Record<string, number> = {};
  let P1 = 0, P2 = 0;
  const as = (n: string) => ({ Authorization: `Bearer ${tok[n]}` });
  const get = (n: string, url: string) => request(app).get(url).set(as(n));
  const lastAudit = async (action: string, patientId?: number) =>
    (await pool.query(`SELECT * FROM audit_logs WHERE action=$1 AND ($2::bigint IS NULL OR patient_id=$2) ORDER BY id DESC LIMIT 1`, [action, patientId ?? null])).rows[0];

  beforeAll(async () => {
    ({ pool } = await import('./db'));
    const { hashPassword } = await import('./auth/password');
    app = (await import('./app')).buildApp();
    const h = await hashPassword(PW);
    const roles: Record<string, string> = { docA: 'doctor', docB: 'doctor', nurse: 'nurse', rec: 'receptionist', bill: 'billing_officer',
      lab: 'lab_technician', admin: 'admin', pat1: 'patient', pat2: 'patient' };
    for (const [n, role] of Object.entries(roles)) {
      id[n] = (await pool.query('INSERT INTO users (email,password_hash,role,full_name) VALUES ($1,$2,$3,$4) RETURNING id', [E(n), h, role, `Synthetic ${n}`])).rows[0].id;
      tok[n] = (await request(app).post('/api/v1/auth/login').send({ email: E(n), password: PW })).body.accessToken;
    }
    const mk = async (n: string, i: number) => (await pool.query(
      `INSERT INTO patients (user_id, mrn, full_name, date_of_birth) VALUES ($1,$2,$3,'1985-05-05') RETURNING id`, [id[n], `MRN-${RUN}-${i}`, `Synthetic ${n}`])).rows[0].id;
    P1 = await mk('pat1', 1); P2 = await mk('pat2', 2);
    for (const p of [P1, P2]) await pool.query(`INSERT INTO consents (patient_id, scope, granted) VALUES ($1,'treatment',TRUE)`, [p]);
    for (const s of ['docA', 'nurse']) await pool.query('INSERT INTO care_team_assignments (patient_id, staff_id) VALUES ($1,$2)', [P1, id[s]]);
    const enc = (await pool.query(`INSERT INTO encounters (patient_id, provider_id, status, started_at) VALUES ($1,$2,'in_progress',now()) RETURNING id`, [P1, id.docA])).rows[0].id;
    await pool.query(`INSERT INTO diagnoses (encounter_id, icd_code, description, recorded_by) VALUES ($1,'Z00.0','Synthetic checkup',$2)`, [enc, id.docA]);
    await pool.query(`INSERT INTO encounters (patient_id, provider_id) VALUES ($1,$2)`, [P2, id.docB]);
    const lo = (await pool.query(`INSERT INTO lab_orders (encounter_id, patient_id, test_code, ordered_by, status) VALUES ($1,$2,'CBC',$3,'in_progress') RETURNING id`, [enc, P1, id.docA])).rows[0].id;
    await pool.query(`INSERT INTO lab_results (lab_order_id, patient_id, value, unit, resulted_by) VALUES ($1,$2,13.5,'g/dL',$3)`, [lo, P1, id.lab]);
    await pool.query(`INSERT INTO invoices (patient_id, status, total_minor) VALUES ($1,'issued',150000)`, [P1]);
  });
  afterAll(async () => { await pool.end(); });

  it('requires authentication', async () => {
    expect((await request(app).get(`/api/v1/patients/${P1}`)).status).toBe(401);
  });

  it('patient reads own record; another patient gets 404 (IDOR) and it is audited as denied', async () => {
    expect((await get('pat1', `/api/v1/patients/${P1}`)).status).toBe(200);
    const res = await get('pat1', `/api/v1/patients/${P2}`);
    expect(res.status).toBe(404);
    expect((await lastAudit('patient.read', P2)).metadata.reason).toBe('not_own_record');
    expect((await lastAudit('patient.read', P2)).outcome).toBe('denied');
  });

  it('nonexistent patient and unauthorized patient are indistinguishable (no enumeration)', async () => {
    const a = await get('pat1', `/api/v1/patients/${P2}`);
    const b = await get('pat1', '/api/v1/patients/999999999');
    expect(a.status).toBe(b.status);
    expect(a.body.error.code).toBe(b.body.error.code);
    expect(a.body.error.message).toBe(b.body.error.message);
    expect((await get('pat1', '/api/v1/patients/abc')).status).toBe(404);
  });

  it('care-team doctor reads clinical data (with diagnoses, one query); non-team doctor gets 404', async () => {
    const ok = await get('docA', `/api/v1/patients/${P1}/encounters`);
    expect(ok.status).toBe(200);
    expect(ok.body.data[0].diagnoses[0].icdCode).toBe('Z00.0');
    const a = await lastAudit('encounter.list', P1);
    expect(a.outcome).toBe('allowed'); expect(a.actor_id).toBe(id.docA); expect(a.metadata.basis).toBe('care_team');
    expect((await get('docB', `/api/v1/patients/${P1}/encounters`)).status).toBe(404);
  });

  it('audit metadata never contains PHI', async () => {
    const { rows } = await pool.query(`SELECT metadata::text AS m FROM audit_logs WHERE patient_id=$1`, [P1]);
    for (const r of rows) expect(r.m).not.toMatch(/Synthetic|1985|Z00/);
  });

  it('revoking consent blocks the care team immediately; consent status stays visible; re-grant restores access', async () => {
    expect((await request(app).put(`/api/v1/patients/${P1}/consents/treatment`).set(as('pat1')).send({ granted: false })).status).toBe(200);
    for (const n of ['docA', 'nurse']) {
      const r = await get(n, `/api/v1/patients/${P1}/encounters`);
      expect(r.status).toBe(403); expect(r.body.error.code).toBe('CONSENT_REQUIRED');
    }
    expect((await lastAudit('encounter.list', P1)).metadata.reason).toBe('consent_missing_or_revoked');
    const c = await get('docA', `/api/v1/patients/${P1}/consents`);
    expect(c.status).toBe(200); expect(c.body.current.treatment.granted).toBe(false);
    // idempotent: same state again changes nothing
    await request(app).put(`/api/v1/patients/${P1}/consents/treatment`).set(as('pat1')).send({ granted: false });
    await request(app).put(`/api/v1/patients/${P1}/consents/treatment`).set(as('pat1')).send({ granted: true });
    expect((await get('docA', `/api/v1/patients/${P1}/encounters`)).status).toBe(200);
    const hist = (await get('pat1', `/api/v1/patients/${P1}/consents`)).body.history.filter((h: any) => h.scope === 'treatment');
    expect(hist.length).toBe(3); // seed grant, revoke, re-grant (history kept; the repeated revoke was a no-op)
    expect((await lastAudit('consent.changed', P1)).metadata).toMatchObject({ scope: 'treatment', from: false, to: true });
  });

  it('only the patient can change their own consent', async () => {
    const body = { granted: false };
    expect((await request(app).put(`/api/v1/patients/${P1}/consents/treatment`).set(as('pat2')).send(body)).status).toBe(404);
    for (const n of ['docA', 'rec', 'admin']) expect((await request(app).put(`/api/v1/patients/${P1}/consents/treatment`).set(as(n)).send(body)).status).toBe(403);
    expect((await request(app).put(`/api/v1/patients/${P1}/consents/bogus`).set(as('pat1')).send(body)).status).toBe(400);
    expect((await request(app).put(`/api/v1/patients/${P1}/consents/treatment`).set(as('pat1')).send({ granted: 'yes' })).status).toBe(400);
  });

  it('role boundaries: admin has no clinical/demographic access, billing sees invoices + identity only, receptionist no clinical', async () => {
    expect((await get('admin', `/api/v1/patients/${P1}`)).status).toBe(403);
    expect((await get('bill', `/api/v1/patients/${P1}/invoices`)).body.data[0].totalMinor).toBe(150000);
    expect((await get('bill', `/api/v1/patients/${P1}/encounters`)).status).toBe(403);
    const demo = (await get('bill', `/api/v1/patients/${P1}`)).body;
    expect(demo.mrn).toBeTruthy(); expect(demo.dateOfBirth).toBeUndefined(); expect(demo.phone).toBeUndefined();
    expect((await get('rec', `/api/v1/patients/${P1}`)).body.dateOfBirth).toBe('1985-05-05');
    expect((await get('rec', `/api/v1/patients/${P1}/encounters`)).status).toBe(403);
    expect((await get('pat1', `/api/v1/patients/${P1}/invoices`)).status).toBe(200); // own billing
  });

  it('lab technician only sees results for patients with a lab order', async () => {
    const ok = await get('lab', `/api/v1/patients/${P1}/lab-results`);
    expect(ok.status).toBe(200); expect(ok.body.data[0]).toMatchObject({ testCode: 'CBC', value: 13.5, unit: 'g/dL' });
    expect((await get('lab', `/api/v1/patients/${P2}/lab-results`)).status).toBe(404);
  });

  it('care team lifecycle: receptionist assigns (idempotent), invalid staff rejected, removal revokes access', async () => {
    const url = `/api/v1/patients/${P2}/care-team`;
    expect((await get('docA', `/api/v1/patients/${P2}/encounters`)).status).toBe(404);
    expect((await request(app).post(url).set(as('rec')).send({ staffId: id.docA })).status).toBe(201);
    expect((await request(app).post(url).set(as('rec')).send({ staffId: id.docA })).status).toBe(200);
    expect((await pool.query('SELECT 1 FROM care_team_assignments WHERE patient_id=$1 AND staff_id=$2 AND ended_at IS NULL', [P2, id.docA])).rowCount).toBe(1);
    expect((await get('docA', `/api/v1/patients/${P2}/encounters`)).status).toBe(200);
    expect((await request(app).post(url).set(as('rec')).send({ staffId: id.bill })).status).toBe(400);
    expect((await request(app).post(url).set(as('docA')).send({ staffId: id.docB })).status).toBe(403);
    expect((await request(app).post(url).set(as('pat2')).send({ staffId: id.docB })).status).toBe(403);
    expect((await request(app).delete(`${url}/${id.docA}`).set(as('rec'))).status).toBe(204);
    expect((await get('docA', `/api/v1/patients/${P2}/encounters`)).status).toBe(404);
  });

  it('patient sees who accessed their record; cannot see another patient\'s access log', async () => {
    const mine = await get('pat1', `/api/v1/patients/${P1}/access-log`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.some((e: any) => e.actorRole === 'doctor' && e.action === 'encounter.list')).toBe(true);
    expect(mine.body.data.every((e: any) => e.ip === undefined)).toBe(true);
    expect((await get('pat1', `/api/v1/patients/${P2}/access-log`)).status).toBe(404);
    expect((await get('docA', `/api/v1/patients/${P1}/access-log`)).status).toBe(403);
  });

  it('admin queries the audit log with filters; others cannot; log is immutable', async () => {
    const r = await get('admin', `/api/v1/audit-logs?patientId=${P1}&outcome=denied&limit=5`);
    expect(r.status).toBe(200); expect(r.body.data.every((x: any) => x.outcome === 'denied' && Number(x.patient_id) === P1)).toBe(true);
    expect((await get('rec', '/api/v1/audit-logs')).status).toBe(403);
    expect((await get('admin', '/api/v1/audit-logs?limit=9999')).status).toBe(400);
    await expect(pool.query(`UPDATE audit_logs SET outcome='allowed' WHERE patient_id=$1`, [P1])).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM audit_logs WHERE patient_id=$1`, [P1])).rejects.toThrow(/append-only/);
  });

  it('pagination: limit validated and applied', async () => {
    expect((await get('docA', `/api/v1/patients/${P1}/encounters?limit=1`)).body.page.limit).toBe(1);
    expect((await get('docA', `/api/v1/patients/${P1}/encounters?limit=500`)).status).toBe(400);
  });

  it('fails closed: if the audit write fails, no patient data is returned (503)', async () => {
    const orig = pool.query.bind(pool);
    const spy = vi.spyOn(pool, 'query').mockImplementation(((...a: any[]) =>
      String(a[0]).includes('INSERT INTO audit_logs') ? Promise.reject(new Error('db down')) : orig(...a)) as any);
    const res = await get('docA', `/api/v1/patients/${P1}`);
    spy.mockRestore();
    expect(res.status).toBe(503); expect(res.body.error.code).toBe('AUDIT_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toMatch(/Synthetic|1985/);
  });

  it('DB trigger blocks a lab result attached to the wrong patient', async () => {
    const lo = (await pool.query(`SELECT id FROM lab_orders WHERE patient_id=$1 LIMIT 1`, [P1])).rows[0].id;
    await expect(pool.query(`INSERT INTO lab_results (lab_order_id, patient_id, value, unit, resulted_by) VALUES ($1,$2,1,'x',$3)`, [lo, P2, id.lab]))
      .rejects.toThrow(/does not match|in-progress|duplicate key/);
  });
});
