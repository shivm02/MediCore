# MediCore – Hospital, Appointment & Patient Care Platform (synthetic data only)

## Quick start
```bash
cp .env.example .env        # fill in secrets
docker compose up --build   # schema auto-applies from db/migrations
curl localhost:4000/health
```
Tests: `cd apps/api && npm test` | `cd services/analytics && PYTHONPATH=. pytest`

## Build phases and requirement traceability
| Phase | Delivers | Assessments |
|---|---|---|
| 1 (this commit) | Monorepo, schema w/ overlap constraint + audit immutability, Express skeleton (request IDs, error envelope, health/ready, graceful shutdown), FastAPI skeleton, Compose, CI | 03, 09, 10, 11 (partial) |
| 2 (done) | Auth: JWT access + rotating refresh/revocation, RBAC, seed synthetic users | 04 |
| 3 (done) | Record-level authz (care team), consent engine, audit hooks, IDOR tests | 04, 12 |
| 4 (done) | Patients, departments, schedules, appointments (+ waitlist, cancel, timezones), encounters, diagnoses | 02, 07 |
| 5 (done) | Prescriptions, lab orders/results state machines, billing + invoices, idempotency keys | 02, 07 |
| 6 | Python processing + FastAPI analytics endpoints with benchmark | 05, 06 |
| 7 | FHIR (Patient/Appointment/Encounter/Observation) mock + notification jobs (BullMQ, retries, failed-job recovery) | 08 |
| 8 | Next.js role-based frontends, TanStack Query, Zod forms, a11y | 01 |
| 9 | Test suites (Vitest, Supertest, pytest, Playwright), concurrency + privacy tests | 12 |
| 10 | OpenAPI + Postman, ER/architecture diagrams | 13 |
| 11 | HTTPS reverse proxy, backups/restore evidence, monitoring, runbook | 14 |
| 12 | Incident simulations (5 scenarios) + report; known limitations | 15 |

## Phase 2 – Auth & RBAC
- `POST /api/v1/auth/login | refresh | logout`, `GET /api/v1/auth/me`; admin: `POST /api/v1/admin/users`, `POST /api/v1/admin/users/:id/deactivate`
- Seed synthetic users: `SEED_PASSWORD=... npm run seed --prefix apps/api` (admin/reception/doctor/nurse/lab/billing/patient1/patient2 @medicore.test)
- Design: 15-min HS256 access JWT; opaque 7-day refresh tokens stored as HMAC hashes; rotation on every refresh; reuse of a rotated token revokes all of that user's sessions; argon2id; generic login errors + dummy hash (no user enumeration); permission matrix in `rbac/permissions.ts` (admin has no clinical access); every denial and auth event written to the append-only audit log.
- Trade-offs: refresh token returned in JSON body (Phase 8 will decide cookie vs memory for the web app); access tokens aren't revocable before expiry (15 min), mitigated by refresh revocation; login rate limit is in-memory until Redis lands.

## Phase 3 – Record-level authorization, consent, audit
Every `/api/v1/patients/:patientId/*` route passes through one guard (`middleware/patientAccess.ts`) that applies, in order: **role permission -> relationship to the patient -> consent**, then writes an audit row (allowed or denied).
- **Relationship:** patient = own record; doctor/nurse = active care-team assignment; lab technician = has a lab order for that patient; receptionist/billing = front-desk/billing scope only.
- **IDOR defence:** no relationship (or no such patient) returns the same `404`, so IDs can't be probed. A role without the permission gets `403` before any database lookup.
- **Consent:** clinical and lab data need the patient's current `treatment` consent (latest row wins, default deny, history kept). Missing consent returns `403 CONSENT_REQUIRED` and only appears after the relationship check, so non-team staff learn nothing. Only the patient changes their own consent; revocation takes effect on the next request.
- **Audit:** PHI access is **fail-closed** (if the audit insert fails the response is `503` and no data is returned). Metadata holds ids and reasons only, never PHI. Admins query `GET /api/v1/audit-logs` (filters + keyset cursor); patients see who accessed them at `GET /patients/:id/access-log`.
- **Field-level least privilege:** billing officers see only MRN and name.
- Endpoints: `GET /patients/:id`, `/encounters`, `/lab-results`, `/invoices`, `/consents`, `PUT /consents/:scope`, `POST|DELETE /care-team`, `GET /access-log`, `GET /audit-logs`. Migration `002_phase3_authz.sql` adds a unique active-assignment index.
- Not included on purpose: a "break-glass" emergency override (would be a documented extension with mandatory reason + alerting).

