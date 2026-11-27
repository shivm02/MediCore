// Integration tests: prescriptions, laboratory workflow, billing. Need a migrated Postgres (DATABASE_URL).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

const hasDb = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('unused');
const PW = 'Correct-Horse-9-Battery';
const RUN = Date.now().toString(36);
const E = (n: string) => `${n}@${RUN}.p5.test`;

describe.skipIf(!hasDb)('phase 5: prescriptions, labs, billing (integration)', () => {
  let app: any, pool: any;
  const tok: Record<string, string> = {}; const id: Record<string, number> = {};
  let P1 = 0, P2 = 0, MRN1 = '', E1 = 0, EOPEN = 0, ECLOSED = 0, E2 = 0;
  const as = (n: string) => ({ Authorization: `Bearer ${tok[n]}` });
  const get = (n: string, url: string) => request(app).get(url).set(as(n));
  const post = (n: string, url: string, body: any = {}, h: Record<string, string> = {}) => request(app).post(url).set(as(n)).set(h).send(body);
  const del = (n: string, url: string) => request(app).delete(url).set(as(n));
  const sql = (q: string, p: any[] = []) => pool.query(q, p);
  const lastAudit = async (action: string) => (await sql(`SELECT * FROM audit_logs WHERE action=$1 ORDER BY id DESC LIMIT 1`, [action])).rows[0];
  const setConsent = (granted: boolean) => request(app).put(`/api/v1/patients/${P1}/consents/treatment`).set(as('pat1')).send({ granted });
  const rx = (o: any = {}) => ({ medication: 'Amoxicillin', doseAmount: 500, doseUnit: 'mg', frequency: 'three_times_daily', durationDays: 7, ...o });

  beforeAll(async () => {
    ({ pool } = await import('./db'));
    const { hashPassword } = await import('./auth/password');
    app = (await import('./app')).buildApp();
    const h = await hashPassword(PW);
    const roles: Record<string, string> = { docA: 'doctor', docB: 'doctor', nurse: 'nurse', nurse2: 'nurse', lab: 'lab_technician', bill: 'billing_officer',
      rec: 'receptionist', admin: 'admin', pat1: 'patient', pat2: 'patient' };
    for (const [n, role] of Object.entries(roles)) {
      id[n] = (await sql('INSERT INTO users (email,password_hash,role,full_name) VALUES ($1,$2,$3,$4) RETURNING id', [E(n), h, role, `Synthetic ${n}`])).rows[0].id;
      tok[n] = (await request(app).post('/api/v1/auth/login').send({ email: E(n), password: PW })).body.accessToken;
    }
    const mk = async (n: string) => (await sql(`INSERT INTO patients (user_id, full_name, date_of_birth) VALUES ($1,$2,'1985-05-05') RETURNING id, mrn`, [id[n], `Synthetic ${n}`])).rows[0];
    const p1 = await mk('pat1'), p2 = await mk('pat2'); P1 = p1.id; MRN1 = p1.mrn; P2 = p2.id;
    for (const p of [P1, P2]) await sql(`INSERT INTO consents (patient_id, scope, granted) VALUES ($1,'treatment',TRUE)`, [p]);
    for (const s of ['docA', 'nurse']) await sql('INSERT INTO care_team_assignments (patient_id, staff_id) VALUES ($1,$2)', [P1, id[s]]);
    const enc = async (patient: number, status: string) => (await sql(
      `INSERT INTO encounters (patient_id, provider_id, status, started_at, closed_at) VALUES ($1,$2,$3, CASE WHEN $3='open' THEN NULL ELSE now() END, CASE WHEN $3='closed' THEN now() END) RETURNING id`,
      [patient, id.docA, status])).rows[0].id;
    E1 = await enc(P1, 'in_progress'); EOPEN = await enc(P1, 'open'); ECLOSED = await enc(P1, 'closed'); E2 = await enc(P2, 'in_progress');
  });
  afterAll(async () => { await pool.end(); });

  // ===================== Prescriptions
  it('doctor prescribes; validation, duplicates, encounter state and roles are enforced', async () => {
    const r1 = await post('docA', `/api/v1/encounters/${E1}/prescriptions`, rx());
    expect(r1.status).toBe(201); expect(r1.body).toMatchObject({ status: 'ordered', medication: 'Amoxicillin', doseAmount: 500, prescribedBy: id.docA });
    expect((await post('docA', `/api/v1/encounters/${E1}/prescriptions`, rx({ medication: 'amoxicillin' }))).body.error.code).toBe('DUPLICATE_ORDER');
    expect((await post('docA', `/api/v1/encounters/${E1}/prescriptions`, rx({ doseUnit: 'kg' }))).status).toBe(400);
    const big = await post('docA', `/api/v1/encounters/${E1}/prescriptions`, rx({ medication: 'Bigdose', doseAmount: 6000 }));
    expect(big.status).toBe(422); expect(big.body.error.code).toBe('INVALID_PRESCRIPTION'); expect(big.body.error.details.issues.length).toBeGreaterThan(0);
    for (const enc of [EOPEN, ECLOSED]) expect((await post('docA', `/api/v1/encounters/${enc}/prescriptions`, rx({ medication: 'Other' }))).body.error.code).toBe('INVALID_STATE');
    for (const n of ['nurse', 'rec', 'lab', 'bill', 'pat1']) expect((await post(n, `/api/v1/encounters/${E1}/prescriptions`, rx({ medication: 'Nope' }))).status).toBe(403);
    expect((await post('docB', `/api/v1/encounters/${E1}/prescriptions`, rx({ medication: 'Nope' }))).status).toBe(404);   // not on care team
    await sql('INSERT INTO care_team_assignments (patient_id, staff_id) VALUES ($1,$2)', [P1, id.docB]);
    expect((await post('docB', `/api/v1/encounters/${E1}/prescriptions`, rx({ medication: 'Nope' }))).status).toBe(403);   // on team but not this encounter's doctor
  });

  it('prescription lifecycle: nurse administers, doctor cancels with reason, terminal states are final', async () => {
    const a = (await post('docA', `/api/v1/encounters/${E1}/prescriptions`, rx({ medication: 'Paracetamol', frequency: 'once_daily', durationDays: 5 }))).body.id;
    expect((await post('nurse2', `/api/v1/prescriptions/${a}/start`)).status).toBe(404);   // not on care team
    expect((await post('docA', `/api/v1/prescriptions/${a}/start`)).status).toBe(403);     // doctors prescribe, nurses administer
    expect((await post('nurse', `/api/v1/prescriptions/${a}/complete`)).status).toBe(409); // must start first
    expect((await post('nurse', `/api/v1/prescriptions/${a}/start`)).body.status).toBe('in_progress');
    expect((await post('nurse', `/api/v1/prescriptions/${a}/start`)).status).toBe(409);
    expect((await post('nurse', `/api/v1/prescriptions/${a}/complete`)).body.status).toBe('completed');
    expect((await post('nurse', `/api/v1/prescriptions/${a}/complete`)).status).toBe(409);
    expect((await post('docA', `/api/v1/prescriptions/${a}/cancel`, { reason: 'entered in error' })).status).toBe(409);   // completed is final

    const list = (await get('docA', `/api/v1/encounters/${E1}/prescriptions`)).body.data;
    const amox = list.find((x: any) => x.medication === 'Amoxicillin').id;
    expect((await post('docA', `/api/v1/prescriptions/${amox}/cancel`, {})).status).toBe(400);              // reason required
    expect((await post('nurse', `/api/v1/prescriptions/${amox}/cancel`, { reason: 'entered in error' })).status).toBe(403);
    expect((await post('docB', `/api/v1/prescriptions/${amox}/cancel`, { reason: 'entered in error' })).status).toBe(403); // not the prescriber
    expect((await post('docA', `/api/v1/prescriptions/${amox}/cancel`, { reason: 'entered in error' })).body.status).toBe('cancelled');
    expect((await post('docA', `/api/v1/prescriptions/${amox}/cancel`, { reason: 'entered in error' })).status).toBe(409);
    expect((await post('docA', `/api/v1/encounters/${E1}/prescriptions`, rx())).status).toBe(201);          // can be re-ordered after cancel
  });

  it('prescription reads: care team + consent; patient sees own; others do not', async () => {
    expect((await get('docA', `/api/v1/encounters/${E1}/prescriptions`)).body.data.length).toBeGreaterThanOrEqual(2);
    expect((await get('nurse', `/api/v1/encounters/${E1}/prescriptions`)).status).toBe(200);
    expect((await get('pat1', `/api/v1/patients/${P1}/prescriptions`)).body.data.length).toBeGreaterThanOrEqual(2);
    expect((await get('pat2', `/api/v1/patients/${P1}/prescriptions`)).status).toBe(404);
    expect((await get('bill', `/api/v1/patients/${P1}/prescriptions`)).status).toBe(403);
    expect((await setConsent(false)).status).toBe(200);
    const r = await get('docA', `/api/v1/encounters/${E1}/prescriptions`);
    expect(r.status).toBe(403); expect(r.body.error.code).toBe('CONSENT_REQUIRED');
    expect((await post('nurse', `/api/v1/prescriptions/1/start`)).status).not.toBe(200);
    await setConsent(true);
  });

  it('prescription DB backstops: details immutable, transitions enforced, encounter must be in progress', async () => {
    const o = (await post('docA', `/api/v1/encounters/${E1}/prescriptions`, rx({ medication: 'Ibuprofen' }))).body.id;
    await expect(sql('UPDATE medication_orders SET dose_amount = 999 WHERE id = $1', [o])).rejects.toThrow(/cannot be changed/);
    await expect(sql(`UPDATE medication_orders SET status = 'completed' WHERE id = $1`, [o])).rejects.toThrow(/invalid prescription status transition/);
    await expect(sql(`UPDATE medication_orders SET status = 'cancelled' WHERE id = $1`, [o])).rejects.toThrow(/reason/);
    await expect(sql(`INSERT INTO medication_orders (encounter_id, medication, dose_amount, dose_unit, frequency, duration_days, prescribed_by) VALUES ($1,'X',1,'mg','once_daily',1,$2)`, [ECLOSED, id.docA])).rejects.toThrow(/in-progress/);
  });

  // ===================== Laboratory
  let L1 = 0;
  it('catalog is visible to clinicians and lab staff only; ordering rules', async () => {
    const cat = await get('docA', '/api/v1/lab-tests');
    expect(cat.status).toBe(200); expect(cat.body.data.find((t: any) => t.code === 'CBC')).toMatchObject({ unit: 'g/dL', refLow: 12, refHigh: 17.5 });
    expect((await get('lab', '/api/v1/lab-tests')).status).toBe(200);
    expect((await get('pat1', '/api/v1/lab-tests')).status).toBe(403);
    const o = await post('docA', `/api/v1/encounters/${E1}/lab-orders`, { testCode: 'CBC' });
    expect(o.status).toBe(201); expect(o.body.status).toBe('ordered'); L1 = o.body.id;
    expect((await post('docA', `/api/v1/encounters/${E1}/lab-orders`, { testCode: 'cbc' })).body.error.code).toBe('DUPLICATE_ORDER');
    expect((await post('docA', `/api/v1/encounters/${E1}/lab-orders`, { testCode: 'XXX' })).body.error.code).toBe('INVALID_TEST');
    expect((await post('docA', `/api/v1/encounters/${EOPEN}/lab-orders`, { testCode: 'GLU' })).body.error.code).toBe('INVALID_STATE');
    for (const n of ['nurse', 'lab', 'rec', 'bill']) expect((await post(n, `/api/v1/encounters/${E1}/lab-orders`, { testCode: 'GLU' })).status).toBe(403);
    expect((await post('docB', `/api/v1/encounters/${E1}/lab-orders`, { testCode: 'GLU' })).status).toBe(403);
    expect((await sql('SELECT patient_id FROM lab_orders WHERE id=$1', [L1])).rows[0].patient_id).toBe(P1);   // derived from the encounter
  });

  it('worklist shows identifiers only and hides patients without consent', async () => {
    const w = await get('lab', '/api/v1/lab-orders?status=ordered&limit=100');
    const item = w.body.data.find((x: any) => x.id === L1);
    expect(item).toMatchObject({ testCode: 'CBC', status: 'ordered', mrn: MRN1 });
    expect(Object.keys(item).sort()).toEqual(['id', 'mrn', 'orderedAt', 'status', 'testCode']);   // no name / DOB
    expect((await get('docA', '/api/v1/lab-orders')).status).toBe(403);
    await setConsent(false);
    expect((await get('lab', '/api/v1/lab-orders?limit=100')).body.data.some((x: any) => x.id === L1)).toBe(false);
    expect((await post('lab', `/api/v1/lab-orders/${L1}/collect`)).body.error.code).toBe('CONSENT_REQUIRED');
    await setConsent(true);
    expect((await get('lab', '/api/v1/lab-orders?limit=100')).body.data.some((x: any) => x.id === L1)).toBe(true);
  });

  it('result entry safeguards: collection first, specimen label, unit, plausibility, roles, server-derived patient', async () => {
    const res = (o: any = {}) => ({ value: 18.5, unit: 'g/dL', specimenMrn: MRN1, ...o });
    expect((await post('lab', `/api/v1/lab-orders/${L1}/result`, res())).body.error.message).toMatch(/Collect the specimen/);
    expect((await post('nurse2', `/api/v1/lab-orders/${L1}/collect`)).status).toBe(404);
    expect((await post('lab', `/api/v1/lab-orders/${L1}/collect`)).body.status).toBe('in_progress');
    expect((await post('lab', `/api/v1/lab-orders/${L1}/collect`)).status).toBe(409);
    const wrong = await post('lab', `/api/v1/lab-orders/${L1}/result`, res({ specimenMrn: 'MRN-99999999' }));
    expect(wrong.status).toBe(422); expect(wrong.body.error.code).toBe('SPECIMEN_MISMATCH');
    expect((await lastAudit('lab_result.specimen_mismatch')).outcome).toBe('denied');
    expect((await post('lab', `/api/v1/lab-orders/${L1}/result`, res({ unit: 'mg/dL' }))).body.error.code).toBe('UNIT_MISMATCH');
    expect((await post('lab', `/api/v1/lab-orders/${L1}/result`, res({ value: 31 }))).body.error.code).toBe('VALUE_IMPLAUSIBLE');
    expect((await post('lab', `/api/v1/lab-orders/${L1}/result`, res({ value: 'abc' }))).status).toBe(400);
    for (const n of ['docA', 'nurse', 'rec', 'bill']) expect((await post(n, `/api/v1/lab-orders/${L1}/result`, res())).status).toBe(403);
    const ok = await post('lab', `/api/v1/lab-orders/${L1}/result`, { ...res({ specimenMrn: MRN1.toLowerCase() }), patientId: P2 });   // client-supplied patientId is ignored
    expect(ok.status).toBe(201); expect(ok.body).toMatchObject({ flag: 'high', refLow: 12, refHigh: 17.5, unit: 'g/dL', testCode: 'CBC' });
    expect((await sql('SELECT patient_id FROM lab_results WHERE lab_order_id=$1', [L1])).rows[0].patient_id).toBe(P1);
    expect((await sql('SELECT status FROM lab_orders WHERE id=$1', [L1])).rows[0].status).toBe('completed');   // completed atomically by the DB
    expect((await post('lab', `/api/v1/lab-orders/${L1}/result`, res())).status).toBe(409);
    expect(JSON.stringify((await lastAudit('lab_result.recorded')).metadata)).toBe('{"flag":"high"}');           // flag only, never the value
  });

  it('critical values are flagged; results readable by the care team with embedded order status', async () => {
    const g = (await post('docA', `/api/v1/encounters/${E1}/lab-orders`, { testCode: 'GLU' })).body.id;
    expect((await post('nurse', `/api/v1/lab-orders/${g}/collect`)).status).toBe(200);          // care-team nurse may collect
    const r = await post('lab', `/api/v1/lab-orders/${g}/result`, { value: 30, unit: 'mg/dL', specimenMrn: MRN1 });
    expect(r.status).toBe(201); expect(r.body.flag).toBe('critical_low');
    const byPatient = (await get('docA', `/api/v1/patients/${P1}/lab-results`)).body.data;
    expect(byPatient.map((x: any) => x.flag).sort()).toEqual(['critical_low', 'high']);
    const byEnc = (await get('nurse', `/api/v1/encounters/${E1}/lab-orders`)).body.data;
    expect(byEnc.find((x: any) => x.id === L1)).toMatchObject({ status: 'completed', result: { flag: 'high', unit: 'g/dL' } });
    expect((await get('pat2', `/api/v1/encounters/${E1}/lab-orders`)).status).toBe(404);
  });

  it('lab cancellation: reason required, only the ordering doctor, never after completion', async () => {
    const k = (await post('docA', `/api/v1/encounters/${E1}/lab-orders`, { testCode: 'K' })).body.id;
    expect((await post('docA', `/api/v1/lab-orders/${k}/cancel`, {})).status).toBe(400);
    expect((await post('docB', `/api/v1/lab-orders/${k}/cancel`, { reason: 'duplicate order' })).status).toBe(403);
    expect((await post('docA', `/api/v1/lab-orders/${k}/cancel`, { reason: 'duplicate order' })).body.status).toBe('cancelled');
    expect((await post('docA', `/api/v1/lab-orders/${k}/cancel`, { reason: 'duplicate order' })).status).toBe(409);
    expect((await post('docA', `/api/v1/lab-orders/${L1}/cancel`, { reason: 'too late now' })).status).toBe(409);
  });

  it('lab DB backstops: wrong-patient orders/results, state rules, immutability', async () => {
    await expect(sql(`INSERT INTO lab_orders (encounter_id, patient_id, test_code, ordered_by) VALUES ($1,$2,'WBC',$3)`, [E1, P2, id.docA])).rejects.toThrow(/does not match/);
    await expect(sql(`INSERT INTO lab_orders (encounter_id, patient_id, test_code, ordered_by) VALUES ($1,$2,'WBC',$3)`, [EOPEN, P1, id.docA])).rejects.toThrow(/in-progress encounter/);
    const w = (await sql(`INSERT INTO lab_orders (encounter_id, patient_id, test_code, ordered_by) VALUES ($1,$2,'WBC',$3) RETURNING id`, [E1, P1, id.docA])).rows[0].id;
    await expect(sql(`INSERT INTO lab_results (lab_order_id, patient_id, value, unit, resulted_by) VALUES ($1,$2,5,'10^3/uL',$3)`, [w, P1, id.lab])).rejects.toThrow(/in-progress order/);
    await expect(sql(`UPDATE lab_orders SET test_code = 'K' WHERE id = $1`, [w])).rejects.toThrow(/identity cannot be changed/);
    await expect(sql(`UPDATE lab_orders SET status = 'completed' WHERE id = $1`, [w])).rejects.toThrow(/invalid lab order status transition/);
    await expect(sql(`UPDATE lab_orders SET cancel_reason = 'x' WHERE id = $1`, [L1])).rejects.toThrow(/immutable/);
    await sql(`UPDATE lab_orders SET status = 'cancelled', cancel_reason = 'test cleanup' WHERE id = $1`, [w]);   // keep the shared worklist tidy
  });

  // ===================== Billing
  let INV = 0;
  it('billing officer creates a draft invoice; one active invoice per encounter; roles and ownership enforced', async () => {
    const c = await post('bill', '/api/v1/invoices', { patientId: P1, encounterId: E1 });
    expect(c.status).toBe(201); expect(c.body).toMatchObject({ status: 'draft', totalMinor: 0, currency: 'INR' }); INV = c.body.id;
    expect((await post('bill', '/api/v1/invoices', { patientId: P1, encounterId: E1 })).body.error.code).toBe('INVOICE_EXISTS');
    expect((await post('bill', '/api/v1/invoices', { patientId: P1, encounterId: E2 })).body.error.code).toBe('INVALID_ENCOUNTER');
    for (const n of ['rec', 'pat1', 'docA', 'admin']) expect((await post(n, '/api/v1/invoices', { patientId: P1 })).status).toBe(403);
  });

  it('draft items: validated, total maintained by the database, hidden from the patient until issued', async () => {
    const add = (description: string, amountMinor: any) => post('bill', `/api/v1/invoices/${INV}/items`, { description, amountMinor });
    expect((await add('Consultation', 1000)).status).toBe(201);
    expect((await add('Lab: hemoglobin', 2500)).status).toBe(201);
    const last = await add('Dressing', 500);
    expect(last.body.totalMinor).toBe(4000); expect(last.body.items).toHaveLength(3);
    for (const bad of [0, -5, 12.5, '100', 2_000_000_000]) expect((await add('x', bad)).status, String(bad)).toBe(400);
    expect((await get('pat1', `/api/v1/invoices/${INV}`)).status).toBe(404);
    expect((await get('pat1', '/api/v1/invoices')).body.data.some((i: any) => i.id === INV)).toBe(false);
    expect((await get('pat1', `/api/v1/patients/${P1}/invoices`)).body.data.some((i: any) => i.id === INV)).toBe(false);
    const item = last.body.items.find((i: any) => i.description === 'Dressing').id;
    expect((await del('bill', `/api/v1/invoices/${INV}/items/${item}`)).status).toBe(204);
    expect((await get('bill', `/api/v1/invoices/${INV}`)).body.totalMinor).toBe(3500);
    expect((await del('bill', `/api/v1/invoices/${INV}/items/999999999`)).status).toBe(404);
    const empty = (await post('bill', '/api/v1/invoices', { patientId: P2 })).body.id;
    expect((await post('bill', `/api/v1/invoices/${empty}/issue`)).body.error.code).toBe('EMPTY_INVOICE');
  });

  it('issuing freezes the invoice; patient and billing can read it, others cannot', async () => {
    const issued = await post('bill', `/api/v1/invoices/${INV}/issue`);
    expect(issued.status).toBe(200); expect(issued.body).toMatchObject({ status: 'issued', totalMinor: 3500, balanceMinor: 3500 });
    expect((await post('bill', `/api/v1/invoices/${INV}/items`, { description: 'late', amountMinor: 100 })).body.error.code).toBe('INVALID_STATE');
    expect((await post('bill', `/api/v1/invoices/${INV}/issue`)).status).toBe(409);
    await expect(sql(`INSERT INTO invoice_items (invoice_id, description, amount_minor) VALUES ($1,'sneaky',1)`, [INV])).rejects.toThrow(/draft/);
    await expect(sql('UPDATE invoices SET total_minor = 1 WHERE id = $1', [INV])).rejects.toThrow(/fixed/);
    const mine = await get('pat1', `/api/v1/invoices/${INV}`);
    expect(mine.status).toBe(200); expect(mine.body.items).toHaveLength(2);
    expect((await get('pat1', `/api/v1/patients/${P1}/invoices`)).body.data.some((i: any) => i.id === INV)).toBe(true);
    expect((await get('pat2', `/api/v1/invoices/${INV}`)).status).toBe(404);
    for (const n of ['docA', 'admin', 'rec', 'lab']) expect((await get(n, `/api/v1/invoices/${INV}`)).status).toBe(403);
  });

  it('payments: idempotency key required, partial payments, replay, overpayment rejected', async () => {
    const pay = (amountMinor: number, key?: string, extra: any = {}) => post('bill', `/api/v1/invoices/${INV}/payments`, { amountMinor, method: 'cash', ...extra }, key ? { 'Idempotency-Key': key } : {});
    expect((await pay(1000)).status).toBe(400);                                              // no key
    expect((await pay(0, `pay-${RUN}-0`)).status).toBe(400);
    expect((await pay(100, `pay-${RUN}-0`, { method: 'bitcoin' })).status).toBe(400);
    const a = await pay(1000, `pay-${RUN}-1`);
    expect(a.status).toBe(201); expect(a.body).toMatchObject({ invoiceStatus: 'issued', balanceMinor: 2500 });
    const b = await pay(1000, `pay-${RUN}-1`);
    expect(b.status).toBe(201); expect(b.body.paymentId).toBe(a.body.paymentId); expect(b.headers['idempotent-replay']).toBe('true');
    expect((await pay(1000, `pay-${RUN}-1`, { method: 'upi_sandbox' })).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const over = await pay(3000, `pay-${RUN}-2`);
    expect(over.status).toBe(422); expect(over.body.error.code).toBe('OVERPAYMENT'); expect(over.body.error.details.balanceMinor).toBe(2500);
    expect((await sql('SELECT count(*)::int AS n FROM payments WHERE invoice_id=$1', [INV])).rows[0].n).toBe(1);
    expect((await post('rec', `/api/v1/invoices/${INV}/payments`, { amountMinor: 100, method: 'cash' }, { 'Idempotency-Key': `pay-${RUN}-9` })).status).toBe(403);
  });

  it('RACE: 5 concurrent payments for the full balance -> exactly one wins, invoice ends paid, never overpaid', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      post('bill', `/api/v1/invoices/${INV}/payments`, { amountMinor: 2500, method: 'card_sandbox' }, { 'Idempotency-Key': `race-${RUN}-${i}` })));
    const codes = results.map((r) => r.status).sort();
    expect(codes).toEqual([201, 409, 409, 409, 409]);
    expect(results.find((r) => r.status === 201)!.body.invoiceStatus).toBe('paid');
    const row = (await sql(`SELECT i.status, i.total_minor, (SELECT SUM(amount_minor) FROM payments WHERE invoice_id = i.id)::int AS paid FROM invoices i WHERE i.id=$1`, [INV])).rows[0];
    expect(row).toMatchObject({ status: 'paid', total_minor: 3500, paid: 3500 });
    expect((await post('bill', `/api/v1/invoices/${INV}/payments`, { amountMinor: 1, method: 'cash' }, { 'Idempotency-Key': `after-${RUN}` })).status).toBe(409);
    expect((await post('bill', `/api/v1/invoices/${INV}/void`, { reason: 'trying to void paid' })).status).toBe(409);
    await expect(sql('UPDATE payments SET amount_minor = 1 WHERE invoice_id = $1', [INV])).rejects.toThrow(/append-only/);
    await expect(sql('DELETE FROM payments WHERE invoice_id = $1', [INV])).rejects.toThrow(/append-only/);
    await expect(sql(`INSERT INTO payments (invoice_id, amount_minor, method, received_by) VALUES ($1,1,'cash',$2)`, [INV, id.bill])).rejects.toThrow(/issued invoices/);
  });

  it('RACE: concurrent duplicate requests with the SAME key create exactly one payment', async () => {
    const inv = (await post('bill', '/api/v1/invoices', { patientId: P2 })).body.id;
    await post('bill', `/api/v1/invoices/${inv}/items`, { description: 'Service', amountMinor: 2000 });
    await post('bill', `/api/v1/invoices/${inv}/issue`);
    const same = await Promise.all(Array.from({ length: 4 }, () =>
      post('bill', `/api/v1/invoices/${inv}/payments`, { amountMinor: 2000, method: 'upi_sandbox' }, { 'Idempotency-Key': `same-${RUN}` })));
    expect(same.every((r) => r.status === 201)).toBe(true);
    expect(new Set(same.map((r) => r.body.paymentId)).size).toBe(1);
    expect((await sql('SELECT count(*)::int AS n FROM payments WHERE invoice_id=$1', [inv])).rows[0].n).toBe(1);
    expect((await get('bill', `/api/v1/invoices/${inv}`)).body.status).toBe('paid');
    expect(JSON.stringify((await lastAudit('invoice.payment_recorded')).metadata)).toBe('{}');                   // no amounts in the audit log
  });

  it('void rules: unpaid invoices can be voided with a reason; invoices with payments cannot', async () => {
    const mk = async (amount: number) => { const i = (await post('bill', '/api/v1/invoices', { patientId: P2 })).body.id;
      await post('bill', `/api/v1/invoices/${i}/items`, { description: 'Service', amountMinor: amount }); await post('bill', `/api/v1/invoices/${i}/issue`); return i; };
    const a = await mk(1000);
    expect((await post('bill', `/api/v1/invoices/${a}/void`, {})).status).toBe(400);
    expect((await post('bill', `/api/v1/invoices/${a}/void`, { reason: 'billed in error' })).body.status).toBe('void');
    expect((await post('bill', `/api/v1/invoices/${a}/void`, { reason: 'billed in error' })).status).toBe(409);
    expect((await post('bill', `/api/v1/invoices/${a}/payments`, { amountMinor: 100, method: 'cash' }, { 'Idempotency-Key': `v-${RUN}-a` })).status).toBe(409);
    const b = await mk(1000);
    await post('bill', `/api/v1/invoices/${b}/payments`, { amountMinor: 400, method: 'cash' }, { 'Idempotency-Key': `v-${RUN}-b` });
    expect((await post('bill', `/api/v1/invoices/${b}/void`, { reason: 'billed in error' })).body.error.code).toBe('HAS_PAYMENTS');
    const list = await get('bill', `/api/v1/invoices?patientId=${P2}&status=issued`);
    expect(list.body.data.every((i: any) => i.patientId === P2 && i.status === 'issued')).toBe(true);
    expect((await get('bill', '/api/v1/invoices?limit=1000')).status).toBe(400);
  });
});
