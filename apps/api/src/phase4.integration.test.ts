// Integration tests: registration, scheduling, double-booking prevention, idempotency, waiting list, time zones, encounter lifecycle.
// Need a migrated Postgres (DATABASE_URL). Skipped otherwise.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { tzOffsetMs } from './services/time';

const hasDb = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('unused');
const PW = 'Correct-Horse-9-Battery';
const RUN = Date.now().toString(36);
const E = (n: string) => `${n}@${RUN}.p4.test`;

// IST wall-clock helpers (default provider zone is Asia/Kolkata; schedules below are 09:00-17:00 every day)
const base = () => { const n = new Date(); return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()); };
const ist = (day: number, hh: number, mm = 0) => new Date(base() + day * 86_400_000 + (hh * 60 + mm) * 60_000 - 330 * 60_000);
const istDate = (day: number) => new Date(base() + day * 86_400_000).toISOString().slice(0, 10);
const range = (day: number, hh: number, mm = 0, dur = 30) => ({ startsAt: ist(day, hh, mm).toISOString(), endsAt: new Date(ist(day, hh, mm).getTime() + dur * 60_000).toISOString() });

describe.skipIf(!hasDb)('phase 4: scheduling, booking, encounters (integration)', () => {
  let app: any, pool: any;
  const tok: Record<string, string> = {}; const id: Record<string, number> = {};
  let P1 = 0, P2 = 0;
  const as = (n: string) => ({ Authorization: `Bearer ${tok[n]}` });
  const get = (n: string, url: string) => request(app).get(url).set(as(n));
  const post = (n: string, url: string, body: any = {}, headers: Record<string, string> = {}) => request(app).post(url).set(as(n)).set(headers).send(body);
  const book = (n: string, patientId: number, providerId: number, r: { startsAt: string; endsAt: string }, headers = {}) => post(n, '/api/v1/appointments', { patientId, providerId, ...r }, headers);
  const lastAudit = async (action: string) => (await pool.query(`SELECT * FROM audit_logs WHERE action=$1 ORDER BY id DESC LIMIT 1`, [action])).rows[0];
  const putSchedule = (n: string, providerId: number, schedule: any[]) => request(app).put(`/api/v1/providers/${providerId}/schedule`).set(as(n)).send({ schedule });
  const allDays = Array.from({ length: 7 }, (_, weekday) => ({ weekday, startTime: '09:00', endTime: '17:00' }));

  beforeAll(async () => {
    ({ pool } = await import('./db'));
    const { hashPassword } = await import('./auth/password');
    app = (await import('./app')).buildApp();
    const h = await hashPassword(PW);
    const users: [string, string, string?][] = [['admin', 'admin'], ['rec', 'receptionist'], ['docA', 'doctor'], ['docB', 'doctor'], ['docNY', 'doctor', 'America/New_York'],
      ['nurse', 'nurse'], ['bill', 'billing_officer'], ['pat1', 'patient'], ['pat2', 'patient']];
    for (const [n, role, tz] of users) {
      id[n] = (await pool.query(`INSERT INTO users (email,password_hash,role,full_name,timezone) VALUES ($1,$2,$3,$4,COALESCE($5,'Asia/Kolkata')) RETURNING id`, [E(n), h, role, `Synthetic ${n}`, tz ?? null])).rows[0].id;
      tok[n] = (await request(app).post('/api/v1/auth/login').send({ email: E(n), password: PW })).body.accessToken;
    }
    const mk = async (n: string) => (await pool.query(`INSERT INTO patients (user_id, full_name, date_of_birth) VALUES ($1,$2,'1985-05-05') RETURNING id`, [id[n], `Synthetic ${n}`])).rows[0].id;
    P1 = await mk('pat1'); P2 = await mk('pat2');
    for (const p of [P1, P2]) await pool.query(`INSERT INTO consents (patient_id, scope, granted) VALUES ($1,'treatment',TRUE)`, [p]);
    for (const p of [P1]) await pool.query('INSERT INTO care_team_assignments (patient_id, staff_id) VALUES ($1,$2)', [p, id.nurse]);
  });
  afterAll(async () => { await pool.end(); });

  // ---------------- registration
  it('front desk registers a patient (generated MRN, recorded consent, audited); others cannot', async () => {
    const name = `Zyx${RUN}`;
    const ok = await post('rec', '/api/v1/patients', { fullName: name, dateOfBirth: '1990-02-03', treatmentConsentRecorded: true });
    expect(ok.status).toBe(201); expect(ok.body.mrn).toMatch(/^MRN-\d{8}$/);
    expect((await pool.query(`SELECT granted FROM consents WHERE patient_id=$1 AND scope='treatment'`, [ok.body.id])).rows[0].granted).toBe(true);
    expect(Number((await lastAudit('patient.registered')).patient_id)).toBe(ok.body.id);
    expect((await post('pat1', '/api/v1/patients', { fullName: 'X', dateOfBirth: '1990-02-03' })).status).toBe(403);
    expect((await post('rec', '/api/v1/patients', { fullName: 'X', dateOfBirth: '2999-01-01' })).status).toBe(400);
    expect((await post('rec', '/api/v1/patients', { fullName: 'X', dateOfBirth: '1990-13-45' })).status).toBe(400);
    // search: front desk finds them; the search text is never written to the audit log; doctors only see care-team patients
    const found = await get('rec', `/api/v1/patients?q=${name}`);
    expect(found.body.data.map((p: any) => p.id)).toContain(ok.body.id);
    expect(JSON.stringify((await lastAudit('patient.search')).metadata)).not.toContain(name);
    expect((await get('docB', `/api/v1/patients?q=${name}`)).body.data).toHaveLength(0);
    expect((await get('pat1', '/api/v1/patients')).status).toBe(403);
    // update demographics: front desk only
    expect((await request(app).patch(`/api/v1/patients/${ok.body.id}`).set(as('rec')).send({ phone: '+91 98765 43210' })).status).toBe(204);
    expect((await request(app).patch(`/api/v1/patients/${ok.body.id}`).set(as('docB')).send({ phone: '+91 98765 43210' })).status).toBe(403);
    expect((await request(app).patch(`/api/v1/patients/${ok.body.id}`).set(as('rec')).send({})).status).toBe(400);
    expect((await request(app).patch(`/api/v1/patients/${ok.body.id}`).set(as('rec')).send({ phone: 'abc' })).status).toBe(400);
  });

  it('patient self-registration creates login + record; duplicate email 409; weak password 400', async () => {
    const body = { email: E('selfreg'), password: PW, fullName: 'Synthetic Self', dateOfBirth: '1992-04-05' };
    const r = await request(app).post('/api/v1/auth/register').send(body);
    expect(r.status).toBe(201); expect(r.body.mrn).toMatch(/^MRN-/);
    expect((await request(app).post('/api/v1/auth/login').send({ email: body.email, password: PW })).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/register').send(body)).status).toBe(409);
    expect((await request(app).post('/api/v1/auth/register').send({ ...body, email: E('weak'), password: 'short' })).status).toBe(400);
  });

  // ---------------- departments, schedules
  it('departments: admin creates (dup 409), others cannot, everyone can list', async () => {
    const name = `Cardiology ${RUN}`;
    expect((await post('admin', '/api/v1/departments', { name })).status).toBe(201);
    expect((await post('admin', '/api/v1/departments', { name })).status).toBe(409);
    expect((await post('rec', '/api/v1/departments', { name: 'Nope' })).status).toBe(403);
    expect((await get('pat1', '/api/v1/departments')).body.data.some((d: any) => d.name === name)).toBe(true);
  });

  it('schedules: set by front desk, overlap rejected atomically, validated, patients cannot edit', async () => {
    expect((await putSchedule('rec', id.docA, allDays)).status).toBe(200);
    const overlap = await putSchedule('rec', id.docA, [{ weekday: 1, startTime: '09:00', endTime: '12:00' }, { weekday: 1, startTime: '11:00', endTime: '13:00' }]);
    expect(overlap.status).toBe(409); expect(overlap.body.error.code).toBe('SCHEDULE_OVERLAP');
    expect((await get('pat1', `/api/v1/providers/${id.docA}/schedule`)).body.schedule).toHaveLength(7); // failed replace rolled back
    expect((await putSchedule('rec', id.docA, [{ weekday: 1, startTime: '25:00', endTime: '26:00' }])).status).toBe(400);
    expect((await putSchedule('rec', id.docA, [{ weekday: 1, startTime: '10:00', endTime: '09:00' }])).status).toBe(400);
    expect((await putSchedule('pat1', id.docA, allDays)).status).toBe(403);
    expect((await putSchedule('rec', 999999999, allDays)).status).toBe(404);
    expect((await putSchedule('rec', id.docB, allDays)).status).toBe(200);
    expect((await request(app).patch(`/api/v1/admin/users/${id.docA}`).set(as('admin')).send({ timezone: 'Mars/Base' })).status).toBe(400);
  });

  // ---------------- availability + booking
  it('availability reflects bookings', async () => {
    const day = 3, url = `/api/v1/providers/${id.docA}/availability?date=${istDate(day)}&durationMinutes=60`;
    expect((await get('pat1', url)).body.slots).toHaveLength(8);
    expect((await book('rec', P2, id.docA, range(day, 10, 0))).status).toBe(201);
    const after = (await get('pat1', url)).body.slots.map((s: any) => s.startsAt);
    expect(after).toHaveLength(7); expect(after).not.toContain(ist(day, 10).toISOString());
    expect((await get('pat1', `/api/v1/providers/${id.docA}/availability?date=not-a-date`)).status).toBe(400);
  });

  it('booking rules: own record only, working hours, future, duration, provider validity, role', async () => {
    const mine = await book('pat1', P1, id.docA, range(3, 12, 0));
    expect(mine.status).toBe(201); expect(mine.body.version).toBe(1); expect(mine.body.status).toBe('scheduled');
    expect((await pool.query(`SELECT 1 FROM care_team_assignments WHERE patient_id=$1 AND staff_id=$2 AND ended_at IS NULL`, [P1, id.docA])).rowCount).toBe(1);
    expect((await book('pat1', P2, id.docA, range(3, 13, 0))).status).toBe(404);          // someone else's record
    const out = await book('rec', P1, id.docA, range(3, 2, 0));                              // 02:00 IST
    expect(out.status).toBe(422); expect(out.body.error.code).toBe('OUTSIDE_SCHEDULE');
    expect((await book('rec', P1, id.docA, range(-1, 10, 0))).status).toBe(400);            // past
    expect((await book('rec', P1, id.docA, { startsAt: ist(3, 14).toISOString(), endsAt: ist(3, 13).toISOString() })).status).toBe(400);
    expect((await book('rec', P1, id.docA, range(3, 14, 0, 7))).status).toBe(400);          // 7-minute slot
    expect((await book('rec', P1, id.nurse, range(3, 14, 0))).body.error.code).toBe('INVALID_PROVIDER');
    expect((await book('bill', P1, id.docA, range(3, 14, 0))).status).toBe(403);
    expect((await request(app).post('/api/v1/appointments').send({})).status).toBe(401);
  });

  // ---------------- CAPSTONE
  it('CAPSTONE: 10 concurrent bookings of one slot -> exactly one succeeds; overlaps rejected; adjacent allowed', async () => {
    const slot = range(4, 10, 0);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => book('rec', i % 2 ? P1 : P2, id.docA, slot)));
    const codes = results.map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(9);
    for (const r of results.filter((x) => x.status === 409)) expect(r.body.error.code).toBe('APPOINTMENT_CONFLICT');
    expect((await pool.query(`SELECT count(*)::int AS n FROM appointments WHERE provider_id=$1 AND status IN ('scheduled','checked_in') AND starts_at < $3 AND ends_at > $2`,
      [id.docA, slot.startsAt, slot.endsAt])).rows[0].n).toBe(1);
    expect((await book('rec', P1, id.docA, range(4, 10, 15))).status).toBe(409);            // partial overlap
    expect((await book('rec', P1, id.docA, range(4, 10, 30))).status).toBe(201);            // adjacent (half-open ranges)
    expect((await book('rec', P1, id.docB, slot)).status).toBe(201);                         // another doctor, same time: fine
    await expect(pool.query(`INSERT INTO appointments (patient_id, provider_id, starts_at, ends_at) VALUES ($1,$2,$3,$4)`, [P2, id.docA, slot.startsAt, slot.endsAt]))
      .rejects.toMatchObject({ code: '23P01' });                                             // the database itself refuses
  });

  // ---------------- idempotency
  it('idempotency: replay returns the same booking; different body conflicts; concurrent duplicates create one row', async () => {
    const key = `key-${RUN}-1`, slot = range(5, 11, 0);
    const a = await book('rec', P1, id.docA, slot, { 'Idempotency-Key': key });
    const b = await book('rec', P1, id.docA, slot, { 'Idempotency-Key': key });
    expect(a.status).toBe(201); expect(b.status).toBe(201);
    expect(b.body.id).toBe(a.body.id); expect(b.headers['idempotent-replay']).toBe('true'); expect(a.headers['idempotent-replay']).toBeUndefined();
    expect((await pool.query('SELECT count(*)::int AS n FROM appointments WHERE provider_id=$1 AND starts_at=$2', [id.docA, slot.startsAt])).rows[0].n).toBe(1);
    expect((await book('rec', P2, id.docA, slot, { 'Idempotency-Key': key })).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await book('rec', P1, id.docA, slot, { 'Idempotency-Key': 'short' })).status).toBe(400);
    const slot2 = range(5, 12, 0), key2 = `key-${RUN}-2`;
    const many = await Promise.all(Array.from({ length: 5 }, () => book('rec', P1, id.docA, slot2, { 'Idempotency-Key': key2 })));
    expect(new Set(many.map((r) => r.body.id)).size).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM appointments WHERE provider_id=$1 AND starts_at=$2', [id.docA, slot2.startsAt])).rows[0].n).toBe(1);
  });

  // ---------------- reschedule
  it('reschedule uses optimistic concurrency and respects conflicts and ownership', async () => {
    const a = (await book('pat1', P1, id.docA, range(6, 9, 0))).body;
    const moved = await post('pat1', `/api/v1/appointments/${a.id}/reschedule`, { ...range(6, 15, 0), expectedVersion: a.version });
    expect(moved.status).toBe(200); expect(moved.body.version).toBe(2);
    const stale = await post('pat1', `/api/v1/appointments/${a.id}/reschedule`, { ...range(6, 16, 0), expectedVersion: 1 });
    expect(stale.status).toBe(409); expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const clash = await post('pat1', `/api/v1/appointments/${a.id}/reschedule`, { ...range(4, 10, 0), expectedVersion: 2 });
    expect(clash.status).toBe(409); expect(clash.body.error.code).toBe('APPOINTMENT_CONFLICT');
    expect((await post('pat2', `/api/v1/appointments/${a.id}/reschedule`, { ...range(6, 16, 0), expectedVersion: 2 })).status).toBe(404);
    expect((await post('docA', `/api/v1/appointments/${a.id}/reschedule`, { ...range(6, 16, 0), expectedVersion: 2 })).status).toBe(403);
  });

  // ---------------- cancel + waiting list
  it('cancel frees the slot and auto-books the first matching waiting-list patient', async () => {
    const x = (await book('pat1', P1, id.docA, range(7, 10, 0))).body;
    const w = { patientId: P2, providerId: id.docA, earliest: ist(7, 9).toISOString(), latest: ist(7, 12).toISOString(), durationMinutes: 30 };
    expect((await post('pat2', '/api/v1/waiting-list', w)).status).toBe(201);
    expect((await post('pat2', '/api/v1/waiting-list', w)).status).toBe(409);                              // already waiting
    expect((await post('pat1', '/api/v1/waiting-list', { ...w, patientId: P2 })).status).toBe(404);        // not their record
    expect((await get('pat2', '/api/v1/waiting-list')).body.data).toHaveLength(1);
    expect((await get('pat1', '/api/v1/waiting-list')).body.data).toHaveLength(0);                          // own entries only
    expect((await post('pat2', `/api/v1/appointments/${x.id}/cancel`)).status).toBe(404);                  // not theirs
    const c = await post('pat1', `/api/v1/appointments/${x.id}/cancel`, { reason: 'conflict' });
    expect(c.status).toBe(200); expect(c.body.status).toBe('cancelled');
    const promoted = (await pool.query(`SELECT * FROM appointments WHERE patient_id=$1 AND provider_id=$2 AND starts_at=$3 AND status='scheduled'`, [P2, id.docA, ist(7, 10).toISOString()])).rows;
    expect(promoted).toHaveLength(1);
    expect((await pool.query('SELECT fulfilled_appointment_id FROM waiting_list WHERE patient_id=$1 AND provider_id=$2', [P2, id.docA])).rows[0].fulfilled_appointment_id).toBe(promoted[0].id);
    expect((await get('pat2', '/api/v1/waiting-list')).body.data).toHaveLength(0);
    expect((await post('pat1', `/api/v1/appointments/${x.id}/cancel`)).status).toBe(409);                  // already cancelled
    // plain cancel (no waiting list) frees the slot for re-booking
    const y = (await book('pat1', P1, id.docA, range(8, 10, 0))).body;
    expect((await post('pat1', `/api/v1/appointments/${y.id}/cancel`)).status).toBe(200);
    expect((await book('rec', P2, id.docA, range(8, 10, 0))).status).toBe(201);
  });

  // ---------------- time zones / DST
  it('time zones: provider hours are local wall-clock, so the same UTC time differs across DST', async () => {
    const find = (offsetH: number) => { for (let d = 2; d < 360; d++) { const t = new Date(base() + d * 86_400_000 + 12 * 3_600_000); if (tzOffsetMs(t, 'America/New_York') === offsetH * 3_600_000) return t.toISOString().slice(0, 10); } throw new Error('no date'); };
    const summer = find(-4), winter = find(-5);
    expect((await putSchedule('rec', id.docNY, allDays)).status).toBe(200);
    const at = (date: string, hh: number) => ({ startsAt: `${date}T${String(hh).padStart(2, '0')}:00:00.000Z`, endsAt: `${date}T${String(hh).padStart(2, '0')}:30:00.000Z` });
    expect((await book('rec', P1, id.docNY, at(summer, 13))).status).toBe(201);                              // 09:00 EDT
    const early = await book('rec', P1, id.docNY, at(winter, 13));                                           // 08:00 EST
    expect(early.status).toBe(422); expect(early.body.error.code).toBe('OUTSIDE_SCHEDULE');
    expect((await book('rec', P1, id.docNY, at(winter, 14))).status).toBe(201);                              // 09:00 EST
    expect((await get('rec', `/api/v1/providers/${id.docNY}/availability?date=${summer}`)).body.slots[0].startsAt).toBe(`${summer}T13:30:00.000Z`); // 13:00Z booked
    expect((await get('rec', `/api/v1/providers/${id.docNY}/availability?date=${winter}`)).body.slots[0].startsAt).toBe(`${winter}T14:30:00.000Z`);
  });

  // ---------------- visibility
  it('appointment visibility is relationship-bound and audited', async () => {
    const a = (await book('rec', P1, id.docA, range(9, 10, 0))).body;
    expect((await get('docA', `/api/v1/appointments/${a.id}`)).status).toBe(200);
    expect((await get('rec', `/api/v1/appointments/${a.id}`)).status).toBe(200);
    expect((await get('pat1', `/api/v1/appointments/${a.id}`)).status).toBe(200);
    expect((await get('nurse', `/api/v1/appointments/${a.id}`)).status).toBe(200);          // nurse is on P1's care team
    expect((await get('docB', `/api/v1/appointments/${a.id}`)).status).toBe(404);
    expect((await lastAudit('appointment.read')).metadata.reason).toBe('not_provider');
    expect((await get('pat2', `/api/v1/appointments/${a.id}`)).status).toBe(404);
    expect((await get('bill', `/api/v1/appointments/${a.id}`)).status).toBe(403);
    expect((await get('rec', '/api/v1/appointments/999999999')).status).toBe(404);
    const mine = (await get('pat1', '/api/v1/appointments')).body.data;
    expect(mine.length).toBeGreaterThan(0); expect(mine.every((x: any) => x.patientId === P1)).toBe(true);
    const docs = (await get('docA', '/api/v1/appointments?limit=100')).body.data;
    expect(docs.every((x: any) => x.providerId === id.docA)).toBe(true);
    expect((await get('bill', '/api/v1/appointments')).status).toBe(403);
    expect((await get('rec', '/api/v1/appointments?limit=1000')).status).toBe(400);
  });

  // ---------------- no-show / cancel in the past
  it('past appointments: cannot be cancelled; front desk can mark no-show; future cannot be no-show', async () => {
    const past = (await pool.query(`INSERT INTO appointments (patient_id, provider_id, starts_at, ends_at) VALUES ($1,$2, now() - interval '3 hours', now() - interval '2 hours 30 minutes') RETURNING id`, [P1, id.docA])).rows[0].id;
    expect((await post('pat1', `/api/v1/appointments/${past}/cancel`)).status).toBe(409);
    expect((await post('rec', `/api/v1/appointments/${past}/no-show`)).body.status).toBe('no_show');
    const fut = (await book('rec', P1, id.docA, range(10, 10, 0))).body;
    expect((await post('rec', `/api/v1/appointments/${fut.id}/no-show`)).status).toBe(409);
  });

  // ---------------- encounter lifecycle + consent-aware workflow
  it('check-in window, encounter lifecycle, role rules, immutability and DB backstops', async () => {
    const far = (await book('rec', P1, id.docA, range(11, 10, 0))).body;
    const early = await post('rec', `/api/v1/appointments/${far.id}/check-in`);
    expect(early.status).toBe(409); expect(early.body.error.code).toBe('OUTSIDE_CHECKIN_WINDOW');

    const now = (await pool.query(`INSERT INTO appointments (patient_id, provider_id, starts_at, ends_at) VALUES ($1,$2, now() + interval '30 minutes', now() + interval '60 minutes') RETURNING id`, [P1, id.docA])).rows[0].id;
    expect((await post('pat1', `/api/v1/appointments/${now}/check-in`)).status).toBe(403);
    expect((await post('docA', `/api/v1/appointments/${now}/check-in`)).status).toBe(403);
    expect((await post('docA', '/api/v1/encounters', { appointmentId: now })).status).toBe(409);       // not checked in yet
    const ci = await post('rec', `/api/v1/appointments/${now}/check-in`);
    expect(ci.status).toBe(200); expect(ci.body.status).toBe('checked_in');
    expect((await post('rec', `/api/v1/appointments/${now}/check-in`)).status).toBe(409);               // not repeatable

    expect((await post('docB', '/api/v1/encounters', { appointmentId: now })).status).toBe(404);        // not on the care team
    expect((await post('nurse', '/api/v1/encounters', { appointmentId: now })).status).toBe(403);       // only doctors
    const created = await post('docA', '/api/v1/encounters', { appointmentId: now });
    expect(created.status).toBe(201); expect(created.body.status).toBe('open');
    const eid = created.body.id;
    expect((await post('docA', '/api/v1/encounters', { appointmentId: now })).body.error.code).toBe('ENCOUNTER_EXISTS');
    expect((await post('docA', `/api/v1/encounters/${eid}/diagnoses`, { icdCode: 'J06.9', description: 'x' })).status).toBe(409); // not started
    expect((await post('docA', `/api/v1/encounters/${eid}/start`)).body.status).toBe('in_progress');
    expect((await post('docA', `/api/v1/encounters/${eid}/start`)).status).toBe(409);
    expect((await post('docA', `/api/v1/encounters/${eid}/diagnoses`, { icdCode: 'abc', description: 'x' })).status).toBe(400);
    expect((await post('docA', `/api/v1/encounters/${eid}/diagnoses`, { icdCode: 'J06.9', description: 'Synthetic URTI' })).status).toBe(201);
    expect((await post('nurse', `/api/v1/encounters/${eid}/diagnoses`, { icdCode: 'J06.9', description: 'x' })).status).toBe(403);
    expect((await post('docB', `/api/v1/encounters/${eid}/diagnoses`, { icdCode: 'J06.9', description: 'x' })).status).toBe(404);
    expect((await request(app).patch(`/api/v1/encounters/${eid}`).set(as('nurse')).send({ notes: 'vitals recorded' })).status).toBe(200); // care-team nurse may add notes
    expect((await request(app).patch(`/api/v1/encounters/${eid}`).set(as('rec')).send({ notes: 'x' })).status).toBe(403);
    const read = await get('docA', `/api/v1/encounters/${eid}`);
    expect(read.body.diagnoses[0].icdCode).toBe('J06.9'); expect(read.body.notes).toBe('vitals recorded');
    expect((await get('pat1', `/api/v1/encounters/${eid}`)).status).toBe(200);
    expect((await get('docB', `/api/v1/encounters/${eid}`)).status).toBe(404);
    expect((await get('pat2', `/api/v1/encounters/${eid}`)).status).toBe(404);
    expect((await get('bill', `/api/v1/encounters/${eid}`)).status).toBe(403);

    const closed = await post('docA', `/api/v1/encounters/${eid}/close`);
    expect(closed.body.status).toBe('closed');
    expect((await pool.query('SELECT status FROM appointments WHERE id=$1', [now])).rows[0].status).toBe('completed'); // completed atomically
    expect((await post('docA', `/api/v1/encounters/${eid}/diagnoses`, { icdCode: 'J06.9', description: 'late' })).status).toBe(409);
    expect((await request(app).patch(`/api/v1/encounters/${eid}`).set(as('docA')).send({ notes: 'late edit' })).status).toBe(409);
    expect((await post('docA', `/api/v1/encounters/${eid}/start`)).status).toBe(409);
    // database backstops (bypassing the API)
    await expect(pool.query(`UPDATE encounters SET notes='tamper' WHERE id=$1`, [eid])).rejects.toThrow(/immutable/);
    await expect(pool.query(`UPDATE appointments SET status='scheduled' WHERE id=$1`, [now])).rejects.toThrow(/invalid appointment status transition/);
    await expect(pool.query(`INSERT INTO diagnoses (encounter_id, icd_code, description, recorded_by) VALUES ($1,'A00','x',$2)`, [eid, id.docA])).rejects.toThrow(/in-progress/);
  });

  it('consent-aware: without treatment consent a doctor cannot start an encounter; after re-grant they can', async () => {
    await pool.query('INSERT INTO care_team_assignments (patient_id, staff_id) SELECT $1,$2 WHERE NOT EXISTS (SELECT 1 FROM care_team_assignments WHERE patient_id=$1 AND staff_id=$2 AND ended_at IS NULL)', [P2, id.docA]);
    const appt = (await pool.query(`INSERT INTO appointments (patient_id, provider_id, starts_at, ends_at, status) VALUES ($1,$2, now() + interval '90 minutes', now() + interval '120 minutes', 'checked_in') RETURNING id`, [P2, id.docA])).rows[0].id;
    expect((await request(app).put(`/api/v1/patients/${P2}/consents/treatment`).set(as('pat2')).send({ granted: false })).status).toBe(200);
    const denied = await post('docA', '/api/v1/encounters', { appointmentId: appt });
    expect(denied.status).toBe(403); expect(denied.body.error.code).toBe('CONSENT_REQUIRED');
    expect((await lastAudit('encounter.create')).metadata.reason).toBe('consent_missing_or_revoked');
    await request(app).put(`/api/v1/patients/${P2}/consents/treatment`).set(as('pat2')).send({ granted: true });
    expect((await post('docA', '/api/v1/encounters', { appointmentId: appt })).status).toBe(201);
  });
});