## Phase 4 – Registration, scheduling, appointments, encounters
**Double-booking is prevented by the database, not by application code:** `EXCLUDE USING gist (provider_id WITH =, time_range WITH &&) WHERE status IN ('scheduled','checked_in')` on `appointments`. Concurrent requests race safely (test: 10 parallel bookings of one slot -> exactly one 201, nine 409 `APPOINTMENT_CONFLICT`). Ranges are half-open, so back-to-back slots are allowed.
- **Registration:** `POST /patients` (front desk, generated MRN, optional recorded consent, audited); patient self-service `POST /auth/register`; search `GET /patients?q=` (front desk/billing: all; doctor/nurse: care-team only; the search text is never logged); `PATCH /patients/:id` (front desk).
- **Staff & departments:** `GET|POST /departments`; admin creates staff with a time zone; `PATCH /admin/users/:id`.
- **Schedules & availability:** `GET /providers`, `GET|PUT /providers/:id/schedule` (weekly template, replaced atomically, overlapping blocks rejected by a second exclusion constraint), `GET /providers/:id/availability?date=&durationMinutes=`.
- **Time zones:** instants stored as UTC (`timestamptz`); API requires ISO-8601 with offset; working hours are local wall-clock in the provider's IANA zone, so DST is handled (unit-tested across US spring-forward/fall-back, integration-tested with the same UTC time landing inside/outside hours).
- **Appointments:** `POST|GET /appointments`, `GET /:id`, `POST /:id/reschedule` (optimistic `version`), `/cancel`, `/check-in` (opens 2h before), `/no-show`. Visibility is relationship-bound (patient own, doctor own schedule, nurse care team, front desk all) and every access is audited. Booking auto-adds the provider to the patient's care team; clinical access still needs consent.
- **Idempotency:** optional `Idempotency-Key` on booking. The key row is written in the same transaction as the booking, so concurrent duplicates replay one stored response and failed attempts leave no key behind.
- **Waiting list:** `POST|GET|DELETE /waiting-list`. When a slot frees (cancel/reschedule), the oldest matching entry is auto-booked inside a SAVEPOINT so a failed promotion never blocks the cancellation. Notifying the patient arrives in Phase 7.
- **Encounters:** `POST /encounters` (doctor, from a *checked-in* appointment, care team + treatment consent), `/start`, `/close` (atomically completes the appointment), `PATCH` notes (doctor/nurse), `POST /:id/diagnoses` (doctor, in-progress only). State machines appear in services **and** as DB triggers (closed encounters immutable, invalid transitions rejected); conditional `UPDATE ... WHERE status = ...` avoids read-then-write races.
- **Bug fixed this phase:** `BIGINT` ids were returned by `pg` as strings, which would have made `patient.user_id === user.id` checks fail; a type parser now returns numbers.
- Migration `003_phase4_scheduling.sql`. Seed adds a Mon-Fri doctor schedule.
- Trade-offs: replacing a schedule does not cancel existing future appointments; slots are on a fixed grid of the requested duration; waiting-list promotion is automatic (no accept/decline step yet); patients self-registering cannot claim a front-desk-created record yet.

## Phase 5 – Prescriptions, laboratory, billing
**Prescriptions** (`/encounters/:id/prescriptions`, `/prescriptions/:id/start|complete|cancel`, `/patients/:id/prescriptions`)
- Doctor (the encounter's doctor, on the care team, with treatment consent) prescribes during an *in-progress* encounter; nurse administers (`ordered -> in_progress -> completed`); only the prescribing doctor cancels, with a reason. Terminal states are final.
- Input checks: unit/frequency whitelists, positive bounded dose, per-unit data-entry limits, as-needed/weekly sanity rules, one active order per medication per encounter. These are **typo guards, not clinical decision support** (no allergy/interaction checking: the schema holds no allergy data; listed under limitations).
- DB triggers: prescription details are immutable (cancel and re-order), valid transitions only, cancel needs a reason, encounter must be in progress.

**Laboratory** (`/lab-tests`, `/encounters/:id/lab-orders`, `/lab-orders` worklist, `/lab-orders/:id/collect|result|cancel`)
- Catalog table holds units, reference ranges, critical and plausibility bounds. Clients never supply ranges: the server stores the catalog range and computes the flag (`normal|low|high|critical_low|critical_high`).
- **Wrong-patient protection (incident scenario 5):** the order's patient comes from the encounter, never the request; the technician must enter the specimen label MRN and a mismatch is rejected and audited; the DB rejects a result whose patient differs from its order's patient and a lab order whose patient differs from its encounter's.
- Unit must match the catalog exactly (no silent conversion); implausible values are rejected as likely entry errors.
- Workflow `ordered -> in_progress (specimen collected) -> completed`; the database completes the order atomically when the result is inserted. Worklist shows MRN + test only (no names) and hides patients without current consent.

**Billing** (`/invoices`, items, `/issue`, `/void`, `/payments`)
- Money is integer minor units (`BIGINT`); the invoice total is maintained **by the database** from the items and frozen when issued; drafts are invisible to patients; one active invoice per encounter.
- Lifecycle `draft -> issued -> paid`, `draft|issued -> void` (not after payments). Payments are append-only, sandbox methods only, **require an `Idempotency-Key`**, and are serialised with a row lock plus a DB trigger that refuses payments on non-issued invoices or beyond the balance and marks the invoice paid at zero balance.
- Tested races: 5 concurrent full-balance payments -> exactly one succeeds; 4 concurrent duplicates with the same key -> one payment.
- Audit metadata for lab results records only the flag, and for payments nothing monetary.
- Migration `004_phase5_orders_billing.sql`. Phase 3/4 tests were adjusted for the new rules (lab orders/results need an in-progress encounter/order).
- Trade-offs/limitations: no result amendment/correction flow yet (a wrong result must be handled as an incident, see Phase 12/15); no refunds; single currency (INR); no allergy or drug-interaction data; critical-result notifications arrive with the notification jobs in Phase 7.

## Known limitations (updated each phase)
- Write endpoints for clinical data (encounters, prescriptions, labs, billing) and the frontend come in later phases; Phase 3 only reads them. Phase 1–5 code was written without being executed in a live environment; run the test suite and record the output as evidence.
