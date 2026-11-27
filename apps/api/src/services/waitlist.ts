import type { PoolClient } from 'pg';
import { logger } from '../config/logger';

// When a slot frees up (cancel / reschedule), the oldest matching waiting-list entry is auto-booked into it.
// Runs in the caller's tx inside a SAVEPOINT: if promotion fails (e.g. someone grabbed the slot) the cancel still succeeds.
export async function promoteWaitlist(c: PoolClient, providerId: number, slotStart: Date, slotEnd: Date): Promise<{ appointmentId: number; patientId: number } | null> {
  await c.query('SAVEPOINT promo');
  try {
    const w = (await c.query(
      `SELECT id, patient_id, duration_minutes FROM waiting_list
        WHERE provider_id = $1 AND fulfilled_appointment_id IS NULL AND removed_at IS NULL
          AND earliest <= $2::timestamptz
          AND latest >= $2::timestamptz + make_interval(mins => duration_minutes)
          AND $3::timestamptz - $2::timestamptz >= make_interval(mins => duration_minutes)
          AND $2::timestamptz > now()
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [providerId, slotStart, slotEnd])).rows[0];
    if (!w) { await c.query('RELEASE SAVEPOINT promo'); return null; }
    const end = new Date(slotStart.getTime() + w.duration_minutes * 60_000);
    const a = (await c.query(
      `INSERT INTO appointments (patient_id, provider_id, starts_at, ends_at, reason) VALUES ($1,$2,$3,$4,'Booked from waiting list') RETURNING id`,
      [w.patient_id, providerId, slotStart, end])).rows[0];
    await c.query('UPDATE waiting_list SET fulfilled_appointment_id = $2 WHERE id = $1', [w.id, a.id]);
    await c.query(`INSERT INTO care_team_assignments (patient_id, staff_id) VALUES ($1,$2) ON CONFLICT (patient_id, staff_id) WHERE ended_at IS NULL DO NOTHING`, [w.patient_id, providerId]);
    await c.query('RELEASE SAVEPOINT promo');
    return { appointmentId: a.id, patientId: w.patient_id };
  } catch (e: any) {
    await c.query('ROLLBACK TO SAVEPOINT promo');
    logger.warn({ err: e?.message }, 'waitlist promotion skipped');
    return null;
  }
}
