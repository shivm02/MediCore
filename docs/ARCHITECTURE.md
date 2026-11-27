# MediCore Architecture & Data Ownership

| Service | Responsibility | Owns |
|---|---|---|
| Next.js web (`apps/web`) | Role-based UI (patient, doctor, nurse, receptionist, lab, billing, admin) | No data; UI only |
| Express API (`apps/api`) | Business rules, RBAC + record-level authz, consent, audit, FHIR exchange, notifications | ALL tables in `db/migrations` (system of record) |
| FastAPI (`services/analytics`) | Utilization, wait-time, lab turnaround, synthetic population reports; lab/appointment data validation | No tables; read-only DB role; no diagnoses/treatment advice |
| PostgreSQL | System of record, constraints, transactions | - |
| Redis/BullMQ | Notification + FHIR sync jobs, caching | Transient only |

## Key decisions
- **Overlap prevention** (capstone): `EXCLUDE USING gist (provider_id =, time_range &&)` on active appointments. Race-proof; API maps SQLSTATE 23P01 to HTTP 409.
- **Cross-patient lab association**: DB trigger rejects results whose patient differs from the order's patient (incident scenario 5).
- **Audit**: append-only table (UPDATE/DELETE blocked by trigger); every allowed AND denied PHI access is logged.
- **Authz layers**: JWT role (RBAC) -> care-team relationship / own-record check -> consent check -> audit.
- **Money**: BIGINT minor units. **Time**: TIMESTAMPTZ in UTC, schedule timezone stored per provider.
- **Concurrency**: exclusion constraint for bookings, `version` column for optimistic updates, idempotency keys for POSTs, `processed_events` for webhook/FHIR dedupe.
