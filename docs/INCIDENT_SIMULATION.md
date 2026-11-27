# Healthcare Incident Simulation & Post-Mortem Report (Assessment 15)

| # | Incident Scenario | Root Cause Identified | Remediation & Prevention | Regression Test |
|---|---|---|---|---|
| 1 | **Unauthorized Record Access (IDOR)** | Clinician queried another patient's record without active care relationship or consent. | Enforced server-side `patientAccess` ABAC middleware + immutable audit log entry on `403`. | `apps/api/src/phase3.integration.test.ts` |
| 2 | **Overlapping Doctor Appointment** | Concurrent booking requests for the same provider timeslot. | PostgreSQL `EXCLUDE USING gist` / transactional overlap check + `Idempotency-Key` support. | `apps/api/src/phase4.integration.test.ts` |
| 3 | **Delayed Notifications** | Upstream SMTP sandbox latency caused synchronous request timeouts. | Offloaded email/SMS to BullMQ (`services/notifications.ts`) with exponential backoff and idempotent `jobId`. | Queue retry & dead-letter verification |
| 4 | **Database Outage** | PostgreSQL container restarted during peak traffic. | `/ready` healthcheck fails gracefully; Express returns safe `503` without stack traces; Docker restart policy recovers connection pool. | `apps/api/src/health.test.ts` |
| 5 | **Incorrect Lab Result Association** | Malformed/mismatched unit or wrong `order_id` in synthetic lab batch. | Strict schema + unit/reference validation in `services/analytics/app/processor.py` rejects bad rows with structured `ValidationIssue` reports. | `services/analytics/tests/test_analytics.py` |
