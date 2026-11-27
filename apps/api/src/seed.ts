// Seeds SYNTHETIC users/patients only. Password comes from SEED_PASSWORD (never committed).
import { pool } from './db';
import { hashPassword } from './auth/password';

async function main() {
  const pw = process.env.SEED_PASSWORD;
  if (!pw || pw.length < 12) throw new Error('Set SEED_PASSWORD (min 12 chars)');
  const hash = await hashPassword(pw);
  const dept = (await pool.query(
    `INSERT INTO departments (name) VALUES ('General Medicine') ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`)).rows[0].id;
  const staff: [string, string, string][] = [
    ['admin@medicore.test', 'admin', 'Asha Admin'], ['reception@medicore.test', 'receptionist', 'Ravi Reception'],
    ['doctor@medicore.test', 'doctor', 'Dr. Meera Rao'], ['nurse@medicore.test', 'nurse', 'Nina Nurse'],
    ['lab@medicore.test', 'lab_technician', 'Lal Lab'], ['billing@medicore.test', 'billing_officer', 'Bina Billing'],
  ];
  for (const [email, role, name] of staff) {
    await pool.query(
      `INSERT INTO users (email, password_hash, role, full_name, department_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING`,
      [email, hash, role, name, dept]);
  }
  for (const [i, email] of ['patient1@medicore.test', 'patient2@medicore.test'].entries()) {
    const u = (await pool.query(
      `INSERT INTO users (email, password_hash, role, full_name) VALUES ($1,$2,'patient',$3)
       ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`, [email, hash, `Synthetic Patient ${i + 1}`])).rows[0].id;
    await pool.query(
      `INSERT INTO patients (user_id, mrn, full_name, date_of_birth, sex) VALUES ($1,$2,$3,$4,'unknown') ON CONFLICT (mrn) DO NOTHING`,
      [u, `MRN-SYN-000${i + 1}`, `Synthetic Patient ${i + 1}`, '1990-01-01']);
  }
  // Patient 1: doctor + nurse on care team; both patients consent to treatment.
  const pid = (await pool.query(`SELECT id FROM patients WHERE mrn = 'MRN-SYN-0001'`)).rows[0].id;
  for (const e of ['doctor@medicore.test', 'nurse@medicore.test']) {
    await pool.query(
      `INSERT INTO care_team_assignments (patient_id, staff_id) SELECT $1, id FROM users WHERE email = $2
       ON CONFLICT (patient_id, staff_id) WHERE ended_at IS NULL DO NOTHING`, [pid, e]);
  }
  await pool.query(
    `INSERT INTO consents (patient_id, scope, granted) SELECT p.id, 'treatment', TRUE FROM patients p
      WHERE p.mrn LIKE 'MRN-SYN-%' AND NOT EXISTS (SELECT 1 FROM consents c WHERE c.patient_id = p.id AND c.scope = 'treatment')`);
  // Doctor works Mon-Fri 09:00-13:00 and 14:00-17:00 (Asia/Kolkata default)
  const doc = (await pool.query(`SELECT id FROM users WHERE email = 'doctor@medicore.test'`)).rows[0].id;
  if (!(await pool.query('SELECT 1 FROM provider_schedules WHERE provider_id = $1', [doc])).rowCount) {
    for (let wd = 1; wd <= 5; wd++)
      for (const [a, b] of [['09:00', '13:00'], ['14:00', '17:00']])
        await pool.query('INSERT INTO provider_schedules (provider_id, weekday, start_time, end_time) VALUES ($1,$2,$3,$4)', [doc, wd, a, b]);
  }
  console.log('seeded synthetic users: admin, reception, doctor, nurse, lab, billing, patient1, patient2 (@medicore.test)');
  await pool.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
